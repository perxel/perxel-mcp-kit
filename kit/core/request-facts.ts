/** What the metrics row reads from one request. Nothing here changes how the request is served. */
import { CLIENT_INFO_META_KEY, PROTOCOL_VERSION_META_KEY } from "@modelcontextprotocol/server";
import { sha256Hex } from "./caller.js";
import type { McpConfig } from "./config.js";
import type { Env } from "./env.js";
import { same, traceIdOf } from "./machine.js";
import type { Traffic } from "./metrics.js";
import type { ToolDef } from "./tool.js";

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

/** The protocol revision from the request's `_meta`, else the `MCP-Protocol-Version` header. */
export function protocolVersionFor(body: unknown, request: Request): string {
  const value = metaValue(body, PROTOCOL_VERSION_META_KEY) ?? request.headers.get("MCP-Protocol-Version");
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : "";
}

/** The trace id: `params._meta.traceparent` (where OpenTelemetry puts it for MCP), else the HTTP header. */
export function requestTraceId(body: unknown, request: Request): string | null {
  const meta = metaValue(body, "traceparent");
  return traceIdOf(typeof meta === "string" ? meta : null) ?? traceIdOf(request.headers.get("traceparent"));
}

/** Stands for any input the tool's schema doesn't have: a caller's own key never reaches a row. */
export const UNKNOWN_INPUT = "_unknown";

const inSchema = (tool: ToolDef, name: string) => Object.hasOwn(tool.inputSchema.shape, name);

/** Names of the inputs a call sent, limited to the tool's own schema. */
export function inputNames(tool: ToolDef | undefined, args: unknown): string[] {
  if (!tool || !isRecord(args)) return [];
  return Object.keys(args).map((k) => (inSchema(tool, k) ? k : UNKNOWN_INPUT));
}

/** Names a tool gave for its own `bad_input`, limited to its schema. */
export function schemaNames(tool: ToolDef | undefined, names: string[]): string[] {
  return tool ? names.filter((n) => inSchema(tool, n)) : [];
}

/** The inputs a refused call got wrong, found by parsing the arguments with the tool's schema again. */
export async function refusedInputs(tool: ToolDef, args: unknown): Promise<string[]> {
  try {
    const parsed = await tool.inputSchema.safeParseAsync(args ?? {});
    if (parsed.success) return [];
    const failed = parsed.error.issues.map((issue) => String(issue.path[0] ?? ""));
    return [...schemaNames(tool, failed), ...inputNames(tool, args).filter((n) => n === UNKNOWN_INPUT)];
  } catch {
    return [];
  }
}

/** JSON-RPC error codes in a response body (JSON or SSE), by the id of the request they answer. */
export function rpcErrorCodes(text: string): (id: unknown) => number | undefined {
  const codes = new Map<string, number>();
  const data = text.split("\n").filter((l) => l.startsWith("data:"));
  for (const chunk of data.length > 0 ? data.map((l) => l.slice(5)) : [text]) {
    try {
      const parsed: unknown = JSON.parse(chunk);
      for (const m of Array.isArray(parsed) ? parsed : [parsed]) {
        if (!isRecord(m) || !isRecord(m["error"]) || !Number.isInteger(m["error"]["code"])) continue;
        codes.set(JSON.stringify(m["id"] ?? null), m["error"]["code"] as number);
      }
    } catch {
      // not JSON: no code
    }
  }
  // An error with a null id refuses the request as a whole.
  return (id) => codes.get(JSON.stringify(id ?? null)) ?? codes.get("null");
}
