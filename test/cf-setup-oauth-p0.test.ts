import assert from "node:assert/strict";
import test from "node:test";

import {
  IssuerMismatchError,
  OAuthError,
  ProtocolError,
  RegistrationRejectedError,
  SdkErrorCode,
  SdkHttpError,
  type OAuthClientMetadata,
} from "@modelcontextprotocol/client";

import type { CfConfig } from "../src/cf/config.ts";
import { pkceS256Challenge } from "../src/cf/mcp-oauth-server.ts";
import { openSdkSession } from "../src/cf/mcp-session.ts";
import { SqlOAuthClientProvider } from "../src/cf/oauth-sql.ts";
import { setupCopy } from "../src/cf/setup-i18n.ts";
import { renderSetupHtml } from "../src/cf/setup-ui.ts";
import { sanitizeT3Message } from "../src/cf/t3-setup-error.ts";
import { WakeBridgeRuntime, type BridgeSession, type FinishAuth, type SessionFactory } from "../src/cf/worker-core.ts";
import { NodeSqliteStorage } from "../src/node/sqlite.ts";
import { emptyRegistration } from "../src/registration-state.ts";
import { ReauthRequiredError } from "../src/session.ts";

const PUBLIC = "https://wake.example";
const T3 = "https://windows-t3.example/mcp";
const OTHER_T3 = "https://yunyoo-jp-tcvm.example/mcp";
const ADMIN = "admin-secret-value";
const ENV = "22222222-2222-4222-8222-222222222222";
const OTHER_ENV = "33333333-3333-4333-8333-333333333333";
const WHEN = "2026-12-28T00:00:00.000Z";
const ACCESS = "upstream-access-token";
const REFRESH = "upstream-refresh-token";
const HOOK_SECRET = "hook-secret-value";

const METADATA: OAuthClientMetadata = {
  client_name: "t3-mcp-events-wake",
  redirect_uris: [`${PUBLIC}/oauth/callback`],
  grant_types: ["authorization_code", "refresh_token"],
  response_types: ["code"],
  token_endpoint_auth_method: "none",
};

function config(overrides: Partial<CfConfig> = {}): CfConfig {
  return {
    t3McpUrl: T3,
    publicBaseUrl: PUBLIC,
    adminSecret: ADMIN,
    environmentId: "00000000-0000-4000-8000-000000000000",
    webhookUrl: "https://receiver.example/hooks/wake",
    webhookSecret: HOOK_SECRET,
    webhookTargets: {},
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
    enableMcpProxy: false,
    mcpProxySecret: "",
    mcpProxyDenyTools: [],
    ...overrides,
  };
}

function session(extra: Partial<BridgeSession> = {}): BridgeSession {
  return {
    listEvents: () =>
      Promise.resolve([
        { name: "thread.run_settled", delivery: ["webhook"] },
        { name: "thread.needs_input", delivery: ["webhook"] },
      ]),
    subscribe: () => Promise.resolve({ id: "sub", cursor: null, truncated: false }),
    poll: () => Promise.resolve({ events: [], cursor: "c", hasMore: false, truncated: false, nextPollMs: null }),
    readThread: () => Promise.resolve({ available: false as const }),
    listThreads: () => Promise.resolve({ available: false as const }),
    close: () => Promise.resolve(),
    ...extra,
  };
}

function runtimeWith(options: { config?: Partial<CfConfig>; sessionFactory?: SessionFactory; finishAuth?: FinishAuth } = {}) {
  return new WakeBridgeRuntime({
    sql: new NodeSqliteStorage(":memory:"),
    config: config(options.config),
    fetchImpl: async () => new Response("{}", { status: 200 }),
    clock: { now: () => Date.parse(WHEN), sleep: async () => undefined },
    sessionFactory: options.sessionFactory ?? (async () => session()),
    finishAuth: options.finishAuth ?? (async () => undefined),
  });
}

