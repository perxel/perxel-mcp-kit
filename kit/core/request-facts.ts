/** What the metrics row reads from one request. Nothing here changes how the request is served. */
import { sha256Hex } from "./caller.js";
import type { McpConfig } from "./config.js";
import type { Env } from "./env.js";
import { same } from "./machine.js";
import type { Traffic } from "./metrics.js";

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
