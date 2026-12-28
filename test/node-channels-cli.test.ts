import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import type { ExtraChannel } from "../src/cf/extra-channels.ts";
import { SqlStore } from "../src/cf/sql-store.ts";
import { runChannelsCli } from "../src/node/channels-cli.ts";
import { NodeSqliteStorage } from "../src/node/sqlite.ts";

const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const DEFAULT_SECRET = "default-secret-do-not-leak";
const BOT_SECRET = "bot-secret-do-not-leak";
const TG_SECRET = "telegram-secret-do-not-leak";
const PASSPHRASE = "passphrase-do-not-leak";
const HOOK = "https://hooks.example/bot-url-do-not-leak";
const SECRETS = [DEFAULT_SECRET, BOT_SECRET, TG_SECRET, PASSPHRASE, HOOK];

const CHANNELS: ExtraChannel[] = [
  {
    id: "id-alpha",
    name: "alpha",
    kind: "bearer",
    url: HOOK,
    secret: BOT_SECRET,
    fanOut: true,
    conversationId: "conv-1",
    sessionId: "sess-1",
    replyTo: "msg-1",
    projectIds: ["project-1"],
    titlePrefixes: ["[wake]"],
    ownerClientId: "client-1",
  },
  { id: "id-tg", name: "tg", kind: "telegram", url: "", secret: TG_SECRET, chatId: "42", fanOut: false, ownerClientId: null },
  { id: "id-pending", name: "pending", kind: "bearer", url: HOOK, secret: "", fanOut: false, ownerClientId: "client-2" },
  { id: "id-ntfy", name: "ntfy", kind: "ntfy", url: "https://ntfy.sh/topic", secret: "", fanOut: false, ownerClientId: null },
];

function workspace(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "channels-cli-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function withStore<T>(path: string, fn: (store: SqlStore) => T): T {
  const sql = new NodeSqliteStorage(path);
  try {
    return fn(new SqlStore(sql));
  } finally {
    sql.close();
  }
}

function seed(path: string, channels: ExtraChannel[] = CHANNELS): void {
  withStore(path, (store) => {
    store.setSetupOverrides({ webhookKind: "bearer", webhookUrl: HOOK, webhookSecret: DEFAULT_SECRET });
    store.setExtraChannels(channels);
  });
}

function snapshot(path: string) {
  return withStore(path, (store) => ({ saved: store.getSetupOverrides(), channels: store.getExtraChannels() }));
}

function assertNoSecrets(output: string): void {
  for (const secret of SECRETS) assert.equal(output.includes(secret), false, "secret leaked");
}

async function cli(cwd: string, argv: string[], input = "", env: NodeJS.ProcessEnv = {}) {
  let stdout = "";
  let stderr = "";
  const code = await runChannelsCli(argv, env, cwd, {
    stdout: (text) => {
      stdout += text;
    },
    stderr: (text) => {
      stderr += text;
    },
    stdin: async () => input,
  });
  assertNoSecrets(stderr);
  if (argv[0] === "import" || code !== 0) assertNoSecrets(stdout);
  return { code, stdout, stderr };
}

function spawnCli(cwd: string, argv: string[], input?: string, env: Record<string, string> = {}) {
  const result = spawnSync(process.execPath, ["--experimental-strip-types", CLI, "channels", ...argv], {
    cwd,
    input,
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "", ...env },
  });
  return { code: result.status, stdout: result.stdout, stderr: result.stderr };
}

test("plain export and stdin import restore every channel into a fresh database", (t) => {
  const dir = workspace(t);
  seed(join(dir, "data", "t3-wake.sqlite"));
  const exported = spawnCli(dir, ["export"]);
  assert.equal(exported.code, 0, exported.stderr);
  const bundle = JSON.parse(exported.stdout) as { version: number; channels: unknown[] };
  assert.equal(bundle.version, 1);
  assert.equal(bundle.channels.length, CHANNELS.length);

  const target = join(dir, "fresh", "wake.sqlite");
  const imported = spawnCli(dir, ["import", "--stdin"], exported.stdout, { WAKE_SQLITE_PATH: target });
  assert.equal(imported.code, 0, imported.stderr);
  assertNoSecrets(imported.stdout + imported.stderr);
  assert.match(imported.stdout, /mode=merge default=set added=4 updated=0 removed=0 total=4/);
  assert.match(imported.stdout, /alpha, tg, pending, ntfy/);
  assert.deepEqual(snapshot(target), snapshot(join(dir, "data", "t3-wake.sqlite")));
  assert.equal(statSync(target).mode & 0o777, 0o600);
});

