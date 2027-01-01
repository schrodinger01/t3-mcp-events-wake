import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export const CORE_SKILLS = ["design-principles", "project-goals", "empirical-research"] as const;

export const REQUIRED_SKILLS = [...CORE_SKILLS, "code-review"] as const;

export const SKILL_BUDGETS = {
  "design-principles": 100,
  "project-goals": 100,
  "empirical-research": 100,
  "code-review": 60,
} as const;

export const PLACEHOLDER_FILES = [
  ...REQUIRED_SKILLS.map((name) => `.agents/skills/${name}/SKILL.md`),
  "AGENTS.md",
  "scripts/agent-gate.sh",
  "scripts/gate-adapters/t3-mcp-events-wake/adapter.sh",
];

export type PlaceholderKind = "markdown" | "shell";

const PLACEHOLDER_PATTERNS: ReadonlyArray<{ label: string; pattern: RegExp }> = [
  { label: "__PROJECT__", pattern: /__PROJECT__/ },
  { label: "Replace this section", pattern: /Replace this section/ },
  { label: "Examples to replace", pattern: /Examples to replace/ },
  { label: "TODO", pattern: /\bTODO\b/ },
  { label: "TBD", pattern: /\bTBD\b/ },
  { label: "FIXME", pattern: /\bFIXME\b/ },
  { label: "your-placeholder", pattern: /<your-/i },
  { label: "placeholder-token", pattern: /<placeholder/i },
];

const MARKDOWN_ANGLE_PLACEHOLDER = /<[^>\n]+>/g;

export function countLines(text: string): number {
  if (text.length === 0) return 0;
  const normalized = text.replace(/\r\n|\r/g, "\n");
  const trimmed = normalized.endsWith("\n") ? normalized.slice(0, -1) : normalized;
  return trimmed.split("\n").length;
}

