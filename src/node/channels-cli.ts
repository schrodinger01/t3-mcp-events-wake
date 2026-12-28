import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from "node:crypto";
import { closeSync, existsSync, fchmodSync, openSync, readFileSync, unlinkSync, writeSync } from "node:fs";
import { resolve } from "node:path";

import { isHttpsNoUserinfo, randomHex } from "../cf/auth-crypto.ts";
import { isReceiverKind, normalizeNtfyUrl, normalizeWebhookSecret, type ReceiverKind } from "../cf/channels.ts";
import {
  EXTRA_CHANNEL_NAME,
  EXTRA_CHANNELS_META,
  MAX_EXTRA_CHANNELS,
  parseExtraChannels,
  prepareExtraChannel,
  type ExtraChannel,
} from "../cf/extra-channels.ts";
import { SqlStore } from "../cf/sql-store.ts";
import { DEFAULT_SQLITE_PATH, NodeSqliteStorage } from "./sqlite.ts";

const VERSION = 1;
const MAX_INPUT_BYTES = 1024 * 1024;
const MAX_TEXT = 4096;
const DEFAULT_KEYS = ["setup:webhook_url", "setup:webhook_secret", "setup:webhook_kind", "setup:webhook_chat_id"];
const CONTEXT_KEYS = ["chatId", "conversationId", "sessionId", "replyTo"] as const;
const RULE_KEYS = ["projectIds", "titlePrefixes"] as const;
const CHANNEL_KEYS = ["id", "name", "kind", "url", "secret", "fanOut", "ownerClientId", ...CONTEXT_KEYS, ...RULE_KEYS];
const SCRYPT = { N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const AAD = Buffer.from("t3-mcp-events-wake/channels/v1");

type DefaultChannel = { kind: ReceiverKind; url: string; secret: string; chatId?: string };
type Bundle = { version: 1; defaultChannel: DefaultChannel | null; channels: ExtraChannel[] };
type Mode = "merge" | "replace";

export type ChannelsCliIo = {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  stdin: () => Promise<string>;
};

class CliError extends Error {}

function fail(message: string): never {
  throw new CliError(message);
}

const USAGE = [
  "channels export [--db <path>] [--out <file>] [--passphrase-env <NAME> | --passphrase-file <path>]",
  "channels import [--db <path>] [--stdin] [--mode merge|replace] [--dry-run] [--passphrase-env <NAME> | --passphrase-file <path>]",
].join("\n");

const COMMON_FLAGS = ["db", "passphrase-env", "passphrase-file"];
const VALUE_FLAGS: Record<string, readonly string[]> = {
  export: [...COMMON_FLAGS, "out"],
  import: [...COMMON_FLAGS, "mode"],
};
const SWITCHES: Record<string, readonly string[]> = { export: [], import: ["stdin", "dry-run"] };

type Args = { action: "export" | "import"; values: Map<string, string>; switches: Set<string> };

function parseArgs(argv: readonly string[]): Args {
  const [action, ...rest] = argv;
  if (action !== "export" && action !== "import") fail(`channels requires export or import\n${USAGE}`);
  const values = new Map<string, string>();
  const switches = new Set<string>();
  for (let index = 0; index < rest.length; index += 1) {
    const token = rest[index] ?? "";
    if (!token.startsWith("--")) fail(`unexpected argument\n${USAGE}`);
    const body = token.slice(2);
    const equals = body.indexOf("=");
    const name = equals >= 0 ? body.slice(0, equals) : body;
    if (values.has(name) || switches.has(name)) fail(`--${name} was given twice`);
    if (SWITCHES[action]?.includes(name)) {
      if (equals >= 0) fail(`--${name} takes no value`);
      switches.add(name);
      continue;
    }
    if (!VALUE_FLAGS[action]?.includes(name)) fail(`unknown flag for channels ${action}\n${USAGE}`);
    const value = equals >= 0 ? body.slice(equals + 1) : rest[++index];
    if (value === undefined || value.length === 0 || (equals < 0 && value.startsWith("--"))) fail(`--${name} needs a value`);
    values.set(name, value);
  }
  if (values.has("passphrase-env") && values.has("passphrase-file")) fail("use only one of --passphrase-env and --passphrase-file");
  return { action, values, switches };
}

function passphraseFrom(args: Args, env: NodeJS.ProcessEnv, cwd: string): string | undefined {
  const name = args.values.get("passphrase-env");
  if (name !== undefined) {
    const value = /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) ? env[name] : undefined;
    if (!value) fail("--passphrase-env must name a non-empty environment variable");
    return value;
  }
  const file = args.values.get("passphrase-file");
  if (file === undefined) return undefined;
  let text: string;
  try {
    text = readFileSync(resolve(cwd, file), "utf8");
  } catch {
    fail("could not read --passphrase-file");
  }
  const value = text.replace(/\r?\n$/, "");
  if (!value) fail("--passphrase-file is empty");
  return value;
}

