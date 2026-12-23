const INVENTORY_LOCK = 492013;

function conflict(message) {
    return Object.assign(new Error(message), { statusCode: 409 });
}

function id(value, label = 'ID') {
    const parsed = Number(value);
    if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 2147483647) {
        throw conflict(label + ' tidak valid');
    }
    return parsed;
}

function rupiah(value, label = 'Nominal') {
    if (value == null || value === '') throw conflict(label + ' wajib diisi');
    const parsed = Number(value);
    if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > 999999999999) {
        throw conflict(label + ' harus berupa rupiah bulat nonnegatif');
    }
    return parsed;
}

function stockTable(type) {
    if (type === 'Drone') return 'drones';
    if (type === 'Accessory') return 'accessory_items';
    throw conflict('Tipe stok tidak valid');
}

function allocate(total, weights) {
    const cleanTotal = BigInt(rupiah(total, 'Modal Combo'));
    const exact = weights.map(weight => BigInt(rupiah(weight, 'Bobot')));
    const denominator = exact.reduce((sum, weight) => sum + weight, 0n);
    if (!denominator) throw conflict('Jumlah bobot harus lebih dari nol');
    const parts = exact.map((weight, index) => ({
        index,
        amount: cleanTotal * weight / denominator,
        remainder: cleanTotal * weight % denominator,
    }));
    let leftover = cleanTotal - parts.reduce((sum, part) => sum + part.amount, 0n);
    const sorted = [...parts].sort((a, b) => a.remainder === b.remainder
        ? a.index - b.index : a.remainder > b.remainder ? -1 : 1);
    for (const part of sorted) {
        if (!leftover) break;
        part.amount++;
        leftover--;
    }
    return parts.map(part => Number(part.amount));
}

async function lockInventory(client) {
    await client.query('SELECT pg_advisory_xact_lock($1)', [INVENTORY_LOCK]);
}

async function packageOperation(client, kind, reason) {
    const { rows: [operation] } = await client.query(
        'INSERT INTO drone_package_operations (kind, reason) VALUES ($1,$2) RETURNING id',
        [kind, reason]
    );
    await client.query("SELECT set_config('markas.package_operation', $1, true)", [operation.id]);
}

async function recordPurchase(client, transactionId, options = {}) {
    const { rows: lines } = await client.query(
        'SELECT id, item_type, item_id, price FROM transaction_items WHERE transaction_id = $1 ORDER BY id',
        [transactionId]
    );
    const droneCount = lines.filter(line => line.item_type === 'Drone').length;
    const combo = droneCount === 1 && lines.length > 1;
    const total = lines.reduce((sum, line) => sum + rupiah(line.price), 0);
    let comboId = null;
    if (combo) {
        const { rows: [row] } = await client.query(
            `INSERT INTO purchase_combos (purchase_transaction_id, label, total_cost_rp, allocation_method)
             VALUES ($1,$2,$3,$4) RETURNING id`,
            [transactionId, 'Combo', total, options.weights ? 'WEIGHTED' : 'MANUAL']
        );
        comboId = row.id;
    }
    for (const [index, line] of lines.entries()) {
        const type = line.item_type;
        const received = options.received !== false;
        await client.query(
            `INSERT INTO stock_acquisitions
             (drone_id, accessory_item_id, purchase_item_id, combo_id, allocation_weight,
              original_cost_rp, cost_source, received_at)
             VALUES ($1,$2,$3,$4,$5,$6,'PURCHASE',CASE WHEN $7 THEN now() END)`,
            [type === 'Drone' ? line.item_id : null, type === 'Accessory' ? line.item_id : null,
                line.id, comboId, options.weights?.[index] ?? null, line.price, received]
        );
        if (!received) {
            await client.query(`UPDATE ${stockTable(type)} SET status = 'Inbound' WHERE id = $1`, [line.item_id]);
        }
    }
}

