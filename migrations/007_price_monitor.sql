BEGIN;
SET LOCAL lock_timeout='2s';
SET LOCAL statement_timeout='10s';

CREATE TABLE price_protection (
    kind text NOT NULL CHECK(kind IN ('Drone','Accessory','Bundle')),
    item_id int NOT NULL,
    target_profit numeric(15,0) NOT NULL CHECK(target_profit>=0),
    min_profit numeric(15,0) NOT NULL CHECK(min_profit>=0),
    min_roi numeric(7,2) NOT NULL CHECK(min_roi>=0),
    revision int NOT NULL DEFAULT 1,
    PRIMARY KEY(kind,item_id)
);

CREATE TABLE price_review_history (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    kind text NOT NULL, item_id int NOT NULL, listing_id int NOT NULL,
    reviewed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    recommendation text NOT NULL,
    decision text NOT NULL CHECK(decision IN ('HOLD','OPTIMIZE','REPRICE')),
    reason text NOT NULL CHECK(length(trim(reason)) BETWEEN 1 AND 500),
    price numeric NOT NULL, new_price numeric, floor_price numeric,
    profit numeric, platform text NOT NULL, next_review date,
    basis text NOT NULL,
    CHECK ((decision='REPRICE')=(new_price IS NOT NULL)),
    CHECK ((decision='REPRICE')=(next_review IS NULL))
);
CREATE INDEX review_by_listing ON price_review_history(kind,item_id,listing_id,id DESC);

CREATE FUNCTION price_review_slot(d date) RETURNS date LANGUAGE sql IMMUTABLE STRICT AS $$
    SELECT CASE WHEN extract(day FROM d)=1 THEN d
        WHEN extract(day FROM d)<=15 THEN date_trunc('month',d::timestamp)::date+14
        ELSE (date_trunc('month',d::timestamp)+interval '1 month')::date END
$$;

CREATE VIEW price_monitor AS
WITH ready AS (
    SELECT item_type,item_id,coalesce(max(effective_until) FILTER(WHERE status IS DISTINCT FROM 'Ready'),
           min(effective_from)) AS since
    FROM estimated_sell_price_history GROUP BY item_type,item_id
), units AS (
    SELECT 'Drone' AS kind,d.id AS item_id,concat_ws(' ',dm.model_name,sm.name) AS name,
           d.purchase_date,d.purchase_price AS cost,d.est_sell_price AS estimate,true AS standalone
    FROM drones d JOIN drone_models dm ON dm.id=d.model_id
    LEFT JOIN drone_sub_models sm ON sm.id=d.sub_model_id WHERE d.status='Ready'
    UNION ALL
    SELECT 'Accessory',a.id,m.name,a.purchase_date,a.purchase_price,a.est_sell_price,a.drone_id IS NULL
    FROM accessory_items a JOIN accessories m ON m.id=a.accessory_id WHERE a.status='Ready'
), stock AS (
    SELECT u.*,r.since FROM units u JOIN ready r ON r.item_type=u.kind AND r.item_id=u.item_id
), offers AS (
    SELECT s.*,NULL::text AS components FROM stock s
    UNION ALL
    SELECT 'Bundle',b.id,b.name,min(s.purchase_date),
           CASE WHEN bool_and(coalesce(s.cost,0)>0) THEN sum(s.cost) END,NULL,true,max(s.since),
           string_agg(s.kind||s.item_id,',' ORDER BY s.kind,s.item_id)
    FROM bundle_presets b JOIN bundle_preset_items bi ON bi.bundle_id=b.id
    LEFT JOIN stock s ON lower(s.kind)=lower(bi.item_type) AND s.item_id=bi.item_id
    GROUP BY b.id,b.name HAVING bool_and(s.item_id IS NOT NULL)
), details AS (
    SELECT s.kind,s.item_id,s.name,s.cost,s.estimate,h.listing_id,h.platform,h.platform_price AS price,
        coalesce(h.admin_fee_pct,0) AS fee_pct,coalesce(h.flat_fee,0) AS flat_fee,
        coalesce(p.min_profit,0) AS min_profit,coalesce(p.min_roi,0) AS min_roi,
        coalesce(p.target_profit,0) AS target_profit,
        (statement_timestamp() AT TIME ZONE 'Asia/Jakarta')::date AS today,
        s.purchase_date, greatest(l.started,s.since) AS observed_since,
        concat_ws('|',h.id,s.cost,s.estimate,extract(epoch FROM s.since),s.components,coalesce(p.revision,0)) AS basis
    FROM offers s
    LEFT JOIN marketplace_price_history h ON h.item_type=s.kind AND h.item_id=s.item_id AND h.effective_until IS NULL
    LEFT JOIN stock_price_periods l ON l.item_type=s.kind AND l.item_id=s.item_id AND l.listing_id=h.listing_id AND l.ended IS NULL
    LEFT JOIN price_protection p ON p.kind=s.kind AND p.item_id=s.item_id
    WHERE h.id IS NOT NULL OR s.standalone AND s.kind <> 'Bundle'
), terms AS (
    SELECT d.*,today-purchase_date AS stock_days,
        CASE WHEN price>0 THEN greatest(0,floor(extract(epoch FROM (statement_timestamp()-observed_since))/86400)::int) END AS price_days,
        CASE WHEN today-purchase_date>90 THEN 14 WHEN today-purchase_date>60 THEN 21 ELSE 30 END AS min_days,
        CASE WHEN price>0 AND fee_pct>=0 AND fee_pct<100 AND flat_fee>=0
            THEN round(price*(1-fee_pct/100)-flat_fee) END AS proceeds,
        CASE WHEN cost>0 AND fee_pct>=0 AND fee_pct<100 AND flat_fee>=0
            THEN ceil((cost+greatest(min_profit,ceil(cost*min_roi/100))+flat_fee)/(1-fee_pct/100)) END AS floor_price
    FROM details d
), schedule AS (
    SELECT t.*,CASE WHEN cost>0 THEN proceeds-cost END AS profit,
        CASE WHEN price_days IS NOT NULL THEN greatest(
            price_review_slot(((observed_since AT TIME ZONE 'Asia/Jakarta')::date+min_days)),
            CASE WHEN r.basis=t.basis THEN r.next_review END) END AS due,
        concat(t.basis,':',coalesce(r.id,0)) AS version,
        CASE WHEN r.basis=t.basis THEN r.decision END AS last_decision,
        CASE WHEN r.basis=t.basis THEN r.reason END AS last_reason
    FROM terms t LEFT JOIN LATERAL (
        SELECT * FROM price_review_history x
        WHERE x.kind=t.kind AND x.item_id=t.item_id AND x.listing_id=t.listing_id
        ORDER BY id DESC LIMIT 1
    ) r ON true
)
SELECT s.*,CASE
    WHEN price>0 AND (proceeds IS NULL OR price<floor_price OR profit<=0) THEN 'RISK'
    WHEN price_days IS NULL OR floor_price IS NULL THEN 'OPTIMIZE'
    WHEN today<due OR price_days<min_days THEN 'HOLD'
    WHEN profit<target_profit OR proceeds<estimate THEN 'OPTIMIZE'
    ELSE 'REVIEW' END AS status
FROM schedule s;
COMMIT;
