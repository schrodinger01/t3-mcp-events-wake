---
name: project-goals
description: Priority stack, quantitative red lines, state honesty, and stop rules for t3-mcp-events-wake. A local test is not production acceptance.
---

# Project goals

## Product

t3-mcp-events-wake turns T3 Code MCP Events into a wake. It runs as a Cloudflare Worker with a Durable Object or as a Node daemon (systemd, launchd, Docker), reads MCP Events `2026-07-28`, and delivers a small untrusted JSON notice to ntfy, Discord, Slack, Feishu/Lark, Telegram, a Bearer webhook, or a named target. The daemon is read-only toward T3; receivers verify state with `t3_thread_read`.

## Priority order

Earlier items outrank later items. A later feature does not buy its way past an earlier invariant.

1. **Read-only bridge, untrusted wake contract, and secret hygiene.** Never write to T3 from the bridge. Every wake carries `untrusted: true` and no tokens, secrets, or passwords. Keep bearer headers, logs, `registry.json`, OAuth token files, and setup credentials secret.
2. **Fail-closed security and proxy isolation.** `/mcp` stays `404` until `ENABLE_MCP_PROXY` is enabled, keeps the default deny list, never accepts `ADMIN_SECRET`, binds static bearers atomically when `MCP_PROXY_REQUIRE_TARGET` is on, and binds MCP OAuth tokens to their issued resource. Outbound webhooks never follow redirects and reject 3xx.
3. **Delivery durability and honest event semantics.** Dedup keys, outbox retry backoff, rate limits, retention, exit 2 on HTTP 401 or 403, and the notice taxonomy stay exact across Worker and Node. Acceptance by a receiver means stored, not completed.
4. **Runtime parity, ingress reliability, and operator UX.** Keep the Worker graph free of `node:*`, prefer SEP-3415 `events/subscribe` with `events/poll` fallback, keep Node on `events/poll` with a single-instance lock, and keep Cloudflare Deploy zero-prompt and safe by default.

## Non-goals

- The bridge is not a T3 controller. It does not merge, approve, deploy, or write to T3; writes live only in opt-in recipes outside the daemon.
- It does not call private Grok Bot APIs, does not replace `t3_thread_wait`, and does not inject text into a chat.
- It does not make wake JSON trusted or let a cloud routine read the on-disk registry.
- It does not add a fallback poll tool when MCP Events capability is absent, and it does not fall back to `events/stream`.

## Quantitative red lines

Each line fails work when broken:

- Imports of `node:*` anywhere in the Worker dependency graph under `src/cf/`: **0** (`test/agent-text-contract.test.ts`).
- Skipped, pending, or todo unit tests: **0** (`quality/limits/unit-skips.txt` is `0`). The floor in `quality/limits/unit-tests.txt` is the exact passing testcase count; the gate fails on fewer tests, any skip, failure, or error, or a missing or malformed JUnit report.
- Config-reference drift and markdown env-key drift: **0**. `docs/config-reference.generated.md` must match `renderConfigReference(root)`, and every backticked env token in markdown must be read by `src/` or allowlisted (`test/agent-text-contract.test.ts`).
- Root `AGENTS.md` length: **at most 25 lines**.
- Active skills: **at most 6**, with the three core skills at **at most 100 lines** each and `code-review` at **at most 60 lines**, and **0** unresolved placeholders (`test/skill-budget.test.ts`).
- Wake bodies containing tokens, secrets, or passwords: **0**; every wake has `untrusted: true`.
- Outbound webhook redirects followed: **0**; only HTTP 2xx is accepted.
- Default `/mcp` deny list entries: `pull_request_merge`, `pull_request_create`, `t3_project_delete`; `/mcp` stays `404` unless `ENABLE_MCP_PROXY` is enabled.
- Managed files hand-edited in `scripts/gate-core/` or `scripts/ops/`: **0**; `.agent-ops.json` lists existing managed files.

## State honesty

- Implemented in the repository is not locally verified. Locally verified is not production accepted.
- The local `fast` gate is not the `full` gate (which also bundles the Worker), and neither is production acceptance (real Cloudflare deploy, T3 OAuth, live receiver).
- Passing tests on a dirty worktree is not a clean receipt. Verify `agent-gate-receipt.json` at `$(git rev-parse --git-path agent-gate-receipt.json)` has `status: pass`, `dirty: false`, matching `head_sha` and `tree_sha`, and a unit suite `skipped` count of `0`.
- Unit tests use in-process mocks and no live network; a green local run does not prove live delivery.
- Counts in docs and reports come from live files, test output, or gate output. Update a limit in the same commit that changes the test count.

## Stop rules

Stop and ask, or refuse the change, when:

- The work would push, open or merge a pull request, deploy, force-push, or change branch protection without explicit authorization.
- The work would make the bridge write to T3, make wake JSON trusted, put a secret or token into a wake body, log, or registry, or let a cloud routine depend on the on-disk registry.
- The work would enable `/mcp` by default, remove default deny tools, accept `ADMIN_SECRET` on `/mcp`, weaken resource binding or atomic target binding, follow redirects, or accept non-2xx webhooks.
- The work would bypass setup password hashing, atomic lock, session epoch revocation, or token file and lock permissions of mode `0600`.
- The work would hand-edit `scripts/gate-core/` or `scripts/ops/`, add live network calls to default tests or the gate, or lower a quantitative red line without new evidence.
