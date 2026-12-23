CREATE VIEW v_package_sales_performance AS
SELECT t.date,i.id sale_item_id,i.item_id drone_id,s.drone_model_id,s.drone_sub_model_id,
    s.model_name_at_sale,s.sub_model_name_at_sale,s.package_key,l.sub_model_name purchased_as,
    r.original_sale_item_id IS NOT NULL returned,s.sale_price_rp,s.cogs_rp
FROM transaction_items i JOIN transactions t ON i.transaction_id=t.id
LEFT JOIN sale_package_snapshots s ON s.sale_drone_item_id=i.id
LEFT JOIN stock_acquisitions a ON a.id=i.stock_acquisition_id
LEFT JOIN purchase_lots l ON l.id=a.purchase_lot_id
LEFT JOIN sale_refund_items r ON r.original_sale_item_id=i.id AND r.stock_disposition<>'MONEY_ONLY'
WHERE t.type='SALE' AND t.status='SUCCESS' AND i.item_type='Drone';

CREATE VIEW v_package_conversion AS
SELECT drone_model_id,model_name_at_sale,purchased_as,sub_model_name_at_sale,
    count(*) FILTER(WHERE NOT returned)::int net_units
FROM v_package_sales_performance GROUP BY 1,2,3,4;

-- Partition revenue by the sold package, including zero-price accessory lines.
-- Largest remainder rounds once per package. Physical returns reverse only their own cost.
CREATE VIEW v_lot_sales AS
WITH lines AS (
    SELECT coalesce(p.sale_drone_item_id,i.id) sale_id,a.purchase_lot_id,i.price,
        i.effective_cogs weight,CASE WHEN r.restocked THEN 0 ELSE i.effective_cogs END cost,
        coalesce(r.refund,0) refund
    FROM v_effective_items i JOIN transactions t ON t.id=i.transaction_id
    LEFT JOIN stock_acquisitions a ON a.id=i.stock_acquisition_id
    LEFT JOIN sale_package_items p ON p.sale_accessory_item_id=i.id
    LEFT JOIN LATERAL (
        SELECT sum(refund_amount_rp) refund,bool_or(stock_disposition<>'MONEY_ONLY') restocked
        FROM sale_refund_items WHERE original_sale_item_id=i.id
    ) r ON true WHERE t.type='SALE' AND t.status='SUCCESS'
), lots AS (
    SELECT sale_id,purchase_lot_id,sum(price-refund) revenue,sum(weight) weight,sum(cost) cost,
        bool_and(weight IS NOT NULL AND purchase_lot_id IS NOT NULL) known
    FROM lines GROUP BY 1,2
), totals AS (
    SELECT *,sum(revenue) OVER w amount,sum(weight) OVER w denominator,
        count(*) OVER w>1 mixed,bool_and(known) OVER w complete
    FROM lots WINDOW w AS (PARTITION BY sale_id)
), shares AS (
    SELECT *,div(amount*weight,nullif(denominator,0)) base,
        row_number() OVER(PARTITION BY sale_id ORDER BY mod(amount*weight,nullif(denominator,0)) DESC,purchase_lot_id) rank
    FROM totals
)
SELECT sale_id,purchase_lot_id,mixed,CASE WHEN known THEN cost END cost,
    CASE WHEN NOT mixed THEN amount WHEN complete AND denominator>0 THEN
        base+CASE WHEN rank<=amount-sum(base) OVER(PARTITION BY sale_id) THEN 1 ELSE 0 END END attributed_rp
FROM shares;

CREATE VIEW v_purchase_lot_profitability AS
SELECT l.id,l.purchase_transaction_id,l.sub_model_name,l.original_cost_rp,b.allocated_rp,b.stock_rp,b.unknown_units,
    bool_or(s.mixed) estimated,
    CASE WHEN count(s.sale_id)=count(s.attributed_rp) THEN sum(s.attributed_rp) END revenue_rp,
    CASE WHEN count(s.sale_id)=count(s.attributed_rp-s.cost) THEN sum(s.attributed_rp-s.cost) END gross_profit_rp
FROM purchase_lots l JOIN v_purchase_lot_balance b ON b.purchase_lot_id=l.id
LEFT JOIN v_lot_sales s ON s.purchase_lot_id=l.id
GROUP BY l.id,b.allocated_rp,b.stock_rp,b.unknown_units;
