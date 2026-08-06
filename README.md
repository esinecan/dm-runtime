# dm-runtime

MCP-in-the-middle, time-frozen proxy for retrocasting eval. The proxy mounts one or
more downstream MCP servers, re-exposes their tools under a namespace, and gates every
call through a per-tool **tier map** plus a response cache. It refuses to start unless
a frozen date `DM_ASOF` is set.

This repo implements **P1: the passthrough skeleton** — downstream mounting +
namespacing, fail-closed tier gating (passthrough + deny), and the response cache.
The freeze layer (requery/resource, the scrubber, native `wayback_fetch` /
`market_daily`) lands in P2. See `DESIGN.md` for the why and the full roadmap.

## Requirements

- Node.js >= 20 (developed on Node 22)
- No global installs; everything lives in `package.json`

## Quickstart

```bash
npm install
npm run build      # tsc: src/ -> dist/, test/fixtures/ -> dist/fixtures/
npm test           # builds, then runs the offline vitest suite
```

Run the proxy against the in-repo example config (which mounts the stub fixture):

```bash
DM_ASOF=2026-06-02 node dist/index.js
```

It speaks MCP over stdio. Without `DM_ASOF` (or with a non-ISO-date value) it exits
nonzero with a one-line message. `config/downstreams.json` and `config/tiermap.json`
are the loaded config; their schema is documented in [`config/README.md`](config/README.md).

### Environment variables

| Variable        | Default   | Purpose                                                        |
|-----------------|-----------|----------------------------------------------------------------|
| `DM_ASOF`       | required  | Frozen date `T`, ISO `YYYY-MM-DD`. Validated at startup.        |
| `DM_CONFIG_DIR` | `config`  | Directory holding `downstreams.json` + `tiermap.json`.          |
| `DM_CACHE_DIR`  | `.cache`  | Where passthrough response cache files are written (gitignored). |

## How it works

```
client (MCP) --stdio--> dm-proxy (this server)
                          ├─ mounts each downstream as an MCP client
                          ├─ re-exposes tools as <ns>_<toolname>
                          ├─ tier map gates every call (passthrough | deny | requery* | resource*)
                          └─ .cache/<sha256>.json for passthrough calls
```

- **Namespace**: each downstream entry has an `ns`; its tools are exposed as
  `<ns>_<toolname>`. Calls are routed back to the originating downstream.
- **Fail-closed**: a tool that is exposed but has **no** tiermap entry returns an MCP
  tool error (`isError: true`), never a passthrough. Every reachable tool must be
  explicitly classified.
- **Cache**: before a passthrough forward, the proxy checks
  `.cache/<sha256(toolname + canonical-json-args + DM_ASOF)>.json`. A hit returns the
  stored result without touching the downstream; a miss forwards, then writes. The
  `DM_ASOF` is part of the key, so the cache is per-date by construction.
- **`requery` / `resource`**: validated and accepted at startup, but in P1 they
  execute as **deny** with a `TODO:` line on stderr. The freeze layer lands in P2.

## Config file formats

See [`config/README.md`](config/README.md) for the full schema. In short:

`config/downstreams.json` — array of `{ ns, command, args?, env? }`:

```json
[
  {
    "ns": "stub",
    "command": "node",
    "args": ["dist/fixtures/stub-server.js"],
    "env": { "STUB_COUNTER_FILE": ".cache/stub-counter.txt" }
  }
]
```

`config/tiermap.json` — object of `<exposed tool name>` to
`{ tier, strategy, params? }`:

```json
{
  "stub_echo": { "tier": 0, "strategy": "passthrough" },
  "stub_add":  { "tier": 0, "strategy": "deny" }
}
```

`tier` is one of `0 | "1a" | "1b" | 2`; `strategy` is one of
`"passthrough" | "requery" | "resource" | "deny"`. Malformed values abort startup
with the offending key named.

## Mounting the proxy in a Claude Code / `.mcp.json`

Add the proxy as an MCP server. The harness connects to it over stdio; the proxy in
turn spawns whatever downstreams you declared. Example mounting the in-repo build:

```json
{
  "mcpServers": {
    "dm-runtime": {
      "command": "node",
      "args": ["/absolute/path/to/dm-runtime/dist/index.js"],
      "env": {
        "DM_ASOF": "2026-06-02",
        "DM_CONFIG_DIR": "/absolute/path/to/dm-runtime/config",
        "DM_CACHE_DIR": "/absolute/path/to/dm-runtime/.cache"
      }
    }
  }
}
```

For real use, point `config/downstreams.json` at the downstreams you want to freeze
(e.g. a brave-search server) and classify each exposed tool in `config/tiermap.json`.

## Testing

`npm test` builds then runs `vitest run`. The suite is fully offline and uses no API
keys: it spawns the compiled proxy + the in-repo stub fixture as child processes.
Coverage:

- tools mount namespaced and forward description + inputSchema unchanged
- a passthrough call round-trips through the downstream
- a repeat call is a cache hit (the stub's call counter does not advance)
- cache keys are per-date (same args, different `DM_ASOF` re-queries)
- an exposed-but-unmapped tool fails closed
- an explicit `deny` strategy fails closed
- `requery`/`resource` execute as deny in P1
- missing/invalid `DM_ASOF` exits nonzero
- a malformed tiermap exits nonzero, naming the offending key
- a duplicate downstream namespace is rejected at startup

The stub fixture (`test/fixtures/stub-server.ts`) exposes `echo` and `add` and writes
its received-call count to the file named by `STUB_COUNTER_FILE`, which is how the
cache-hit test proves the downstream was not contacted.

## Project layout

```
src/
  index.ts       entry: DM_ASOF check, config load/validate, start proxy
  asof.ts        DM_ASOF parse + validation (exits nonzero on bad input)
  config.ts      downstreams.json + tiermap.json loaders and validators
  proxy.ts       DmProxy: mount downstreams, namespace, tier-gate, cache
  cache.ts       sha256-keyed response cache
  canonical.ts   stable JSON stringify for cache keys
  log.ts         stderr-only logger (stdout is the MCP transport)
test/
  fixtures/stub-server.ts   tiny MCP stdio server (echo, add) + call counter
  proxy.test.ts             the acceptance suite
config/
  downstreams.json   example (mounts the stub)
  tiermap.json       example (passthrough on both stub tools)
  README.md          config schema reference
```

## Notes

- Pinned dependency: `@modelcontextprotocol/sdk` **1.30.0** (Server + Client + stdio
  transports, both sides). The proxy uses the SDK's low-level `Server` with direct
  `ListTools`/`CallTool` request handlers so it can forward arbitrary downstream
  input schemas verbatim.
- All human-facing diagnostics go to **stderr**; stdout is reserved for MCP.
- `.cache/` and `dist/` are gitignored.
