const db = require('../config/db');
const {addCompetitorAlerts} = require('../services/competitorAlerts');

function check(condition, message, code = 400) {
    if (!condition) throw Object.assign(new Error(message), {httpCode:code});
}

function identity(body) {
    const {kind, item_id, listing_id} = body;
    check(['Drone','Accessory','Bundle'].includes(kind) &&
        Number.isInteger(item_id) && item_id>0 &&
        (listing_id===null || Number.isInteger(listing_id) && listing_id>0), 'Identitas stok tidak valid');
    return [kind,item_id,listing_id];
}

function respond(handler) {
    return async (req,res) => {
        try {
            res.json(await handler(req));
        } catch (err) {
            if (!err.httpCode) console.error('Price monitor',err.message);
            res.status(err.httpCode || 500).json({error:err.httpCode ? err.message : 'Observasi harga belum tersedia.'});
        }
    };
}

const list = respond(async () => {
    const {rows} = await db.query(`SELECT kind,item_id,name,listing_id,platform,price,cost,estimate,
        min_profit,target_profit,min_roi,fee_pct,flat_fee,stock_days,price_days,min_days,
        proceeds,profit,floor_price,due::text,status,version,last_decision,last_reason
        FROM price_monitor ORDER BY CASE status WHEN 'RISK' THEN 1 WHEN 'REVIEW' THEN 2
        WHEN 'OPTIMIZE' THEN 3 ELSE 4 END,due NULLS LAST,name,item_id,listing_id`);
    try {
        await addCompetitorAlerts(db,rows);
    } catch (err) {
        console.error('Competitor data unavailable',err.message);
        return {items:rows,competitor_unavailable:true};
    }
    return {items:rows};
});

const history = respond(async req => {
    const [kind,id,listing] = identity(req.body);
    const {rows} = await db.query(`SELECT reviewed_at,decision,recommendation,reason,price,new_price,
        floor_price,profit,platform,next_review::text FROM price_review_history
        WHERE kind=$1 AND item_id=$2 AND listing_id=$3 ORDER BY id DESC`,[kind,id,listing]);
    return {items:rows};
});

const money = n => Number.isSafeInteger(n) && n>=0 && n<1e15;

async function save(client, body) {
    const keys = identity(body);
    const [kind,id,listing] = keys;
    const bundle = kind==='Bundle';
    const source = bundle ? 'bundle_marketplace_links' : 'marketplace_links';
    const parent = {Drone:'drones',Accessory:'accessory_items',Bundle:'bundle_presets'}[kind];
    await client.query(`SELECT id FROM ${parent} WHERE id=$1 FOR UPDATE`,[id]);
    if (listing) await client.query(`SELECT id FROM ${source} WHERE id=$1 FOR UPDATE`,[listing]);
    const {rows:[row]} = await client.query(`SELECT * FROM price_monitor
        WHERE kind=$1 AND item_id=$2 AND listing_id IS NOT DISTINCT FROM $3`, keys);
    check(row && row.version===body.version,'Data sudah berubah. Muat ulang sebelum menyimpan.',409);

    if (body.decision==='PROTECT') {
        const {min_profit:min,target_profit:target,min_roi:roi} = body;
        check(money(min) && money(target) && (!target || target>=min) &&
            Number.isFinite(roi) && roi>=0 && roi<100000 && Number(roi.toFixed(2))===roi,
            'Cek batas profit, target dan ROI.');
        await client.query(`INSERT INTO price_protection(kind,item_id,min_profit,target_profit,min_roi)
            VALUES($1,$2,$3,$4,$5) ON CONFLICT(kind,item_id) DO UPDATE SET
            min_profit=excluded.min_profit,target_profit=excluded.target_profit,min_roi=excluded.min_roi,
            revision=price_protection.revision+1`,[kind,id,min,target,roi]);
        return;
    }

    const {decision,reason,new_price:price,days} = body;
    check(listing && row.price>0 && ['HOLD','OPTIMIZE','REPRICE'].includes(decision),'Pilih iklan dan keputusan yang valid.');
    check(typeof reason==='string' && reason.trim().length>0 && reason.length<=500,'Isi alasan keputusan.');
    const reprice = decision==='REPRICE';
    if (reprice) {
        check(money(price) && price>0 && price!==Number(row.price),'Masukkan harga baru yang berbeda.');
        check(row.floor_price!=null,'Lengkapi HPP dan biaya sebelum mengubah harga.');
        check(price>=Number(row.floor_price) || body.confirm_below_floor===true,
            'Harga di bawah batas minimum. Konfirmasikan pengecualian secara eksplisit.',422);
        const result = await client.query(`UPDATE ${source} SET platform_price=$1 WHERE id=$2`,[price,listing]);
        check(result.rowCount===1,'Iklan sudah tidak tersedia.',409);
    } else {
        check([14,30,60].includes(days),'Pilih interval evaluasi.');
        check(row.status!=='RISK' || decision!=='HOLD','Risiko margin perlu ditangani terlebih dahulu.');
    }
    await client.query(`INSERT INTO price_review_history
        (kind,item_id,listing_id,recommendation,decision,reason,price,new_price,floor_price,
         profit,platform,basis,next_review)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,
          price_review_slot((statement_timestamp() AT TIME ZONE 'Asia/Jakarta')::date+$13::int))`,
        [...keys,row.status,decision,reason.trim(),row.price,reprice?price:null,row.floor_price,
            row.profit,row.platform,row.basis,reprice?null:days]);
}

const update = respond(async req => {
    const client = await db.pool.connect();
    try {
        await client.query('BEGIN');
        await save(client,req.body);
        await client.query('COMMIT');
        return {saved:true};
    } catch (error) {
        await client.query('ROLLBACK');
        throw error;
    } finally {
        client.release();
    }
});

const {snapshotSql} = require('../services/opportunitySnapshot');
const opportunities = respond(async () => (await db.query(snapshotSql)).rows[0]);

module.exports = {list,history,update,save,opportunities};
