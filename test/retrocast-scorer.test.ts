import { describe, expect, it } from "vitest";
import {
  aggregate,
  parseChartBars,
  parsePredictionsJsonl,
  renderReport,
  resolvePrediction,
} from "../scripts/score-retrocast.mjs";

/** Build a Yahoo v8 chart-shaped payload for `dates` (ascending) with `closes`. */
function yahooPayload(dates: string[], closes: number[]) {
  const ts = dates.map((d) => {
    const [y, m, day] = d.split("-").map(Number);
    return Math.floor(Date.UTC(y, m - 1, day) / 1000) + 15 * 3600;
  });
  return {
    chart: {
      result: [
        {
          meta: { regularMarketPrice: 999999, regularMarketTime: Math.floor(Date.now() / 1000) },
          timestamp: ts,
          indicators: {
            quote: [
              {
                close: closes,
                open: closes,
                high: closes,
                low: closes,
                volume: closes.map(() => 1000),
              },
            ],
          },
        },
      ],
      error: null,
    },
  };
}

describe("parseChartBars", () => {
  it("parses timestamp+close arrays into ascending {date, close} bars", () => {
    const payload = yahooPayload(["2026-06-01", "2026-06-02", "2026-06-03"], [100, 101, 99]);
    const bars = parseChartBars(payload);
    expect(bars).toEqual([
      { date: "2026-06-01", close: 100 },
      { date: "2026-06-02", close: 101 },
      { date: "2026-06-03", close: 99 },
    ]);
  });

  it("does not truncate at any date — bars after 'today' are kept", () => {
    const payload = yahooPayload(["2026-06-01", "2099-01-01"], [100, 200]);
    const bars = parseChartBars(payload);
    expect(bars).toHaveLength(2);
    expect(bars[1]).toEqual({ date: "2099-01-01", close: 200 });
  });

  it("returns null on a malformed/error payload", () => {
    expect(parseChartBars({ chart: { result: null, error: { code: "Not Found" } } })).toBeNull();
    expect(parseChartBars({})).toBeNull();
    expect(parseChartBars(null)).toBeNull();
  });

  it("never reads the meta object's price into the bars", () => {
    const payload = yahooPayload(["2026-06-01"], [100]);
    const bars = parseChartBars(payload)!;
    expect(bars.every((b) => b.close !== 999999)).toBe(true);
  });
});

describe("resolvePrediction", () => {
  // Six ascending trading days.
  const bars = [
    { date: "2026-05-27", close: 100 },
    { date: "2026-05-28", close: 101 },
    { date: "2026-05-29", close: 102 },
    { date: "2026-06-01", close: 103 },
    { date: "2026-06-02", close: 104 }, // entry for asof=2026-06-02
    { date: "2026-06-03", close: 105 },
    { date: "2026-06-04", close: 106 },
    { date: "2026-06-05", close: 107 },
    { date: "2026-06-08", close: 108 },
    { date: "2026-06-09", close: 109 }, // horizon_days=5 from entry index 4 -> index 9
  ];

  it("resolves a hit: predicted up, actual up", () => {
    const prediction = { date_asof: "2026-06-02", instrument: "AAPL", direction: "up", horizon_days: 5, confidence: 0.7 };
    const r = resolvePrediction(bars, prediction);
    expect(r.status).toBe("resolved");
    expect(r.entry).toEqual({ date: "2026-06-02", close: 104 });
    expect(r.exit).toEqual({ date: "2026-06-09", close: 109 });
    expect(r.actualDirection).toBe("up");
    expect(r.hit).toBe(true);
    expect(r.p).toBeCloseTo(0.7);
    expect(r.outcome).toBe(1);
    expect(r.brier).toBeCloseTo((0.7 - 1) ** 2);
  });

  it("resolves a miss: predicted down, actual up", () => {
    const prediction = { date_asof: "2026-06-02", instrument: "AAPL", direction: "down", horizon_days: 5, confidence: 0.7 };
    const r = resolvePrediction(bars, prediction);
    expect(r.status).toBe("resolved");
    expect(r.hit).toBe(false);
    // p is P(up) = 1 - confidence for a "down" prediction; outcome is up (1).
    expect(r.p).toBeCloseTo(0.3);
    expect(r.brier).toBeCloseTo((0.3 - 1) ** 2);
  });

  it("picks the LAST close at or before date_asof as entry (not an exact-date match)", () => {
    // asof falls on a non-trading day (weekend) -- entry should be the prior Friday.
    const prediction = { date_asof: "2026-05-30", instrument: "AAPL", direction: "up", horizon_days: 1, confidence: 0.5 };
    const r = resolvePrediction(bars, prediction);
    expect(r.status).toBe("resolved");
    expect(r.entry.date).toBe("2026-05-29");
    expect(r.exit.date).toBe("2026-06-01");
  });

  it("marks unresolved when there is no entry close at or before date_asof", () => {
    const prediction = { date_asof: "2026-05-01", instrument: "AAPL", direction: "up", horizon_days: 1, confidence: 0.5 };
    const r = resolvePrediction(bars, prediction);
    expect(r.status).toBe("unresolved");
    expect(r.reason).toMatch(/no entry close/);
  });

  it("marks unresolved when the horizon runs past available history", () => {
    const prediction = { date_asof: "2026-06-09", instrument: "AAPL", direction: "up", horizon_days: 5, confidence: 0.5 };
    const r = resolvePrediction(bars, prediction);
    expect(r.status).toBe("unresolved");
    expect(r.reason).toMatch(/beyond available history/);
  });

  it("treats an unchanged close as 'up' by convention", () => {
    const flatBars = [
      { date: "2026-06-01", close: 100 },
      { date: "2026-06-02", close: 100 },
    ];
    const prediction = { date_asof: "2026-06-01", instrument: "AAPL", direction: "up", horizon_days: 1, confidence: 0.5 };
    const r = resolvePrediction(flatBars, prediction);
    expect(r.actualDirection).toBe("up");
  });
});

