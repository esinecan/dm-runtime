import { describe, expect, it } from "vitest";
import {
  aggregateToolCallCounts,
  armLabel,
  brierForRow,
  bucketForConfidence,
  computeArmMetrics,
  computeCalibrationBuckets,
  computeSharedWorldOverlap,
  parseReportTable,
  perDateCacheAccounting,
  renderCompareReport,
} from "../scripts/compare-runs.mjs";

// A report.md fixture in exactly the shape score-retrocast.mjs's renderReport produces:
// header, separator, resolved rows, one unresolved row.
const FIXTURE_REPORT_MD = [
  "# Retrocast score report: retro-fixture-A",
  "",
  "Generated: 2026-08-07T00:00:00.000Z",
  "",
  "## Summary",
  "",
  "- Predictions: 4 (resolved: 3, unresolved: 1)",
  "- Accuracy: 66.7% (2/3)",
  "- Mean Brier score: 0.1900",
  "- Coin-flip baseline Brier (p=0.5 always): 0.2500",
  "- Delta vs baseline: -0.0600 Brier (better than coin-flip)",
  "",
  "## Per-prediction detail",
  "",
  "| date_asof | instrument | direction | confidence | entry (date/close) | exit (date/close) | actual | result |",
  "|---|---|---|---|---|---|---|---|",
  "| 2026-06-02 | AAPL | up | 0.70 | 2026-06-02 / 104.00 | 2026-06-09 / 109.00 | up | hit |",
  "| 2026-06-02 | MSFT | down | 0.65 | 2026-06-02 / 300.00 | 2026-06-09 / 310.00 | up | miss |",
  "| 2026-06-16 | NVDA | up | 0.55 | 2026-06-16 / 50.00 | 2026-06-23 / 48.00 | down | miss |",
  "| 2026-06-16 | AAPL | up | 0.60 | — | — | — | unresolved: exit day beyond available history |",
  "",
].join("\n");

describe("parseReportTable", () => {
  const rows = parseReportTable(FIXTURE_REPORT_MD);

  it("parses exactly the data rows, skipping header and separator", () => {
    expect(rows).toHaveLength(4);
  });

  it("parses a resolved hit row", () => {
    expect(rows[0]).toEqual({
      date_asof: "2026-06-02",
      instrument: "AAPL",
      direction: "up",
      confidence: 0.7,
      entry: { date: "2026-06-02", close: 104.0 },
      exit: { date: "2026-06-09", close: 109.0 },
      actual: "up",
      status: "resolved",
      hit: true,
      unresolvedReason: null,
    });
  });

  it("parses a resolved miss row", () => {
    expect(rows[1].hit).toBe(false);
    expect(rows[1].status).toBe("resolved");
  });

  it("parses an unresolved row with the em-dash entry/exit and a reason", () => {
    const r = rows[3];
    expect(r.status).toBe("unresolved");
    expect(r.hit).toBeNull();
    expect(r.entry).toBeNull();
    expect(r.exit).toBeNull();
    expect(r.actual).toBeNull();
    expect(r.unresolvedReason).toBe("exit day beyond available history");
  });

  it("returns an empty array for text with no table rows", () => {
    expect(parseReportTable("# just prose\n\nno table here\n")).toEqual([]);
  });
});

describe("brierForRow", () => {
  it("computes p from the predicted direction and outcome from actual (up prediction, up actual)", () => {
    const row = { status: "resolved", direction: "up", confidence: 0.7, actual: "up" };
    expect(brierForRow(row)).toBeCloseTo((0.7 - 1) ** 2);
  });

  it("computes p as 1-confidence for a down prediction", () => {
    const row = { status: "resolved", direction: "down", confidence: 0.65, actual: "up" };
    // p = P(up) = 1 - 0.65 = 0.35; outcome = 1
    expect(brierForRow(row)).toBeCloseTo((0.35 - 1) ** 2);
  });

  it("returns null for an unresolved row", () => {
    expect(brierForRow({ status: "unresolved", direction: "up", confidence: 0.7, actual: null })).toBeNull();
  });
});

