import assert from "node:assert/strict";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import test from "node:test";

import type { OAuthClientMetadata } from "@modelcontextprotocol/client";

import type { CfEnv, CfSqlCursor, CfSqlStorage, SqlValue } from "../src/cf/cf-types.ts";
import { parseCfConfig, type CfConfig } from "../src/cf/config.ts";
import type { ExtraChannel } from "../src/cf/extra-channels.ts";
import { sha256Hex } from "../src/cf/mcp-oauth-server.ts";
import { SqlOAuthClientProvider } from "../src/cf/oauth-sql.ts";
import { renderSetupHtml } from "../src/cf/setup-ui.ts";
import { setupCopy } from "../src/cf/setup-i18n.ts";
import { WakeBridgeRuntime, type BridgeSession } from "../src/cf/worker-core.ts";
import type { Wake } from "../src/domain.ts";
import { classifyTurn } from "../src/notice.ts";
import { generateWebhookSecret, signStandardWebhook } from "../src/standard-webhooks.ts";
import type { FetchLike } from "../src/webhook.ts";

const ENV = "00000000-0000-4000-8000-000000000011";
const PROJECT = "00000000-0000-4000-8000-0000000000p7";
const WHEN = "2026-11-01T00:00:00.000Z";
const NOW = Date.parse(WHEN);
const ADMIN = "admin-secret-do-not-leak";
const PROXY = "proxy-secret-do-not-leak";
const UPSTREAM = "upstream-access-token-do-not-leak";
const PUBLIC = "https://wake.example";
const T3 = "https://mcp.example/t3";
const LINK = "https://example.invalid/threads/ship";
const DEFAULT_URL = "https://default.example/hooks/default-path";
const DEFAULT_SECRET = "default-secret-value";
const PAGES_URL = "https://pages.example/hooks/pages-path";
const PAGES_SECRET = "pages-secret-value";
const ALERTS_URL = "https://alerts.example/hooks/alerts-path";
const ALERTS_SECRET = "alerts-secret-value";
const BOUND_URL = "https://bound.example/hooks/bound-path";
const BOUND_SECRET = "bound-secret-value";
const FAN_URL = "https://fan.example/hooks/fan-path";
const FAN_SECRET = "fan-secret-value";
const CLIENT_A = "client-solo";
const CLIENT_B = "client-other";
const CLIENT_C = "client-empty";
const TOKEN_A = "oauth-token-solo-value";
const TOKEN_B = "oauth-token-other-value";
const TOKEN_C = "oauth-token-empty-value";
const EVIL = "https://evil.example/hook?secret=super-secret-value";
const READY = ["bot-ready", "pages"];

const OAUTH_METADATA: OAuthClientMetadata = {
  client_name: "t3-mcp-events-wake",
  redirect_uris: [`${PUBLIC}/oauth/callback`],
  grant_types: ["authorization_code", "refresh_token"],
  response_types: ["code"],
  token_endpoint_auth_method: "none",
};

type Hit = { url: string; method: string; headers: Record<string, string>; body: string };

class NodeSqlStorage implements CfSqlStorage {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  exec(query: string, ...bindings: SqlValue[]): CfSqlCursor {
    const sql = query.trim();
    const stmt = this.db.prepare(sql);
    const args = bindings.map((value): SQLInputValue => {
      if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "bigint") return value;
      if (value instanceof Uint8Array) return value;
      return new Uint8Array(value);
    });
    if (/^(select|pragma|with)\b/i.test(sql) || /\breturning\b/i.test(sql)) {
      const rows = stmt.all(...args) as Array<Record<string, unknown>>;
      return { toArray: () => rows, changes: 0, rowsWritten: rows.length, lastInsertRowid: 0 };
    }
    const result = stmt.run(...args);
    const changes = Number(result.changes ?? 0);
    return { toArray: () => [], changes, rowsWritten: changes, lastInsertRowid: Number(result.lastInsertRowid ?? 0) };
  }
}

function headerRecord(headers: HeadersInit | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!headers) return out;
  new Headers(headers).forEach((value, key) => {
    out[key.toLowerCase()] = value;
  });
  return out;
}

function recordingFetch(hits: Hit[], respond?: (hit: Hit) => Response | Promise<Response>): FetchLike {
  return async (url, init) => {
    const hit: Hit = {
      url: String(url),
      method: init?.method ?? "GET",
      headers: headerRecord(init?.headers),
      body: typeof init?.body === "string" ? init.body : "",
    };
    hits.push(hit);
    return respond ? respond(hit) : new Response("{}", { status: 200 });
  };
}

function baseConfig(overrides: Partial<CfConfig> = {}): CfConfig {
  return {
    t3McpUrl: T3,
    publicBaseUrl: PUBLIC,
    adminSecret: ADMIN,
    environmentId: ENV,
    webhookUrl: DEFAULT_URL,
    webhookSecret: DEFAULT_SECRET,
    webhookTargets: { pages: { url: PAGES_URL, secret: PAGES_SECRET }, alerts: { url: ALERTS_URL, secret: ALERTS_SECRET } },
    webhookTargetByProject: {},
    webhookTargetByEnvironment: {},
    whitelist: { environmentIds: [], threadIds: [], runIds: [] },
    workflowRunIds: [],
    includeSubagentChildren: false,
    pollIntervalMs: 5000,
    pollMaxEvents: 50,
    maxSendsPerHour: 60,
    webhookTimeoutMs: 15_000,
    enrollment: { projectIds: [], titlePrefixes: [], environmentIds: [] },
    autoUnregister: false,
    ingressMode: "auto",
    subscriptionTtlMs: 3_600_000,
    outboxMaxAttempts: 5,
    reauthAlertEnabled: false,
    retentionDays: 30,
    enableMcpProxy: true,
    mcpProxySecret: PROXY,
    mcpProxyDenyTools: [],
    ...overrides,
  };
}

function harness(options: {
  config?: Partial<CfConfig>;
  hits?: Hit[];
  respond?: (hit: Hit) => Response | Promise<Response>;
  sessionFactory?: () => Promise<BridgeSession>;
} = {}): { runtime: WakeBridgeRuntime; hits: Hit[] } {
  const hits = options.hits ?? [];
  const runtime = new WakeBridgeRuntime({
    sql: new NodeSqlStorage(new DatabaseSync(":memory:")),
    config: baseConfig(options.config),
    fetchImpl: recordingFetch(hits, options.respond),
    clock: { now: () => NOW, sleep: async () => undefined },
    sessionFactory:
      options.sessionFactory ??
      (async () => {
        throw new Error("unexpected session");
      }),
    log: { log: () => undefined },
  });
  return { runtime, hits };
}

function saveUpstreamToken(runtime: WakeBridgeRuntime): void {
  new SqlOAuthClientProvider(runtime.store, OAUTH_METADATA, () => undefined).saveTokens({
    access_token: UPSTREAM,
    token_type: "Bearer",
  });
}

function extra(partial: Partial<ExtraChannel> & Pick<ExtraChannel, "id" | "name">): ExtraChannel {
  return {
    kind: "bearer",
    url: `https://extra.example/hooks/${partial.name}`,
    secret: `secret-for-${partial.name}`,
    fanOut: false,
    ownerClientId: null,
    ...partial,
  };
}