function post(path: string, body: unknown, headers: Record<string, string> = { authorization: `Bearer ${ADMIN}` }) {
  return new Request(`${PUBLIC}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: PUBLIC, ...headers },
    body: JSON.stringify(body),
  });
}

function get(path: string, accept = "application/json") {
  return new Request(`${PUBLIC}${path}`, { headers: { authorization: `Bearer ${ADMIN}`, accept } });
}

type State = {
  t3McpUrl: string;
  environmentId: string;
  environmentLabel: string;
  activeIngress: string;
  auth: { status: string };
  subscriptions: unknown[];
  t3Error: Detail | null;
};
type Detail = { stage: string; error: string; upstreamStatus?: number; upstreamCode?: string | number };

async function stateOf(runtime: WakeBridgeRuntime): Promise<State> {
  return (await (await runtime.fetch(get("/setup/api/state"))).json()) as State;
}

function provider(runtime: WakeBridgeRuntime) {
  return new SqlOAuthClientProvider(runtime.store, METADATA, () => undefined);
}

function seedAuth(runtime: WakeBridgeRuntime) {
  runtime.store.setSetupOverrides({ t3McpUrl: T3, environmentId: ENV, environmentLabel: "Windows PC" });
  const oauth = provider(runtime);
  oauth.saveTokens({ access_token: ACCESS, refresh_token: REFRESH, token_type: "Bearer" });
  oauth.saveCodeVerifier("pkce-verifier-value");
  oauth.saveResourceUrl(T3);
  runtime.store.setKv("extra", "{}");
  runtime.store.clearAuthStatus();
  runtime.store.setMeta("active_ingress", "webhook");
  runtime.store.saveSubscription({ eventType: "thread.run_settled", subscriptionId: "old-sub", secret: "s", expiresAt: null, updatedAt: WHEN });
  runtime.store.saveCursor("thread.run_settled", "old-cursor", WHEN);
}

function assertCleared(runtime: WakeBridgeRuntime) {
  assert.equal(runtime.store.getKv("oauth"), null);
  assert.equal(runtime.store.getKv("extra"), null);
  assert.equal(runtime.store.getMeta("setup:environment_id"), null);
  assert.equal(runtime.store.getMeta("setup:environment_label"), null);
  assert.equal(runtime.store.authView().status, "unknown");
  assert.equal(runtime.store.getMeta("active_ingress"), null);
  assert.deepEqual(runtime.store.listSubscriptions(), []);
  assert.equal(runtime.store.getCursor("thread.run_settled"), null);
}

test("saving the same T3 URL keeps OAuth and environment state", async () => {
  const runtime = runtimeWith();
  seedAuth(runtime);
  const before = runtime.store.getKv("oauth");
  for (const t3McpUrl of [T3, `  ${T3}/  `, "https://windows-t3.example", "https://WINDOWS-T3.example/mcp"]) {
    const response = await runtime.fetch(post("/setup/api/t3", { t3McpUrl }));
    assert.equal(response.status, 200, t3McpUrl);
    assert.equal(runtime.store.getMeta("setup:t3_mcp_url"), T3);
    assert.equal(runtime.store.getKv("oauth"), before);
    assert.equal(runtime.store.getMeta("setup:environment_id"), ENV);
    assert.equal(runtime.store.getMeta("setup:environment_label"), "Windows PC");
    assert.equal(runtime.store.authView().status, "ok");
    assert.equal(runtime.store.listSubscriptions().length, 1);
  }
});

test("changing the T3 URL clears stale OAuth and environment state", async () => {
  const runtime = runtimeWith();
  seedAuth(runtime);
  const inFlight = provider(runtime);
  const response = await runtime.fetch(post("/setup/api/t3", { t3McpUrl: OTHER_T3, autoEnrollAll: false }));
  assert.deepEqual(await response.json(), { ok: true, oauthStartUrl: "/oauth/start" });
  assertCleared(runtime);
  assert.equal(runtime.store.getMeta("setup:t3_mcp_url"), OTHER_T3);
  assert.equal(runtime.store.getMeta("setup:auto_enroll_all"), "false");
  inFlight.saveTokens({ access_token: ACCESS, token_type: "Bearer" });
  assert.equal(runtime.store.getKv("oauth"), null);

  seedAuth(runtime);
  await runtime.fetch(post("/setup/api/t3", { t3McpUrl: "https://windows-t3.example/other", environmentId: ENV }));
  assertCleared(runtime);

  seedAuth(runtime);
  await runtime.fetch(post("/setup/api/t3", { t3McpUrl: OTHER_T3, environmentId: OTHER_ENV }));
  assert.equal(runtime.store.getKv("oauth"), null);
  assert.equal(runtime.store.getMeta("setup:environment_id"), OTHER_ENV);
  assert.equal(runtime.store.getMeta("setup:environment_label"), null);
});

test("switching away from an env-configured T3 URL clears state, and an empty URL is rejected", async () => {
  const runtime = runtimeWith();
  seedAuth(runtime);
  runtime.store.deleteMeta(["setup:t3_mcp_url"]);
  const empty = await runtime.fetch(post("/setup/api/t3", { t3McpUrl: "   " }));
  assert.equal(empty.status, 400);
  assert.notEqual(runtime.store.getKv("oauth"), null);
  await runtime.fetch(post("/setup/api/t3", { t3McpUrl: OTHER_T3 }));
  assertCleared(runtime);
});

test("Step 1 reset needs setup auth and CSRF checks and clears T3 authorization", async () => {
  const runtime = runtimeWith();
  seedAuth(runtime);
  const path = "/setup/api/t3/reset";
  assert.equal((await runtime.fetch(post(path, {}, {}))).status, 401);
  assert.equal((await runtime.fetch(post(path, {}, { authorization: `Bearer ${ADMIN}`, origin: "https://evil.example" }))).status, 403);
  assert.equal((await runtime.fetch(post(path, {}, { authorization: `Bearer ${ADMIN}`, "content-type": "text/plain" }))).status, 415);
  assert.equal((await runtime.fetch(get(path))).status, 404);
  assert.notEqual(runtime.store.getKv("oauth"), null);

  const login = await runtime.fetch(post("/setup/api/login", { secret: ADMIN }, {}));
  const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
  const reset = await runtime.fetch(post(path, {}, { cookie }));
  assert.equal(reset.status, 200);
  assert.deepEqual(await reset.json(), { ok: true });
  assertCleared(runtime);
  const state = await stateOf(runtime);
  assert.equal(state.t3McpUrl, T3);
  assert.equal(state.environmentId, "");
  assert.equal(state.environmentLabel, "");
  assert.equal(state.auth.status, "unknown");
  assert.equal(state.activeIngress, "idle");
  assert.equal(state.t3Error, null);
});

test("a protected-resource mismatch on /oauth/start is reported with its stage", async () => {
  const runtime = runtimeWith({
    sessionFactory: async () => {
      throw new Error(`Protected resource ${T3} does not match expected ${OTHER_T3} (or origin) ` + ACCESS);
    },
  });
  seedAuth(runtime);
  const response = await runtime.fetch(get("/oauth/start"));
  assert.equal(response.status, 502);
  const detail = (await response.json()) as Detail;
  assert.equal(detail.stage, "oauth_discovery");
  assert.match(detail.error, /Protected resource https:\/\/windows-t3\.example\/mcp does not match expected/);
  assert.equal(detail.error.includes(ACCESS), false);
  assert.deepEqual((await stateOf(runtime)).t3Error, detail);

  const page = await runtime.fetch(get("/oauth/start", "text/html,application/xhtml+xml"));
  assert.equal(page.status, 502);
  assert.match(page.headers.get("content-type") ?? "", /text\/html/);
  const html = await page.text();
  assert.match(html, /stage: oauth_discovery/);
  assert.match(html, /href="\/setup"/);
  assert.equal(html.includes(ACCESS), false);
});

test("the real MCP client surfaces a protected-resource mismatch", async () => {
  const upstream = async (input: string | URL | Request) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.pathname.startsWith("/.well-known/oauth-protected-resource")) {
      return Response.json({ resource: OTHER_T3, authorization_servers: ["https://auth.example"] });
    }
    if (url.pathname.startsWith("/.well-known/")) {
      return Response.json({
        issuer: "https://auth.example",
        authorization_endpoint: "https://auth.example/authorize",
        token_endpoint: "https://auth.example/token",
        registration_endpoint: "https://auth.example/register",
        response_types_supported: ["code"],
        code_challenge_methods_supported: ["S256"],
      });
    }
    return new Response("", {
      status: 401,
      headers: { "www-authenticate": 'Bearer resource_metadata="https://windows-t3.example/.well-known/oauth-protected-resource/mcp"' },
    });
  };
  const runtime = runtimeWith({
    sessionFactory: (oauth, live) => openSdkSession(live ?? config(), oauth, upstream),
  });
  const response = await runtime.fetch(get("/oauth/start"));
  assert.equal(response.status, 502);
  const detail = (await response.json()) as Detail;
  assert.equal(detail.stage, "oauth_discovery");
  assert.match(detail.error, /Protected resource/);
});

test("registration and transient HTTP failures keep their upstream status", async () => {
  const rejected = runtimeWith({
    sessionFactory: async () => {
      throw new RegistrationRejectedError({
        status: 400,
        body: JSON.stringify({ error: "invalid_redirect_uri", client_secret: "dcr-secret" }),
        submittedMetadata: METADATA,
      });
    },
  });
  const dcr = (await (await rejected.fetch(get("/oauth/start"))).json()) as Detail;
  assert.equal(dcr.stage, "oauth_registration");
  assert.equal(dcr.upstreamStatus, 400);
  assert.match(dcr.error, /invalid_redirect_uri/);
  assert.equal(dcr.error.includes("dcr-secret"), false);

  const down = runtimeWith({
    sessionFactory: async () => {
      throw new Error("mcp http transient failure", {
        cause: new SdkHttpError(SdkErrorCode.EraNegotiationFailed, "down", { status: 503 }),
      });
    },
  });
  const transient = (await (await down.fetch(get("/oauth/start"))).json()) as Detail;
  assert.equal(transient.stage, "connect");
  assert.equal(transient.upstreamStatus, 503);
});

test("a rejected delivery.url after sign-in is shown on the callback and in setup state", async () => {
  let fail = true;
  const runtime = runtimeWith({
    sessionFactory: async () =>
      session({
        subscribe: (params) => {
          if (!fail) return Promise.resolve({ id: "sub", cursor: null, truncated: false });
          const delivery = params.delivery as { url: string; secret: string };
          return Promise.reject(
            new ProtocolError(-32602, `delivery.url ${delivery.url} is not allowed <b>x</b> ${delivery.secret} ${REFRESH} callback-code`),
          );
        },
      }),
    finishAuth: async (oauth) => {
      await oauth.saveTokens({ access_token: ACCESS, refresh_token: REFRESH, token_type: "Bearer" });
    },
  });
  const state = provider(runtime).state();
  const response = await runtime.fetch(new Request(`${PUBLIC}/oauth/callback?state=${state}&code=callback-code`));
  assert.equal(response.status, 502);
  const html = await response.text();
  assert.match(html, /stage: subscribe · code: -32602/);
  assert.match(html, /delivery\.url https:\/\/wake\.example\/webhook is not allowed/);
  assert.match(html, /&lt;b&gt;x&lt;\/b&gt;/);
  assert.equal(html.includes("<b>"), false);
  const signing = runtime.store.getSigningSecret() ?? "";
  assert.ok(signing.length > 0);
  for (const secret of [signing, REFRESH, "callback-code", state]) assert.equal(html.includes(secret), false);

  const stored = (await stateOf(runtime)).t3Error;
  assert.equal(stored?.stage, "subscribe");
  assert.equal(stored?.upstreamCode, -32602);
  assert.match(stored?.error ?? "", /delivery\.url/);

  const again = await runtime.fetch(get("/oauth/start"));
  assert.equal(again.status, 502);
  assert.equal(((await again.json()) as Detail).stage, "subscribe");

  fail = false;
  assert.equal((await runtime.fetch(get("/oauth/start"))).status, 200);
  assert.equal((await stateOf(runtime)).t3Error, null);
});

test("token exchange failures on /oauth/callback are readable and sanitized", async () => {
  let failure: Error = new OAuthError("invalid_grant", `grant expired for ${HOOK_SECRET}`);
  const runtime = runtimeWith({
    finishAuth: async () => {
      throw failure;
    },
  });
  const state = provider(runtime).state();
  const callback = () => runtime.fetch(new Request(`${PUBLIC}/oauth/callback?state=${state}&code=abc-code`));
  const response = await callback();
  assert.equal(response.status, 400);
  const html = await response.text();
  assert.match(html, /The sign-in request was rejected\./);
  assert.match(html, /stage: oauth_token · code: invalid_grant/);
  assert.match(html, /grant expired/);
  assert.equal(html.includes(HOOK_SECRET), false);
  assert.equal((await stateOf(runtime)).t3Error?.stage, "oauth_token");

  failure = new IssuerMismatchError("authorization_response", "https://auth.example", "https://attacker.example");
  const mismatch = await (await callback()).text();
  assert.match(mismatch, /stage: oauth_discovery/);
  assert.equal(mismatch.includes("attacker.example"), false);
});

test("T3 error text drops credentials, query strings, and stack traces", () => {
  const text = sanitizeT3Message(
    [
      "failed Bearer abc.def token=xyz123",
      '"password":"hunter2"',
      "whsec_c2VjcmV0",
      "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2ln",
      "https://user:pw@host.example/path?key=q1",
      "a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8",
      "\n    at internalFunction (/srv/app.js:1:1)",
    ].join(" "),
    [],
  );
  for (const leaked of ["abc.def", "xyz123", "hunter2", "c2VjcmV0", "eyJhbGci", "pw@", "q1", "a1b2c3d4", "internalFunction"]) {
    assert.equal(text.includes(leaked), false, leaked);
  }
  assert.equal(sanitizeT3Message("x ".repeat(1000), []).length, 400);
});

function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, opened };
}

async function resetDuring<T>(runtime: WakeBridgeRuntime, entered: Promise<void>, release: () => void, run: () => Promise<T>, path = "/setup/api/t3/reset") {
  const pending = run();
  await entered;
  const body = path === "/setup/api/t3" ? { t3McpUrl: OTHER_T3 } : {};
  assert.equal((await runtime.fetch(post(path, body))).status, 200);
  release();
  return pending;
}

function assertNothingWrittenBack(runtime: WakeBridgeRuntime) {
  assertCleared(runtime);
  assert.deepEqual(runtime.store.lastSyncView(), { lastSyncAt: null, lastSyncError: null });
  assert.equal(runtime.store.getMeta("t3_setup_error"), null);
  assert.equal(runtime.store.reauthAlertSentAt(), null);
}

test("a sync in flight during a reset does not write back subscription, cursor, or ingress", async () => {
  for (const path of ["/setup/api/t3/reset", "/setup/api/t3"]) {
    const entered = gate();
    const release = gate();
    let subscribes = 0;
    const runtime = runtimeWith({
      sessionFactory: async () =>
        session({
          subscribe: async () => {
            subscribes += 1;
            entered.open();
            await release.opened;
            return { id: "stale-sub", cursor: "stale-cursor", truncated: false };
          },
        }),
    });
    seedAuth(runtime);
    const result = await resetDuring(runtime, entered.opened, release.open, () => runtime.syncTick(), path);
    assert.equal(result.ingress, "skipped");
    assert.equal(subscribes, 1);
    assertNothingWrittenBack(runtime);
  }
});

test("a poll in flight during a reset does not write back its cursor or ingress", async () => {
  const entered = gate();
  const release = gate();
  const runtime = runtimeWith({
    config: { ingressMode: "poll" },
    sessionFactory: async () =>
      session({
        listEvents: () =>
          Promise.resolve([
            { name: "thread.run_settled", delivery: ["poll"] },
            { name: "thread.needs_input", delivery: ["poll"] },
          ]),
        poll: async () => {
          entered.open();
          await release.opened;
          return { events: [], cursor: "stale-cursor", hasMore: false, truncated: false, nextPollMs: null };
        },
      }),
  });
  seedAuth(runtime);
  runtime.store.upsertRegistration(
    emptyRegistration({ environmentId: ENV, threadId: "t1", runId: null, projectId: null, title: null, link: null, registeredAt: WHEN }),
  );
  const result = await resetDuring(runtime, entered.opened, release.open, () => runtime.syncTick());
  assert.equal(result.ingress, "skipped");
  assertNothingWrittenBack(runtime);
});

test("a reauth or upstream failure from a reset sync is not recorded", async () => {
  for (const failure of [new ReauthRequiredError(401), new Error("upstream broke")]) {
    const entered = gate();
    const release = gate();
    const runtime = runtimeWith({
      config: { reauthAlertEnabled: true },
      sessionFactory: async () =>
        session({
          listEvents: async () => {
            entered.open();
            await release.opened;
            throw failure;
          },
        }),
    });
    seedAuth(runtime);
    const response = await resetDuring(runtime, entered.opened, release.open, () => runtime.fetch(get("/oauth/start")));
    assert.equal(response.status, 502);
    assert.match(((await response.json()) as Detail).error, /reset during sign-in/);
    assertNothingWrittenBack(runtime);
  }
});

test("a reset during the reauth alert or the OAuth callback leaves the new state alone", async () => {
  const entered = gate();
  const release = gate();
  const runtime = new WakeBridgeRuntime({
    sql: new NodeSqliteStorage(":memory:"),
    config: config({ reauthAlertEnabled: true }),
    fetchImpl: async () => {
      entered.open();
      await release.opened;
      return new Response("{}", { status: 200 });
    },
    clock: { now: () => Date.parse(WHEN), sleep: async () => undefined },
    sessionFactory: async () => {
      throw new ReauthRequiredError(401);
    },
  });
  seedAuth(runtime);
  await resetDuring(runtime, entered.opened, release.open, () => runtime.syncTick());
  assertNothingWrittenBack(runtime);

  const callbackEntered = gate();
  const callbackRelease = gate();
  const callbackRuntime = runtimeWith({
    finishAuth: async () => {
      callbackEntered.open();
      await callbackRelease.opened;
    },
  });
  seedAuth(callbackRuntime);
  const state = provider(callbackRuntime).state();
  const response = await resetDuring(callbackRuntime, callbackEntered.opened, callbackRelease.open, () =>
    callbackRuntime.fetch(new Request(`${PUBLIC}/oauth/callback?state=${state}&code=abc-code`)),
  );
  assert.equal(response.status, 409);
  assertNothingWrittenBack(callbackRuntime);
});

test("T3 error text masks cookies, URL-encoded secrets, and Authorization token headers", () => {
  const cases: Array<[string, string[]]> = [
    ["upstream said Set-Cookie: sid=ab1; Path=/; HttpOnly", ["ab1"]],
    ['{"set-cookie":"sid=cd2; Path=/"}', ["cd2"]],
    ["bad request client_secret%3Dcs1%26grant_type%3Dcode", ["cs1"]],
    ["next%3Faccess_token%3Dat1%26refresh_token%3drt1%26code%3Dcc1%26state%3Dss1", ["at1", "rt1", "cc1", "ss1"]],
    ["client_secret%253Dcs2%2526x%253D1", ["cs2"]],
    ["rejected Authorization: token tk1", ["tk1"]],
    ['{"authorization":"token tk2"}', ["tk2"]],
  ];
  for (const [input, leaked] of cases) {
    const text = sanitizeT3Message(input, []);
    for (const value of leaked) assert.equal(text.includes(value), false, text);
    assert.match(text, /\[redacted\]/);
  }
  assert.match(sanitizeT3Message("client_secret%3Dcs1%26grant_type%3Dcode", []), /grant_type%3Dcode/);
});

test("the setup page renders the Step 1 reset button and T3 failure details", () => {
  const html = renderSetupHtml({ initialized: true, adminSecretConfigured: true });
  const script = html.match(/<script>([\s\S]*)<\/script>/)?.[1] ?? "";
  new Function(script);
  assert.equal(setupCopy.en.resetT3, "Reset Step 1 Authorization");
  assert.equal(setupCopy.zh.resetT3, "重置第 1 步授权");
  assert.match(html, /id: "t3-reset"/);
  assert.match(html, /api\("\/setup\/api\/t3\/reset", \{\}\)/);
  assert.match(html, /api\("\/oauth\/start"\)/);
  assert.match(html, /showT3Failure\(state\.t3Error, 0\)/);
  assert.match(html, /data\.stage/);
});

test("the consent wake secret field avoids password autofill and never echoes its value", async () => {
  const runtime = runtimeWith({ config: { enableMcpProxy: true, mcpProxySecret: "proxy-secret-value" } });
  const redirect = "https://bot.example/callback";
  const registered = await runtime.fetch(
    new Request(`${PUBLIC}/mcp-oauth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_name: "Bot", redirect_uris: [redirect] }),
    }),
  );
  const { client_id: clientId } = (await registered.json()) as { client_id: string };
  const challenge = await pkceS256Challenge("verifier-".repeat(6));
  const query = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirect,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "s1",
    scope: "mcp",
    resource: `${PUBLIC}/mcp`,
  });
  const consent = async () => (await runtime.fetch(new Request(`${PUBLIC}/mcp-oauth/authorize?${query}`))).text();
  const submit = (html: string, fields: Record<string, string>) => {
    const params = new URLSearchParams();
    for (const match of html.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g)) {
      params.set(match[1] ?? "", match[2] ?? "");
    }
    params.set("decision", "approve");
    params.set("password", ADMIN);
    for (const [key, value] of Object.entries(fields)) params.set(key, value);
    return runtime.fetch(
      new Request(`${PUBLIC}/mcp-oauth/authorize`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", origin: PUBLIC },
        body: params.toString(),
      }),
    );
  };
  const field = (html: string) => html.match(/<input id="wake-secret"[^>]*>/)?.[0] ?? "";

  const html = await consent();
  const input = field(html);
  for (const attribute of [
    'name="wake_secret"',
    'type="text"',
    'class="masked-secret"',
    'autocomplete="off"',
    'spellcheck="false"',
    'data-1p-ignore="true"',
    'data-lpignore="true"',
    'data-bwignore="true"',
    'data-form-type="other"',
    'value=""',
  ]) {
    assert.equal(input.includes(attribute), true, attribute);
  }
  assert.equal(input.includes("required"), false);
  assert.equal(html.match(/<input[^>]*type="password"/g)?.length, 1);
  assert.match(html, /\.masked-secret \{ -webkit-text-security: disc; \}/);

  const empty = await submit(html, { wake_kind: "bearer", wake_url: "", wake_secret: "", wake_chat: "" });
  assert.ok(empty.status === 200 || empty.status === 302);
  const emptyBody = empty.headers.get("location") ?? (await empty.text());
  assert.match(emptyBody, /code=/);
  assert.equal(runtime.store.getExtraChannels().length, 0);

  const secret = "consent-wake-secret";
  const invalid = await submit(await consent(), { wake_kind: "bearer", wake_url: "http://bad.example/hook", wake_secret: secret });
  const invalidHtml = await invalid.text();
  assert.match(field(invalidHtml), /value=""/);
  assert.equal(invalidHtml.includes(secret), false);

  const filled = await submit(await consent(), { wake_kind: "bearer", wake_url: "https://bot.example/hook", wake_secret: secret });
  const filledBody = filled.headers.get("location") ?? (await filled.text());
  assert.equal(filledBody.includes(secret), false);
  assert.equal(runtime.store.getExtraChannels()[0]?.secret, secret);
});
