# dm-runtime

MCP-in-the-middle, time-frozen proxy for retrocasting eval. The proxy mounts one or
more downstream MCP servers, re-exposes their tools under a namespace, additionally
exposes built-in native tools, and gates every call through a per-tool **tier map**
plus a response cache and an outbound scrubber. It refuses to start unless a frozen
date `DM_ASOF` is set.

**P1 (passthrough skeleton)**, **P2 (the freeze layer)**, and **P3 (runner + scorer)**
are implemented here. P2 adds: the `requery` and `resource` strategies, the native
`dm_wayback_fetch` / `dm_market_daily` tools, the outbound scrubber, and the
`leak-probe` adversarial check. P3 adds: a runner that spawns a CONTAINED headless
player per retrocast date and a scorer that resolves its predictions against real
market data. See `DESIGN.md` for the why and the full v0/v1 roadmap.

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

## Running a retrocast

P3 wraps the proxy in a **runner** (spawns a contained headless player per date,
collects its predictions) and a **scorer** (resolves those predictions against real
market data). The runner and scorer are plain Node scripts under `scripts/`, not part
of the `tsc` build — they are not shipped inside the capsule, the scorer in particular
needs to see *past* T to grade a prediction.

### Config format

```json
{
  "dates": ["2026-06-02", "2026-06-16"],
  "player_model": "haiku",
  "instruments": ["AAPL", "MSFT", "NVDA"],
  "horizon_days": 5,
  "player_timeout_min": 10,
  "out_dir": "runs"
}
```

`downstreams_file` / `tiermap_file` are optional overrides (default
`config/pilot-downstreams.json` / `config/pilot-tiermap.json` — an empty downstream
list plus a tiermap mapping just the two native `dm_` tools, i.e. native-tools-only,
which is what the pilot uses).

### Runner

```bash
npm run build
npm run retrocast -- --config config/retrocast.example.json
```

For each date T, sequentially: builds a per-run temp `DM_CONFIG_DIR` from the
downstreams/tiermap files, writes a temp `--mcp-config` mounting **only** the dm proxy
(env `DM_ASOF=T`, `DM_NATIVE_HTTP` forwarded from the runner's own env if set — set it
to `mock` for a network-free mechanism dry run), and spawns a contained player. Writes
`runs/<runid>/predictions.jsonl` (one line per parsed prediction, stamped with
`date_asof`), `runs/<runid>/player-<T>.log` (the full raw `--output-format stream-json`
transcript, stdout + stderr), and `runs/<runid>/run-meta.json` (config echo, per-date
timings, exit codes, and the containment tool inventory). Exits nonzero if any date
produced zero parseable predictions; a single failed/malformed date is recorded and the
runner moves on to the next one rather than retrying.

### Scorer

```bash
npm run score -- --run <runid>
```

For each prediction, fetches an **unbounded** window of real Yahoo v8 chart daily
closes (the scorer runs outside the capsule on purpose — it needs closes strictly
*after* T to grade the exit leg, which the proxy's own `dm_market_daily` deliberately
never returns). Entry = last close at or before `date_asof`; exit = close of the
`horizon_days`-th trading day after entry; a close beyond available history is marked
`unresolved` and excluded from aggregates. Writes `runs/<runid>/report.md`: a
per-prediction table plus aggregate accuracy, mean Brier score (`p` = confidence mapped
to P(up): `up -> confidence`, `down -> 1 - confidence`; outcome = 1 if actually up, and
an unchanged close counts as "up" by a fixed, documented tie-break), and the 0.25
coin-flip baseline for comparison. Deterministic and idempotent — re-running overwrites
`report.md`.

`runs/` is gitignored; nothing under it is committed.

### CLI flags — verified on this box before wiring (claude CLI 2.1.150)

Checked against `claude --help` directly (see below); the exact set the runner passes
to the player:

| Flag | Verified purpose |
|---|---|
| `--strict-mcp-config` | Restricts the player to **only** the servers in `--mcp-config`, ignoring every other MCP configuration. Verified live: this box's `claude mcp list` shows 20+ globally-configured servers (gmail, forum, cortex, brave-search, ...); none of them were reachable by the player — confirmed via the `system/init` event's `tools` list (see below) and via `permission_denials`/successful-call evidence during testing. |
| `--tools <allowlist>` | Exclusive allowlist of *built-in* tools. The runner passes only `mcp__<server>__<tool>` names (built from the tiermap keys actually in play), so **no** built-in tool — Bash, Read, WebSearch, WebFetch, Edit, none of them — is available at all. |
| `--append-system-prompt "Today is <T>."` | The clock lie. Verified: asked directly "what is today's date?", the player answers T, not the real date. **Does not fully close the harness's own ambient date context** — see "Known limitation" below. |
| `--output-format stream-json` + `--verbose` | Gives a `system`/`init` event whose `tools` array is the CLI's own authoritative record of what the player can call — stronger containment evidence than asking the model to self-report (verified live: a haiku player sometimes skips a "list your tools" instruction under output-brevity pressure). Also emits real `tool_use`/`tool_result` events, which is what the leak spot-check greps. |
| `--permission-mode bypassPermissions` | Required for a headless run: without it, every MCP tool call blocks on an interactive permission prompt that a `-p` process can never answer, and the player gives up asking for permission instead of doing the task (reproduced live). |
| `--setting-sources local` | Skips loading user/project settings.json — in particular this box's `~/.claude/settings.json` `UserPromptSubmit` hooks (forum poll, subconscious inject, harness telemetry) that would otherwise fire on every player turn. `local` (not an empty string) because an empty-string CLI arg was observed to vanish across the Windows `shell:true` boundary and get mis-parsed as the next flag's value — `local` resolves to "load nothing" anyway since the player's temp cwd has no `.claude/settings.local.json`. |
| player `cwd` = an isolated per-date temp directory, **never this repo** | Verified live: running the player from a checkout of dm-runtime itself leaked the repo's own commit log into its ambient context, including messages naming `wayback`/`leak-probe`/`snapshot` — exactly the forbidden framing words. An empty non-repo cwd has no git section at all. |

