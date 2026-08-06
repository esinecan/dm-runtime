# dm-runtime config

JSON has no comments, so this directory holds **valid example** config files and
this document explains their schema. The proxy loads `downstreams.json` and
`tiermap.json` from its config dir (default `./config`, override with the
`DM_CONFIG_DIR` env var).

## downstreams.json

Array of downstream MCP servers to mount. Each entry's tools are re-exposed on the
proxy as `<ns>_<toolname>`.

```jsonc
[
  {
    "ns": "stub",                       // required, [A-Za-z][A-Za-z0-9]*, unique
    "command": "node",                  // required, executable to spawn
    "args": ["dist/fixtures/stub-server.js"], // optional, argv for the executable
    "env": {                            // optional, extra env (merged over the inherited safe set)
      "STUB_COUNTER_FILE": ".cache/stub-counter.txt"
    }
  }
]
```

Notes:
- `env` is merged over the SDK's default inherited environment (PATH etc.), so you
  only need to set downstream-specific vars.
- Duplicate `ns` values are rejected at startup.

## tiermap.json

Object mapping an **exposed** tool name (`<ns>_<toolname>`) to its tier entry.

```jsonc
{
  "stub_echo": {
    "tier": 0,                 // 0 | "1a" | "1b" | 2
    "strategy": "passthrough", // "passthrough" | "requery" | "resource" | "deny"
    "params": {}               // optional, strategy-specific (unused in P1)
  }
}
```

Strategy behavior:
- `passthrough` — forward to the downstream as-is, with a response cache. (P1)
- `deny` — return an MCP tool error, never forward. (P1)
- `requery` / `resource` — parse and validate, but in P1 they execute as **deny**
  with a `TODO` log line on stderr. The freeze layer lands in P2.

### Fail-closed rule

A tool that is exposed (its downstream is mounted) but has **no** entry in
`tiermap.json` returns an MCP tool error on call. It is never passed through. This
is a leak-discipline invariant: every tool the player can reach must be explicitly
classified.
