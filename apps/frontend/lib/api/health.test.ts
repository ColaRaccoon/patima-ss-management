import assert from "node:assert/strict";
import { test } from "node:test";
import { GET } from "../../app/api/health/route";

test("health reports readiness only for a successful initialized backend and hides upstream errors", async () => {
  const original = globalThis.fetch;
  try {
    for (const scenario of ["ready", "not-ready", "http-error", "offline", "invalid-json"]) {
      globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
        assert.equal(init?.cache, "no-store");
        assert.ok(init?.signal);
        if (scenario === "offline") throw new Error("private connection details");
        if (scenario === "invalid-json") return new Response("not json");
        return Response.json({ success: true, data: { ok: scenario !== "not-ready" } }, {
          status: scenario === "http-error" ? 503 : 200,
        });
      }) as typeof fetch;
      const response = await GET();
      assert.equal(response.status, scenario === "ready" ? 200 : 503, scenario);
      assert.deepEqual(await response.json(), { ready: scenario === "ready" });
    }
  } finally {
    globalThis.fetch = original;
  }
});