async function getStock(client, type, itemId) {
    const table = stockTable(type);
    const { rows: [stock] } = await client.query(
        `SELECT i.*, a.id AS acquisition_id, a.received_at, a.superseded_at, a.purchase_lot_id, a.parent_acquisition_id,
              coalesce((SELECT sum(item.delta_rp) FROM stock_cost_adjustment_items item
                        WHERE item.acquisition_id = a.id), 0) AS accumulated_delta,
              CASE WHEN a.original_cost_rp IS NOT NULL OR EXISTS (
                  SELECT 1 FROM stock_cost_adjustment_items item
                  JOIN stock_cost_adjustments adjustment ON adjustment.id = item.adjustment_id
                  WHERE item.acquisition_id = a.id AND adjustment.cost_kind = 'ESTABLISH_COST'
              ) THEN coalesce(a.original_cost_rp, 0) + coalesce((
                  SELECT sum(item.delta_rp) FROM stock_cost_adjustment_items item
                  WHERE item.acquisition_id = a.id
              ), 0) END AS acquisition_cost
         FROM ${table} i LEFT JOIN stock_acquisitions a
           ON a.${type === 'Drone' ? 'drone_id' : 'accessory_item_id'} = i.id AND a.superseded_at IS NULL
         WHERE i.id = $1 FOR UPDATE OF i`,
        [itemId]
    );
    if (!stock) throw conflict('Unit stok tidak ditemukan');
    return stock;
}

async function stockWithAcquisition(client, type, itemId) {
    let stock = await getStock(client, type, itemId);
    if (!stock.acquisition_id) {
        await client.query(
            `INSERT INTO stock_acquisitions
             (drone_id, accessory_item_id, cost_source, received_at)
             VALUES ($1, $2, 'UNKNOWN', now())`,
            [type === 'Drone' ? itemId : null, type === 'Accessory' ? itemId : null]
        );
        stock = await getStock(client, type, itemId);
    }
    return stock;
}

async function writeSaleSnapshots(client, transactionId) {
    await client.query(
        `INSERT INTO sale_package_snapshots
         (sale_drone_item_id, drone_model_id, drone_sub_model_id, model_name_at_sale, package_key)
         SELECT line.id, d.model_id, d.sub_model_id, coalesce(m.model_name, 'Model tidak diketahui'),
                coalesce((SELECT jsonb_agg(jsonb_build_array(grouped.accessory_id, grouped.quantity)
                            ORDER BY grouped.accessory_id)
                          FROM (SELECT a.accessory_id, count(*) AS quantity
                                FROM transaction_items component
                                JOIN accessory_items a ON a.id = component.item_id
                                WHERE component.transaction_id = line.transaction_id
                                  AND component.item_type = 'Accessory'
                                  AND component.package_drone_id = line.item_id
                                GROUP BY a.accessory_id) grouped), '[]'::jsonb)
         FROM transaction_items line JOIN drones d ON d.id = line.item_id
         LEFT JOIN drone_models m ON m.id = d.model_id
         WHERE line.transaction_id = $1 AND line.item_type = 'Drone'`,
        [transactionId]
    );
    await client.query(
        `INSERT INTO sale_package_items
         (sale_drone_item_id, sale_accessory_item_id, accessory_catalog_id, accessory_name_at_sale)
         SELECT d.id, line.id, catalogue.id, catalogue.name
         FROM transaction_items line JOIN transaction_items d
           ON d.transaction_id = line.transaction_id AND d.item_type = 'Drone'
          AND d.item_id = line.package_drone_id
         JOIN accessory_items a ON a.id = line.item_id
         JOIN accessories catalogue ON catalogue.id = a.accessory_id
         WHERE line.transaction_id = $1 AND line.item_type = 'Accessory'`,
        [transactionId]
    );
}

