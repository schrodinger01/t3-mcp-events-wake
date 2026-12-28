import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer, request as httpRequest, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { gzipSync } from "node:zlib";

import type { OAuthClientMetadata } from "@modelcontextprotocol/client";

import { codeEnvKeys } from "../scripts/config-reference.ts";
import type { CfEnv } from "../src/cf/cf-types.ts";
import { parseCfConfig } from "../src/cf/config.ts";
import { SqlOAuthClientProvider } from "../src/cf/oauth-sql.ts";
import { SqlStore } from "../src/cf/sql-store.ts";
import type { SyncResult } from "../src/cf/worker-types.ts";
import { systemClock } from "../src/clock.ts";
import { MAX_REQUEST_BYTES, writeWebResponse } from "../src/node/http-adapter.ts";
import { MAX_TIMER_DELAY_MS, SyncQueue, SyncScheduler } from "../src/node/scheduler.ts";
import { startWakeServer, type WakeServer, type WakeServerOptions } from "../src/node/server.ts";
import { NodeSqliteStorage } from "../src/node/sqlite.ts";

const PUBLIC = "https://t3wake.claudeduet.cc";
const ADMIN = "admin-secret-for-tests";
const PROXY = "proxy-secret-for-tests";
const OK: SyncResult = { ingress: "poll", auth: "ok" };

function tempDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "t3-wake-node-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function until(check: () => boolean, timeoutMs = 3000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > end) throw new Error("condition not met");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("sqlite adapter opens a private WAL database and supports DDL and CRUD", (t) => {
  const path = join(tempDir(t), "nested", "wake.sqlite");
  const sql = new NodeSqliteStorage(path);
  assert.equal(sql.exec("PRAGMA journal_mode").toArray()[0]?.journal_mode, "wal");
  assert.equal(sql.exec("PRAGMA foreign_keys").toArray()[0]?.foreign_keys, 1);
  assert.equal(sql.exec("PRAGMA busy_timeout").toArray()[0]?.timeout, 5000);
  assert.equal(statSync(path).mode & 0o777, 0o600);

  sql.exec("CREATE TABLE item (id INTEGER PRIMARY KEY, name TEXT, blob BLOB); CREATE INDEX item_name ON item(name);");
  const first = sql.exec("INSERT INTO item (name) VALUES (?)", "a");
  assert.equal(first.changes, 1);
  assert.equal(first.rowsWritten, 1);
  assert.equal(first.lastInsertRowid, 1);
  const second = sql.exec("INSERT INTO item (name) VALUES (?) RETURNING id", "b");
  assert.deepEqual(second.toArray(), [{ id: 2 }]);
  assert.equal(second.changes, 1);
  assert.equal(second.lastInsertRowid, 2);

  assert.equal(sql.exec("CREATE TABLE other (x)").changes, 0);
  const rows = sql.exec("SELECT id, name FROM item ORDER BY id");
  assert.equal(rows.changes, 0);
  assert.equal(Object.getPrototypeOf(rows.toArray()[0]), Object.prototype);
  assert.deepEqual(rows.toArray(), [
    { id: 1, name: "a" },
    { id: 2, name: "b" },
  ]);
  assert.equal(sql.exec("UPDATE item SET name = ?", "c").changes, 2);
  assert.equal(sql.exec("UPDATE item SET name = ? WHERE id = ?", "d", 99).changes, 0);
  assert.equal(sql.exec("DELETE FROM item WHERE id = ?", 2n).changes, 1);
  assert.throws(() => sql.exec("SELECT ?; SELECT 1", 1), /multiple SQL statements/);
  sql.close();
});

test("sqlite adapter binds ArrayBuffer and Uint8Array values", (t) => {
  const sql = new NodeSqliteStorage(":memory:");
  t.after(() => sql.close());
  sql.exec("CREATE TABLE blobs (id INTEGER PRIMARY KEY, value BLOB)");
  sql.exec("INSERT INTO blobs (value) VALUES (?)", new Uint8Array([1, 2, 3]).buffer);
  sql.exec("INSERT INTO blobs (value) VALUES (?)", new Uint8Array([4, 5]));
  sql.exec("INSERT INTO blobs (value) VALUES (?)", null);
  const values = sql.exec("SELECT value FROM blobs ORDER BY id").toArray().map((row) => row.value);
  assert.deepEqual([...(values[0] as Uint8Array)], [1, 2, 3]);
  assert.deepEqual([...(values[1] as Uint8Array)], [4, 5]);
  assert.equal(values[2], null);
});

