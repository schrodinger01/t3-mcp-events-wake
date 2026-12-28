import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

const SCRIPT = fileURLToPath(new URL("../scripts/install-node-service.sh", import.meta.url));
const SENTINEL = "sentinel-secret-do-not-leak-7f3a";

type Dirs = { root: string; install: string; data: string; config: string; systemd: string };

function workspace(t: TestContext): Dirs {
  const root = mkdtempSync(join(tmpdir(), "install-node-service-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, install: join(root, "opt"), data: join(root, "data"), config: join(root, "etc"), systemd: join(root, "systemd") };
}

function dirArgs(d: Dirs): string[] {
  return ["--install-dir", d.install, "--data-dir", d.data, "--config-dir", d.config, "--systemd-dir", d.systemd];
}

function run(args: string[]) {
  const result = spawnSync("bash", [SCRIPT, ...args], { encoding: "utf8" });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr, output: result.stdout + result.stderr };
}

function git(cwd: string, ...args: string[]): string {
  const result = spawnSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.invalid", ...args], { cwd, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

/** Snapshot of every path under root with mode, size, mtime, and content hash for files. */
function snapshot(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name);
      const st = statSync(path);
      let hash = "";
      if (st.isFile()) hash = spawnSync("md5sum", [path], { encoding: "utf8" }).stdout.split(" ")[0] ?? "";
      out.push([path.slice(root.length), st.mode.toString(8), st.size, st.mtimeMs, hash].join(" "));
      if (st.isDirectory()) walk(path);
    }
  };
  walk(root);
  return out;
}

function mode(path: string): number {
  return statSync(path).mode & 0o777;
}

test("script parses with bash -n and is executable", () => {
  const result = spawnSync("bash", ["-n", SCRIPT], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(mode(SCRIPT) & 0o111, "script should be executable");
  assert.ok(readFileSync(SCRIPT, "utf8").startsWith("#!/usr/bin/env bash\n"));
});

test("--help exits 0 and documents key flags", () => {
  for (const flag of ["--help", "-h"]) {
    const result = run([flag]);
    assert.equal(result.status, 0);
    for (const documented of ["--upgrade", "--install", "--dry-run", "--help", "--backup-dir", "--install-dir"]) {
      assert.ok(result.stdout.includes(documented), flag + " should document " + documented);
    }
  }
});

test("unknown flags fail non-zero with a clear error", () => {
  const result = run(["--frobnicate"]);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /unknown option: --frobnicate/);
  const missing = run(["--install-dir"]);
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /--install-dir needs a value/);
});

test("--upgrade fails clearly when nothing is installed", (t) => {
  const d = workspace(t);
  const result = run(["--upgrade", "--dry-run", ...dirArgs(d)]);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /no install found/);
});

test("--dry-run install exits 0, changes nothing, and prints planned steps", (t) => {
  const d = workspace(t);
  const before = snapshot(d.root);
  const result = run(["--dry-run", ...dirArgs(d)]);
  assert.equal(result.status, 0, result.output);
  assert.deepEqual(snapshot(d.root), before);
  assert.match(result.stdout, /mode: install/);
  assert.match(result.stdout, /\[dry-run\] clone .* into /);
  assert.match(result.stdout, /npm ci --omit=dev/);
  assert.match(result.stdout, /systemctl enable --now/);
  assert.match(result.stdout, /healthz/);
  if (process.getuid?.() !== 0) assert.match(result.stdout, /needs root/);
});

function installedFixture(d: Dirs): { env: string; db: string } {
  mkdirSync(d.install, { recursive: true });
  git(d.install, "init", "-q", "-b", "main");
  writeFileSync(join(d.install, "package.json"), '{"name":"fixture"}\n');
  git(d.install, "add", ".");
  git(d.install, "commit", "-q", "-m", "init");
  mkdirSync(d.data, { recursive: true });
  mkdirSync(d.config, { recursive: true });
  const env = join(d.config, "server.env");
  writeFileSync(env, "HOST=127.0.0.1\nPORT=8799\nADMIN_SECRET=" + SENTINEL + "\nWAKE_SQLITE_PATH=" + join(d.data, "wake.sqlite") + "\n", { mode: 0o600 });
  const db = join(d.data, "wake.sqlite");
  const writer = new DatabaseSync(db);
  writer.exec("PRAGMA journal_mode = WAL; CREATE TABLE t (x INTEGER); INSERT INTO t VALUES (1), (2);");
  writer.close();
  return { env, db };
}

