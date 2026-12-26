/** The metrics columns added in kit 0.11.0, and what must never reach a row. */
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { sha256Hex } from "../core/caller.js";
import { defineConfig, type McpConfig } from "../core/config.js";
import type { Env } from "../core/env.js";
import { defineTool, ToolError } from "../core/tool.js";
import { createWorker } from "../core/worker.js";
import { factsText } from "./eval.js";

const searchTool = defineTool({
  name: "search_tool",
  title: "Search",
  description: "Test.",
  access: "public",
  inputSchema: z.object({ query: z.string().optional(), limit: z.number().int().max(10).optional() }),
  async execute() {
    return { data: { items: [] }, count: 0 };
  },
});

const secretTool = defineTool({
  name: "secret_tool",
  title: "Secret",
  description: "Test.",
  access: "private",
  scope: "private:read",
  inputSchema: z.object({}),
  async execute() {
    return { data: {} };
  },
});

const pickyTool = defineTool({
  name: "picky_tool",
  title: "Picky",
  description: "Test.",
  access: "public",
  inputSchema: z.object({ city: z.string().optional(), day: z.string().optional() }),
  async execute() {
    throw new ToolError("bad_input", "Unknown city", { inputs: ["city", "typed by a caller"] });
  },
});

const base = {
  slug: "example",
  name: "Example MCP",
  version: "0.1.0",
  description: "Test config.",
  scopes: { "private:read": "Read" },
  tools: [searchTool, secretTool, pickyTool],
  docs: { contact: "hello@example.com" },
};
const config = defineConfig(base);

const KEY = "test-own-traffic-key-0123456789";
const IP = "203.0.113.7";

async function envWith(overrides: Record<string, unknown> = {}) {
  const points: AnalyticsEngineDataPoint[] = [];
  const env = {
    MCP_PUBLIC_URL: "https://mcp.example.com",
    IP_HASH_SALT: "test-salt",
    INTERNAL_KEY_SHA256: await sha256Hex(KEY),
    METRICS: { writeDataPoint: (p?: AnalyticsEngineDataPoint) => void points.push(p!) },
    RATE_LIMITER: { limit: async () => ({ success: true }) },
    RATE_LIMITER_ANTHROPIC: { limit: async () => ({ success: true }) },
    ...overrides,
  } as unknown as Env;
  return { env, points };
}

interface Sent {
  env: Env;
  headers?: Record<string, string>;
  body?: unknown;
  config?: McpConfig;
}

const call = (name = "search_tool", args: unknown = {}, meta?: Record<string, unknown>) => ({
  jsonrpc: "2.0",
  id: 7,
  method: "tools/call",
  params: { name, arguments: args, ...(meta ? { _meta: meta } : {}) },
});

/** One request through the Worker; returns the response, its text and the console lines. */
async function send({ env, headers = {}, body = call(), config: cfg = config }: Sent) {
  const waited: Promise<unknown>[] = [];
  const ctx = {
    waitUntil: (p: Promise<unknown>) => void waited.push(p),
    passThroughOnException: () => {},
  } as unknown as ExecutionContext;
  const lines: string[] = [];
  const original = console.log;
  console.log = (line: unknown) => void lines.push(String(line));
  try {
    const res = await createWorker(cfg).fetch(
      new Request("https://mcp.example.com/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "CF-Connecting-IP": IP,
          ...headers,
        },
        body: JSON.stringify(body),
      }),
      env,
      ctx,
    );
    const text = await res.text();
    await Promise.all(waited);
    return { res, text, lines };
  } finally {
    console.log = original;
  }
}

/** Column N of a row, numbered as STANDARD.md does (`blob1` is `blobs[0]`). */
const blob = (p: AnalyticsEngineDataPoint, n: number) => String(p.blobs?.[n - 1] ?? "");

