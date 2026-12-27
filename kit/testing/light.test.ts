// The light path (kit/core/light.ts) answers as the SDK does: every request here goes both ways and the two are compared.
import { createMcpHandler } from "@modelcontextprotocol/server";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { defineConfig } from "../core/config.js";
import { createLight, lightMessage, lightResponse } from "../core/light.js";
import { defineTool, ToolError, type ToolContext } from "../core/tool.js";
import { buildServer } from "../core/worker.js";
import own from "../../mcp.config.js";

const sample = defineConfig({
  slug: "sample", name: "Sample", version: "1.2.3", description: "x", instructions: "Say \"hi\"\nthen stop — đúng.", scopes: {}, docs: { contact: "x" },
  tools: [
    defineTool({
      name: "find", title: "Find", description: "Finds — \"things\"", access: "public", annotations: { openWorldHint: false },
      inputSchema: z.object({ q: z.string().min(1).describe("word"), kind: z.array(z.enum(["a", "b"])).min(1).optional(), limit: z.number().int().min(1).max(20).default(5) }),
      async execute(input) {
        if (input.q === "missing") throw new ToolError("not_found", "Nothing");
        if (input.q === "boom") throw new Error("secret");
        return { data: { input, text: "line\u2028break </script> đ" }, count: 1 };
      },
    }),
    defineTool({ name: "none", title: "None", description: "No input", access: "public", inputSchema: z.object({}), execute: async () => ({ data: null }) }),
  ],
});
const ctx: ToolContext = { env: {} as never, auth: null, requestId: "t", log: () => undefined, via: "mcp" };
const H = { "content-type": "application/json", accept: "application/json, text/event-stream" };
const ask = (body: unknown, headers: Record<string, string> = {}) => new Request("https://x.test/mcp", { method: "POST", headers: { ...H, ...headers }, body: JSON.stringify(body) });
const m = (method: string, params?: unknown, id: unknown = 1) => ({ jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) });
const parts = async (r: Response) => ({ status: r.status, headers: Object.fromEntries(r.headers), messages: (await r.text()).split("\n").filter((l) => l.startsWith("data:")).map((l) => JSON.parse(l.slice(5))) });

async function both(config: typeof sample, body: unknown, headers?: Record<string, string>) {
  const request = ask(body, headers), message = lightMessage(request, body);
  const quick = message && await createLight(config)(message, async (def, args) => {
    try { return { content: [{ type: "text", text: JSON.stringify((await def.execute(args, ctx)).data) }] }; }
    catch (e) { return { content: [{ type: "text", text: e instanceof ToolError ? e.message : "Internal error" }], isError: true }; }
  });
  const sdk = await createMcpHandler(() => buildServer(config, ctx), { legacy: "stateless" }).fetch(ask(body, headers));
  return { quick: quick ? await parts(lightResponse(quick)) : null, sdk: await parts(sdk) };
}

const init = (protocolVersion: unknown, capabilities: unknown = {}) => m("initialize", { protocolVersion, capabilities, clientInfo: { name: "c", version: "1" } });
const same: [string, unknown, Record<string, string>?][] = [
  ...["2024-10-07", "2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25", "2099-01-01"].map((v): [string, unknown] => [`initialize ${v}`, init(v)]),
  ["initialize with capabilities", init("2025-06-18", { roots: { listChanged: true }, sampling: {}, elicitation: {} })],
  ["ping", m("ping")], ["ping, text id", m("ping", {}, "a\"b")], ["ping, id 0", m("ping", {}, 0)],
  ["initialized", { jsonrpc: "2.0", method: "notifications/initialized" }],
  ["tools/list", m("tools/list", {})], ["tools/list without params", m("tools/list")], ["tools/list with a version", m("tools/list", {}), { "mcp-protocol-version": "2025-06-18" }],
  ["call", m("tools/call", { name: "find", arguments: { q: "x", kind: ["a"] } })], ["call, extra input", m("tools/call", { name: "find", arguments: { q: "x", other: 1 } })],
  ["call without arguments", m("tools/call", { name: "none" })], ["call with trace", m("tools/call", { name: "none", arguments: {}, _meta: { traceparent: "x" } })],
  ["tool error", m("tools/call", { name: "find", arguments: { q: "missing" } })], ["crash", m("tools/call", { name: "find", arguments: { q: "boom" } })],
];
const left: [string, unknown, Record<string, string>?][] = [
  ["wrong input", m("tools/call", { name: "find", arguments: { q: 1 } })], ["missing input", m("tools/call", { name: "find" })], ["unknown tool", m("tools/call", { name: "nope", arguments: {} })],
  ["unknown method", m("foo/bar", {})], ["bad initialize", m("initialize", {})], ["batch", [m("ping"), m("ping", undefined, 2)]], ["null id", m("ping", {}, null)], ["half id", m("ping", {}, 1.5)],
  ["unknown version header", m("tools/list", {}), { "mcp-protocol-version": "1999-01-01" }], ["json only", m("ping"), { accept: "application/json" }], ["wrong type", m("ping"), { "content-type": "text/plain" }],
  ["2026 headers", m("tools/list", {}), { "mcp-method": "tools/list" }], ["progress", m("tools/call", { name: "none", arguments: {}, _meta: { progressToken: 1 } })],
];

describe("light path", () => {
  it.each(same)("equals the SDK: %s", async (_, body, headers) => {
    const { quick, sdk } = await both(sample, body, headers);
    expect(quick).not.toBeNull();
    expect(quick).toEqual(sdk);
  });
  it.each(left)("leaves to the SDK: %s", async (_, body, headers) => {
    expect((await both(sample, body, headers)).quick).toBeNull();
  });
  it("this repo's own tools and greeting", async () => {
    for (const body of [m("tools/list", {}), init("2025-06-18")]) {
      const { quick, sdk } = await both(own, body);
      if (quick) expect(quick).toEqual(sdk);
      else expect(own.prompts?.length || own.tools.some((t) => t.outputSchema)).toBeTruthy();
    }
  });
});
