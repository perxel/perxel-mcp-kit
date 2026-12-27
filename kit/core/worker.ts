import {
  CLIENT_INFO_META_KEY,
  McpServer,
  createMcpHandler,
  isLegacyRequest,
} from "@modelcontextprotocol/server";
import {
  getOAuthApi,
  insufficientScope,
  type OAuthHelpers,
} from "@cloudflare/workers-oauth-provider";
import type { AskModule } from "../ask/index.js";
import { callerKeyFor, clientFamily } from "./caller.js";
import { handleAuthorizeGet, handleAuthorizePost, handleCallback } from "./access.js";
import type { McpConfig } from "./config.js";
import { dashPathFor, handleDash, isDashPath } from "./dash.js";
import { renderDocsPage } from "./docs-page.js";
import type { Env } from "./env.js";
import {
  appFor,
  inputNames,
  metaValue,
  protocolVersionFor,
  refusedInputs,
  requestTraceId,
  rpcErrorCodes,
  schemaNames,
  trafficFor,
} from "./request-facts.js";
import { machineFor, traceIdOf, type Machine } from "./machine.js";
import {
  buildProvider,
  gateCallsFromBody,
  gateCallsFromHeaders,
  missingScopesFor,
  needsAuthFor,
  privateScopesFor,
  providerOptionsFor,
  resourceMetadataDoc,
  unauthorizedResponse,
  type GateCall,
} from "./oauth.js";
import { createLight, lightMessage, lightResponse } from "./light.js";
import { checkRateLimit } from "./rate-limit.js";
import { recordToolCall, recordToolsList, type MetricStatus, type RowExtras } from "./metrics.js";
import { ToolError, type ToolContext, type ToolDef } from "./tool.js";
import { KIT_VERSION } from "./version.js";

