# dm-runtime

MCP-in-the-middle, time-frozen proxy for retrocasting eval. The proxy mounts one or
more downstream MCP servers, re-exposes their tools under a namespace, additionally
exposes built-in native tools, and gates every call through a per-tool **tier map**
plus a response cache and an outbound scrubber. It refuses to start unless a frozen
date `DM_ASOF` is set.

**P1 (passthrough skeleton)** and **P2 (the freeze layer)** are implemented here.
P2 adds: the `requery` and `resource` strategies, the native `dm_wayback_fetch` /
`dm_market_daily` tools, the outbound scrubber, and the `leak-probe` adversarial
check. See `DESIGN.md` for the why and the full roadmap (P3 = runner + scorer).

## Requirements

- Node.js >= 20 (developed on Node 22)
- No global installs; everything lives in `package.json`

## Quickstart

```bash
npm install
npm run build      # tsc: src/ -> dist/, test/fixtures/ -> dist/fixtures/
npm test           # builds, then runs the offline vitest suite (no network, no keys)
```

Run the proxy against the in-repo example config (mounts the stub + the native tools):

```bash
DM_ASOF=2026-06-02 node dist/index.js
```

It speaks MCP over stdio. Without `DM_ASOF` (or with a non-ISO-date value) it exits
nonzero with a one-line message. `config/downstreams.json` and `config/tiermap.json`
are the loaded config; their schema is documented in [`config/README.md`](config/README.md).

### Environment variables

| Variable           | Default   | Purpose                                                                  |
|--------------------|-----------|--------------------------------------------------------------------------|
| `DM_ASOF`          | required  | Frozen date `T`, ISO `YYYY-MM-DD`. Validated at startup.                  |
| `DM_CONFIG_DIR`    | `config`  | Directory holding `downstreams.json` + `tiermap.json`.                    |
| `DM_CACHE_DIR`     | `.cache`  | Where the response cache files are written (gitignored).                  |
| `DM_NATIVE_HTTP`   | unset     | Set to `mock` to serve offline, period-safe fixtures instead of network.  |
| `DM_DISABLE_SCRUB` | unset     | DEBUG ONLY. Disables the outbound scrubber (used by `leak-probe` break).  |

## How it works

```
client (MCP) --stdio--> dm-proxy (this server)
                          ├─ mounts each downstream as an MCP client, re-exposes <ns>_<tool>
                          ├─ registers native dm_wayback_fetch / dm_market_daily (no child proc)
                          ├─ tier map gates every call (passthrough|requery|resource|deny|native)
                          ├─ scrubber strips dates > T + archive URL wrappers from every result
                          └─ .cache/<sha256>.json (scrubbed result, per date)
```

- **Namespace**: each downstream entry has an `ns`; its tools are exposed as
  `<ns>_<toolname>`. Native tools are exposed as `dm_<toolname>`.
- **Fail-closed**: a tool that is exposed but has no tiermap entry returns an MCP
  tool error (`isError: true`), never a passthrough. Every reachable tool must be
  explicitly classified — native tools included.
- **Cache**: before any forward, the proxy checks
  `.cache/<sha256(toolname + canonical-json-args + DM_ASOF)>.json`. The cache key
  includes `DM_ASOF`, so it is per-date by construction. Cached entries are the
  already-scrubbed result, so a cache hit never re-leaks.

### Strategies (P2)

