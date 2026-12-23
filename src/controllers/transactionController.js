const db = require('../config/db');
const combo = require('../services/comboStock');
const estimatedProfit = require('../services/estimatedProfit');

// POST /transactions/sale
const createSale = async (req, res) => {
    const { date, total_price, notes, items, platform, status = 'SUCCESS' } = req.body;
    const client = await db.pool.connect();
    try {
        await client.query('BEGIN');
        await combo.lockInventory(client);
        if (!['PROCESS', 'SUCCESS'].includes(status)) throw combo.conflict('Status penjualan tidak valid');
        const cached = await combo.getCommand(client, 'SALE', req.body.request_id, req.body);
        if (cached) {
            await client.query('COMMIT');
            return res.status(201).json(cached);
        }
        const total = combo.rupiah(total_price, 'Total penjualan');
        const lines = await combo.checkSaleItems(client, items, { statuses: ['Ready'] });
        if (lines.reduce((sum, line) => sum + line.price, 0) !== total) {
            throw combo.conflict('Total harga detail tidak sama dengan total penjualan');
        }
        const { rows: [sale] } = await client.query(
            `INSERT INTO transactions (type, date, total_amount, total_cogs, notes, platform, status)
             VALUES ('SALE',$1,$2,0,$3,$4,$5) RETURNING id`,
            [date || new Date(), total, notes, platform, status]
        );
        for (const line of lines) {
            await client.query(
                `INSERT INTO transaction_items
                 (transaction_id, item_type, item_id, price, stock_acquisition_id, package_drone_id)
                 VALUES ($1,$2,$3,$4,$5,$6)`,
                [sale.id, line.type, line.itemId, line.price, line.stock.acquisition_id, line.packageDroneId]
            );
            if (status === 'PROCESS') {
                await client.query('INSERT INTO stock_reservations (sale_transaction_id, acquisition_id) VALUES ($1,$2)',
                    [sale.id, line.stock.acquisition_id]);
                await client.query(`UPDATE ${combo.stockTable(line.type)} SET status = 'Reserved' WHERE id = $1`,
                    [line.itemId]);
            }
        }
        const result = status === 'SUCCESS' ? await combo.completeSale(client, sale.id, lines) : null;
        const response = {
            message: status === 'PROCESS' ? 'Stok dipesan' : 'Penjualan berhasil dicatat',
            transaction_id: sale.id, total_amount: total, total_cogs: result?.cogs ?? null,
            net_profit: result?.known ? total - result.cogs : null
        };
        await combo.saveCommand(client, 'SALE', req.body.request_id, req.body, response);
        await client.query('COMMIT');
        res.status(201).json(response);
    } catch (err) {
        await client.query('ROLLBACK');
        res.status(err.statusCode || 500).json({ error: err.message });
    } finally {
        client.release();
    }
};

