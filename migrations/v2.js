const fs = require('node:fs');
const path = require('node:path');

async function backupInventory(client) {
    const dir = fs.mkdtempSync(path.join(require('node:os').homedir(),'markas-v1-backup-'));
    const tables=['drones','accessory_items','drone_models','drone_sub_models','accessories',
        'transactions','transaction_items','purchase_combos','stock_acquisitions','stock_cost_adjustments',
        'stock_cost_adjustment_items','sale_package_snapshots','sale_package_items','drone_package_operations',
        'drone_package_events','sale_refund_items','purchase_return_items','stock_reservations','inventory_commands'];
    await client.query('LOCK TABLE '+tables.join(',')+' IN SHARE MODE');
    for (const table of tables) {
        const {rows:[row]} = await client.query(
            'SELECT count(*) n,coalesce(json_agg(t),\'[]\')::text data FROM '+table+' t');
        const file = path.join(dir,table+'.json');
        fs.writeFileSync(file,row.data,{flag:'wx',mode:0o600});
        const raw = fs.readFileSync(file,'utf8');
        if(raw!==row.data || JSON.parse(raw).length!==Number(row.n)) throw Error('Backup tidak lengkap: '+table);
    }
    console.log('Backup V1',dir);
}

async function migrate(client, dryRun = false, backup = false) {
    await client.query('BEGIN');
    try {
        await client.query('SELECT pg_advisory_xact_lock(492013)');
        if ((await client.query("SELECT to_regclass('purchase_lots') existing")).rows[0].existing) {
            await client.query('ROLLBACK');
            return;
        }
        const audit = async () => (await client.query(`
            SELECT (SELECT count(*) FROM stock_acquisitions) units,
                (SELECT sum(total_amount) FROM transactions) cash,
                (SELECT sum(total_cogs) FROM transactions) cogs,
                (SELECT sum(purchase_price) FROM drones) drones,
                (SELECT sum(purchase_price) FROM accessory_items) accessories,
                (SELECT count(*) FROM accessory_items WHERE drone_id IS NOT NULL) attached`)).rows[0];
        if (backup) await backupInventory(client);
        const before = await audit();
        for (const name of ['002_purchase_lots','003_package_journal','004_package_reports','005_sale_snapshots']) {
            await client.query(fs.readFileSync(path.join(__dirname,name+'.sql'),'utf8'));
        }
        const after = await audit();
        require('node:assert/strict').deepEqual(after,before);
        await client.query('SELECT count(*) FROM v_purchase_lot_profitability');
        await client.query(dryRun ? 'ROLLBACK' : 'COMMIT');
        return after;
    } catch (error) {
        await client.query('ROLLBACK');
        throw error;
    }
}
module.exports = migrate;
if (require.main === module) {
    const {pool} = require('../src/config/db');
    pool.connect().then(async client => {
        const apply = process.argv.includes('--apply');
        try { console.log(await migrate(client, !apply, apply)); }
        finally { client.release(); }
    }).catch(error => { console.error(error.message); process.exitCode=1; }).finally(()=>pool.end());
}