function record(value: unknown, where: string, keys: readonly string[]): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) fail(`${where} must be an object`);
  const out = value as Record<string, unknown>;
  if (Object.keys(out).some((key) => !keys.includes(key))) fail(`${where} has an unknown field`);
  return out;
}

function text(value: unknown, where: string, max = MAX_TEXT): string {
  if (typeof value !== "string") fail(`${where} must be a string`);
  if (value.length > max) fail(`${where} is too long`);
  if (/[\u0000-\u001F\u007F]/.test(value)) fail(`${where} contains control characters`);
  return value;
}

function kindOf(value: unknown, where: string): ReceiverKind {
  if (!isReceiverKind(value)) fail(`${where}.kind is not a known receiver kind`);
  return value;
}

// The default channel may be partial: the other half can come from the server environment.
function defaultChannelFrom(value: unknown): DefaultChannel | null {
  if (value === null || value === undefined) return null;
  const where = "defaultChannel";
  const raw = record(value, where, ["kind", "url", "secret", "chatId"]);
  const kind = kindOf(raw.kind ?? "bearer", where);
  let url = text(raw.url ?? "", `${where}.url`).trim();
  if (url.length > 0) {
    const normalized = kind === "ntfy" ? normalizeNtfyUrl(url) : isHttpsNoUserinfo(url) ? url : undefined;
    if (!normalized) fail(`${where}.url must be https`);
    url = normalized;
  }
  const secret = normalizeWebhookSecret(text(raw.secret ?? "", `${where}.secret`));
  const chatId = raw.chatId === undefined ? "" : text(raw.chatId, `${where}.chatId`, 512).trim();
  return { kind, url, secret, ...(chatId ? { chatId } : {}) };
}

function channelFrom(value: unknown, index: number): ExtraChannel {
  const where = `channels[${index}]`;
  const raw = record(value, where, CHANNEL_KEYS);
  const name = text(raw.name, `${where}.name`, 64);
  if (!EXTRA_CHANNEL_NAME.test(name)) fail(`${where}.name is invalid`);
  const id = raw.id === undefined ? randomHex(16) : text(raw.id, `${where}.id`, 128);
  if (id.length === 0) fail(`${where}.id is empty`);
  const kind = kindOf(raw.kind, where);
  const url = text(raw.url ?? "", `${where}.url`);
  const secret = normalizeWebhookSecret(text(raw.secret ?? "", `${where}.secret`));
  const fanOut = raw.fanOut ?? false;
  if (typeof fanOut !== "boolean") fail(`${where}.fanOut must be a boolean`);
  const owner = raw.ownerClientId ?? null;
  const ownerClientId = owner === null ? null : text(owner, `${where}.ownerClientId`, 128).trim();
  if (ownerClientId === "") fail(`${where}.ownerClientId is empty`);
  if (kind === "telegram" && url.trim().length > 0) fail(`${where}.url must be empty for telegram`);

  const draft: Record<string, unknown> = { name, kind, url, fanOut };
  if (secret) draft.secret = secret;
  for (const key of CONTEXT_KEYS) {
    if (raw[key] !== undefined) draft[key] = text(raw[key], `${where}.${key}`);
  }
  for (const key of RULE_KEYS) {
    const rules = raw[key];
    if (rules === undefined) continue;
    if (!Array.isArray(rules)) fail(`${where}.${key} must be an array of strings`);
    draft[key] = rules.map((rule) => text(rule, `${where}.${key} entry`));
  }
  const prepared = prepareExtraChannel(draft, [], id, { allowPendingSecret: true });
  if (!prepared.ok) fail(`${where}: ${prepared.error}`);
  return { ...prepared.channel, ownerClientId };
}

