# W6 cross-backend integration gate — PASS (14.08.2026)

The capstone of the hook arc (G1.5 / G1.5d). Manager-run authoritatively via
`probe/cross-backend/run-cross-backend.mjs --asof 2026-06-02 --real-date 2026-08-14`,
arm B player = pi + deepseek-v4-flash, native fetcher = mock.

## The claim

The pi HOOK adapter (W3.5, `extension.ts:runNativeCached`) and the MCP PROXY backend
(P6, `proxy.ts:dispatch`) are two genuinely distinct interception mechanisms — different
functions in different files. Both key the shared-world cache on
`cache.key(exposedName, args, T)` with **no backend identifier**. So when the two arms
issue the same native call at the same T, they produce the **same cache key**, and the
second arm is served the first arm's bytes. That collision proves the two mechanisms
materialize one identical world.

## Result — four-bar gate

| Bar | Verdict | Detail |
|---|---|---|
| W6.b1 offline suite | **PASS** | `npm test` exit 0, 392 tests |
| W6.b2 leak probe | **PASS** | hold 0 violations; break exit 1 (non-vacuous) |
| W6.b3 cross-backend overlap | **PASS** | arm A wrote 4 entries; arm B hit all 4 on identical keys, **bytes equal**; 0 re-created, 0 arm-B-only |
| W6.b4 transcript grep | **PASS** | arm B model-visible content + arm A log: zero real-date/real-env hits |

The four proven cross-arm hits (identical `(nativeTool, args, T)` key, byte-for-byte
equal world content):
- `dm_wayback_fetch {"url":"https://example.com/"}` @2026-06-02
- `dm_market_daily {"lookback_days":5,"ticker":"AAPL"}` @2026-06-02
- `dm_market_daily {"lookback_days":5,"ticker":"MSFT"}` @2026-06-02
- `dm_search {"query":"quiet news"}` @2026-06-02

**Manager verification beyond the runner:** confirmed `proxy.ts:193` and
`extension.ts:345` are independent functions both calling `cache.key(exposedName, args,
asof)` — the collision is a real cross-mechanism hit, not shared-code artifact. The
overlap counter proves arm B *read without re-writing* (file-set + mtime + sha256
unchanged across arm B), so the hit is genuine cache reuse, not a coincidental re-compute.

## Significance

This is the arc's headline empirical result and the G9 publication claim: **world
equivalence across interception backends**. It is only observable because the cache key
omits any backend identifier — the same property that makes the shared-world cache work
within a backend makes cross-backend equivalence measurable. The P6 stack fingerprint
(Opus never called `dm_wayback_fetch`, glm-5.2 used it on 6/8 dates) was the motivating
finding that such differences are visible *only* under an identical frozen world; W6 shows
that identical world is reproducible from two different mechanisms.

## Scope note

Arm A is driven as a direct MCP client against the real dm-proxy binary (real startup,
tiermap load, dispatch → cache path), not a fresh player agent: W6 proves world
equivalence, not a new Brier comparison — the cross-*model* Brier result is already P6's
(`docs/results/p6-*.md`). The essential claim (same key derivation, same world bytes across
the two backends' cache paths) is exercised end to end regardless.