async function checkSaleItems(client, items, options = {}) {
    if (!Array.isArray(items) || items.length === 0) throw conflict('Pilih unit yang akan dijual');
    const unique = new Set();
    const lines = [];
    for (const item of items) {
        const type = item.item_type;
        const itemId = id(item.item_id);
        const key = type + ':' + itemId;
        if (unique.has(key)) throw conflict('Satu unit hanya dapat dijual sekali dalam satu nota');
        unique.add(key);
        const stock = await stockWithAcquisition(client, type, itemId);
        if (!stock.received_at || !options.statuses.includes(stock.status)) {
            throw conflict('Unit ' + itemId + ' tidak tersedia');
        }
        lines.push({ type, itemId, stock, price: rupiah(item.price, 'Harga jual'),
            packageDroneId: item.package_drone_id == null ? null : id(item.package_drone_id),
            explicitPackage: Object.hasOwn(item, 'package_drone_id') });
    }
    const drones = new Set(lines.filter(line => line.type === 'Drone').map(line => line.itemId));
    for (const line of lines) {
        if (line.type === 'Drone') continue;
        if (!line.explicitPackage && drones.has(line.stock.drone_id)) line.packageDroneId = line.stock.drone_id;
        if (line.packageDroneId !== null && (!line.stock.accessory_id || !drones.has(line.packageDroneId) ||
            line.packageDroneId !== line.stock.drone_id)) {
            throw conflict('Aksesori harus terpasang pada drone paket yang dipilih');
        }
        if (line.stock.drone_id !== null && line.packageDroneId === null) {
            throw conflict('Lepas aksesori dari drone sebelum menjualnya sebagai stok eceran');
        }
    }
    for (const droneId of drones) {
        const { rows: accessories } = await client.query(
            "SELECT id FROM accessory_items WHERE drone_id = $1 AND status <> 'Sold'",
            [droneId]
        );
        if (accessories.some(accessory => !lines.some(line => line.type === 'Accessory' &&
            line.itemId === accessory.id && line.packageDroneId === droneId))) {
            throw conflict('Lepas aksesori yang tidak ikut dijual, lalu konfirmasi kembali');
        }
    }
    return lines;
}

async function completeSale(client, transactionId, lines) {
    let cogs = 0;
    let known = true;
    for (const line of lines) {
        const itemCost = line.stock.acquisition_cost === null ? null : Number(line.stock.acquisition_cost);
        known = known && itemCost !== null;
        cogs += itemCost ?? 0;
        await client.query(
            `UPDATE transaction_items SET cogs = $1, cogs_status = $2
             WHERE transaction_id = $3 AND item_type = $4 AND item_id = $5`,
            [itemCost ?? 0, itemCost === null ? 'UNKNOWN' : 'KNOWN', transactionId, line.type, line.itemId]
        );
        await client.query(`UPDATE ${stockTable(line.type)} SET status = 'Sold' WHERE id = $1`, [line.itemId]);
    }
    await writeSaleSnapshots(client, transactionId);
    await client.query(
        "UPDATE stock_reservations SET released_at = now(), release_reason = 'CONFIRMED' WHERE sale_transaction_id = $1 AND released_at IS NULL",
        [transactionId]
    );
    await client.query("UPDATE transactions SET status = 'SUCCESS', total_cogs = $2 WHERE id = $1", [transactionId, cogs]);
    return { cogs, known };
}

async function getCommand(client, operation, requestId, payload) {
    if (!requestId) return null;
    if (typeof requestId !== 'string' ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(requestId)) {
        throw conflict('ID permintaan tidak valid');
    }
    const { rows: [row] } = await client.query(
        'SELECT result, operation = $2 AND payload = $3::jsonb AS same FROM inventory_commands WHERE request_id = $1',
        [requestId, operation, JSON.stringify(payload)]);
    if (row && !row.same) throw conflict('ID permintaan sudah digunakan dengan data berbeda');
    return row?.result ?? null;
}

async function saveCommand(client, operation, requestId, payload, result) {
    if (!requestId) return;
    await client.query('INSERT INTO inventory_commands (request_id, operation, payload, result) VALUES ($1,$2,$3,$4)',
        [requestId, operation, JSON.stringify(payload), JSON.stringify(result)]);
}

module.exports = {
    getCommand, saveCommand,
    allocate, checkSaleItems, completeSale, conflict, getStock, id, lockInventory,
    packageOperation, recordPurchase, rupiah, stockTable,
};
