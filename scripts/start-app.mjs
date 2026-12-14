import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import dotenv from "dotenv";
import { openSync, closeSync, writeFileSync, readFileSync, unlinkSync } from "node:fs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export function acquireLaunchLock(path) {
  for (let attempt = 0; attempt < 2; attempt++) {
    let fd;
    try {
      fd = openSync(path, "wx");
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      const pid = Number(readFileSync(path, "utf8"));
      // An empty file can belong to a launcher still writing its PID.
      if (!Number.isInteger(pid) || pid <= 0) throw new Error("Startup lock is being initialized or is invalid. Check .app-runtime.lock.");
      try {
        process.kill(pid, 0);
      } catch (probe) {
        if (probe.code === "ESRCH") { unlinkSync(path); continue; }
        throw probe;
      }
      throw new Error(`App launcher is already running (PID ${pid}). Wait for readiness instead of starting another instance.`);
    }
    try { writeFileSync(fd, String(process.pid)); } finally { closeSync(fd); }
    return () => unlinkSync(path);
  }
  throw new Error("Could not acquire app startup lock");
}

export async function assertPortAvailable(port) {
  const server = createServer();
  await new Promise((accept, reject) => {
    server.once("error", () => reject(new Error(
      `Port ${port} is already in use. Stop the existing app before starting another instance.`,
    )));
    server.listen(port, () => server.close(accept));
  });
}

export async function waitForReady(url, { signal, timeoutMs = 180000, intervalMs = 500, fetchFn = fetch } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    signal?.throwIfAborted();
    try {
      const response = await fetchFn(url, {
        signal: AbortSignal.any([
          AbortSignal.timeout(Math.max(1, Math.min(2000, deadline - Date.now()))),
          ...(signal ? [signal] : []),
        ]),
      });
      const body = await response.json();
      if (response.ok && body.success === true && body.data?.ok === true) return;
    } catch {
      signal?.throwIfAborted();
    }
    await delay(Math.min(intervalMs, Math.max(0, deadline - Date.now())), undefined, { signal });
  }
  throw new Error(`Backend did not become ready within ${timeoutMs / 1000}s. See the startup error above.`);
}

async function main() {
  dotenv.config({ path: resolve(root, ".env") });
  const port = Number(process.env.PORT ?? 4000);
  const frontendPort = Number(process.env.FRONTEND_PORT ?? 3000);
  for (const value of [port, frontendPort]) {
    if (!Number.isInteger(value) || value < 1 || value > 65535) throw new Error("Invalid server port");
  }
  if (port === frontendPort) throw new Error("Frontend and backend ports must differ");
  // Check before building or starting either writer. Never silently switch URLs.
  await assertPortAvailable(frontendPort);
  await assertPortAvailable(port);
  const host = process.env.BACKEND_HOST ?? "127.0.0.1";
  const connectHost = host === "0.0.0.0" ? "127.0.0.1" : host === "::" ? "[::1]" : host.includes(":") ? `[${host}]` : host;
  const api = `http://${connectHost}:${port}/api/v1`;
  const children = new Set();
  const exits = [];
  const shutdown = new AbortController();
  let stopping = false;
  const launch = (args, cwd, env = process.env) => {
    const child = spawn(process.execPath, args, { cwd, env, stdio: "inherit", windowsHide: true });
    children.add(child);
    const done = new Promise((accept, reject) => {
      child.once("error", reject);
      child.once("exit", (code, signal) => {
        children.delete(child);
        accept({ code, signal });
      });
    });
    // Install a handler immediately, including during the readiness wait.
    done.catch(() => {});
    exits.push(done);
    return { child, done };
  };
  const stop = () => {
    if (stopping) return;
    stopping = true;
    shutdown.abort();
    for (const child of children) {
      if (process.platform === "win32" && child.pid) {
        // Next and npm create descendants. Terminate only this launcher's trees.
        const killer = spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
        killer.on("error", () => child.kill());
      } else child.kill();
    }
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    console.log("[Launcher] Building backend...");
    // Invoke npm's JS entry directly: no shell process left between the launcher and build.
    const npm = process.env.npm_execpath;
    if (!npm) throw new Error("Start this app with npm start or npm run dev.");
    const build = await launch([npm, "run", "build", "--workspace", "@patima/backend"], root).done;
    if (stopping) return;
    if (build.code !== 0) throw new Error("Backend build failed");
    let frontend;
    for (let attempt = 0; !stopping; attempt++) {
      if (attempt > 0) {
        if (attempt > 5) throw new Error("Backend recovery failed 5 times. Fix the startup error and run npm start again.");
        console.log(`[Launcher] Restarting backend (attempt ${attempt}/5)...`);
        await delay(Math.min(1000 * 2 ** (attempt - 1), 15000), undefined, { signal: shutdown.signal });
      }
      const backend = launch([resolve(root, "apps/backend/dist/apps/backend/src/main.js")], resolve(root, "apps/backend"));
      const readyAbort = new AbortController();
      const exited = backend.done.then(() => { readyAbort.abort(); return "exited"; });
      console.log("[Launcher] Waiting for database and API readiness...");
      try {
        const result = await Promise.race([
          waitForReady(`${api}/health`, { signal: AbortSignal.any([shutdown.signal, readyAbort.signal]) }).then(() => "ready"),
          exited,
        ]);
        if (result !== "ready") continue;
      } catch (error) {
        if (readyAbort.signal.aborted && !stopping) continue;
        throw error;
      }
      if (!frontend) {
        frontend = launch([
          resolve(root, "node_modules/next/dist/bin/next"), "dev", "--port", String(frontendPort),
        ], resolve(root, "apps/frontend"), { ...process.env, API_BASE_URL: api });
        console.log(`[Launcher] Backend ready. Starting screen at http://localhost:${frontendPort}`);
      }
      const ended = await Promise.race([backend.done.then(() => "backend"), frontend.done.then(() => "frontend")]);
      if (ended === "frontend" && !stopping) throw new Error("Frontend stopped. See the error above.");
    }
  } finally {
    stop();
    await Promise.allSettled(exits);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  Promise.resolve().then(async () => {
    const release = acquireLaunchLock(resolve(root, ".app-runtime.lock"));
    try { await main(); } finally { release(); }
  }).catch((error) => {
    if (error.name !== "AbortError") {
      console.error(`[Launcher] ${error.message}`);
      process.exitCode = 1;
    }
  });
}
