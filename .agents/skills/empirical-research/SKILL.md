---
name: empirical-research
description: How to earn a claim before changing protocol, ingress, proxy, OAuth, delivery, or setup behavior. Label evidence, falsify the premise, attach the measurement.
---

# Empirical research

## Evidence

Prefer a primary artifact over a recollection. A claim is only as strong as the file, command output, test result, protocol line, or source line attached to it. Label every claim Measured, Inferred, or Guess:

- Measured: reproduced from a committed artifact, source file, or command output on this commit.
- Inferred: derived from measurements, with the derivation stated.
- Guess: unverified hypothesis; never ship it as a protocol requirement, security control, or test expectation.

Capture a desensitized sample offline before changing a parser or wire format. Use placeholder hosts and secrets (`example.invalid`, `00000000-0000-4000-8000-000000000000`) and in-process mocks. Never attach real OAuth tokens, setup passwords, webhook secrets, or redirect URLs. Default tests and the gate must not open a live network connection or call a live T3 or receiver.

## Falsify first

Before changing protocol, OAuth, proxy, delivery, or setup behavior, build the smallest repro or failing `node:test` case that can prove the premise wrong:

- Protocol and ingress: check `docs/protocol.md`, the MCP Events revision `2026-07-28` methods (`events/list`, `events/poll`, SEP-3415 `events/subscribe`), cursor and snapshot rules, and `test/node-wake-poll.test.ts` or `test/replay.test.ts` as a starting point.
- Proxy and OAuth: start from a request-level test in `test/cf-mcp-proxy.test.ts`, `test/cf-default-deny-tools.test.ts`, `test/cf-atomic-launch-target.test.ts`, `test/cf-mcp-oauth-server.test.ts`, or `test/cf-oauth-integration.test.ts`. State the method, path, headers, body, expected status, and which invariant fails.
- Delivery: reproduce the status class, retry/backoff, redaction, or dedup behavior in `test/reliability.test.ts`, `test/routing.test.ts`, or `test/agent-text-contract.test.ts`. Network errors, timeouts, HTTP 408, 429, and 5xx retry once; other statuses fail immediately; 3xx never follows.
- Setup and auth: reproduce with in-process Worker or Node tests in `test/cf-setup-flow.test.ts`, `test/cf-setup-lockout-status.test.ts`, `test/cf-setup-oauth-p0.test.ts`, or `test/auth.test.ts`. Check PBKDF2-SHA256 100,000 iterations, atomic SQLite lock and `409`, cookie flags, session epoch revocation, and token revocation on password change.

Two failures under the same premise falsify that premise. Stop, question the assumption, and report the evidence instead of layering another patch on top. Do not start with a long spec or broad refactor.

## Attachments required per claim

A protocol, ingress, proxy, OAuth, delivery, or setup claim ships with:

- the exact command, its exit code, and the raw output or receipt path (for example `npm test`, `npm run typecheck`, or `scripts/agent-gate.sh fast --require-clean`);
- the commit SHA and worktree state, so a dirty run is not presented as a clean receipt;
- the primary spec or source file (`docs/protocol.md`, `SECURITY.md`, `src/cf/config.ts`, `src/config.ts`, or the route or handler under `src/cf/` or `src/node/`);
- the specific test file and case name that proves or falsifies the behavior, plus the new test added or changed when behavior changes;
- for security claims, a request-level repro showing input, observed status or body, and the expected invariant;
- for secret-handling claims, proof that no secret appears in wake bodies, logs, `doctor`, `status`, or `registry.json`, and that bearer secrets only travel in `Authorization: Bearer`.

A numeric or performance claim ships with the command, commit or worktree state, raw result, and the bottleneck named. Do not round a measured number into a different claim.

## Reporting numbers

Report the command, the commit or worktree state, and the raw result. If a run is empty, failed, skipped, or dirty, say so instead of presenting a green summary. A local fast gate is not the full Worker bundle gate and neither is production acceptance.