test("sqlite adapter backs SqlStore transactions and persists across reopen", (t) => {
  const path = join(tempDir(t), "wake.sqlite");
  const sql = new NodeSqliteStorage(path);
  const store = new SqlStore(sql);
  store.transaction(() => store.setMeta("kept", "yes"));
  assert.throws(() =>
    store.transaction(() => {
      store.setMeta("dropped", "no");
      throw new Error("rollback");
    }),
  );
  sql.close();
  sql.close();
  const reopened = new NodeSqliteStorage(path);
  const again = new SqlStore(reopened);
  assert.equal(again.getMeta("kept"), "yes");
  assert.equal(again.getMeta("dropped"), null);
  reopened.close();
});

function scheduler(sql: NodeSqliteStorage, tick: () => Promise<unknown>, extra: { intervalMs?: number; enabled?: boolean } = {}) {
  return new SyncScheduler({
    sql,
    clock: systemClock,
    tick,
    periodicEnabled: () => extra.enabled ?? true,
    intervalMs: extra.intervalMs ?? 60_000,
    log: () => undefined,
  });
}

test("a persisted alarm survives a restart and fires once", async (t) => {
  const path = join(tempDir(t), "wake.sqlite");
  const first = new NodeSqliteStorage(path);
  const before = scheduler(first, async () => assert.fail("must not fire before restart"));
  before.start();
  const at = Date.now() + 30;
  before.scheduleAlarm(at);
  before.stop();
  first.close();
  await sleep(50);

  const second = new NodeSqliteStorage(path);
  let ticks = 0;
  const after = scheduler(second, async () => {
    ticks += 1;
  });
  assert.equal(after.alarmAt(), at);
  after.start();
  await until(() => ticks === 1 && after.alarmAt() === null);
  await sleep(20);
  assert.equal(ticks, 1);
  after.stop();
  second.close();
});

test("the alarm is a single slot and keeps an alarm set during a tick", async (t) => {
  const sql = new NodeSqliteStorage(":memory:");
  let ticks = 0;
  const next = Date.now() + 60_000;
  const s = scheduler(sql, async () => {
    ticks += 1;
    s.scheduleAlarm(next);
  });
  t.after(() => {
    s.stop();
    sql.close();
  });
  s.start();
  s.scheduleAlarm(Date.now() + 10);
  s.scheduleAlarm(Date.now() + MAX_TIMER_DELAY_MS * 2);
  await sleep(40);
  assert.equal(ticks, 0);
  s.scheduleAlarm(Date.now());
  await until(() => ticks === 1);
  await sleep(20);
  assert.equal(s.alarmAt(), next);
  assert.equal(ticks, 1);
});

test("a failed alarm tick is retried later", async (t) => {
  const sql = new NodeSqliteStorage(":memory:");
  const s = scheduler(sql, async () => {
    throw new Error("boom");
  });
  t.after(() => {
    s.stop();
    sql.close();
  });
  s.start();
  const now = Date.now();
  s.scheduleAlarm(now);
  await until(() => (s.alarmAt() ?? 0) > now);
});

test("the periodic timer ticks only when enabled and stops cleanly", async () => {
  const sql = new NodeSqliteStorage(":memory:");
  let ticks = 0;
  let disabled = 0;
  const on = scheduler(sql, async () => (ticks += 1), { intervalMs: 10 });
  const off = scheduler(sql, async () => (disabled += 1), { intervalMs: 10, enabled: false });
  on.start();
  off.start();
  await until(() => ticks >= 2);
  on.stop();
  off.stop();
  const seen = ticks;
  await sleep(40);
  assert.equal(ticks, seen);
  assert.equal(disabled, 0);
  sql.close();
});

