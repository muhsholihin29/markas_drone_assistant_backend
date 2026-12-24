const db = require('../config/db');
const stock = require('../services/comboStock');
const lots = require('../services/purchaseLots');

function write(action) {
    return async (req, res) => {
        const client = await db.pool.connect();
        try {
            await client.query('BEGIN');
            await stock.lockInventory(client);
            const requestId = req.body.request_id;
            const payload = { params: req.params, body: req.body };
            const cached = await stock.getCommand(client, action.name || req.path, requestId, payload);
            const result = cached ?? await action(client, req);
            if (!cached) await stock.saveCommand(client, action.name || req.path, requestId, payload, result);
            await client.query('COMMIT');
            res.status(201).json(result);
        } catch (error) {
            await client.query('ROLLBACK');
            res.status(error.statusCode || 500).json({ error: error.message });
        } finally {
            client.release();
        }
    };
}

const receivePurchase = write(async (client, req) => {
    const transactionId = stock.id(req.params.id);
    const { rows: items } = await client.query(
        `SELECT a.id AS acquisition_id, i.item_id, i.item_type
         FROM transactions t JOIN transaction_items i ON i.transaction_id = t.id
         JOIN stock_acquisitions a ON a.purchase_item_id = i.id
         LEFT JOIN purchase_return_items returned ON returned.purchase_item_id = i.id
         LEFT JOIN drones drone ON i.item_type = 'Drone' AND drone.id = i.item_id
         LEFT JOIN accessory_items accessory ON i.item_type = 'Accessory' AND accessory.id = i.item_id
         WHERE t.type = 'PURCHASE' AND t.status IN ('SUCCESS', 'PROCESS')
           AND t.id = $1 AND a.received_at IS NULL AND a.superseded_at IS NULL
           AND returned.purchase_item_id IS NULL AND coalesce(drone.status, accessory.status) = 'Inbound'`, [transactionId]);
    if (!items.length) throw stock.conflict('Tidak ada barang yang menunggu penerimaan');
    const status = req.body.inspection ? 'Repair' : 'Ready';
    for (const item of items) {
        await client.query('UPDATE stock_acquisitions SET received_at = now() WHERE id = $1', [item.acquisition_id]);
        await client.query(`UPDATE ${stock.stockTable(item.item_type)} SET status = $2 WHERE id = $1`,
            [item.item_id, status]);
    }
    return { transaction_id: transactionId, received: items.length };
});

