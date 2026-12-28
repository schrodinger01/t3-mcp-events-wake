import assert from "node:assert/strict";
import test from "node:test";

import type { CfEnv } from "../src/cf/cf-types.ts";
import { DEFAULT_MCP_PROXY_DENY_TOOLS, parseCfConfig } from "../src/cf/config.ts";
import { SqlOAuthClientProvider } from "../src/cf/oauth-sql.ts";
import { renderSetupHtml } from "../src/cf/setup-ui.ts";
import { WakeBridgeRuntime } from "../src/cf/worker-core.ts";
import { NodeSqliteStorage } from "../src/node/sqlite.ts";

const BASE = "https://wake.example";
const ADMIN = "admin-secret-value";
const PROXY = "proxy-secret-value";
const DEFAULTS = ["pull_request_merge", "pull_request_create", "t3_project_delete"];

function harness(extra: Record<string, string> = {}, sql = new NodeSqliteStorage(":memory:")) {
  const forwarded: string[] = [];
  const env = {
    T3_MCP_URL: "https://mcp.example/t3",
    PUBLIC_BASE_URL: BASE,
    ADMIN_SECRET: ADMIN,
    ENABLE_MCP_PROXY: "true",
    MCP_PROXY_SECRET: PROXY,
    ...extra,
  } as unknown as CfEnv;
  const runtime = new WakeBridgeRuntime({
    sql,
    env,
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { id?: number; params?: { name?: string } };
      forwarded.push(body.params?.name ?? "");
      return Response.json({ jsonrpc: "2.0", id: body.id, result: { content: [] } });
    },
    clock: { now: () => Date.parse("2026-11-01T00:00:00.000Z"), sleep: async () => undefined },
    sessionFactory: async () => {
      throw new Error("unexpected session");
    },
    scheduleAlarm: () => undefined,
    log: { log: () => undefined },
  });
  new SqlOAuthClientProvider(
    runtime.store,
    {
      client_name: "t3-mcp-events-wake",
      redirect_uris: [`${BASE}/oauth/callback`],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    },
    () => undefined,
  ).saveTokens({ access_token: "upstream-token", token_type: "Bearer" });

  const admin = { authorization: `Bearer ${ADMIN}`, "content-type": "application/json", origin: BASE };
  return {
    runtime,
    sql,
    async state(): Promise<string[]> {
      const response = await runtime.fetch(new Request(`${BASE}/setup/api/state`, { headers: admin }));
      assert.equal(response.status, 200);
      return ((await response.json()) as { mcpProxyDenyTools: string[] }).mcpProxyDenyTools;
    },
    async save(body: Record<string, unknown>): Promise<void> {
      const response = await runtime.fetch(
        new Request(`${BASE}/setup/api/proxy`, { method: "POST", headers: admin, body: JSON.stringify(body) }),
      );
      assert.equal(response.status, 200);
    },
    async blocked(name: string): Promise<boolean> {
      const before = forwarded.length;
      const response = await runtime.fetch(
        new Request(`${BASE}/mcp`, {
          method: "POST",
          headers: { authorization: `Bearer ${PROXY}`, "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: {} } }),
        }),
      );
      assert.equal(response.status, 200);
      const body = (await response.json()) as { error?: { code: number } };
      if (body.error?.code === -32003) {
        assert.equal(forwarded.length, before);
        return true;
      }
      assert.equal(forwarded.at(-1), name);
      return false;
    },
  };
}

test("a fresh instance denies the default tools in /setup state and on /mcp", async () => {
  assert.deepEqual([...DEFAULT_MCP_PROXY_DENY_TOOLS], DEFAULTS);
  const h = harness();
  assert.equal(h.runtime.store.getMeta("setup:mcp_proxy_deny_tools"), null);
  assert.deepEqual(await h.state(), DEFAULTS);
  for (const name of DEFAULTS) assert.equal(await h.blocked(name), true, name);
  assert.equal(await h.blocked("t3_thread_read"), false);

  await h.save({ enableMcpProxy: true });
  assert.equal(h.runtime.store.getMeta("setup:mcp_proxy_deny_tools"), null);
  assert.deepEqual(await h.state(), DEFAULTS);
});

test("Step 3 offers a checkbox for every default tool", () => {
  const html = renderSetupHtml({ initialized: true });
  assert.ok(html.includes(`var QUICK = ${JSON.stringify(DEFAULTS)};`));
});

test("a saved custom list overrides the default and survives a restart", async () => {
  const h = harness();
  await h.save({ enableMcpProxy: true, denyTools: ["custom_tool"] });
  const again = harness({}, h.sql);
  assert.deepEqual(await again.state(), ["custom_tool"]);
  assert.equal(await again.blocked("custom_tool"), true);
  for (const name of DEFAULTS) assert.equal(await again.blocked(name), false, name);
});

test("a saved empty list overrides the default and survives a restart", async () => {
  const h = harness();
  await h.save({ enableMcpProxy: true, denyTools: [] });
  assert.equal(h.runtime.store.getMeta("setup:mcp_proxy_deny_tools"), "[]");
  const again = harness({}, h.sql);
  assert.deepEqual(await again.state(), []);
  for (const name of DEFAULTS) assert.equal(await again.blocked(name), false, name);
});

test("MCP_PROXY_DENY_TOOLS replaces the default, and a saved list still wins over it", async () => {
  const h = harness({ MCP_PROXY_DENY_TOOLS: "env_tool" });
  assert.deepEqual(await h.state(), ["env_tool"]);
  assert.equal(await h.blocked("env_tool"), true);
  assert.equal(await h.blocked("pull_request_merge"), false);
  await h.save({ enableMcpProxy: true, denyTools: [] });
  assert.deepEqual(await h.state(), []);
  assert.equal(await h.blocked("env_tool"), false);
});

test("a blank MCP_PROXY_DENY_TOOLS keeps the default", () => {
  for (const value of ["", "  ", " , "]) {
    assert.deepEqual(parseCfConfig({ MCP_PROXY_DENY_TOOLS: value } as unknown as CfEnv).mcpProxyDenyTools, DEFAULTS);
  }
});