describe("blob11: traffic", () => {
  it("is internal for the right key, external for none or a wrong one, and never stores the key", async () => {
    const { env, points } = await envWith();
    const logs: string[] = [];
    for (const headers of [{ "X-Api-Key": KEY }, {}, { "X-Api-Key": "wrong" }]) {
      const out = await send({ env, headers: headers as Record<string, string> });
      expect(out.res.status).toBe(200);
      logs.push(...out.lines);
    }
    expect(points.map((p) => blob(p, 11))).toEqual(["internal", "external", "external"]);
    expect(JSON.stringify(points) + logs.join("\n")).not.toContain(KEY);
  });

  it("is internal for every call when the config says so, and external with no secret set", async () => {
    const own = await envWith({ INTERNAL_KEY_SHA256: undefined });
    await send({ env: own.env, config: defineConfig({ ...base, traffic: "internal" }) });
    await send({ env: own.env, headers: { "X-Api-Key": KEY } });
    expect(own.points.map((p) => blob(p, 11))).toEqual(["internal", "external"]);
  });

  it("does not skip the rate limit", async () => {
    const { env, points } = await envWith({ RATE_LIMITER: { limit: async () => ({ success: false }) } });
    const out = await send({ env, headers: { "X-Api-Key": KEY } });
    expect(out.res.status).toBe(429);
    expect(points).toHaveLength(1);
    expect(blob(points[0], 3)).toBe("rate_limited");
    expect(blob(points[0], 11)).toBe("internal");
  });

  it("does not skip a private tool's sign-in", async () => {
    const { env, points } = await envWith();
    const out = await send({ env, headers: { "X-Api-Key": KEY }, body: call("secret_tool") });
    expect(out.res.status).toBe(401);
    expect(blob(points[0], 3)).toBe("unauthorized");
    expect(blob(points[0], 11)).toBe("internal");
  });
});

describe("blob12, blob13: the calling app", () => {
  const info = (name: unknown, version: unknown) => ({ "io.modelcontextprotocol/clientInfo": { name, version } });

  async function app(sent: Omit<Sent, "env">) {
    const { env, points } = await envWith();
    await send({ env, ...sent });
    return points.length ? [blob(points[0], 12), blob(points[0], 13)] : null;
  }

  it("takes clientInfo first, then the first product/version of the User-Agent", async () => {
    const headers = { "user-agent": "some-tool/2.1 (linux) other/9" };
    expect(await app({ headers, body: call("search_tool", {}, info("Claude Code", "3.0.1")) })).toEqual(["Claude Code", "3.0.1"]);
    expect(await app({ headers })).toEqual(["some-tool", "2.1"]);
    expect(await app({ headers: { "user-agent": "node" } })).toEqual(["node", ""]);
  });

  it("caps to printable ASCII, 40 and 20 characters", async () => {
    const out = await app({ body: call("search_tool", {}, info(`é\n${"a".repeat(100)}`, "9".repeat(100))) });
    expect(out).toEqual(["a".repeat(40), "9".repeat(20)]);
  });

  it("drops an email, the caller's IP and the key", async () => {
    expect(await app({ body: call("search_tool", {}, info("me@example.com", "1@2")) })).toEqual(["", ""]);
    expect(await app({ body: call("search_tool", {}, info(`${"x".repeat(60)}@example.com`, "1")) })).toEqual(["", "1"]);
    expect(await app({ body: call("search_tool", {}, info(`app ${IP}`, IP)) })).toEqual(["", ""]);
    expect(await app({ body: call("search_tool", {}, info("app 198.51.100.9", "1")) })).toEqual(["", "1"]);
    expect(await app({ headers: { "X-Api-Key": KEY }, body: call("search_tool", {}, info(KEY, KEY)) })).toEqual(["", ""]);
    expect(await app({ headers: { "user-agent": "me@example.com/1.0" } })).toEqual(["", "1.0"]);
    expect(await app({ body: call("search_tool", {}, info(42, {})) })).not.toBeNull();
  });
});