function mcpRequest(pathname: string, token: string, body: unknown): Request {
  return new Request(`${PUBLIC}${pathname}`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(body),
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function launchRpc(id: number | string, args: Record<string, unknown>): Record<string, unknown> {
  return { jsonrpc: "2.0", id, method: "tools/call", params: { name: "t3_thread_launch", arguments: args } };
}

function launchUpstream(id: unknown, threadId: string, title: string): Record<string, unknown> {
  return {
    jsonrpc: "2.0",
    id,
    result: {
      structuredContent: { threadId, environmentId: ENV, projectId: PROJECT, title, link: LINK },
    },
  };
}

function jsonResponse(body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json; charset=utf-8", ...headers },
  });
}

function threadRespond(threads: Record<string, string>): (hit: Hit) => Response {
  return (hit) => {
    const parsed = JSON.parse(hit.body) as unknown;
    const items = Array.isArray(parsed) ? parsed : [parsed];
    const results = items.map((item) => {
      const record = isRecord(item) ? item : {};
      const params = isRecord(record.params) ? record.params : {};
      const args = isRecord(params.arguments) ? params.arguments : {};
      const title = typeof args.title === "string" ? args.title : "";
      const threadId = threads[title] ?? "thread-unexpected";
      if (params.name === "t3_thread_read") {
        return { jsonrpc: "2.0", id: record.id, result: { content: [{ type: "text", text: "read-ok" }] } };
      }
      if (params.name === "t3_thread_send") {
        const thread = typeof args.threadId === "string" ? args.threadId : threadId;
        return launchUpstream(record.id, thread, title);
      }
      return launchUpstream(record.id, threadId, title);
    });
    return jsonResponse(Array.isArray(parsed) ? results : results[0]);
  };
}

function assertStripped(body: string, expectedTitles: readonly string[]): void {
  const parsed = JSON.parse(body) as unknown;
  const items = Array.isArray(parsed) ? parsed : [parsed];
  assert.equal(items.length, expectedTitles.length);
  items.forEach((item, index) => {
    const record = isRecord(item) ? item : {};
    const params = isRecord(record.params) ? record.params : {};
    const args = isRecord(params.arguments) ? params.arguments : {};
    assert.equal(Object.prototype.hasOwnProperty.call(args, "target"), false);
    assert.equal(args.title, expectedTitles[index]);
    assert.equal(body.includes(EVIL), false);
  });
}

function rejection(message: string, available: readonly string[]): string {
  const suffix =
    available.length > 0
      ? `. Pass target set to one of the ready channels: ${available.join(", ")}.`
      : ". No ready wake channels are configured yet; configure a channel in /setup or via t3_wake_register_channel first.";
  return `${message}${suffix}`;
}

async function call(
  runtime: WakeBridgeRuntime,
  token: string,
  body: unknown,
  path = "/mcp",
): Promise<{ status: number; text: string; json: unknown }> {
  const response = await runtime.fetch(mcpRequest(path, token, body));
  const text = await response.text();
  return { status: response.status, text, json: text.length > 0 ? (JSON.parse(text) as unknown) : {} };
}

function toolPayload(value: unknown): { isError: boolean; payload: Record<string, unknown> } {
  const record = isRecord(value) ? value : {};
  const result = isRecord(record.result) ? record.result : {};
  const payload = isRecord(result.structuredContent) ? result.structuredContent : {};
  return { isError: result.isError === true, payload };
}

function assertHidden(text: string, secrets: readonly string[]): void {
  for (const secret of secrets) assert.equal(text.includes(secret), false, secret);
}

async function plant(runtime: WakeBridgeRuntime, clientId: string, clientName: string, raw: string): Promise<void> {
  runtime.store.saveMcpOAuthClient({
    clientId,
    clientName,
    redirectUris: ["https://client.example/callback"],
    createdAt: NOW,
    lastUsedAt: NOW,
  });
  runtime.store.saveMcpOAuthToken({
    tokenId: `tid-${clientId}`,
    tokenHash: await sha256Hex(raw),
    clientId,
    clientName,
    scope: "mcp",
    resource: `${PUBLIC}/mcp`,
    expiresAt: NOW + 3_600_000,
    createdAt: NOW,
    lastUsedAt: NOW,
    familyId: `fam-${clientId}`,
  });
}

function registrationTarget(runtime: WakeBridgeRuntime, threadId: string): string | null | undefined {
  return runtime.store.listRegistrations().find((row) => row.threadId === threadId)?.webhookTarget;
}

function readyChannels(): ExtraChannel[] {
  return [
    extra({ id: "pending", name: "bot-pending", url: "https://pending.example/hooks/wait", secret: "" }),
    extra({ id: "ready", name: "bot-ready", url: "https://ready.example/hooks/ready-path", secret: "ready-secret-value" }),
  ];
}

type ListedTool = {
  name?: string;
  inputSchema?: { properties?: Record<string, { type?: string; description?: string }>; required?: string[] };
};

function launchTools(tools: ListedTool[]): { stub: ListedTool | undefined; schema: ListedTool | undefined } {
  const found = tools.filter((tool) => tool.name === "t3_thread_launch");
  return {
    stub: found.find((tool) => tool.inputSchema === undefined),
    schema: found.find((tool) => tool.inputSchema !== undefined),
  };
}

const LIST_TOOLS = [
  { name: "t3_thread_launch" },
  {
    name: "t3_thread_launch",
    inputSchema: { type: "object", properties: { title: { type: "string" } }, required: ["title"] },
  },
  { name: "t3_thread_read", inputSchema: { type: "object", properties: { threadId: { type: "string" } } } },
];

function toolsListResponse(id: unknown, sse: boolean): Response {
  const body = { jsonrpc: "2.0", id, result: { tools: LIST_TOOLS } };
  if (!sse) return jsonResponse(body, { etag: '"list-1"' });
  return new Response(`event: message\ndata: ${JSON.stringify(body)}\n\n`, {
    status: 200,
    headers: { "content-type": "text/event-stream; charset=utf-8", etag: '"list-1"' },
  });
}

function toolsFromJson(value: unknown): ListedTool[] {
  const record = isRecord(value) ? value : {};
  const result = isRecord(record.result) ? record.result : {};
  return Array.isArray(result.tools) ? (result.tools as ListedTool[]) : [];
}

function toolsFromSse(text: string): ListedTool[] {
  const data = text
    .split(/\n/)
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).trim())
    .join("\n");
  return toolsFromJson(JSON.parse(data) as unknown);
}

function assertLaunchSchema(tools: ListedTool[], mode: "required" | "optional"): void {
  const { stub, schema } = launchTools(tools);
  assert.equal(tools.filter((tool) => tool.name === "t3_thread_launch").length, 2);
  assert.ok(stub);
  assert.equal(stub.inputSchema, undefined);
  assert.ok(schema?.inputSchema?.properties);
  assert.equal(schema.inputSchema.properties.target?.type, "string");
  const description = schema.inputSchema.properties.target?.description ?? "";
  const required = schema.inputSchema.required ?? [];
  if (mode === "required") {
    assert.equal(description.startsWith("Required target channel."), true);
    assert.deepEqual(required, ["title", "target"]);
  } else {
    assert.equal(description.startsWith("Optional target channel."), true);
    assert.deepEqual(required, ["title"]);
  }
  const read = tools.find((tool) => tool.name === "t3_thread_read");
  assert.equal(read?.inputSchema?.properties?.target, undefined);
}

