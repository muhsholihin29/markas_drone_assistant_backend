CREATE FUNCTION capture_component() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    NEW.event_type := coalesce(NEW.event_type, CASE WHEN NEW.from_drone_id IS NULL THEN 'ATTACH'
        WHEN NEW.to_drone_id IS NULL THEN 'DETACH' ELSE 'TRANSFER' END);
    SELECT c.name,a.serial_number,a.purchase_price INTO NEW.name_at_event,NEW.serial_at_event,NEW.cost_rp
    FROM accessory_items a LEFT JOIN accessories c ON c.id=a.accessory_id WHERE a.id=NEW.accessory_item_id;
    RETURN NEW;
END $$;
CREATE TRIGGER component_snapshot BEFORE INSERT ON drone_package_events
FOR EACH ROW EXECUTE FUNCTION capture_component();

CREATE FUNCTION verify_allocation() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE key_id bigint; h stock_cost_adjustments;
BEGIN
    IF TG_TABLE_NAME='stock_cost_adjustments' THEN key_id:=NEW.id;
    ELSE key_id:=coalesce(NEW.adjustment_id,OLD.adjustment_id); END IF;
    SELECT * INTO h FROM stock_cost_adjustments WHERE id=key_id;
    IF h.cost_kind IN ('SPLIT','REALLOCATION','REVERSE_SPLIT') AND NOT EXISTS (
        SELECT 1 FROM stock_cost_adjustment_items i JOIN stock_acquisitions a ON a.id=i.acquisition_id
        WHERE i.adjustment_id=h.id HAVING count(*)>=2 AND sum(i.delta_rp)=0
            AND bool_and(a.purchase_lot_id=h.purchase_lot_id) IS TRUE
    ) THEN RAISE EXCEPTION 'Alokasi tidak seimbang atau lintas pembelian'; END IF;
    RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER balanced_header AFTER INSERT OR UPDATE ON stock_cost_adjustments
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION verify_allocation();
CREATE CONSTRAINT TRIGGER balanced_detail AFTER INSERT OR UPDATE OR DELETE ON stock_cost_adjustment_items
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION verify_allocation();

CREATE VIEW v_stock_effective_cost AS
SELECT a.*, CASE WHEN original_cost_rp IS NOT NULL OR j.established THEN
    coalesce(original_cost_rp,0)+coalesce(j.delta,0) END AS effective_cost_rp,
    coalesce(d.status,x.status) AS status
FROM stock_acquisitions a LEFT JOIN drones d ON d.id=a.drone_id
LEFT JOIN accessory_items x ON x.id=a.accessory_item_id
LEFT JOIN LATERAL (
    SELECT sum(i.delta_rp) delta,bool_or(h.cost_kind='ESTABLISH_COST') established
    FROM stock_cost_adjustment_items i JOIN stock_cost_adjustments h ON h.id=i.adjustment_id
    WHERE i.acquisition_id=a.id
) j ON true WHERE a.superseded_at IS NULL;

CREATE VIEW v_drone_current_package AS
SELECT d.id drone_id,d.sub_model_id,d.purchase_price body_rp,
    d.purchase_price+coalesce(sum(x.purchase_price),0) package_rp
FROM drones d LEFT JOIN accessory_items x ON x.drone_id=d.id GROUP BY d.id;

CREATE VIEW v_purchase_lot_balance AS
SELECT purchase_lot_id,CASE WHEN count(effective_cost_rp)=count(*) THEN sum(effective_cost_rp) END allocated_rp,
    sum(effective_cost_rp) FILTER(WHERE status NOT IN ('Sold','Returned','Inbound')) stock_rp,
    count(*) FILTER(WHERE effective_cost_rp IS NULL) unknown_units
FROM v_stock_effective_cost GROUP BY purchase_lot_id;

CREATE VIEW v_effective_items AS
SELECT i.*,CASE WHEN j.established THEN j.delta
    WHEN i.cogs_status IS DISTINCT FROM 'UNKNOWN' THEN i.cogs+coalesce(j.delta,0) END effective_cogs
FROM transaction_items i LEFT JOIN (
    SELECT affected_sale_item_id,sum(delta_rp) delta,bool_or(h.cost_kind='ESTABLISH_COST') established
    FROM stock_cost_adjustment_items d JOIN stock_cost_adjustments h ON h.id=d.adjustment_id
    WHERE affected_sale_item_id IS NOT NULL GROUP BY affected_sale_item_id
) j ON j.affected_sale_item_id=i.id;
CREATE VIEW v_effective_transactions AS
SELECT t.*,t.total_cogs+coalesce(j.delta,0) effective_cogs FROM transactions t LEFT JOIN (
    SELECT transaction_id,sum(effective_cogs-coalesce(cogs,0)) delta FROM v_effective_items GROUP BY transaction_id
) j ON j.transaction_id=t.id;

CREATE VIEW v_drone_package_timeline AS
SELECT o.id,o.kind,o.occurred_at,o.reason,o.actor_ref,o.drone_id,o.before_rp,o.after_rp,
    e.accessory_item_id,e.from_drone_id,e.to_drone_id,e.source_drone_id,e.event_type,e.cost_rp,
    coalesce(e.name_at_event,c.name) name,coalesce(e.serial_at_event,a.serial_number) serial_number,
    h.previous_name,h.next_name
FROM drone_package_operations o LEFT JOIN drone_package_events e ON e.operation_id=o.id
LEFT JOIN accessory_items a ON a.id=e.accessory_item_id LEFT JOIN accessories c ON c.id=a.accessory_id
LEFT JOIN drone_sub_model_history h ON h.operation_id=o.id;
