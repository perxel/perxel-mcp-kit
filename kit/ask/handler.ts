import {
  createUIMessageStream,
  createUIMessageStreamResponse,
  generateText,
  isStepCount,
  streamText,
  toUIMessageStream,
  type LanguageModel,
  type ModelMessage,
} from "ai";
import { ipCallerKey } from "../core/caller.js";
import type { McpConfig } from "../core/config.js";
import { isLocalHost } from "../core/dash.js";
import { vietnamDate } from "../core/date.js";
import type { Env } from "../core/env.js";
import type { AskTurnRow } from "../core/metrics.js";
import type { ToolContext } from "../core/tool.js";
import { ASK_CONTEXT_MAX_BYTES, ASK_DEFAULTS, askLimits, type AskConfig, type AskLocale } from "./config.js";
import { allowedOrigin, preflight, withCors } from "./cors.js";
import { trafficFor } from "../core/request-facts.js";
import { cloudflareAskLogger, type AskLogger } from "./logger.js";
import { askInstructions, summaryInstructions } from "./prompt.js";
import { redact } from "./redact.js";
import { askModel, askProviderOptions, hasProviderKey, openRouterModel, providerKeyName, stepsCost } from "./model.js";
import { issueSession, issueVisitor, verifySession, verifyVisitor } from "./session.js";
import { addCost, countQuestion, getConversation, getMessages, loadTurnState, markLeadSent, todayCostUsd } from "./store.js";
import { buildAskTools, HANDOFF_TOOL, UI_TOOLS, type AskToolRun } from "./tools.js";
import { verifyTurnstile } from "./turnstile.js";

/**
 * `/ask` and its sub-routes, mounted by `createWorker` only when `config.ask` is set.
 * Checks are judged in this order (contract in the kit README, "Ask"):
 * origin → method/size → session or Turnstile → per-IP rate limit → conversation
 * caps → daily budget → daily question limit → model call. Turnstile, the limiter and the D1 reads run
 * together; only origin and body come first. Only the last user message is taken from the
 * request; history comes from D1, so a client cannot inject assistant turns.
 */

export type AskErrorCode =
  | "origin"
  | "bad_request"
  | "verify_failed"
  | "session_expired"
  | "rate_limited"
  | "conversation_limit"
  | "budget"
  | "quota"
  | "upstream";

const STATUS: Record<AskErrorCode, number> = {
  origin: 403,
  bad_request: 400,
  verify_failed: 403,
  session_expired: 401,
  rate_limited: 429,
  conversation_limit: 429,
  budget: 503,
  quota: 429,
  upstream: 502,
};

export const ASK_PATHS = ["/ask", "/ask/summary", "/ask/lead"] as const;
export const MAX_BODY_BYTES = 64 * 1024;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SUMMARY_GAP_MS = 5 * 60 * 1000;
const BUDGET_CACHE_MS = 60 * 1000;

export { openRouterModel };

export interface AskDeps {
  /** The model for an id on the configured provider; tests pass a mock. */
  modelFor?: (id: string, ask: AskConfig, env: Env) => LanguageModel;
  fetcher?: typeof fetch;
  now?: () => number;
  logger?: AskLogger;
}

function errorResponse(code: AskErrorCode, origin: string | null, extra?: HeadersInit, fields?: Record<string, unknown>): Response {
  const res = Response.json({ code, ...fields }, { status: STATUS[code], headers: extra });
  return origin ? withCors(res, origin) : res;
}

// Per isolate: spend cache for the daily budget, last summary time per conversation.
let budgetCache: { day: string; at: number; usd: number } | null = null;
const lastSummary = new Map<string, number>();

/** Test hook: forget the per-isolate caches. */
export function resetAskCaches(): void {
  budgetCache = null;
  lastSummary.clear();
}

/** Start of today in Vietnam (ms), matching the daily caller-key rotation. */
function vietnamDayStart(now: number): number {
  return Date.parse(`${vietnamDate(new Date(now))}T00:00:00+07:00`);
}

async function spentToday(db: D1Database, now: number): Promise<number> {
  const day = vietnamDate(new Date(now));
  if (budgetCache && budgetCache.day === day && now - budgetCache.at < BUDGET_CACHE_MS) return budgetCache.usd;
  const usd = await todayCostUsd(db, vietnamDayStart(now));
  budgetCache = { day, at: now, usd };
  return usd;
}

/** Adds spend to the cache right away so concurrent turns see it before the next refresh. */
function noteSpend(usd: number): void {
  if (budgetCache) budgetCache.usd += usd;
}

