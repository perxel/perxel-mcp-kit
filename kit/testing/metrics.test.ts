/** The metrics columns added in kit 0.11.0, and what must never reach a row. */
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { sha256Hex } from "../core/caller.js";
import { defineConfig, type McpConfig } from "../core/config.js";
import type { Env } from "../core/env.js";
import { defineTool } from "../core/tool.js";
import { createWorker } from "../core/worker.js";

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

const base = {
  slug: "example",
  name: "Example MCP",
  version: "0.1.0",
  description: "Test config.",
  scopes: { "private:read": "Read" },
  tools: [searchTool, secretTool],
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