test("encrypted bundles round-trip with --passphrase-env and --passphrase-file", async (t) => {
  const dir = workspace(t);
  seed(join(dir, "a.sqlite"));
  const exported = await cli(dir, ["export", "--db", "a.sqlite", "--out", "bundle.json", "--passphrase-env", "PASS"], "", {
    PASS: PASSPHRASE,
  });
  assert.equal(exported.code, 0, exported.stderr);
  assert.equal(exported.stdout, "");
  const file = join(dir, "bundle.json");
  assert.equal(statSync(file).mode & 0o777, 0o600);
  const sealed = readFileSync(file, "utf8");
  assertNoSecrets(sealed);
  assert.equal(sealed.includes("alpha"), false);

  writeFileSync(join(dir, "pass"), `${PASSPHRASE}\n`, { mode: 0o600 });
  const imported = await cli(dir, ["import", "--db=b.sqlite", "--passphrase-file", "pass"], sealed);
  assert.equal(imported.code, 0, imported.stderr);
  assert.deepEqual(snapshot(join(dir, "b.sqlite")), snapshot(join(dir, "a.sqlite")));

  const again = await cli(dir, ["export", "--db", "b.sqlite", "--passphrase-file", "pass"]);
  const back = await cli(dir, ["import", "--db", "c.sqlite", "--passphrase-env", "PASS"], again.stdout, { PASS: PASSPHRASE });
  assert.equal(back.code, 0, back.stderr);
  assert.deepEqual(snapshot(join(dir, "c.sqlite")), snapshot(join(dir, "a.sqlite")));

  const tampered = JSON.parse(sealed) as Record<string, string>;
  const bytes = Buffer.from(tampered.ciphertext ?? "", "base64");
  bytes[0] = (bytes[0] ?? 0) ^ 1;
  tampered.ciphertext = bytes.toString("base64");
  for (const [input, env, flags] of [
    [sealed, {}, []],
    [sealed, { PASS: "wrong" }, ["--passphrase-env", "PASS"]],
    [JSON.stringify(tampered), { PASS: PASSPHRASE }, ["--passphrase-env", "PASS"]],
    [JSON.stringify({ version: 1, channels: [] }), { PASS: PASSPHRASE }, ["--passphrase-env", "PASS"]],
  ] as Array<[string, NodeJS.ProcessEnv, string[]]>) {
    const rejected = await cli(dir, ["import", "--db", "d.sqlite", ...flags], input, env);
    assert.equal(rejected.code, 1);
    assert.equal(existsSync(join(dir, "d.sqlite")), false);
  }
});

test("merge upserts by name, replace swaps the set, and --dry-run writes nothing", async (t) => {
  const dir = workspace(t);
  const [alpha, tg] = CHANNELS as [ExtraChannel, ExtraChannel];
  const local: ExtraChannel = { ...alpha, id: "id-local", name: "local" };
  const target = join(dir, "t.sqlite");
  seed(target, [local, { ...alpha, id: "id-existing", secret: "old" }]);
  const before = snapshot(target);
  const input = JSON.stringify({ version: 1, defaultChannel: null, channels: [alpha, tg] });

  const dry = await cli(dir, ["import", "--db", "t.sqlite", "--dry-run"], input);
  assert.equal(dry.code, 0, dry.stderr);
  assert.match(dry.stdout, /^dry-run import mode=merge default=unchanged added=1 updated=1 removed=0 total=3/);
  assert.deepEqual(snapshot(target), before);

  const freshDry = await cli(dir, ["import", "--db", "none.sqlite", "--dry-run"], input);
  assert.equal(freshDry.code, 0);
  assert.equal(existsSync(join(dir, "none.sqlite")), false);

  const merged = await cli(dir, ["import", "--db", "t.sqlite"], input);
  assert.equal(merged.code, 0, merged.stderr);
  const afterMerge = snapshot(target);
  assert.deepEqual(afterMerge.channels, [local, { ...alpha, id: "id-existing" }, tg]);
  assert.equal(afterMerge.saved.webhookSecret, DEFAULT_SECRET);

  const replaced = await cli(dir, ["import", "--db", "t.sqlite", "--mode", "replace"], input);
  assert.equal(replaced.code, 0, replaced.stderr);
  assert.match(replaced.stdout, /mode=replace default=cleared added=0 updated=2 removed=1 total=2/);
  const afterReplace = snapshot(target);
  assert.deepEqual(afterReplace.channels, [alpha, tg]);
  assert.deepEqual(afterReplace.saved, {});
});