interface AskBody {
  id: string;
  text: string;
  locale: AskLocale;
  page: string;
  turnstileToken?: string;
  /** The raw `context` object, kept only when it is a plain object of at most `ASK_CONTEXT_MAX_BYTES` as JSON. */
  context?: Record<string, unknown>;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** The text of the last user message in a `useChat` body. */
function lastUserText(messages: unknown): string | null {
  if (!Array.isArray(messages)) return null;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (!isRecord(m) || m["role"] !== "user") continue;
    if (!Array.isArray(m["parts"])) return null;
    const text = m["parts"]
      .filter((p): p is { type: "text"; text: string } => isRecord(p) && p["type"] === "text" && typeof p["text"] === "string")
      .map((p) => p.text)
      .join("\n")
      .trim();
    return text || null;
  }
  return null;
}

async function readJson(request: Request): Promise<unknown | null> {
  const len = Number(request.headers.get("content-length") ?? "0");
  if (len > MAX_BODY_BYTES) return null;
  const raw = await request.text().catch(() => "");
  if (!raw || raw.length > MAX_BODY_BYTES) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function parseAskBody(raw: unknown, maxInputChars: number): AskBody | null {
  if (!isRecord(raw)) return null;
  const { id, locale, page, turnstileToken } = raw;
  if (typeof id !== "string" || !UUID_RE.test(id)) return null;
  if (locale !== "vi" && locale !== "en") return null;
  const text = lastUserText(raw["messages"]);
  if (!text || text.length > maxInputChars) return null;
  const context = rawContext(raw["context"]);
  return {
    id: id.toLowerCase(),
    text,
    locale,
    page: typeof page === "string" ? page.slice(0, 300) : "",
    ...(typeof turnstileToken === "string" ? { turnstileToken } : {}),
    ...(context ? { context } : {}),
  };
}

/** The request's `context` when it is a plain object of at most `ASK_CONTEXT_MAX_BYTES` as JSON (UTF-8), else null. Never a 400. */
export function rawContext(v: unknown): Record<string, unknown> | null {
  if (!isRecord(v)) return null;
  const json = JSON.stringify(v);
  return new TextEncoder().encode(json).length <= ASK_CONTEXT_MAX_BYTES ? v : null;
}

export interface TurnContext {
  /** Instruction text for the model. */
  text: string;
  /** JSON of the parsed value, when `ask.context.store` is set. */
  stored: string | null;
}

/**
 * This turn's context from `ask.context`: parse the raw value, then build its instruction
 * text. A missing config or value, null from `parse`, or an error anywhere means no context.
 */
export async function resolveTurnContext(
  ask: AskConfig,
  raw: Record<string, unknown> | undefined,
  locale: AskLocale,
  toolCtx: ToolContext,
  log: (event: string, fields?: Record<string, unknown>) => void,
): Promise<TurnContext | null> {
  if (!ask.context || !raw) return null;
  try {
    const value = await ask.context.parse(raw, toolCtx);
    if (value === null || value === undefined) return null;
    const text = ask.context.instructions(value, locale);
    if (typeof text !== "string" || !text.trim()) return null;
    return { text, stored: ask.context.store ? JSON.stringify(value) : null };
  } catch (err) {
    log("ask.context_error", { message: err instanceof Error ? err.message : String(err) });
    return null;
  }
}

interface StepPerf {
  performance?: { stepTimeMs?: number; timeToFirstOutputMs?: number; toolExecutionMs?: Readonly<Record<string, number>> };
  toolCalls?: readonly { toolName: string }[];
}

export interface AskTiming {
  modelMs: number;
  toolMs: number;
  /** One entry per model step, for the `ask.timing` log line. */
  steps: { ms: number; firstOutputMs: number | null; toolMs: number; tools: string[] }[];
}

/** Per-step timing from the AI SDK's `performance` on each step: model wait vs tool time. */
export function stepTiming(steps: readonly StepPerf[]): AskTiming {
  let modelMs = 0;
  let toolMs = 0;
  const out: AskTiming["steps"] = [];
  for (const s of steps) {
    const p = s.performance ?? {};
    const ms = Math.round(p.stepTimeMs ?? 0);
    const tools = Math.round(Object.values(p.toolExecutionMs ?? {}).reduce((a, b) => a + b, 0));
    modelMs += Math.max(0, ms - tools);
    toolMs += tools;
    out.push({
      ms,
      firstOutputMs: typeof p.timeToFirstOutputMs === "number" ? Math.round(p.timeToFirstOutputMs) : null,
      toolMs: tools,
      tools: (s.toolCalls ?? []).map((c) => c.toolName),
    });
  }
  return { modelMs, toolMs, steps: out };
}

/** Handles every Ask path. Returns null when `path` is not an Ask path. */
export async function handleAsk(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  config: McpConfig,
  log: (event: string, fields?: Record<string, unknown>) => void,
  deps: AskDeps = {},
): Promise<Response> {
  const ask = config.ask!;
  const url = new URL(request.url);
  const path = url.pathname;
  const now = deps.now ?? Date.now;
  const t0 = now();
  const limits = askLimits(ask);
  const logger = deps.logger ?? cloudflareAskLogger(env, log);
  const ip = request.headers.get("CF-Connecting-IP") ?? undefined;
  const country = (request as unknown as { cf?: { country?: string } }).cf?.country ?? "";
  const local = isLocalHost(url);

  // 1. Origin.
  if (request.method === "OPTIONS") return preflight(request, ask.allowedOrigins);
  const origin = allowedOrigin(request, ask.allowedOrigins);
  if (!origin) return errorResponse("origin", null, { vary: "Origin" });

  const callerKey = (await ipCallerKey(env.IP_HASH_SALT, ip).catch(() => null)) ?? "";
  const traffic = await trafficFor(config, env, request).catch(() => "external" as const);
  const refuse = (code: AskErrorCode, headers?: HeadersInit, fields?: Record<string, unknown>): Response => {
    const row: AskTurnRow = {
      callerKey,
      traffic,
      slug: config.slug,
      status: code === "rate_limited" ? "rate_limited" : "error",
      code,
      country,
      latencyMs: now() - t0,
      toolCalls: 0,
      costMicroUsd: 0,
      tokensOut: 0,
    };
    logger.refusal(row);
    log("ask.refused", { path, code });
    return errorResponse(code, origin, headers, fields);
  };

  // 2. Method and size.
  if (request.method !== "POST") return refuse("bad_request");
  const raw = await readJson(request);
  if (raw === null) return refuse("bad_request");

  if (path === "/ask/summary" || path === "/ask/lead") {
    return handleSideRoute(path, raw, request, env, ctx, config, deps, { origin, now, refuse, log });
  }

  const body = parseAskBody(raw, limits.maxInputChars);
  if (!body) return refuse("bad_request");

  // 3 to 6 need Turnstile (first turn only), the rate limiter and D1. Those calls run
  // together (one D1 batch for the conversation, its messages and, when the 60 s cache is
  // stale, today's spend) and their results are judged in the documented order, so the
  // answer is the same as checking one by one, minus the waiting.
  const secret = env.ASK_SESSION_SECRET as string | undefined;
  if (!secret) {
    log("ask.misconfigured", { missing: "ASK_SESSION_SECRET" });
    return refuse("upstream");
  }
  const session = await verifySession(secret, body.id, request.headers.get("x-ask-session"), now());
  if (session === "expired") return refuse("session_expired");
  const db = env.ASK_DB;
  if (!db) {
    log("ask.misconfigured", { missing: "ASK_DB" });
    return refuse("upstream");
  }
  const limiter = env.ASK_RATE_LIMITER;
  const day = vietnamDate(new Date(now()));
  const cachedSpend = budgetCache && budgetCache.day === day && now() - budgetCache.at < BUDGET_CACHE_MS ? budgetCache.usd : null;
  const [check, limit, state] = await Promise.all([
    session === "ok"
      ? Promise.resolve({ ok: true } as const)
      : verifyTurnstile({
          secret: env.TURNSTILE_SECRET as string | undefined,
          token: body.turnstileToken,
          allowedOrigins: ask.allowedOrigins,
          local,
          ...(ip ? { ip } : {}),
          ...(deps.fetcher ? { fetcher: deps.fetcher } : {}),
        }),
    // Missing binding: allow, as in local dev.
    limiter && callerKey ? limiter.limit({ key: callerKey }) : Promise.resolve({ success: true }),
    loadTurnState(db, body.id, cachedSpend === null ? vietnamDayStart(now()) : null),
  ]);
  if (state.costUsd !== null) budgetCache = { day, at: now(), usd: state.costUsd };
  const spent = cachedSpend ?? state.costUsd ?? 0;

  // 3. Session, or Turnstile on the first turn.
  if (!check.ok) {
    log("ask.turnstile_failed", { reason: "reason" in check ? check.reason : undefined });
    return refuse("verify_failed");
  }

  // 4. Per-IP rate limit.
  if (!limit.success) return refuse("rate_limited", { "Retry-After": "60" });

  // 5. Conversation caps.
  const existing = state.conversation;
  if (existing && (existing.turns >= limits.messagesPerConversation || existing.text_deleted_at !== null)) {
    return refuse("conversation_limit");
  }
  if (existing && existing.locale !== body.locale) return refuse("bad_request");

  // 6. Daily budget.
  if (spent >= limits.dailyBudgetUsd) return refuse("budget");
  if (!hasProviderKey(ask, env) && !deps.modelFor) {
    log("ask.misconfigured", { missing: providerKeyName(ask) });
    return refuse("upstream");
  }

  // 7. Daily question limit, per visitor and per IP. The visitor id comes from the
  // signed `x-ask-visitor` header; a missing or forged one gets a fresh id (the turn has
  // passed Turnstile or carries a session). Counted here, after every other check, so a
  // refused request doesn't use up a question; a failed model call still counts.
  let visitorId = await verifyVisitor(secret, request.headers.get("x-ask-visitor"));
  const visitorToken = visitorId ? request.headers.get("x-ask-visitor")! : await issueVisitor(secret);
  visitorId ??= visitorToken.slice(0, visitorToken.indexOf("."));
  const quotaHeaders: Record<string, string> = { "x-ask-visitor": visitorToken };
  const checks: { scope: "visitor" | "ip"; subject: string; limit: number }[] = [];
  if (limits.questionsPerVisitorPerDay !== null) {
    checks.push({ scope: "visitor", subject: `v:${visitorId}`, limit: limits.questionsPerVisitorPerDay });
  }
  if (limits.questionsPerIpPerDay !== null && callerKey) {
    checks.push({ scope: "ip", subject: `ip:${callerKey}`, limit: limits.questionsPerIpPerDay });
  }
  if (checks.length > 0) {
    const counts = await countQuestion(db, day, checks.map((c) => c.subject));
    const over = checks.find((c, i) => counts[i]! > c.limit);
    if (over) {
      const retryAfter = String(Math.max(1, Math.ceil((vietnamDayStart(now()) + 86_400_000 - now()) / 1000)));
      return refuse("quota", { ...quotaHeaders, "Retry-After": retryAfter }, { scope: over.scope, limit: over.limit });
    }
    quotaHeaders["x-ask-remaining"] = String(Math.min(...checks.map((c, i) => c.limit - counts[i]!)));
  }

  // 8. The model call.
  const history: ModelMessage[] = existing ? state.messages.map((m) => ({ role: m.role, content: m.text }) as ModelMessage) : [];
  const model = (deps.modelFor ?? askModel)(ask.model, ask, env);
  const runs: AskToolRun[] = [];
  const cited: string[] = [];
  const toolCtx: ToolContext = { env, auth: null, requestId: crypto.randomUUID(), log, via: "ask" };
  const userText = body.text;
  const turnContext = await resolveTurnContext(ask, body.context, body.locale, toolCtx, log);
  const preModelMs = now() - t0;
  let firstTextMs = -1;

  // Model and tool failures surface in the stream as `{ type: "error", errorText: "upstream" }`;
  // the details stay in the logs.
  const onStreamError = (err: unknown): string => {
    log("ask.upstream_error", { message: err instanceof Error ? err.message : String(err) });
    logger.refusal({
      callerKey,
      traffic,
      slug: config.slug,
      status: "error",
      code: "upstream",
      country,
      latencyMs: now() - t0,
      toolCalls: 0,
      costMicroUsd: 0,
      tokensOut: 0,
    });
    return "upstream";
  };

  const stream = createUIMessageStream({
    execute: ({ writer }) => {
      const tools = buildAskTools({
        config,
        ctx: toolCtx,
        locale: body.locale,
        metrics: { callerKey, country, traffic },
        onSource: (s) => {
          cited.push(s.url);
          writer.write({ type: "source-url", sourceId: s.url, url: s.url, title: s.title });
        },
        onTool: (r) => runs.push(r),
        actions: ask.actions,
        userText,
      });
      const result = streamText({
        model,
        instructions: askInstructions(ask, body.locale, body.page, turnContext?.text),
        ...(askProviderOptions(ask) ? { providerOptions: askProviderOptions(ask) } : {}),
        messages: [...history, { role: "user", content: userText }],
        tools,
        stopWhen: isStepCount(limits.maxToolSteps),
        maxOutputTokens: limits.maxOutputTokens,
        maxRetries: 1,
        onChunk: ({ chunk }) => {
          if (firstTextMs < 0 && chunk.type === "text-delta") firstTextMs = now() - t0;
        },
        onEnd: (event) => {
          const costUsd = stepsCost(ask, ask.model, event.steps);
          const timing = stepTiming(event.steps as readonly StepPerf[]);
          const latencyMs = now() - t0;
          noteSpend(costUsd);
          const toolCalls = runs.filter((r) => !UI_TOOLS.includes(r.name)).length;
          const handoff = runs.some((r) => r.name === HANDOFF_TOOL);
          const tokensIn = event.totalUsage.inputTokens ?? 0;
          const tokensOut = event.totalUsage.outputTokens ?? 0;
          log("ask.timing", { totalMs: latencyMs, preModelMs, firstTextMs, modelMs: timing.modelMs, toolMs: timing.toolMs, steps: timing.steps });
          ctx.waitUntil(
            logger.turn(
              {
                callerKey,
                traffic,
                slug: config.slug,
                status: "ok",
                code: "",
                country,
                latencyMs,
                toolCalls,
                costMicroUsd: Math.round(costUsd * 1_000_000),
                tokensOut,
                firstTextMs,
                preModelMs,
                modelSteps: event.steps.length,
                modelMs: timing.modelMs,
                toolMs: timing.toolMs,
              },
              {
                id: body.id,
                now: now(),
                locale: body.locale,
                page: body.page || null,
                country: country || null,
                callerKey: callerKey || null,
                model: event.response.modelId || ask.model,
                user: redact(userText),
                assistant: event.text,
                tools: runs,
                tokensIn,
                tokensOut,
                costUsd,
                cited,
                context: turnContext?.stored ?? null,
              },
              handoff,
            ),
          );
        },
      });
      writer.merge(toUIMessageStream({ stream: result.stream, onError: onStreamError }));
    },
    onError: onStreamError,
  });

  const token = await issueSession(secret, body.id, now(), (ask.sessionHours ?? ASK_DEFAULTS.sessionHours) * 3_600_000);
  return withCors(createUIMessageStreamResponse({ stream, headers: { "x-ask-session": token, ...quotaHeaders } }), origin);
}

interface SideCtx {
  origin: string;
  now: () => number;
  refuse: (code: AskErrorCode, headers?: HeadersInit) => Response;
  log: (event: string, fields?: Record<string, unknown>) => void;
}

/** `/ask/summary` (model summary for the lead form) and `/ask/lead` (lead sent flag). Session only, no Turnstile. */
async function handleSideRoute(
  path: string,
  raw: unknown,
  request: Request,
  env: Env,
  _ctx: ExecutionContext,
  config: McpConfig,
  deps: AskDeps,
  side: SideCtx,
): Promise<Response> {
  const { origin, now, refuse, log } = side;
  const ask = config.ask!;
  const id = isRecord(raw) && typeof raw["id"] === "string" && UUID_RE.test(raw["id"]) ? raw["id"].toLowerCase() : null;
  if (!id) return refuse("bad_request");
  const secret = env.ASK_SESSION_SECRET as string | undefined;
  const session = await verifySession(secret, id, request.headers.get("x-ask-session"), now());
  if (session === "expired") return refuse("session_expired");
  if (session !== "ok") return refuse("verify_failed");
  const db = env.ASK_DB;
  if (!db) return refuse("upstream");
  const convo = await getConversation(db, id);
  if (!convo) return refuse("bad_request");

  if (path === "/ask/lead") {
    await markLeadSent(db, id);
    return withCors(Response.json({ ok: true }), origin);
  }

  const last = lastSummary.get(id);
  if (last !== undefined && now() - last < SUMMARY_GAP_MS) return refuse("rate_limited", { "Retry-After": "300" });
  if ((await spentToday(db, now())) >= askLimits(ask).dailyBudgetUsd) return refuse("budget");
  if (!hasProviderKey(ask, env) && !deps.modelFor) return refuse("upstream");
  lastSummary.set(id, now());

  const messages = await getMessages(db, id);
  const locale: AskLocale = convo.locale === "en" ? "en" : "vi";
  const transcript = messages.map((m) => `${m.role === "user" ? "Visitor" : "Assistant"}: ${m.text}`).join("\n");
  try {
    const result = await generateText({
      model: (deps.modelFor ?? askModel)(ask.summaryModel ?? ask.model, ask, env),
      instructions: summaryInstructions(locale),
      ...(askProviderOptions(ask) ? { providerOptions: askProviderOptions(ask) } : {}),
      prompt: transcript,
      maxOutputTokens: 200,
      maxRetries: 1,
    });
    const costUsd = stepsCost(ask, ask.summaryModel ?? ask.model, result.steps);
    noteSpend(costUsd);
    await addCost(db, id, costUsd).catch(() => undefined);
    return withCors(Response.json({ summary: result.text.trim() }), origin);
  } catch (err) {
    log("ask.summary_error", { message: err instanceof Error ? err.message : String(err) });
    return refuse("upstream");
  }
}