function bundleFrom(value: unknown): Bundle {
  const raw = record(value, "bundle", ["version", "defaultChannel", "channels"]);
  if (raw.version !== VERSION) fail(`bundle.version must be ${VERSION}`);
  if (!Array.isArray(raw.channels)) fail("bundle.channels must be an array");
  if (raw.channels.length > MAX_EXTRA_CHANNELS) fail(`bundle.channels holds more than ${MAX_EXTRA_CHANNELS} channels`);
  const channels = raw.channels.map(channelFrom);
  if (new Set(channels.map((channel) => channel.name)).size !== channels.length) fail("bundle.channels has a duplicate name");
  if (new Set(channels.map((channel) => channel.id)).size !== channels.length) fail("bundle.channels has a duplicate id");
  return { version: VERSION, defaultChannel: defaultChannelFrom(raw.defaultChannel), channels };
}

function keyFrom(passphrase: string, salt: Buffer): Buffer {
  return scryptSync(passphrase, salt, 32, SCRYPT);
}

function encrypt(bundle: Bundle, passphrase: string): Record<string, unknown> {
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", keyFrom(passphrase, salt), iv);
  cipher.setAAD(AAD);
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(bundle), "utf8"), cipher.final()]);
  return {
    version: VERSION,
    encryption: "aes-256-gcm",
    kdf: "scrypt",
    salt: salt.toString("base64"),
    iv: iv.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"),
    ciphertext: ciphertext.toString("base64"),
  };
}

function bytes(value: unknown, field: string, length?: number): Buffer {
  if (typeof value !== "string" || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) fail(`encrypted bundle.${field} is invalid`);
  const out = Buffer.from(value, "base64");
  if (length !== undefined && out.length !== length) fail(`encrypted bundle.${field} is invalid`);
  return out;
}

function parseJson(input: string, what: string): unknown {
  try {
    return JSON.parse(input) as unknown;
  } catch {
    fail(`${what} is not valid JSON`);
  }
}

function decrypt(value: unknown, passphrase: string): unknown {
  const raw = record(value, "encrypted bundle", ["version", "encryption", "kdf", "salt", "iv", "tag", "ciphertext"]);
  if (raw.version !== VERSION || raw.encryption !== "aes-256-gcm" || raw.kdf !== "scrypt") fail("unsupported encrypted bundle");
  const salt = bytes(raw.salt, "salt", 16);
  const iv = bytes(raw.iv, "iv", 12);
  const tag = bytes(raw.tag, "tag", 16);
  const ciphertext = bytes(raw.ciphertext, "ciphertext");
  let plain: string;
  try {
    const decipher = createDecipheriv("aes-256-gcm", keyFrom(passphrase, salt), iv);
    decipher.setAAD(AAD);
    decipher.setAuthTag(tag);
    plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
  } catch {
    fail("could not decrypt the bundle: wrong passphrase or damaged input");
  }
  return parseJson(plain, "decrypted bundle");
}

