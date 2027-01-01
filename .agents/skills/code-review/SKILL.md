---
name: code-review
description: Cold-review protocol for independent model families. Return only APPROVE or BLOCK, with an executable live repro or an exact design-principles invariant line.
---

# Code review

## Official 4-family model role matrix

- Coordinator: `antigravity / gemini-4-neon` (`high`)
- Builder: `opencode / opencode-go/deepseek-v4.1-flash` (`max`)
- Independent-family Cold Reviewers (zero history, no self-review by Builder's family):
  1. `antigravity / gemini-4-neon` (`high`)
  2. `opencode / opencode-go/muse-ember-1.1` (`max`)
  3. Optional: `acpRegistry_grok_build / grok-4.7` (`xhigh`)

The Builder's family never reviews its own work. A reviewer starts with zero conversation history and does not see the Builder's chat, memory, or reasoning trace.

## Cold packet

A reviewer receives only:

1. The task goal in 3 to 5 lines.
2. The three core skills: `design-principles`, `project-goals`, `empirical-research`.
3. The `base..head` diff and the head commit SHA.
4. The gate receipt (`agent-gate-receipt.json`) for that commit.

Do not pass the Builder's chat history. Do not summarize the implementation beyond the diff. The reviewer may read the repository at the head SHA to verify behavior.

## Verdict

Return only `APPROVE` or `BLOCK`. No essay, no scorecard, and no conditional approval.

`BLOCK` must include either:

- an executable `live repro` (exact command or input, observed output, expected invariant), or
- the exact `design-principles` invariant line plus the violating input and `file:line`.

Vague style nitpicks, formatting preferences, naming opinions, or speculative "could be cleaner" comments are not valid `BLOCK` reasons. Correctness and invariant violations only.

Two rounds at most (max 2 rounds). A second round that still lacks an executable repro or an exact invariant line stays `BLOCK` and is escalated to the Coordinator. After `APPROVE`, the Builder may commit and report the SHA and gate receipt.