function quietWebhookSession(): BridgeSession {
  return {
    listEvents: async () => [
      { name: "thread.run_settled", delivery: ["webhook"] },
      { name: "thread.needs_input", delivery: ["webhook"] },
      { name: "pr.watch_wake", delivery: ["webhook"] },
    ],
    subscribe: async () => ({ id: "sub-quiet", cursor: "cursor-1", truncated: false }),
    poll: async () => ({ events: [], cursor: "cursor-1", hasMore: false, truncated: false, nextPollMs: null }),
    readThread: async () => ({ available: false }),
    listThreads: async () => ({ available: false }),
    close: async () => undefined,
  };
}

test("static launch strips target and atomically binds extra channels and WEBHOOK_TARGETS", async () => {
  const single = harness({
    respond: threadRespond({ "extra single": "thread-extra-json", "hook single": "thread-hook-json" }),
  });
  saveUpstreamToken(single.runtime);
  single.runtime.store.setExtraChannels([
    extra({ id: "bot-a", name: "bot-a", url: "https://bot-a.example/hooks/a", secret: "bot-a-secret" }),
  ]);

  const extraLaunch = await call(single.runtime, PROXY, launchRpc(1, { title: "extra single", target: "  bot-a  " }));
  assert.equal(extraLaunch.status, 200);
  assert.equal(single.hits.length, 1);
  assert.equal(single.hits[0]?.url, T3);
  assertStripped(single.hits[0]?.body ?? "", ["extra single"]);
  assert.equal(registrationTarget(single.runtime, "thread-extra-json"), "bot-a");

  const hookLaunch = await call(single.runtime, PROXY, launchRpc(2, { title: "hook single", target: "pages" }));
  assert.equal(hookLaunch.status, 200);
  assertStripped(single.hits[1]?.body ?? "", ["hook single"]);
  assert.equal(registrationTarget(single.runtime, "thread-hook-json"), "pages");

  const batch = harness({
    respond: threadRespond({ "extra batch": "thread-extra-batch", "hook batch": "thread-hook-batch" }),
  });
  saveUpstreamToken(batch.runtime);
  batch.runtime.store.setExtraChannels([
    extra({ id: "bot-a", name: "bot-a", url: "https://bot-a.example/hooks/a", secret: "bot-a-secret" }),
  ]);
  const batchBody = [
    launchRpc(11, { title: "extra batch", target: "bot-a" }),
    launchRpc(12, { title: "hook batch", target: "alerts" }),
  ];
  const batched = await call(batch.runtime, PROXY, batchBody);
  assert.equal(batched.status, 200);
  assert.equal(Array.isArray(batched.json), true);
  assert.equal(batch.hits.length, 1);
  assert.equal(Array.isArray(JSON.parse(batch.hits[0]?.body ?? "null")), true);
  assertStripped(batch.hits[0]?.body ?? "", ["extra batch", "hook batch"]);
  assert.equal(registrationTarget(batch.runtime, "thread-extra-batch"), "bot-a");
  assert.equal(registrationTarget(batch.runtime, "thread-hook-batch"), "alerts");

  await sseLaunch("bot-a", "thread-sse-extra", "sse extra");
  await sseLaunch("pages", "thread-sse-hook", "sse hook");
});

