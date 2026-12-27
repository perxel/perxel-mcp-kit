# MCP Standard (SSOT)

Every MCP built from this kit follows this checklist. The kit enforces it; clones inherit it via `pnpm kit:update`.

## Protocol

- `@modelcontextprotocol/server` v2, spec 2026-07-28, stateless (`createMcpHandler`), with the default fallback for 2025-era clients.
- MCP endpoint is `POST /mcp` on the Worker's custom domain; `GET`/`DELETE /mcp` answer 405 (SDK default).
- `GET /` is a docs page generated from the tool definitions; `GET /health` reports version and source status.
- The MCP URL users paste is `https://<host>/mcp`; one-level subdomains of a zone in your account (covered by the free Universal SSL certificate).
- Infrastructure per MCP: one Worker on one custom domain (`/mcp`, `/`, `/health`, OAuth, `/dash`); per account: one shared metrics-proxy Worker with no public URL. `workers_dev` and `preview_urls` stay off. No containers, no hosted Inspector (README → Infrastructure).

## Tools and token rules

- 5–10 tools per MCP; past ~15–20, model tool selection gets worse.
- Each tool declares `access: "public" | "private"` plus a scope when private.
- Tools are read-only by default; write tools carry different risk and liability (price separately).
- Only what a tool returns reaches the AI and costs tokens:
  - List and search tools return compact items only: title, slug, a short excerpt, URL and category. Never full text. A search tool may add `passages` to its top few hits: at most 2 paragraphs of about 400 characters that match the query (`passages()` in `kit/core/search.ts`), so a question can be answered without a detail call.
  - Full text comes only from a detail tool, for one item (e.g. `get_insight(slug)`).
  - Every list has a `limit` with a small default (e.g. 5, max 20).
  - No "dump everything" tool. Even `list_all` returns titles and slugs only.
- A typical question (one search, maybe one detail) is ~1–4k tokens.
- Unknown is `null`, not 0; state units (VND) and freshness in descriptions.
- Never put upstream admin keys in the MCP Worker (a narrow shared secret only).
- Data goes straight into model context: treat descriptions/reviews as untrusted (prompt injection).

## Auth

- OAuth via `@cloudflare/workers-oauth-provider`: CIMD and DCR both on, PKCE S256, refresh-token rotation, RFC 9207.
- Sign-in is Cloudflare Access for SaaS as OIDC (email one-time code), kept in one file (`kit/core/access.ts`) so it can be swapped.
- Lazy authentication on one server: public calls pass through; a private call without a valid token is a real HTTP 401 with `WWW-Authenticate: Bearer resource_metadata=..., scope=...` so Claude shows a Connect card (a 200 tool error does not start sign-in); a token without the needed scope is 403 `insufficient_scope`.
- Owner-only MCP: `requireAuth: true` in `mcp.config.ts` makes every `/mcp` request need a token (initialize and tools/list included, the 401 naming every scope), so Claude asks to sign in when the connector is added; the docs page then lists no tools. A request naming no scope (claude.ai sends none) is offered every scope on the consent page.
- Claude requirements: redirect URIs `https://claude.ai/api/mcp/auth_callback` plus port-agnostic `http://localhost/callback` and `http://127.0.0.1/callback`; `resource` exactly equals the MCP URL; token endpoint accepts form-urlencoded; discovery/registration/token answer in under 10 s, refresh in under 30 s; `invalid_grant` for dead refresh tokens.
- v1 supports Claude only (claude.ai web, Desktop, mobile, Claude Code).

## Limits

- 60/min per caller (salted IP hash, rotating daily on Vietnam time) when anonymous, per user when signed in.
- 600/min shared bucket for Anthropic's cloud range `160.79.104.0/21` (claude.ai calls from a few IPs on behalf of many users; a per-IP limit alone is wrong).
- Over the limit: HTTP 429, `Retry-After: 60`, JSON-RPC error `-32000`.
- Rate-limiter `namespace_id`s are unique per Cloudflare account: change per MCP.
- Run production on Workers Paid, not free (the free 10 ms CPU cap per request is a real risk).

## Where the answers come from (decided 2026-12-27)

One API per project. The website and the MCP both ask it; rules and data exist once.

```
browser  -->  website Worker: pages are plain files; public routes only from one list, each with a caller, a limit and a most
AI app   -->  MCP Worker: names, descriptions, input checks, limits  -- service binding -->  the API's private entry point
```

