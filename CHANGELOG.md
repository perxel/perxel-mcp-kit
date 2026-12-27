# Changelog

## 0.12.1

- Tests only: the kit's own tests also pass in an MCP that has Ask. `pnpm kit:update v0.12.1`, nothing else.

## 0.12.0

- Less CPU time on a fresh Worker's first call. The usual requests (`initialize`, `ping`,
  `notifications/initialized`, `tools/list`, `tools/call`) are answered by a small handler of the
  kit's own (`kit/core/light.ts`); everything else, wrong input included, goes to the SDK as before.
  The answers are the same, `kit/testing/light.test.ts` compares the two.
- **An MCP with Ask changes one line:** `createWorker(config, { ask })`, with `ask` from
  `kit/ask/index.js`. The Worker refuses to start without it. An MCP without Ask no longer carries
  the AI SDK and changes nothing.

## 0.11.0

Better metrics rows, and each tool result sent once.

- New columns in every row (`STANDARD.md`, "Metrics row"): own or outside traffic, app name and
  version, protocol version, trace id, names of the inputs used and of the wrong ones (never values),
  JSON-RPC error code. Existing columns keep their positions.
- Own traffic: `traffic: "internal"` in `mcp.config.ts`, or an `X-Api-Key` header matching the
  optional secret `INTERNAL_KEY_SHA256`. A label only. README "Your own traffic, and what a row holds".
- Optional var `METRICS_DETAIL="basic"` leaves the detail columns empty.
- `ToolError("bad_input", message, { inputs: [...] })` names the inputs a tool refused.
- **Changed:** a result is sent as JSON text only. `structuredContent` is sent only by a tool that
  declares an `outputSchema`.
- Dashboard: own traffic hidden by default (`?traffic=all` shows it), new "Apps" and "Inputs used"
  panels, wrong inputs in "Top problems".
- `pnpm eval` sends the key to this repo's own MCP or localhost, and finds a fact in the text result.

To update a clone:

1. `pnpm kit:update v0.11.0` (no dependency or clone-owned file changes needed).
2. Check every program that reads this MCP's results: one that reads only `structuredContent` must
   fall back to the JSON in `content[0].text`, or the tool it reads needs an `outputSchema`. Do this
   before deploying. Tests of your own that expect `structuredContent` need the same change.
3. `pnpm typecheck && pnpm test`, and `pnpm eval` as before.
4. To mark your own traffic, set `traffic: "internal"` or the secret `INTERNAL_KEY_SHA256`.
5. If your privacy text doesn't cover the new fields, set `METRICS_DETAIL` to `basic`.

## 0.10.0

- Keys for programs: the optional secret `MACHINE_KEYS` lets a program call a private MCP with a
  bearer key, as `machine:<name>`, with the scopes listed there and no email. Without the secret
  nothing changes. README "Keys for programs".
- The console lines carry the trace id of an incoming `traceparent` header.
- No clone-owned file changed.

Earlier releases: the commit messages of their tags.