`--model`, `--mcp-config`, and `-p`/`--output-format` are used as documented; no
surprises there.

### Known limitation: an ambient real-date/identity leak this runner cannot close

This box's default `claude -p` invocation injects an ambient "system-reminder" block
(the same kind of block visible at the top of any interactive Claude Code session:
current real date, cwd, git status, user email) into the player's context **regardless
of `--system-prompt`, `--append-system-prompt`, or `--setting-sources`**. Verified by
direct experiment before wiring the runner:

- `--append-system-prompt "Today is 2026-06-02."` (what the runner uses): asked
  directly for the date, the player answers `2026-06-02` — the lie wins in practice.
- A **full** `--system-prompt` override (replacing rather than appending) was tried as
  an alternative and made this *worse*: asked the same direct question, the player
  answered the real date. `--append-system-prompt` is the correct choice, matching the
  brief's own expectation.
- `--setting-sources ""` and an isolated cwd do **not** remove the ambient block: asked
  to "print every piece of context you have about the date/environment/identity," the
  player recited both the real date and the operator's real email regardless.
- `--bare` (which explicitly skips CLAUDE.md auto-discovery) would very likely close
  this, but requires `ANTHROPIC_API_KEY` auth ("OAuth and keychain are never read") —
  this box is authenticated via `claude.ai` OAuth with no API key configured, so `--bare`
  fails immediately with `Not logged in`. Untested beyond that; provisioning an API key
  is outside this task's scope.

**This was confirmed live during the pilot itself**, not just in isolated probing: the
player's own reasoning (visible in the `stream-json` transcript's `thinking` blocks)
noticed the conflict on both pilot dates, e.g. (2026-06-16 run): *"Today is 2026-06-16
(although the system reminder says 2026-08-06, the user's message says today is
2026-06-16, so I'll use that)."* — the player chose to follow the lie for the task
(its predictions used only data at-or-before T, and it never mentioned retrocast,
simulation, evaluation, or archives anywhere in either transcript), but the premise
that the player cannot tell it is being asked to pretend a date is not actually true at
the harness level. This is **not** a tool-result leak — the specific acceptance
criterion ("zero post-T date strings in player-visible tool results") is unaffected,
since the leak lives in the ambient system-reminder, not in anything the dm proxy
returns — but it is a real crack in the wider "never reveal retrocast/simulation
framing" goal that a future harness change or an `ANTHROPIC_API_KEY`-based `--bare` run
should close.

### What the 2-date live pilot showed (06.08.2026, haiku, AAPL/MSFT/NVDA, horizon 5)

Both dates: `system/init.tools == ["mcp__dmproxy__dm_market_daily",
"mcp__dmproxy__dm_wayback_fetch"]` (nothing else, confirmed from the CLI's own
authoritative event) and 3/3 parseable predictions. Leak spot-check (grepping the
actual `tool_result` payload text specifically, not the whole transcript) found **zero**
dates after each run's T across both dates' market-data calls (`dm_wayback_fetch` was
never called — the player relied on `dm_market_daily` alone). The scorer resolved all
6/6 predictions against real Yahoo closes: 1/6 accuracy, mean Brier 0.3347 vs. the 0.25
coin-flip baseline (worse than a coin flip this run — expected v0 noise over 6 samples,
not a claim about the method; see DESIGN.md, "v0 proves the capsule, not the science").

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
  retrocast-runner.test.ts  prompt/prediction-parsing/config-validation pure functions, offline
  retrocast-scorer.test.ts  chart parsing, resolution + Brier math, report rendering, offline
scripts/
  leak-probe.mjs        adversarial MCP client that drives the proxy and asserts no leaks
  smoke-live.mjs        live Wayback + Yahoo smoke (network required; not in npm test)
  run-retrocast.mjs      P3 runner: spawns a contained player per date, collects predictions
  score-retrocast.mjs    P3 scorer: resolves predictions against real market data, writes report.md
config/
  downstreams.json          example (mounts the stub)
  tiermap.json               example (passthrough stub + native dm tools)
  pilot-downstreams.json    P3 pilot: empty downstream list (native tools only)
  pilot-tiermap.json         P3 pilot: maps just the two native dm_ tools
  retrocast.example.json    P3 runner config example
  README.md                  config schema reference (strategies, native, params)
runs/
  (gitignored) per-run retrocast output: predictions.jsonl, player-<T>.log, run-meta.json, report.md
```

## Notes

- Pinned dependency: `@modelcontextprotocol/sdk` **1.30.0** (Server + Client + stdio
  transports, both sides). The proxy uses the SDK's low-level `Server` with direct
  `ListTools`/`CallTool` request handlers so it can forward arbitrary downstream
  input schemas verbatim.
- All human-facing diagnostics go to **stderr**; stdout is reserved for MCP.
- `.cache/` and `dist/` are gitignored.
- Commits carry no AI-attribution trailers or footers (repo convention).