test("overlapping sync requests run one at a time and share one trailing run", async () => {
  let running = 0;
  let peak = 0;
  let runs = 0;
  const gate = deferred();
  const queue = new SyncQueue(async () => {
    runs += 1;
    running += 1;
    peak = Math.max(peak, running);
    if (runs === 1) await gate.promise;
    await sleep(5);
    running -= 1;
    return OK;
  });
  const first = queue.request();
  const second = queue.request();
  const third = queue.request();
  const reentry = first.then(() => queue.request());
  gate.resolve();
  await Promise.all([first, second, third, reentry]);
  await queue.idle();
  assert.equal(peak, 1);
  assert.ok(runs >= 2 && runs <= 3, `runs=${runs}`);
});

test("a failed sync does not block the next one", async () => {
  let runs = 0;
  const queue = new SyncQueue(async () => {
    runs += 1;
    if (runs === 1) throw new Error("boom");
    return OK;
  });
  const first = queue.request();
  const second = queue.request();
  await assert.rejects(first, /boom/);
  assert.deepEqual(await second, OK);
});

async function boot(t: TestContext, options: Partial<WakeServerOptions> & { env?: Record<string, string> } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "t3-wake-node-"));
  const sqlitePath = options.sqlitePath ?? join(dir, "wake.sqlite");
  const lines: string[] = [];
  const wake = await startWakeServer({
    port: 0,
    sessionFactory: async () => {
      throw new Error("offline");
    },
    log: { log: (line) => lines.push(line) },
    ...options,
    env: options.env ?? { PUBLIC_BASE_URL: PUBLIC },
    sqlitePath,
  });
  t.after(async () => {
    await wake.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { wake, lines };
}

type Reply = { status: number; headers: IncomingHttpHeaders; body: string };

function call(
  wake: WakeServer,
  path: string,
  init: { method?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: "127.0.0.1", port: wake.port, path, method: init.method ?? "GET", headers: init.headers, agent: false },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () =>
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }),
        );
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.end(init.body);
  });
}

function bootstrap(wake: WakeServer, origin: string, headers: Record<string, string> = {}) {
  return call(wake, "/setup/api/bootstrap", {
    method: "POST",
    headers: { "content-type": "application/json", origin, ...headers },
    body: JSON.stringify({ password: "correct horse battery" }),
  });
}

test("GET /setup is served directly and bootstrap returns a session cookie", async (t) => {
  const { wake } = await boot(t);
  const page = await call(wake, "/setup");
  assert.equal(page.status, 200);
  assert.equal(page.headers.location, undefined);
  assert.match(String(page.headers["content-type"]), /text\/html/);
  assert.equal(page.headers["x-content-type-options"], "nosniff");

  const created = await bootstrap(wake, PUBLIC);
  assert.equal(created.status, 200);
  const cookies = created.headers["set-cookie"] ?? [];
  assert.equal(cookies.length, 1);
  assert.match(cookies[0] ?? "", /HttpOnly; Secure/);
  const state = await call(wake, "/setup/api/state", { headers: { cookie: (cookies[0] ?? "").split(";")[0] ?? "" } });
  assert.equal(state.status, 200);
});

test("PUBLIC_BASE_URL pins the request origin", async (t) => {
  const { wake } = await boot(t);
  const spoofed = await bootstrap(wake, "https://evil.example", { "x-forwarded-host": "evil.example", "x-forwarded-proto": "https" });
  assert.equal(spoofed.status, 403);
  assert.equal((await bootstrap(wake, PUBLIC)).status, 200);
});

test("forwarded headers set the origin when PUBLIC_BASE_URL is unset", async (t) => {
  const { wake } = await boot(t, { env: {} });
  const created = await bootstrap(wake, "https://proxy.example", {
    "x-forwarded-proto": "https",
    "x-forwarded-host": "proxy.example",
  });
  assert.equal(created.status, 200);
  assert.equal(wake.runtime.effectiveConfig().publicBaseUrl, "https://proxy.example");
});

