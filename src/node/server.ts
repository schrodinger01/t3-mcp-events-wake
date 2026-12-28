import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import type { CfEnv } from "../cf/cf-types.ts";
import { cfRedactionSecrets, parseCfConfig, type CfConfig } from "../cf/config.ts";
import { finishSdkAuth, openSdkSession } from "../cf/mcp-session.ts";
import { isPlaceholderUrl, WakeBridgeRuntime, type RuntimeOptions, type SyncResult } from "../cf/worker-core.ts";
import { systemClock, type Clock } from "../clock.ts";
import { createLogger, type Logger } from "../redact.ts";
import type { FetchLike } from "../webhook.ts";
import { discardBody, HttpAdapterError, requestUrl, toWebRequest, writeWebResponse } from "./http-adapter.ts";
import { SyncQueue, SyncScheduler } from "./scheduler.ts";
import { DEFAULT_SQLITE_PATH, NodeSqliteStorage } from "./sqlite.ts";

export const DEFAULT_HOST = "127.0.0.1";
export const DEFAULT_PORT = 8787;
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 10_000;

export type WakeServerOptions = {
  env: Record<string, string | undefined>;
  host?: string;
  port?: number;
  sqlitePath?: string;
  syncIntervalMs?: number;
  shutdownTimeoutMs?: number;
  clock?: Clock;
  fetchImpl?: FetchLike;
  sessionFactory?: RuntimeOptions["sessionFactory"];
  finishAuth?: RuntimeOptions["finishAuth"];
  log?: Logger;
};

export type WakeServer = {
  server: Server;
  runtime: WakeBridgeRuntime;
  scheduler: SyncScheduler;
  host: string;
  port: number;
  pendingTasks(): number;
  close(): Promise<void>;
};

class SerialWakeBridgeRuntime extends WakeBridgeRuntime {
  readonly queue = new SyncQueue(() => super.syncTick());

  override syncTick(): Promise<SyncResult> {
    return this.queue.request();
  }
}

function portFrom(value: string | undefined): number {
  if (value === undefined || value.trim() === "") return DEFAULT_PORT;
  const port = Number(value);
  if (!Number.isInteger(port) || port < 0 || port > 65_535) throw new Error("PORT must be an integer from 0 to 65535");
  return port;
}

