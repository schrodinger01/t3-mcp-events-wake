---
name: design-principles
description: Durable domain invariants and engineering tradeoffs for t3-mcp-events-wake. Use before changing protocol, ingress, proxy, delivery, security, or setup behavior.
---

# Design principles

t3-mcp-events-wake is a read-only wake bridge for T3 Code MCP Events (`2026-07-28`). It reads MCP Events from T3 and POSTs a small untrusted JSON notice to a configured receiver from a Cloudflare Worker or a Node daemon. The bridge only delivers; receivers verify ground truth with `t3_thread_read`.

## Domain invariants

- **Read-only toward T3.** The daemon never merges, approves, deploys, or writes to T3. Writes exist only in opt-in routine recipes, never in the bridge, its Worker routes, or wake handling.
- **Optional `/mcp` proxy is fail-closed.** `/mcp` returns `404` until `ENABLE_MCP_PROXY` is enabled. The default deny list blocks `pull_request_merge`, `pull_request_create`, and `t3_project_delete` unless `/setup` or `MCP_PROXY_DENY_TOOLS` overrides it. `ADMIN_SECRET` is never accepted as an `/mcp` bearer. A static bearer with `MCP_PROXY_REQUIRE_TARGET` must atomically bind to one target. MCP OAuth tokens are bound to the resource they were issued for: the root `/mcp` resource and a named-target `/mcp` resource do not substitute for each other.
- **Wake JSON is untrusted.** Every wake body carries `untrusted: true` and zero tokens, secrets, or passwords. Routing fields are hints only; the receiver must call `t3_thread_read` before acting. A cloud routine cannot read the on-disk registry, so delivery and filtering must not depend on it.
- **Secret hygiene and outbound safety.** Bearer secrets travel only in `Authorization: Bearer` and are redacted from logs, `doctor`, and `status`. `registry.json` stores target names only, never URLs or secrets. OAuth token files and the Node single-instance lock are mode `0600`. Outbound webhooks never follow redirects; any 3xx response is a failed delivery. Changing an extra channel's kind or URL without a new secret clears the stored secret so a bearer is never replayed to a new host.
- **Runtime isolation and ingress truth.** The Worker dependency graph under `src/cf/` never imports `node:*`. The Worker prefers SEP-3415 `events/subscribe` and falls back to `events/poll`; Node uses `events/poll` only. When `MCP_PROXY_SECRET` is unset, `/mcp` routes accept only a resource-bound OAuth token. Node holds one instance lock and exits 2 on HTTP 401 or 403 so systemd does not loop; launchd supervision via `T3_WAKE_SUPERVISED` maps that exit to 0.
- **Auth and delivery durability.** `/setup` hashes passwords with PBKDF2-SHA256 at 100,000 iterations and locks the hash atomically in SQLite (`409` on repeat create). Session cookies are `HttpOnly; Secure; SameSite=Strict` and carry a session epoch that logout and password change bump; password change also revokes MCP OAuth grants and rotates the static proxy bearer. Dedup keys are stable (`settled:`, `input:`, `snapshot-input:`, `watch:`, `ping:`, `reauth:`) and outbox retries use bounded backoff. Cloudflare Deploy defaults work with zero prompts and no secrets on the form.

## Engineering defaults

- Shape and validate data at boundaries (`src/cf/config.ts`, `src/config.ts`) and trust the typed interior. Fail closed with a typed error rather than defaulting open.
- Fix the root cause and remove the old path in the same change. Keep Worker and Node semantics aligned without importing Node APIs into the Worker graph.
- Shared state runs one at a time: one gate slot, atomic SQLite locks, one active Node daemon lock.
- Tests prove behavior and invariants with in-process mocks and no live network. A rule that can be checked belongs in the gate or a test, not another paragraph.

## Autonomy and stop lines

Act inside these invariants. Stop and ask before pushing, opening or merging a pull request, deploying, weakening read-only or untrusted-wake behavior, accepting `ADMIN_SECRET` on `/mcp`, disabling default deny tools, or leaking secrets into wake bodies, logs, or the registry. Never hand-edit kit-managed files in `scripts/gate-core/` or `scripts/ops/`; update through `agent-ops-kit` or record a deliberate deviation.
