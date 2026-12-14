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
    console.log('PASS real PostgreSQL TEMP-table integration: commit, rollback, stale-write conflict and scoped deletion preserve unloaded data');
  } finally { connection.release(); await pool.end(); }
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
