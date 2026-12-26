// Facebook asking prices are a cross-channel reference, not completed sales.
const MIN_SAMPLES = 3;
const DROP = 0.10;
const GAP = 0.08;

const benchmarks = `
WITH market AS (
    SELECT mi.id,mi.price,mi.created_at,
        nullif(trim(mi.author_id::text),'') AS seller,
        nullif(split_part(trim(mi.link),'?',1),'') AS url,
        mi.created_at >= statement_timestamp()-interval '30 days' AS recent
    FROM market_items mi
    WHERE mi.status IN ('Active','Watchlist')
        AND mi.source_platform IN ('Facebook Marketplace','Facebook Group')
        AND mi.created_at BETWEEN statement_timestamp()-interval '60 days' AND statement_timestamp()
        AND mi.price>0
), matches AS (
    SELECT 'Drone' AS kind,d.id AS item_id,m.*,d.condition AS own_condition,md.condition AS market_condition
    FROM market m JOIN market_drones md USING(id)
    JOIN drones d ON d.model_id=md.drone_model_id AND d.sub_model_id=md.sub_model_id
        AND d.condition_score=md.condition_score
    WHERE d.status='Ready' AND m.price>=500000
    UNION ALL
    SELECT 'Accessory',a.id,m.*,a.condition,ma.condition
    FROM market m JOIN market_accessories ma USING(id)
    JOIN accessory_items a ON a.accessory_id=ma.accessory_id AND a.condition_score=ma.condition_score
    WHERE a.status='Ready'
), unique_links AS (
    SELECT DISTINCT ON (kind,item_id,url) *
    FROM matches m
    WHERE url IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM marketplace_price_history h
        WHERE split_part(trim(h.url),'?',1)=m.url
    ) AND CASE
        WHEN lower(own_condition) IN ('new','baru') THEN lower(market_condition) IN ('new','baru')
        WHEN lower(own_condition)='bekas' THEN lower(market_condition) LIKE 'bekas%'
            OR lower(market_condition) IN ('mulus / like new','like new','used')
        ELSE false END
    ORDER BY kind,item_id,url,created_at DESC,id DESC
), offers AS (
    SELECT DISTINCT ON (kind,item_id,recent,coalesce('seller:'||seller,url)) *
    FROM unique_links
    ORDER BY kind,item_id,recent,coalesce('seller:'||seller,url),created_at DESC,id DESC
)
SELECT kind,item_id,count(*) FILTER (WHERE recent)::int AS samples,
    count(*) FILTER (WHERE NOT recent)::int AS prior_samples,
    percentile_cont(0.5) WITHIN GROUP (ORDER BY price) FILTER (WHERE recent) AS median,
    percentile_cont(0.5) WITHIN GROUP (ORDER BY price) FILTER (WHERE NOT recent) AS prior
FROM offers GROUP BY kind,item_id`;

function signal(item, ref) {
    if (!ref || ref.samples<MIN_SAMPLES || !(ref.median>0) || !(item.proceeds>0) ||
        !item.listing_id || !item.floor_price || item.status==='RISK' ||
        (item.status==='HOLD' && item.last_decision)) return null;
    const gap = (ref.median-item.proceeds)/item.proceeds;
    const trend = ref.prior_samples>=MIN_SAMPLES && ref.prior>0
        ? (ref.median-ref.prior)/ref.prior : null;
    // During initial observation, only surface material market moves and upside.
    let type;
    if (trend!==null && trend<=-DROP) type='DROP';
    else if (gap>=GAP) type='UPSIDE';
    else if (item.status!=='HOLD' && gap<=-GAP) type='PREMIUM';
    else return null;
    return {type, median:ref.median, samples:ref.samples, gap_pct:Math.round(gap*1000)/10,
        prior:trend===null?null:ref.prior, prior_samples:ref.prior_samples,
        trend_pct:trend===null?null:Math.round(trend*1000)/10};
}

async function addCompetitorAlerts(db,items) {
    const {rows}=await db.query(benchmarks);
    const lookup=new Map(rows.map(r=>[r.kind+':'+r.item_id,r]));
    for (const item of items) {
        item.competitor=signal(item,lookup.get(item.kind+':'+item.item_id));
    }
}
module.exports={addCompetitorAlerts,signal,benchmarks};
