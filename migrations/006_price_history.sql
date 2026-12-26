BEGIN;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '10s';
-- Serialize the initial snapshot with writes. Never infer a listing date from purchase_date.
LOCK TABLE drones, accessory_items, marketplace_links, bundle_marketplace_links IN SHARE ROW EXCLUSIVE MODE;

CREATE TABLE estimated_sell_price_history (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    item_type text NOT NULL, item_id int NOT NULL,
    est_sell_price numeric, status text,
    effective_from timestamptz NOT NULL, effective_until timestamptz,
    baseline boolean NOT NULL DEFAULT false,
    CHECK (effective_until >= effective_from)
);
CREATE UNIQUE INDEX estimate_current ON estimated_sell_price_history(item_type,item_id)
    WHERE effective_until IS NULL;
CREATE INDEX estimate_timeline ON estimated_sell_price_history(item_type,item_id,id);

CREATE TABLE marketplace_price_history (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    item_type text NOT NULL, item_id int NOT NULL, listing_id int NOT NULL,
    platform text NOT NULL, url text, platform_price numeric,
    admin_fee_pct numeric, flat_fee numeric,
    effective_from timestamptz NOT NULL, effective_until timestamptz,
    baseline boolean NOT NULL DEFAULT false,
    CHECK (effective_until >= effective_from)
);
-- Listing IDs are local to their source table. History survives listing deletion.
CREATE UNIQUE INDEX listing_current ON marketplace_price_history(item_type,item_id,listing_id)
    WHERE effective_until IS NULL;
CREATE INDEX listing_timeline ON marketplace_price_history(item_type,item_id,listing_id,id);

CREATE FUNCTION record_stock_valuation() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
    kind text := TG_ARGV[0];
    ts timestamptz := clock_timestamp();
BEGIN
    IF TG_OP='UPDATE' AND (OLD.est_sell_price,OLD.status)
        IS NOT DISTINCT FROM (NEW.est_sell_price,NEW.status) THEN RETURN NULL; END IF;
    IF TG_OP <> 'INSERT' THEN
        UPDATE estimated_sell_price_history SET effective_until=ts
        WHERE item_type=kind AND item_id=OLD.id AND effective_until IS NULL;
    END IF;
    IF TG_OP <> 'DELETE' THEN
        INSERT INTO estimated_sell_price_history(item_type,item_id,est_sell_price,status,effective_from)
        VALUES(kind,NEW.id,NEW.est_sell_price,NEW.status,ts);
    ELSE
        UPDATE marketplace_price_history SET effective_until=ts
        WHERE item_type=kind AND item_id=OLD.id AND effective_until IS NULL;
    END IF;
    RETURN NULL;
END $$;

CREATE FUNCTION record_listing_price() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
    ts timestamptz := clock_timestamp();
    kind text;
    owner_id int;
BEGIN
    IF TG_OP='UPDATE' AND (OLD.platform,OLD.url,OLD.platform_price,OLD.admin_fee_pct,OLD.flat_fee)
        IS NOT DISTINCT FROM (NEW.platform,NEW.url,NEW.platform_price,NEW.admin_fee_pct,NEW.flat_fee)
        AND (to_jsonb(OLD)->'item_id',to_jsonb(OLD)->'item_type',to_jsonb(OLD)->'bundle_id')
        IS NOT DISTINCT FROM (to_jsonb(NEW)->'item_id',to_jsonb(NEW)->'item_type',to_jsonb(NEW)->'bundle_id')
        THEN RETURN NULL; END IF;
    IF TG_OP <> 'INSERT' THEN
        IF TG_TABLE_NAME='bundle_marketplace_links' THEN
            kind := 'Bundle'; owner_id := OLD.bundle_id;
        ELSE
            kind := OLD.item_type; owner_id := OLD.item_id;
        END IF;
        UPDATE marketplace_price_history SET effective_until=ts
        WHERE item_type=kind AND item_id=owner_id AND listing_id=OLD.id AND effective_until IS NULL;
    END IF;
    IF TG_OP <> 'DELETE' THEN
        IF TG_TABLE_NAME='bundle_marketplace_links' THEN
            kind := 'Bundle'; owner_id := NEW.bundle_id;
        ELSE
            kind := NEW.item_type; owner_id := NEW.item_id;
        END IF;
        INSERT INTO marketplace_price_history(item_type,item_id,listing_id,platform,url,
            platform_price,admin_fee_pct,flat_fee,effective_from)
        VALUES(kind,owner_id,NEW.id,NEW.platform,NEW.url,NEW.platform_price,
            NEW.admin_fee_pct,NEW.flat_fee,ts);
    END IF;
    RETURN NULL;
