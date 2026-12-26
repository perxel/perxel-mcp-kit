import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { defineConfig } from "../core/config.js";
import { defineTool } from "../core/tool.js";
import { createWorker } from "../core/worker.js";
import {
  TEST_ACCESS_EMAIL,
  TEST_PUBLIC_URL,
  fakeExecCtx,
  gateTestEnv,
  makeAccessKey,
  mintToken,
  stubAccessFetch,
} from "./oauth-helper.js";

/** Keys for programs (`MACHINE_KEYS`): its own config, so it runs the same in every clone. */
const tool = (name: string, scope: string) =>
  defineTool({
    name,
    title: name,
    description: "Test only.",
    access: "private",
    scope,
    inputSchema: z.object({}),
    execute: async (_input, ctx) => ({ data: { userId: ctx.auth?.userId, email: ctx.auth?.email ?? null, scopes: ctx.auth?.scopes } }),
  });

const config = defineConfig({
  slug: "example",
  name: "Example MCP",
  version: "0.1.0",
  description: "Test config.",
  requireAuth: true,
  scopes: { "private:read": "Read", "private:write": "Write" },
  tools: [tool("who", "private:read"), tool("change", "private:write")],
  docs: { contact: "hello@example.com" },
});
const worker = createWorker(config);

const KEY = "a-long-random-key-for-the-test";
const keys = (scopes: string[], key = KEY) => JSON.stringify({ hub: { sha256: createHash("sha256").update(key).digest("hex"), scopes } });

async function send(env: ReturnType<typeof gateTestEnv>["env"], token: string | null, name = "who", headers: Record<string, string> = {}) {
  const ex = fakeExecCtx();
  const res = await worker.fetch(
    new Request(`${TEST_PUBLIC_URL}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...headers,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: {} } }),
    }),
    env,
    ex.ctx,
  );
  const text = await res.text();
  await ex.drain();
  return { status: res.status, text, auth: res.headers.get("WWW-Authenticate") ?? "" };
}

/** The tool's data: the JSON in the result's text block. */
function data(sse: string): unknown {
  const line = sse.split("\n").find((l) => l.startsWith("data:"));
  const msg = JSON.parse(line ? line.slice(5) : sse) as { result: { content: { text: string }[] } };
  return JSON.parse(msg.result.content[0].text);
}

afterEach(() => vi.restoreAllMocks());

describe("machine keys", () => {
  it("lets the right key in as a machine, with its scopes and no email", async () => {
    const { env, points } = gateTestEnv(TEST_PUBLIC_URL, { MACHINE_KEYS: keys(["private:read"]) });
    const res = await send(env, KEY);
    expect(res.status).toBe(200);
    expect(data(res.text)).toEqual({ userId: "machine:hub", email: null, scopes: ["private:read"] });
    expect(points).toHaveLength(1);
  });

  it("answers 401 for a wrong key", async () => {
    const { env } = gateTestEnv(TEST_PUBLIC_URL, { MACHINE_KEYS: keys(["private:read"]) });
    expect((await send(env, "another-key")).status).toBe(401);
  });

  it("answers 403 for a scope the key lacks", async () => {
    const { env } = gateTestEnv(TEST_PUBLIC_URL, { MACHINE_KEYS: keys(["private:read"]) });
    const res = await send(env, KEY, "change");
    expect(res.status).toBe(403);
    expect(res.auth).toContain("insufficient_scope");
  });

  it("changes nothing without the secret, or with a broken one", async () => {
    for (const MACHINE_KEYS of [undefined, "", "not json", JSON.stringify({ hub: {} })]) {
      const { env } = gateTestEnv(TEST_PUBLIC_URL, { MACHINE_KEYS });
      expect((await send(env, KEY)).status).toBe(401);
      expect((await send(env, null)).status).toBe(401);
    }
  });

  it("leaves people's sign-in as it was", async () => {
    const access = await makeAccessKey();
    const idToken = await access.signIdToken({ sub: "u", email: TEST_ACCESS_EMAIL, exp: Math.floor(Date.now() / 1000) + 600 });
    const { env } = gateTestEnv(TEST_PUBLIC_URL, { MACHINE_KEYS: keys(["private:read", "private:write"]) });
    const restore = stubAccessFetch(access.jwks, idToken);
    try {
      const { accessToken } = await mintToken(worker, env, { scope: "private:read" });
      const res = await send(env, accessToken);
      expect(res.status).toBe(200);
      expect(data(res.text)).toMatchObject({ email: TEST_ACCESS_EMAIL });
      // The person's token keeps its own scopes, not the machine's.
      expect((await send(env, accessToken, "change")).status).toBe(403);
    } finally {
      restore();
    }
  });

  it("writes the caller's trace id into the console line", async () => {
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...a) => void lines.push(a.join(" ")));
    const { env } = gateTestEnv(TEST_PUBLIC_URL, { MACHINE_KEYS: keys(["private:read"]) });
    const trace = "0af7651916cd43dd8448eb211c80319c";
    await send(env, KEY, "who", { traceparent: `00-${trace}-b7ad6b7169203331-01` });
    expect(lines.join("\n")).toContain(`"traceId":"${trace}"`);
    expect(lines.join("\n")).not.toContain(KEY);
  });
});
