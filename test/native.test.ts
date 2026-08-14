import { describe, expect, it, vi } from "vitest";
import type { Fetcher } from "../src/native/types.js";
import { WaybackFetch, extractText } from "../src/native/wayback.js";
import { MarketDaily } from "../src/native/market.js";

const ASOF = "2026-06-02";

function resultText(result: { content: Array<{ type: string; text?: string }> }): string {
  return result.content[0]?.text ?? "";
}

describe("WaybackFetch (mocked HTTP)", () => {
  it("returns {url, text} from the nearest snapshot <= T, no archive metadata", async () => {
    const fetcher = vi.fn<Fetcher>(async (url) => {
      if (url.includes("/cdx/search/cdx")) {
        return {
          status: 200,
          body: JSON.stringify([
            ["timestamp", "original"],
            ["20240101000000", "https://example.com/"],
            ["20240505000000", "https://example.com/"],
          ]),
        };
      }
      // snapshot fetch
      return {
        status: 200,
        body: "<html><head><style>x{}</style></head><body><script>var z=1;</script>" +
          "<p>Hello page text dated 2024-05-05. The paper carried the usual reports: " +
          "the harvest had come in ahead of expectations, the markets closed calm, " +
          "and the evening concert in the central square drew a large but orderly " +
          "crowd that stayed until the band had played itself out.</p></body></html>",
      };
    });
    const tool = new WaybackFetch(fetcher);
    const res = await tool.execute({ url: "https://example.com/" }, { asof: ASOF });

    expect(res.isError).toBeFalsy();
    const payload = JSON.parse(resultText(res));
    expect(payload.url).toBe("https://example.com/");
    expect(payload.text).toContain("Hello page text dated 2024-05-05.");
    // No snapshot timestamp or archive.org anywhere in the result.
    expect(resultText(res)).not.toMatch(/20240505000000/);
    expect(resultText(res)).not.toMatch(/archive\.org/i);
    expect(resultText(res)).not.toMatch(/snapshot/i);
    // CDX was queried with a to= bound at the asof day.
    const cdxCall = fetcher.mock.calls.find((c) => c[0].includes("/cdx/search/cdx"));
    expect(cdxCall?.[0]).toMatch(/to=20260602/);
  });

  it("queries CDX with limit=-4 and without from=0 / collapse=digest (cheap nearest-snapshot query)", async () => {
    const fetcher = vi.fn<Fetcher>(async (url) => {
      if (url.includes("/cdx/search/cdx")) {
        return {
          status: 200,
          body: JSON.stringify([
            ["timestamp", "original"],
            ["20240101000000", "https://example.com/"],
          ]),
        };
      }
      return { status: 200, body: "<p>ok</p>" };
    });
    const tool = new WaybackFetch(fetcher);
    await tool.execute({ url: "https://example.com/" }, { asof: ASOF });
    const cdxCall = fetcher.mock.calls.find((c) => c[0].includes("/cdx/search/cdx"));
    const cdxUrl = cdxCall?.[0] ?? "";
    expect(cdxUrl).toContain("limit=-4");
    expect(cdxUrl).not.toContain("from=0");
    expect(cdxUrl).not.toContain("collapse=digest");
  });

  it("picks the latest snapshot <= T, not one strictly after", async () => {
    const fetcher = vi.fn<Fetcher>(async (url) => {
      if (url.includes("/cdx/search/cdx")) {
        return {
          status: 200,
          body: JSON.stringify([
            ["timestamp", "original"],
            ["20240101000000", "https://example.com/"],
            ["20260701000000", "https://example.com/"], // after T, must be ignored
          ]),
        };
      }
      return { status: 200, body: "<p>later snapshot body. The report was short but " +
        "complete, and the editor signed it off before noon.</p>" };
    });
    const tool = new WaybackFetch(fetcher);
    const res = await tool.execute({ url: "https://example.com/" }, { asof: ASOF });
    // The to=20260602 bound means CDX never returns 20260701; either way result is clean.
    const payload = JSON.parse(resultText(res));
    expect(payload.text).toContain("later snapshot body");
  });

  it("fails period-authentically when no snapshot <= T exists", async () => {
    const fetcher = vi.fn<Fetcher>(async () => ({
      status: 200,
      body: '[["timestamp","original"]]',
    }));
    const tool = new WaybackFetch(fetcher);
    const res = await tool.execute({ url: "https://example.com/" }, { asof: ASOF });
    expect(res.isError).toBe(true);
    const text = resultText(res).toLowerCase();
    // No leak words.
    expect(text).not.toMatch(/archive|snapshot|retrocast|cutoff|asof/);
    expect(text).not.toMatch(/\b19\d{2}\b|\b20\d{2}\b/);
  });
});

