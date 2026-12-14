// Read-only response equivalence check against a previously captured baseline.
// The shadow instance has its worker stopped before Nest initialization.
require('dotenv').config();
require('reflect-metadata');
const fs = require('node:fs');
const { performance } = require('node:perf_hooks');
const { NestFactory } = require('@nestjs/core');
const { AppModule } = require('../apps/backend/dist/apps/backend/src/app.module');
const { OperationWorkerService } = require('../apps/backend/dist/apps/backend/src/operation-worker.service');
const { DatabaseService } = require('../apps/backend/dist/apps/backend/src/database.service');

async function main() {
  const baseline = JSON.parse(fs.readFileSync('backups/scoped-storage-baseline.json', 'utf8'));
  const started = performance.now();
  const app = await NestFactory.create(AppModule, { logger: false });
  await app.get(OperationWorkerService).stop();
  try {
    await app.listen(4100, '127.0.0.1');
    console.log(JSON.stringify({ startupMs: Math.round(performance.now() - started), retainedHistoryRows: Object.values(app.get(DatabaseService).fileDatabase).reduce((sum, rows) => sum + rows.length, 0) }));
    let failures = 0;
    const differences = [];
    for (const check of baseline) {
      const at = performance.now();
      const response = await fetch('http://127.0.0.1:4100/api/v1' + check.route);
      const body = await response.json();
      // Old in-memory insertion order was undefined for uploads created in the
      // same batch. Compare those ties by ID; all payload fields still must match.
      const canonical = value => {
        const copy = structuredClone(value);
        if (check.route.startsWith('/ad-uploads?')) copy.data?.items?.sort((a,b) => b.createdAt.localeCompare(a.createdAt) || a.uploadId.localeCompare(b.uploadId));
        if (check.route.startsWith('/order-sync-batches?')) for (const batch of copy.data?.items ?? []) batch.items.sort((a,b) => a.storeId.localeCompare(b.storeId));
        return copy;
      };
      const equal = response.status === check.status && require('node:util').isDeepStrictEqual(canonical(body), canonical(check.body));
      console.log(JSON.stringify({ route: check.route, status: response.status, ms: Math.round(performance.now() - at), equal }));
      if (!equal) { failures++; differences.push({ route: check.route, expected: check.body, actual: body }); }
    }
    fs.writeFileSync('backups/scoped-storage-differences.json', JSON.stringify(differences, null, 2));
    if (failures) throw new Error(`${failures} responses differed; inspect backups/scoped-storage-differences.json`);
  } finally { await app.close(); }
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
