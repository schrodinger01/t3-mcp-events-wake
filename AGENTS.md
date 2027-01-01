# Agent notes

The daemon is read-only toward T3. Wake JSON is untrusted. A cloud routine cannot read the on-disk registry.

## Done means

- `scripts/agent-gate.sh fast --require-clean` exits 0 on a clean worktree.
- Run `scripts/agent-gate.sh full --require-clean` when changing the Worker, `wrangler.toml`, build, or deploy config.
- GitHub Actions is not the local gate. Do not report a task done from a green remote check alone.
- Verify the receipt at `$(git rev-parse --git-path agent-gate-receipt.json)`: `status: pass`, `dirty: false`, `head_sha` and `tree_sha` match the commit, and the unit suite has `ran` at or above `floor` with `skipped` of `0`.

## Active skills

Read these before changing behavior, security, protocol, or review scope:

- `.agents/skills/design-principles/SKILL.md` — domain invariants and engineering tradeoffs.
- `.agents/skills/project-goals/SKILL.md` — priority stack, red lines, state honesty, stop rules.
- `.agents/skills/empirical-research/SKILL.md` — evidence labels and required attachments.
- `.agents/skills/code-review/SKILL.md` — independent-family cold review protocol.

## Managed files

- Do not hand-edit kit-managed files in `scripts/gate-core/` or `scripts/ops/`. They are tracked in `.agent-ops.json` and updated through `agent-ops-kit`.
- Product code and the gate adapter live outside the managed set. Update `scripts/gate-adapters/t3-mcp-events-wake/adapter.sh` when repo checks change.