async function sseLaunch(target: string, threadId: string, title: string): Promise<void> {
  const progress = `event: message\ndata: ${JSON.stringify({
    jsonrpc: "2.0",
    method: "notifications/progress",
    params: { progress: 1 },
  })}\n\n`;
  const resultEvent = `event: message\ndata: ${JSON.stringify({
    jsonrpc: "2.0",
    id: 9,
    result: { structuredContent: { threadId, environmentId: ENV, projectId: PROJECT, title, link: LINK } },
  })}\n\n`;
  let release = (): void => undefined;
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  const encoder = new TextEncoder();
  let phase = 0;
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (phase === 0) {
        phase = 1;
        controller.enqueue(encoder.encode(progress));
        return;
      }
      if (phase === 1) {
        phase = 2;
        await hold;
        controller.enqueue(encoder.encode(resultEvent.slice(0, 40)));
        return;
      }
      controller.enqueue(encoder.encode(resultEvent.slice(40)));
      controller.close();
    },
  });
  const background: Promise<unknown>[] = [];
  const { runtime, hits } = harness({
    respond: () =>
      new Response(stream, { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8" } }),
  });
  saveUpstreamToken(runtime);
  runtime.store.setExtraChannels([
    extra({ id: "bot-a", name: "bot-a", url: "https://bot-a.example/hooks/a", secret: "bot-a-secret" }),
  ]);
  try {
    const pending = runtime.fetch(mcpRequest("/mcp", PROXY, launchRpc(9, { title, target })), (promise) => {
      background.push(promise);
    });
    const response = await Promise.race([pending, rejectAfter(1000, "proxy buffered the SSE launch")]);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type")?.startsWith("text/event-stream"), true);
    assert.equal(hits.length, 1);
    assertStripped(hits[0]?.body ?? "", [title]);
    release();
    const text = await Promise.race([response.text(), rejectAfter(1000, "SSE launch body did not finish")]);
    assert.equal(text, progress + resultEvent);
    await Promise.race([Promise.all(background), rejectAfter(1000, "SSE launch registration did not finish")]);
    assert.equal(registrationTarget(runtime, threadId), target);
    assert.equal(background.length, 1);
  } finally {
    release();
  }
}

function rejectAfter(ms: number, message: string): Promise<never> {
  return new Promise((_, reject) => {
    setTimeout(() => reject(new Error(message)), ms);
  });
}

test("strict static /mcp rejects a missing or unready launch target before upstream", async () => {
  const { runtime, hits } = harness({
    config: {
      mcpProxyRequireTarget: true,
      webhookTargets: {
        pages: { url: PAGES_URL, secret: PAGES_SECRET },
        dry: { url: "", secret: "" },
      },
    },
    respond: (hit) => {
      const parsed = JSON.parse(hit.body) as unknown;
      const items = Array.isArray(parsed) ? parsed : [parsed];
      const results = items.map((item) => {
        const record = isRecord(item) ? item : {};
        return { jsonrpc: "2.0", id: record.id, result: { content: [{ type: "text", text: "read-ok" }] } };
      });
      return jsonResponse(Array.isArray(parsed) ? results : results[0]);
    },
  });
  saveUpstreamToken(runtime);
  runtime.store.setExtraChannels(readyChannels());

  const missing = toolPayload((await call(runtime, PROXY, launchRpc(1, { title: "missing" }))).json);
  assert.equal(missing.isError, true);
  assert.equal(missing.payload.ok, false);
  assert.equal(missing.payload.error, rejection("target is required for t3_thread_launch on static /mcp", READY));
  assert.deepEqual(missing.payload.availableTargets, READY);
  assert.equal(hits.length, 0);
  assert.equal(runtime.store.listRegistrations().length, 0);

  for (const rawTarget of ["", "   ", 4, null, { url: EVIL }, true]) {
    const rejected = await call(runtime, PROXY, launchRpc("bad", { title: "bad", target: rawTarget }));
    const payload = toolPayload(rejected.json);
    assert.equal(payload.isError, true);
    assert.equal(payload.payload.error, rejection("target must be a non-empty channel name", READY));
    assert.deepEqual(payload.payload.availableTargets, READY);
    assert.equal(rejected.text.includes(EVIL), false);
  }
  assert.equal(hits.length, 0);

  for (const rawTarget of ["default", "nope", EVIL]) {
    const rejected = await call(runtime, PROXY, launchRpc("unknown", { title: "unknown", target: rawTarget }));
    const payload = toolPayload(rejected.json);
    assert.equal(payload.isError, true);
    assert.equal(payload.payload.error, rejection("unknown target", READY));
    assert.deepEqual(payload.payload.availableTargets, READY);
    assert.equal(rejected.text.includes(EVIL), false);
    assert.equal(rejected.text.includes("nope"), false);
  }
  assert.equal(hits.length, 0);

  const pending = toolPayload((await call(runtime, PROXY, launchRpc(3, { title: "pending", target: "bot-pending" }))).json);
  assert.equal(pending.isError, true);
  assert.equal(pending.payload.error, rejection("target channel is not configured (needs secret)", READY));
  assert.deepEqual(pending.payload.availableTargets, READY);
  assert.equal(hits.length, 0);

  const dry = toolPayload((await call(runtime, PROXY, launchRpc(4, { title: "dry", target: "dry" }))).json);
  assert.equal(dry.isError, true);
  assert.equal(dry.payload.error, rejection("target channel is not configured", READY));
  assert.equal(String(dry.payload.error).includes("needs secret"), false);
  assert.equal(hits.length, 0);

  const notObject = toolPayload(
    (await call(runtime, PROXY, { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "t3_thread_launch", arguments: ["nope"] } })).json,
  );
  assert.equal(notObject.isError, true);
  assert.equal(notObject.payload.error, "arguments must be an object");
  assert.equal(hits.length, 0);

  const shadow = harness({
    config: { mcpProxyRequireTarget: true, webhookTargets: { pages: { url: PAGES_URL, secret: PAGES_SECRET } } },
  });
  saveUpstreamToken(shadow.runtime);
  shadow.runtime.store.setExtraChannels([
    extra({ id: "pages", name: "pages", url: PAGES_URL, secret: "" }),
  ]);
  const shadowed = toolPayload((await call(shadow.runtime, PROXY, launchRpc(6, { title: "shadow", target: "pages" }))).json);
  assert.equal(shadowed.isError, true);
  assert.equal(
    shadowed.payload.error,
    rejection("target channel is not configured (needs secret)", []),
  );
  assert.deepEqual(shadowed.payload.availableTargets, []);
  assert.equal(shadow.hits.length, 0);

  const mixed = await call(runtime, PROXY, [
    launchRpc(21, { title: "mixed", target: EVIL }),
    { jsonrpc: "2.0", id: 22, method: "tools/call", params: { name: "t3_thread_read", arguments: { threadId: "thread-read" } } },
  ]);
  assert.equal(mixed.status, 200);
  assert.equal(Array.isArray(mixed.json), true);
  const merged = mixed.json as unknown[];
  assert.equal(merged.length, 2);
  const first = toolPayload(merged[0]);
  assert.equal(first.isError, true);
  assert.equal(first.payload.error, rejection("unknown target", READY));
  const second = isRecord(merged[1]) ? merged[1] : {};
  const secondResult = isRecord(second.result) ? second.result : {};
  const secondContent = Array.isArray(secondResult.content) ? secondResult.content : [];
  const secondText = isRecord(secondContent[0]) ? secondContent[0].text : undefined;
  assert.equal(second.id, 22);
  assert.equal(secondText, "read-ok");
  assert.equal(hits.length, 1);
  assert.equal(hits[0]?.body.includes("t3_thread_launch"), false);
  assert.equal(hits[0]?.body.includes("t3_thread_read"), true);
  assert.equal(hits[0]?.body.includes(EVIL), false);
  assert.equal(mixed.text.includes(EVIL), false);
  assert.equal(runtime.store.listRegistrations().length, 0);
});

test("non-strict static /mcp keeps a missing target unbound and still rejects a bad one", async () => {
  const { runtime, hits } = harness({
    respond: threadRespond({ "compat": "thread-compat", "bound": "thread-bound-loose" }),
  });
  saveUpstreamToken(runtime);
  runtime.store.setExtraChannels(readyChannels());

  const omitted = await call(runtime, PROXY, launchRpc(1, { title: "compat" }));
  assert.equal(omitted.status, 200);
  assert.equal(toolPayload(omitted.json).isError, false);
  assert.equal(hits.length, 1);
  assert.equal(hits[0]?.body, JSON.stringify(launchRpc(1, { title: "compat" })));
  assert.equal(registrationTarget(runtime, "thread-compat"), null);

  const bound = await call(runtime, PROXY, launchRpc(2, { title: "bound", target: "bot-ready" }));
  assert.equal(bound.status, 200);
  assertStripped(hits[1]?.body ?? "", ["bound"]);
  assert.equal(registrationTarget(runtime, "thread-bound-loose"), "bot-ready");

  const invalid = await call(runtime, PROXY, launchRpc(3, { title: "invalid", target: "bot-pending" }));
  assert.equal(
    toolPayload(invalid.json).payload.error,
    rejection("target channel is not configured (needs secret)", ["bot-ready", "pages", "alerts"]),
  );
  assert.equal(hits.length, 2);
  assert.equal(registrationTarget(runtime, "thread-invalid"), undefined);
});

test("OAuth and /mcp/<name> keep automatic routing when strict mode is on", async () => {
  const oauth = harness({
    config: { mcpProxyRequireTarget: true, webhookUrl: "", webhookSecret: "", webhookTargets: {} },
    respond: threadRespond({ "owned launch": "thread-owned" }),
  });
  saveUpstreamToken(oauth.runtime);
  await plant(oauth.runtime, CLIENT_A, "Solo", TOKEN_A);
  await plant(oauth.runtime, CLIENT_B, "Other", TOKEN_B);
  oauth.runtime.store.setExtraChannels([
    extra({ id: "a", name: "bot-a", url: "https://a.example/hooks/a", secret: "secret-a", ownerClientId: CLIENT_A }),
    extra({ id: "b", name: "bot-b", url: "https://b.example/hooks/b", secret: "secret-b", ownerClientId: CLIENT_B }),
  ]);
  const owned = await call(oauth.runtime, TOKEN_A, launchRpc(1, { title: "owned launch" }));
  assert.equal(owned.status, 200);
  assert.equal(toolPayload(owned.json).isError, false);
  assert.equal(oauth.hits.length, 1);
  assert.equal(oauth.hits[0]?.body, JSON.stringify(launchRpc(1, { title: "owned launch" })));
  assert.equal(registrationTarget(oauth.runtime, "thread-owned"), "bot-a");

  const foreign = await call(oauth.runtime, TOKEN_A, launchRpc(2, { title: "foreign", target: "bot-b" }));
  const foreignPayload = toolPayload(foreign.json);
  assert.equal(foreignPayload.isError, true);
  assert.equal(foreignPayload.payload.error, rejection("channel owned by another client", ["bot-a"]));
  assert.deepEqual(foreignPayload.payload.availableTargets, ["bot-a"]);
  assert.equal(oauth.hits.length, 1);
  assert.equal(registrationTarget(oauth.runtime, "thread-foreign"), undefined);

  const named = harness({
    config: { mcpProxyRequireTarget: true },
    respond: threadRespond({ "named route": "thread-named" }),
  });
  saveUpstreamToken(named.runtime);
  const raw = launchRpc(3, { title: "named route" });
  const routed = await call(named.runtime, PROXY, raw, "/mcp/pages");
  assert.equal(routed.status, 200);
  assert.equal(toolPayload(routed.json).isError, false);
  assert.equal(named.hits[0]?.body, JSON.stringify(raw));
  assert.equal(registrationTarget(named.runtime, "thread-named"), "pages");
});

