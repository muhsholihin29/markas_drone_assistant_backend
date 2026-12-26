const test = require('node:test');
const assert = require('node:assert/strict');
const {Client} = require('pg');
const fs = require('node:fs');
const sync = require('../src/services/syncMarketplaceLinks');

test('price periods and link reconciliation', {skip: !process.env.PRICE_TEST_PORT}, async () => {
    const db = new Client({host:'127.0.0.1', port:Number(process.env.PRICE_TEST_PORT),
        user:'postgres', database:'postgres'});
    await db.connect();
    const schema = 'price_test_' + process.pid;
    const rows = async sql => (await db.query(sql)).rows;
    try {
        await db.query(`CREATE SCHEMA ${schema}; SET search_path TO ${schema};
            CREATE TABLE drones(id int primary key, status text, est_sell_price numeric);
            CREATE TABLE accessory_items(LIKE drones);
            CREATE TABLE marketplace_links(id serial primary key,item_type text,item_id int,platform text,
                url text,platform_price numeric,admin_fee_pct numeric,flat_fee numeric);
            CREATE TABLE bundle_marketplace_links(id serial primary key,bundle_id int,label text,platform text,
                url text,platform_price numeric,admin_fee_pct numeric,flat_fee numeric);
            INSERT INTO drones VALUES(1,'Ready',100);
            INSERT INTO marketplace_links VALUES(default,'Drone',1,'A','x',100,0,0);`);
        await db.query(fs.readFileSync(__dirname+'/../migrations/006_price_history.sql','utf8'));
        const link = {platform:'A',url:'x',platform_price:100};
        const save = links => sync(db,'Drone',1,links);
        const history = () => rows('SELECT * FROM marketplace_price_history ORDER BY id');
        await save([link]);
        await save(undefined);
        assert.equal((await history()).length,1);
        assert.equal((await history())[0].baseline,true);
        await save([{...link,admin_fee_pct:5}]);
        assert.equal((await rows('SELECT * FROM stock_price_periods WHERE listing_id=1')).length,1);
        await save([{...link,platform_price:90}]);
        await save([link]);
        const periods = await rows('SELECT * FROM stock_price_periods WHERE listing_id=1 ORDER BY period_no');
        assert.deepEqual(periods.map(r=>r.price),['100','90','100']);
        assert.ok(periods[0].ended && periods[1].ended && !periods[2].ended);
        await db.query('BEGIN');
        await save([]);
        await db.query('ROLLBACK');
        assert.equal((await history()).at(-1).effective_until,null);
        await save([]);
        assert.ok((await history()).at(-1).effective_until);
        await sync(db,'Bundle',1,[link]);
        await sync(db,'Bundle',1,[{...link,platform_price:110}]);
        assert.equal((await history()).filter(r=>r.item_type==='Bundle').length,2);
        await db.query(`UPDATE drones SET est_sell_price=100;
            UPDATE drones SET est_sell_price=95;
            UPDATE drones SET status='Sold';
            INSERT INTO accessory_items VALUES(1,'Ready',NULL);
            UPDATE accessory_items SET est_sell_price=20;`);
        const estimates = await rows('SELECT * FROM stock_price_periods WHERE listing_id IS NULL');
        assert.equal(estimates.length,4);
        assert.equal(estimates.filter(r=>!r.ended).length,2);
    } finally {
        await db.query('ROLLBACK');
        await db.query('DROP SCHEMA '+schema+' CASCADE');
        await db.end();
    }
});