test("invalid payloads are rejected without partial writes or leaks", async (t) => {
  const dir = workspace(t);
  const target = join(dir, "t.sqlite");
  seed(target);
  const before = snapshot(target);
  const good = { name: "fresh", kind: "bearer", url: HOOK, secret: BOT_SECRET };
  const wrap = (channels: unknown[], extra: Record<string, unknown> = {}) => JSON.stringify({ version: 1, channels, ...extra });
  const cases = [
    "",
    `{"version":1,"channels":[{"secret":"${BOT_SECRET}"`,
    JSON.stringify({ version: 2, channels: [good] }),
    wrap([good, { ...good, name: "bad", url: `http://${BOT_SECRET}` }]),
    wrap([good, { ...good, name: "bad", kind: BOT_SECRET }]),
    wrap([good, { ...good, name: `bad name ${BOT_SECRET}` }]),
    wrap([good, { ...good, name: "bad", [BOT_SECRET]: 1 }]),
    wrap([good, { ...good, name: "bad", secret: [BOT_SECRET] }]),
    wrap([good, { ...good, name: "bad", fanOut: BOT_SECRET }]),
    wrap([good, { ...good, name: "bad", projectIds: BOT_SECRET }]),
    wrap([good, { ...good }]),
    wrap([good], { defaultChannel: { kind: "bearer", url: BOT_SECRET, secret: DEFAULT_SECRET } }),
    wrap(Array.from({ length: 17 }, (_, index) => ({ ...good, name: `c${index}` }))),
    wrap(Array.from({ length: 13 }, (_, index) => ({ ...good, name: `c${index}` })), {
      defaultChannel: { kind: "bearer", url: HOOK, secret: BOT_SECRET },
    }),
  ];
  for (const input of cases) {
    const result = await cli(dir, ["import", "--db", "t.sqlite"], input);
    assert.equal(result.code, 1, input);
    assert.equal(result.stdout, "");
    assert.deepEqual(snapshot(target), before);
  }
  const fresh = await cli(dir, ["import", "--db", "fresh.sqlite"], cases[3]);
  assert.equal(fresh.code, 1);
  assert.equal(existsSync(join(dir, "fresh.sqlite")), false);
});

test("secrets passed as arguments are refused and not echoed", async (t) => {
  const dir = workspace(t);
  seed(join(dir, "data", "t3-wake.sqlite"));
  for (const argv of [
    ["export", "--passphrase", PASSPHRASE],
    ["export", `--passphrase=${PASSPHRASE}`],
    ["export", PASSPHRASE],
    ["export", "--passphrase-env", `${PASSPHRASE}!`],
    ["export", "--passphrase-file", PASSPHRASE],
    ["import", "--mode", BOT_SECRET],
    ["import", "--stdin", BOT_SECRET],
    [BOT_SECRET],
  ]) {
    const result = await cli(dir, argv, "{}");
    assert.equal(result.code, 1, argv.join(" "));
    assertNoSecrets(result.stdout + result.stderr);
  }
  const spawned = spawnCli(dir, ["export", "--passphrase", PASSPHRASE]);
  assert.equal(spawned.code, 1);
  assertNoSecrets(spawned.stdout + spawned.stderr);
});

test("export needs an existing database and never overwrites --out", async (t) => {
  const dir = workspace(t);
  assert.equal((await cli(dir, ["export", "--db", "missing.sqlite"])).code, 1);
  assert.equal(existsSync(join(dir, "missing.sqlite")), false);
  seed(join(dir, "a.sqlite"));
  writeFileSync(join(dir, "taken"), "keep");
  assert.equal((await cli(dir, ["export", "--db", "a.sqlite", "--out", "taken"])).code, 1);
  assert.equal(readFileSync(join(dir, "taken"), "utf8"), "keep");
});

test("import works while another connection holds the database open", async (t) => {
  const dir = workspace(t);
  const path = join(dir, "live.sqlite");
  const sql = new NodeSqliteStorage(path);
  try {
    const live = new SqlStore(sql);
    const input = JSON.stringify({ version: 1, channels: [{ name: "manual", kind: "bearer", url: HOOK, secret: BOT_SECRET }] });
    const result = await cli(dir, ["import", "--db", "live.sqlite"], input);
    assert.equal(result.code, 0, result.stderr);
    const [channel] = live.getExtraChannels();
    assert.equal(channel?.name, "manual");
    assert.equal(channel?.secret, BOT_SECRET);
    assert.equal(channel?.fanOut, false);
    assert.equal(channel?.ownerClientId, null);
  } finally {
    sql.close();
  }
});
