-- Run 002 through 005 in order in a single transaction under the inventory lock.
CREATE TABLE purchase_lots (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    purchase_transaction_id integer REFERENCES transactions,
    combo_id bigint UNIQUE REFERENCES purchase_combos,
    original_cost_rp numeric(14,0),
    purchase_date date,
    model_id integer REFERENCES drone_models,
    sub_model_id integer REFERENCES drone_sub_models,
    model_name text, sub_model_name text,
    verified_at timestamptz, verification_reason text
);
CREATE INDEX lots_purchase ON purchase_lots(purchase_transaction_id);
ALTER TABLE stock_acquisitions
    ADD COLUMN purchase_lot_id bigint REFERENCES purchase_lots,
    ADD COLUMN parent_acquisition_id bigint,
    ADD UNIQUE (id,purchase_lot_id),
    ADD FOREIGN KEY (parent_acquisition_id,purchase_lot_id) REFERENCES stock_acquisitions(id,purchase_lot_id),
    DROP CONSTRAINT stock_acquisitions_cost_source_check,
    ADD CHECK (cost_source IN ('PURCHASE','MANUAL','UNKNOWN','SPLIT')),
    ADD CHECK (cost_source <> 'SPLIT' OR (parent_acquisition_id IS NOT NULL AND purchase_item_id IS NULL
        AND original_cost_rp = 0 AND accessory_item_id IS NOT NULL));
CREATE INDEX acquisitions_lot ON stock_acquisitions(purchase_lot_id);
ALTER TABLE drone_package_operations ADD COLUMN drone_id integer REFERENCES drones,
    ADD COLUMN before_rp numeric, ADD COLUMN after_rp numeric;
ALTER TABLE drone_package_events DROP CONSTRAINT drone_package_events_check,
    ADD COLUMN event_type text, ADD COLUMN name_at_event text, ADD COLUMN serial_at_event text,
    ADD COLUMN cost_rp numeric, ADD COLUMN source_drone_id integer REFERENCES drones,
    ADD CHECK (from_drone_id IS DISTINCT FROM to_drone_id OR
        (source_drone_id IS NOT NULL AND coalesce(event_type,'') IN ('SPLIT','REVERSE_SPLIT')));
CREATE TABLE drone_sub_model_history (
    operation_id bigint REFERENCES drone_package_operations,
    drone_id integer REFERENCES drones,
    previous_id integer REFERENCES drone_sub_models, next_id integer REFERENCES drone_sub_models,
    previous_name text, next_name text, PRIMARY KEY(operation_id,drone_id)
);
ALTER TABLE stock_cost_adjustments DROP CONSTRAINT stock_cost_adjustments_cost_kind_check,
    ADD CHECK(cost_kind IN ('SPLIT','REVERSE_SPLIT','REALLOCATION','PURCHASE_COST','ESTABLISH_COST',
        'REPAIR','SUPPLIER_REFUND','COGS_CORRECTION')),
    ADD COLUMN purchase_lot_id bigint REFERENCES purchase_lots,
    ADD COLUMN operation_id bigint REFERENCES drone_package_operations;
ALTER TABLE stock_cost_adjustment_items ADD COLUMN before_rp numeric, ADD COLUMN after_rp numeric,
    ADD CHECK (after_rp >= 0 AND after_rp = before_rp + delta_rp);
CREATE INDEX adjustment_sale ON stock_cost_adjustment_items(affected_sale_item_id);
CREATE INDEX adjustment_acquisition ON stock_cost_adjustment_items(acquisition_id);
ALTER TABLE sale_package_snapshots ADD COLUMN acquisition_id bigint REFERENCES stock_acquisitions,
    ADD COLUMN sub_model_name_at_sale text, ADD COLUMN sale_price_rp numeric,
    ADD COLUMN cogs_rp numeric, ADD COLUMN verification_reason text;
ALTER TABLE sale_package_items ADD COLUMN acquisition_id bigint REFERENCES stock_acquisitions,
    ADD COLUMN serial_at_sale text, ADD COLUMN cogs_rp numeric;

-- Assign one lot per explicit combo, otherwise per independent unit. Never infer from current attachment.
CREATE FUNCTION assign_purchase_lot() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE line transaction_items; existing bigint; legacy boolean;
BEGIN
    IF NEW.purchase_lot_id IS NOT NULL THEN RETURN NEW; END IF;
    legacy := TG_OP='UPDATE' OR NEW.cost_source <> 'PURCHASE';
    SELECT * INTO line FROM transaction_items WHERE id=NEW.purchase_item_id;
    SELECT id INTO existing FROM purchase_lots WHERE combo_id=NEW.combo_id;
    IF existing IS NULL THEN
        INSERT INTO purchase_lots(purchase_transaction_id,combo_id,original_cost_rp,purchase_date)
        VALUES(line.transaction_id,NEW.combo_id,
            coalesce((SELECT total_cost_rp FROM purchase_combos WHERE id=NEW.combo_id),line.price,NEW.original_cost_rp),
            (SELECT date FROM transactions WHERE id=line.transaction_id))
        RETURNING id INTO existing;
    END IF;
    NEW.purchase_lot_id := existing;
    IF NEW.drone_id IS NOT NULL AND NOT legacy THEN
        UPDATE purchase_lots SET model_id=d.model_id,sub_model_id=d.sub_model_id,
            model_name=m.model_name,sub_model_name=s.name,verified_at=now()
        FROM drones d LEFT JOIN drone_models m ON m.id=d.model_id
        LEFT JOIN drone_sub_models s ON s.id=d.sub_model_id WHERE purchase_lots.id=existing AND d.id=NEW.drone_id;
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER assign_lot BEFORE INSERT OR UPDATE OF purchase_lot_id ON stock_acquisitions
FOR EACH ROW EXECUTE FUNCTION assign_purchase_lot();
UPDATE stock_acquisitions SET purchase_lot_id=NULL WHERE purchase_lot_id IS NULL;
SET CONSTRAINTS ALL IMMEDIATE;
ALTER TABLE stock_acquisitions ALTER COLUMN purchase_lot_id SET NOT NULL;
SET CONSTRAINTS ALL DEFERRED;
