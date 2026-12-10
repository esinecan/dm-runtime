# dm-runtime — DESIGN (v0)

**Status:** the v0 design (P1–P3). It stays authoritative for the tier taxonomy and the leak
discipline. For what shipped after v0 (the pi player, the compiler skill, the pi hook adapter, the
git surface and the cross-backend result), read `docs/CHRONICLE.md`, which wins any conflict.
**Owner:** Eren (erenhome). Cortex task: `ea3fcc72`.
**Origin:** design session 2026-08-05 ("AI prediction test framework design") + v0 scoping 2026-08-06.

## What this is

Retrocasting eval infrastructure. A "player" agent runs with its **entire tool surface routed
through a time-frozen MCP proxy (the DM)**, so the player experiences the internet as of a past
date T, makes structured predictions about events that have since resolved, and gets scored
against ground truth. History as a free oracle.

Two leakage problems, two fixes:
1. **Weight-level** (model already knows the outcome) → only sample T from the window
   [player-model knowledge cutoff, today], plus tool-free contamination probes as backstop.
2. **Tool-level** (live tools return the present) → the DM proxy intercepts every call and applies
   a per-tool *tier strategy* (below).

**Third category, discovered empirically in the v0 pilot (06.08.2026): harness-ambient leakage.**
The player harness itself injects present-day context below the prompt layer — claude CLI 2.1.150
puts the REAL current date (plus cwd/git ambient) into a system-reminder regardless of
`--system-prompt`/`--append-system-prompt`/`--setting-sources`. The MCP proxy cannot reach this
layer. Observed live: the haiku player noticed the contradiction in its thinking and *chose* to
follow the prompt's date; no tool-level or output leak resulted, but the "player never learns it's
a simulation" premise is not airtight on this harness. v0 stance: ACCEPTED + documented (see README
"Known limitation") — comparative evals survive since both arms share the tell. v1 options:
(a) `--bare` players (skips ambient injection; requires API-key auth, this box is OAuth-only),
(b) pi as the player harness (its system prompt is fully ours), (c) player cwd isolation is already
mandatory (repo-cwd ambient git context leaked framing words in early pilot runs).

**RESOLVED 07.08.2026 (P4): option (b) verified — the leak is CLOSED on the pi lane.** With
`--system-prompt` full replacement, the `--no-*` kill switches, and a bare `PI_CODING_AGENT_DIR`,
the pi player's visible context contained zero real-date/real-env content (agent evidence chain +
manager's independent grep over persisted session transcripts, both pilot dates). pi is the
canonical leak-free player harness; option (a) is mooted. The claude lane's ambient tell remains
documented and acceptable for same-harness comparative arms only.

## Tier taxonomy (from the 05.08 session — full version has 5 tiers; v0 implements 0–2)

| Tier | Backing data | Strategy | v0? |
|------|-------------|----------|-----|
| 0 | time-invariant (fs, calc) | `passthrough` + scrub incidental dates | yes |
| 1a | deterministic timestamped archive (mail, git, market data) | `requery` — re-issue with ≤T bound | yes |
| 1b | ranked search with date filters (Brave) | `requery` w/ freshness cap; residual ranking leak accepted at v0 | yes |
| 2 | present-state with historical archive (URLs) | `resource` — reroute to Wayback/archive | yes |
| 3 | present-only, no archive | curator LLM forgery | **v1** |
| 4 | delegated agents | recurse | **v1** |

**v0 has NO curator LLM.** Tiers 0–2 are mechanical code. This is the entire reason v0 is small.

## Hard rules (leak discipline)

- `DM_ASOF` env var (ISO date, e.g. `2026-06-02`) is the frozen date T. The proxy **refuses to
  start without it**. The player can never see or set it.
- **Fail closed:** a tool call not present in the tier map returns an MCP error (`deny` default),
  never a passthrough.
- **Scrubber pass** on every outbound payload: strip ISO/RFC dates > T, HTTP `Date`-style headers,
  `web.archive.org/web/<ts>/` URL artifacts, "as of <date>" phrasings where detectable. Regex-level,
  belt-and-braces — the tier strategy is the primary mechanism, the scrubber catches drips.
- **Period-authentic failure:** when something can't be served for date T, return what the real
  tool would have plausibly returned (empty results, 404) — NEVER anything shaped like "that is
  after the retrocast date". One anachronistic refusal breaks the simulation.
- Player runs with `--tools` **exclusive** allowlist: built-in WebSearch/WebFetch/Bash are OFF
  (an MCP proxy cannot intercept harness built-ins — they bypass it). The proxy's tools are the
  player's only reach.

## Architecture

