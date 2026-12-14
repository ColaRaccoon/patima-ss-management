import assert from "node:assert/strict";
import { createServer } from "node:net";
import { test } from "node:test";
import { waitForReady, assertPortAvailable, acquireLaunchLock } from "./start-app.mjs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("startup lock prevents two backends while neither has opened its port yet", () => {
  const dir = mkdtempSync(join(tmpdir(), "patima-launch-"));
  const path = join(dir, "lock");
  try {
    const release = acquireLaunchLock(path);
    assert.throws(() => acquireLaunchLock(path), /already running/);
    release();
    acquireLaunchLock(path)();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("waits through connection failures and non-ready responses, including HTTP 200 errors", async () => {
  const responses = [new Error("ECONNREFUSED"), { success: false }, { success: true, data: { ok: false } }, { success: true, data: { ok: true } }];
  let calls = 0;
  await waitForReady("http://test/health", {
    intervalMs: 1,
    fetchFn: async () => {
      const result = responses[calls++];
      if (result instanceof Error) throw result;
      return { ok: true, json: async () => result };
    },
  });
  assert.equal(calls, 4);
});

test("readiness timeout fails explicitly instead of starting a broken screen", async () => {
  await assert.rejects(waitForReady("http://test/health", {
    timeoutMs: 20, intervalMs: 1,
    fetchFn: async () => { throw new Error("offline"); },
  }), /did not become ready/);
});

test("shutdown cancels readiness wait", async () => {
  const controller = new AbortController();
  const waiting = waitForReady("http://test/health", {
    signal: controller.signal, intervalMs: 1000,
    fetchFn: async () => { controller.abort(); throw new Error("offline"); },
  });
  await assert.rejects(waiting, { name: "AbortError" });
});

test("duplicate startup refuses an occupied port without moving to another URL", async () => {
  const server = createServer();
  await new Promise((accept) => server.listen(0, accept));
  const port = server.address().port;
  try {
    await assert.rejects(assertPortAvailable(port), /already in use/);
  } finally {
    await new Promise((accept) => server.close(accept));
  }
  await assertPortAvailable(port);
});
