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
- Native `dm` tools are NOT declared here — they are built in and always registered
  under the virtual `dm` namespace.

## tiermap.json

Object mapping an **exposed** tool name (`<ns>_<toolname>` for downstreams, or
`dm_<toolname>` for native tools) to its tier entry.

```jsonc
{
  "stub_echo":        { "tier": 0,    "strategy": "passthrough" },
  "dm_wayback_fetch": { "tier": 2,    "strategy": "native" },
  "dm_market_daily":  { "tier": "1a", "strategy": "native" },
  "stub_search":      { "tier": "1b", "strategy": "requery",
                        "params": { "set": { "freshness": "{asof}" } } },
  "stub_fetch":       { "tier": 2,    "strategy": "resource",
                        "params": { "nativeTool": "dm_wayback_fetch",
                                    "argMap":  { "target": "url" } } }
}
```

- `tier` is one of `0 | "1a" | "1b" | 2`.
- `strategy` is one of `"passthrough" | "requery" | "resource" | "deny" | "native"`.
- `params` is optional and strategy-specific (see below). Malformed params abort
  startup with the offending tiermap key named.

### Strategies

- **`passthrough`** — forward to the downstream as-is. The result is scrubbed and
  cached. `params` unused.
- **`deny`** — return an MCP tool error, never forward. `params` unused.
- **`native`** — for the built-in `dm` tools (`dm_wayback_fetch`,
  `dm_market_daily`). Executes the in-process implementation. `params` unused. Every
  `dm_` tool still needs a `native` tiermap entry — fail-closed applies.
- **`requery`** (tiers 1a/1b) — re-issue the downstream call with a time bound.
  `params`: `{ "set": { "<argName>": "<value>" } }`. Each named arg is **overwritten
  or injected** on the outgoing call (the player's own value for that arg is always
  discarded). The token `{asof}` inside a value is replaced with `DM_ASOF`. Use this
  to pin a freshness / date / `to` argument a search or data tool respects.
- **`resource`** (tier 2) — reroute a downstream tool's call to a native tool without
  contacting the downstream. `params`: `{ "nativeTool": "dm_wayback_fetch",
  "argMap": { "<downstreamArg>": "<nativeArg>" } }`. `nativeTool` must be an exposed
  native tool (`dm_*`); `argMap` maps the downstream call's args onto the native
  tool's args.

### Fail-closed rule

A tool that is exposed (its downstream is mounted, or it is a native `dm` tool) but
has **no** entry in `tiermap.json` returns an MCP tool error on call. It is never
passed through. Every tool the player can reach must be explicitly classified.

## UNVERIFIED example: a ranked-search downstream (tier 1b)

Not shipped — this is the shape a real Brave-search-style downstream takes. The proxy
would mount the downstream and bind its search tool with a `requery` that forces the
freshness/date argument the API understands. The manager verifies these against the
real endpoint at review.

```jsonc
{
  "brave_search": {
    "tier": "1b",
    "strategy": "requery",
    "params": { "set": { "freshness": "{asof}", "to_date": "{asof}" } }   // UNVERIFIED: arg names depend on the downstream's schema
  }
}
```

## P3 retrocast files

- `pilot-downstreams.json` / `pilot-tiermap.json` — the config the P3 runner copies
  into each run's temp `DM_CONFIG_DIR` by default: an empty downstream list plus a
  tiermap mapping only the two native `dm_` tools (native-tools-only, no downstream
  mounted — that's what the pilot exercises). A `retrocast.example.json` run config can
  override the pair via `downstreams_file`/`tiermap_file`.
- `retrocast.example.json` — example runner config (`dates`, `player_model`,
  `instruments`, `horizon_days`, `player_timeout_min`, `out_dir`). See the README
  "Running a retrocast" section for the full runner/scorer walkthrough.

## Leak discipline (operator invariants)

- `DM_ASOF` is the only source of T. Never put a literal date in a tiermap value
  unless it is itself period-appropriate and static.
- Every outbound result — every strategy, including `native` — is scrubbed before it
  reaches the player and before it is written to the cache, so cached entries are
  scrubbed too. The scrubber is belt-and-braces; the per-tool tier strategy is the
  primary defence.
- Run `npm run leak-probe` after any config change to confirm the capsule still
  holds end to end (it drives the proxy over MCP and asserts on every result).