describe("blob14, blob15: protocol version and trace id", () => {
  const TRACE = "0af7651916cd43dd8448eb211c80319c";
  const OTHER = "1bf7651916cd43dd8448eb211c80319d";
  const parent = (id: string) => `00-${id}-b7ad6b7169203331-01`;

  it("reads the version from the header, only in the date form", async () => {
    const { env, points } = await envWith();
    await send({ env, headers: { "MCP-Protocol-Version": "2025-06-18" } });
    await send({ env, headers: { "MCP-Protocol-Version": "me@example.com" } });
    expect(points.map((p) => blob(p, 14))).toEqual(["2025-06-18", ""]);
  });

  it("prefers _meta.traceparent to the header, and logs the same id", async () => {
    const { env, points } = await envWith();
    const out = await send({ env, headers: { traceparent: parent(OTHER) }, body: call("search_tool", {}, { traceparent: parent(TRACE) }) });
    expect(blob(points[0], 15)).toBe(TRACE);
    expect(out.lines.join("\n")).toContain(TRACE);
    expect(out.lines.join("\n")).not.toContain(OTHER);
    await send({ env, headers: { traceparent: parent(OTHER) } });
    await send({ env, headers: { traceparent: "me@example.com" } });
    expect(points.slice(1).map((p) => blob(p, 15))).toEqual([OTHER, ""]);
  });
});

describe("blob16, blob17, blob18: inputs and the JSON-RPC error code", () => {
  const row = async (body: unknown, headers?: Record<string, string>) => {
    const { env, points } = await envWith();
    const out = await send({ env, body, headers });
    return { points, inputs: blob(points[0], 16), wrong: blob(points[0], 17), rpc: blob(points[0], 18), status: blob(points[0], 3), text: out.text };
  };

  it("names the inputs used, sorted, never their values", async () => {
    const out = await row(call("search_tool", { query: "me@example.com", limit: 3 }));
    expect(out).toMatchObject({ status: "ok", inputs: "limit,query", wrong: "", rpc: "" });
    expect(JSON.stringify(out.points)).not.toContain("me@example.com");
  });

  it("writes a name outside the schema as _unknown", async () => {
    const out = await row(call("search_tool", { "me@example.com": 1, "203.0.113.7": 2, query: "x", ["k".repeat(500)]: 3 }));
    expect(out.inputs).toBe("_unknown,query");
    expect(JSON.stringify(out.points)).not.toMatch(/me@example|203\.0\.113|kkkk/);
  });

  it("names the inputs that failed the schema", async () => {
    const out = await row(call("search_tool", { query: 5, limit: 99, secret: "hunter2" }));
    expect(out).toMatchObject({ status: "invalid_input", inputs: "_unknown,limit,query", wrong: "_unknown,limit,query" });
    expect(JSON.stringify(out.points)).not.toContain("hunter2");
  });

  it("names the inputs a tool refused itself, from its schema only", async () => {
    const out = await row(call("picky_tool", { city: "Atlantis", day: "today" }));
    expect(out).toMatchObject({ status: "invalid_input", inputs: "city,day", wrong: "city" });
  });

  it("records the JSON-RPC error code of an unknown tool and of a rate limit", async () => {
    const out = await row(call("no_such_tool", { query: "x" }));
    expect(out).toMatchObject({ status: "error", inputs: "", rpc: "-32602" });
    const limited = await envWith({ RATE_LIMITER: { limit: async () => ({ success: false }) } });
    await send({ env: limited.env, body: call("search_tool", { query: "x" }) });
    expect([blob(limited.points[0], 16), blob(limited.points[0], 18)]).toEqual(["query", "-32000"]);
  });
});

describe("METRICS_DETAIL", () => {
  it("basic leaves blob12 to blob18 empty and keeps blob11", async () => {
    const sent = {
      headers: { "X-Api-Key": KEY, "user-agent": "some-tool/1", "MCP-Protocol-Version": "2025-06-18", traceparent: `00-${"a".repeat(32)}-${"b".repeat(16)}-01` },
      body: call("search_tool", { query: 5 }),
    };
    const full = await envWith();
    await send({ env: full.env, ...sent });
    expect([12, 13, 14, 15, 16, 17].map((n) => blob(full.points[0], n)).every(Boolean)).toBe(true);
    const basic = await envWith({ METRICS_DETAIL: "basic" });
    await send({ env: basic.env, ...sent });
    expect(basic.points[0].blobs).toHaveLength(18);
    expect(basic.points[0].blobs?.slice(11)).toEqual(["", "", "", "", "", "", ""]);
    expect(blob(basic.points[0], 11)).toBe("internal");
    expect(blob(basic.points[0], 2)).toBe("search_tool");
  });
});