describe("bucketForConfidence", () => {
  it("assigns the low-inclusive/high-exclusive 0.5-0.6 and 0.6-0.7 buckets", () => {
    expect(bucketForConfidence(0.5)).toBe("0.5-0.6");
    expect(bucketForConfidence(0.59)).toBe("0.5-0.6");
    expect(bucketForConfidence(0.6)).toBe("0.6-0.7");
    expect(bucketForConfidence(0.69)).toBe("0.6-0.7");
  });

  it("assigns 0.7 and 1.0 to the 0.7+ bucket", () => {
    expect(bucketForConfidence(0.7)).toBe("0.7+");
    expect(bucketForConfidence(1.0)).toBe("0.7+");
  });

  it("assigns below-0.5 confidence to the <0.5 catch-all", () => {
    expect(bucketForConfidence(0.3)).toBe("<0.5");
  });
});

describe("computeCalibrationBuckets", () => {
  it("groups resolved rows by bucket and computes hit rate + mean confidence, excluding unresolved rows", () => {
    const rows = parseReportTable(FIXTURE_REPORT_MD);
    const buckets = computeCalibrationBuckets(rows);
    // 0.70 (hit) -> 0.7+
    expect(buckets["0.7+"]).toEqual({ n: 1, hits: 1, hitRate: 1, meanConfidence: 0.7 });
    // 0.65 (miss) -> 0.6-0.7
    expect(buckets["0.6-0.7"]).toEqual({ n: 1, hits: 0, hitRate: 0, meanConfidence: 0.65 });
    // 0.55 (miss) -> 0.5-0.6
    expect(buckets["0.5-0.6"]).toEqual({ n: 1, hits: 0, hitRate: 0, meanConfidence: 0.55 });
    // the unresolved 0.60 row is excluded entirely
    expect(buckets["<0.5"]).toEqual({ n: 0, hits: 0, hitRate: null, meanConfidence: null });
  });
});

describe("computeArmMetrics", () => {
  const rows = parseReportTable(FIXTURE_REPORT_MD);
  const metrics = computeArmMetrics(rows);

  it("counts total/resolved/unresolved correctly", () => {
    expect(metrics.totalRows).toBe(4);
    expect(metrics.n).toBe(3);
    expect(metrics.unresolvedCount).toBe(1);
  });

  it("computes accuracy and mean Brier over resolved rows only", () => {
    expect(metrics.accuracy).toBeCloseTo(1 / 3);
    const expectedBrier = ((0.7 - 1) ** 2 + (0.35 - 1) ** 2 + (0.55 - 0) ** 2) / 3;
    expect(metrics.meanBrier).toBeCloseTo(expectedBrier);
    expect(metrics.baselineBrier).toBe(0.25);
  });

  it("groups by date and by instrument", () => {
    expect(metrics.byDate["2026-06-02"]).toEqual({ n: 2, hits: 1, accuracy: 0.5, meanBrier: expect.any(Number) });
    expect(metrics.byDate["2026-06-16"].n).toBe(1); // the unresolved AAPL row on this date is excluded
    expect(metrics.byInstrument["AAPL"].n).toBe(1); // only the resolved AAPL row counts
    expect(metrics.byInstrument["MSFT"].n).toBe(1);
    expect(metrics.byInstrument["NVDA"].n).toBe(1);
  });
});

describe("armLabel", () => {
  it("labels a claude-harness config", () => {
    expect(armLabel({ player_harness: "claude", player_model: "opus" })).toBe("claude harness / opus");
  });

  it("labels a pi-harness config with provider/model", () => {
    expect(armLabel({ player_harness: "pi", pi_provider: "zai", pi_model: "glm-5.2" })).toBe(
      "pi harness / zai/glm-5.2",
    );
  });
});

