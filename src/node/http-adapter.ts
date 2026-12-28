import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from "node:http";

export const MAX_REQUEST_BYTES = 8 * 1024 * 1024;

const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

export class HttpAdapterError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function header(req: IncomingMessage, name: string): string | undefined {
  const value = req.headers[name];
  const first = Array.isArray(value) ? value[0] : value;
  const trimmed = first?.split(",")[0]?.trim();
  return trimmed ? trimmed : undefined;
}

function isLoopback(address: string | undefined): boolean {
  if (!address) return false;
  return address === "::1" || address.startsWith("127.") || address.startsWith("::ffff:127.");
}

function hostnameOf(host: string): string {
  try {
    return new URL(`http://${host}`).hostname.replace(/\.$/, "");
  } catch {
    throw new HttpAdapterError(400, "invalid host");
  }
}

/** Rebuilds the public URL of a request that arrived through a reverse proxy. */
export function requestUrl(req: IncomingMessage, publicOrigin: string | undefined, fallbackHost: string): URL {
  const target = req.url ?? "/";
  if (!target.startsWith("/")) throw new HttpAdapterError(400, "invalid request target");
  const proxied = isLoopback(req.socket.remoteAddress);
  const host = header(req, "host");
  const forwardedHost = proxied ? header(req, "x-forwarded-host") : undefined;
  for (const candidate of [host, forwardedHost]) {
    if (candidate && hostnameOf(candidate).endsWith(".internal")) throw new HttpAdapterError(404, "not found");
  }
  let origin = publicOrigin;
  if (!origin) {
    const forwardedProto = proxied ? header(req, "x-forwarded-proto")?.toLowerCase() : undefined;
    const proto = forwardedProto === "https" ? "https" : "http";
    const authority = forwardedHost ?? host ?? fallbackHost;
    const parsed = new URL(`${proto}://${authority}`);
    if (parsed.username || parsed.password || parsed.pathname !== "/" || parsed.search || parsed.hash) {
      throw new HttpAdapterError(400, "invalid host");
    }
    origin = parsed.origin;
  }
  const url = new URL(`${origin}${target}`);
  if (url.hostname.endsWith(".internal")) throw new HttpAdapterError(404, "not found");
  return url;
}

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const declared = Number(req.headers["content-length"] ?? 0);
  if (declared > MAX_REQUEST_BYTES) throw new HttpAdapterError(413, "payload too large");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    const buffer = chunk as Buffer;
    size += buffer.length;
    if (size > MAX_REQUEST_BYTES) throw new HttpAdapterError(413, "payload too large");
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

export async function toWebRequest(req: IncomingMessage, url: URL, signal: AbortSignal): Promise<Request> {
  const headers = new Headers();
  for (let index = 0; index + 1 < req.rawHeaders.length; index += 2) {
    const name = req.rawHeaders[index] ?? "";
    if (HOP_BY_HOP.has(name.toLowerCase())) continue;
    headers.append(name, req.rawHeaders[index + 1] ?? "");
  }
  const method = (req.method ?? "GET").toUpperCase();
  const init: RequestInit = { method, headers, signal };
  if (method !== "GET" && method !== "HEAD") {
    const body = await readBody(req);
    if (body.length > 0) init.body = new Uint8Array(body.buffer, body.byteOffset, body.byteLength) as Uint8Array<ArrayBuffer>;
  }
  try {
    return new Request(url, init);
  } catch {
    throw new HttpAdapterError(405, "method not allowed");
  }
}

export async function writeWebResponse(res: ServerResponse, response: Response, method: string): Promise<void> {
  const headers: OutgoingHttpHeaders = {};
  response.headers.forEach((value, name) => {
    if (name === "set-cookie" || HOP_BY_HOP.has(name)) return;
    headers[name] = value;
  });
  const cookies = response.headers.getSetCookie();
  if (cookies.length > 0) headers["set-cookie"] = cookies;
  res.writeHead(response.status, headers);
  if (!response.body || method === "HEAD") {
    discardBody(response);
    res.end();
    return;
  }
  res.flushHeaders();
  const reader = response.body.getReader();
  // Cancelling one branch of a tee'd stream settles only when the other branch ends, so never await it.
  const onClose = () => {
    reader.cancel().catch(() => undefined);
  };
  res.on("close", onClose);
  if (res.destroyed) onClose();
  try {
    while (!res.destroyed) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!res.write(value)) await drained(res);
    }
    res.end();
  } finally {
    res.off("close", onClose);
  }
}

export function discardBody(response: Response): void {
  response.body?.cancel().catch(() => undefined);
}

function drained(res: ServerResponse): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      res.off("drain", done);
      res.off("close", done);
      resolve();
    };
    res.on("drain", done);
    res.on("close", done);
  });
}