test(".internal hosts are refused and /webhook is not redirected", async (t) => {
  const { wake } = await boot(t);
  assert.equal((await call(wake, "/admin/sync", { method: "POST", headers: { host: "wake-bridge.internal" } })).status, 404);
  assert.equal((await call(wake, "/setup", { headers: { "x-forwarded-host": "wake-bridge.internal" } })).status, 404);
  const hook = await call(wake, "/webhook", { method: "POST", body: "{}" });
  assert.equal(hook.status, 401);
  assert.equal(hook.headers.location, undefined);
  assert.equal((await call(wake, "/healthz")).body, '{"ok":true}');
  const huge = await call(wake, "/webhook", { method: "POST", headers: { "content-length": String(MAX_REQUEST_BYTES + 1) } });
  assert.equal(huge.status, 413);
});

const METADATA: OAuthClientMetadata = {
  client_name: "t3-mcp-events-wake",
  redirect_uris: [`${PUBLIC}/oauth/callback`],
  grant_types: ["authorization_code", "refresh_token"],
  response_types: ["code"],
  token_endpoint_auth_method: "none",
};

function saveUpstream(wake: WakeServer): void {
  new SqlOAuthClientProvider(wake.runtime.store, METADATA, () => undefined).saveTokens({
    access_token: "upstream-token",
    token_type: "Bearer",
  });
}

const MCP_ENV = { PUBLIC_BASE_URL: PUBLIC, ENABLE_MCP_PROXY: "true", MCP_PROXY_SECRET: PROXY, T3_MCP_URL: "https://mcp.example/t3" };

test("/mcp challenges with the public origin and forwards path and query", async (t) => {
  const seen: string[] = [];
  const { wake } = await boot(t, {
    env: MCP_ENV,
    fetchImpl: async (url, init) => {
      seen.push(`${url} ${String(init.body)}`);
      return Response.json({ jsonrpc: "2.0", id: 1, result: {} }, { headers: { "mcp-session-id": "s1" } });
    },
  });
  const anonymous = await call(wake, "/mcp", { method: "POST", body: "{}" });
  assert.equal(anonymous.status, 401);
  assert.ok(String(anonymous.headers["www-authenticate"]).includes(PUBLIC));
  const metadata = await call(wake, "/.well-known/oauth-authorization-server");
  assert.equal(metadata.status, 200);
  assert.equal((JSON.parse(metadata.body) as { issuer: string }).issuer, PUBLIC);

  saveUpstream(wake);
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" });
  const reply = await call(wake, "/mcp?x=1&y=%20z", {
    method: "POST",
    headers: { authorization: `Bearer ${PROXY}`, "content-type": "application/json" },
    body,
  });
  assert.equal(reply.status, 200);
  assert.equal(reply.headers["mcp-session-id"], "s1");
  assert.deepEqual(seen, [`https://mcp.example/t3?x=1&y=%20z ${body}`]);
});

test("compressed upstream streams are delivered decoded", async (t) => {
  const upstream = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream", "content-encoding": "gzip" });
    res.end(gzipSync("data: hello\n\n"));
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  t.after(() => upstream.close());
  const port = (upstream.address() as AddressInfo).port;
  const { wake } = await boot(t, { env: { ...MCP_ENV, T3_MCP_URL: `http://127.0.0.1:${port}/t3` } });
  saveUpstream(wake);
  const reply = await call(wake, "/mcp", { headers: { authorization: `Bearer ${PROXY}` } });
  assert.equal(reply.status, 200);
  assert.equal(reply.headers["content-encoding"], undefined);
  assert.equal(reply.body, "data: hello\n\n");
});

test("shutdown waits for waitUntil work from /mcp", async (t) => {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
    },
  });
  const { wake } = await boot(t, {
    env: MCP_ENV,
    fetchImpl: async () => new Response(stream, { headers: { "content-type": "text/event-stream" } }),
  });
  saveUpstream(wake);
  const req = httpRequest({
    host: "127.0.0.1",
    port: wake.port,
    path: "/mcp",
    method: "POST",
    headers: { authorization: `Bearer ${PROXY}`, "content-type": "application/json" },
    agent: false,
  });
  req.on("error", () => undefined);
  const headers = new Promise<void>((resolve) => req.on("response", () => resolve()));
  req.end(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "t3_thread_launch", arguments: {} } }));
  await headers;
  // Drop the client so only the background inspection of the stream remains.
  req.destroy();
  await until(() => wake.pendingTasks() === 1);
  let closed = false;
  const closing = wake.close().then(() => {
    closed = true;
  });
  await sleep(30);
  assert.equal(closed, false);
  controller.close();
  await closing;
  assert.equal(wake.pendingTasks(), 0);
});

