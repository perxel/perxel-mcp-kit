import type { Env } from "./env.js";
import type { ClientFamily } from "./caller.js";
import { KIT_VERSION } from "./version.js";

export type MetricStatus = "ok" | "error" | "invalid_input" | "unauthorized" | "forbidden" | "rate_limited";

export type Traffic = "internal" | "external";

/** Columns added in kit 0.11.0 (`blobs[10]` on). All optional: empty when not known. */
export interface RowExtras {
  /** The operator's own traffic or outside use. A label only: it changes nothing else. */
  traffic?: Traffic;
  /** The calling app's name and version, already cleaned (request-facts.ts). */
  clientName?: string;
  clientVersion?: string;
  /** MCP protocol revision, `YYYY-MM-DD`. */
  protocolVersion?: string;
  /** The caller's W3C trace id. */
  traceId?: string;
  /** Names of the inputs sent, never their values: only names of the tool's own schema, or `_unknown`. */
  inputs?: string[];
  /** Names of the inputs that were wrong. */
  invalidInputs?: string[];
  /** The JSON-RPC error code, when the answer is one. */
  rpcCode?: number;
}

export interface MetricRow extends RowExtras {
  callerKey: string; // "u:…" / "ip:…" / ""
  slug: string;
  tool: string; // "unknown" when the tool name wasn't found
  status: MetricStatus;
  code: string; // error code or ""
  client: ClientFamily | "ask"; // "ask": tool calls made by the Ask chat
  access: "public" | "private";
  auth: "anon" | "user";
  country: string;
  era: "modern" | "legacy";
  latencyMs: number;
  count: number; // result count, -1 when not a list
  bytes: number; // response bytes, -1 when unknown. For `ask.turn` rows: cost in micro-USD.
}

/**
 * Ask writes one extra row per turn with `tool: "ask.turn"`, `client: "ask"`: `status`
 * "ok" or "error" with the Ask error code in `code`. Doubles keep the tool-row layout:
 * double1 latencyMs (request to last token), double2 tool calls in the turn, double3 (the
 * `bytes` slot) cost in micro-USD, plus double4 output tokens, double5 ms to the first
 * answer text (-1: none), double6 ms of checks before the model call, double7 model steps
 * (0 on refusals and on rows written before these fields), double8 ms waiting on the model,
 * double9 ms in tools. Dashboard tool-call panels exclude these rows.
 */
export const ASK_TURN_TOOL = "ask.turn";

/**
 * One row per `tools/list` request, with `tool: "tools.list"`: a client
 * connecting (or starting a conversation) and reading the tool list. The
 * closest thing to counting connections on a stateless server, since 2026
 * clients send no `initialize`. Same blobs as a tool row (client, country,
 * era...); double1 latencyMs, double2 -1, double3 -1. Dashboard tool-call
 * panels exclude these rows; the Connections panel reads them.
 */
export const TOOLS_LIST_ROW = "tools.list";

function nameList(names: string[] | undefined): string {
  return [...new Set(names ?? [])].sort().join(",");
}

/** One Analytics Engine row, before it is laid out in columns (STANDARD.md, "Metrics row"). */
export interface Row extends RowExtras {
  callerKey: string;
  slug: string;
  tool: string;
  status: MetricStatus;
  code: string;
  client: ClientFamily | "ask";
  access: "public" | "private";
  auth: "anon" | "user";
  country: string;
  era: "modern" | "legacy";
  doubles: number[];
}

/**
 * The only place a row is written (another sink would be added here). Never
 * throws and never fails the request; no personal data in the row. Columns are
 * positional: never move one, only add at the end.
 */
export function writeRow(env: Env, row: Row): void {
  const analytics = env.METRICS;
  if (!analytics) return;
  try {
    // `basic` leaves the detail columns (`blobs[11]` to `blobs[17]`) empty; traffic stays.
    const full = String(env.METRICS_DETAIL ?? "").trim().toLowerCase() !== "basic";
    const detail = [
      row.clientName ?? "",
      row.clientVersion ?? "",
      row.protocolVersion ?? "",
      row.traceId ?? "",
      nameList(row.inputs),
      nameList(row.invalidInputs),
      row.rpcCode === undefined ? "" : String(row.rpcCode),
    ];
    analytics.writeDataPoint({
      indexes: [row.callerKey],
      blobs: [
        row.slug, row.tool, row.status, row.code, row.client, row.access, row.auth, row.country, row.era, KIT_VERSION,
        row.traffic ?? "external",
        ...(full ? detail : detail.map(() => "")),
      ],
      doubles: row.doubles,
    });
  } catch {
    // A metrics failure must never fail the request.
  }
}

export interface ToolsListRow extends RowExtras {
  callerKey: string;
  slug: string;
  status: MetricStatus;
  code: string;
  client: ClientFamily;
  auth: "anon" | "user";
  country: string;
  era: "modern" | "legacy";
  latencyMs: number;
}

export function recordToolsList(env: Env, row: ToolsListRow): void {
  const { latencyMs, ...rest } = row;
  writeRow(env, { ...rest, tool: TOOLS_LIST_ROW, access: "public", doubles: [latencyMs, -1, -1] });
}

export interface AskTurnRow extends RowExtras {
  callerKey: string;
  slug: string;
  status: "ok" | "error" | "rate_limited";
  code: string;
  country: string;
  latencyMs: number;
  toolCalls: number;
  costMicroUsd: number;
  tokensOut: number;
  /** Request start to the first answer text, -1 when no text was sent. */
  firstTextMs?: number;
  /** Request start to the model call: every check and read before it. */
  preModelMs?: number;
  /** Model calls in the turn (each tool round is one more). */
  modelSteps?: number;
  /** Time waiting on the model, all steps. */
  modelMs?: number;
  /** Time running tools, all steps. */
  toolMs?: number;
}

export function recordAskTurn(env: Env, row: AskTurnRow): void {
  writeRow(env, {
    callerKey: row.callerKey,
    slug: row.slug,
    tool: ASK_TURN_TOOL,
    status: row.status,
    code: row.code,
    client: "ask",
    access: "public",
    auth: "anon",
    country: row.country,
    era: "modern",
    traffic: row.traffic,
    doubles: [
      row.latencyMs,
      row.toolCalls,
      row.costMicroUsd,
      row.tokensOut,
      row.firstTextMs ?? -1,
      row.preModelMs ?? -1,
      row.modelSteps ?? 0,
      row.modelMs ?? -1,
      row.toolMs ?? -1,
    ],
  });
}

/** One row per `tools/call`: no tool arguments, emails, raw IPs, user ids, or tokens in it. */
export function recordToolCall(env: Env, row: MetricRow): void {
  const { latencyMs, count, bytes, ...rest } = row;
  writeRow(env, { ...rest, doubles: [latencyMs, count, bytes] });
}
