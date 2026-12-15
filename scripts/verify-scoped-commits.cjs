// Integration test using connection-local TEMP tables. Never writes application tables.
require('dotenv').config();
require('reflect-metadata');
const assert = require('node:assert/strict');
const { Pool } = require('pg');
const { DatabaseService, hashPayload } = require('../apps/backend/dist/apps/backend/src/database.service');

async function main() {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
  const connection = await pool.connect();
  try {
    await connection.query('SET search_path TO pg_temp, pg_catalog');
    await connection.query('CREATE TEMP TABLE daily_fake_purchases (id TEXT PRIMARY KEY, payload JSONB NOT NULL, payload_hash TEXT, updated_at TIMESTAMPTZ DEFAULT NOW())');
    await connection.query('CREATE TEMP TABLE storage_metadata (key TEXT PRIMARY KEY, value JSONB, updated_at TIMESTAMPTZ DEFAULT NOW())');
    const temporary = await connection.query("SELECT relname FROM pg_class WHERE oid IN ('daily_fake_purchases'::regclass, 'storage_metadata'::regclass) AND relnamespace = pg_my_temp_schema()");
    assert.equal(temporary.rows.length, 2, 'all writes must resolve to this connection TEMP tables');
    for (const row of [
      { id: 'selected', storeId: 's', date: '2026-12-13', amount: 1 },
      { id: 'unloaded', storeId: 'other', date: '2020-01-01', amount: 99 },
    ]) await connection.query('INSERT INTO daily_fake_purchases (id,payload,payload_hash) VALUES ($1,$2,$3)', [row.id, JSON.stringify(row), hashPayload(row)]);
    const database = new DatabaseService();
    database.storageMode = 'postgres'; database.scopedPostgres = true;
    let rejectCommit = false;
    database.pool = { connect: async () => ({ release() {}, query: async (sql, values) => {
      if (sql === 'COMMIT' && rejectCommit) { rejectCommit = false; throw new Error('INJECTED_COMMIT_FAILURE'); }
      return connection.query(sql, values);
    } }) };
    const scope = { tables: ['dailyFakePurchases'], storeId: 's', dateFrom: '2026-12-13', dateTo: '2026-12-13' };
    await database.withSnapshot(scope, async () => {
      await database.writeCommitted(draft => { draft.dailyFakePurchases[0].amount = 2; }, ['dailyFakePurchases']);
      rejectCommit = true;
      await assert.rejects(database.writeCommitted(draft => { draft.dailyFakePurchases[0].amount = 3; }, ['dailyFakePurchases']), /INJECTED_COMMIT_FAILURE/);
      assert.equal(database.getSnapshot().dailyFakePurchases[0].amount, 2);
    });
    await database.withSnapshot(scope, async () => {
      await connection.query("UPDATE daily_fake_purchases SET payload=jsonb_set(payload,'{amount}','10') WHERE id='selected'");
      await assert.rejects(database.writeCommitted(draft => { draft.dailyFakePurchases[0].amount = 4; }, ['dailyFakePurchases']), /다른 작업/);
    });
    assert.equal((await connection.query("SELECT payload->>'amount' AS amount FROM daily_fake_purchases WHERE id='selected'")).rows[0].amount, '10');
    await database.withSnapshot(scope, () => database.writeCommitted(draft => { draft.dailyFakePurchases = []; }, ['dailyFakePurchases']));
    const remaining = await connection.query('SELECT id,payload FROM daily_fake_purchases');
    assert.deepEqual(remaining.rows.map(row => row.id), ['unloaded']);
    assert.equal(remaining.rows[0].payload.amount, 99);
    for (const table of ['stores', 'operations', 'audit_logs']) {
      await connection.query(`CREATE TEMP TABLE ${table} (LIKE daily_fake_purchases INCLUDING ALL)`);
    }
    const src = '../apps/backend/dist/apps/backend/src/';
    const { requestSnapshotScope } = require(src + 'snapshot-scope');
    const { FakePurchaseService } = require(src + 'fake-purchase.service');
    const { StoreService } = require(src + 'store.service');
    const { OperationService } = require(src + 'operation.service');
    const { AuditLogService } = require(src + 'audit-log.service');
    const audit = new AuditLogService(database);
    const stores = new StoreService(database, audit, new OperationService(database, audit));
    const purchases = new FakePurchaseService(database, stores, audit);
    await connection.query('INSERT INTO stores(id,payload) VALUES ($1,$2)', ['s', { id: 's', isActive: true }]);
    const save = amount => {
      const body = { storeId: 's', date: '2026-12-13', amount };
      const plan = requestSnapshotScope({ method: 'PUT', path: '/api/v1/daily-fake-purchases', body });
      return database.withSnapshot(plan, () => purchases.upsert(body));
    };
    const started = Date.now();
    const created = await save(12345);
    assert.equal((await save(0)).id, created.id);
    await connection.query('INSERT INTO operations(id,payload) VALUES ($1,$2)', ['busy', { id: 'busy', storeId: 's', status: 'RUNNING' }]);
    await assert.rejects(save(99), error => error.getResponse().errors[0].reason === 'STORE_WRITE_BUSY');
    assert.equal((await connection.query('SELECT payload FROM daily_fake_purchases WHERE id=$1', [created.id])).rows[0].payload.amount, 0);
    assert.equal((await connection.query('SELECT * FROM audit_logs')).rowCount, 2);
    console.log('PASS scoped purchase insert, update, busy guard and audit', Date.now() - started, 'ms');
    for (const table of ['order_items', 'orders', 'order_sync_batches', 'order_sync_batch_items', 'order_sync_states',
      'commerce_api_credentials', 'sales_unit_cost_settings', 'order_source_signatures', 'canonical_sales_units',
      'sales_unit_cost_snapshots', 'sales_unit_cost_snapshot_entries', 'ad_excel_uploads', 'ad_campaign_daily_costs',
      'ad_campaign_signatures', 'daily_store_summaries', 'daily_sales_unit_profits']) {
      await connection.query(`CREATE TEMP TABLE ${table} (LIKE daily_fake_purchases INCLUDING ALL)`);
    }
    const { orderUsageMigration } = require(src + 'order-usage');
    const insert = (table, row) => connection.query(`INSERT INTO ${table}(id,payload,payload_hash) VALUES ($1,$2,$3)`, [row.id, row, hashPayload(row)]);
    for (const id of ['a','b','c']) await insert('order_items', {
      id, externalProductOrderId: id, storeId: 's', orderSourceSignatureId: 'sig', paymentDate: '2026-12-13',
      canonicalSalesUnitId: id === 'c' ? 'other' : 'old', rawPayload: { keep: id },
    });
    await connection.query('BEGIN');
    await connection.query(orderUsageMigration('pg_temp'));
    await connection.query('COMMIT');
    await database.withSnapshot({ tables: ['orderItems'], storeId: 's', mappingGroups: true }, async () => {
      assert.equal(database.getSnapshot().orderItems.length, 2);
      assert.equal(database.mappedOrderCount('s'), 3);
      await database.writeCommitted(draft => { draft.orderItems[0].canonicalSalesUnitId = 'new'; }, ['orderItems']);
    });
    const saved = await connection.query('SELECT payload FROM order_items ORDER BY id');
    assert.deepEqual(saved.rows.map(r => [r.payload.canonicalSalesUnitId, r.payload.rawPayload.keep]), [['new','a'],['new','b'],['other','c']]);
    await insert('sales_unit_cost_settings', { id:'cost', storeId:'s', canonicalSalesUnitId:'new', effectiveFrom:'2026-01-01' });
    await database.withSnapshot(requestSnapshotScope({ method:'GET',path:'/api/v1/sales-unit-cost-settings',query:{storeId:'s'} }), () => {
      assert.equal(database.costAppliedCount('cost'), 2);
      assert.equal(database.getSnapshot().orderItems.length, 0);
    });
    const { OrderSyncBatchService } = require(src + 'order-sync-batch.service');
    const batches = new OrderSyncBatchService(database);
    const enqueue = () => database.withSnapshot(requestSnapshotScope({method:'POST',path:'/api/v1/stores/s/order-sync'}),
      () => batches.enqueue({idempotencyKey:'request-1'}, 's'));
    assert.deepEqual(await enqueue(), await enqueue());
    await database.withSnapshot({tables:['stores']}, async () => {
      await database.commitOrderSync(async (draft, evidence) => {
        assert.deepEqual(draft.orderItems.map(row => row.id), ['a']);
        const targets = await evidence(new Set(['sig']));
        assert.deepEqual(targets.map(row => row.canonicalSalesUnitId).sort(), ['new','other']);
      }, undefined, 's', { orderIds: new Set(), itemIds: new Set(['a']) });
      const days = Array.from({length: 8}, (_, i) => '2026-12-' + (10+i));
      const chunks = await database.replaceDailyProfitSummariesCommitted({
        storeId:'s', dates:days, combineResults: parts => parts,
        buildReplacement: (input, dates) => ({dailyStoreSummaries:[],dailySalesUnitProfits:[],result:[dates.length,input.orderItems.length]}),
      });
      assert.deepEqual(chunks, [[7,3],[1,0]]);
    });
    console.log('PASS grouped mappings, cost usage, queue replay, sync evidence and bounded profit reads');
    await connection.query('BEGIN');
    await connection.query("DELETE FROM order_items WHERE id='b'");
    assert.equal((await connection.query("SELECT quantity FROM order_unit_daily_usage WHERE unit_id='new'")).rows[0].quantity, '1');
    await connection.query('ROLLBACK');
    assert.equal((await connection.query("SELECT quantity FROM order_unit_daily_usage WHERE unit_id='new'")).rows[0].quantity, '2');
    await connection.query('TRUNCATE order_items');
    assert.equal((await connection.query('SELECT * FROM order_unit_daily_usage')).rowCount, 0);
    await insert('order_items', {id:'after',storeId:'s',canonicalSalesUnitId:'new',paymentDate:'2026-12-14'});
    assert.equal((await connection.query('SELECT quantity FROM order_unit_daily_usage')).rows[0].quantity, '1');
    console.log('PASS real PostgreSQL TEMP-table integration: commit, rollback, stale-write conflict and scoped deletion preserve unloaded data');
  } finally { connection.release(); await pool.end(); }
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
