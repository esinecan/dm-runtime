# Tier classification — the procedure

The core of the DM compiler. Given one tool, produce a tier and an executable strategy,
or an honest refusal. Written against the runtime contract in `src/config.ts` and
`src/proxy.ts`; every rule here is checkable against that code.

Origin: the 05.08.2026 taxonomy session. Revised 11.08.2026 against what the v0/v1 build
actually found — the third question and the introspection rule are both build findings,
not design.

## The three questions

The taxonomy session had two. The build added a third, and the third is the one that
decides whether a tool is implementable at all.

**Q1 — Does the output encode the present?**
No → tier 0. Yes → continue. Watch for incidental encoding rather than semantic: a
filesystem tool is time-invariant in what it means but leaks `mtime` in what it returns.
Tier 0 still gets scrubbed.

**Q2 — Does a timestamped archive of the backing data exist, and can we reach it?**
Yes, deterministic records → tier 1a. Yes, but the retrieval is *ranked* → tier 1b.
Not in the tool, but a separate archive exists → tier 2. No archive at all → tier 3.
Tool is itself a model → tier 4.

**Q3 — Does this tool's schema expose an argument the time bound can bind to?**
This is not optional and it cannot be answered from the tool description.

`requery` implements the bound by writing an argument onto the outgoing call.
`DmProxy.applyRequery` (`src/proxy.ts`) does this **blindly**:

```ts
next[argName] = resolved;
```

There is no check that the downstream's schema declares `argName`. So a tiermap can
name a bound the downstream silently discards. The failure mode is the dangerous one:
**the tiermap validates, the proxy starts, the bound does nothing, and every artifact
of the run says the capsule was closed.**

A tool can be honestly tier 1a and still have nothing to bind to. When Q3 fails, the
tier stands as a classification but the strategy cannot be `requery` — it must become a
native tool, a `resource` reroute onto one, or `deny`.

## The fourth question: idempotency

Added 14.08.2026 as a fourth axis, after the hook arc found the cache silently
assuming it. The question: **does calling this tool twice with the same args, observed
from outside, produce the same world?** Three answers:

- `idempotent` — yes. Read-only tools, pure computations. The default, and the
  implicit assumption every v0 config was written under.
- `non_idem_local` — it mutates only the player's own workspace: a file write, a local
  commit. The world outside the capsule is untouched, but replay is not equivalent.
- `non_idem_egress` — it mutates or contacts the world outside the capsule: push,
  install, POST. Not executable in a sealed run at all.

**What derives from it: only idempotent calls participate in the shared-world cache.**
The `(tool, args, T)` key triple silently assumes idempotency: a cache hit asserts
"you already ran this, the world is already in that state, here is the result." For a
mutation that assertion is false twice over. Replaying one arm's mutation result to
another arm is nonsense — the second arm would believe it mutated when nothing
happened at its own site. And caching a mutation reintroduces the mock-cache-
contamination hazard class from P5, where a stale fixture impersonates a live world.
So `non_idem_local` executes real, uncached, per-arm: every call reaches the
downstream, and nothing is written. `non_idem_egress` is denied outright — until a
curator exists, nothing in the runtime may execute it.

The runtime enforces this at call time in `DmProxy.dispatch` (`src/proxy.ts`): a
non-idempotent entry skips the cache read and forces `cacheable = false` regardless of
strategy. A debug knob `DM_DISABLE_IDEM_GUARD=1` disables the guard so the leak probe
can prove it is load-bearing; startup logs a loud warning when it is set.

**The load-time rules** (mirrored exactly in `validateIdempotency`, `src/config.ts`,
fail-closed, error names the tiermap key):

- `non_idem_egress` requires `strategy === "deny"`.
- `non_idem_local` requires strategy `passthrough` or `deny` — a mutation cannot be
  requeried, resource-swapped, or natively reimplemented.
- `idempotent` combines with any strategy — no new rule.

An absent `idempotency` field defaults to `idempotent`, which keeps every existing
config loading: v0 configs are all read-only tools, so the default is also the truth.

## Tier table, against what the runtime can actually execute

| Tier | Backing data | Strategy | Executable today |
|---|---|---|---|
| 0 | time-invariant | `passthrough` + scrub | yes |
| 1a | deterministic timestamped archive | `requery` (needs Q3) | yes |
| 1b | ranked retrieval, date-filterable | `requery` (needs Q3) | yes, residual ranking leak |
| 2 | present state, separate archive exists | `resource` → native | yes |
| 3 | present-only, no archive | curator forgery | **no — P8** |
| 4 | tool is itself a model | recurse | **no — parked** |

`src/config.ts` types `Tier = 0 | "1a" | "1b" | 2`. Emit a tier-3 entry and the proxy
refuses to start.

**So the compiler classifies all five tiers as data but emits executable strategies only
for 0–2.** Tier 3 and 4 tools are written out as `deny` carrying their recorded
classification. This keeps the map honest — it already says what tier 3 *would* be the
day the curator seat exists — and it is the risk dial: a run can enable tiers 0–2 and
get the mechanical, non-inventing subset.