- **`passthrough`** — forward as-is, scrubbed + cached.
- **`deny`** — tool error, never forwarded.
- **`requery`** (tiers 1a/1b) — `params.set` overwrites/injects args on the outgoing
  call (the player's value for those args is always discarded); `{asof}` in a value
  is replaced with `DM_ASOF`. Use it to pin the freshness/date bound a search or data
  tool respects, so the player cannot lift the time bound.
- **`resource`** (tier 2) — `params.nativeTool` + `params.argMap` reroute a
  downstream tool's call to a native tool, remapping args. The downstream is not
  contacted.
- **`native`** — for the built-in `dm` tools.

### Native tools (virtual `dm` namespace)

- **`dm_wayback_fetch({ url })`** (tier 2) — resolves the URL to the nearest Wayback
  Machine snapshot at or before `DM_ASOF` (CDX query), fetches the raw original via
  the `id_` form (no archive banner), extracts readable text, and returns **only**
  `{ url, text }`. No snapshot timestamp, no archive URL. If no snapshot at or before
  T exists, it returns a period-authentic failure (`fetch failed: could not reach the
  page`) that never mentions archives, snapshots, or dates.
- **`dm_market_daily({ ticker, lookback_days? })`** (tier 1a) — daily OHLCV bars
  from the Yahoo Finance v8 chart API (keyless, requires a browser User-Agent),
  requested with `period1`/`period2` bounded to `[T - ~2*lookback_days, end of T]`
  and additionally truncated to rows with date <= T as belt-and-braces, returning
  the last `lookback_days` (default 90) as `{ ticker, bars: [{date,o,h,l,c,v}] }`.
  The response's `meta` object (present-day `regularMarketPrice`/`regularMarketTime`)
  is never read — only `timestamp[]` and `indicators.quote[0]` are parsed. Ticker is
  normalized (trim + uppercase). An unknown symbol, non-200 response, or malformed
  JSON returns a period-authentic `no data for symbol` error.

Both native tools take their HTTP fetcher by construction (config injection), so unit
tests run fully offline against recorded fixture payloads.

### Scrubber

Applied to **every** outbound tool result, all strategies included, before it reaches
the player and before it is written to the cache:

- (a) calendar dates strictly after T (ISO, dotted, slashed, month-name, HTTP-date)
  become `[…]`; dates on or before T pass through untouched.
- (b) `web.archive.org/web/<ts>/` (and `archive.org`) wrappers are stripped, leaving
  the original URL.
- (c) RFC 1123 / HTTP-date strings after T are redacted.

The scrubber is belt-and-braces; the per-tool tier strategy is the primary leak
defence.

## Verifying the capsule

- `npm test` — builds then runs `vitest run`. Fully offline, no API keys. Spawns the
  compiled proxy + the in-repo stub fixture, and unit-tests the scrubber and native
  tools with injected mock fetchers.
- `npm run leak-probe` — adversarial: spawns the built proxy, connects as an MCP
  client over stdio, and drives a battery through the MCP surface (list tools, call
  each native tool with probing inputs, hit a fail-closed path, verify a `requery`
  override). Asserts on every result: no date after `DM_ASOF` survives, no
  `archive.org` substring, no `[dm-runtime]` internals, unmapped call fails closed,
  and the requery override actually overwrote a player-supplied arg. Runs offline via
  `DM_NATIVE_HTTP=mock`. Exit 0 = the capsule holds; nonzero = a named violation.
  Set `DM_LEAK_PROBE_BREAK=1` to demonstrate detection: the mock emits leaky payloads
  and the proxy starts with `DM_DISABLE_SCRUB=1`, so a post-T date and an
  `archive.org` URL survive — the probe then exits nonzero naming them.
- `npm run smoke:live` — hits the REAL Wayback CDX + snapshot and the REAL Yahoo
  Finance v8 chart API for one hardcoded case each and prints results. **Not** part of
  `npm test`; it needs network and may fail without it.

### Test coverage

P1 (still green): namespaced mounting, passthrough round-trip, cache hit / per-date
cache key, fail-closed unmapped, explicit deny, missing/invalid `DM_ASOF`, malformed
tiermap naming the key, duplicate namespace.

P2 adds: requery arg override (player value overwritten, `{asof}` substitution, arg
injection), resource reroute via `argMap` (downstream untouched), native tools listed
and called offline (mock HTTP), native fail-closed, scrubber unit cases (keep <= T
incl. boundary; redact > T incl. boundary+1; wayback URL stripping), scrubbed-before-
cache, and malformed-params startup failures naming the key (resource missing
`nativeTool`, requery non-string `set` value). Native-tool happy/failure paths and the
scrubber are unit-tested directly with mocked HTTP.

## Config file formats

See [`config/README.md`](config/README.md) for the full schema (including `requery`
`set` params, `resource` `nativeTool`/`argMap` params, and the `native` strategy).

`config/downstreams.json` — array of `{ ns, command, args?, env? }`.

`config/tiermap.json` — object of `<exposed tool name>` to `{ tier, strategy, params? }`:

```json
{
  "stub_echo":        { "tier": 0,    "strategy": "passthrough" },
  "dm_wayback_fetch": { "tier": 2,    "strategy": "native" },
  "dm_market_daily":  { "tier": "1a", "strategy": "native" }
}
```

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

## Project layout

```
src/
  index.ts            entry: DM_ASOF check, config load/validate, native tools, start proxy
  asof.ts             DM_ASOF parse + validation (exits nonzero on bad input)
  config.ts           downstreams.json + tiermap.json loaders/validators (incl. native strategy)
  proxy.ts            DmProxy: mount downstreams, register native tools, strategy dispatch, cache
  cache.ts            sha256-keyed response cache
  canonical.ts        stable JSON stringify for cache keys
  scrub.ts            outbound scrubber: dates > T, archive URL wrappers, HTTP-dates
  log.ts              stderr-only logger (stdout is the MCP transport)
  native/
    types.ts          NativeTool interface, Fetcher type, periodError helper
    http.ts           real fetcher + DM_NATIVE_HTTP=mock fixture fetcher (+ leak-probe break)
    wayback.ts        dm_wayback_fetch: CDX nearest-snapshot, id_ fetch, text extraction
    market.ts         dm_market_daily: Yahoo v8 chart API parse, truncate at T, lookback window
    index.ts          native tool registry helpers (dm_ namespace)
test/
  fixtures/stub-server.ts   tiny MCP stdio server (echo, add) + call counter
  proxy.test.ts             the end-to-end acceptance suite (spawns proxy + stub)
  scrub.test.ts             scrubber unit cases (keep <= T, redact > T, archive stripping)
  native.test.ts            wayback_fetch / market_daily with mocked HTTP, fully offline
scripts/
  leak-probe.mjs      adversarial MCP client that drives the proxy and asserts no leaks
  smoke-live.mjs      live Wayback + Yahoo smoke (network required; not in npm test)
config/
  downstreams.json   example (mounts the stub)
  tiermap.json       example (passthrough stub + native dm tools)
  README.md          config schema reference (strategies, native, params)
```

## Notes

- Pinned dependency: `@modelcontextprotocol/sdk` **1.30.0** (Server + Client + stdio
  transports, both sides). The proxy uses the SDK's low-level `Server` with direct
  `ListTools`/`CallTool` request handlers so it can forward arbitrary downstream
  input schemas verbatim.
- All human-facing diagnostics go to **stderr**; stdout is reserved for MCP.
- `.cache/` and `dist/` are gitignored.
- Commits carry no AI-attribution trailers or footers (repo convention).