// GET /api/v1/transactions
const getTransactions = async (req, res) => {
    try {
        const { type, status, platform, month, year, search, start_date, end_date } = req.query;

        let query = `
            SELECT 
                t.id,
                COALESCE(
                    (SELECT dm.model_name 
                     FROM transaction_items ti 
                     JOIN drones d ON ti.item_id = d.id 
                     JOIN drone_models dm ON d.model_id = dm.id 
                     WHERE ti.transaction_id = t.id AND ti.item_type = 'Drone' 
                     LIMIT 1),
                    (SELECT acc.name 
                     FROM transaction_items ti 
                     JOIN accessory_items ai ON ti.item_id = ai.id 
                     JOIN accessories acc ON ai.accessory_id = acc.id 
                     WHERE ti.transaction_id = t.id AND ti.item_type = 'Accessory' 
                     LIMIT 1)
                ) as title,
                t.date::text,
                t.total_amount::float as amount,
                ${estimatedProfit} AS estimated_profit,
                CASE WHEN t.type = 'SALE' AND (t.status <> 'SUCCESS' OR EXISTS (SELECT 1 FROM v_effective_items line WHERE line.transaction_id = t.id AND line.effective_cogs IS NULL)) THEN NULL ELSE (t.total_amount - t.effective_cogs)::float END as profit,
                t.notes,
                t.platform,
                t.type,
                t.status as status
            FROM v_effective_transactions t
            WHERE 1=1
        `;

        const params = [];
        let paramCount = 1;

        if (type) {
            query += ` AND t.type = $${paramCount++}`;
            params.push(type);
        }

        if (platform) {
            query += ` AND t.platform = $${paramCount++}`;
            params.push(platform);
        }

        if (status) {
            query += ` AND t.status = $${paramCount++}`;
            params.push(status);
        }

        if (month) {
            query += ` AND EXTRACT(MONTH FROM t.date) = $${paramCount++}`;
            params.push(month);
        }

        if (year) {
            query += ` AND EXTRACT(YEAR FROM t.date) = $${paramCount++}`;
            params.push(year);
        }

        if (start_date) {
            query += ` AND t.date >= $${paramCount++}`;
            params.push(start_date);
        }

        if (end_date) {
            query += ` AND t.date <= $${paramCount++}`;
            params.push(end_date);
        }

        if (search) {
            query += ` AND EXISTS (
                SELECT 1 FROM transaction_items ti 
                LEFT JOIN drones d ON ti.item_id = d.id AND ti.item_type = 'Drone'
                LEFT JOIN drone_models dm ON d.model_id = dm.id
                LEFT JOIN accessory_items ai ON ti.item_id = ai.id AND ti.item_type = 'Accessory'
                LEFT JOIN accessories acc ON ai.accessory_id = acc.id
                WHERE ti.transaction_id = t.id AND (
                    dm.model_name ILIKE $${paramCount} OR 
                    acc.name ILIKE $${paramCount} OR 
                    t.notes ILIKE $${paramCount}
                )
            )`;
            params.push(`%${search}%`);
            paramCount++;
        }

        query += ` ORDER BY t.date DESC`;

        const result = await db.query(query, params);

        // Calculate Summary
        const summaryQuery = `
            SELECT 
                SUM(t.amount)::float as total_amount,
                SUM(t.profit) FILTER (WHERE t.status = 'SUCCESS')::float as total_profit,
                COUNT(t.id)::int as total_count
            FROM (
                ${query.split('ORDER BY')[0]}
            ) t
            WHERE t.status IN ('SUCCESS', 'PROCESS')
        `;

        const summaryRes = await db.query(summaryQuery, params);
        const summary = summaryRes.rows[0] || { total_amount: 0, total_profit: 0, total_count: 0 };

        res.json({
            transactions: result.rows,
            summary: {
                total_amount: summary.total_amount || 0,
                total_profit: summary.total_profit || 0,
                total_count: summary.total_count || 0
            }
        });

    } catch (err) {
        console.error("Get Transactions Error:", err);
        res.status(500).json({ error: err.message });
    }
};