test("tools/list adds target and requires it only for strict static /mcp", async () => {
  async function list(options: {
    token: string;
    path: string;
    strict: boolean;
    sse: boolean;
    plantToken?: boolean;
  }): Promise<void> {
    const { runtime, hits } = harness({
      config: { mcpProxyRequireTarget: options.strict },
      respond: (hit) => {
        const parsed = JSON.parse(hit.body) as { id?: unknown };
        return toolsListResponse(parsed.id, options.sse);
      },
    });
    saveUpstreamToken(runtime);
    if (options.plantToken) await plant(runtime, CLIENT_A, "Solo", options.token);
    const raw = JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/list", params: {} });
    const response = await runtime.fetch(
      new Request(`${PUBLIC}${options.path}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${options.token}`,
          "content-type": "application/json",
          accept: options.sse ? "text/event-stream" : "application/json",
        },
        body: raw,
      }),
    );
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("etag"), null);
    assert.equal(hits[0]?.body, raw);
    const tools = options.sse ? toolsFromSse(await response.text()) : toolsFromJson(await response.json());
    const required = options.strict && options.token === PROXY && options.path === "/mcp";
    assertLaunchSchema(tools, required ? "required" : "optional");
  }

  await list({ token: PROXY, path: "/mcp", strict: true, sse: false });
  await list({ token: PROXY, path: "/mcp", strict: true, sse: true });
  await list({ token: PROXY, path: "/mcp", strict: false, sse: false });
  await list({ token: PROXY, path: "/mcp", strict: false, sse: true });
  await list({ token: PROXY, path: "/mcp/pages", strict: true, sse: false });
  await list({ token: TOKEN_A, path: "/mcp", strict: true, sse: false, plantToken: true });
  await list({ token: TOKEN_A, path: "/mcp", strict: true, sse: true, plantToken: true });
});

test("mixed tools/list and launch SSE strips denied tools, augments target, and still binds", async () => {
  const { runtime, hits } = harness({
    config: { mcpProxyRequireTarget: true, mcpProxyDenyTools: ["danger_tool"] },
    respond: (hit) => {
      const parsed = JSON.parse(hit.body) as unknown;
      const items = Array.isArray(parsed) ? parsed : [parsed];
      const list = items.find((item) => isRecord(item) && item.method === "tools/list");
      const launch = items.find((item) => {
        const record = isRecord(item) ? item : {};
        const params = isRecord(record.params) ? record.params : {};
        return params.name === "t3_thread_launch";
      });
      const listId = isRecord(list) ? list.id : 31;
      const launchId = isRecord(launch) ? launch.id : 32;
      const listEvent = {
        jsonrpc: "2.0",
        id: listId,
        result: {
          tools: [
            ...LIST_TOOLS,
            { name: "danger_tool", inputSchema: { type: "object", properties: {} } },
          ],
        },
      };
      const launchEvent = launchUpstream(launchId, "thread-mixed-sse", "mixed sse");
      const sse =
        `event: message\ndata: ${JSON.stringify(listEvent)}\n\n` +
        `event: message\ndata: ${JSON.stringify(launchEvent)}\n\n`;
      return new Response(sse, {
        status: 200,
        headers: { "content-type": "text/event-stream; charset=utf-8", etag: '"mixed-1"' },
      });
    },
  });
  saveUpstreamToken(runtime);
  const response = await runtime.fetch(
    mcpRequest("/mcp", PROXY, [
      { jsonrpc: "2.0", id: 31, method: "tools/list", params: {} },
      launchRpc(32, { title: "mixed sse", target: "pages" }),
    ]),
  );
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type")?.startsWith("text/event-stream"), true);
  assert.equal(response.headers.get("etag"), null);
  const text = await response.text();
  assert.equal(text.includes("danger_tool"), false);
  const payloads = text
    .split(/\n\n/)
    .map((block) => {
      const data = block
        .split(/\n/)
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).replace(/^ /, ""))
        .join("\n");
      return data.length > 0 ? (JSON.parse(data) as unknown) : undefined;
    })
    .filter((item) => item !== undefined);
  assert.equal(payloads.length, 2);
  assertLaunchSchema(toolsFromJson(payloads[0]), "required");
  assert.equal(toolPayload(payloads[1]).payload.threadId, "thread-mixed-sse");
  assert.equal(registrationTarget(runtime, "thread-mixed-sse"), "pages");
  assert.equal(hits.length, 1);
  const forwarded = JSON.parse(hits[0]?.body ?? "null") as unknown;
  const forwardedItems = Array.isArray(forwarded) ? forwarded : [forwarded];
  assert.equal(forwardedItems.length, 2);
  assert.equal(isRecord(forwardedItems[0]) ? forwardedItems[0].method : undefined, "tools/list");
  assertStripped(JSON.stringify(forwardedItems[1]), ["mixed sse"]);
  assert.equal(hits[0]?.body.includes("pages"), false);
  assert.equal(hits[0]?.body.includes("t3_thread_launch"), true);
});

test("mixed bind and launch batch binds the upstream thread without taking the synthetic thread", async () => {
  const { runtime, hits } = harness({
    respond: (hit) => {
      const parsed = JSON.parse(hit.body) as unknown;
      const items = Array.isArray(parsed) ? parsed : [parsed];
      const record = isRecord(items[0]) ? items[0] : {};
      return jsonResponse(launchUpstream(record.id, "thread-launched", "fresh launch"));
    },
  });
  saveUpstreamToken(runtime);
  const response = await call(runtime, PROXY, [
    {
      jsonrpc: "2.0",
      id: 41,
      method: "tools/call",
      params: {
        name: "t3_wake_bind_thread",
        arguments: { threadId: "thread-bound", target: "pages", title: "already bound" },
      },
    },
    launchRpc(42, { title: "fresh launch", target: "alerts" }),
  ]);
  assert.equal(response.status, 200);
  assert.equal(Array.isArray(response.json), true);
  const merged = response.json as unknown[];
  assert.equal(merged.length, 2);
  const bound = toolPayload(merged[0]);
  assert.equal(bound.isError, false);
  assert.equal(bound.payload.ok, true);
  assert.equal(bound.payload.threadId, "thread-bound");
  assert.equal(bound.payload.target, "pages");
  const launched = toolPayload(merged[1]);
  assert.equal(launched.isError, false);
  assert.equal(launched.payload.threadId, "thread-launched");
  assert.equal(registrationTarget(runtime, "thread-bound"), "pages");
  assert.equal(registrationTarget(runtime, "thread-launched"), "alerts");
  assert.equal(runtime.store.listRegistrations().length, 2);
  assert.equal(hits.length, 1);
  assert.equal(hits[0]?.body.includes("t3_wake_bind_thread"), false);
  assert.equal(hits[0]?.body.includes("thread-bound"), false);
  assertStripped(hits[0]?.body ?? "", ["fresh launch"]);
  assert.equal(hits[0]?.body.includes("alerts"), false);
});

