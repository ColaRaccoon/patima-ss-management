import { RequestMethod } from "@nestjs/common";
import { METHOD_METADATA, PATH_METADATA, MODULE_METADATA } from "@nestjs/common/constants";
import { AppModule } from "./app.module";
import { workerSnapshotScope } from "./snapshot-scope";
import assert from "node:assert/strict";
import { DatabaseService, POSTGRES_SCHEMA_VERSION } from "./database.service";
import { requestSnapshotScope, PROFIT_TABLES } from "./snapshot-scope";
import { createEmptyDatabase } from "./helpers";

export async function runScopedStorageTests() {
  let routes = 0;
  for (const controller of Reflect.getMetadata(MODULE_METADATA.CONTROLLERS, AppModule)) {
    const prefix = Reflect.getMetadata(PATH_METADATA, controller);
    for (const name of Object.getOwnPropertyNames(controller.prototype)) {
      const handler = controller.prototype[name];
      const method = RequestMethod[Reflect.getMetadata(METHOD_METADATA, handler)];
      if (!method) continue;
      const params: Record<string, string> = {};
      const suffix = String(Reflect.getMetadata(PATH_METADATA, handler)).replace(/:(\w+)/g, (_, key) => params[key] = "s");
      const path = "/" + prefix + "/" + suffix.replace(/^\//, "");
      const input = { storeId: "s", date: "2026-12-13" };
      const plan = requestSnapshotScope({ path, method, params, query: input, body: input });
      assert.ok(Array.isArray(plan.tables) && !plan.tables.includes("orders"), path);
      if (plan.tables.includes("orderItems")) {
        assert.ok(plan.storeId || plan.owner, path);
        assert.ok(plan.dateFrom || plan.costUsageOnly || /mapping-seed|canonical-sales-units|product-registrations/.test(path), path);
      }
      if (plan.tables.includes("auditLogs")) assert.notEqual(plan.auditTarget, undefined, path);
      if (plan.tables.includes("operations")) assert.ok(plan.activeOperationsOnly, path);
      routes++;
    }
  }
  assert.ok(routes >= 80);
  console.log("PASS explicit database scopes for " + routes + " HTTP routes");
  for (const method of ["GET", "POST"]) assert.throws(() => requestSnapshotScope({ method, path: "/api/v1/unknown" }), /UNDECLARED/);
  for (const operationType of ["ORDER_SYNC", "AD_UPLOAD_CONFIRM", "RECALCULATE_ORDER_MAPPING", "RECALCULATE_AD_MAPPING"]) {
    const plan = workerSnapshotScope({ operationType, id: "op", storeId: "s", requestJson: { batchId: "b", uploadId: "u" } } as any);
    assert.equal(plan.storeId, "s");
    assert.ok(!plan.tables.includes("orders") && !plan.tables.includes("auditLogs"));
    if (operationType === "ORDER_SYNC") assert.ok(plan.syncRecovery && plan.batchId === "b");
  }
  // Both empty and arbitrarily large histories must use the identical startup
  // query plan: connection probe + one indexed schema-version lookup.
  for (const historicalRows of [0, 1_000_000, 100_000_000]) {
    const service = new DatabaseService() as any;
    const queries: string[] = [];
    service.storageMode = "postgres";
    service.createPostgresPool = () => ({
      on: () => {}, end: async () => {},
      query: async (sql: string) => {
        queries.push(sql);
        assert.ok(sql === "SELECT 1" || sql === "SELECT value FROM storage_metadata WHERE key = 'schema_ready'",
          `startup must not access ${historicalRows} historical rows`);
        return { rows: sql === "SELECT 1" ? [] : [{ value: { version: POSTGRES_SCHEMA_VERSION } }] };
      },
    });
    service.loadSnapshotFromPostgres = () => { throw new Error("FULL_SNAPSHOT_FORBIDDEN"); };
    await service.onModuleInit();
    assert.equal(queries.length, 2);
    assert.equal(service.usesScopedPostgres(), true);
    assert.deepEqual(service.fileDatabase, createEmptyDatabase());
    assert.throws(() => service.getSnapshot(), /SCOPE_REQUIRED/);
    await service.onApplicationShutdown();
  }

  const scope = requestSnapshotScope({ method: "GET", path: "/api/v1/dashboard/summary", query: { storeId: "s", date: "2026-12-13" } });
  assert.deepEqual(scope, { storeId: "s", dateFrom: "2026-12-13", dateTo: "2026-12-13", tables: PROFIT_TABLES });
  assert.ok(!scope.tables!.includes("orders") && !scope.tables!.includes("auditLogs"));
  const purchaseScope = requestSnapshotScope({
    method: "PUT", path: "/api/v1/daily-fake-purchases",
    body: { storeId: "s", date: "2026-12-13", amount: 1000 },
  });
  assert.deepEqual(purchaseScope, { tables: ["stores", "operations"], activeOperationsOnly: true });
  for (const path of ["health", "operations", "profits/latest-date"]) {
    assert.deepEqual(requestSnapshotScope({ method: "GET", path: `/api/v1/${path}` }).tables, []);
  }
  assert.throws(() => requestSnapshotScope({ method: "GET", path: "/api/v1/profits/daily-sales-units", query: { storeId: "s" } }), /DATE_RANGE/);
  for (const path of ["/api/v1/ad-uploads/batch", "/api/v1/stores/s/commerce-credentials/test"]) {
    const admission = requestSnapshotScope({ method: "POST", path });
    assert.ok(admission.tables!.includes("operations"), "small write admission scopes must preserve the running-operation guard");
    assert.equal(admission.activeOperationsOnly, true, "the guard must not preload completed operation history");
    assert.ok(!admission.tables!.includes("orderItems"));
  }

  const service = new DatabaseService() as any;
  service.storageMode = "postgres";
  service.scopedPostgres = true;
  const queries: Array<{ sql: string; values: unknown[] }> = [];
  const persisted = new Map<string, any>([
    ["selected", { id: "selected", storeId: "s", date: "2026-12-13", amount: 1 }],
    ["other-date", { id: "other-date", storeId: "s", date: "2020-01-01", amount: 99 }],
    ["other-store", { id: "other-store", storeId: "other", date: "2026-12-13", amount: 77 }],
  ]);
  service.pool = { connect: async () => {
    let transaction: Map<string, any> | undefined;
    return {
      release: () => {},
      query: async (sql: string, values: unknown[] = []) => {
        queries.push({ sql, values });
        if (sql === "BEGIN") transaction = new Map(structuredClone([...persisted]));
        if (sql === "ROLLBACK") transaction = undefined;
        if (sql === "COMMIT" && transaction) {
          persisted.clear(); for (const [id, row] of transaction) persisted.set(id, row);
        }
        if (sql.includes("FROM daily_fake_purchases") && sql.includes("FOR UPDATE")) {
          return { rows: (values[0] as string[]).filter(id => persisted.has(id)).map(id => ({ id, payload: structuredClone(persisted.get(id)) })) };
        }
        if (sql.startsWith("SELECT id, payload FROM daily_fake_purchases")) {
          assert.match(sql, /payload->>'storeId' = \$1/);
          assert.match(sql, /payload->>'date' >= \$2/);
          assert.match(sql, /payload->>'date' <= \$3/);
          assert.match(sql, /LIMIT \$4$/);
          return { rows: [...persisted.values()].filter(row => row.storeId === values[0] && row.date >= String(values[1]) && row.date <= String(values[2]))
            .map(row => ({ id: row.id, payload: structuredClone(row) })) };
        }
        if (sql.startsWith("INSERT INTO daily_fake_purchases")) {
          for (let i = 0; i < values.length; i += 3) transaction!.set(String(values[i]), JSON.parse(String(values[i + 1])));
        }
        if (sql.startsWith("DELETE FROM daily_fake_purchases")) {
          assert.match(sql, /WHERE id = ANY\(\$1::text\[\]\)/);
          for (const id of values[0] as string[]) transaction!.delete(id);
        }
        return { rows: [] };
      },
    };
  } };
  const selectedScope = { storeId: "s", dateFrom: "2026-12-13", dateTo: "2026-12-13", tables: ["dailyFakePurchases"] };
  await service.withSnapshot(selectedScope, async () => {
    assert.equal(service.getSnapshot().dailyFakePurchases.length, 1);
    await service.writeCommitted((draft: any) => { draft.dailyFakePurchases[0].amount = 2; }, ["dailyFakePurchases"]);
    await service.writeCommitted((draft: any) => { draft.dailyFakePurchases[0].amount = 3; }, ["dailyFakePurchases"]);
  });
  assert.equal(persisted.get("selected").amount, 3);
  assert.equal(persisted.get("other-date").amount, 99);
  assert.equal(persisted.get("other-store").amount, 77);
  assert.ok(!queries.some(({ sql }) => sql.includes("NOT IN") || sql.includes("<> ALL")), "partial snapshots must never prune missing rows");

  await service.withSnapshot(selectedScope, async () => {
    persisted.set("selected", { ...persisted.get("selected"), amount: 10 });
    await assert.rejects(service.writeCommitted((draft: any) => { draft.dailyFakePurchases[0].amount = 4; }, ["dailyFakePurchases"]), /다른 작업/);
  });
  assert.equal(persisted.get("selected").amount, 10, "a stale snapshot must not overwrite another commit");
  await service.withSnapshot(selectedScope, async () => {
    await service.writeCommitted((draft: any) => { draft.dailyFakePurchases = []; }, ["dailyFakePurchases"]);
  });
  assert.equal(persisted.has("selected"), false);
  assert.equal(persisted.size, 2, "delete only the explicitly removed loaded row");
  assert.deepEqual(service.fileDatabase, createEmptyDatabase(), "completed requests retain no history in process memory");

  // Interleave independent requests. Neither request may replace the other's
  // snapshot, and callers outside either context must never see a partial DB.
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const first = service.withSnapshot({ ...selectedScope, dateFrom: "2020-01-01", dateTo: "2020-01-01" }, async () => {
    await gate;
    assert.equal(service.getSnapshot().dailyFakePurchases[0].id, "other-date");
  });
  await service.withSnapshot({ ...selectedScope, storeId: "other" }, async () => {
    assert.equal(service.getSnapshot().dailyFakePurchases[0].id, "other-store");
    release();
  });
  await first;
  assert.throws(() => service.getSnapshot(), /SCOPE_REQUIRED/);

  const paged = new DatabaseService() as any;
  paged.storageMode = "postgres";
  paged.scopedPostgres = true;
  await assert.rejects(paged.withSnapshot({}, () => {}), /UNBOUNDED_SNAPSHOT/);
  await assert.rejects(paged.withSnapshot({ storeId: "s", tables: ["orderItems"] }, () => {}), /UNBOUNDED_ORDER_ITEMS/);
  const cursors: Array<string | undefined> = [];
  paged.pool = { connect: async () => ({ release: () => {}, query: async (sql: string, values: unknown[] = []) => {
    if (!sql.startsWith("SELECT id, payload")) return { rows: [] };
    assert.match(sql, /FROM order_items WHERE payload->>'storeId' = \$1 AND payload->>'paymentDate' >= \$2 AND payload->>'paymentDate' <= \$3/);
    assert.equal(values[3], 2000);
    const cursor = values[4] as string | undefined;
    cursors.push(cursor);
    if (cursor) assert.match(sql, /AND id > \$5 ORDER BY id LIMIT \$4$/);
    const start = cursor ? Number(cursor) + 1 : 0;
    return { rows: Array.from({ length: Math.min(2000, 4001 - start) }, (_, offset) => {
      const id = String(start + offset).padStart(6, "0");
      return { id, payload: { id, storeId: "s", paymentDate: "2026-12-13" } };
    }) };
  } }) };
  await paged.withSnapshot({ ...selectedScope, tables: ["orderItems"] }, () => {
    const rows = paged.getSnapshot().orderItems;
    assert.equal(rows.length, 4001);
    assert.equal(new Set(rows.map((row: any) => row.id)).size, 4001);
  });
  assert.deepEqual(cursors, [undefined, "001999", "003999"]);
  paged.pool = { connect: async () => ({ release: () => {}, query: async (sql: string) => {
    if (sql.startsWith("SELECT")) throw new Error("SCOPED_READ_FAILED");
    return { rows: [] };
  } }) };
  let called = false;
  await assert.rejects(paged.withSnapshot(selectedScope, () => { called = true; }), /SCOPED_READ_FAILED/);
  assert.equal(called, false, "failed reads must never publish a partial snapshot to business logic");
  assert.deepEqual(paged.fileDatabase, createEmptyDatabase());
  console.log("PASS scoped PostgreSQL startup, bounded daily reads, request isolation, delta deletes and stale-write protection");
}