const refundSale = write(async (client, req) => {
    const transactionId = stock.id(req.params.id);
    const requested = req.body.items;
    if (!Array.isArray(requested) || !requested.length) throw stock.conflict('Pilih detail yang direfund');
    const { rows: [sale] } = await client.query(
        "SELECT id, platform FROM transactions WHERE id = $1 AND type = 'SALE' AND status = 'SUCCESS'",
        [transactionId]);
    if (!sale) throw stock.conflict('Penjualan sukses tidak ditemukan');

    const { rows: saleLines } = await client.query(
        `SELECT i.*, coalesce(package.sale_drone_item_id, i.id) AS refund_group
         FROM v_effective_items i LEFT JOIN sale_package_items package ON package.sale_accessory_item_id = i.id
         WHERE i.transaction_id = $1`, [transactionId]);
    const used = new Map();
    const limits = new Map();
    for (const line of saleLines) {
        limits.set(line.refund_group, (limits.get(line.refund_group) ?? 0) + Number(line.price));
    }
    const { rows: previous } = await client.query(
        `SELECT r.original_sale_item_id, r.refund_amount_rp, r.stock_disposition
         FROM sale_refund_items r JOIN transaction_items line ON line.id = r.original_sale_item_id
         WHERE line.transaction_id = $1`, [transactionId]);
    const returned = new Set();
    for (const row of previous) {
        const line = saleLines.find(candidate => candidate.id === row.original_sale_item_id);
        used.set(line.refund_group, (used.get(line.refund_group) ?? 0) + Number(row.refund_amount_rp));
        if (row.stock_disposition !== 'MONEY_ONLY') returned.add(line.id);
    }

    let total = 0;
    let reversedCogs = 0;
    const lines = [];
    const selected = new Set();
    for (const item of requested) {
        const line = saleLines.find(candidate => candidate.id === stock.id(item.original_sale_item_id));
        if (!line || selected.has(line.id)) throw stock.conflict('Detail refund tidak valid atau duplikat');
        selected.add(line.id);
        const disposition = item.stock_disposition;
        if (!['MONEY_ONLY', 'INSPECTION', 'READY'].includes(disposition)) throw stock.conflict('Pilih kondisi retur');
        const amount = stock.rupiah(item.refund_amount_rp, 'Nilai refund');
        if (disposition === 'MONEY_ONLY' && amount === 0) throw stock.conflict('Nilai refund uang harus lebih dari nol');
        const groupTotal = (used.get(line.refund_group) ?? 0) + amount;
        if (groupTotal > limits.get(line.refund_group)) throw stock.conflict('Refund melebihi nilai jual asal');
        used.set(line.refund_group, groupTotal);
        let acquisitionId = line.stock_acquisition_id;
        if (disposition !== 'MONEY_ONLY') {
            if (returned.has(line.id)) throw stock.conflict('Unit ini sudah diretur');
            const current = await stock.getStock(client, line.item_type, line.item_id);
            const { rowCount: laterSales } = await client.query(
                `SELECT 1 FROM transaction_items i JOIN transactions t ON t.id = i.transaction_id
                 WHERE i.item_type = $1 AND i.item_id = $2 AND i.id > $3
                   AND t.type = 'SALE' AND t.status IN ('PROCESS','SUCCESS') LIMIT 1`,
                [line.item_type, line.item_id, line.id]);
            acquisitionId = current.acquisition_id;
            if (current.status !== 'Sold' || laterSales ||
                (line.stock_acquisition_id !== null && line.stock_acquisition_id !== current.acquisition_id)) {
                throw stock.conflict('Riwayat stok berubah. Retur fisik perlu direkonsiliasi');
            }
        }
        total += amount;
        const cogs = disposition === 'MONEY_ONLY' ? 0 : Number(line.effective_cogs ?? 0);
        const cogsStatus = disposition !== 'MONEY_ONLY' && line.effective_cogs == null
            ? 'UNKNOWN' : 'KNOWN';
        reversedCogs += cogs;
        lines.push({ line, amount, disposition, cogs, cogsStatus, acquisitionId });
    }

    const { rows: [refund] } = await client.query(
        `INSERT INTO transactions (type, date, total_amount, total_cogs, notes, status, platform)
         VALUES ('SALE_REFUND',current_date,$1,$2,$3,'SUCCESS',$4) RETURNING id`,
        [total, reversedCogs, req.body.notes || null, sale.platform]);
    await stock.packageOperation(client, 'RETURN', 'Retur penjualan #' + transactionId);
    for (const { line, amount, disposition, cogs, cogsStatus, acquisitionId } of lines) {
        const { rows: [refundLine] } = await client.query(
            `INSERT INTO transaction_items (transaction_id,item_type,item_id,price,stock_acquisition_id,cogs,cogs_status)
             VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
            [refund.id, line.item_type, line.item_id, amount, acquisitionId, cogs, cogsStatus]);
        await client.query(
            `INSERT INTO sale_refund_items
             (refund_transaction_item_id,original_sale_item_id,refund_amount_rp,stock_disposition,restocked_at)
             VALUES ($1,$2,$3,$4,CASE WHEN $4 = 'READY' THEN now() END)`,
            [refundLine.id, line.id, amount, disposition]);
    }
    const returnedDrones = lines.filter(entry => entry.disposition !== 'MONEY_ONLY' && entry.line.item_type === 'Drone');
    const returnedAccessories = lines.filter(entry => entry.disposition !== 'MONEY_ONLY' && entry.line.item_type === 'Accessory');
    // Detach a returned accessory even if its former drone is also returned.
    for (const { line } of returnedAccessories) {
        await client.query('UPDATE accessory_items SET drone_id = NULL WHERE id = $1 AND drone_id IS NOT NULL', [line.item_id]);
    }
    for (const { line } of returnedDrones) {
        await client.query('UPDATE accessory_items SET drone_id = NULL WHERE drone_id = $1', [line.item_id]);
    }
    for (const { line, disposition } of lines) {
        if (disposition === 'MONEY_ONLY') continue;
        const unit = await stock.getStock(client, line.item_type, line.item_id);
        await client.query(`UPDATE ${stock.stockTable(line.item_type)}
                             SET status = $2, purchase_price = coalesce($3, purchase_price) WHERE id = $1`,
            [line.item_id, disposition === 'READY' ? 'Ready' : 'Repair', unit.acquisition_cost]);
    }
    return { transaction_id: refund.id, refund_amount_rp: total };
});

const cancelPurchase = write(async (client, req) => {
    const transactionId = stock.id(req.params.id);
    const purchaseItemId = stock.id(req.body.purchase_item_id, 'ID baris pembelian');
    const accessoryId = stock.id(req.body.accessory_item_id, 'ID stok aksesori');
    const reason = typeof req.body.reason === 'string' ? req.body.reason.trim() : '';
    if (!reason || reason.length > 500) throw stock.conflict('Isi alasan pembatalan (maksimal 500 karakter)');

    const { rows: [purchase] } = await client.query(
        'SELECT type, status FROM transactions WHERE id = $1 FOR UPDATE', [transactionId]);
    if (purchase?.type !== 'PURCHASE' || !['SUCCESS', 'PROCESS'].includes(purchase.status)) {
        throw stock.conflict('Pembelian aktif tidak ditemukan');
    }

    const { rows: lines } = await client.query(
        'SELECT id, item_type, item_id, quantity FROM transaction_items WHERE transaction_id = $1',
        [transactionId]);
    const [line] = lines;
    if (lines.length !== 1 || line.item_type !== 'Accessory' || line.quantity !== 1) {
        throw stock.conflict('Pembatalan tersedia untuk pembelian satu aksesori eceran');
    }
    if (line.id !== purchaseItemId || line.item_id !== accessoryId) {
        throw stock.conflict('Stok tidak cocok dengan pembelian yang dikonfirmasi');
    }

    const item = await stock.getStock(client, 'Accessory', accessoryId);
    if (item.drone_id !== null || !['Ready', 'Inbound'].includes(item.status) || !item.acquisition_id) {
        throw stock.conflict('Stok harus eceran, siap jual atau belum diterima, dan memiliki riwayat pembelian');
    }

    const { rowCount: eligible } = await client.query(
        `SELECT 1
         FROM stock_acquisitions a
         JOIN purchase_lots lot ON lot.id = a.purchase_lot_id
         WHERE a.id = $1 AND a.purchase_item_id = $2 AND lot.purchase_transaction_id = $3
           AND a.combo_id IS NULL AND a.parent_acquisition_id IS NULL
           AND NOT EXISTS (
               SELECT 1 FROM stock_acquisitions other
               WHERE other.id <> a.id AND (
                   other.purchase_lot_id = a.purchase_lot_id OR other.accessory_item_id = $4
               )
           )
           AND NOT EXISTS (
               SELECT 1 FROM transaction_items other WHERE other.id <> $2 AND (
                   other.stock_acquisition_id = a.id OR (other.item_type = 'Accessory' AND other.item_id = $4)
               )
           )
           AND NOT EXISTS (SELECT 1 FROM stock_reservations WHERE acquisition_id = a.id)
           AND NOT EXISTS (SELECT 1 FROM stock_cost_adjustment_items WHERE acquisition_id = a.id)
           AND NOT EXISTS (SELECT 1 FROM drone_package_events WHERE accessory_item_id = $4)`,
        [item.acquisition_id, purchaseItemId, transactionId, accessoryId]);
    if (!eligible) throw stock.conflict('Stok memiliki riwayat terkait yang perlu diperiksa sebelum pembatalan');

    await client.query("UPDATE accessory_items SET status = 'Voided' WHERE id = $1", [accessoryId]);
    await client.query('UPDATE stock_acquisitions SET superseded_at = now() WHERE id = $1', [item.acquisition_id]);
    await client.query(
        `UPDATE transactions SET status = 'CANCELLED',
            notes = concat_ws(E'\\n', nullif(notes, ''), 'Pembatalan salah input: ' || $2::text)
         WHERE id = $1`, [transactionId, reason]);
    return { transaction_id: transactionId, accessory_item_id: accessoryId, status: 'CANCELLED' };
});

const returnPurchase = write(async (client, req) => {
    const purchaseId = stock.id(req.params.id);
    const selected = req.body.items;
    if (!Array.isArray(selected) || !selected.length) throw stock.conflict('Pilih unit yang diretur');
    const ids = selected.map(item => stock.id(item.purchase_item_id));
    if (new Set(ids).size !== ids.length) throw stock.conflict('Unit retur duplikat');
    const { rows: lines } = await client.query(
        `SELECT i.* FROM transaction_items i
         JOIN transactions t ON t.id = i.transaction_id
         JOIN stock_acquisitions a ON a.purchase_item_id = i.id AND a.superseded_at IS NULL
         WHERE t.type = 'PURCHASE' AND t.status IN ('PROCESS','SUCCESS')
           AND t.id = $1 AND i.id = ANY($2::int[])`, [purchaseId, ids]);
    if (lines.length !== ids.length) throw stock.conflict('Unit tidak berasal dari pembelian tersebut');

    const total = selected.reduce((sum, item) => sum + stock.rupiah(item.credit_rp, 'Kredit pemasok'), 0);
    const { rows: [transaction] } = await client.query(
        `INSERT INTO transactions (type,date,total_amount,total_cogs,notes,status)
         VALUES ('PURCHASE_RETURN',current_date,$1,0,$2,'SUCCESS') RETURNING id`,
        [total, req.body.notes || 'Retur pemasok #' + purchaseId]);
    await stock.packageOperation(client, 'RETURN', 'Retur pemasok #' + purchaseId);

    for (const line of lines) {
        const item = await stock.getStock(client, line.item_type, line.item_id);
        if (!['Ready', 'Repair', 'Inbound'].includes(item.status)) throw stock.conflict('Unit sudah terjual atau dipesan');
        if (line.item_type === 'Drone') {
            const { rows: related } = await client.query('SELECT id, status FROM accessory_items WHERE drone_id = $1', [line.item_id]);
            if (related.some(accessory => !['Ready', 'Repair', 'Inbound'].includes(accessory.status))) {
                throw stock.conflict('Periksa status aksesori yang masih tertaut');
            }
            await client.query('UPDATE accessory_items SET drone_id = NULL WHERE drone_id = $1', [line.item_id]);
        } else {
            await client.query('UPDATE accessory_items SET drone_id = NULL WHERE id = $1', [line.item_id]);
        }
        await client.query(`UPDATE ${stock.stockTable(line.item_type)} SET status = 'Returned' WHERE id = $1`, [line.item_id]);
        const credit = selected.find(entry => Number(entry.purchase_item_id) === line.id);
        const { rows: [result] } = await client.query(
            `INSERT INTO transaction_items (transaction_id,item_type,item_id,price,stock_acquisition_id)
             VALUES ($1,$2,$3,$4,$5) RETURNING id`,
            [transaction.id, line.item_type, line.item_id, credit.credit_rp, item.acquisition_id]);
        await client.query('INSERT INTO purchase_return_items (return_transaction_item_id, purchase_item_id) VALUES ($1,$2)', [result.id, line.id]);
    }
    return { transaction_id: transaction.id, credit_rp: total };
});

const adjustCost = write(async (client, req) => {
    const { kind, reason, items } = req.body;
    if (!['COGS_CORRECTION','REALLOCATION','PURCHASE_COST','ESTABLISH_COST'].includes(kind) ||
        typeof reason !== 'string' || !reason.trim() || !Array.isArray(items) || !items.length) {
        throw stock.conflict('Jenis, alasan, dan detail koreksi modal wajib diisi');
    }
    const selected = [];
    const ids = new Set();
    let net = 0;
    for (const input of items) {
        const itemId = stock.id(input.item_id);
        const unit = await stock.getStock(client, input.item_type, itemId);
        if (!unit.acquisition_id || ids.has(unit.acquisition_id) || ['Reserved', 'Returned'].includes(unit.status)) {
            throw stock.conflict('Unit tidak dapat dikoreksi atau tercantum dua kali');
        }
        ids.add(unit.acquisition_id);
        const target = stock.rupiah(input.new_cost_rp, 'Modal baru');
        if ((unit.acquisition_cost === null) !== (kind === 'ESTABLISH_COST')) {
            throw stock.conflict('Gunakan jenis koreksi yang sesuai dengan sumber modal unit');
        }
        const delta = target - Number(unit.acquisition_cost ?? unit.accumulated_delta);
        net += delta;
        selected.push({unit,itemType:input.item_type,target});
    }
    if (kind==='REALLOCATION' && (selected.length<2 || net!==0 ||
        selected.some(item=>item.unit.purchase_lot_id!==selected[0].unit.purchase_lot_id))) {
        throw stock.conflict('Realokasi wajib satu lot dan total perubahan nol');
    }
    const adjustmentId = await lots.journal(client,kind,reason.trim(),selected);
    return { adjustment_id:adjustmentId,total_delta_rp:net };
});

const moveAccessory = write(async (client, req) => {
    const accessoryId = stock.id(req.params.id);
    const fromDrone = req.body.from_drone_id == null ? null : stock.id(req.body.from_drone_id);
    const toDrone = req.body.to_drone_id == null ? null : stock.id(req.body.to_drone_id);
    const accessory = await stock.getStock(client, 'Accessory', accessoryId);
    if (accessory.drone_id !== fromDrone || accessory.status !== 'Ready' || fromDrone === toDrone) {
        throw stock.conflict('Posisi aksesori sudah berubah atau stok tidak tersedia');
    }
    for (const droneId of [fromDrone, toDrone]) {
        if (droneId === null) continue;
        const drone = await stock.getStock(client, 'Drone', droneId);
        if (drone.status !== 'Ready') throw stock.conflict('Drone sumber atau tujuan tidak tersedia');
        if (droneId===toDrone) await lots.checkCompatibility(client,drone.model_id,accessory.accessory_id);
    }
    const op = await lots.beginEdit(client,fromDrone??toDrone,req.body.reason || 'Perubahan isi paket');
    await client.query('UPDATE accessory_items SET drone_id = $1 WHERE id = $2', [toDrone, accessoryId]);
    await lots.finishEdit(client,op);
    return { accessory_item_id: accessoryId, drone_id: toDrone };
});

const amendPendingSale = write(async (client, req) => {
    const transactionId = stock.id(req.params.id);
    const { rows: [sale] } = await client.query(
        "SELECT id FROM transactions WHERE id = $1 AND type = 'SALE' AND status = 'PROCESS'",
        [transactionId]);
    if (!sale) throw stock.conflict('Hanya pesanan PROCESS yang bisa diubah');
    const { rows: reserved } = await client.query(
        `SELECT line.item_type, line.item_id FROM transaction_items line
         JOIN stock_reservations r ON r.acquisition_id = line.stock_acquisition_id
          AND r.sale_transaction_id = line.transaction_id AND r.released_at IS NULL
         WHERE line.transaction_id = $1`, [transactionId]);
    if (!reserved.length) throw stock.conflict('Pesanan lama belum mempunyai reservasi. Batalkan atau selesaikan pesanan asal');

    await client.query(
        "UPDATE stock_reservations SET released_at = now(), release_reason = 'AMENDED' WHERE sale_transaction_id = $1 AND released_at IS NULL",
        [transactionId]);
    for (const item of reserved) {
        await client.query(`UPDATE ${stock.stockTable(item.item_type)} SET status = 'Ready'
                             WHERE id = $1 AND status = 'Reserved'`, [item.item_id]);
    }
    const detach = req.body.detach_accessory_ids ?? [];
    if (!Array.isArray(detach)) throw stock.conflict('Daftar lepas tidak valid');
    if (detach.length) {
        const detachIds = detach.map(item => stock.id(item));
        const selected = req.body.items;
        if (!Array.isArray(selected)) throw stock.conflict('Pilih item penjualan');
        await stock.packageOperation(client, 'EDIT', 'Lepas aksesori dari pesanan #' + transactionId);
        for (const accessoryId of new Set(detachIds)) {
            const accessory = await stock.getStock(client, 'Accessory', accessoryId);
            if (!reserved.some(item => item.item_type === 'Accessory' && item.item_id === accessoryId) ||
                !selected.some(item => item.item_type === 'Drone' && Number(item.item_id) === accessory.drone_id)) {
                throw stock.conflict('Aksesori yang dilepas harus berasal dari drone dalam pesanan ini');
            }
            await client.query('UPDATE accessory_items SET drone_id = NULL WHERE id = $1', [accessoryId]);
        }
    }
    const lines = await stock.checkSaleItems(client, req.body.items, { statuses: ['Ready'] });
    const total = stock.rupiah(req.body.total_price, 'Total penjualan');
    if (lines.reduce((sum, line) => sum + line.price, 0) !== total) {
        throw stock.conflict('Total detail tidak sama dengan harga penjualan');
    }
    await client.query('DELETE FROM transaction_items WHERE transaction_id = $1', [transactionId]);
    for (const line of lines) {
        await client.query(
            `INSERT INTO transaction_items (transaction_id,item_type,item_id,price,stock_acquisition_id,package_drone_id)
             VALUES ($1,$2,$3,$4,$5,$6)`,
            [transactionId,line.type,line.itemId,line.price,line.stock.acquisition_id,line.packageDroneId]);
        await client.query('INSERT INTO stock_reservations (sale_transaction_id,acquisition_id) VALUES ($1,$2)',
            [transactionId,line.stock.acquisition_id]);
        await client.query(`UPDATE ${stock.stockTable(line.type)} SET status = 'Reserved' WHERE id = $1`, [line.itemId]);
    }
    await client.query('UPDATE transactions SET total_amount = $1 WHERE id = $2', [total,transactionId]);
    return { transaction_id: transactionId };
});

async function getPackageHistory(req, res) {
    try {
        const droneId = stock.id(req.params.id);
        const { rows } = await db.query(
            `SELECT * FROM v_drone_package_timeline
             WHERE $1 IN (from_drone_id,to_drone_id,source_drone_id)
                OR (drone_id=$1 AND (previous_name IS NOT NULL OR next_name IS NOT NULL))
             ORDER BY occurred_at DESC,id DESC,accessory_item_id`,[droneId]);
        res.json(rows);
    } catch (error) {
        res.status(error.statusCode || 500).json({ error: error.message });
    }
}

async function getPackageSales(req, res) {
    try {
        const { start_date, end_date } = req.query;
        if (req.query.group==='submodel' || req.query.group==='conversion') {
            const {rows} = await db.query(
                `SELECT coalesce(p.drone_model_id,d.model_id) drone_model_id,
                     coalesce(max(p.model_name_at_sale),max(m.model_name)) model_name,
                     p.drone_sub_model_id,p.sub_model_name_at_sale,
                     CASE WHEN $3='conversion' THEN p.purchased_as END purchased_as,
                     count(*)::int sold_units,count(*) FILTER(WHERE returned)::int returned_units,
                     count(*) FILTER(WHERE NOT returned)::int net_units,
                     count(package_key)::int captured_units,
                     json_agg(json_build_object('id',sale_item_id,'drone_id',drone_id,'date',date))
                         FILTER(WHERE drone_sub_model_id IS NULL) unverified
                 FROM v_package_sales_performance p LEFT JOIN drones d ON d.id=p.drone_id
                 LEFT JOIN drone_models m ON m.id=d.model_id
                 WHERE ($1::date IS NULL OR p.date >= $1) AND ($2::date IS NULL OR p.date <= $2)
                 GROUP BY 1,3,4,5 ORDER BY 1,net_units DESC,4`,
                [start_date||null,end_date||null,req.query.group]);
            return res.json(rows);
        }
        const { rows } = await db.query(
            `SELECT coalesce(snapshot.drone_model_id, drone.model_id) AS drone_model_id,
                    coalesce(max(snapshot.model_name_at_sale), max(model.model_name), 'Model tidak diketahui') AS model_name,
                    snapshot.drone_sub_model_id,snapshot.sub_model_name_at_sale,
                    snapshot.package_key, count(*)::int AS sold_units,
                    count(ret.original_sale_item_id)::int AS returned_units,
                    (count(*) - count(ret.original_sale_item_id))::int AS net_units,
                    count(snapshot.sale_drone_item_id)::int AS captured_units
             FROM transaction_items line JOIN transactions t ON t.id = line.transaction_id
             LEFT JOIN drones drone ON drone.id = line.item_id
             LEFT JOIN drone_models model ON model.id = drone.model_id
             LEFT JOIN sale_package_snapshots snapshot ON snapshot.sale_drone_item_id = line.id
             LEFT JOIN sale_refund_items ret ON ret.original_sale_item_id = line.id
                 AND ret.stock_disposition <> 'MONEY_ONLY'
             WHERE line.item_type = 'Drone' AND t.type = 'SALE' AND t.status = 'SUCCESS'
               AND ($1::date IS NULL OR t.date >= $1) AND ($2::date IS NULL OR t.date <= $2)
             GROUP BY coalesce(snapshot.drone_model_id, drone.model_id), snapshot.package_key,snapshot.drone_sub_model_id,snapshot.sub_model_name_at_sale
             ORDER BY (snapshot.package_key IS NULL), net_units DESC, model_name, snapshot.package_key`,
            [start_date || null, end_date || null]);
        for (const row of rows) {
            if (row.package_key === null) continue;
            const ids = row.package_key.map(component => component[0]);
            if (!ids.length) { row.components = []; continue; }
            const { rows: names } = await db.query(
                `SELECT DISTINCT ON (p.accessory_catalog_id) p.accessory_catalog_id, p.accessory_name_at_sale
                 FROM sale_package_items p JOIN sale_package_snapshots snapshot
                    ON snapshot.sale_drone_item_id = p.sale_drone_item_id
                 WHERE p.accessory_catalog_id = ANY($1::int[])
                 ORDER BY p.accessory_catalog_id, snapshot.captured_at DESC`, [ids]);
            row.components = row.package_key.map(([id, count]) => ({
                name: names.find(name => name.accessory_catalog_id === id)?.accessory_name_at_sale ?? String(id),
                quantity: count
            }));
        }
        res.json(rows);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
}

const split = write(async (client,req)=>{
    const drone = await stock.getStock(client,'Drone',stock.id(req.params.id));
    if (!Array.isArray(req.body.items)) throw stock.conflict('Pilih aksesori bawaan');
    const op = await lots.beginEdit(client,drone.id,req.body.reason || 'Pecah ke stok eceran');
    const result = await lots.split(client,drone,req.body.items,op,true);
    await lots.finishEdit(client,op);
    return result;
});

const reverseSplit = write(async (client,req)=>lots.reverse(client,
    await stock.getStock(client,'Drone',stock.id(req.params.id)),stock.id(req.body.accessory_item_id),
    req.body.reason?.trim() || 'Batalkan salah input'));

const confirmPackage = write(async (client,req)=>{
    const params = [stock.id(req.body.id),stock.id(req.body.sub_model_id),req.body.reason];
    const sale = req.body.scope==='SALE';
    if (!sale && req.body.scope!=='PURCHASE') throw stock.conflict('Pilih pembelian atau penjualan');
    const result = await client.query(sale ?
        `INSERT INTO sale_package_snapshots(sale_drone_item_id,drone_model_id,drone_sub_model_id,
            model_name_at_sale,verification_reason)
         SELECT i.id,m.id,s.id,m.model_name,$3 FROM transaction_items i JOIN transactions t ON t.id=i.transaction_id
         JOIN drone_sub_models s ON s.id=$2 JOIN drone_models m ON m.id=s.model_id
         WHERE i.id=$1 AND i.item_type='Drone' AND t.type='SALE' AND t.status='SUCCESS'
         ON CONFLICT(sale_drone_item_id) DO UPDATE SET drone_sub_model_id=excluded.drone_sub_model_id,
            drone_model_id=excluded.drone_model_id,model_name_at_sale=excluded.model_name_at_sale,
            sub_model_name_at_sale=excluded.sub_model_name_at_sale,verification_reason=$3
         WHERE sale_package_snapshots.drone_sub_model_id IS NULL` :
        `UPDATE purchase_lots l SET model_id=m.id,sub_model_id=s.id,model_name=m.model_name,
            sub_model_name=s.name,verified_at=now(),verification_reason=$3
         FROM drone_sub_models s JOIN drone_models m ON m.id=s.model_id
         WHERE l.id=$1 AND s.id=$2 AND l.verified_at IS NULL
           AND EXISTS(SELECT 1 FROM stock_acquisitions WHERE purchase_lot_id=l.id AND drone_id IS NOT NULL)`,params);
    if (!result.rowCount) throw stock.conflict('Paket tidak ditemukan atau sudah dikonfirmasi');
    return {confirmed:true};
});

async function purchaseLots(req,res) {
    try {
        const id = req.query.drone_id ? stock.id(req.query.drone_id) : null;
        const {rows} = await db.query(
            `SELECT p.*,d.drone_id,l.verified_at,body.effective_cost_rp AS body_rp,
                CASE WHEN $1::int IS NOT NULL THEN (
                    SELECT json_agg(json_build_object('kind',h.cost_kind,'reason',h.reason,'date',h.occurred_at,
                        'sale_item_id',i.affected_sale_item_id,'before',i.before_rp,'after',i.after_rp,
                        'accessory_id',a.accessory_item_id) ORDER BY h.id DESC,a.id)
                    FROM stock_cost_adjustment_items i JOIN stock_cost_adjustments h ON h.id=i.adjustment_id
                    JOIN stock_acquisitions a ON a.id=i.acquisition_id WHERE a.purchase_lot_id=p.id
                ) END journal,
                (SELECT json_agg(json_build_object('id',a.accessory_item_id,'name',c.name,
                  'status',a.status,'cost',a.effective_cost_rp,'split',a.parent_acquisition_id IS NOT NULL,
                  'drone_id',x.drone_id)) FROM v_stock_effective_cost a
                  JOIN accessory_items x ON x.id=a.accessory_item_id JOIN accessories c ON c.id=x.accessory_id
                  WHERE a.purchase_lot_id=p.id) components
             FROM v_purchase_lot_profitability p JOIN purchase_lots l ON l.id=p.id
             LEFT JOIN stock_acquisitions d ON d.purchase_lot_id=p.id AND d.drone_id IS NOT NULL
             LEFT JOIN v_stock_effective_cost body ON body.id=d.id
             WHERE ($1::int IS NULL OR d.drone_id=$1) AND d.superseded_at IS NULL ORDER BY p.id DESC`,[id]);
        res.json(rows);
    } catch(error) {res.status(error.statusCode||500).json({error:error.message});}
}

module.exports = { split,reverseSplit,confirmPackage,purchaseLots,receivePurchase, refundSale, cancelPurchase, returnPurchase, adjustCost, moveAccessory, amendPendingSale, getPackageHistory, getPackageSales };