function readBundle(input: string, passphrase: string | undefined): Bundle {
  if (input.trim().length === 0) fail("no bundle on stdin");
  const parsed = parseJson(input, "stdin");
  const encrypted = parsed !== null && typeof parsed === "object" && Object.hasOwn(parsed, "encryption");
  if (encrypted && passphrase === undefined) fail("the bundle is encrypted; pass --passphrase-env or --passphrase-file");
  if (!encrypted && passphrase !== undefined) fail("a passphrase was given but the bundle is not encrypted");
  return bundleFrom(encrypted && passphrase !== undefined ? decrypt(parsed, passphrase) : parsed);
}

function storedDefault(store: SqlStore): DefaultChannel | null {
  const saved = store.getSetupOverrides();
  const url = saved.webhookUrl ?? "";
  const secret = saved.webhookSecret ?? "";
  const chatId = saved.webhookChatId ?? "";
  if (!url && !secret && !chatId) return null;
  return { kind: saved.webhookKind ?? "bearer", url, secret, ...(chatId ? { chatId } : {}) };
}

function storedChannels(store: SqlStore): ExtraChannel[] {
  const raw = store.getMeta(EXTRA_CHANNELS_META);
  const channels = parseExtraChannels(raw);
  if (raw !== null && raw.trim().length > 0) {
    const parsed = parseJson(raw, "stored channel list");
    if (!Array.isArray(parsed) || parsed.length !== channels.length) fail("the stored channel list is damaged");
  }
  return channels;
}

function withStore<T>(path: string, fn: (store: SqlStore, sql: NodeSqliteStorage) => T): T {
  const sql = new NodeSqliteStorage(path);
  try {
    return fn(new SqlStore(sql), sql);
  } finally {
    sql.close();
  }
}

// SqlStore.transaction ignores a failed BEGIN, so the lock is taken here.
function atomically<T>(sql: NodeSqliteStorage, fn: () => T): T {
  sql.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    sql.exec("COMMIT");
    return result;
  } catch (error) {
    sql.exec("ROLLBACK");
    throw error;
  }
}

function writePrivate(path: string, body: string): void {
  let fd: number;
  try {
    fd = openSync(path, "wx", 0o600);
  } catch {
    fail("could not create --out; it must be a new file in an existing directory");
  }
  try {
    fchmodSync(fd, 0o600);
    const data = Buffer.from(body, "utf8");
    for (let offset = 0; offset < data.length; ) offset += writeSync(fd, data, offset);
    closeSync(fd);
  } catch {
    try {
      closeSync(fd);
    } catch {
      // Already closed.
    }
    unlinkSync(path);
    fail("could not write --out");
  }
}

function names(channels: readonly ExtraChannel[]): string {
  return channels.length > 0 ? channels.map((channel) => channel.name).join(", ") : "none";
}

function runExport(args: Args, db: string, passphrase: string | undefined, cwd: string, io: ChannelsCliIo): void {
  if (!existsSync(db)) fail("database not found");
  const stored = withStore(db, (store) => ({
    version: VERSION,
    defaultChannel: storedDefault(store),
    channels: storedChannels(store),
  }));
  let bundle: Bundle;
  try {
    bundle = bundleFrom(stored);
  } catch (error) {
    fail(`stored channels cannot be exported: ${error instanceof CliError ? error.message : "invalid"}`);
  }
  const body = `${JSON.stringify(passphrase === undefined ? bundle : encrypt(bundle, passphrase), null, 2)}\n`;
  const out = args.values.get("out");
  if (out === undefined) {
    io.stdout(body);
    return;
  }
  writePrivate(resolve(cwd, out), body);
  io.stderr(
    `exported default=${bundle.defaultChannel ? "yes" : "no"} channels=${bundle.channels.length} encrypted=${passphrase === undefined ? "no" : "yes"}\n`,
  );
}

