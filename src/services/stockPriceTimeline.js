// Historical series and current reference prices intentionally remain separate.
module.exports = async function stockPriceTimeline(client,kind,id) {
    const {rows:[data]} = await client.query(`
        WITH periods AS (
            SELECT listing_id,platform,price,started,ended,baseline,period_no,
                   lag(price) OVER (PARTITION BY listing_id ORDER BY period_no) AS previous,
                   lead(started) OVER (PARTITION BY listing_id ORDER BY period_no) AS following
            FROM stock_price_periods WHERE item_type=$1 AND item_id=$2
        ), comparable AS (
            SELECT md.id FROM market_drones md JOIN drones d ON d.id=$2
                AND md.drone_model_id=d.model_id AND md.sub_model_id=d.sub_model_id
                AND md.condition_score=d.condition_score WHERE $1='Drone'
            UNION ALL
            SELECT ma.id FROM market_accessories ma JOIN accessory_items a ON a.id=$2
                AND ma.accessory_id=a.accessory_id AND ma.condition_score=a.condition_score
                WHERE $1='Accessory'
        ), asks AS (
            SELECT mi.price FROM comparable c JOIN market_items mi ON mi.id=c.id
            WHERE mi.status IN ('Active','Watchlist') AND mi.created_at>=current_date-90
                AND mi.price>=CASE WHEN $1='Drone' THEN 500000 ELSE 1 END
        )
        SELECT statement_timestamp() AS as_of,
            (SELECT json_agg(p ORDER BY started DESC,period_no DESC) FROM periods p) AS periods,
            (SELECT json_agg(r ORDER BY reviewed_at DESC) FROM (
                SELECT listing_id,platform,reviewed_at,decision,reason,next_review::text
                FROM price_review_history WHERE kind=$1 AND item_id=$2
            ) r) AS reviews,
            (SELECT json_object_agg(listing_id,floor_price) FROM price_monitor
                WHERE kind=$1 AND item_id=$2 AND listing_id IS NOT NULL) AS floors,
            (SELECT percentile_disc(0.5) WITHIN GROUP (ORDER BY price) FROM asks) AS median,
            (SELECT count(*)::int FROM asks) AS samples
    `,[kind,id]);
    return data;
};
