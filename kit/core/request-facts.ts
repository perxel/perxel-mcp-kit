/** What the metrics row reads from one request. Nothing here changes how the request is served. */
import { CLIENT_INFO_META_KEY } from "@modelcontextprotocol/server";
import { sha256Hex } from "./caller.js";
import type { McpConfig } from "./config.js";
import type { Env } from "./env.js";
import { same } from "./machine.js";
import type { Traffic } from "./metrics.js";

/** The header that marks the operator's own calls. Its value is compared, never stored or logged. */
export const INTERNAL_KEY_HEADER = "X-Api-Key";

/**
 * "internal" when the config says all its traffic is, or when `X-Api-Key` hashes to the secret
 * `INTERNAL_KEY_SHA256`. It only labels the row: rate limits, scopes and sign-in are untouched.
 */
export async function trafficFor(config: McpConfig, env: Env, request: Request): Promise<Traffic> {
  if (config.traffic === "internal") return "internal";
  const want = typeof env.INTERNAL_KEY_SHA256 === "string" ? env.INTERNAL_KEY_SHA256.trim().toLowerCase() : "";
  const key = request.headers.get(INTERNAL_KEY_HEADER);
  if (!want || !key) return "external";
  return same(await sha256Hex(key), want) ? "internal" : "external";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** `params._meta[key]` of the first message that carries it (a body is one message or a batch). */
export function metaValue(body: unknown, key: string): unknown {
  for (const m of Array.isArray(body) ? body : [body]) {
    if (!isRecord(m) || !isRecord(m["params"]) || !isRecord(m["params"]["_meta"])) continue;
    const value = m["params"]["_meta"][key];
    if (value !== undefined) return value;
  }
  return undefined;
}

const IPV4_RE = /(?:\d{1,3}\.){3}\d{1,3}/;

/** The caller's address and credentials: an app name or version that repeats one is dropped. */
function privateValues(request: Request): string[] {
  return [
    request.headers.get("CF-Connecting-IP"),
    request.headers.get(INTERNAL_KEY_HEADER),
    request.headers.get("Authorization")?.replace(/^Bearer +/i, ""),
  ].filter((v): v is string => !!v);
}

/** Printable ASCII, `max` characters; empty when it looks like an email or repeats a private value. */
function cleanApp(value: unknown, max: number, hidden: string[]): string {
  if (typeof value !== "string" || value.includes("@") || hidden.some((h) => value.includes(h))) return "";
  return value.replace(/[^\x20-\x7e]/g, "").trim().slice(0, max);
}

/** The app that called: `clientInfo` when the request carries it, else the first `product/version` of the User-Agent. */
export function appFor(body: unknown, request: Request): { clientName: string; clientVersion: string } {
  const info = metaValue(body, CLIENT_INFO_META_KEY);
  let name: unknown;
  let version: unknown;
  if (isRecord(info) && typeof info["name"] === "string") {
    name = info["name"];
    version = info["version"];
  } else {
    const ua = request.headers.get("user-agent") ?? "";
    [, name, version] = /^\s*([^\s/()]+)(?:\/([^\s()]+))?/.exec(ua) ?? [];
  }
  const hidden = privateValues(request);
  const clientName = cleanApp(name, 40, hidden);
  return { clientName: IPV4_RE.test(clientName) ? "" : clientName, clientVersion: cleanApp(version, 20, hidden) };
}
