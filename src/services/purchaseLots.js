const stock = require('./comboStock');

async function beginEdit(client, droneId, reason) {
    await stock.packageOperation(client,'EDIT',reason);
    const { rows:[operation] } = await client.query(
        `UPDATE drone_package_operations o SET drone_id=p.drone_id,before_rp=p.package_rp
         FROM v_drone_current_package p WHERE p.drone_id=$1
         AND o.id=current_setting('markas.package_operation')::bigint RETURNING o.id`,[droneId]);
    return operation.id;
}

async function finishEdit(client, operationId, previous) {
    await client.query(
        `UPDATE drone_package_operations o SET after_rp=p.package_rp
         FROM v_drone_current_package p WHERE p.drone_id=o.drone_id AND o.id=$1`,[operationId]);
    if (!previous) return;
    await client.query(
        `INSERT INTO drone_sub_model_history(operation_id,drone_id,previous_id,next_id,previous_name,next_name)
         SELECT $1,d.id,$2,d.sub_model_id,b.name,n.name FROM drones d
         LEFT JOIN drone_sub_models b ON b.id=$2 LEFT JOIN drone_sub_models n ON n.id=d.sub_model_id
         WHERE d.id=$3 AND d.sub_model_id IS DISTINCT FROM $2`,[operationId,previous.sub_model_id,previous.id]);
}

async function journal(client, kind, reason, entries, operationId=null) {
    const lots = new Set(entries.map(entry=>entry.unit.purchase_lot_id));
    const {rows:[header]} = await client.query(
        `INSERT INTO stock_cost_adjustments(cost_kind,reason,purchase_lot_id,operation_id)
         VALUES($1,$2,$3,$4) RETURNING id`,[kind,reason,lots.size===1 ? entries[0].unit.purchase_lot_id : null,operationId]);
    for (const {unit,itemType,target} of entries) {
        const before = Number(unit.acquisition_cost ?? unit.accumulated_delta);
        const {rows:[sale]} = unit.status==='Sold' ? await client.query(
            `SELECT i.id FROM transaction_items i JOIN transactions t ON t.id=i.transaction_id
             WHERE i.stock_acquisition_id=$1 AND t.type='SALE' AND t.status='SUCCESS'
             AND NOT EXISTS(SELECT 1 FROM sale_refund_items r WHERE r.original_sale_item_id=i.id
                AND r.stock_disposition<>'MONEY_ONLY') ORDER BY i.id DESC LIMIT 1`,[unit.acquisition_id]) : {rows:[]};
        if (unit.status==='Sold' && !sale) throw stock.conflict('Rekonsiliasi penjualan lama sebelum koreksi HPP');
        await client.query(
            `INSERT INTO stock_cost_adjustment_items(adjustment_id,acquisition_id,affected_sale_item_id,delta_rp,before_rp,after_rp)
             VALUES($1,$2,$3,$4,$5,$6)`,[header.id,unit.acquisition_id,sale?.id,target-before,before,target]);
        await client.query(`UPDATE ${stock.stockTable(itemType)} SET purchase_price=$2 WHERE id=$1`,[unit.id,target]);
    }
    return header.id;
}

async function recordEvent(client, operationId, drone, accessoryId, type) {
    await client.query(
        `INSERT INTO drone_package_events(operation_id,accessory_item_id,source_drone_id,event_type)
         VALUES($1,$2,$3,$4) ON CONFLICT(operation_id,accessory_item_id)
         DO UPDATE SET source_drone_id=excluded.source_drone_id,event_type=excluded.event_type`,
        [operationId,accessoryId,drone.id,type]);
}

async function checkCompatibility(client,modelId,accessoryId) {
    const {rowCount} = await client.query(
        `SELECT id FROM accessories WHERE id=$1 AND EXISTS (
            SELECT 1 FROM jsonb_array_elements_text(compatible_drone_model_ids) AS v(id) WHERE v.id=$2::text
        )`,[stock.id(accessoryId),modelId]);
    if (!rowCount) throw stock.conflict('Aksesori tidak sesuai dengan model drone');
}

async function split(client, drone, items, operationId, loose=false) {
    if (!items.length || !['Ready','Sold','Repair'].includes(drone.status) || drone.acquisition_cost==null) {
        throw stock.conflict('Periksa status dan modal asal sebelum membagi paket');
    }
    const total = items.reduce((sum,i)=>sum+stock.rupiah(i.purchase_price??0),0);
    const remaining = Number(drone.acquisition_cost)-total;
    if (remaining<0) throw stock.conflict('Alokasi aksesori melebihi sisa modal paket');
    const entries = [{unit:drone,itemType:'Drone',target:remaining}];
    const ids = [];
    for (const item of items) {
        await checkCompatibility(client,drone.model_id,item.acc_model_id);
        const cost = stock.rupiah(item.purchase_price??0);
        const {rows:[accessory]} = await client.query(
            `INSERT INTO accessory_items(serial_number,status,condition,condition_score,notes,est_sell_price,
                purchase_price,drone_id,accessory_id,purchase_date)
             VALUES($1,'Ready',$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
            [item.serial_number??'',item.condition||drone.condition,item.score??item.condition_score??null,
                item.notes??item.note??'',item.est_sell_price??0,cost,loose||drone.status==='Sold'||item.is_detached?null:drone.id,
                stock.id(item.acc_model_id),drone.purchase_date]);
        await client.query(
            `INSERT INTO stock_acquisitions(accessory_item_id,original_cost_rp,cost_source,received_at,purchase_lot_id,parent_acquisition_id)
             VALUES($1,0,'SPLIT',now(),$2,$3)`,[accessory.id,drone.purchase_lot_id,drone.acquisition_id]);
        await recordEvent(client,operationId,drone,accessory.id,'SPLIT');
        entries.push({unit:await stock.getStock(client,'Accessory',accessory.id),itemType:'Accessory',target:cost});
        ids.push(accessory.id);
    }
    await journal(client,'SPLIT','Pembagian modal paket',entries,operationId);
    return {accessory_ids:ids,remaining_rp:remaining};
}

async function reverse(client, drone, id, reason) {
    const item = await stock.getStock(client,'Accessory',id);
    if (!drone.acquisition_id || item.parent_acquisition_id!==drone.acquisition_id ||
        !['Ready','Repair','Sold'].includes(drone.status) || item.status!=='Ready' ||
        (item.drone_id!=null && item.drone_id!==drone.id)) {
        throw stock.conflict('Periksa asal dan posisi aksesori sebelum membatalkan pembagian');
    }
    const op = await beginEdit(client,drone.id,reason);
    await client.query("UPDATE accessory_items SET drone_id=NULL,status='Voided' WHERE id=$1",[id]);
    await recordEvent(client,op,drone,id,'REVERSE_SPLIT');
    await journal(client,'REVERSE_SPLIT',reason,[
        {unit:drone,itemType:'Drone',target:Number(drone.acquisition_cost)+Number(item.acquisition_cost)},
        {unit:item,itemType:'Accessory',target:0}
    ],op);
    await client.query('UPDATE stock_acquisitions SET superseded_at=now() WHERE id=$1',[item.acquisition_id]);
    await finishEdit(client,op);
    return {accessory_item_id:id};
}

module.exports = { beginEdit,finishEdit,journal,split,reverse,checkCompatibility };
