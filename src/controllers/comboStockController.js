const db = require('../config/db');
const stock = require('../services/comboStock');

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
         FROM transaction_items i LEFT JOIN sale_package_items package ON package.sale_accessory_item_id = i.id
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
        const cogs = disposition === 'MONEY_ONLY' ? 0 : Number(line.cogs ?? 0);
        const cogsStatus = disposition !== 'MONEY_ONLY' && (line.cogs_status === 'UNKNOWN' || line.cogs === null)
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
    if (!['REALLOCATION','PURCHASE_COST','ESTABLISH_COST'].includes(kind) ||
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
        const { rows: [acquisition] } = await client.query('SELECT combo_id FROM stock_acquisitions WHERE id = $1', [unit.acquisition_id]);
        let saleItemId = null;
        if (unit.status === 'Sold') {
            const { rows: [sale] } = await client.query(
                `SELECT i.id FROM transaction_items i JOIN transactions t ON t.id = i.transaction_id
                 WHERE i.stock_acquisition_id = $1 AND t.type = 'SALE' AND t.status = 'SUCCESS'
                 ORDER BY i.id DESC LIMIT 1`, [unit.acquisition_id]);
            if (!sale) throw stock.conflict('HPP penjualan lama perlu direkonsiliasi sebelum dikoreksi');
            saleItemId = sale.id;
        }
        selected.push({ unit, comboId: acquisition.combo_id, itemType: input.item_type, itemId, target, delta, saleItemId });
    }
    if (kind === 'REALLOCATION' && (net !== 0 || !selected[0].comboId ||
        selected.some(item => item.comboId !== selected[0].comboId))) {
        throw stock.conflict('Realokasi wajib berada dalam satu Combo dan total perubahan harus nol');
    }
    const { rows: [header] } = await client.query(
        'INSERT INTO stock_cost_adjustments (cost_kind, reason) VALUES ($1,$2) RETURNING id', [kind, reason.trim()]);
    for (const item of selected) {
        await client.query(
            `INSERT INTO stock_cost_adjustment_items (adjustment_id,acquisition_id,affected_sale_item_id,delta_rp)
             VALUES ($1,$2,$3,$4)`, [header.id, item.unit.acquisition_id, item.saleItemId, item.delta]);
        if (!item.saleItemId) {
            await client.query(`UPDATE ${stock.stockTable(item.itemType)} SET purchase_price = $2 WHERE id = $1`,
                [item.itemId, item.target]);
        }
    }
    return { adjustment_id: header.id, total_delta_rp: net };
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
    }
    await stock.packageOperation(client, 'EDIT', req.body.reason || 'Perubahan isi paket');
    await client.query('UPDATE accessory_items SET drone_id = $1 WHERE id = $2', [toDrone, accessoryId]);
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
            `SELECT operation.id, operation.kind, operation.occurred_at, operation.actor_ref, operation.reason,
                    event.accessory_item_id, event.from_drone_id, event.to_drone_id, a.serial_number, c.name
             FROM drone_package_events event JOIN drone_package_operations operation ON operation.id = event.operation_id
             JOIN accessory_items a ON a.id = event.accessory_item_id
             LEFT JOIN accessories c ON c.id = a.accessory_id
             WHERE event.from_drone_id = $1 OR event.to_drone_id = $1
             ORDER BY operation.occurred_at DESC, operation.id DESC, event.accessory_item_id`, [droneId]);
        res.json(rows);
    } catch (error) {
        res.status(error.statusCode || 500).json({ error: error.message });
    }
}

async function getPackageSales(req, res) {
    try {
        const { start_date, end_date } = req.query;
        const { rows } = await db.query(
            `SELECT coalesce(snapshot.drone_model_id, drone.model_id) AS drone_model_id,
                    coalesce(max(snapshot.model_name_at_sale), max(model.model_name), 'Model tidak diketahui') AS model_name,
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
             GROUP BY coalesce(snapshot.drone_model_id, drone.model_id), snapshot.package_key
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

module.exports = { receivePurchase, refundSale, returnPurchase, adjustCost, moveAccessory, amendPendingSale, getPackageHistory, getPackageSales };
