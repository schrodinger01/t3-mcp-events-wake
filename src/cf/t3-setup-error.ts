import {
  AuthorizationServerMismatchError,
  InsecureTokenEndpointError,
  IssuerMismatchError,
  OAuthError,
  ProtocolError,
  RegistrationRejectedError,
} from "@modelcontextprotocol/client";

import { redact } from "../redact.ts";
import { asRecord } from "./worker-util.ts";

export type T3Stage =
  | "setup_t3"
  | "connect"
  | "oauth_discovery"
  | "oauth_registration"
  | "oauth_token"
  | "oauth_callback"
  | "environment"
  | "events_list"
  | "subscribe"
  | "poll"
  | "sync";

export type T3SetupError = {
  stage: T3Stage;
  error: string;
  upstreamStatus?: number;
  upstreamCode?: string | number;
};

const MAX_MESSAGE = 400;
const stages = new WeakMap<object, T3Stage>();

export function markT3Stage(error: unknown, stage: T3Stage): void {
  if (error !== null && typeof error === "object" && !stages.has(error)) stages.set(error, stage);
}

function chainOf(error: unknown): unknown[] {
  const chain: unknown[] = [];
  let current = error;
  while (current !== null && typeof current === "object" && chain.length < 5 && !chain.includes(current)) {
    chain.push(current);
    current = (current as { cause?: unknown }).cause;
  }
  return chain;
}

function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  const message = asRecord(error)?.message;
  return typeof message === "string" ? message : "";
}

function oauthStage(chain: unknown[], message: string): T3Stage | undefined {
  for (const item of chain) {
    if (RegistrationRejectedError.isInstance(item)) return "oauth_registration";
    if (IssuerMismatchError.isInstance(item) || AuthorizationServerMismatchError.isInstance(item)) return "oauth_discovery";
    if (InsecureTokenEndpointError.isInstance(item) || OAuthError.isInstance(item)) return "oauth_token";
  }
  if (/client registration/i.test(message)) return "oauth_registration";
  if (/protected resource|metadata|discover|issuer|authorization server|incompatible auth server/i.test(message)) {
    return "oauth_discovery";
  }
  if (/token|code verifier|authorization code/i.test(message)) return "oauth_token";
  return undefined;
}

function stageOf(error: unknown, chain: unknown[], message: string, fallback: T3Stage): T3Stage {
  const marked = error !== null && typeof error === "object" ? stages.get(error) : undefined;
  const stage = marked ?? fallback;
  if (stage === "connect" || stage === "oauth_callback") return oauthStage(chain, message) ?? stage;
  return stage;
}

function statusOf(chain: unknown[], message: string): number | undefined {
  for (const item of chain) {
    const status = (item as { status?: unknown }).status;
    if (typeof status === "number" && Number.isInteger(status) && status >= 100 && status <= 599) return status;
  }
  const match = /\b(?:HTTP|status)\s+([1-5]\d{2})\b/i.exec(message);
  return match ? Number(match[1]) : undefined;
}

function codeOf(chain: unknown[]): string | number | undefined {
  for (const item of chain) {
    if (ProtocolError.isInstance(item) && Number.isInteger(item.code)) return item.code;
    if (OAuthError.isInstance(item) && /^[a-z_]{1,64}$/.test(item.code)) return item.code;
  }
  return undefined;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function sanitizeT3Message(raw: string, secrets: readonly string[]): string {
  const ordered = [...secrets].filter((secret) => secret.length >= 4).sort((a, b) => b.length - a.length);
  const firstPart = redact(raw, ordered).slice(0, 4000).split(/\n\s+at\s/)[0] ?? "";
  let text = firstPart
    .replace(/("?\b(?:set-)?cookie"?\s*[:=]\s*)("[^"]*"|'[^']*'|[^\r\n"}]+)/gi, "$1[redacted]")
    .replace(
      /("?\b(?:proxy-)?authorization"?\s*[:=]\s*"?)(?:[A-Za-z][\w-]*\s+)?[^\s",;}]+/gi,
      "$1[redacted]",
    )
    .replace(
      /((?:^|[^A-Za-z0-9_]|%(?:25)?(?:26|3F))(?:access_token|refresh_token|id_token|client_secret|registration_access_token|code_verifier|password|passwd|secret|token|api[_-]?key|authorization|state|code)%(?:25)?3D)(?:(?!%(?:25)?26)[^\s&"',;}])+/gi,
      "$1[redacted]",
    )
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, "$1 [redacted]")
    .replace(/\bwhsec_[A-Za-z0-9+/=_-]+/g, "[redacted]")
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/g, "[redacted]")
    .replace(
      /("?\b(?:access_token|refresh_token|id_token|client_secret|registration_access_token|code_verifier|codeVerifier|password|passwd|secret|token|api[_-]?key|authorization|state|code)\b"?\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;&}]+)/gi,
      "$1[redacted]",
    )
    .replace(/[A-Za-z0-9_+=-]{32,}/g, (run) => {
      if (UUID.test(run)) return run;
      return /\d/.test(run) && /[A-Za-z]/.test(run) ? "[redacted]" : run;
    })
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (text.length > MAX_MESSAGE) text = `${text.slice(0, MAX_MESSAGE - 1)}…`;
  return text.length > 0 ? text : "upstream request failed";
}

export function describeT3Error(error: unknown, fallback: T3Stage, secrets: readonly string[]): T3SetupError {
  const chain = chainOf(error);
  let message = messageOf(error);
  for (const item of chain) {
    if (IssuerMismatchError.isInstance(item) && item.kind === "authorization_response") {
      message = "Authorization response issuer does not match the expected authorization server";
    }
  }
  const result: T3SetupError = {
    stage: stageOf(error, chain, message, fallback),
    error: sanitizeT3Message(message, secrets),
  };
  const status = statusOf(chain, message);
  if (status !== undefined) result.upstreamStatus = status;
  const code = codeOf(chain);
  if (code !== undefined) result.upstreamCode = code;
  return result;
}

export function parseT3SetupError(raw: string | null): T3SetupError | null {
  if (!raw) return null;
  try {
    const record = asRecord(JSON.parse(raw) as unknown);
    if (!record || typeof record.stage !== "string" || typeof record.error !== "string") return null;
    const result: T3SetupError = { stage: record.stage as T3Stage, error: record.error };
    if (typeof record.upstreamStatus === "number") result.upstreamStatus = record.upstreamStatus;
    if (typeof record.upstreamCode === "number" || typeof record.upstreamCode === "string") {
      result.upstreamCode = record.upstreamCode;
    }
    return result;
  } catch {
    return null;
  }
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export function t3ErrorPage(title: string, detail: T3SetupError, status: number): Response {
  const parts = [`stage: ${detail.stage}`];
  if (detail.upstreamStatus !== undefined) parts.push(`HTTP ${detail.upstreamStatus}`);
  if (detail.upstreamCode !== undefined) parts.push(`code: ${detail.upstreamCode}`);
  const body =
    `<!doctype html><meta charset="utf-8"><title>Sign-in</title>` +
    `<p>${escapeHtml(title)}</p>` +
    `<p>${escapeHtml(parts.join(" · "))}</p>` +
    `<p>${escapeHtml(detail.error)}</p>` +
    `<a href="/setup">Return to Setup</a>`;
  return new Response(body, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": "default-src 'none'; base-uri 'none'; frame-ancestors 'none'",
      "x-content-type-options": "nosniff",
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
    },
  });
}