function mergeChannels(existing: readonly ExtraChannel[], incoming: readonly ExtraChannel[]): ExtraChannel[] {
  const next = [...existing];
  for (const channel of incoming) {
    const at = next.findIndex((item) => item.name === channel.name);
    const previous = next[at];
    if (previous) {
      next[at] = { ...channel, id: previous.id };
      continue;
    }
    const taken = next.some((item) => item.id === channel.id);
    next.push(taken ? { ...channel, id: randomHex(16) } : channel);
  }
  if (next.length > MAX_EXTRA_CHANNELS) fail(`merging would exceed ${MAX_EXTRA_CHANNELS} channels`);
  return next;
}

function plan(existing: readonly ExtraChannel[], bundle: Bundle, mode: Mode) {
  const channels = mode === "replace" ? bundle.channels : mergeChannels(existing, bundle.channels);
  const before = new Set(existing.map((channel) => channel.name));
  const after = new Set(channels.map((channel) => channel.name));
  return {
    channels,
    added: bundle.channels.filter((channel) => !before.has(channel.name)).length,
    updated: bundle.channels.filter((channel) => before.has(channel.name)).length,
    removed: existing.filter((channel) => !after.has(channel.name)).length,
  };
}

async function runImport(args: Args, db: string, passphrase: string | undefined, io: ChannelsCliIo): Promise<void> {
  const mode = args.values.get("mode") ?? "merge";
  if (mode !== "merge" && mode !== "replace") fail("--mode must be merge or replace");
  const dryRun = args.switches.has("dry-run");
  const bundle = readBundle(await io.stdin(), passphrase);

  let result: ReturnType<typeof plan>;
  if (dryRun) {
    const read = mode === "replace" ? (store: SqlStore) => store.getExtraChannels() : storedChannels;
    result = plan(existsSync(db) ? withStore(db, read) : [], bundle, mode);
  } else {
    result = withStore(db, (store, sql) =>
      atomically(sql, () => {
        const next = plan(mode === "replace" ? store.getExtraChannels() : storedChannels(store), bundle, mode);
        store.setExtraChannels(next.channels);
        const fallback = bundle.defaultChannel;
        if (fallback || mode === "replace") store.deleteMeta(DEFAULT_KEYS);
        if (fallback) {
          store.setSetupOverrides({
            webhookKind: fallback.kind,
            webhookUrl: fallback.url,
            webhookSecret: fallback.secret,
            ...(fallback.chatId ? { webhookChatId: fallback.chatId } : {}),
          });
        }
        return next;
      }),
    );
  }
  const fallback = bundle.defaultChannel ? "set" : mode === "replace" ? "cleared" : "unchanged";
  io.stdout(
    `${dryRun ? "dry-run " : ""}import mode=${mode} default=${fallback} added=${result.added} updated=${result.updated} removed=${result.removed} total=${result.channels.length}\n` +
      `channels: ${names(bundle.channels)}\n`,
  );
}

async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) fail("pipe the bundle into stdin");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    const buffer = typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer);
    size += buffer.length;
    if (size > MAX_INPUT_BYTES) fail("stdin is larger than 1 MiB");
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

const processIo: ChannelsCliIo = {
  stdout: (value) => process.stdout.write(value),
  stderr: (value) => process.stderr.write(value),
  stdin: readStdin,
};

export async function runChannelsCli(
  argv: readonly string[],
  env: NodeJS.ProcessEnv,
  cwd: string,
  io: ChannelsCliIo = processIo,
): Promise<number> {
  if (argv.length === 0 || argv[0] === "help" || argv.includes("--help")) {
    io.stdout(`${USAGE}\n`);
    return 0;
  }
  try {
    const args = parseArgs(argv);
    const db = resolve(cwd, args.values.get("db") ?? (env.WAKE_SQLITE_PATH?.trim() || DEFAULT_SQLITE_PATH));
    const passphrase = passphraseFrom(args, env, cwd);
    if (args.action === "export") runExport(args, db, passphrase, cwd, io);
    else await runImport(args, db, passphrase, io);
    return 0;
  } catch (error) {
    io.stderr(`channels: ${error instanceof CliError ? error.message : "operation failed"}\n`);
    return 1;
  }
}