test("a bound thread wakes only its target, even when that channel and another channel fan out", async () => {
  const reads: string[] = [];
  const session: BridgeSession = {
    listEvents: async () => [
      { name: "thread.run_settled", delivery: ["webhook"] },
      { name: "thread.needs_input", delivery: ["webhook"] },
      { name: "pr.watch_wake", delivery: ["webhook"] },
    ],
    subscribe: async () => ({ id: "sub-snap", cursor: "cursor-snap", truncated: true }),
    poll: async () => ({ events: [], cursor: "cursor-snap", hasMore: false, truncated: false, nextPollMs: null }),
    readThread: async (input) => {
      reads.push(input.threadId);
      return {
        available: true,
        view: {
          projectId: PROJECT,
          title: "Ship the proxy",
          link: LINK,
          status: "idle",
          latestRunId: "run-snap",
          activeRunId: null,
          pendingRequestCount: 1,
          pendingRequests: [{ requestId: "req-snap", kind: "approval" }],
          recentRuns: [{ runId: "run-snap", status: "completed", completedAt: WHEN }],
        },
      };
    },
    listThreads: async () => ({ available: false }),
    close: async () => undefined,
  };
  const { runtime, hits } = harness({
    config: { webhookTargetByProject: { [PROJECT]: "pages" } },
    respond: threadRespond({ "Ship the proxy": "thread-bound" }),
    sessionFactory: async () => session,
  });
  saveUpstreamToken(runtime);
  const signingSecret = generateWebhookSecret();
  runtime.store.setSigningSecret(signingSecret);
  const fan = extra({
    id: "fan",
    name: "fan-all",
    url: FAN_URL,
    secret: FAN_SECRET,
    fanOut: true,
    projectIds: [PROJECT],
    titlePrefixes: ["ship"],
  });
  const bound = extra({
    id: "bound",
    name: "bound-bot",
    url: BOUND_URL,
    secret: BOUND_SECRET,
    fanOut: true,
    projectIds: [PROJECT],
    titlePrefixes: ["ship"],
    chatId: "chat-do-not-leak",
  });
  runtime.store.setExtraChannels([fan, bound]);

  const launched = await call(runtime, PROXY, launchRpc(1, { title: "Ship the proxy", target: "bound-bot" }));
  assert.equal(toolPayload(launched.json).isError, false);
  assertStripped(hits[0]?.body ?? "", ["Ship the proxy"]);
  assert.equal(registrationTarget(runtime, "thread-bound"), "bound-bot");

  const sent = await call(runtime, PROXY, {
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: { name: "t3_thread_send", arguments: { threadId: "thread-bound", text: "follow up" } },
  });
  assert.equal(sent.status, 200);
  assert.equal(registrationTarget(runtime, "thread-bound"), "bound-bot");
  assert.equal(hits.filter((hit) => hit.url === T3).length, 2);

  const synced = await runtime.syncTick();
  assert.deepEqual(synced, { ingress: "webhook", auth: "ok" });
  assert.deepEqual(reads, ["thread-bound"]);
  assert.equal(hits.filter((hit) => hit.url === BOUND_URL).length, 2);

  const posted = async (id: string, name: string, data: Record<string, unknown>) => {
    const event = { eventId: id, name, timestamp: WHEN, data };
    const raw = JSON.stringify(event);
    const timestampSec = Math.floor(NOW / 1000);
    const signature = await signStandardWebhook({ secret: signingSecret, webhookId: id, timestampSec, rawBody: raw });
    const response = await runtime.fetch(
      new Request(`${PUBLIC}/webhook`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "webhook-id": id,
          "webhook-timestamp": String(timestampSec),
          "webhook-signature": signature,
          "x-mcp-subscription-id": "sub-snap",
        },
        body: raw,
      }),
    );
    const responseText = await response.text();
    assert.equal(response.status, 200, responseText);
  };
  await posted("evt-settled", "thread.run_settled", {
    threadId: "thread-bound",
    runId: "run-live",
    outcome: "completed",
    occurredAt: WHEN,
    environmentId: ENV,
    projectId: PROJECT,
    title: "Ship the proxy",
  });
  await posted("evt-input", "thread.needs_input", {
    threadId: "thread-bound",
    requestId: "req-live",
    kind: "user_input",
    occurredAt: WHEN,
    environmentId: ENV,
    projectId: PROJECT,
    title: "Ship the proxy",
  });
  await posted("evt-watch", "pr.watch_wake", {
    threadId: "thread-bound",
    occurredAt: WHEN,
    environmentId: ENV,
    projectId: PROJECT,
    summary: "watch",
    title: "Ship the proxy",
  });
  assert.equal(hits.filter((hit) => hit.url === BOUND_URL).length, 5);
  assert.equal(hits.some((hit) => hit.url === FAN_URL || hit.url === DEFAULT_URL || hit.url === PAGES_URL), false);

  const inbox = () => runtime.store.listWakeInbox({ targets: null, limit: 20, includeAcked: true, threadId: null });
  assert.equal(inbox().every((row) => row.target === "bound-bot" && row.deliveryStatus === "accepted"), true);
  assert.equal(inbox().length, 5);
  assertHidden(JSON.stringify(inbox()), [BOUND_SECRET, FAN_SECRET, DEFAULT_SECRET, PAGES_SECRET, "chat-do-not-leak"]);

  runtime.store.setExtraChannels([fan]);
  await posted("evt-deleted", "thread.run_settled", {
    threadId: "thread-bound",
    runId: "run-gone",
    outcome: "failed",
    occurredAt: WHEN,
    environmentId: ENV,
    projectId: PROJECT,
    title: "Ship the proxy",
  });
  assert.equal(hits.filter((hit) => hit.url === BOUND_URL).length, 5);
  assert.equal(hits.some((hit) => hit.url === FAN_URL || hit.url === DEFAULT_URL || hit.url === PAGES_URL), false);
  const deleted = inbox().find((row) => row.runId === "run-gone");
  assert.equal(deleted?.target, "bound-bot");
  assert.equal(deleted?.deliveryStatus, "unresolved");

  runtime.store.setExtraChannels([fan, { ...bound, secret: "" }]);
  await posted("evt-dry", "thread.run_settled", {
    threadId: "thread-bound",
    runId: "run-dry",
    outcome: "cancelled",
    occurredAt: WHEN,
    environmentId: ENV,
    projectId: PROJECT,
    title: "Ship the proxy",
  });
  assert.equal(hits.filter((hit) => hit.url === BOUND_URL).length, 5);
  assert.equal(hits.some((hit) => hit.url === FAN_URL || hit.url === DEFAULT_URL || hit.url === PAGES_URL), false);
  const dry = inbox().find((row) => row.runId === "run-dry");
  assert.equal(dry?.target, "bound-bot");
  assert.equal(dry?.deliveryStatus, "unresolved");
  assert.equal(inbox().every((row) => row.target === "bound-bot"), true);
  assert.equal(registrationTarget(runtime, "thread-bound"), "bound-bot");
});