- **Data in files** (Shuttlepedia, OpenWallet): the API is in the website's Worker. Data and rules are bundled and prepared while it starts, because startup is not counted in a call's CPU time. The MCP asks a named `WorkerEntrypoint` called `Internal`: it has no public address.
- **Data in a database** (OpenRace): the API is its own Worker, so it can run next to the database (`placement: smart`). The website and the MCP ask it over service bindings. Moving it into the website's Worker would make one of the two slower.
- The MCP Worker holds no rules, no data and no second copy of an engine.
- No public file, page or answer holds the whole dataset. The build checks it.
- A change to both sides: release the API first, then the MCP. Calls use only names both versions know.

Calls over the free plan's 10 ms of CPU, live, 27 December 2026:

| | Before | After: the MCP | After: the API |
| --- | --- | --- | --- |
| Shuttlepedia | 27 of 40 | 1 of 40 | 0 of 24 |
| OpenWallet | 29 of 38 | 13 of 42 | 21 of 42 (rankings) |
| OpenRace (kit only) | 25 of 40 | 1 of 39 | 10 of 55 |

The rows compare each project with itself; the mix of calls differs between projects, and for OpenWallet and OpenRace also between columns.

## Static JSON source

- One JSON file generated at site build time (listed items only, body as plain text), re-checked on a ~10 min interval with conditional requests.
- Loading order per Worker instance (`kit/core/static-source.ts`): fresh memory → conditional fetch (`If-None-Match`; a 304 keeps memory) → stale memory → KV last-good copy → clear error. KV is written only when the ETag or body hash changed.
- Private data: read the file from an R2 binding instead of a URL (`r2: { bucket, key }`, kit v0.4.0). Same order; the object's ETag stands in for the HTTP one.
- Recommended shape (`kit/core/search.ts` works over it):

```json
{ "version": 1, "generatedAt": "ISO",
  "site": { "name": "...", "url": "...", "email": null, "phone": null, "address": null, "socials": {} },
  "items": [ { "type": "...", "slug": "...", "title": "...", "excerpt": "≤300 chars", "url": "...",
               "category": "...", "date": "YYYY-MM-DD or null", "tags": [], "body": "plain text" } ] }
```

- Search ignores Vietnamese diacritics (`kit/core/fold-text.ts`); list/search results are compact items (no `body`, optional matching `passages` on the top hits); full text comes only from a get-by-slug detail tool.

## Metrics row

One `writeDataPoint` per `tools/call` (`tools/list` and Ask turns add their own rows, below), written in `ctx.waitUntil`, never failing the request.

| Field | Content |
|---|---|
| `indexes[0]` | caller key: `u:` + first 16 hex of SHA-256(salt + userId) when signed in, else `ip:` + first 16 hex of SHA-256(salt + ip + Vietnam date) |
| `blobs[0]` | slug |
| `blobs[1]` | tool name (`unknown` if not found) |
| `blobs[2]` | status: `ok`, `error`, `invalid_input`, `unauthorized`, `forbidden`, `rate_limited` |
| `blobs[3]` | error code or `""` |
| `blobs[4]` | client family: `claude-ai` (IP in Anthropic range), `claude-code`, `chatgpt` (`openai-mcp`), `cursor`, `vscode`, `inspector`, `other` (from 2026 client identity `clientInfo.name`, else User-Agent), `ask` (called by the Ask chat) |
| `blobs[5]` | access: `public` or `private` |
| `blobs[6]` | auth: `anon` or `user` |
| `blobs[7]` | country (`request.cf.country` or `""`) |
| `blobs[8]` | protocol era: `modern` or `legacy` |
| `blobs[9]` | kit version (from `kit/VERSION`) |
| `doubles[0]` | latency ms |
| `doubles[1]` | result count, `-1` when not a list |
| `doubles[2]` | response bytes |

Kit 0.11.0 added `blobs[10]` to `blobs[17]`, empty on older rows. Columns never move; new ones go at the end.

