// Pending proceeds are displayed separately and never increase available capital.
const walletSql = `SELECT COALESCE(SUM(CASE
  WHEN type IN ('SALE','CAPITAL_INJECTION','LOAN_TAKEN','REFUND','PURCHASE_RETURN')
    AND status='SUCCESS' THEN ABS(total_amount)
  WHEN type IN ('PURCHASE','LOAN_REPAYMENT','REPAIR','PRIVE','SALE_REFUND')
    AND status IN ('SUCCESS','PROCESS') THEN -ABS(total_amount)
  ELSE 0 END),0)::numeric AS cash_available,
  COALESCE(SUM(ABS(total_amount)) FILTER (WHERE type IN ('SALE','REFUND') AND status='PROCESS'),0)::numeric AS pending_cash,
  COUNT(*) FILTER (WHERE type IN ('SALE','REFUND') AND status='PROCESS')::int AS pending_count,
  COALESCE(SUM(CASE
    WHEN type='LOAN_TAKEN' AND status IN ('SUCCESS','PROCESS') THEN ABS(total_amount)
    WHEN type='LOAN_REPAYMENT' AND status IN ('SUCCESS','PROCESS') THEN -ABS(total_amount)
    ELSE 0 END),0)::numeric AS savings_debt
  FROM transactions`;

const snapshotSql = `WITH wallet AS (${walletSql}), deals AS (
  SELECT DISTINCT ON (trim(mi.link)) mi.id, mi.created_at, mi.price, ma.fair_price,
    COALESCE(NULLIF(trim(mi.title),''),mi.item_type) AS title, mi.link, mi.source_platform
  FROM market_items mi
  JOIN LATERAL (SELECT fair_price,buy_recommendation FROM market_analysis
    WHERE market_item_id=mi.id ORDER BY created_at DESC,id DESC LIMIT 1) ma ON true
  WHERE mi.status IN ('Active','Watchlist') AND ma.buy_recommendation='BUY'
    AND mi.created_at BETWEEN statement_timestamp()-interval '7 days' AND statement_timestamp()
    AND mi.price>0 AND ma.fair_price>mi.price AND mi.link ~* '^https?://'
    AND NOT EXISTS (SELECT 1 FROM marketplace_price_history h WHERE h.url=mi.link)
  ORDER BY trim(mi.link),mi.created_at DESC,mi.id DESC
)
SELECT cash_available,pending_cash,statement_timestamp() AS as_of,
  coalesce((SELECT json_agg(d ORDER BY fair_price-price DESC,id) FROM deals d),'[]') AS deals
FROM wallet`;

module.exports = {walletSql,snapshotSql};