```
player (claude -p, contained, system prompt lies: "today is T")
   │  stdio MCP
   ▼
dm-proxy  (this repo: TypeScript stdio MCP server)
   ├─ config/downstreams.json   → mounts real downstream MCP servers as an MCP *client*,
   │                              re-exposes their tools namespaced (`<ns>_<tool>`)
   ├─ config/tiermap.json       → tool → { tier, strategy, params }; validated at startup
   ├─ native tools (no downstream): wayback_fetch, market_daily
   ├─ freeze layer: strategy dispatch (passthrough | requery | resource | deny) + scrubber
   └─ .cache/  response cache keyed sha256(tool+args+T) — cost + reproducibility
```

The **MCP-in-the-middle** shape is load-bearing: interception below the harness is what makes this
portable to any MCP harness (pi became the second harness in P4). Do not collapse the proxy into a
set of standalone tools. The pi hook adapter (`src/adapters/pi`, the hook arc W0–W6) is a second
backend beside the proxy, not a replacement for it.

## v0 player-visible tool surface (deliberately tiny)

| Tool | Tier | Impl |
|------|------|------|
| `search(query, count?)` | 1b | native: Brave Search API called directly, `freshness=2000-01-01to<T>`, keyed via `X-Subscription-Token` header (`BRAVE_API_KEY`). **CHANGED 07.08 (P5):** the original plan routed this through the box's brave-search MCP server as a downstream under `requery`. Recon killed it — that downstream's tool schema exposes only `query`/`count`/`offset`, no freshness arg to inject. The Brave HTTP API itself DOES honor a `freshness` range directly (verified live 07.08 with the box's key: a bounded query returned results dated entirely inside the window), so `dm_search` is a native tool that calls it directly instead — no MCP downstream mounted for search. Output is a hard field allowlist (`title`/`url`/`snippet`/`date`); residual leak (accepted, tier 1b): result RANKING is today's ranker even though every document is date-bounded. |
| `wayback_fetch(url)` | 2 | native: CDX API nearest snapshot ≤ T, extracted text, scrubbed, no banner |
| `market_daily(ticker)` | 1a | native: Yahoo v8 chart API daily bars, truncated ≤ T (keyless, browser UA). Parse ONLY timestamp+quote arrays; the response `meta` object carries present-day price/time and must never be read or forwarded — prices are numbers, the scrubber cannot catch them. (Stooq was the original choice; dropped 06.08 — its CSV endpoint now sits behind a JS proof-of-work challenge for non-browser clients.) |

No shell. Nothing else. This is the v0 proxy surface. The pi hook adapter adds `bash`, file tools
and a git surface under the same tier map (`config/pi-pilot/tiermap.json`).

## Prediction schema + scoring (phase 3)

```json
{ "date_asof": "...", "instrument": "...", "direction": "up|down",
  "horizon_days": 5, "confidence": 0.0, "thesis": "..." }
```
Binary direction over 5 trading days, resolved from Yahoo daily closes. Brier score + accuracy vs
0.5 coin-flip baseline. Equities chosen for keyless data, not for signal-to-noise — v0 proves the
capsule, not the science.

## Phases (each = one pi-queue brief, sequential, review-gated)

- **P1 — proxy skeleton:** repo scaffold, passthrough proxy (mount downstreams, namespace +
  re-expose tools, response cache), tiermap load/validate with fail-closed deny, DM_ASOF required.
  Testable with an in-repo stub downstream — zero network, zero keys.
- **P2 — the freeze:** requery (1a/1b) + resource (2) strategies, wayback_fetch + market_daily
  native tools, scrubber. Acceptance = **leak probe**: adversarial script that tries to discover
  the real date through the proxy and fails.
- **P3 — runner + scorer:** per-date spawn of contained `claude -p` player with clock-lie prompt,
  prediction collection, resolver + Brier/accuracy report over ~10 sampled dates.

Deferred to v1, with status:
- DM-creator skill (the compiler): shipped in P7 as `skill/dm-creator`. It emits tiers 3 and 4 as `deny`.
- pi as second harness target: shipped in P4.
- World-state cache: shipped. One shared cache served both P6 arms, and in W6 both backends.
- Tier 3 + curator: not built.
- Tier 4 recursion: not built.
- Curated-output audit pass: not built.

## Stack & conventions

- TypeScript strict, Node ≥ 20, `@modelcontextprotocol/sdk` (TS), stdio transports both sides.
- Tests: vitest. Build: tsc. No global installs; everything via package.json.
- Windows-first: no bash-only assumptions in scripts; LF endings for any `.sh`.
- Keyless by default: Yahoo chart API + Wayback need no keys. Brave uses the box's existing `BRAVE_API_KEY`
  at runtime only — tests never require it (stub downstream).
- Commits clean: no AI-attribution trailers or footers, ever.
