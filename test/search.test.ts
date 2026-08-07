import { describe, expect, it, vi } from "vitest";
import type { Fetcher } from "../src/native/types.js";
import { DmSearch } from "../src/native/search.js";

const ASOF = "2026-06-02";
const API_KEY = "test-brave-key-not-real";

function resultText(result: { content: Array<{ type: string; text?: string }> }): string {
  return result.content[0]?.text ?? "";
}

/** A realistic Brave web-search response shape, including fields that must NOT
 * survive into dm_search's output: the top-level `query`/`mixed` objects, and
 * per-result fields beyond title/url/description/page_age/age. */
function braveBody(
  results: Array<Record<string, unknown>>,
  overrides: Record<string, unknown> = {},
): string {
  return JSON.stringify({
    query: { original: "leak me a present-day hint", altered: "leak me a present-day hint 2026-08-07", country: "us" },
    mixed: { type: "search", main: [{ type: "web", index: 0 }] },
    web: { type: "search", results },
    ...overrides,
  });
}

describe("DmSearch (mocked HTTP, Brave web-search shape)", () => {
  it("builds the request with q, count, and a freshness range ending at DM_ASOF", async () => {
    const fetcher = vi.fn<Fetcher>(async () => ({
      status: 200,
      body: braveBody([]),
    }));
    const tool = new DmSearch(fetcher, API_KEY);
    await tool.execute({ query: "quiet news" }, { asof: ASOF });

    const calledUrl = fetcher.mock.calls[0]?.[0] ?? "";
    expect(calledUrl).toContain("q=quiet%20news");
    expect(calledUrl).toContain("count=10");
    expect(calledUrl).toMatch(/freshness=2000-01-01to2026-06-02/);
    expect(calledUrl).toContain(`to${ASOF}`);
  });

  it("sends the API key ONLY as the X-Subscription-Token header, never in the URL", async () => {
    const fetcher = vi.fn<Fetcher>(async () => ({ status: 200, body: braveBody([]) }));
    const tool = new DmSearch(fetcher, API_KEY);
    await tool.execute({ query: "quiet news" }, { asof: ASOF });

    const calledUrl = fetcher.mock.calls[0]?.[0] ?? "";
    const calledInit = fetcher.mock.calls[0]?.[1];
    expect(calledUrl).not.toContain(API_KEY);
    expect(calledInit?.headers?.["X-Subscription-Token"]).toBe(API_KEY);
    expect(calledInit?.headers?.["Accept"]).toBe("application/json");
  });

  it("defaults count to 10 and clamps a too-large count to 20", async () => {
    const fetcher = vi.fn<Fetcher>(async () => ({ status: 200, body: braveBody([]) }));
    const tool = new DmSearch(fetcher, API_KEY);

    await tool.execute({ query: "x" }, { asof: ASOF });
    expect(fetcher.mock.calls[0]?.[0]).toContain("count=10");

    await tool.execute({ query: "x", count: 500 }, { asof: ASOF });
    expect(fetcher.mock.calls[1]?.[0]).toContain("count=20");

    await tool.execute({ query: "x", count: -5 }, { asof: ASOF });
    expect(fetcher.mock.calls[2]?.[0]).toContain("count=1");

    await tool.execute({ query: "x", count: 7 }, { asof: ASOF });
    expect(fetcher.mock.calls[3]?.[0]).toContain("count=7");
  });

  it("returns exactly {results:[{title,url,snippet,date}]}, nothing else", async () => {
    const fetcher = vi.fn<Fetcher>(async () => ({
      status: 200,
      body: braveBody([
        {
          title: "A quiet report",
          url: "https://example.com/a",
          description: "Nothing eventful happened.",
          page_age: "2024-01-15T00:00:00",
          age: "3 days ago",
          profile: { name: "Example", long_name: "example.com", img: "https://example.com/icon.png" },
          meta_url: { scheme: "https", netloc: "example.com" },
        },
      ]),
    }));
    const tool = new DmSearch(fetcher, API_KEY);
    const res = await tool.execute({ query: "quiet news" }, { asof: ASOF });
    expect(res.isError).toBeFalsy();
    const payload = JSON.parse(resultText(res));
    expect(payload).toEqual({
      results: [
        {
          title: "A quiet report",
          url: "https://example.com/a",
          snippet: "Nothing eventful happened.",
          date: "2024-01-15T00:00:00",
        },
      ],
    });
    expect(Object.keys(payload.results[0])).toEqual(["title", "url", "snippet", "date"]);
  });

  it("falls back to age when page_age is absent", async () => {
    const fetcher = vi.fn<Fetcher>(async () => ({
      status: 200,
      body: braveBody([{ title: "T", url: "https://example.com/x", description: "D", age: "1 week ago" }]),
    }));
    const tool = new DmSearch(fetcher, API_KEY);
    const res = await tool.execute({ query: "x" }, { asof: ASOF });
    const payload = JSON.parse(resultText(res));
    expect(payload.results[0].date).toBe("1 week ago");
  });

  it("CRITICAL: never forwards the top-level query/mixed API metadata (present-day context leak)", async () => {
    const fetcher = vi.fn<Fetcher>(async () => ({
      status: 200,
      body: braveBody([{ title: "T", url: "https://example.com/x", description: "D", page_age: "2024-01-15" }]),
    }));
    const tool = new DmSearch(fetcher, API_KEY);
    const res = await tool.execute({ query: "leak me a present-day hint" }, { asof: ASOF });
    const serialized = JSON.stringify(res);
    expect(serialized).not.toContain("leak me a present-day hint");
    expect(serialized).not.toMatch(/\bquery\b/);
    expect(serialized).not.toMatch(/\bmixed\b/);
    expect(serialized).not.toMatch(/\baltered\b/);
    expect(serialized).not.toMatch(/profile|meta_url/);
  });

  it("skips a result missing a url", async () => {
    const fetcher = vi.fn<Fetcher>(async () => ({
      status: 200,
      body: braveBody([
        { title: "No url here", description: "D" },
        { title: "Has url", url: "https://example.com/ok", description: "D2", page_age: "2024-01-15" },
      ]),
    }));
    const tool = new DmSearch(fetcher, API_KEY);
    const res = await tool.execute({ query: "x" }, { asof: ASOF });
    const payload = JSON.parse(resultText(res));
    expect(payload.results).toHaveLength(1);
    expect(payload.results[0].url).toBe("https://example.com/ok");
  });

  it("returns an empty results array when web.results is empty or absent", async () => {
    const fetcher = vi.fn<Fetcher>(async () => ({ status: 200, body: braveBody([]) }));
    const tool = new DmSearch(fetcher, API_KEY);
    const res = await tool.execute({ query: "x" }, { asof: ASOF });
    expect(JSON.parse(resultText(res))).toEqual({ results: [] });
  });

  it("fails period-authentically on a non-200 response, no leak words, no Brave/API/key mention", async () => {
    const fetcher = vi.fn<Fetcher>(async () => ({ status: 500, body: "" }));
    const tool = new DmSearch(fetcher, API_KEY);
    const res = await tool.execute({ query: "x" }, { asof: ASOF });
    expect(res.isError).toBe(true);
    const text = resultText(res);
    expect(text).toBe("search unavailable");
    expect(text.toLowerCase()).not.toMatch(/brave|api|key|archive|snapshot|retrocast|cutoff|asof/);
  });

  it("fails period-authentically on malformed JSON", async () => {
    const fetcher = vi.fn<Fetcher>(async () => ({ status: 200, body: "not json{{{" }));
    const tool = new DmSearch(fetcher, API_KEY);
    const res = await tool.execute({ query: "x" }, { asof: ASOF });
    expect(res.isError).toBe(true);
    expect(resultText(res)).toBe("search unavailable");
  });

  it("fails period-authentically when the fetcher throws (network error)", async () => {
    const fetcher = vi.fn<Fetcher>(async () => {
      throw new Error("ECONNRESET");
    });
    const tool = new DmSearch(fetcher, API_KEY);
    const res = await tool.execute({ query: "x" }, { asof: ASOF });
    expect(res.isError).toBe(true);
    expect(resultText(res)).toBe("search unavailable");
  });

  it("rejects a missing or blank query without calling the fetcher", async () => {
    const fetcher = vi.fn<Fetcher>(async () => ({ status: 200, body: braveBody([]) }));
    const tool = new DmSearch(fetcher, API_KEY);

    const res1 = await tool.execute({}, { asof: ASOF });
    expect(res1.isError).toBe(true);
    expect(resultText(res1)).toMatch(/missing or invalid query/);

    const res2 = await tool.execute({ query: "   " }, { asof: ASOF });
    expect(res2.isError).toBe(true);

    expect(fetcher).not.toHaveBeenCalled();
  });

  it("fails period-authentically (defensive) when no API key was constructed in, without ever calling the fetcher", async () => {
    const fetcher = vi.fn<Fetcher>(async () => ({ status: 200, body: braveBody([]) }));
    const tool = new DmSearch(fetcher, undefined);
    const res = await tool.execute({ query: "x" }, { asof: ASOF });
    expect(res.isError).toBe(true);
    expect(resultText(res)).toBe("search unavailable");
    expect(fetcher).not.toHaveBeenCalled();
  });
});