describe("perDateCacheAccounting", () => {
  it("sums tool_call_counts and derives hits from the cache-file-count delta", () => {
    const runMeta = {
      dates: [
        { date_asof: "2026-06-02", tool_call_counts: { dm_market_daily: 3, dm_search: 3 }, cache_files_before: 0, cache_files_after: 6 },
        { date_asof: "2026-06-09", tool_call_counts: { dm_market_daily: 3, dm_search: 3 }, cache_files_before: 6, cache_files_after: 6 },
      ],
    };
    const out = perDateCacheAccounting(runMeta);
    expect(out["2026-06-02"]).toEqual({ totalCalls: 6, delta: 6, hits: 0 });
    // second date: no new cache files (delta 0) but 6 calls -> all 6 were hits
    expect(out["2026-06-09"]).toEqual({ totalCalls: 6, delta: 0, hits: 6 });
  });

  it("clamps a negative-implied delta/hits to zero rather than going negative", () => {
    const runMeta = {
      dates: [{ date_asof: "2026-06-02", tool_call_counts: {}, cache_files_before: 10, cache_files_after: 4 }],
    };
    const out = perDateCacheAccounting(runMeta);
    expect(out["2026-06-02"]).toEqual({ totalCalls: 0, delta: 0, hits: 0 });
  });

  it("handles a missing dates array or missing tool_call_counts gracefully", () => {
    expect(perDateCacheAccounting({})).toEqual({});
    const out = perDateCacheAccounting({ dates: [{ date_asof: "2026-06-02" }] });
    expect(out["2026-06-02"]).toEqual({ totalCalls: 0, delta: 0, hits: 0 });
  });
});

describe("computeSharedWorldOverlap", () => {
  // validateRetrocastConfig (run-retrocast.mjs) ALWAYS fills both cache_dir and
  // pi_cache_dir with defaults regardless of player_harness -- a claude-harness run's
  // config echo carries a defaulted, unused pi_cache_dir, and a pi-harness run's config
  // echo carries a defaulted, unused cache_dir. Fixtures below mirror that exactly (both
  // fields always present) so a naive `cache_dir ?? pi_cache_dir` fallback -- which would
  // always resolve to cache_dir since it is never absent, silently ignoring pi_cache_dir
  // entirely -- gets caught rather than passing on an unrealistic single-field fixture.
  const metaFirst = {
    started_at: "2026-08-07T10:00:00.000Z",
    config: { player_harness: "claude", cache_dir: ".cache/p6", pi_cache_dir: ".cache" },
    dates: [
      { date_asof: "2026-06-02", tool_call_counts: { dm_market_daily: 3 }, cache_files_before: 0, cache_files_after: 3 },
      { date_asof: "2026-06-09", tool_call_counts: { dm_market_daily: 3 }, cache_files_before: 3, cache_files_after: 6 },
    ],
  };
  const metaSecond = {
    started_at: "2026-08-07T12:00:00.000Z",
    config: { player_harness: "pi", cache_dir: ".cache", pi_cache_dir: ".cache/p6" },
    dates: [
      { date_asof: "2026-06-02", tool_call_counts: { dm_market_daily: 3 }, cache_files_before: 6, cache_files_after: 6 },
      { date_asof: "2026-06-09", tool_call_counts: { dm_market_daily: 3 }, cache_files_before: 6, cache_files_after: 6 },
    ],
  };

  it("orders arms by started_at regardless of argument order", () => {
    const overlap = computeSharedWorldOverlap({ runidA: "run-second", metaA: metaSecond, runidB: "run-first", metaB: metaFirst });
    expect(overlap.firstRunid).toBe("run-first");
    expect(overlap.secondRunid).toBe("run-second");
  });

  it("sums total calls and hits per arm, and computes the overlap as the second arm's hits", () => {
    const overlap = computeSharedWorldOverlap({ runidA: "run-first", metaA: metaFirst, runidB: "run-second", metaB: metaSecond });
    expect(overlap.firstTotalCalls).toBe(6);
    expect(overlap.firstHits).toBe(0); // first arm warms an empty cache: all misses
    expect(overlap.secondTotalCalls).toBe(6);
    expect(overlap.secondHits).toBe(6); // second arm hits everything the first arm wrote
    expect(overlap.overlapRequestCount).toBe(6);
  });

  it("reports common dates across both arms", () => {
    const overlap = computeSharedWorldOverlap({ runidA: "run-first", metaA: metaFirst, runidB: "run-second", metaB: metaSecond });
    expect(overlap.commonDates).toEqual(["2026-06-02", "2026-06-09"]);
  });

  it("flags a cache_dir mismatch between the two arms' configs", () => {
    const mismatched = { ...metaSecond, config: { player_harness: "pi", cache_dir: ".cache", pi_cache_dir: ".cache/other" } };
    const overlap = computeSharedWorldOverlap({ runidA: "run-first", metaA: metaFirst, runidB: "run-second", metaB: mismatched });
    expect(overlap.cacheDirsMatch).toBe(false);
  });

  it("confirms matching cache dirs report true", () => {
    const overlap = computeSharedWorldOverlap({ runidA: "run-first", metaA: metaFirst, runidB: "run-second", metaB: metaSecond });
    expect(overlap.cacheDirsMatch).toBe(true);
  });

  it("regression: does not silently pick the wrong-harness cache field via a cache_dir-first fallback", () => {
    // Both configs are claude-shaped (cache_dir differs, pi_cache_dir identical) --
    // a buggy `cache_dir ?? pi_cache_dir` fallback happens to get this one right by
    // accident, so this case alone would not have caught the real bug; it is here as a
    // sanity check alongside the harness-aware fixtures above, not a substitute for them.
    const a = { ...metaFirst, config: { player_harness: "claude", cache_dir: ".cache/p6", pi_cache_dir: ".cache" } };
    const b = { ...metaSecond, config: { player_harness: "claude", cache_dir: ".cache/other", pi_cache_dir: ".cache" } };
    const overlap = computeSharedWorldOverlap({ runidA: "a", metaA: a, runidB: "b", metaB: b });
    expect(overlap.cacheDirsMatch).toBe(false);
    expect(overlap.cacheDirA).toBe(".cache/p6");
    expect(overlap.cacheDirB).toBe(".cache/other");
  });
});