## Introspection: read the server, never the harness

**Classify from the server's own `tools/list`, obtained by spawning it directly. Do not
classify from the tool list the host harness presents.**

Verified 11.08.2026, and the two channels disagreed about the same binary on the same day.

`@brave/brave-search-mcp-server`, identical `dist/index.js` path in both harnesses:

| Channel | `brave_web_search` args |
|---|---|
| Server itself, via mcp-inspector `tools_list` | 15 args **including `freshness`**, `anyOf` of the `pd/pw/pm/py` enum and a `YYYY-MM-DDtoYYYY-MM-DD` pattern |
| pi metadata cache, cached 10:26 that morning | same 15, `freshness` present |
| Claude Code's presented tool schema | **`query`, `count`, `offset` only** — while the tool's own description still advertised "freshness controls" |

The description-vs-schema contradiction is the tell that the reduction is the harness's,
not the server's. It is also **server-specific, not channel-wide**: `google_search` came
through the same Claude channel with `before`, `after`, `freshness` and `strict_dates`
all intact. The brave server's full `tools/list` payload is ~249K characters against
google-search's few; size is the likely trigger, mechanism unproven.

Consequence for the compiler: had it classified `brave_web_search` from the Claude view,
it would have failed Q3, marked the tool unbindable, and denied it — wrongly. The
`freshness` argument is present and takes exactly the range syntax `dm_search` already
uses against the raw HTTP API.

**This also reopens one recorded v0 conclusion.** `config/README.md` and `REVIEW.md`
record the 07.08 recon as finding that the brave-search downstream "exposes only
`query`/`count`/`offset` — no freshness arg to inject", and generalize it to an argument
against proxying *any* search MCP. That description matches the Claude-rendered view
exactly. The server disagrees. The generalization should be re-derived from server-level
schemas before it is relied on again.

Scope of that reopening, stated narrowly: it does **not** argue for changing `dm_search`.
That tool works, and native gives a hard four-field output allowlist a downstream
passthrough would not. It also leaves the four independent objections to the
google-search MCP untouched — live page loads under `with_content`, index-date vs
document-date filtering, `total_matches` as a present-day leak scalar, and present-day
browser-session auth. Those were never about bindability.

## Source-of-truth rules for the tool inventory

**Metadata caches are a superset — intersect them with the live config.** pi's
`~/.pi/agent/mcp-cache.json` holds full input schemas on disk for 20 servers with no
spawning required, which makes it the cheap first pass. But `~/.pi/agent/mcp.json`
declares 17. The extra three (`cortex`, `web-surfer-llm`, `erenhomepi` on 11.08.2026)
are retired servers the cache never evicted. Compiling against the cache alone puts
tools in the map that the harness cannot reach.

Read both files as UTF-8 explicitly. `mcp-cache.json` contains bytes that are invalid
under the Windows default codepage, and a naive `open()` raises part-way through.

## The screen, and why it is only a screen

A static pass over input schemas answers Q3 cheaply for most of a fleet. Two calibration
findings from running it over pi's live surface (252 tools, 11.08.2026):

**A loose name screen is worthless.** Matching substrings `to`, `age`, `min_`, `max_`,
`range`, `day`, `period` flagged 91 of 252 tools (36%) — almost all false: `max_rent`,
`min_rooms`, `page`, `totalThoughts`, `radius`. Match on word boundaries against a
specific vocabulary instead.

**The real rate is low.** Word-boundary matching plus a description pass for time
semantics in opaquely-named arguments gives **14 of 252 tools, 6%**, exposing a genuine
time-bound argument:

```
brave-search    brave_web_search, brave_local_search, brave_video_search,
                brave_news_search, brave_llm_context   freshness
google-search   google_search                          before, after, freshness
doctolib        get_availabilities, book_appointment   start_date
linkedin        search_jobs, search_posts              date_posted
isession        wait                                   until
mcp-inspector   insp_read_events                       since
```

So **94% of a real fleet has nothing to bind to** and cannot be `requery` at any tier.
That is the number that justifies the runtime's native-tool bias: for most of the
surface the choice is a native reimplementation, a `resource` reroute, or `deny`.

The screen under-counts in one known way: a tool taking a free-text query that supports
inline date operators has bindable time semantics invisible to schema inspection. Treat
search-shaped tools as candidates regardless of what the screen says.

## The bind-verification gate

A Q3 pass from the screen is a candidate, not a classification. Because injection is
blind, every `requery` entry must be confirmed empirically before it ships:

1. Call the tool through the proxy with `DM_ASOF` set to a date old enough that a known
   recent item must be excluded.
2. Assert that item is absent.
3. Call again with the bound removed and assert it is present.

Step 3 is what separates "the bound worked" from "the query returned nothing anyway".
Without it a broken bound and an empty result set are indistinguishable, and the broken
one reads as success.

An entry that cannot pass this gate does not ship as `requery`. It gets demoted to
`deny` with the failure recorded, because a bound that does not bind is worse than no
tool at all — it produces a capsule that is open while reporting closed.