export function placeholderMatches(text: string, kind: PlaceholderKind = "markdown"): string[] {
  const found: string[] = [];
  for (const { label, pattern } of PLACEHOLDER_PATTERNS) {
    const flags = pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`;
    const matches = text.match(new RegExp(pattern.source, flags));
    if (!matches) continue;
    for (const value of matches) {
      found.push(`${label}:${value}`);
    }
  }
  if (kind === "markdown") {
    const matches = text.match(new RegExp(MARKDOWN_ANGLE_PLACEHOLDER.source, "g"));
    if (matches) {
      for (const value of matches) {
        found.push(`angle-bracket placeholder:${value}`);
      }
    }
  }
  return found;
}

export function skillBudgetViolations(entries: ReadonlyArray<{ name: string; content: string }>): string[] {
  const violations: string[] = [];
  const budgets = SKILL_BUDGETS as Record<string, number>;
  for (const { name, content } of entries) {
    const limit = budgets[name];
    if (limit === undefined) continue;
    const lines = countLines(content);
    if (lines > limit) {
      violations.push(`${name}: ${lines} lines exceeds limit ${limit}`);
    }
  }
  return violations;
}

describe("agent-ops skill set, budgets, placeholders, and manifest", () => {
  it("keeps active skills within the core set and required SKILL.md files", () => {
    const skillsRoot = path.join(ROOT, ".agents", "skills");
    assert.equal(existsSync(skillsRoot), true, ".agents/skills is missing");
    const active = readdirSync(skillsRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith(".") && entry.name !== "_archive")
      .map((entry) => entry.name)
      .sort();
    assert.ok(active.length <= 6, `active skills: ${active.join(", ")}`);
    for (const name of REQUIRED_SKILLS) {
      assert.ok(active.includes(name), `missing active skill: ${name}`);
      const skillFile = path.join(skillsRoot, name, "SKILL.md");
      assert.equal(existsSync(skillFile), true, `missing ${skillFile}`);
      assert.equal(statSync(skillFile).isFile(), true, `${skillFile} is not a file`);
    }
  });

  it("keeps each skill within its line budget", () => {
    const entries = REQUIRED_SKILLS.map((name) => ({
      name,
      content: readFileSync(path.join(ROOT, ".agents", "skills", name, "SKILL.md"), "utf8"),
    }));
    for (const { name, content } of entries) {
      assert.ok(countLines(content) > 0, `${name} is empty`);
      assert.ok(countLines(content) <= SKILL_BUDGETS[name], `${name} line budget`);
    }
    assert.deepEqual(skillBudgetViolations(entries), []);
  });

  it("rejects unresolved template placeholders in required repo files", () => {
    const offenders: string[] = [];
    for (const rel of PLACEHOLDER_FILES) {
      const abs = path.join(ROOT, rel);
      assert.equal(existsSync(abs), true, `missing ${rel}`);
      const content = readFileSync(abs, "utf8");
      const kind: PlaceholderKind = rel.endsWith(".sh") ? "shell" : "markdown";
      for (const match of placeholderMatches(content, kind)) {
        offenders.push(`${rel}: ${match}`);
      }
    }
    assert.deepEqual(offenders, []);
  });

  it("keeps the agent-ops manifest valid with existing managed files", () => {
    const manifestPath = path.join(ROOT, ".agent-ops.json");
    assert.equal(existsSync(manifestPath), true, ".agent-ops.json is missing");
    const parsed: unknown = JSON.parse(readFileSync(manifestPath, "utf8"));
    assert.notEqual(parsed, null);
    assert.equal(typeof parsed, "object");
    const manifest = parsed as {
      project?: unknown;
      stack?: unknown;
      managed_files?: unknown;
    };
    assert.equal(manifest.project, "t3-mcp-events-wake");
    assert.equal(manifest.stack, "node-ts");
    assert.equal(Array.isArray(manifest.managed_files), true);
    const managedFiles = manifest.managed_files as unknown[];
    assert.ok(managedFiles.length > 0);
    for (const entry of managedFiles) {
      assert.equal(typeof entry, "string", String(entry));
      const rel = entry as string;
      const abs = path.join(ROOT, rel);
      assert.equal(existsSync(abs), true, `managed file missing: ${rel}`);
      assert.equal(statSync(abs).isFile(), true, `managed file is not a file: ${rel}`);
    }
  });
});

describe("skill validator fail-closed behavior", () => {
  it("rejects skills over their line budgets", () => {
    const numberedLines = (count: number) =>
      `${Array.from({ length: count }, (_, index) => `line ${index + 1}`).join("\n")}\n`;
    const atCoreBudget = numberedLines(100);
    const atReviewBudget = numberedLines(60);
    const overCoreBudget = numberedLines(101);
    const overReviewBudget = numberedLines(61);

    assert.equal(countLines(atCoreBudget), 100);
    assert.equal(countLines(atReviewBudget), 60);
    assert.deepEqual(skillBudgetViolations([{ name: "design-principles", content: overCoreBudget }]), [
      "design-principles: 101 lines exceeds limit 100",
    ]);
    assert.deepEqual(skillBudgetViolations([{ name: "code-review", content: overReviewBudget }]), [
      "code-review: 61 lines exceeds limit 60",
    ]);
    assert.deepEqual(
      skillBudgetViolations([
        { name: "design-principles", content: atCoreBudget },
        { name: "project-goals", content: atCoreBudget },
        { name: "empirical-research", content: atCoreBudget },
        { name: "code-review", content: atReviewBudget },
      ]),
      [],
    );
  });

  it("rejects TODO, __PROJECT__, and angle-bracket placeholders", () => {
    const samples = [
      "TODO finish this",
      "__PROJECT__ adapter",
      "placeholder <...> here",
      "<your-project>",
      "<placeholder>",
    ];
    for (const sample of samples) {
      assert.ok(placeholderMatches(sample).length > 0, sample);
    }
    assert.deepEqual(placeholderMatches("The bridge delivers a wake with no unresolved template markers."), []);
  });

  it("rejects shell template markers without flagging valid bash syntax", () => {
    assert.ok(placeholderMatches("#!/usr/bin/env bash\n# TODO replace\n__PROJECT__\n", "shell").length > 0);
    assert.ok(placeholderMatches("echo '<your-project>'\n", "shell").length > 0);
    const validShell = [
      "#!/usr/bin/env bash",
      "set -euo pipefail",
      "read -r line < <(printf 'ok\\n')",
      "cat <<'EOF' >/dev/null",
      "ok",
      "EOF",
      'if [[ "$line" < "z" ]]; then echo "$line"; fi',
      "",
    ].join("\n");
    assert.deepEqual(placeholderMatches(validShell, "shell"), []);
  });
});
