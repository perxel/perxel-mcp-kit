# Changelog

## 0.10.0

- Keys for programs: the optional secret `MACHINE_KEYS` lets a program call a private MCP with a
  bearer key, as `machine:<name>`, with the scopes listed there and no email. Without the secret
  nothing changes. README "Keys for programs".
- The console lines carry the trace id of an incoming `traceparent` header.
- No clone-owned file changed.

Earlier releases: the commit messages of their tags.
