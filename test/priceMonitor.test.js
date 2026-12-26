const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const {Client} = require('pg');
const {save,list,history} = require('../src/controllers/priceMonitorController');
const db = require('../src/config/db');
const timeline = require('../src/services/stockPriceTimeline');
const {signal} = require('../src/services/competitorAlerts');
const {snapshotSql}=require('../src/services/opportunitySnapshot');

test('competitor threshold, observation, risk and explicit HOLD',()=>{
    const item={listing_id:1,proceeds:100,floor_price:90,status:'REVIEW'};
    const ref={samples:3,median:108,prior_samples:2,prior:140};
    assert.equal(signal(item,ref).type,'UPSIDE');
    assert.equal(signal(item,{...ref,prior_samples:3}).type,'DROP');
    assert.equal(signal(item,{...ref,median:92}).type,'PREMIUM');
    assert.equal(signal(item,{...ref,samples:2}),null);
    assert.equal(signal({...item,status:'RISK'},ref),null);
    assert.equal(signal({...item,status:'HOLD',last_decision:'HOLD'},ref),null);
    assert.equal(signal({...item,status:'HOLD'},{...ref,median:80}),null);
});

test('margin floor, review calendar, history, stale decisions and price overrides',
    {skip: !process.env.PRICE_TEST_PORT}, async t => {
    const c = new Client({host:'127.0.0.1', port:Number(process.env.PRICE_TEST_PORT),
        user:'postgres', database:'postgres'});
    await c.connect();
    t.mock.method(db,'query',c.query.bind(c));
    const response = {json(value){this.data=value;}};
    const read = async () => (await c.query("SELECT * FROM price_monitor WHERE kind='Drone'")).rows[0];
    try {
        await c.query(`BEGIN;
            CREATE SCHEMA monitor_fixture;
            SET LOCAL search_path TO monitor_fixture;
            CREATE TABLE drones(id int PRIMARY KEY,status text,est_sell_price numeric,purchase_date date,
                purchase_price numeric,model_id int,sub_model_id int);
            CREATE TABLE drone_models(id int,model_name text);
            CREATE TABLE drone_sub_models(id int,name text);
            CREATE TABLE accessories(id int,name text);
            CREATE TABLE accessory_items(id int,status text,est_sell_price numeric,purchase_date date,
                purchase_price numeric,accessory_id int,drone_id int);
            CREATE TABLE marketplace_links(id int,item_type text,item_id int,platform text,url text,
                platform_price numeric,admin_fee_pct numeric,flat_fee numeric);
            CREATE TABLE bundle_marketplace_links(id int,bundle_id int,platform text,url text,
                platform_price numeric,admin_fee_pct numeric,flat_fee numeric);
            CREATE TABLE bundle_presets(id int,name text);
            CREATE TABLE bundle_preset_items(bundle_id int,item_type text,item_id int);
            INSERT INTO drone_models VALUES(1,'Mini');
            INSERT INTO drones VALUES(1,'Ready',11500000,current_date-200,10000000,1,1);
            INSERT INTO marketplace_links VALUES(1,'Drone',1,'A','url',13000000,8,0);
            INSERT INTO accessories VALUES(1,'Battery');
            INSERT INTO accessory_items VALUES(1,'Ready',20,current_date-50,10,1,NULL);
            INSERT INTO bundle_presets VALUES(1,'Pack');
            INSERT INTO bundle_preset_items VALUES(1,'Drone',1),(1,'Accessory',1);
            INSERT INTO bundle_marketplace_links VALUES(1,1,'B','url',15000000,5,2);`);
        for(const name of ['006_price_history','007_price_monitor']){
            const sql = fs.readFileSync(__dirname+'/../migrations/'+name+'.sql','utf8');
            await c.query(sql.replace('BEGIN;','').replace('COMMIT;',''));
        }
        assert.equal((await read()).status,'HOLD');
        await c.query(`ALTER TABLE drones ADD COLUMN condition_score int DEFAULT 5, ADD COLUMN condition text DEFAULT 'Bekas';
            ALTER TABLE accessory_items ADD COLUMN condition_score int DEFAULT 5, ADD COLUMN condition text DEFAULT 'Bekas';
            CREATE TABLE market_drones(id int,drone_model_id int,sub_model_id int,condition_score int,condition text DEFAULT 'Bekas');
            CREATE TABLE market_accessories(id int,accessory_id int,condition_score int,condition text);
            CREATE TABLE market_items(id int,status text,created_at date,price numeric,author_id text,link text,source_platform text DEFAULT 'Facebook Group');
            INSERT INTO market_drones SELECT i,1,1,5,'Bekas' FROM generate_series(1,6) i;
            INSERT INTO market_items SELECT i,'Active',current_date,14000000,least(i,3)::text,'link'||i,'Facebook Group'
              FROM generate_series(1,6) i;
            UPDATE market_drones SET condition='Baru' WHERE id=5;
            UPDATE market_items SET author_id='owner',link='url' WHERE id=6;`);
        await list({},response);
        assert.equal(response.data.items.find(r=>r.kind==='Drone').competitor.samples,3);
        assert.equal(response.data.items.length,3);
        assert.equal(response.data.items.find(r=>r.kind==='Bundle').cost,10000010);
        await c.query(`UPDATE estimated_sell_price_history SET effective_from=now()-interval '60 days';
            UPDATE marketplace_price_history SET effective_from=now()-interval '50 days';`);
        const base = await read();
        assert.equal(base.status,'REVIEW');
        await save(c,{...base,decision:'PROTECT',min_profit:1000000,min_roi:15,target_profit:1800000});
        const item = await read();
        assert.equal(item.floor_price,12500000);
        assert.equal(item.profit,1960000);
        const hold = {...item,decision:'HOLD',reason:'Sulit kulakan',days:30};
        await save(c,hold);
        const kept = await read();
        assert.equal(kept.status,'HOLD');
        assert.equal(kept.price_days,50);
        assert.ok([1,15].includes(kept.due.getDate()));
        await assert.rejects(save(c,hold),{httpCode:409});
        const edit = {...kept,decision:'REPRICE',new_price:12000000,reason:'Harga di platform berubah'};
        await assert.rejects(save(c,edit),{httpCode:422});
        await save(c,{...edit,confirm_below_floor:true});
        assert.equal((await read()).status,'RISK');
        assert.equal((await read()).price_days,0);
        assert.equal((await c.query('SELECT * FROM price_review_history')).rowCount,2);
        await history({body:edit},response);
        assert.deepEqual(response.data.items.map(r=>r.decision),['REPRICE','HOLD']);
        assert.equal(response.data.items[1].reason,'Sulit kulakan');
        await c.query(`UPDATE market_items SET status='Sold';
            INSERT INTO market_drones VALUES(9,1,1,5);
            INSERT INTO market_items VALUES(9,'Active',current_date,12900000);`);
        const data = await timeline(c,'Drone',1);
        assert.equal(data.periods[0].previous,13000000);
        assert.equal(data.periods[0].price,12000000);
        assert.equal(data.floors['1'],12500000);
        assert.equal(data.median,12900000);
        assert.equal(data.reviews.length,2);
        assert.equal((await timeline(c,'Accessory',1)).periods.length,1);
        await c.query(`CREATE TABLE transactions(type text,status text,total_amount numeric);
            INSERT INTO transactions VALUES ('CAPITAL_INJECTION','SUCCESS',1000),('PURCHASE','PROCESS',300),
              ('SALE','PROCESS',500),('SALE_REFUND','SUCCESS',75),('PURCHASE_RETURN','SUCCESS',25);
            ALTER TABLE market_items ADD COLUMN title text, ADD COLUMN item_type text;
            CREATE TABLE market_analysis(id int, market_item_id int, created_at timestamp, fair_price numeric,buy_recommendation text);
            UPDATE market_items SET link='https://example.com/deal9',title='Mini',created_at=current_date WHERE id=9;
            INSERT INTO market_analysis VALUES (1,9,now()-interval '1 day',1,'PASS'),(2,9,now(),14500000,'BUY'),
                (3,1,now(),14500000,'BUY');`);
        const snapshot=(await c.query(snapshotSql)).rows[0];
        assert.equal(snapshot.cash_available,650);
        assert.equal(snapshot.pending_cash,500);
        assert.deepEqual(snapshot.deals.map(d=>d.id),[9]);
        await assert.rejects(save(c,{...await read(),decision:'HOLD',reason:'Risk',days:30}),{httpCode:400});
        await c.query("UPDATE drones SET status='Sold'");
        assert.deepEqual((await c.query("SELECT kind FROM price_monitor")).rows,[{kind:'Accessory'}]);
    } finally {
        await c.query('ROLLBACK');
        await c.end();
    }
});
