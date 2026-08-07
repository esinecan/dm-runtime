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
- **`native`** — for the built-in `dm` tools (`dm_wayback_fetch`, `dm_market_daily`,
  `dm_search`). Executes the in-process implementation. `params` unused. Every `dm_`
  tool still needs a `native` tiermap entry — fail-closed applies. `dm_search`
  additionally requires `BRAVE_API_KEY` in the environment whenever it is mapped —
  the proxy refuses to start otherwise (see "Native tools" below).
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

## Native tools

The virtual `dm` namespace, always available regardless of `downstreams.json`:

- **`dm_wayback_fetch({ url })`** (tier 2) — see README.md.
- **`dm_market_daily({ ticker, lookback_days? })`** (tier 1a) — see README.md.
- **`dm_search({ query, count? })`** (tier 1b) — calls the Brave Search API directly
  (`https://api.search.brave.com/res/v1/web/search`), bounded with
  `freshness=2000-01-01to<DM_ASOF>` so every result is dated at or before T by
  construction. `count` defaults to 10, clamped to a max of 20. Output is a hard
  allowlist: `{ results: [{ title, url, snippet, date }] }` — nothing else from the
  API response passes through (no `query`/`mixed` metadata). The API key travels
  only in the `X-Subscription-Token` request header, read from `BRAVE_API_KEY` at
  startup — never the URL, never logged, never cached. **Startup requirement**: if
  `dm_search` is mapped in the tiermap, `BRAVE_API_KEY` must be set or the proxy
  exits nonzero immediately (fail loud, not a silent mid-eval degrade). Failures
  (non-200, malformed JSON, network error) are a flat period-authentic "search
  unavailable" — no mention of Brave/API/keys ever reaches the player.

**Dropped route (07.08 recon):** v0's original plan routed search through the box's
brave-search MCP server as a downstream under a `requery` strategy (the "UNVERIFIED
example" that used to live in this section). Recon killed that: that downstream's
tool schema exposes only `query`/`count`/`offset` — no freshness argument to inject,
so a `requery` override had nothing to bind to. The Brave HTTP API itself DOES honor
a `freshness` range directly (verified live 07.08 with the box's key: a bounded query
returned results dated entirely inside the window), so `dm_search` calls it directly
as a native tool instead.

## P3 retrocast files

- `pilot-downstreams.json` / `pilot-tiermap.json` — the config the P3/P4/P5 runner
  copies into each run's temp `DM_CONFIG_DIR` by default: an empty downstream list
  plus a tiermap mapping the three native `dm_` tools (native-tools-only, no
  downstream mounted — that's what the pilot exercises; P5 added `dm_search`, so
  running the pilot now requires `BRAVE_API_KEY` in the runner's own environment). A
  `retrocast.example.json` run config can override the pair via
  `downstreams_file`/`tiermap_file`.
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