export interface ToolFinish {
  tool: string;
  status: Extract<MetricStatus, "ok" | "error" | "invalid_input">;
  code: string;
  count: number;
  /** Inputs the tool itself refused (`ToolError` `bad_input`). */
  inputs?: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Runs one tool on checked input and words its result, for the SDK's server and for the light path alike. */
async function runTool(def: ToolDef, args: never, toolCtx: ToolContext, onFinish?: (finish: ToolFinish) => void) {
  try {
    const result = await def.execute(args, toolCtx);
    onFinish?.({ tool: def.name, status: "ok", code: "", count: result.count ?? -1 });
    const text = JSON.stringify(result.data);
    // Each result goes out once, as text. Only a tool that declares an outputSchema also sends
    // structuredContent, which that needs (and which must be an object on the wire).
    return def.outputSchema && isRecord(result.data)
      ? { content: [{ type: "text" as const, text }], structuredContent: result.data }
      : { content: [{ type: "text" as const, text }] };
  } catch (err) {
    if (err instanceof ToolError) {
      const status = err.code === "bad_input" ? "invalid_input" as const : "error" as const;
      onFinish?.({ tool: def.name, status, code: err.code, count: -1, inputs: err.inputs });
      return { content: [{ type: "text" as const, text: err.message }], isError: true };
    }
    toolCtx.log("tool.internal_error", { tool: def.name, stack: err instanceof Error ? err.stack : String(err) });
    onFinish?.({ tool: def.name, status: "error", code: "internal", count: -1 });
    return { content: [{ type: "text" as const, text: "Internal error" }], isError: true };
  }
}

/** Builds the per-request McpServer from the clone config (a fresh server per request: stateless). */
export function buildServer(
  config: McpConfig,
  toolCtx: ToolContext,
  hooks?: { onFinish?: (finish: ToolFinish) => void },
): McpServer {
  const server = new McpServer(
    { name: config.slug, version: config.version },
    {
      ...(config.instructions ? { instructions: config.instructions } : {}),
      cacheHints: { "tools/list": { ttlMs: 300_000, cacheScope: "public" } },
    },
  );
  for (const def of config.tools) {
    server.registerTool(
      def.name,
      {
        title: def.title,
        description: def.description,
        inputSchema: def.inputSchema,
        ...(def.outputSchema ? { outputSchema: def.outputSchema } : {}),
        annotations: { readOnlyHint: true, ...def.annotations },
      },
      async (args) => runTool(def, args as never, toolCtx, hooks?.onFinish),
    );
  }
  for (const prompt of config.prompts ?? []) {
    server.registerPrompt(
      prompt.name,
      {
        title: prompt.title,
        description: prompt.description,
        ...(prompt.argsSchema ? { argsSchema: prompt.argsSchema } : {}),
      },
      (args: Record<string, unknown>) => ({
        messages: [{ role: "user" as const, content: { type: "text" as const, text: prompt.render(args ?? {}) } }],
      }),
    );
  }
  return server;
}

function json(status: number, body: unknown, headers?: HeadersInit): Response {
  return Response.json(body, { status, headers });
}

/** The id of the `tools/list` request in the body (one message or a batch), undefined when there is none. */
function toolsListId(body: unknown): unknown {
  const msgs = Array.isArray(body) ? body : [body];
  const found = msgs.find((m) => isRecord(m) && m["method"] === "tools/list");
  return isRecord(found) ? (found["id"] ?? null) : undefined;
}

/** Source status for /health (phase 2 passes real static-source statuses here). */
export interface SourceStatus {
  from: "memory" | "fetch" | "kv-fallback" | "empty";
  fetchedAt: string;
  etag: string;
  items: number;
}

/** A live source for /health: loaded (from memory, fetch or KV) on each check, then reported. */
export interface HealthSource {
  get(env: Env, ctx?: ExecutionContext): Promise<unknown>;
  status(): SourceStatus;
}

export interface WorkerOptions {
  /** Sources reported by /health: a `createStaticSource` result (live) or a fixed status. */
  sources?: Record<string, SourceStatus | HealthSource>;
  /** `ask` from kit/ask/index.js: needed when the config has an `ask` block, and only then. */
  ask?: AskModule;
}

async function sourceStatuses(
  sources: Record<string, SourceStatus | HealthSource>,
  env: Env,
  ctx: ExecutionContext,
): Promise<Record<string, SourceStatus>> {
  const out: Record<string, SourceStatus> = {};
  await Promise.all(
    Object.entries(sources).map(async ([name, src]) => {
      if ("status" in src && typeof src.status === "function") {
        // Load first so a fresh isolate reports what a tool call would get,
        // not "empty"; a failed load shows up as the status it leaves behind.
        await src.get(env, ctx).catch(() => undefined);
        out[name] = src.status();
      } else {
        out[name] = src as SourceStatus;
      }
    }),
  );
  return out;
}

type Era = "legacy" | "modern";

interface McpServeOpts {
  request: Request;
  env: Env;
  ctx: ExecutionContext;
  config: McpConfig;
  requestId: string;
  log: (event: string, fields?: Record<string, unknown>) => void;
  t0: number;
  ip: string | undefined;
  body: unknown;
  era: Era;
  /** The verified identity (null for anonymous public calls). */
  toolAuth: ToolContext["auth"];
  metricAuth: "anon" | "user";
  userId: string | null;
  light: ReturnType<typeof createLight>;
}

interface ReqFacts extends RowExtras {
  client: ReturnType<typeof clientFamily>;
  country: string;
  callerKey: string;
}

async function reqFacts(
  config: McpConfig,
  env: Env,
  request: Request,
  body: unknown,
  ip: string | undefined,
  userId: string | null,
): Promise<ReqFacts> {
  const info = metaValue(body, CLIENT_INFO_META_KEY);
  const name = isRecord(info) && typeof info["name"] === "string" ? info["name"] : undefined;
  return {
    ...appFor(body, request),
    protocolVersion: protocolVersionFor(body, request),
    traceId: requestTraceId(body, request) ?? "",
    client: clientFamily(ip, name, request.headers.get("user-agent") ?? undefined),
    country: (request as unknown as { cf?: { country?: string } }).cf?.country ?? "",
    callerKey: await callerKeyFor(env.IP_HASH_SALT, userId, ip).catch(() => ""),
    traffic: await trafficFor(config, env, request).catch(() => "external" as const),
  };
}

/**
 * Serve one /mcp request through the SDK (stateless) and record one metrics
 * row per `tools/call`. The caller has already passed the gate; `toolAuth`
 * carries the verified identity (or null).
 */
async function serveMcp(opts: McpServeOpts): Promise<Response> {
  const { request, env, ctx, config, requestId, log, t0, ip, body, era, toolAuth, metricAuth, userId, light } = opts;
  const calls = gateCallsFromBody(body);
  const finishes: ToolFinish[] = [];
  const toolCtx: ToolContext = { env, auth: toolAuth, requestId, log, via: "mcp" };
  const onFinish = (f: ToolFinish) => void finishes.push(f);
  const message = lightMessage(request, body);
  const quick = message ? await light(message, (def, args) => runTool(def, args, toolCtx, onFinish)) : null;
  const res = quick
    ? lightResponse(quick)
    : await createMcpHandler(() => buildServer(config, toolCtx, { onFinish }), { legacy: "stateless" }).fetch(request);
  // Read the body for its size only on a tools/call: that response ends. A
  // stream that stays open (2026-07-28 `subscriptions/listen`) would never
  // end, so reading it would hold the response back until the client gives up.
  const answer = quick
    ? quick.text
    : calls.length > 0
      ? await res.clone().text().catch(() => null)
      : null;
  const bytes = answer === null ? -1 : new TextEncoder().encode(answer).length;
  const latencyMs = Date.now() - t0;

  if (calls.length > 0) {
    const facts = await reqFacts(config, env, request, body, ip, userId);
    const remaining = [...finishes];
    const rpcCode = rpcErrorCodes(answer ?? "");
    ctx.waitUntil(
      (async () => {
        for (const call of calls) {
          const tool = config.tools.find((t) => t.name === call.name);
          const idx = remaining.findIndex((f) => f.tool === call.name);
          const finish = idx >= 0 ? remaining.splice(idx, 1)[0] : undefined;
          // The asked-for name goes to Workers Logs only (never the metrics
          // row), so we can see what clients expect; capped, printable only.
          if (!tool) log("unknown_tool", { name: call.name.replace(/[^\x20-\x7e]/g, "?").slice(0, 64) });
          const status = finish ? finish.status : tool ? "invalid_input" : "error";
          const invalidInputs = status !== "invalid_input" || !tool
            ? []
            : finish
              ? schemaNames(tool, finish.inputs ?? [])
              : await refusedInputs(tool, call.args);
          recordToolCall(env, {
            ...facts,
            inputs: inputNames(tool, call.args),
            invalidInputs,
            rpcCode: rpcCode(call.id),
            slug: config.slug,
            tool: tool ? tool.name : "unknown",
            // The SDK answers isError without running execute on a schema
            // failure (invalid_input) or an unknown tool (error).
            status,
            code: finish ? finish.code : tool ? "invalid_params" : "method_not_found",
            access: tool ? tool.access : "public",
            auth: metricAuth,
            era,
            latencyMs,
            count: finish ? finish.count : -1,
            bytes,
          });
        }
      })(),
    );
  }
  const listId = toolsListId(body);
  if (listId !== undefined) {
    // Read off the response's path: only the row waits for it.
    const listAnswer = answer !== null ? Promise.resolve(answer) : res.clone().text().catch(() => "");
    const facts = await reqFacts(config, env, request, body, ip, userId);
    ctx.waitUntil(
      listAnswer.then((text) =>
        recordToolsList(env, {
          rpcCode: rpcErrorCodes(text)(listId),
          ...facts,
          slug: config.slug,
          status: res.ok ? "ok" : "error",
          code: res.ok ? "" : `http_${res.status}`,
          auth: metricAuth,
          era,
          latencyMs,
        }),
      ),
    );
  }
  log("request", { route: "mcp", method: request.method, status: res.status, latencyMs, era });
  return res;
}

/** The provider-validated identity the apiHandler sees (subset of OAuthResourceAuth we rely on). */
interface ValidatedIdentity {
  token: string;
  audience: string;
  scope: string[];
  userId?: string;
  clientId?: string;
}

/** What the provider would hand on for a signed-in user, for a machine's key. */
function machineContext(ctx: ExecutionContext, machine: Machine, publicUrl: string): ExecutionContext {
  const userId = `machine:${machine.name}`;
  return {
    waitUntil: (p: Promise<unknown>) => ctx.waitUntil(p),
    passThroughOnException: () => ctx.passThroughOnException(),
    props: { userId, email: null },
    auth: { token: "", audience: `${publicUrl}/mcp`, scope: machine.scopes, userId, clientId: userId },
  } as unknown as ExecutionContext;
}

/**
 * The kit entry: `export default createWorker(config)` in the clone's `src/index.ts`.
 * One-Worker OAuth shape (task 3.5): the gate answers 401 itself for private
 * calls without a token; anything carrying a token goes through the provider.
 */
export function createWorker(config: McpConfig, opts?: WorkerOptions) {
  if (config.ask && !opts?.ask) throw new Error('the config has an `ask` block: pass it on, createWorker(config, { ask }) with ask from "kit/ask/index.js"');
  const ask = config.ask ? opts?.ask : undefined;
  const light = createLight(config);

  async function fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    const requestId = crypto.randomUUID();
    // Replaced once a /mcp body is read: its `_meta.traceparent` wins over the header.
    let traceId = traceIdOf(request.headers.get("traceparent"));
    const log = (event: string, fields?: Record<string, unknown>) =>
      console.log(JSON.stringify({ requestId, ...(traceId ? { traceId } : {}), event, ...fields }));
    const publicUrl = (env.MCP_PUBLIC_URL as string | undefined) ?? `http://${url.host}`;

    // The provider needs the handlers before it exists; the default handler
    // resolves the OAuth helpers lazily from the same options object.
    const apiHandler = {
      fetch: async (req: Request, e: Env, c: ExecutionContext): Promise<Response> => {
        const t0 = Date.now();
        const raw = c as ExecutionContext & { props?: { userId?: string; email?: string | null }; auth?: ValidatedIdentity };
        const granted = raw.auth?.scope ?? [];
        let body: unknown = null;
        if (req.method === "POST") {
          try {
            body = await req.clone().json();
          } catch {
            body = null;
          }
        }
        const calls = gateCallsFromBody(body);
        const names = calls.map((call) => call.name);
        const missing = missingScopesFor(config, names, granted);
        const ip = req.headers.get("CF-Connecting-IP") ?? undefined;
        const userId = raw.auth?.userId ?? raw.props?.userId ?? null;
        if (missing.length > 0) {
          const res = insufficientScope(
            raw.auth as Parameters<typeof insufficientScope>[0],
            missing,
          );
          const bytes = await res
            .clone()
            .text()
            .then((t) => new TextEncoder().encode(t).length)
            .catch(() => -1);
          const facts = await reqFacts(config, e, req, body, ip, userId);
          const era = await isLegacyRequest(req)
            .then((legacy) => (legacy ? ("legacy" as const) : ("modern" as const)))
            .catch(() => "legacy" as const);
          c.waitUntil(
            (async () => {
              for (const call of calls) {
                const tool = config.tools.find((t) => t.name === call.name);
                recordToolCall(e, {
                  ...facts,
                  slug: config.slug,
                  tool: tool ? tool.name : "unknown",
                  inputs: inputNames(tool, call.args),
                  status: "forbidden",
                  code: "insufficient_scope",
                  access: tool ? tool.access : "public",
                  auth: "user",
                  era,
                  latencyMs: Date.now() - t0,
                  count: -1,
                  bytes,
                });
              }
            })(),
          );
          return res;
        }
        const email = raw.props?.email ?? undefined;
        return serveMcp({
          request: req,
          env: e,
          ctx: c,
          config,
          requestId,
          log,
          t0,
          ip,
          body,
          era: await isLegacyRequest(req)
            .then((legacy) => (legacy ? ("legacy" as const) : ("modern" as const)))
            .catch(() => "legacy" as const),
          toolAuth: userId
            ? { userId, ...(email ? { email } : {}), scopes: granted }
            : { userId: "unknown", scopes: granted },
          metricAuth: "user",
          userId,
          light,
        });
      },
    };
    const defaultHandler = {
      fetch: async (req: Request, e: Env, _c: ExecutionContext): Promise<Response> => {
        const api: OAuthHelpers = getOAuthApi(providerOpts, e);
        const p = new URL(req.url).pathname;
        if (p === "/authorize" && req.method === "GET") return handleAuthorizeGet(req, e, api, config);
        if (p === "/authorize" && req.method === "POST") return handleAuthorizePost(req, e, api, config);
        if (p === "/callback" && req.method === "GET") return handleCallback(req, e, api, config);
        return json(404, { error: "not_found" });
      },
    };
    const providerOpts = providerOptionsFor(config, publicUrl, { apiHandler, defaultHandler });

    if (path === "/mcp") {
      const t0 = Date.now();
      const ip = request.headers.get("CF-Connecting-IP") ?? undefined;

      // Rate limit before the gate. Missing binding (tests, local) means allow.
      const decision = await checkRateLimit(env, ip).catch(() => ({
        allowed: true as boolean,
        callerKey: null as string | null,
        anthropicCloud: false,
      }));
      let body: unknown = null;
      if (request.method === "POST") {
        try {
          body = await request.clone().json();
        } catch {
          body = null;
        }
      }
      traceId = requestTraceId(body, request);
      // Body parse wins; the 2026 headers are the fallback (e.g. a tools/list
      // body carrying a tools/call header never happens, but be liberal).
      const bodyCalls = request.method === "POST" ? gateCallsFromBody(body) : [];
      const calls: GateCall[] = bodyCalls.length > 0 ? bodyCalls : gateCallsFromHeaders(request);
      const firstId = calls.length > 0 ? calls[0].id : null;

      if (!decision.allowed) {
        const res = json(429, {
          jsonrpc: "2.0",
          id: firstId,
          error: { code: -32000, message: "Rate limit exceeded, retry in a minute" },
        }, { "Retry-After": "60" });
        const bytes = new TextEncoder().encode(await res.clone().text()).length;
        const latencyMs = Date.now() - t0;
        ctx.waitUntil(
          (async () => {
            const facts = await reqFacts(config, env, request, body, ip, null);
            for (const call of calls) {
              const tool = config.tools.find((t) => t.name === call.name);
              recordToolCall(env, {
                ...facts,
                callerKey: decision.callerKey ?? "",
                slug: config.slug,
                tool: tool ? tool.name : "unknown",
                inputs: inputNames(tool, call.args),
                rpcCode: -32000,
                status: "rate_limited",
                code: "",
                access: tool ? tool.access : "public",
                auth: "anon",
                era: "legacy",
                latencyMs,
                count: -1,
                bytes,
              });
            }
          })(),
        );
        log("request", { route: "mcp", method: request.method, status: 429, latencyMs });
        return res;
      }

      const era = lightMessage(request, body) || await isLegacyRequest(request).catch(() => true) ? ("legacy" as const) : ("modern" as const);
      const names = calls.map((call) => call.name);
      const authHeader = request.headers.get("Authorization");
      const needsAuth = config.requireAuth === true || needsAuthFor(config, names);

      // Public call, no token: straight to the SDK, no identity.
      if (!authHeader && !needsAuth) {
        return serveMcp({
          request, env, ctx, config, requestId, log, t0, ip, body, era,
          toolAuth: null, metricAuth: "anon", userId: null, light,
        });
      }

      // Private call, no token: the real 401 that makes Claude show Connect.
      if (!authHeader && needsAuth) {
        const res = unauthorizedResponse(publicUrl, config.requireAuth ? Object.keys(config.scopes) : privateScopesFor(config, names));
        const bytes = new TextEncoder().encode(await res.clone().text()).length;
        const latencyMs = Date.now() - t0;
        ctx.waitUntil(
          (async () => {
            const facts = await reqFacts(config, env, request, body, ip, null);
            for (const call of calls) {
              const tool = config.tools.find((t) => t.name === call.name);
              recordToolCall(env, {
                ...facts,
                slug: config.slug,
                tool: tool ? tool.name : "unknown",
                inputs: inputNames(tool, call.args),
                status: "unauthorized",
                code: "",
                access: tool ? tool.access : "public",
                auth: "anon",
                era,
                latencyMs,
                count: -1,
                bytes,
              });
            }
          })(),
        );
        log("request", { route: "mcp", method: request.method, status: 401, latencyMs });
        return res;
      }

      // A program with its own key (MACHINE_KEYS) goes on with that key's scopes and no email.
      const machine = await machineFor(env.MACHINE_KEYS, authHeader);
      if (machine) return apiHandler.fetch(request, env, machineContext(ctx, machine, publicUrl));

      // A token is present (or a public call chose to send one): the provider
      // validates it and routes to the apiHandler above, or answers 401
      // itself for a dead/unknown token.
      const res = await buildProvider(providerOpts).fetch(request, env, ctx);
      if (res.status === 401 && calls.length > 0) {
        const bytes = await res
          .clone()
          .text()
          .then((t) => new TextEncoder().encode(t).length)
          .catch(() => -1);
        const latencyMs = Date.now() - t0;
        ctx.waitUntil(
          (async () => {
            const facts = await reqFacts(config, env, request, body, ip, null);
            for (const call of calls) {
              const tool = config.tools.find((t) => t.name === call.name);
              recordToolCall(env, {
                ...facts,
                slug: config.slug,
                tool: tool ? tool.name : "unknown",
                inputs: inputNames(tool, call.args),
                status: "unauthorized",
                code: "invalid_token",
                access: tool ? tool.access : "public",
                auth: "anon",
                era,
                latencyMs,
                count: -1,
                bytes,
              });
            }
          })(),
        );
      }
      log("request", { route: "mcp", method: request.method, status: res.status, latencyMs: Date.now() - t0, era });
      return res;
    }

    if (path === "/health" && request.method === "GET") {
      const sources = await sourceStatuses(opts?.sources ?? {}, env, ctx);
      const empty = Object.values(sources).some((s) => s.from === "empty");
      return json(empty ? 503 : 200, {
        ok: !empty,
        name: config.name,
        slug: config.slug,
        version: config.version,
        kit: KIT_VERSION,
        sources,
      });
    }

    if (path === "/" && request.method === "GET") {
      return new Response(renderDocsPage(config.requireAuth ? { ...config, tools: [] } : config, publicUrl), {
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    }

    if (
      path === "/.well-known/oauth-protected-resource" ||
      path === "/.well-known/oauth-protected-resource/mcp"
    ) {
      return Response.json(resourceMetadataDoc(publicUrl), {
        headers: { "Cache-Control": "no-store", Pragma: "no-cache" },
      });
    }

    // Ask routes exist only when the config has an `ask` block; otherwise they 404 below.
    if (ask?.paths.includes(path)) {
      const res = await ask.handle(request, env, ctx, config, log);
      log("request", { route: "ask", path, method: request.method, status: res.status });
      return res;
    }

    const dashPath = dashPathFor(env);
    // Ask conversation review: always behind Access, even with DASH_PUBLIC=true.
    if (dashPath && ask?.isConversationsPath(path, dashPath)) {
      const res = await ask.handleConversations(request, env, config, dashPath);
      log("request", { route: "dash-conversations", method: request.method, status: res.status });
      return res;
    }
    if (dashPath && isDashPath(path, dashPath)) {
      const res = await handleDash(request, env, config, dashPath, log);
      log("request", { route: "dash", method: request.method, status: res.status });
      return res;
    }

    // OAuth discovery, registration, token and sign-in routes are the
    // provider's (protocol endpoints) or its defaultHandler's (authorize,
    // callback); anything else 404s there.
    return buildProvider(providerOpts).fetch(request, env, ctx);
  }

  /** Cron trigger: the Ask daily job (topic labels, retention). A no-op without `config.ask`. */
  async function scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    const log = (event: string, fields?: Record<string, unknown>) => console.log(JSON.stringify({ event, ...fields }));
    if (ask) ctx.waitUntil(ask.cron(config, env, {}, log).then(() => undefined));
  }

  return { fetch, scheduled };
}