test("a blank non-null target is unresolved and is not delivered to the default channel", async () => {
  const { runtime, hits } = harness({ sessionFactory: async () => quietWebhookSession() });
  const ping = await runtime.fetch(
    new Request(`${PUBLIC}/admin/ping`, {
      method: "POST",
      headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" },
      body: JSON.stringify({ target: "   " }),
    }),
  );
  assert.equal(ping.status, 400);
  assert.equal(hits.length, 0);

  const wake: Wake = {
    dedupKey: "blank-target",
    body: {
      schemaVersion: 1,
      source: "events",
      eventType: "thread.run_settled",
      eventId: "evt-blank",
      occurredAt: WHEN,
      environmentId: ENV,
      projectId: PROJECT,
      threadId: "thread-blank",
      runId: "run-blank",
      requestId: null,
      outcome: "completed",
      kind: null,
      untrusted: true,
      notice: classifyTurn({ explicitUrls: [], registrationLink: null }),
    },
  };
  assert.equal(runtime.store.acceptWake(wake, WHEN, "   "), true);
  const synced = await runtime.fetch(
    new Request(`${PUBLIC}/admin/sync`, { method: "POST", headers: { authorization: `Bearer ${ADMIN}` } }),
  );
  assert.equal(synced.status, 200);
  assert.equal(hits.some((hit) => hit.url === DEFAULT_URL || hit.url === PAGES_URL || hit.url === ALERTS_URL), false);
  const rows = runtime.store.listWakeInbox({ targets: null, limit: 10, includeAcked: true, threadId: null });
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.deliveryStatus, "unresolved");
});

test("t3_wake_status reports fan-out and routing rules without secrets", async () => {
  const { runtime } = harness({
    config: {
      webhookUrl: DEFAULT_URL,
      webhookSecret: DEFAULT_SECRET,
      webhookTargets: {
        pages: { url: PAGES_URL, secret: PAGES_SECRET },
        alerts: { url: ALERTS_URL, secret: ALERTS_SECRET },
      },
      webhookTargetByProject: { "proj-a": "pages", "proj-b": "pages", "proj-c": "alerts" },
    },
  });
  saveUpstreamToken(runtime);
  await plant(runtime, CLIENT_A, "Solo", TOKEN_A);
  await plant(runtime, CLIENT_B, "Other", TOKEN_B);
  await plant(runtime, CLIENT_C, "Empty", TOKEN_C);
  runtime.store.setExtraChannels([
    extra({
      id: "fan",
      name: "fan-rules",
      url: FAN_URL,
      secret: FAN_SECRET,
      fanOut: true,
      projectIds: ["p1"],
      titlePrefixes: ["pre"],
      chatId: "chat-do-not-leak",
    }),
    extra({ id: "quiet", name: "quiet-bot", fanOut: false }),
    extra({ id: "projects", name: "project-bot", fanOut: false, projectIds: ["p2"] }),
    extra({ id: "titles", name: "title-bot", fanOut: true, titlePrefixes: ["alpha"] }),
    extra({ id: "pending", name: "pending-bot", secret: "", fanOut: false }),
    extra({
      id: "owned",
      name: "owned-bot",
      fanOut: true,
      projectIds: ["owned-p"],
      titlePrefixes: ["own"],
      ownerClientId: CLIENT_A,
      chatId: "owned-chat-do-not-leak",
    }),
    extra({ id: "other", name: "other-bot", fanOut: false, ownerClientId: CLIENT_B, chatId: "other-chat-do-not-leak" }),
  ]);
  const leaks = [
    DEFAULT_URL,
    DEFAULT_SECRET,
    "default-path",
    PAGES_URL,
    PAGES_SECRET,
    "pages-path",
    ALERTS_URL,
    ALERTS_SECRET,
    "alerts-path",
    FAN_URL,
    FAN_SECRET,
    "fan-path",
    "chat-do-not-leak",
    "owned-chat-do-not-leak",
    "other-chat-do-not-leak",
    "secret-for-quiet-bot",
    "secret-for-project-bot",
    "secret-for-title-bot",
    "secret-for-owned-bot",
    "secret-for-other-bot",
  ];

  const status = async (token: string, args: Record<string, unknown> = {}) => {
    const result = await call(runtime, token, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "t3_wake_status", arguments: args },
    });
    assertHidden(result.text, leaks);
    walk(result.json);
    return toolPayload(result.json);
  };
  const bots = async (token: string, args: Record<string, unknown> = {}) => {
    const payload = await status(token, args);
    assert.equal(payload.isError, false);
    assert.equal(payload.payload.ok, true);
    assert.equal(Array.isArray(payload.payload.bots), true);
    return payload.payload.bots as Array<Record<string, unknown>>;
  };

  const staticBots = await bots(PROXY);
  assert.deepEqual(
    staticBots.map((bot) => bot.name),
    ["fan-rules", "quiet-bot", "project-bot", "title-bot", "pending-bot", "owned-bot", "other-bot"],
  );
  assert.deepEqual(staticBots[0], bot("fan-rules", true, true, ["p1"], ["pre"]));
  assert.deepEqual(staticBots[1], bot("quiet-bot", true, false, [], []));
  assert.deepEqual(staticBots[2], bot("project-bot", true, false, ["p2"], []));
  assert.deepEqual(staticBots[3], bot("title-bot", true, true, [], ["alpha"]));
  assert.deepEqual(staticBots[4], bot("pending-bot", false, false, [], []));
  assert.equal(staticBots.some((item) => item.name === "default" || item.name === "pages"), false);

  const staticDefault = await bots(PROXY, { target: "default" });
  assert.deepEqual(staticDefault, [bot("default", true, false, [], [])]);
  const staticPages = await bots(PROXY, { target: "pages" });
  assert.deepEqual(staticPages, [bot("pages", true, false, ["proj-a", "proj-b"], [])]);
  const staticAlerts = await bots(PROXY, { target: "alerts" });
  assert.deepEqual(staticAlerts, [bot("alerts", true, false, ["proj-c"], [])]);

  const owned = await bots(TOKEN_A);
  assert.deepEqual(owned, [bot("owned-bot", true, true, ["owned-p"], ["own"])]);
  const oauthDefault = await status(TOKEN_A, { target: "default" });
  assert.equal(oauthDefault.isError, true);
  assert.equal(oauthDefault.payload.ok, false);
  assert.equal(oauthDefault.payload.error, "unknown target");
  assert.equal(oauthDefault.payload.bots, undefined);
  const oauthPages = await status(TOKEN_A, { target: "pages" });
  assert.equal(oauthPages.isError, true);
  assert.equal(oauthPages.payload.ok, false);
  assert.equal(oauthPages.payload.error, "unknown target");
  assert.equal(oauthPages.payload.bots, undefined);
  const foreign = await status(TOKEN_A, { target: "other-bot" });
  assert.equal(foreign.isError, true);
  assert.equal(foreign.payload.ok, false);
  assert.equal(foreign.payload.error, "channel owned by another client");

  const empty = await status(TOKEN_C);
  assert.equal(empty.isError, false);
  assert.equal(empty.payload.ok, true);
  assert.deepEqual(empty.payload.bots, []);
  assert.equal(empty.payload.ownsChannel, false);
  const defaultChannel = isRecord(empty.payload.defaultChannel) ? empty.payload.defaultChannel : {};
  assert.deepEqual(Object.keys(defaultChannel).sort(), ["configured", "host"]);
  assert.equal(defaultChannel.configured, true);
  assert.equal(defaultChannel.host, "default.example");
  assert.equal(JSON.stringify(empty.payload.nextSteps).includes("Use the default channel for this Bot"), true);
  assert.deepEqual(Object.keys(empty.payload).sort(), ["bots", "defaultChannel", "nextSteps", "ok", "ownsChannel"]);
});