describe("aggregateToolCallCounts", () => {
  it("sums per-tool counts across every date", () => {
    const runMeta = {
      dates: [
        { tool_call_counts: { dm_market_daily: 3, dm_search: 2 } },
        { tool_call_counts: { dm_market_daily: 3, dm_wayback_fetch: 1 } },
      ],
    };
    expect(aggregateToolCallCounts(runMeta)).toEqual({ dm_market_daily: 6, dm_search: 2, dm_wayback_fetch: 1 });
  });

  it("returns an empty object for a run-meta with no dates", () => {
    expect(aggregateToolCallCounts({})).toEqual({});
  });
});

describe("renderCompareReport", () => {
  it("includes both arms, per-arm summary, calibration, tool counts, and the shared-world section", () => {
    const rows = parseReportTable(FIXTURE_REPORT_MD);
    const metrics = computeArmMetrics(rows);
    const overlap = computeSharedWorldOverlap({
      runidA: "retro-a",
      metaA: { started_at: "2026-08-07T10:00:00.000Z", config: { player_harness: "claude", cache_dir: ".cache/p6", pi_cache_dir: ".cache" }, dates: [] },
      runidB: "retro-b",
      metaB: { started_at: "2026-08-07T12:00:00.000Z", config: { player_harness: "pi", cache_dir: ".cache", pi_cache_dir: ".cache/p6" }, dates: [] },
    });
    const report = renderCompareReport({
      runidA: "retro-a",
      labelA: "claude harness / opus",
      metricsA: metrics,
      toolCallCountsA: { dm_market_daily: 24 },
      runidB: "retro-b",
      labelB: "pi harness / zai/glm-5.2",
      metricsB: metrics,
      toolCallCountsB: { dm_market_daily: 20 },
      overlap,
    });
    expect(report).toContain("retro-a");
    expect(report).toContain("retro-b");
    expect(report).toContain("claude harness / opus");
    expect(report).toContain("pi harness / zai/glm-5.2");
    expect(report).toContain("## Per-arm summary");
    expect(report).toContain("Calibration");
    expect(report).toContain("## Per-tool call counts");
    expect(report).toContain("## Shared-world overlap");
    expect(report).toContain("Sample size note");
    expect(report).toContain("No p-value is computed or implied");
    // No actual computed significance statistic anywhere (the report may only ever
    // NAME "p-value" while disclaiming it, never state one).
    expect(report).not.toMatch(/p\s*[=<>]\s*0?\.\d+/);
  });
});
