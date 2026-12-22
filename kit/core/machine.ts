/**
 * Keys for programs that call this MCP without a person signing in. Optional: the secret
 * `MACHINE_KEYS` is JSON of name to `{ "sha256": "<hex of the key>", "scopes": [...] }`.
 * Only the hash is stored here. Without the secret nothing changes.
 */

export interface Machine {
  name: string;
  scopes: string[];
}

interface Entry {
  sha256?: unknown;
  scopes?: unknown;
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Compares without stopping at the first difference. */
function same(a: string, b: string): boolean {
  let diff = a.length ^ b.length;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i % (b.length || 1));
  return diff === 0;
}

/** The machine this `Authorization` header belongs to, or null (then the sign-in decides). */
export async function machineFor(keys: unknown, authorization: string | null): Promise<Machine | null> {
  if (typeof keys !== "string" || !keys || !authorization) return null;
  const token = /^Bearer +(\S+) *$/i.exec(authorization)?.[1];
  if (!token) return null;
  let entries: [string, Entry][];
  try {
    entries = Object.entries(JSON.parse(keys) as Record<string, Entry>);
  } catch {
    return null;
  }
  const hash = await sha256Hex(token);
  let found: Machine | null = null;
  for (const [name, e] of entries) {
    if (typeof e?.sha256 !== "string" || !Array.isArray(e.scopes)) continue;
    if (same(hash, e.sha256.toLowerCase()) && /^[a-z0-9-]+$/.test(name)) {
      found = { name, scopes: e.scopes.filter((s): s is string => typeof s === "string") };
    }
  }
  return found;
}

/** The trace id of a W3C `traceparent` header, so one request can be followed across Workers. */
export function traceIdOf(traceparent: string | null): string | null {
  const id = /^[0-9a-f]{2}-([0-9a-f]{32})-[0-9a-f]{16}-[0-9a-f]{2}$/.exec(traceparent ?? "")?.[1];
  return id && !/^0+$/.test(id) ? id : null;
}