function bot(
  name: string,
  configured: boolean,
  fanOut: boolean,
  projectIds: string[],
  titlePrefixes: string[],
): Record<string, unknown> {
  const hosts: Record<string, string> = {
    "fan-rules": "fan.example",
    "quiet-bot": "extra.example",
    "project-bot": "extra.example",
    "title-bot": "extra.example",
    "pending-bot": "extra.example",
    "owned-bot": "extra.example",
    "other-bot": "extra.example",
    default: "default.example",
    pages: "pages.example",
    alerts: "alerts.example",
  };
  return {
    name,
    configured,
    needsSecret: !configured,
    host: hosts[name] ?? "",
    fanOut,
    projectIds,
    titlePrefixes,
    hasProjectRules: projectIds.length > 0,
    hasTitlePrefixRules: titlePrefixes.length > 0,
    pendingWakes: 0,
    lastWakeAt: null,
    setupUrl: `${PUBLIC}/setup`,
  };
}

function walk(value: unknown): void {
  if (Array.isArray(value)) {
    for (const item of value) walk(item);
    return;
  }
  if (!isRecord(value)) return;
  for (const [key, inner] of Object.entries(value)) {
    assert.equal(["webhookUrl", "webhookSecret", "chatId", "secret", "url"].includes(key), false, key);
    walk(inner);
  }
}

test("parseCfConfig and /setup persist MCP_PROXY_REQUIRE_TARGET", async () => {
  const defaults = parseCfConfig({} as unknown as CfEnv);
  assert.equal(defaults.mcpProxyRequireTarget, false);
  const enabled = parseCfConfig({ MCP_PROXY_REQUIRE_TARGET: "true" } as unknown as CfEnv);
  assert.equal(enabled.mcpProxyRequireTarget, true);
  const disabled = parseCfConfig({ MCP_PROXY_REQUIRE_TARGET: "false" } as unknown as CfEnv);
  assert.equal(disabled.mcpProxyRequireTarget, false);

  const { runtime, hits } = harness({
    config: { mcpProxyRequireTarget: true },
    respond: threadRespond({ "after setup": "thread-setup" }),
  });
  saveUpstreamToken(runtime);
  const state = async () => {
    const response = await runtime.fetch(
      new Request(`${PUBLIC}/setup/api/state`, { headers: { authorization: `Bearer ${ADMIN}` } }),
    );
    assert.equal(response.status, 200);
    return (await response.json()) as { mcpProxyRequireTarget?: boolean };
  };
  const proxy = async (body: unknown) => {
    const response = await runtime.fetch(
      new Request(`${PUBLIC}/setup/api/proxy`, {
        method: "POST",
        headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json", origin: PUBLIC },
        body: JSON.stringify(body),
      }),
    );
    return { status: response.status, body: (await response.json()) as { error?: string; ok?: boolean } };
  };

  assert.equal((await state()).mcpProxyRequireTarget, true);
  const invalid = await proxy({ enableMcpProxy: true, requireTarget: "true" });
  assert.equal(invalid.status, 400);
  assert.deepEqual(invalid.body, { error: "requireTarget must be a boolean" });
  assert.equal((await state()).mcpProxyRequireTarget, true);

  const turnedOff = await proxy({ enableMcpProxy: true, requireTarget: false });
  assert.equal(turnedOff.status, 200);
  assert.equal(turnedOff.body.ok, true);
  assert.equal((await state()).mcpProxyRequireTarget, false);
  const loose = await call(runtime, PROXY, launchRpc(1, { title: "after setup" }));
  assert.equal(toolPayload(loose.json).isError, false);
  assert.equal(registrationTarget(runtime, "thread-setup"), null);
  assert.equal(hits.length, 1);

  const turnedOn = await proxy({ enableMcpProxy: true, requireTarget: true });
  assert.equal(turnedOn.status, 200);
  assert.equal((await state()).mcpProxyRequireTarget, true);
  const blocked = await call(runtime, PROXY, launchRpc(2, { title: "blocked" }));
  const blockedPayload = toolPayload(blocked.json);
  assert.equal(blockedPayload.isError, true);
  assert.equal(
    blockedPayload.payload.error,
    rejection("target is required for t3_thread_launch on static /mcp", ["pages", "alerts"]),
  );
  assert.equal(hits.length, 1);

  const page = await runtime.fetch(new Request(`${PUBLIC}/setup`));
  assert.equal(page.status, 200);
  const html = await page.text();
  const script = html.match(/<script>([\s\S]*)<\/script>/)?.[1] ?? "";
  assert.equal(script.length > 0, true);
  new Function(script);
  assert.equal(/\b(?:innerHTML|outerHTML|insertAdjacentHTML)\b/.test(html), false);
  assert.equal(html.includes("proxy-require-target"), true);
  assert.equal(html.includes('setAttribute("aria-describedby", "proxy-require-target-hint")'), true);
  assert.equal(html.includes('id: "proxy-require-target-hint"'), true);
  assert.equal(html.includes("requireTarget: requireTargetOn.input.checked"), true);
  assert.equal(html.includes(setupCopy.en.proxyRequireTarget), true);
  assert.equal(html.includes(setupCopy.zh.proxyRequireTarget), true);
  assert.equal(html.includes(setupCopy.en.proxyRequireTargetHint.replaceAll("<", "\\u003c")), true);
  assert.equal(html.includes(setupCopy.zh.proxyRequireTargetHint.replaceAll("<", "\\u003c")), true);
  assert.deepEqual(Object.keys(setupCopy.en), Object.keys(setupCopy.zh));
  const rendered = renderSetupHtml({ initialized: true, adminSecretConfigured: true });
  new Function(rendered.match(/<script>([\s\S]*)<\/script>/)?.[1] ?? "");
});
