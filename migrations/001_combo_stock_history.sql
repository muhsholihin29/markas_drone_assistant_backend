BEGIN;

CREATE TABLE IF NOT EXISTS purchase_combos (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    purchase_transaction_id integer NOT NULL REFERENCES transactions(id),
    label text NOT NULL,
    total_cost_rp numeric(14,0) NOT NULL CHECK (total_cost_rp >= 0),
    allocation_method text NOT NULL CHECK (allocation_method IN ('MANUAL', 'WEIGHTED')),
    confirmed_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS stock_acquisitions (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    drone_id integer REFERENCES drones(id),
    accessory_item_id integer REFERENCES accessory_items(id),
    purchase_item_id integer UNIQUE REFERENCES transaction_items(id),
    combo_id bigint REFERENCES purchase_combos(id),
    allocation_weight numeric CHECK (allocation_weight >= 0),
    original_cost_rp numeric(12,0) CHECK (original_cost_rp >= 0),
    cost_source text NOT NULL CHECK (cost_source IN ('PURCHASE', 'MANUAL', 'UNKNOWN')),
    received_at timestamptz,
    superseded_at timestamptz,
    CHECK (num_nonnulls(drone_id, accessory_item_id) = 1),
    CHECK ((original_cost_rp IS NULL) = (cost_source = 'UNKNOWN')),
    CHECK (combo_id IS NULL OR (purchase_item_id IS NOT NULL AND original_cost_rp IS NOT NULL))
);

CREATE UNIQUE INDEX IF NOT EXISTS stock_acquisitions_active_drone
    ON stock_acquisitions (drone_id) WHERE superseded_at IS NULL AND drone_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS stock_acquisitions_active_accessory
    ON stock_acquisitions (accessory_item_id)
    WHERE superseded_at IS NULL AND accessory_item_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS stock_acquisitions_combo ON stock_acquisitions (combo_id);

ALTER TABLE transaction_items
    ADD COLUMN IF NOT EXISTS stock_acquisition_id bigint REFERENCES stock_acquisitions(id),
    ADD COLUMN IF NOT EXISTS cogs_status text CHECK (cogs_status IN ('KNOWN', 'UNKNOWN')),
    ADD COLUMN IF NOT EXISTS package_drone_id integer REFERENCES drones(id);

CREATE TABLE IF NOT EXISTS drone_package_operations (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    request_id uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
    kind text NOT NULL CHECK (kind IN ('BASELINE', 'INBOUND', 'RECEIVE', 'EDIT', 'SALE', 'RETURN')),
    occurred_at timestamptz NOT NULL DEFAULT now(),
    actor_ref text,
    reason text
);

CREATE TABLE IF NOT EXISTS drone_package_events (
    operation_id bigint NOT NULL REFERENCES drone_package_operations(id),
    accessory_item_id integer NOT NULL REFERENCES accessory_items(id),
    from_drone_id integer REFERENCES drones(id),
    to_drone_id integer REFERENCES drones(id),
    PRIMARY KEY (operation_id, accessory_item_id),
    CHECK (from_drone_id IS DISTINCT FROM to_drone_id)
);
CREATE INDEX IF NOT EXISTS drone_package_events_from ON drone_package_events (from_drone_id);
CREATE INDEX IF NOT EXISTS drone_package_events_to ON drone_package_events (to_drone_id);

CREATE TABLE IF NOT EXISTS stock_reservations (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    sale_transaction_id integer NOT NULL REFERENCES transactions(id),
    acquisition_id bigint NOT NULL REFERENCES stock_acquisitions(id),
    reserved_at timestamptz NOT NULL DEFAULT now(),
    released_at timestamptz,
    release_reason text CHECK (release_reason IN ('CONFIRMED', 'CANCELLED', 'AMENDED')),
    CHECK ((released_at IS NULL) = (release_reason IS NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS stock_reservations_active
    ON stock_reservations (acquisition_id) WHERE released_at IS NULL;
CREATE INDEX IF NOT EXISTS stock_reservations_sale ON stock_reservations (sale_transaction_id);

CREATE TABLE IF NOT EXISTS sale_package_snapshots (
    sale_drone_item_id integer PRIMARY KEY REFERENCES transaction_items(id),
    drone_model_id integer REFERENCES drone_models(id),
    drone_sub_model_id integer REFERENCES drone_sub_models(id),
    model_name_at_sale text NOT NULL,
    package_key jsonb NOT NULL CHECK (jsonb_typeof(package_key) = 'array'),
    captured_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS sale_package_items (
    sale_drone_item_id integer NOT NULL REFERENCES sale_package_snapshots(sale_drone_item_id),
    sale_accessory_item_id integer NOT NULL UNIQUE REFERENCES transaction_items(id),
    accessory_catalog_id integer NOT NULL REFERENCES accessories(id),
    accessory_name_at_sale text NOT NULL,
    PRIMARY KEY (sale_drone_item_id, sale_accessory_item_id)
);

CREATE TABLE IF NOT EXISTS sale_refund_items (
    refund_transaction_item_id integer PRIMARY KEY REFERENCES transaction_items(id),
    original_sale_item_id integer NOT NULL REFERENCES transaction_items(id),
    refund_amount_rp numeric(12,0) NOT NULL CHECK (refund_amount_rp >= 0),
    stock_disposition text NOT NULL CHECK (stock_disposition IN ('MONEY_ONLY', 'INSPECTION', 'READY')),
    restocked_at timestamptz,
    CHECK (stock_disposition <> 'MONEY_ONLY' OR restocked_at IS NULL)
);
CREATE UNIQUE INDEX IF NOT EXISTS sale_refund_items_one_physical_return
    ON sale_refund_items (original_sale_item_id) WHERE stock_disposition <> 'MONEY_ONLY';

CREATE TABLE IF NOT EXISTS inventory_commands (
    request_id uuid PRIMARY KEY,
    operation text NOT NULL,
    payload jsonb NOT NULL,
    result jsonb NOT NULL,
    completed_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS purchase_return_items (
    return_transaction_item_id integer PRIMARY KEY REFERENCES transaction_items(id),
    purchase_item_id integer NOT NULL UNIQUE REFERENCES transaction_items(id)
);

CREATE TABLE IF NOT EXISTS stock_cost_adjustments (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    cost_kind text NOT NULL CHECK (cost_kind IN ('REALLOCATION', 'PURCHASE_COST', 'ESTABLISH_COST')),
    reason text NOT NULL CHECK (length(btrim(reason)) > 0),
    actor_ref text,
    source_transaction_id integer UNIQUE REFERENCES transactions(id),
    occurred_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS stock_cost_adjustment_items (
    adjustment_id bigint NOT NULL REFERENCES stock_cost_adjustments(id),
    acquisition_id bigint NOT NULL REFERENCES stock_acquisitions(id),
    affected_sale_item_id integer REFERENCES transaction_items(id),
    delta_rp numeric(12,0) NOT NULL,
    PRIMARY KEY (adjustment_id, acquisition_id)
);

-- Attribute legacy cost only where exactly one successful purchase identifies the unit.
WITH purchased AS (
    SELECT ti.item_type, ti.item_id, min(ti.id) AS line_id
    FROM transaction_items ti
    JOIN transactions t ON t.id = ti.transaction_id
    WHERE t.type = 'PURCHASE' AND t.status = 'SUCCESS' AND ti.quantity = 1
      AND ti.price >= 0
    GROUP BY ti.item_type, ti.item_id
    HAVING count(*) = 1
), legacy AS (
    SELECT d.id AS drone_id, NULL::integer AS accessory_item_id, p.line_id,
           CASE WHEN ti.price = d.purchase_price THEN ti.price END AS cost
    FROM drones d
    LEFT JOIN purchased p ON p.item_type = 'Drone' AND p.item_id = d.id
    LEFT JOIN transaction_items ti ON ti.id = p.line_id
    UNION ALL
    SELECT NULL, a.id, p.line_id,
           CASE WHEN ti.price = a.purchase_price THEN ti.price END
    FROM accessory_items a
    LEFT JOIN purchased p ON p.item_type = 'Accessory' AND p.item_id = a.id
    LEFT JOIN transaction_items ti ON ti.id = p.line_id
)
INSERT INTO stock_acquisitions
    (drone_id, accessory_item_id, purchase_item_id, original_cost_rp, cost_source, received_at)
SELECT drone_id, accessory_item_id, line_id, cost,
       CASE WHEN cost IS NULL THEN 'UNKNOWN' ELSE 'PURCHASE' END, now()
FROM legacy
ON CONFLICT DO NOTHING;

-- Fixed identity keeps the opening inventory immutable on migration retries.
WITH opening AS (
    INSERT INTO drone_package_operations (request_id, kind, reason)
    VALUES ('a2451112-991f-4eeb-ab17-22278b009000', 'BASELINE', 'Posisi stok saat migrasi')
    ON CONFLICT (request_id) DO NOTHING
    RETURNING id
)
INSERT INTO drone_package_events (operation_id, accessory_item_id, to_drone_id)
SELECT opening.id, a.id, a.drone_id
FROM opening CROSS JOIN accessory_items a
WHERE a.drone_id IS NOT NULL;

CREATE OR REPLACE FUNCTION record_drone_package_event() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    origin integer;
    operation_key bigint;
BEGIN
    IF TG_OP = 'UPDATE' THEN
        origin := OLD.drone_id;
    END IF;
    IF origin IS NOT DISTINCT FROM NEW.drone_id THEN
        RETURN NEW;
    END IF;

    SELECT nullif(current_setting('markas.package_operation', true), '')::bigint
    INTO operation_key;

    IF operation_key IS NULL THEN
        INSERT INTO drone_package_operations (kind)
        VALUES (CASE WHEN TG_OP = 'INSERT' THEN 'RECEIVE' ELSE 'EDIT' END)
        RETURNING id INTO operation_key;
    END IF;

    INSERT INTO drone_package_events (operation_id, accessory_item_id, from_drone_id, to_drone_id)
    VALUES (operation_key, NEW.id, origin, NEW.drone_id);
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS record_drone_package_event ON accessory_items;
CREATE TRIGGER record_drone_package_event
AFTER INSERT OR UPDATE OF drone_id ON accessory_items
FOR EACH ROW EXECUTE FUNCTION record_drone_package_event();

CREATE OR REPLACE FUNCTION validate_purchase_combo(combo_key bigint) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
    IF combo_key IS NULL THEN RETURN; END IF;
    IF NOT EXISTS (
        SELECT 1 FROM purchase_combos combo
        JOIN transactions purchase ON purchase.id = combo.purchase_transaction_id AND purchase.type = 'PURCHASE'
        JOIN stock_acquisitions acquisition ON acquisition.combo_id = combo.id
        JOIN transaction_items line ON line.id = acquisition.purchase_item_id
        WHERE combo.id = combo_key
        GROUP BY combo.id, combo.total_cost_rp
        HAVING count(*) FILTER (WHERE acquisition.drone_id IS NOT NULL) = 1
           AND count(*) FILTER (WHERE acquisition.accessory_item_id IS NOT NULL) >= 1
           AND sum(acquisition.original_cost_rp) = combo.total_cost_rp
           AND bool_and(line.transaction_id = combo.purchase_transaction_id AND line.quantity = 1 AND (
               (line.item_type = 'Drone' AND line.item_id = acquisition.drone_id) IS TRUE OR
               (line.item_type = 'Accessory' AND line.item_id = acquisition.accessory_item_id) IS TRUE
           ))
    ) THEN
        RAISE EXCEPTION 'Komposisi atau alokasi Combo % tidak valid', combo_key USING ERRCODE = '23514';
    END IF;
END;
$$;

CREATE OR REPLACE FUNCTION check_purchase_combo_event() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF TG_TABLE_NAME = 'purchase_combos' THEN
        PERFORM validate_purchase_combo(NEW.id);
    ELSIF TG_OP = 'DELETE' THEN
        PERFORM validate_purchase_combo(OLD.combo_id);
    ELSE
        PERFORM validate_purchase_combo(NEW.combo_id);
        IF TG_OP = 'UPDATE' AND OLD.combo_id IS DISTINCT FROM NEW.combo_id THEN
            PERFORM validate_purchase_combo(OLD.combo_id);
        END IF;
    END IF;
    RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS validate_combo_header ON purchase_combos;
CREATE CONSTRAINT TRIGGER validate_combo_header
AFTER INSERT OR UPDATE ON purchase_combos DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION check_purchase_combo_event();

DROP TRIGGER IF EXISTS validate_combo_acquisition ON stock_acquisitions;
CREATE CONSTRAINT TRIGGER validate_combo_acquisition
AFTER INSERT OR UPDATE OR DELETE ON stock_acquisitions DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION check_purchase_combo_event();

COMMIT;
