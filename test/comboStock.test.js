const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { test } = require('node:test');
const { allocate } = require('../src/services/comboStock');

test('alokasi rupiah menyimpan total dan membagikan sisa secara deterministik', () => {
    assert.deepEqual(allocate(8000000, [70,20,5,5]), [5600000,1600000,400000,400000]);
    assert.deepEqual(allocate(10, [1,1,1]), [4,3,3]);
    assert.throws(() => allocate(10, [0,0]));
});

test('alur Combo pada PostgreSQL lokal terisolasi', { skip: process.env.COMBO_PG_TEST !== '1' }, async () => {
    process.env.DB_HOST = '127.0.0.1';
    process.env.DB_PORT = '55492';
    process.env.DB_USER = 'combo_test';
    process.env.DB_NAME = 'combo_test';
    process.env.DB_PASSWORD = '';
    const { Client } = require('pg');
    const admin = new Client({
        host: '127.0.0.1', port: 55492, user: 'combo_test', database: 'combo_test', password: '',
    });
    await admin.connect();
    const identity = await admin.query('SELECT current_database() AS db, current_user AS role, inet_server_port() AS port');
    assert.deepEqual(identity.rows[0], { db: 'combo_test', role: 'combo_test', port: 55492 });
    const schema = 'combo_suite_' + process.pid + '_' + Date.now();
    await admin.query('CREATE SCHEMA ' + schema);
    process.env.PGOPTIONS = '-c search_path=' + schema;
    const db = require('../src/config/db');
    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use('/transactions', require('../src/routes/transactionRoutes'));
    app.use('/inventory', require('../src/routes/inventoryRoutes'));
    const server = app.listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    const base = 'http://127.0.0.1:' + server.address().port;
    async function call(method, path, body) {
        const reply = await fetch(base + path, {
            method, headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body)
        });
        return { status: reply.status, data: await reply.json() };
    }
    try {
        await db.query(`
            CREATE TABLE drone_models (id serial PRIMARY KEY, model_name text);
            CREATE TABLE drone_sub_models (id serial PRIMARY KEY, model_id int REFERENCES drone_models, name text);
            CREATE TABLE accessories (id serial PRIMARY KEY, name text, compatible_drone_model_ids jsonb DEFAULT '[1]');
            CREATE TABLE drones (id serial PRIMARY KEY, model_id int REFERENCES drone_models, sub_model_id int REFERENCES drone_sub_models,
                serial_number text, purchase_price numeric, est_sell_price numeric, status text, condition text,
                condition_score int, notes text, purchase_date date);
            CREATE TABLE accessory_items (id serial PRIMARY KEY, drone_id int REFERENCES drones, accessory_id int REFERENCES accessories,
                serial_number text, purchase_price numeric, est_sell_price numeric, status text, condition text,
                condition_score int, notes text, purchase_date date);
            CREATE TABLE transactions (id serial PRIMARY KEY, type text, date date, total_amount numeric, total_cogs numeric DEFAULT 0,
                notes text, platform text, status text);
            CREATE TABLE transaction_items (id serial PRIMARY KEY, transaction_id int REFERENCES transactions, item_type text,
                item_id int, price numeric, quantity int DEFAULT 1, cogs numeric DEFAULT 0);
            CREATE TABLE marketplace_links (id serial PRIMARY KEY, item_type text, item_id int, platform text, url text,
                platform_price numeric, admin_fee_pct numeric, flat_fee numeric);
            CREATE TABLE item_images (id serial PRIMARY KEY, item_type text, item_id int, image_url text);
            INSERT INTO drone_models (model_name) VALUES ('DJI Mini');
            INSERT INTO accessories (name) VALUES ('Baterai');
            INSERT INTO drones (model_id, purchase_price, status) VALUES (1, 5500, 'Ready');
            INSERT INTO accessory_items (drone_id, accessory_id, purchase_price, status) VALUES (1,1,500,'Ready');
        `);
        const migration = readFileSync('migrations/001_combo_stock_history.sql','utf8');
        await db.query(migration);
        await db.query(migration);
        const migrationClient = await db.pool.connect();
        try {
            await require('../migrations/v2')(migrationClient);
            await require('../migrations/v2')(migrationClient);
        } finally { migrationClient.release(); }
        assert.equal((await db.query("SELECT count(*)::int AS n FROM drone_package_operations WHERE kind='BASELINE'")).rows[0].n, 1);

        const stock = require('../src/services/comboStock');
        const client = await db.pool.connect();
        try {
            await client.query('BEGIN');
            await stock.packageOperation(client,'EDIT','Lepas baterai');
            await client.query('UPDATE accessory_items SET drone_id=NULL WHERE id=1');
            await client.query('COMMIT');
        } finally { client.release(); }
        const history = await call('GET','/inventory/stocks/drones/1/package-history');
        assert.equal(history.status,200);
        assert.deepEqual(history.data.map(event => event.kind), ['EDIT','BASELINE']);

        const sale = { total_price: 7000, status: 'PROCESS', request_id:'a2451112-991f-4eeb-ab17-22278b009001',
            items: [{ item_type:'Drone', item_id:1, price:7000 }] };
        const held = await call('POST','/transactions/sale',sale);
        const unknown = await call('GET','/transactions?type=SALE&status=PROCESS');
        assert.equal(unknown.data.transactions[0].estimated_profit,null);
        assert.equal(held.status,201,JSON.stringify(held.data));
        assert.deepEqual(await call('POST','/transactions/sale',sale), held);
        const competing = await call('POST','/transactions/sale',{...sale,request_id:null});
        assert.equal(competing.status,409);
        const confirmation = await call('PATCH','/transactions/' + held.data.transaction_id + '/status',{ status:'SUCCESS' });
        assert.equal(confirmation.status,200,JSON.stringify(confirmation.data));
        const report = await call('GET','/transactions/package-sales');
        assert.equal(report.status,200,JSON.stringify(report.data));
        assert.deepEqual(report.data[0].package_key, []);
        assert.equal(report.data[0].net_units,1);
        const detail = await call('GET','/transactions/' + held.data.transaction_id);
        const lineId = detail.data.transaction.items[0].transaction_item_id;
        assert.equal(detail.data.transaction.items[0].cogs_status, 'UNKNOWN');
        assert.equal(detail.data.transaction.total_profit, null);

        const refundRequest = { request_id:'a2451112-991f-4eeb-ab17-22278b009002',
            items: [{ original_sale_item_id: lineId, stock_disposition:'READY', refund_amount_rp:7000 }] };
        const refund = await call('POST','/transactions/' + held.data.transaction_id + '/sale-refunds', refundRequest);
        assert.equal(refund.status,201,JSON.stringify(refund.data));
        assert.deepEqual(await call('POST','/transactions/' + held.data.transaction_id + '/sale-refunds', refundRequest),refund);
        assert.equal((await call('GET','/transactions/package-sales')).data[0].net_units,0);
        const returned = await db.query('SELECT status FROM drones WHERE id=1');
        assert.equal(returned.rows[0].status,'Ready');

        const correction = await call('POST','/inventory/stock-cost-adjustments',{
            kind:'ESTABLISH_COST', reason:'Nota lama terverifikasi', items:[{item_type:'Drone',item_id:1,new_cost_rp:5500}]
        });
        assert.equal(correction.status,201,JSON.stringify(correction.data));
        const newSale = await call('POST','/transactions/sale',{...sale,request_id:null,status:'SUCCESS'});
        assert.equal(newSale.status,201,JSON.stringify(newSale.data));
        assert.equal(newSale.data.total_cogs,5500);
        assert.equal(newSale.data.net_profit,1500);
        // Receive a Combo while payment is still PROCESS. Before physical receipt it cannot be sold.
        const form = new FormData();
        for (const [key, value] of Object.entries({
            type:'Drone', model_id:'1', name:'DJI Mini', serial_number:'COMBO-LOCAL',
            status:'Ready', condition:'Bekas', purchase_price:'5600', est_sell_price:'8000',
            transaction_status:'PROCESS', goods_received:'false', combo_total_cost:'8000',
            bundle_items:JSON.stringify([
                {acc_model_id:1,serial_number:'BAT-1',purchase_price:1200,est_sell_price:1600},
                {acc_model_id:1,serial_number:'BAT-2',purchase_price:1200,est_sell_price:1600}
            ])
        })) form.set(key,value);
        const purchaseResponse = await fetch(base + '/inventory/stocks',{method:'POST',body:form});
        const purchaseData = await purchaseResponse.json();
        assert.equal(purchaseResponse.status,201,JSON.stringify(purchaseData));
        const droneId = purchaseData.id;
        const purchase = (await db.query('SELECT * FROM purchase_combos ORDER BY id DESC LIMIT 1')).rows[0];
        assert.equal(purchase.total_cost_rp,8000);
        const linked = (await db.query('SELECT id, status FROM accessory_items WHERE drone_id=$1 ORDER BY id',[droneId])).rows;
        assert.deepEqual(linked.map(item => item.status),['Inbound','Inbound']);
        const firstTry = await call('POST','/transactions/sale',{total_price:8000,items:[{item_type:'Drone',item_id:droneId,price:8000}]});
        assert.equal(firstTry.status,409);
        assert.equal((await call('POST','/transactions/' + purchase.purchase_transaction_id + '/receive-stock',{})).status,201);
        assert.equal((await db.query('SELECT status FROM transactions WHERE id=$1',[purchase.purchase_transaction_id])).rows[0].status,'PROCESS');

        // Removing a component from the existing edit form preserves its unit and cost as loose stock.
        const edit = new FormData();
        for (const [key, value] of Object.entries({
            type:'Drone',model_id:'1',status:'Ready',condition:'Bekas',serial_number:'COMBO-LOCAL',
            purchase_price:'5600',est_sell_price:'8000',
            bundle_items:JSON.stringify([{id:linked[0].id,serial_number:'BAT-1',condition:'Bekas',est_sell_price:1600}])
        })) edit.set(key,value);
        const edited = await fetch(base + '/inventory/stocks/' + droneId,{method:'PUT',body:edit});
        assert.equal(edited.status,200,await edited.text());
        assert.deepEqual((await db.query('SELECT drone_id,purchase_price FROM accessory_items WHERE id=$1',[linked[1].id])).rows[0],
            {drone_id:null,purchase_price:1200});

        const packaged = await call('POST','/transactions/sale',{ total_price:8500, items:[
            {item_type:'Drone',item_id:droneId,price:8500},
            {item_type:'Accessory',item_id:linked[0].id,package_drone_id:droneId,price:0}
        ] });
        assert.equal(packaged.status,201,JSON.stringify(packaged.data));
        assert.equal(packaged.data.total_cogs,6800);
        const packageSaleId = packaged.data.transaction_id;
        const pkgDetail = await call('GET','/transactions/' + packageSaleId);
        const batteryLine = pkgDetail.data.transaction.items.find(item => item.item_type === 'Accessory');
        const partial = await call('POST','/transactions/' + packageSaleId + '/sale-refunds',{
            items:[{original_sale_item_id:batteryLine.transaction_item_id,stock_disposition:'INSPECTION',refund_amount_rp:500}]
        });
        assert.equal(partial.status,201,JSON.stringify(partial.data));
        const packageRows = (await call('GET','/transactions/package-sales')).data;
        assert.equal(packageRows.find(row => JSON.stringify(row.package_key) === '[[1,1]]').net_units,1);

        const leftoverLine = (await db.query('SELECT id FROM transaction_items WHERE transaction_id=$1 AND item_type=$2 AND item_id=$3',
            [purchase.purchase_transaction_id,'Accessory',linked[1].id])).rows[0];
        const supplierReturn = await call('POST','/transactions/' + purchase.purchase_transaction_id + '/purchase-returns',{
            items:[{purchase_item_id:leftoverLine.id,credit_rp:1100}]
        });
        assert.equal(supplierReturn.status,201,JSON.stringify(supplierReturn.data));
        const basis = (await db.query('SELECT original_cost_rp FROM stock_acquisitions WHERE accessory_item_id=$1',[linked[1].id])).rows[0];
        assert.equal(basis.original_cost_rp,1200);

        const waiting = await call('POST','/transactions/sale',{
            status:'PROCESS',total_price:10,items:[{item_type:'Drone',item_id:1,price:10}]
        });
        assert.equal(waiting.status,409);
        const beforeMove = await db.query("INSERT INTO drones (model_id,status,purchase_price) VALUES (1,'Ready',5000) RETURNING id");
        const targetId = beforeMove.rows[0].id;
        const recovered = await db.query("UPDATE accessory_items SET status='Ready' WHERE id=$1 RETURNING id",[linked[0].id]);
        const moved = await call('POST','/inventory/stocks/accessory_items/' + recovered.rows[0].id + '/package-position',{
            from_drone_id:null,to_drone_id:targetId
        });
        assert.equal(moved.status,201,JSON.stringify(moved.data));
        const order = { status:'PROCESS',total_price:7500,items:[
            {item_type:'Drone',item_id:targetId,price:7500},
            {item_type:'Accessory',item_id:linked[0].id,package_drone_id:targetId,price:0}
        ]};
        const attempts = await Promise.all([
            call('POST','/transactions/sale',order),
            call('POST','/transactions/sale',order)
        ]);
        assert.deepEqual(attempts.map(response => response.status).sort(),[201,409]);
        const pendingId = attempts.find(response => response.status === 201).data.transaction_id;
        const amend = await call('POST','/transactions/' + pendingId + '/amend-pending-sale',{
            total_price:7000,items:[{item_type:'Drone',item_id:targetId,price:7000}],
            detach_accessory_ids:[linked[0].id]
        });
        assert.equal(amend.status,201,JSON.stringify(amend.data));
        assert.deepEqual((await db.query('SELECT drone_id,status FROM accessory_items WHERE id=$1',[linked[0].id])).rows[0],
            {drone_id:null,status:'Ready'});
        const cancel = await call('PATCH','/transactions/' + pendingId + '/status',{status:'RETURN'});
        assert.equal(cancel.status,200,JSON.stringify(cancel.data));
        assert.equal((await db.query('SELECT status FROM drones WHERE id=$1',[targetId])).rows[0].status,'Ready');
        const newBundle = new FormData();
        for (const [key,value] of Object.entries({
            type:'Drone',model_id:'1',status:'Ready',condition:'Bekas',purchase_price:'2000',
            name:'Drone kedua',serial_number:'COMBO-ATTACH-LEGACY',combo_total_cost:'2500',
            bundle_items:JSON.stringify([
                {id:linked[0].id,acc_model_id:1,purchase_price:1200},
                {acc_model_id:1,purchase_price:500,serial_number:'BARU-500'}
            ])
        })) newBundle.set(key,value);
        newBundle.set('request_id','a2451112-991f-4eeb-ab17-22278b009097');
        const bought = await fetch(base + '/inventory/stocks',{method:'POST',body:newBundle});
        const boughtUnit = await bought.json();
        assert.equal(bought.status,201,JSON.stringify(boughtUnit));
        const replay = await fetch(base + '/inventory/stocks',{method:'POST',body:newBundle});
        assert.deepEqual(await replay.json(),boughtUnit);
        const newPurchase = (await db.query('SELECT * FROM purchase_combos ORDER BY id DESC LIMIT 1')).rows[0];
        assert.equal(newPurchase.total_cost_rp,2500);
        const source = await call('GET','/inventory/stocks/drones/' + boughtUnit.id);
        assert.equal(source.status,200,JSON.stringify(source.data));
        assert.ok(source.data.acquisition.purchase_lot_id);
        assert.deepEqual(source.data.acquisition,{...source.data.acquisition,combo_id:newPurchase.id,purchase_transaction_id:newPurchase.purchase_transaction_id,cost_known:true});
        assert.equal((await db.query('SELECT count(*)::int AS n FROM stock_acquisitions WHERE combo_id=$1',[newPurchase.id])).rows[0].n,2);
        assert.equal((await db.query('SELECT count(*)::int AS n FROM stock_acquisitions WHERE accessory_item_id=$1',[linked[0].id])).rows[0].n,1);
        assert.equal((await db.query('SELECT drone_id FROM accessory_items WHERE id=$1',[linked[0].id])).rows[0].drone_id,boughtUnit.id);
        const settledBatteryRefund = (await db.query('SELECT total_cogs FROM transactions WHERE id=$1',[partial.data.transaction_id])).rows[0];
        assert.equal(settledBatteryRefund.total_cogs,1200);

        const reallocated = await call('POST','/inventory/stock-cost-adjustments',{
            kind:'REALLOCATION',reason:'Pembagian ulang nota Combo',items:[
                {item_type:'Drone',item_id:boughtUnit.id,new_cost_rp:2100},
                {item_type:'Accessory',item_id:(await db.query("SELECT id FROM accessory_items WHERE serial_number='BARU-500'")).rows[0].id,new_cost_rp:400}
            ]
        });
        assert.equal(reallocated.status,201,JSON.stringify(reallocated.data));
        assert.equal(reallocated.data.total_delta_rp,0);

        const undelivered = new FormData();
        for (const [key,value] of Object.entries({
            type:'Drone',model_id:'1',name:'Pesanan belum sampai',status:'Ready',purchase_price:'10',
            goods_received:'false',transaction_status:'PROCESS'
        })) undelivered.set(key,value);
        const undeliveredResponse = await fetch(base + '/inventory/stocks',{method:'POST',body:undelivered});
        assert.equal(undeliveredResponse.status,201);
        const undeliveredUnit = await undeliveredResponse.json();
        const line = (await db.query(
            "SELECT transaction_id,id FROM transaction_items WHERE item_type='Drone' AND item_id=$1 ORDER BY id DESC LIMIT 1",
            [undeliveredUnit.id])).rows[0];
        assert.equal((await call('POST','/transactions/' + line.transaction_id + '/purchase-returns',{
            items:[{purchase_item_id:line.id,credit_rp:10}]
        })).status,201);
        assert.equal((await call('POST','/transactions/' + line.transaction_id + '/receive-stock',{})).status,409);
        assert.equal((await db.query('SELECT status FROM drones WHERE id=$1',[undeliveredUnit.id])).rows[0].status,'Returned');
        // Old Flutter builds sent the body cost minus the accessories entered on Edit.
        const legacyEdit = new FormData();
        for (const [key, value] of Object.entries({
            type:'Drone',model_id:'1',status:'Ready',condition:'Bekas',purchase_price:'8054000.0',
            est_sell_price:'8400000.0',notes:'Edit bundling stok',
            bundle_items:JSON.stringify([
                {acc_model_id:1,purchase_price:900000,notes:'Baterai pertama'},
                {acc_model_id:1,purchase_price:900000,notes:'Baterai kedua'},
                {acc_model_id:1,purchase_price:450000,notes:'Hub'}
            ])
        })) legacyEdit.set(key,value);
        const { rows: [editUnit] } = await db.query(
            "INSERT INTO drones (model_id,status,purchase_price) VALUES (1,'Ready',10304000) RETURNING id");
        await db.query(
            "INSERT INTO stock_acquisitions (drone_id,original_cost_rp,cost_source,received_at) VALUES ($1,10304000,'MANUAL',now())",
            [editUnit.id]);
        legacyEdit.set('request_id','a2451112-991f-4eeb-ab17-22278b009098');
        const savedLegacyEdit = await fetch(base + '/inventory/stocks/' + editUnit.id,{method:'PUT',body:legacyEdit});
        const repeated = await fetch(base + '/inventory/stocks/' + editUnit.id,{method:'PUT',body:legacyEdit});
        assert.equal(repeated.status,200,await repeated.text());
        assert.equal(savedLegacyEdit.status,200,await savedLegacyEdit.text());
        const { rows: [costAfterEdit] } = await db.query(
            `SELECT d.purchase_price AS body_cost, a.original_cost_rp,
                    sum(accessory.purchase_price) AS accessory_cost, count(*)::int AS accessory_count
             FROM drones d JOIN stock_acquisitions a ON a.drone_id=d.id
             JOIN accessory_items accessory ON accessory.drone_id=d.id WHERE d.id=$1
             GROUP BY d.purchase_price, a.original_cost_rp`, [editUnit.id]);
        assert.deepEqual(costAfterEdit,{body_cost:8054000,original_cost_rp:10304000,accessory_cost:2250000,accessory_count:3});
        const accessoryNotes = await db.query('SELECT notes FROM accessory_items WHERE drone_id=$1 ORDER BY id',[editUnit.id]);
        assert.deepEqual(accessoryNotes.rows.map(row => row.notes),['Baterai pertama','Baterai kedua','Hub']);
        const splitPath = '/inventory/stocks/drones/'+editUnit.id;
        const tooMuch = await call('POST',splitPath+'/split',{items:[{acc_model_id:1,purchase_price:9000000}]});
        assert.equal(tooMuch.status,409);
        const result = await call('GET','/inventory/purchase-lots?drone_id='+editUnit.id);
        assert.equal(result.status,200,JSON.stringify(result.data));
        assert.equal(result.data[0].allocated_rp,10304000);
        const hub = result.data[0].components.find(i=>i.cost===450000);
        const reverse = await call('POST',splitPath+'/reverse-split',{accessory_item_id:hub.id});
        assert.equal(reverse.status,201,JSON.stringify(reverse.data));
        assert.equal((await db.query('select purchase_price from drones where id=$1',[editUnit.id])).rows[0].purchase_price,8504000);
        assert.equal((await call('POST',splitPath+'/reverse-split',{accessory_item_id:hub.id})).status,409);

        await db.query("INSERT INTO drone_sub_models(model_id,name) VALUES(1,'Combo'),(1,'Basic')");
        async function buyCombo(sn) {
            const row = new FormData();
            for (const [k,v] of Object.entries({type:'Drone',model_id:'1',sub_model_id:'1',
                name:'Combo',serial_number:sn,status:'Ready',condition:'Bekas',purchase_price:10000000,
                est_sell_price:11000000,transaction_status:'SUCCESS'})) row.set(k,v);
            const response = await fetch(base+'/inventory/stocks',{method:'POST',body:row});
            assert.equal(response.status,201);
            return (await response.json()).id;
        }
        const sell = async (id,price,type='Drone')=> {
            const sale = await call('POST','/transactions/sale',{total_price:price,items:[{item_type:type,item_id:id,price}]});
            assert.equal(sale.status,201,JSON.stringify(sale.data));
            return sale.data;
        };
        const pendingDrone = await buyCombo('ESTIMATE');
        const saleHistory = async () => (await call('GET','/transactions?type=SALE')).data;
        const before = (await saleHistory()).summary.total_profit;
        const pending = await call('POST','/transactions/sale',{status:'PROCESS',total_price:10254750,
            items:[{item_type:'Drone',item_id:pendingDrone,price:10254750}]});
        const pendingSale = pending.data.transaction_id;
        const during = await saleHistory();
        const row = during.transactions.find(i=>i.id===pendingSale);
        assert.equal(row.profit,null);
        assert.equal(row.estimated_profit,254750);
        assert.equal(during.summary.total_profit,before);
        assert.equal((await call('GET','/transactions/'+pendingSale)).data.transaction.estimated_profit,254750);
        assert.equal((await call('PATCH','/transactions/'+pendingSale+'/status',{status:'SUCCESS'})).status,200);
        const after = await saleHistory();
        assert.equal(after.summary.total_profit,before+254750);
        assert.equal(after.transactions.find(i=>i.id===pendingSale).estimated_profit,null);

        const full = await buyCombo('FULL');
        assert.equal((await sell(full,11000000)).net_profit,1000000);
        const reportFull = (await call('GET','/transactions/package-sales')).data;
        assert.ok(reportFull.some(r=>r.sub_model_name_at_sale==='Combo' && r.package_key.length===0));
        const sold = await buyCombo('POSTSALE');
        const saleId = (await sell(sold,7000000)).transaction_id;
        const retro = await call('POST','/inventory/stocks/drones/'+sold+'/split',{
            items:[{acc_model_id:1,purchase_price:3000000}]});
        assert.equal(retro.status,201,JSON.stringify(retro.data));
        const corrected = (await call('GET','/transactions/'+saleId)).data.transaction;
        assert.equal(corrected.original_cogs,10000000);
        assert.equal(corrected.total_cogs,7000000);
        assert.equal(corrected.total_profit,0);
        const retail = await buyCombo('RETAIL');
        const parts = await call('POST','/inventory/stocks/drones/'+retail+'/split',{
            items:[{acc_model_id:1,purchase_price:3000000},{acc_model_id:1,purchase_price:2000000}]});
        assert.equal(parts.data.remaining_rp,5000000);
        await sell(retail,5500000);
        await sell(parts.data.accessory_ids[0],3000000,'Accessory');
        await sell(parts.data.accessory_ids[1],2000000,'Accessory');
        const profit = (await call('GET','/inventory/purchase-lots?drone_id='+retail)).data[0];
        assert.equal(profit.gross_profit_rp,500000);
        assert.equal(profit.revenue_rp,10500000);
        const mixedDrone = await buyCombo('MIXED');
        const external = retro.data.accessory_ids[0];
        const transfer = '/inventory/stocks/accessory_items/'+external+'/package-position';
        assert.equal((await call('POST',transfer,{from_drone_id:null,to_drone_id:mixedDrone})).status,201);
        assert.equal((await call('POST',transfer,{from_drone_id:mixedDrone,to_drone_id:null})).status,201);
        assert.equal((await call('POST',transfer,{from_drone_id:null,to_drone_id:mixedDrone})).status,201);
        const mixedEdit = new FormData();
        for(const [key,value] of Object.entries({type:'Drone',model_id:1,sub_model_id:2,status:'Ready',
            condition:'Bekas',purchase_price:10000000,est_sell_price:14000000})) mixedEdit.set(key,value);
        const changed = await fetch(base+'/inventory/stocks/'+mixedDrone,{method:'PUT',body:mixedEdit});
        assert.equal(changed.status,200,await changed.text());
        assert.equal((await db.query('SELECT next_name FROM drone_sub_model_history WHERE drone_id=$1',[mixedDrone])).rows[0].next_name,'Basic');
        const mixedSale = await call('POST','/transactions/sale',{total_price:14000001,items:[
            {item_type:'Drone',item_id:mixedDrone,price:14000001},
            {item_type:'Accessory',item_id:external,price:0,package_drone_id:mixedDrone}
        ]});
        assert.equal(mixedSale.data.total_cogs,13000000,JSON.stringify(mixedSale.data));
        const revenue = (await db.query('SELECT sum(attributed_rp) amount FROM v_lot_sales WHERE mixed')).rows[0];
        assert.equal(revenue.amount,14000001);
        const conversion = await call('GET','/transactions/package-sales?group=conversion');
        assert.equal(conversion.status,200,JSON.stringify(conversion.data));
        assert.ok(conversion.data.some(x=>x.purchased_as==='Combo' && x.sub_model_name_at_sale==='Basic'));
        const confirm = await call('POST','/inventory/confirm-package',{scope:'SALE',id:lineId,sub_model_id:1});
        assert.equal(confirm.status,201,JSON.stringify(confirm.data));
        const confirmOld = await call('POST','/inventory/confirm-package',{scope:'PURCHASE',id:result.data[0].id,sub_model_id:1});
        assert.equal(confirmOld.status,201,JSON.stringify(confirmOld.data));
        const returnedRetro = await call('POST','/transactions/'+saleId+'/sale-refunds',{
            items:[{original_sale_item_id:corrected.items[0].transaction_item_id,stock_disposition:'READY',refund_amount_rp:7000000}]});
        assert.equal(returnedRetro.status,201,JSON.stringify(returnedRetro.data));
        assert.equal((await db.query('SELECT total_cogs FROM transactions WHERE id=$1',[returnedRetro.data.transaction_id])).rows[0].total_cogs,7000000);

        // Two identical legacy purchases must be isolated by transaction and stock ID.
        await db.query(`
            INSERT INTO accessory_items (id, accessory_id, purchase_price, status)
                VALUES (7007, 1, 3140344, 'Ready'), (7070, 1, 3140344, 'Ready');
            INSERT INTO transactions (id, type, date, total_amount, status)
                VALUES (4276, 'PURCHASE', '2025-06-06', 3140344, 'SUCCESS'),
                       (4564, 'PURCHASE', '2025-06-06', 3140344, 'SUCCESS');
            INSERT INTO transaction_items (id, transaction_id, item_type, item_id, price)
                VALUES (4276, 4276, 'Accessory', 7007, 3140344), (4546, 4564, 'Accessory', 7070, 3140344);
            INSERT INTO stock_acquisitions (accessory_item_id, purchase_item_id, original_cost_rp, cost_source, received_at)
                VALUES (7007, 4276, 3140344, 'PURCHASE', now()), (7070, 4546, 3140344, 'PURCHASE', now());
        `);
        const cancelPath = '/transactions/4564/cancel-purchase';
        const cancellation = {
            purchase_item_id: 4546, accessory_item_id: 7070, reason: 'Input ganda transaksi #4276',
            request_id: '1595e43d-3787-4563-90a9-51d075540564'
        };
        assert.equal((await call('POST', cancelPath, { ...cancellation, accessory_item_id: 7007 })).status, 409);
        assert.equal((await call('GET', '/transactions/4564')).data.transaction.status, 'SUCCESS');
        await db.query(`
            INSERT INTO stock_reservations (sale_transaction_id, acquisition_id)
            SELECT $1, id FROM stock_acquisitions WHERE accessory_item_id = 7070
        `, [saleId]);
        assert.equal((await call('POST', cancelPath, cancellation)).status, 409);
        await db.query('DELETE FROM stock_reservations WHERE sale_transaction_id = $1', [saleId]);
        const cancelled = await call('POST', cancelPath, cancellation);
        assert.equal(cancelled.status, 201, JSON.stringify(cancelled.data));
        assert.deepEqual(await call('POST', cancelPath, cancellation), cancelled);
        assert.deepEqual((await db.query(
            'SELECT id, status FROM accessory_items WHERE id IN (7007, 7070) ORDER BY id'
        )).rows, [{ id: 7007, status: 'Ready' }, { id: 7070, status: 'Voided' }]);
        assert.deepEqual((await db.query(`
            SELECT accessory_item_id FROM v_stock_effective_cost WHERE accessory_item_id IN (7007, 7070)
        `)).rows, [{ accessory_item_id: 7007 }]);
        const purchases = (await call('GET', '/transactions?type=PURCHASE&month=6&year=2025')).data;
        assert.equal(purchases.summary.total_amount, 3140344);
        assert.equal(purchases.transactions.find(row => row.id === 4276).status, 'SUCCESS');
        assert.equal(purchases.transactions.find(row => row.id === 4564).status, 'CANCELLED');
        assert.match((await call('GET', '/transactions/4564')).data.transaction.notes, /Input ganda transaksi #4276/);



    } finally {
        server.close();
        server.closeAllConnections();
        await db.pool.end();
        await admin.query('DROP SCHEMA ' + schema + ' CASCADE');
        await admin.end();
    }
});