function publicOriginOf(config: CfConfig): string | undefined {
  if (isPlaceholderUrl(config.publicBaseUrl)) return undefined;
  let url: URL;
  try {
    url = new URL(config.publicBaseUrl);
  } catch {
    throw new Error("PUBLIC_BASE_URL must be an absolute URL");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error("PUBLIC_BASE_URL must use http or https");
  if (url.hostname.endsWith(".internal")) throw new Error("PUBLIC_BASE_URL cannot use an .internal host");
  return url.origin;
}

/** Node's fetch decodes compressed bodies but keeps the encoding headers. */
function decodedFetch(fetchImpl: FetchLike): FetchLike {
  return async (input, init) => {
    const response = await fetchImpl(input, init);
    const encoding = response.headers.get("content-encoding")?.toLowerCase();
    if (!encoding || !/^(gzip|x-gzip|deflate|br|zstd)$/.test(encoding) || !response.body) return response;
    const headers = new Headers(response.headers);
    headers.delete("content-encoding");
    headers.delete("content-length");
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
  };
}

function sendError(res: ServerResponse, status: number, error: string): void {
  if (res.headersSent || res.destroyed) {
    res.destroy();
    return;
  }
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", connection: "close" });
  res.end(JSON.stringify({ error }));
}

export async function startWakeServer(options: WakeServerOptions): Promise<WakeServer> {
  const env = options.env;
  const host = options.host ?? (env.HOST?.trim() || DEFAULT_HOST);
  const port = options.port ?? portFrom(env.PORT);
  const sqlitePath = options.sqlitePath ?? (env.WAKE_SQLITE_PATH?.trim() || DEFAULT_SQLITE_PATH);
  const vars: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) if (typeof value === "string") vars[key] = value;
  const config = parseCfConfig(vars as CfEnv);
  const publicOrigin = publicOriginOf(config);
  const clock = options.clock ?? systemClock;
  const nodeFetch = globalThis.fetch.bind(globalThis);
  const log = options.log ?? createLogger(cfRedactionSecrets(config));

  const sql = new NodeSqliteStorage(sqlitePath);
  let runtime: SerialWakeBridgeRuntime;
  let scheduler: SyncScheduler;
  try {
    scheduler = new SyncScheduler({
      sql,
      clock,
      tick: () => runtime.syncTick(),
      periodicEnabled: () => config.adminSecret.length > 0 || runtime.hasBootstrapPassword(),
      ...(options.syncIntervalMs !== undefined ? { intervalMs: options.syncIntervalMs } : {}),
      log: (line) => log.log(line),
    });
    runtime = new SerialWakeBridgeRuntime({
      sql,
      config,
      fetchImpl: options.fetchImpl ?? decodedFetch(nodeFetch),
      clock,
      sessionFactory: options.sessionFactory ?? ((provider, live) => openSdkSession(live ?? config, provider, nodeFetch)),
      finishAuth: options.finishAuth ?? ((provider, params, live) => finishSdkAuth(live ?? config, provider, params, nodeFetch)),
      scheduleAlarm: (epochMs) => scheduler.scheduleAlarm(epochMs),
      log,
    });
  } catch (error) {
    sql.close();
    throw error;
  }

  const tasks = new Set<Promise<void>>();
  const track = (promise: Promise<unknown>, failure: string) => {
    const task = Promise.resolve(promise)
      .then(
        () => undefined,
        () => log.log(failure),
      )
      .finally(() => tasks.delete(task));
    tasks.add(task);
  };
  const waitUntil = (promise: Promise<unknown>) => track(promise, "background task failed");

  let fallbackHost = `${host.includes(":") ? `[${host}]` : host}:${port}`;

  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    const abort = new AbortController();
    res.on("close", () => {
      if (!res.writableFinished) abort.abort();
    });
    try {
      const url = requestUrl(req, publicOrigin, fallbackHost);
      const request = await toWebRequest(req, url, abort.signal);
      const response = await runtime.fetch(request, waitUntil);
      if (res.destroyed) {
        discardBody(response);
        return;
      }
      await writeWebResponse(res, response, request.method);
    } catch (error) {
      if (error instanceof HttpAdapterError) {
        sendError(res, error.status, error.message);
        return;
      }
      if (!abort.signal.aborted) log.log("http request failed");
      sendError(res, 500, "internal error");
    }
  };

  const server = createServer((req, res) => {
    track(handle(req, res), "http request failed");
  });

  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, host, () => {
        server.off("error", reject);
        resolve();
      });
    });
  } catch (error) {
    sql.close();
    throw error;
  }
  const bound = (server.address() as AddressInfo).port;
  fallbackHost = `${host.includes(":") ? `[${host}]` : host}:${bound}`;
  scheduler.start();

  let closing: Promise<void> | undefined;
  const close = () => {
    closing ??= (async () => {
      scheduler.stop();
      const closed = new Promise<void>((resolve) => server.close(() => resolve()));
      server.closeIdleConnections();
      const drain = async () => {
        while (tasks.size > 0) {
          await Promise.all(tasks);
          server.closeIdleConnections();
        }
        await runtime.queue.idle();
        await closed;
      };
      let timer: NodeJS.Timeout | undefined;
      const timeout = new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), options.shutdownTimeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS);
      });
      const drained = await Promise.race([drain().then(() => true), timeout]);
      clearTimeout(timer);
      if (!drained) {
        log.log("shutdown timed out; closing remaining connections");
        server.closeAllConnections();
      }
      sql.close();
    })();
    return closing;
  };

  return { server, runtime, scheduler, host, port: bound, pendingTasks: () => tasks.size, close };
}