// PATCH /api/v1/transactions/:id/status
const updateTransactionStatus = async (req, res) => {
    const client = await db.pool.connect();
    try {
        await client.query('BEGIN');
        await combo.lockInventory(client);
        const { status } = req.body;
        const transactionId = combo.id(req.params.id);
        const { rows: [transaction] } = await client.query(
            'SELECT type, status FROM transactions WHERE id = $1 FOR UPDATE', [transactionId]);
        if (!transaction) throw Object.assign(new Error('Transaksi tidak ditemukan'), { statusCode: 404 });
        if (transaction.status === status) {
            await client.query('COMMIT');
            return res.json({ message: 'Status sudah sama' });
        }
        const { rows: items } = await client.query(
            'SELECT * FROM transaction_items WHERE transaction_id = $1 ORDER BY id', [transactionId]);
        if (transaction.type === 'SALE') {
            if (transaction.status !== 'PROCESS' || !['SUCCESS', 'RETURN', 'CANCELLED'].includes(status)) {
                throw combo.conflict('Penjualan final hanya dapat dibalik melalui refund');
            }
            const legacy = items.every(item => item.stock_acquisition_id === null);
            if (status === 'SUCCESS' && legacy) {
                for (const item of items) {
                    const unit = await combo.getStock(client, item.item_type, item.item_id);
                    if (unit.status !== 'Sold') throw combo.conflict('Periksa status stok pesanan lama');
                }
                const { rowCount: rivals } = await client.query(
                    `SELECT 1 FROM transaction_items line JOIN transaction_items other
                       ON other.item_id = line.item_id AND other.item_type = line.item_type
                      AND other.transaction_id <> line.transaction_id
                     JOIN transactions t ON t.id = other.transaction_id
                     WHERE line.transaction_id = $1 AND t.type = 'SALE'
                       AND t.status IN ('PROCESS','SUCCESS') LIMIT 1`, [transactionId]);
                if (rivals) throw combo.conflict('Unit pesanan lama terhubung ke transaksi penjualan lain');
                await client.query("UPDATE transactions SET status = 'SUCCESS' WHERE id = $1", [transactionId]);
            } else if (status === 'SUCCESS') {
                const lines = await combo.checkSaleItems(client, items, { statuses: ['Reserved'] });
                const { rows: reservations } = await client.query(
                    'SELECT acquisition_id FROM stock_reservations WHERE sale_transaction_id = $1 AND released_at IS NULL',
                    [transactionId]);
                if (lines.some(line => !reservations.some(row => row.acquisition_id === line.stock.acquisition_id))) {
                    throw combo.conflict('Reservasi penjualan tidak lengkap');
                }
                await combo.completeSale(client, transactionId, lines);
            } else {
                const { rows: conflicts } = await client.query(
                    `SELECT 1 FROM transaction_items line JOIN transaction_items other
                       ON other.item_id = line.item_id AND other.item_type = line.item_type
                      AND other.transaction_id <> line.transaction_id
                     JOIN transactions t ON t.id = other.transaction_id
                     WHERE line.transaction_id = $1 AND t.type = 'SALE'
                       AND t.status IN ('SUCCESS','PROCESS') LIMIT 1`, [transactionId]);
                if (legacy && conflicts.length) throw combo.conflict('Stok penjualan lama perlu diperiksa manual');
                for (const item of items) {
                    await client.query(
                        `UPDATE ${combo.stockTable(item.item_type)} SET status = 'Ready'
                         WHERE id = $1 AND status = $2`, [item.item_id, legacy ? 'Sold' : 'Reserved']);
                }
                await client.query(
                    "UPDATE stock_reservations SET released_at = now(), release_reason = 'CANCELLED' WHERE sale_transaction_id = $1 AND released_at IS NULL",
                    [transactionId]);
                await client.query("UPDATE transactions SET status = 'RETURN' WHERE id = $1", [transactionId]);
            }
        } else if (transaction.type === 'PURCHASE') {
            if (status !== 'SUCCESS' || transaction.status !== 'PROCESS') {
                throw combo.conflict('Gunakan retur pembelian untuk barang yang dikembalikan');
            }
            await client.query("UPDATE transactions SET status = 'SUCCESS' WHERE id = $1", [transactionId]);
        } else {
            if (!['SUCCESS', 'PROCESS', 'RETURN'].includes(status)) throw combo.conflict('Status tidak valid');
            const { rowCount: adjustment } = await client.query(
                'SELECT 1 FROM stock_cost_adjustments WHERE source_transaction_id = $1', [transactionId]);
            if (['SALE_REFUND','PURCHASE_RETURN'].includes(transaction.type) || adjustment) {
                throw combo.conflict('Retur atau penyesuaian modal sudah final');
            }
            await client.query('UPDATE transactions SET status = $2 WHERE id = $1', [transactionId, status]);
        }
        await client.query('COMMIT');
        res.json({ message: 'Status transaksi berhasil diubah' });
    } catch (err) {
        await client.query('ROLLBACK');
        res.status(err.statusCode || 500).json({ error: err.message });
    } finally {
        client.release();
    }
};

