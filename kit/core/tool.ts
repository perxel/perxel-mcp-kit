import type { z } from "zod";
import type { Env } from "./env.js";

export type Access = "public" | "private";

export interface ToolContext {
  env: Env; // the clone's Env (generic)
  auth: { userId: string; email?: string; scopes: string[] } | null; // null for anonymous
  requestId: string;
  log: (event: string, fields?: Record<string, unknown>) => void; // structured, no PII, no args
  /** Who is calling: "mcp" (a client on /mcp) or "ask" (the site's own chat). Lets a tool keep fields off the public MCP. */
  via?: "mcp" | "ask";
}

export interface ToolResult {
  data: unknown; // becomes JSON text content, and structuredContent too when the tool has an outputSchema
  count?: number; // items returned, for metrics doubles[1]; omit when not a list
}

export interface ToolDef<I extends z.ZodObject = z.ZodObject> {
  name: string; // snake_case, unique
  title: string;
  description: string; // what it returns, units, freshness, limits
  access: Access;
  scope?: string; // required when access === "private"; checked by the gate
  inputSchema: I;
  outputSchema?: z.ZodType;
  annotations?: { readOnlyHint?: boolean; openWorldHint?: boolean }; // default readOnlyHint: true
  example?: string; // one-line example question, shown on the docs page
  execute(input: z.infer<I>, ctx: ToolContext): Promise<ToolResult>;
}

export function defineTool<I extends z.ZodObject>(def: ToolDef<I>): ToolDef<I> {
  return def;
}

export type ToolErrorCode = "not_found" | "bad_input" | "upstream" | "unavailable";

/** A tool failure with a stable code for metrics. Anything else thrown becomes "internal". */
export class ToolError extends Error {
  readonly code: ToolErrorCode | "internal";
  /** For `bad_input`: which of the tool's inputs were wrong (names, for metrics). */
  readonly inputs: string[];
  constructor(code: ToolErrorCode | "internal", message: string, options?: { inputs?: string[] }) {
    super(message);
    this.name = "ToolError";
    this.code = code;
    this.inputs = options?.inputs ?? [];
  }
}
