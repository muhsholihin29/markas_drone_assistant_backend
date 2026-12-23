-- Enrich only captured sales. A legacy sale with no composition stays unknown.
ALTER TABLE sale_package_snapshots ALTER COLUMN package_key DROP NOT NULL;
UPDATE sale_package_snapshots s SET acquisition_id=i.stock_acquisition_id
FROM transaction_items i WHERE i.id=s.sale_drone_item_id;
CREATE FUNCTION capture_sale_package() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    SELECT i.stock_acquisition_id,sm.name INTO NEW.acquisition_id,NEW.sub_model_name_at_sale
    FROM transaction_items i LEFT JOIN drone_sub_models sm ON sm.id=NEW.drone_sub_model_id
    WHERE i.id=NEW.sale_drone_item_id;
    SELECT sum(x.price),CASE WHEN bool_and(x.cogs_status='KNOWN') THEN sum(x.cogs) END
    INTO NEW.sale_price_rp,NEW.cogs_rp
    FROM transaction_items d JOIN transaction_items x ON x.transaction_id=d.transaction_id
        AND (x.id=d.id OR x.package_drone_id=d.item_id)
    WHERE d.id=NEW.sale_drone_item_id;
    RETURN NEW;
END $$;
CREATE TRIGGER capture_sale BEFORE INSERT ON sale_package_snapshots
FOR EACH ROW EXECUTE FUNCTION capture_sale_package();
CREATE FUNCTION capture_sale_component() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    SELECT i.stock_acquisition_id,a.serial_number,CASE WHEN i.cogs_status='KNOWN' THEN i.cogs END
    INTO NEW.acquisition_id,NEW.serial_at_sale,NEW.cogs_rp
    FROM transaction_items i JOIN accessory_items a ON a.id=i.item_id WHERE i.id=NEW.sale_accessory_item_id;
    RETURN NEW;
END $$;
CREATE TRIGGER capture_sale_item BEFORE INSERT ON sale_package_items
FOR EACH ROW EXECUTE FUNCTION capture_sale_component();