// GET /api/v1/transactions/:id
const getTransactionDetails = async (req, res) => {
    try {
        const { id } = req.params;

        // 1. Get main transaction data
        const trxQuery = `
            SELECT 
                t.id, t.date::text as date, t.total_amount, t.total_cogs AS original_cogs,t.effective_cogs AS total_cogs,
                ${estimatedProfit} AS estimated_profit,
                t.notes, t.platform, t.type, t.status
            FROM v_effective_transactions t
            WHERE t.id = $1
        `;
        const trxRes = await db.query(trxQuery, [id]);

        if (trxRes.rowCount === 0) {
            return res.status(404).json({ message: "Transaksi tidak ditemukan" });
        }

        const transaction = trxRes.rows[0];

        // 2. Get transaction items data
        const itemsQuery = `
            SELECT 
                ti.id as transaction_item_id,
                ti.item_type,
                ti.item_id,
                ti.price,
                ti.cogs AS original_cogs,ti.effective_cogs AS cogs,
                CASE WHEN ti.effective_cogs IS NOT NULL THEN 'KNOWN' ELSE ti.cogs_status END cogs_status,
                s.sub_model_name_at_sale, ti.stock_acquisition_id, ti.package_drone_id,
                CASE 
                    WHEN ti.item_type = 'Drone' THEN coalesce(s.sub_model_name_at_sale,s.model_name_at_sale,dm.model_name)
                    WHEN ti.item_type = 'Accessory' THEN acc.name
                END as item_name,
                CASE 
                    WHEN ti.item_type = 'Drone' THEN d.serial_number
                    WHEN ti.item_type = 'Accessory' THEN ai.serial_number
                END as serial_number
            FROM v_effective_items ti LEFT JOIN sale_package_snapshots s ON s.sale_drone_item_id=ti.id
            LEFT JOIN drones d ON ti.item_id = d.id AND ti.item_type = 'Drone'
            LEFT JOIN drone_models dm ON d.model_id = dm.id
            LEFT JOIN accessory_items ai ON ti.item_id = ai.id AND ti.item_type = 'Accessory'
            LEFT JOIN accessories acc ON ai.accessory_id = acc.id
            WHERE ti.transaction_id = $1
        `;

        const itemsRes = await db.query(itemsQuery, [id]);

        // Format the response
        transaction.items = itemsRes.rows;

        // Calculate total profit
        transaction.total_profit = (transaction.type === 'SALE' && transaction.status !== 'SUCCESS') || transaction.items.some(item => item.cogs_status === 'UNKNOWN')
            ? null : parseFloat(transaction.total_amount) - parseFloat(transaction.total_cogs);

        res.json({
            message: "Berhasil mengambil detail transaksi",
            transaction
        });

    } catch (err) {
        console.error("Get Transaction Details Error:", err);
        res.status(500).json({ error: err.message });
    }
};

// DELETE /api/v1/transactions/:id
const deleteTransaction = async (req, res) => {
    const { id } = req.params;
    const client = await db.pool.connect();

    try {
        await client.query('BEGIN');
        await combo.lockInventory(client);

        // 1. Get transaction info
        const trxQuery = await client.query('SELECT type, status FROM transactions WHERE id = $1', [id]);
        if (trxQuery.rowCount === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ message: "Transaksi tidak ditemukan" });
        }
        const trxType = trxQuery.rows[0].type;
        const { rowCount: adjustment } = await client.query(
            'SELECT 1 FROM stock_cost_adjustments WHERE source_transaction_id = $1', [id]);
        if (['SALE','PURCHASE','SALE_REFUND','PURCHASE_RETURN'].includes(trxType) || adjustment) {
            throw combo.conflict('Transaksi berjejak stok tidak dapat dihapus. Gunakan pembatalan atau retur.');
        }

        await client.query('DELETE FROM transaction_items WHERE transaction_id = $1', [id]);

        // 5. Delete the transaction itself
        await client.query('DELETE FROM transactions WHERE id = $1', [id]);

        await client.query('COMMIT');
        
        const message = 'Transaksi berhasil dihapus';
        res.json({ message });

    } catch (err) {
        await client.query('ROLLBACK');
        console.error("Delete Transaction Error:", err);
        res.status(err.statusCode || 500).json({ error: err.message });
    } finally {
        client.release();
    }
};

module.exports = { createSale, getTransactions, getTransactionDetails, updateTransactionStatus, deleteTransaction };