test("rejected background work is logged", async (t) => {
  const { wake, lines } = await boot(t);
  const original = wake.runtime.fetch.bind(wake.runtime);
  wake.runtime.fetch = async (request, waitUntil) => {
    waitUntil?.(Promise.reject(new Error("secret detail")));
    return original(request, waitUntil);
  };
  assert.equal((await call(wake, "/healthz")).status, 200);
  await until(() => lines.includes("background task failed"));
  assert.equal(lines.some((line) => line.includes("secret detail")), false);
});

test("/admin/sync, alarms and the periodic timer never overlap, and shutdown waits for sync", async (t) => {
  let running = 0;
  let peak = 0;
  let runs = 0;
  const gate = deferred();
  const { wake } = await boot(t, {
    env: { PUBLIC_BASE_URL: PUBLIC, ADMIN_SECRET: ADMIN },
    syncIntervalMs: 10,
    sessionFactory: async () => {
      runs += 1;
      running += 1;
      peak = Math.max(peak, running);
      await gate.promise;
      running -= 1;
      throw new Error("offline");
    },
  });
  const admin = call(wake, "/admin/sync", { method: "POST", headers: { authorization: `Bearer ${ADMIN}` } });
  await until(() => runs === 1);
  wake.scheduler.scheduleAlarm(Date.now());
  await sleep(40);
  assert.equal(runs, 1);
  let closed = false;
  const closing = wake.close().then(() => {
    closed = true;
  });
  await sleep(20);
  assert.equal(closed, false);
  gate.resolve();
  assert.equal((await admin).status, 500);
  await closing;
  assert.equal(peak, 1);
  assert.equal(runs, 2);
  await assert.rejects(call(wake, "/healthz"));
});

test("shutdown is bounded when work hangs", async (t) => {
  const { wake, lines } = await boot(t, {
    shutdownTimeoutMs: 30,
    sessionFactory: () => new Promise(() => undefined),
  });
  void wake.runtime.syncTick().catch(() => undefined);
  await wake.close();
  assert.ok(lines.some((line) => line.includes("shutdown timed out")));
});

test("multiple Set-Cookie headers are preserved", async (t) => {
  const server = createServer((_req, res) => {
    const headers = new Headers();
    headers.append("set-cookie", "a=1; Path=/");
    headers.append("set-cookie", "b=2; Expires=Wed, 21 Oct 2037 07:28:00 GMT");
    void writeWebResponse(res, new Response("ok", { headers }), "GET");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`);
  assert.deepEqual(response.headers.getSetCookie(), ["a=1; Path=/", "b=2; Expires=Wed, 21 Oct 2037 07:28:00 GMT"]);
  await response.text();
});

test("invalid server settings fail before listening", async (t) => {
  const sqlitePath = join(tempDir(t), "wake.sqlite");
  await assert.rejects(startWakeServer({ env: { PORT: "nope", WAKE_SQLITE_PATH: sqlitePath } }), /PORT/);
  await assert.rejects(startWakeServer({ env: { PUBLIC_BASE_URL: "nope", WAKE_SQLITE_PATH: sqlitePath } }), /PUBLIC_BASE_URL/);
});

test("the VPS env template lists only known keys and parses", () => {
  const root = join(import.meta.dirname, "..");
  const keys = codeEnvKeys(root);
  const template = readFileSync(join(root, "deploy", "vps", "server.env.example"), "utf8");
  const env: Record<string, string> = {};
  for (const line of template.split("\n")) {
    const match = /^(# )?([A-Z][A-Z0-9_]*)=(.*)$/.exec(line);
    if (!match?.[2]) continue;
    if (match[2] !== "ALERTS_WEBHOOK_SECRET") assert.ok(keys.has(match[2]), match[2]);
    if (!match[1]) env[match[2]] = match[3] ?? "";
  }
  assert.equal(env.PUBLIC_BASE_URL, PUBLIC);
  assert.equal(parseCfConfig(env as CfEnv).publicBaseUrl, PUBLIC);
});