test("--dry-run upgrade exits 0, changes nothing, and never leaks server.env secrets", (t) => {
  const d = workspace(t);
  const { env, db } = installedFixture(d);
  const before = snapshot(d.root);
  const envBefore = readFileSync(env, "utf8");
  const dbBefore = readFileSync(db);
  const result = run(["--dry-run", ...dirArgs(d)]);
  assert.equal(result.status, 0, result.output);
  assert.match(result.stdout, /mode: upgrade/);
  assert.match(result.stdout, /keep existing .*server\.env \(never overwritten\)/);
  assert.match(result.stdout, /back up .*wake\.sqlite/);
  assert.match(result.stdout, /git fetch origin main/);
  assert.match(result.stdout, /http:\/\/127\.0\.0\.1:8799\/healthz/);
  assert.deepEqual(snapshot(d.root), before);
  assert.equal(readFileSync(env, "utf8"), envBefore);
  assert.deepEqual(readFileSync(db), dbBefore);
  assert.equal(existsSync(join(d.data, "backups")), false);
  assert.equal(result.output.includes(SENTINEL), false);
});

test("--backup-only writes a valid 0600 backup that includes WAL rows", (t) => {
  const d = workspace(t);
  mkdirSync(d.data, { recursive: true });
  mkdirSync(d.config, { recursive: true });
  const db = join(d.data, "wake.sqlite");
  writeFileSync(join(d.config, "server.env"), "WAKE_SQLITE_PATH=" + db + "\nADMIN_SECRET=" + SENTINEL + "\n", { mode: 0o600 });
  // Keep the writer open so committed rows stay in the WAL file.
  const writer = new DatabaseSync(db);
  writer.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; CREATE TABLE t (x INTEGER);");
  const insert = writer.prepare("INSERT INTO t VALUES (?)");
  for (let i = 1; i <= 50; i++) insert.run(i);
  assert.ok(statSync(db + "-wal").size > 0, "rows should be in the WAL");

  const result = run(["--backup-only", ...dirArgs(d)]);
  writer.close();
  assert.equal(result.status, 0, result.output);
  assert.equal(result.output.includes(SENTINEL), false);
  const backups = readdirSync(join(d.data, "backups"));
  assert.equal(backups.length, 1);
  const backup = join(d.data, "backups", backups[0] ?? "");
  assert.equal(mode(backup), 0o600);
  assert.equal(mode(join(d.data, "backups")), 0o700);
  const copy = new DatabaseSync(backup, { readOnly: true });
  try {
    assert.equal(copy.prepare("PRAGMA integrity_check").get()?.integrity_check, "ok");
    assert.equal(copy.prepare("SELECT count(*) AS n FROM t").get()?.n, 50);
  } finally {
    copy.close();
  }
});

test("dependency-change detection compares package.json and package-lock.json", (t) => {
  const d = workspace(t);
  mkdirSync(d.install, { recursive: true });
  git(d.install, "init", "-q", "-b", "main");
  writeFileSync(join(d.install, "package.json"), '{"name":"fixture"}\n');
  writeFileSync(join(d.install, "package-lock.json"), '{"lockfileVersion":3}\n');
  writeFileSync(join(d.install, "README.md"), "a\n");
  git(d.install, "add", ".");
  git(d.install, "commit", "-q", "-m", "init");
  const base = git(d.install, "rev-parse", "HEAD");
  writeFileSync(join(d.install, "README.md"), "b\n");
  git(d.install, "commit", "-q", "-am", "docs");
  const docs = git(d.install, "rev-parse", "HEAD");
  writeFileSync(join(d.install, "package-lock.json"), '{"lockfileVersion":3,"packages":{}}\n');
  git(d.install, "commit", "-q", "-am", "deps");
  const deps = git(d.install, "rev-parse", "HEAD");

  const check = (old: string, next: string) =>
    spawnSync("bash", ["-c", 'source "$1"; INSTALL_DIR="$2"; deps_need_install "$3" "$4"', "bash", SCRIPT, d.install, old, next]).status;
  assert.equal(check(base, base), 0, "missing node_modules needs npm ci");
  mkdirSync(join(d.install, "node_modules"));
  assert.equal(check(base, base), 1);
  assert.equal(check(base, docs), 1, "docs-only change skips npm ci");
  assert.equal(check(docs, deps), 0, "lockfile change needs npm ci");
});

test("server.env parsing does not execute file contents", (t) => {
  const d = workspace(t);
  mkdirSync(d.config, { recursive: true });
  const marker = join(d.root, "executed");
  const env = join(d.config, "server.env");
  writeFileSync(env, '# PORT=1\nexport PORT="8801"\nHOST=0.0.0.0\nEVIL=$(touch ' + marker + ")\n");
  const result = spawnSync(
    "bash",
    ["-c", 'source "$1"; parse_args --config-dir "$2"; resolve_health_url; printf "%s %s" "$HEALTH_URL" "$(read_env_var "$ENV_FILE" EVIL)"', "bash", SCRIPT, d.config],
    { encoding: "utf8" },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "http://127.0.0.1:8801/healthz $(touch " + marker + ")");
  assert.equal(existsSync(marker), false);
});
