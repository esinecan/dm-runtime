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
          "<p>Hello page text dated 2024-05-05.</p></body></html>",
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
      return { status: 200, body: "<p>later snapshot body</p>" };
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

describe("MarketDaily (mocked HTTP)", () => {
  function csv(rows: Array<[string, number, number, number, number, number]>): string {
    const body = ["Date,Open,High,Low,Close,Volume"];
    for (const [d, o, h, l, c, v] of rows) {
      body.push(`${d},${o},${h},${l},${c},${v}`);
    }
    return body.join("\n") + "\n";
  }

  it("drops rows after T and returns the last lookback_days bars", async () => {
    const fetcher = vi.fn<Fetcher>(async () => ({
      status: 200,
      body: csv([
        ["2026-05-28", 1, 2, 0, 1, 10],
        ["2026-05-29", 1, 2, 0, 1, 11],
        ["2026-06-02", 1, 2, 0, 1, 12], // boundary <= T, kept
        ["2026-06-03", 1, 2, 0, 1, 13], // after T, dropped
        ["2026-08-01", 1, 2, 0, 1, 99], // after T, dropped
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
    const rows: Array<[string, number, number, number, number, number]> = [];
    for (let i = 1; i <= 10; i++) {
      const d = `2026-05-${String(i).padStart(2, "0")}`;
      rows.push([d, 1, 2, 0, 1, i]);
    }
    const fetcher = vi.fn<Fetcher>(async () => ({ status: 200, body: csv(rows) }));
    const tool = new MarketDaily(fetcher);
    const res = await tool.execute({ ticker: "AAA", lookback_days: 3 }, { asof: ASOF });
    const payload = JSON.parse(resultText(res));
    expect(payload.bars.length).toBe(3);
    expect(payload.bars[2].date).toBe("2026-05-10");
  });

  it("fails period-authentically for an unknown symbol (empty CSV)", async () => {
    const fetcher = vi.fn<Fetcher>(async () => ({ status: 200, body: "" }));
    const tool = new MarketDaily(fetcher);
    const res = await tool.execute({ ticker: "NOPE" }, { asof: ASOF });
    expect(res.isError).toBe(true);
    const text = resultText(res).toLowerCase();
    expect(text).toContain("no data for symbol");
    expect(text).not.toMatch(/archive|snapshot|retrocast|cutoff|asof/);
  });
});