describe("a result is sent once", () => {
  const plain = defineTool({
    name: "plain_tool",
    title: "Plain",
    description: "Test.",
    access: "public",
    inputSchema: z.object({}),
    async execute() {
      return { data: { city: "Huế" } };
    },
  });
  const typed = defineTool({ ...plain, name: "typed_tool", outputSchema: z.object({ city: z.string() }) });
  const cfg = defineConfig({ ...base, tools: [plain, typed] });

  async function result(name: string) {
    const { env } = await envWith();
    const { text } = await send({ env, config: cfg, body: call(name) });
    const line = text.split("\n").find((l) => l.startsWith("data:"));
    return (JSON.parse(line ? line.slice(5) : text) as { result: Record<string, unknown> }).result;
  }

  it("as text only, unless the tool declares an outputSchema", async () => {
    const once = await result("plain_tool");
    expect(once["content"]).toEqual([{ type: "text", text: '{"city":"Huế"}' }]);
    expect(once).not.toHaveProperty("structuredContent");
    const both = await result("typed_tool");
    expect(both["structuredContent"]).toEqual({ city: "Huế" });
    expect(both["content"]).toEqual([{ type: "text", text: '{"city":"Huế"}' }]);
  });

  it("and an eval fact still matches the text", () => {
    expect(factsText({ content: [{ type: "text", text: '{"city":"Huế"}' }] })).toContain('"city":"Huế"');
  });
});

describe("nothing private reaches a row or a log line", () => {
  const EMAIL = "someone@example.com";
  const SECRET = "typed-secret-value";
  const TOKEN = "bearer-token-value-123456";
  const headers = {
    "user-agent": `${EMAIL}/${IP}`,
    "X-Api-Key": KEY,
    "MCP-Protocol-Version": SECRET,
    traceparent: SECRET,
    "x-custom": SECRET,
    cookie: `session=${SECRET}`,
  };
  const meta = { "io.modelcontextprotocol/clientInfo": { name: EMAIL, version: TOKEN }, traceparent: SECRET };
  const args = { query: SECRET, limit: EMAIL, [EMAIL]: IP, [SECRET]: SECRET };

  it("on a served call, a refusal, a 401, a 429 and a tool list read", async () => {
    const open = await envWith();
    const logs: string[] = [];
    const run = async (sent: Omit<Sent, "env">, env = open.env) => logs.push(...(await send({ env, ...sent })).lines);
    await run({ headers, body: call("search_tool", { query: SECRET }, meta) });
    await run({ headers, body: call("search_tool", args, meta) });
    await run({ headers, body: call("secret_tool", args, meta) });
    await run({ headers: { ...headers, Authorization: `Bearer ${TOKEN}` }, body: call("search_tool", args, meta) });
    await run({ headers, body: { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} } });
    const limited = await envWith({ RATE_LIMITER: { limit: async () => ({ success: false }) } });
    await run({ headers, body: call("search_tool", args, meta) }, limited.env);

    const points = [...open.points, ...limited.points];
    expect(points.length).toBeGreaterThanOrEqual(5);
    for (const point of points) expect(point.blobs).toHaveLength(18);
    const rows = JSON.stringify(points);
    for (const value of [EMAIL, SECRET, TOKEN, KEY, IP]) expect(rows).not.toContain(value);
    for (const value of [SECRET, TOKEN, KEY, IP]) expect(logs.join("\n")).not.toContain(value);
  });
});

describe("a 2026-07-28 client", () => {
  it("has its protocol version and clientInfo read from _meta", async () => {
    const { env, points } = await envWith();
    const meta = {
      "io.modelcontextprotocol/protocolVersion": "2026-07-28",
      "io.modelcontextprotocol/clientCapabilities": {},
      "io.modelcontextprotocol/clientInfo": { name: "new-client", version: "5.0" },
    };
    const out = await send({
      env,
      headers: { "MCP-Protocol-Version": "2026-07-28", "Mcp-Method": "tools/call", "Mcp-Name": "search_tool" },
      body: call("search_tool", { query: "x" }, meta),
    });
    expect(out.res.status).toBe(200);
    expect([3, 9, 12, 13, 14, 16].map((n) => blob(points[0], n))).toEqual(["ok", "modern", "new-client", "5.0", "2026-07-28", "query"]);
  });
});
