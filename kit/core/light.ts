// The light path: the requests nearly every client sends (initialize, ping, notifications/initialized, tools/list,
// tools/call), answered without building an SDK server. A fresh Worker compiles far less code for its first call,
// which counts on the free plan (10 ms of CPU a request). It answers only what it can answer exactly as the SDK does;
// for anything else it returns null and the SDK serves the request. kit/testing/light.test.ts holds the two equal.
import {
  CLIENT_INFO_META_KEY,
  LATEST_PROTOCOL_VERSION,
  PROTOCOL_VERSION_META_KEY,
  SUPPORTED_PROTOCOL_VERSIONS,
} from "@modelcontextprotocol/server";
import type { McpConfig } from "./config.js";
import type { ToolDef } from "./tool.js";

type Json = Record<string, unknown>;
const isRecord = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
const METHODS = new Set(["initialize", "ping", "notifications/initialized", "tools/list", "tools/call"]);
const MAX_BODY_BYTES = 1_000_000;

/** The request's one message when the light path may take it: a 2025-era client's plain POST. Else null. */
export function lightMessage(request: Request, body: unknown): Json | null {
  if (request.method !== "POST" || !isRecord(body) || body["jsonrpc"] !== "2.0") return null;
  const h = request.headers;
  if ((h.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase() !== "application/json") return null;
  const accept = h.get("accept") ?? "";
  if (!accept.includes("application/json") || !accept.includes("text/event-stream")) return null;
  if (Number(h.get("content-length") ?? 0) > MAX_BODY_BYTES) return null;
  // The 2026 revision names the method in headers and the version in `_meta`: the SDK's.
  if (h.has("mcp-method") || h.has("mcp-name")) return null;
  const version = h.get("mcp-protocol-version");
  if (version !== null && !SUPPORTED_PROTOCOL_VERSIONS.includes(version)) return null;
  const { method, id, params } = body;
  if (typeof method !== "string" || !METHODS.has(method)) return null;
  if (method === "notifications/initialized" ? "id" in body : typeof id !== "string" && !Number.isInteger(id)) return null;
  if (params !== undefined && !isRecord(params)) return null;
  const meta = params?.["_meta"];
  if (meta !== undefined && (!isRecord(meta) || PROTOCOL_VERSION_META_KEY in meta || CLIENT_INFO_META_KEY in meta || "progressToken" in meta)) return null;
  return body;
}

export type ToolRunner = (def: ToolDef, args: never) => Promise<unknown>;
export interface LightAnswer { status: 200 | 202; text: string }

/** Made once per config, while the script starts: startup is not counted in a request's CPU time. */
export function createLight(config: McpConfig) {
  const tools = new Map(config.tools.map((t) => [t.name, t]));
  const list = JSON.stringify({
    tools: config.tools.map((t) => ({
      name: t.name,
      title: t.title,
      description: t.description,
      inputSchema: { type: "object", ...t.inputSchema["~standard"].jsonSchema.input({ target: "draft-2020-12" }) },
      annotations: { readOnlyHint: true, ...t.annotations },
    })),
  });
  // A tool with an outputSchema, and prompts, change what these answers hold: left to the SDK.
  const plainList = config.tools.length > 0 && !config.tools.some((t) => t.outputSchema);
  const plainInit = config.tools.length > 0 && !config.prompts?.length;
  const rest = JSON.stringify({
    capabilities: { tools: { listChanged: true } },
    serverInfo: { name: config.slug, version: config.version },
    ...(config.instructions ? { instructions: config.instructions } : {}),
  }).slice(1);

  const answer = (id: unknown, result: string): LightAnswer => ({
    status: 200,
    text: `event: message\ndata: {"result":${result},"jsonrpc":"2.0","id":${JSON.stringify(id)}}\n\n`,
  });

  return async function light(message: Json, run: ToolRunner): Promise<LightAnswer | null> {
    const id = message["id"], params = (message["params"] ?? {}) as Json;
    switch (message["method"]) {
      case "notifications/initialized":
        return { status: 202, text: "" };
      case "ping":
        return answer(id, "{}");
      case "tools/list":
        return plainList && params["cursor"] === undefined ? answer(id, list) : null;
      case "initialize": {
        const info = params["clientInfo"], asked = params["protocolVersion"];
        if (!plainInit || typeof asked !== "string" || !isRecord(params["capabilities"])) return null;
        if (Object.keys(params["capabilities"]).length > 0 && !plainCapabilities(params["capabilities"])) return null;
        if (!isRecord(info) || typeof info["name"] !== "string" || typeof info["version"] !== "string") return null;
        const version = SUPPORTED_PROTOCOL_VERSIONS.includes(asked) ? asked : LATEST_PROTOCOL_VERSION;
        return answer(id, `{"protocolVersion":${JSON.stringify(version)},${rest}`);
      }
      case "tools/call": {
        const def = typeof params["name"] === "string" ? tools.get(params["name"]) : undefined;
        const args = params["arguments"];
        if (!def || def.outputSchema || "task" in params || (args !== undefined && !isRecord(args))) return null;
        const input = await def.inputSchema.safeParseAsync(args ?? {});
        // Wrong input: the SDK words the error.
        if (!input.success) return null;
        return answer(id, JSON.stringify(await run(def, input.data as never)));
      }
      default:
        return null;
    }
  };
}

/** Capabilities are the client's own and do not change our answer; a value that is no object is for the SDK to refuse. */
const plainCapabilities = (c: Json) => Object.values(c).every(isRecord);

export function lightResponse(a: LightAnswer): Response {
  if (a.status === 202) return new Response(null, { status: 202 });
  return new Response(a.text, {
    status: 200,
    headers: { "content-type": "text/event-stream", "cache-control": "no-cache, no-transform", connection: "keep-alive", "x-accel-buffering": "no" },
  });
}