END $$;

INSERT INTO estimated_sell_price_history(item_type,item_id,est_sell_price,status,effective_from,baseline)
SELECT 'Drone',id,est_sell_price,status,statement_timestamp(),true FROM drones
UNION ALL SELECT 'Accessory',id,est_sell_price,status,statement_timestamp(),true FROM accessory_items;

INSERT INTO marketplace_price_history(item_type,item_id,listing_id,platform,url,
    platform_price,admin_fee_pct,flat_fee,effective_from,baseline)
SELECT item_type,item_id,id,platform,url,platform_price,admin_fee_pct,flat_fee,statement_timestamp(),true
FROM marketplace_links
UNION ALL SELECT 'Bundle',bundle_id,id,platform,url,platform_price,admin_fee_pct,flat_fee,statement_timestamp(),true
FROM bundle_marketplace_links;

CREATE TRIGGER drone_valuation AFTER INSERT OR UPDATE OR DELETE ON drones
FOR EACH ROW EXECUTE FUNCTION record_stock_valuation('Drone');
CREATE TRIGGER accessory_valuation AFTER INSERT OR UPDATE OR DELETE ON accessory_items
FOR EACH ROW EXECUTE FUNCTION record_stock_valuation('Accessory');
CREATE TRIGGER listing_price AFTER INSERT OR UPDATE OR DELETE ON marketplace_links
FOR EACH ROW EXECUTE FUNCTION record_listing_price();
CREATE TRIGGER bundle_listing_price AFTER INSERT OR UPDATE OR DELETE ON bundle_marketplace_links
FOR EACH ROW EXECUTE FUNCTION record_listing_price();

-- Collapse status-only and fee-only edits when measuring consecutive price periods.
CREATE VIEW stock_price_periods AS
WITH events AS (
    SELECT item_type,item_id,listing_id,platform,url,platform_price AS price,
           id,effective_from,effective_until,baseline FROM marketplace_price_history
    UNION ALL
    SELECT item_type,item_id,NULL,NULL,NULL,est_sell_price,id,effective_from,effective_until,baseline
    FROM estimated_sell_price_history
), changes AS (
    SELECT *, CASE WHEN lag(price) OVER w IS DISTINCT FROM price
        OR lag(platform) OVER w IS DISTINCT FROM platform
        OR lag(url) OVER w IS DISTINCT FROM url
        OR lag(effective_until) OVER w IS DISTINCT FROM effective_from THEN 1 ELSE 0 END AS changed
    FROM events WINDOW w AS (PARTITION BY item_type,item_id,listing_id ORDER BY id)
), periods AS (
    SELECT *,sum(changed) OVER (PARTITION BY item_type,item_id,listing_id ORDER BY id) AS period_no
    FROM changes
)
SELECT item_type,item_id,listing_id,platform,price,period_no,min(effective_from) AS started,
       CASE WHEN bool_and(effective_until IS NOT NULL) THEN max(effective_until) END AS ended,
       bool_or(baseline) AS baseline
FROM periods GROUP BY item_type,item_id,listing_id,platform,price,period_no;
COMMIT;