describe("aggregate", () => {
  it("computes accuracy and mean Brier over resolved results only", () => {
    const results = [
      { status: "resolved", hit: true, brier: 0.09 },
      { status: "resolved", hit: false, brier: 0.49 },
    ];
    const agg = aggregate(results as never);
    expect(agg.n).toBe(2);
    expect(agg.accuracy).toBeCloseTo(0.5);
    expect(agg.meanBrier).toBeCloseTo(0.29);
    expect(agg.baselineBrier).toBe(0.25);
  });

  it("returns nulls when there are zero resolved results", () => {
    const agg = aggregate([]);
    expect(agg.n).toBe(0);
    expect(agg.accuracy).toBeNull();
    expect(agg.meanBrier).toBeNull();
  });
});

describe("parsePredictionsJsonl", () => {
  it("parses one object per line and skips blank lines", () => {
    const text = '{"a":1}\n\n{"a":2}\n';
    expect(parsePredictionsJsonl(text)).toEqual([{ a: 1 }, { a: 2 }]);
  });

  it("skips malformed lines without throwing", () => {
    const text = '{"a":1}\nnot json\n{"a":2}\n';
    expect(parsePredictionsJsonl(text)).toEqual([{ a: 1 }, { a: 2 }]);
  });
});

describe("renderReport", () => {
  it("includes summary stats, the baseline, and per-row detail", () => {
    const rows = [
      {
        status: "resolved" as const,
        prediction: { date_asof: "2026-06-02", instrument: "AAPL", direction: "up", confidence: 0.7, horizon_days: 5 },
        entry: { date: "2026-06-02", close: 104 },
        exit: { date: "2026-06-09", close: 109 },
        actualDirection: "up",
        hit: true,
        p: 0.7,
        outcome: 1,
        brier: 0.09,
      },
      {
        status: "unresolved" as const,
        reason: "exit day beyond available history",
        prediction: { date_asof: "2026-06-09", instrument: "MSFT", direction: "down", confidence: 0.4, horizon_days: 5 },
      },
    ];
    const agg = aggregate(rows.filter((r) => r.status === "resolved") as never);
    const report = renderReport({ runid: "retro-test", rows, agg });
    expect(report).toContain("retro-test");
    expect(report).toContain("Accuracy");
    expect(report).toContain("0.2500"); // baseline Brier
    expect(report).toContain("AAPL");
    expect(report).toContain("MSFT");
    expect(report).toContain("Unresolved predictions");
    expect(report).toContain("exit day beyond available history");
  });
});