| Field | Content |
|---|---|
| `blobs[10]` | traffic: `internal` (the operator's own: `traffic: "internal"` in `mcp.config.ts`, or `X-Api-Key` hashing to the secret `INTERNAL_KEY_SHA256`) or `external`. A label only: it skips no rate limit, scope or sign-in |
| `blobs[11]`, `blobs[12]` | app name and version: `clientInfo`, else the first `product/version` of the User-Agent; printable ASCII, 40 and 20 characters; empty when it holds an `@` or repeats the caller's IP or a credential |
| `blobs[13]` | MCP protocol version (`YYYY-MM-DD`) from `_meta`, else the `MCP-Protocol-Version` header |
| `blobs[14]` | W3C trace id from `params._meta.traceparent`, else the `traceparent` header (the console line uses the same) |
| `blobs[15]` | names of the inputs sent, sorted, comma-separated; only names in the tool's own input schema, anything else is `_unknown` |
| `blobs[16]` | names of the inputs that were wrong: the ones the schema refused, or those a tool gives with `new ToolError("bad_input", message, { inputs: [...] })` |
| `blobs[17]` | JSON-RPC error code, when the answer is one |

The var `METRICS_DETAIL="basic"` leaves `blobs[11]` to `blobs[17]` empty and keeps `blobs[10]`; the default is `full`. Use it while an MCP's privacy text doesn't cover those fields.

Never argument values, emails, raw IPs, user ids, tokens or header values beyond the ones above. 401/403/429 on a `tools/call` also produce a row.

Each `tools/list` request adds one row with `blobs[1]` = `tools.list` (a client connecting or starting a conversation; 2026 clients send no `initialize`), status `ok` or `error` (code `http_<status>`), the same client, auth, country and era blobs, `blobs[5]` = `public`, `doubles[0]` = latency, `doubles[1]` and `doubles[2]` = `-1`. The dashboard's Connections panel counts the `ok` ones by client; tool-call panels exclude them.

Ask adds one row per turn with `blobs[1]` = `ask.turn`, `blobs[4]` = `ask`, status `ok` / `error` / `rate_limited` and the Ask error code in `blobs[3]`; `doubles[1]` = tool calls in the turn, `doubles[2]` = cost in micro-USD (this slot is bytes on tool rows), `doubles[3]` = output tokens, `doubles[4]` = ms from the request to the first answer text (`-1`: none), `doubles[5]` = ms of checks before the model call, `doubles[6]` = model steps (`0` on refusals and on rows written before these fields existed), `doubles[7]` = ms waiting on the model, `doubles[8]` = ms in tools; `doubles[0]` is the request to the last token. Dashboard tool-call panels exclude `ask.turn` and `tools.list` rows.

### OpenTelemetry names

The columns follow the naming of the [OpenTelemetry semantic conventions for MCP](https://github.com/open-telemetry/semantic-conventions-genai/blob/main/docs/mcp/README.md) (status Development, so names may still change), not its transport: nothing is exported as OpenTelemetry. To reuse the data elsewhere, map it like this (`blob1` is `blobs[0]`, `double1` is `doubles[0]`; leave empty values out):

| Column | Name |
|---|---|
| `timestamp` | `time` (ISO 8601, UTC) |
| `index1` | `perxel.caller` |
| `_sample_interval` | `perxel.sample_interval` (calls the row stands for: sum it, never count rows) |
| `blob1` | `service.name` |
| `blob2` | a tool: `mcp.method.name` = `tools/call` and `gen_ai.tool.name`; `tools.list`: `mcp.method.name` = `tools/list`; `ask.turn` and other events: `perxel.event` |
| `blob3` | `perxel.status`; when not `ok` also `error.type` (`blob4`, or `blob3` when `blob4` is empty) |
| `blob4` | `perxel.error.code` |
| `blob5` | `perxel.client.family` |
| `blob6` | `perxel.tool.access` |
| `blob7` | `perxel.auth` |
| `blob8` | `perxel.client.country` |
| `blob9` | `perxel.mcp.era` |
| `blob10` | `perxel.kit.version` |
| `blob11` | `perxel.traffic` |
| `blob12`, `blob13` | `perxel.client.name`, `perxel.client.version` |
| `blob14` | `mcp.protocol.version` |
| `blob15` | `trace_id` |
| `blob16`, `blob17` | `perxel.input.names`, `perxel.input.invalid` (arrays) |
| `blob18` | `rpc.status_code` |
| `double1` | `mcp.server.operation.duration`, in seconds |
| `double2`, `double3` | `perxel.result.count`, `perxel.response.bytes` (left out when -1) |

On `ask.turn` rows the doubles are `perxel.ask.tool_calls` (`double2`), `perxel.ask.cost_micro_usd`, `perxel.ask.tokens_out`, `perxel.ask.first_text_ms`, `perxel.ask.pre_model_ms`, `perxel.ask.model_steps`, `perxel.ask.model_ms` and `perxel.ask.tool_ms` (`double9`).

- Analytics Engine: one dataset per MCP (`mcp_<slug>`, `-` → `_`), 3-month retention.
- Static JSON sources additionally keep a last-good copy in KV, written only when content changes.

## Monitoring

- Workers Logs: structured JSON lines (`console.log(JSON.stringify(...))`), no personal data, no tool arguments; a `tools/call` for a tool that doesn't exist logs `unknown_tool` with the asked-for name (printable ASCII, 64 chars max), never in the metrics row.
- `/health` returns `{ok, name, slug, version, kit, sources}`, loading each live source first; `ok` is false (HTTP 503) only when a required source is `empty`. Each source reports where its copy came from (`memory`, `fetch` or `kv-fallback`) so a stale fallback is visible.
- Dashboard served by the MCP Worker at `DASH_PATH` (default `/dash`, `off` disables): fixed panels over the metrics row, server-rendered, no client JS. Own traffic (`blobs[10]` = `internal`, or client family `internal`) is hidden unless `?traffic=all`. Its SQL is built in `kit/core/dash.ts`, never taken from the request.
- The dashboard is private twice over: a Cloudflare Access self-hosted app on `<host>/dash`, and the Worker re-verifying the `Cf-Access-Jwt-Assertion` (signature, `DASH_ACCESS_AUD`, issuer, expiry). Missing config fails closed (503); only local dev (localhost `MCP_PUBLIC_URL`) skips it. Opt-out for a public demo: `DASH_PUBLIC="true"` serves `/dash` with no sign-in (delete the Access app too; setup skips it). Anything else keeps it private.
- Data reaches the dashboard only through the account's metrics proxy (service binding `METRICS_PROXY`), which holds the only Analytics Engine token and scopes each MCP's `DASH_PROXY_KEY` to its own dataset.

## Ask (when `config.ask` is set)

- Public tools only, plus `ask.tools` (chat only: never on `/mcp`, in `tools/list` or on the docs page); the anonymous `ToolContext` (`auth: null`). `ToolContext.via` is `"ask"` here and `"mcp"` on `/mcp`, so a shared tool can keep a field off the public MCP.
- Every visitor message redacted before D1 and before `/ask/summary`; raw text goes to the model only.
- Message text deleted after `retentionDays` (default 90) by the daily cron; `caller_key` nulled with it.
- Turnstile on a conversation's first turn, an HMAC session after it; exact-origin CORS (`allowedOrigins`), localhost only when the Worker itself is local.
- Caps: user messages per conversation, input length, output tokens, tool steps, per-IP per minute, a daily USD budget (soft), optional questions per visitor and per IP per Vietnam day (signed visitor id, counted in D1); a credit or spend limit on the provider key (hard).
- OpenRouter with `provider.data_collection: "deny"`, or Anthropic's API directly (`provider: "anthropic"`); cost summed over steps (OpenRouter's reported cost, or Anthropic usage priced from `ANTHROPIC_PRICES` / `ask.pricing`; an unpriced model fails validation).
- `/dash/conversations` behind its own Access app plus the JWT re-check, regardless of `DASH_PUBLIC`; actions are same-origin POSTs. The public dashboard shows counts and topics, never text.
- No production Langfuse or other third-party logging by default; another sink goes through `AskLogger` (`kit/ask/logger.ts`).

## Tests

- `pnpm typecheck && pnpm test` passes after every change; never delete or weaken a test to make it pass.
- Unit tests per tool; protocol test (tool list, schemas, a call, a validation error, 2025-client compatibility) runs against the clone's own config; gate tests (200 / 401 / 403); eval questions in `evals/` run against `wrangler dev` or a deployed URL.
- Eval, inspect and dev clients only ever point at `localhost`/`127.0.0.1` unless `--allow-remote` is passed.

## Costs (checked 2026-09-30)

- Workers Paid $5/month: 10M requests then $0.30/M, 30M CPU-ms then $0.02/M. Covers the MCPs, KV and the proxy at small scale. No containers.
- Zero Trust: 50 free users shared across all MCPs in the account (sign-in users plus dashboard viewers), then ~$7/user/month.
- LLM tokens are paid by the user's AI subscription, not by the MCP. Ask is the exception: its model calls are paid through the OpenRouter or Anthropic key on the Worker (per-answer cost in `/dash`: OpenRouter's reported cost, or Anthropic usage priced from the kit's table; exact billing in the provider's own usage page). D1, Turnstile and the cron fit the free tiers at small traffic.

## Dev rules

- Never deploy, log in to, or change a Cloudflare account from a dev machine without asking (`wrangler deploy`, `secret put`, `kv namespace create`, DNS/dashboard changes).
- `pnpm setup:cloudflare` (kit/setup) creates and deploys everything from one Global API Key in `.dev.vars`. Run `--dry-run` first; the key stays in `.dev.vars`, is never committed, and never reaches the Worker.
- Never point a local client at a production URL by accident: `pnpm eval` and `pnpm inspect` refuse non-local URLs unless `--allow-remote` is passed.
- The MCP Inspector is a local dev tool only (it's a Node app with an open fetch proxy); never deploy it.
- Clones never edit `kit/`; kit changes land via `pnpm kit:update`.
- Pinned versions only; the installed `.d.ts` types win over any doc when an API name differs.
- Don't touch other repos from an MCP repo without asking.
