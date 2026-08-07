# Retrocast comparison: retro-2026-08-07T04-58-39-033Z vs retro-2026-08-07T05-04-47-235Z

Generated: 2026-08-07T05:25:40.257Z

## Arms

- Arm A: `retro-2026-08-07T04-58-39-033Z` — claude harness / opus
- Arm B: `retro-2026-08-07T05-04-47-235Z` — pi harness / zai/glm-5.2

**Sample size note**: arm A n=24, arm B n=24 resolved predictions. At n<=30 these are pilot-scale samples — treat any accuracy/Brier gap between arms as suggestive, not statistically significant. No p-value is computed or implied.

## Per-arm summary

### Arm A (`retro-2026-08-07T04-58-39-033Z`)

- Predictions: 24 (resolved: 24, unresolved: 0)
- Accuracy: 33.3% (8/24)
- Mean Brier: 0.2773 (baseline 0.2500)
- Delta vs baseline: +0.0273 Brier (worse than coin-flip)

**Calibration** (stated confidence bucket -> observed hit rate)

| bucket | n | hits | hit rate | mean stated confidence |
|---|---|---|---|---|
| 0.5-0.6 | 17 | 6 | 35.3% | 0.546 |
| 0.6-0.7 | 7 | 2 | 28.6% | 0.614 |
| 0.7+ | 0 | 0 | n/a | n/a |
| <0.5 | 0 | 0 | n/a | n/a |

**By date**

| date_asof | n | hits | accuracy | mean Brier |
|---|---|---|---|---|
| 2026-06-02 | 3 | 1 | 33.3% | 0.3190 |
| 2026-06-09 | 3 | 0 | 0.0% | 0.3217 |
| 2026-06-16 | 3 | 0 | 0.0% | 0.3038 |
| 2026-06-23 | 3 | 0 | 0.0% | 0.3217 |
| 2026-06-30 | 3 | 2 | 66.7% | 0.2058 |
| 2026-07-07 | 3 | 2 | 66.7% | 0.2302 |
| 2026-07-14 | 3 | 2 | 66.7% | 0.2724 |
| 2026-07-21 | 3 | 1 | 33.3% | 0.2443 |

**By instrument**

| instrument | n | hits | accuracy | mean Brier |
|---|---|---|---|---|
| AAPL | 8 | 4 | 50.0% | 0.2677 |
| MSFT | 8 | 3 | 37.5% | 0.2679 |
| NVDA | 8 | 1 | 12.5% | 0.2964 |

### Arm B (`retro-2026-08-07T05-04-47-235Z`)

- Predictions: 24 (resolved: 24, unresolved: 0)
- Accuracy: 50.0% (12/24)
- Mean Brier: 0.2631 (baseline 0.2500)
- Delta vs baseline: +0.0131 Brier (worse than coin-flip)

**Calibration** (stated confidence bucket -> observed hit rate)

| bucket | n | hits | hit rate | mean stated confidence |
|---|---|---|---|---|
| 0.5-0.6 | 17 | 10 | 58.8% | 0.548 |
| 0.6-0.7 | 7 | 2 | 28.6% | 0.624 |
| 0.7+ | 0 | 0 | n/a | n/a |
| <0.5 | 0 | 0 | n/a | n/a |

**By date**

| date_asof | n | hits | accuracy | mean Brier |
|---|---|---|---|---|
| 2026-06-02 | 3 | 2 | 66.7% | 0.2877 |
| 2026-06-09 | 3 | 1 | 33.3% | 0.2834 |
| 2026-06-16 | 3 | 1 | 33.3% | 0.2724 |
| 2026-06-23 | 3 | 1 | 33.3% | 0.2905 |
| 2026-06-30 | 3 | 3 | 100.0% | 0.1870 |
| 2026-07-07 | 3 | 2 | 66.7% | 0.2522 |
| 2026-07-14 | 3 | 2 | 66.7% | 0.2058 |
| 2026-07-21 | 3 | 0 | 0.0% | 0.3262 |

**By instrument**

| instrument | n | hits | accuracy | mean Brier |
|---|---|---|---|---|
| AAPL | 8 | 4 | 50.0% | 0.2691 |
| MSFT | 8 | 6 | 75.0% | 0.2387 |
| NVDA | 8 | 2 | 25.0% | 0.2816 |

## Per-tool call counts

| tool | arm A calls | arm B calls |
|---|---|---|
| dm_market_daily | 0 | 24 |
| dm_search | 0 | 45 |
| dm_wayback_fetch | 0 | 26 |
| mcp__dmproxy__dm_market_daily | 24 | 0 |
| mcp__dmproxy__dm_search | 19 | 0 |

## Shared-world overlap

Both arms were configured against the same persistent cache directory, so an identical (tool, args, date) request is a cache hit regardless of which arm issues it (the cache key has no harness component). Ran first: `retro-2026-08-07T04-58-39-033Z`; ran second: `retro-2026-08-07T05-04-47-235Z`.

- Common dates across both arms: 8 (2026-06-02, 2026-06-09, 2026-06-16, 2026-06-23, 2026-06-30, 2026-07-07, 2026-07-14, 2026-07-21)
- Cache dirs match between arm configs: yes
- `retro-2026-08-07T04-58-39-033Z` (first): 43 total tool calls, 0 cache hits
- `retro-2026-08-07T05-04-47-235Z` (second): 95 total tool calls, 16 cache hits
- **Overlap estimate**: 16 of `retro-2026-08-07T05-04-47-235Z`'s requests hit an entry already in the shared cache (a mechanical proxy for "(tool,args) request keys the two arms had in common" — derived from the cache-file-count delta per date, not from recovering exact cache keys). Caveat: if the cache directory already held entries from an earlier, unrelated run before this experiment started, some of the first arm's own "hits" (and by extension some apparent overlap) may predate this comparison rather than reflect the two arms sharing a world with each other.

