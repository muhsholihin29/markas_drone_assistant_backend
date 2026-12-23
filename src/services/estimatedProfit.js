// The parent query aliases v_effective_transactions as t. Pending sales have
// no posted COGS. Include zero-price package lines and never sum partial costs.
module.exports = `CASE WHEN t.type = 'SALE' AND t.status = 'PROCESS' THEN (
    SELECT CASE WHEN count(*) > 0 AND count(a.effective_cost_rp) = count(*)
                THEN (t.total_amount - sum(a.effective_cost_rp))::float END
    FROM transaction_items i
    LEFT JOIN v_stock_effective_cost a ON a.id = i.stock_acquisition_id
    WHERE i.transaction_id = t.id
) END`;