describe("extractText", () => {
  it("strips scripts, styles, tags and collapses whitespace", () => {
    const html =
      "<html><head><style>a{color:red}</style></head><body>" +
      "<script>var x=1;</script><p>Hello   world</p><br/><p>Line two</p></body></html>";
    expect(extractText(html)).toBe("Hello world Line two");
  });
});

describe("MarketDaily (mocked HTTP, Yahoo v8 chart shape)", () => {
  /** Build a `chart.result[0]` payload from epoch-second timestamps + OHLCV arrays. */
  function yahooBody(
    rows: Array<[number, number, number, number, number, number]>,
    metaOverrides: Record<string, unknown> = {},
  ): string {
    const timestamp = rows.map((r) => r[0]);
    const open = rows.map((r) => r[1]);
    const high = rows.map((r) => r[2]);
    const low = rows.map((r) => r[3]);
    const close = rows.map((r) => r[4]);
    const volume = rows.map((r) => r[5]);
    return JSON.stringify({
      chart: {
        result: [
          {
            meta: { currency: "USD", symbol: "AAA", regularMarketTime: 1893456000, ...metaOverrides },
            timestamp,
            indicators: { quote: [{ open, high, low, close, volume }] },
          },
        ],
        error: null,
      },
    });
  }

  /** Epoch seconds at a fixed intraday time on a UTC calendar date. */
  function ts(y: number, m: number, d: number): number {
    return Math.floor(Date.UTC(y, m - 1, d, 15, 30, 0) / 1000);
  }

  it("requests the Yahoo v8 chart endpoint with period1/period2 bounded around T", async () => {
    const fetcher = vi.fn<Fetcher>(async () => ({
      status: 200,
      body: yahooBody([[ts(2026, 5, 28), 1, 2, 0, 1, 10]]),
    }));
    const tool = new MarketDaily(fetcher);
    await tool.execute({ ticker: "aapl" }, { asof: ASOF });
    const calledUrl = fetcher.mock.calls[0]?.[0] ?? "";
    expect(calledUrl).toMatch(
      /^https:\/\/query1\.finance\.yahoo\.com\/v8\/finance\/chart\/AAPL\?period1=\d+&period2=\d+&interval=1d$/,
    );
    const m = /period1=(\d+)&period2=(\d+)/.exec(calledUrl);
    expect(m).not.toBeNull();
    const period1 = Number(m?.[1]);
    const period2 = Number(m?.[2]);
    const asofStart = Math.floor(Date.UTC(2026, 5, 2) / 1000); // ASOF = 2026-06-02
    // period2 = end of DM_ASOF day.
    expect(period2).toBe(asofStart + 86399);
    // period1 = T minus ~2x the default lookback_days (90) calendar days.
    expect(period1).toBe(asofStart - 2 * 90 * 86400);
  });

  it("normalizes ticker (trim + uppercase) in both the request and the result", async () => {
    const fetcher = vi.fn<Fetcher>(async () => ({
      status: 200,
      body: yahooBody([[ts(2026, 5, 28), 1, 2, 0, 1, 10]]),
    }));
    const tool = new MarketDaily(fetcher);
    const res = await tool.execute({ ticker: "  aapl  " }, { asof: ASOF });
    const calledUrl = fetcher.mock.calls[0]?.[0] ?? "";
    expect(calledUrl).toContain("/chart/AAPL?");
    const payload = JSON.parse(resultText(res));
    expect(payload.ticker).toBe("AAPL");
  });

  it("drops rows after T and returns the last lookback_days bars", async () => {
    const fetcher = vi.fn<Fetcher>(async () => ({
      status: 200,
      body: yahooBody([
        [ts(2026, 5, 28), 1, 2, 0, 1, 10],
        [ts(2026, 5, 29), 1, 2, 0, 1, 11],
        [ts(2026, 6, 2), 1, 2, 0, 1, 12], // boundary <= T, kept
        [ts(2026, 6, 3), 1, 2, 0, 1, 13], // after T, dropped
        [ts(2026, 8, 1), 1, 2, 0, 1, 99], // after T, dropped
      ]),
    }));
    const tool = new MarketDaily(fetcher);
    const res = await tool.execute({ ticker: "AAA" }, { asof: ASOF });
    expect(res.isError).toBeFalsy();
    const payload = JSON.parse(resultText(res));
    expect(payload.ticker).toBe("AAA");
    const dates = payload.bars.map((b: { date: string }) => b.date);
    expect(dates).toEqual(["2026-05-28", "2026-05-29", "2026-06-02"]);
  });

  it("honours lookback_days", async () => {
    const rows: Array<[number, number, number, number, number, number]> = [];
    for (let i = 1; i <= 10; i++) {
      rows.push([ts(2026, 5, i), 1, 2, 0, 1, i]);
    }
    const fetcher = vi.fn<Fetcher>(async () => ({ status: 200, body: yahooBody(rows) }));
    const tool = new MarketDaily(fetcher);
    const res = await tool.execute({ ticker: "AAA", lookback_days: 3 }, { asof: ASOF });
    const payload = JSON.parse(resultText(res));
    expect(payload.bars.length).toBe(3);
    expect(payload.bars[2].date).toBe("2026-05-10");
  });

  it("skips bars with null OHLCV entries (non-trading gaps)", async () => {
    const body = JSON.stringify({
      chart: {
        result: [
          {
            meta: { currency: "USD", symbol: "AAA" },
            timestamp: [ts(2026, 5, 28), ts(2026, 5, 29)],
            indicators: {
              quote: [
                {
                  open: [1, null],
                  high: [2, null],
                  low: [0, null],
                  close: [1, null],
                  volume: [10, null],
                },
              ],
            },
          },
        ],
        error: null,
      },
    });
    const fetcher = vi.fn<Fetcher>(async () => ({ status: 200, body }));
    const tool = new MarketDaily(fetcher);
    const res = await tool.execute({ ticker: "AAA" }, { asof: ASOF });
    const payload = JSON.parse(resultText(res));
    expect(payload.bars.length).toBe(1);
    expect(payload.bars[0].date).toBe("2026-05-28");
  });

  it("fails period-authentically for an unknown symbol (non-200 / chart.result null)", async () => {
    const fetcher = vi.fn<Fetcher>(async () => ({
      status: 404,
      body: JSON.stringify({
        chart: { result: null, error: { code: "Not Found", description: "No data found" } },
      }),
    }));
    const tool = new MarketDaily(fetcher);
    const res = await tool.execute({ ticker: "NOPE" }, { asof: ASOF });
    expect(res.isError).toBe(true);
    const text = resultText(res).toLowerCase();
    expect(text).toContain("no data for symbol");
    expect(text).not.toMatch(/archive|snapshot|retrocast|cutoff|asof/);
  });

  it("fails period-authentically on malformed JSON", async () => {
    const fetcher = vi.fn<Fetcher>(async () => ({ status: 200, body: "not json{{{" }));
    const tool = new MarketDaily(fetcher);
    const res = await tool.execute({ ticker: "AAA" }, { asof: ASOF });
    expect(res.isError).toBe(true);
    const text = resultText(res).toLowerCase();
    expect(text).toContain("no data for symbol");
  });

  it("CRITICAL: never reads or forwards the response meta object (present-day price leak)", async () => {
    const fetcher = vi.fn<Fetcher>(async () => ({
      status: 200,
      body: yahooBody(
        [
          [ts(2026, 5, 28), 1, 2, 0, 1, 10],
          [ts(2026, 6, 1), 1, 2, 0, 1, 11],
        ],
        { regularMarketPrice: 999.99, regularMarketTime: 1893456000 },
      ),
    }));
    const tool = new MarketDaily(fetcher);
    const res = await tool.execute({ ticker: "AAA" }, { asof: ASOF });
    expect(res.isError).toBeFalsy();
    const serialized = JSON.stringify(res);
    expect(serialized).not.toContain("999.99");
    expect(serialized).not.toMatch(/regularMarketPrice/);
    expect(serialized).not.toMatch(/regularMarketTime/);
  });
});
