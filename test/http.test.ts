import { afterEach, describe, expect, it, vi } from "vitest";
import { realFetcher } from "../src/native/http.js";

/**
 * `realFetcher` is what production native tools use to reach Yahoo/Wayback. The two
 * keyless endpoints want opposite User-Agents (verified live 06.08): Yahoo
 * rejects/challenges non-browser clients, while archive.org hard-blocks a
 * fake-browser UA (HTTP 498) and accepts an honest tool UA instead. This test stubs
 * the global `fetch` — no network touched, fully offline — and asserts the header
 * selected per destination host.
 */
function capturedHeaders(fakeFetch: { mock: { calls: unknown[][] } }, i: number): Record<string, string> {
  const init = fakeFetch.mock.calls[i]?.[1] as RequestInit | undefined;
  const headers: Record<string, string> = {};
  const h = init?.headers;
  if (h !== undefined) {
    for (const [k, v] of Object.entries(h as Record<string, string>)) {
      headers[k] = v;
    }
  }
  return headers;
}

describe("realFetcher (mocked global fetch, no network)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("sends a browser User-Agent header for a non-archive.org host", async () => {
    const fakeFetch = vi.fn(async (_url: string, _init?: RequestInit) => {
      return { status: 200, text: async () => "ok" } as Response;
    });
    vi.stubGlobal("fetch", fakeFetch);

    const fetcher = realFetcher();
    const resp = await fetcher("https://example.com/whatever");

    expect(resp).toEqual({ status: 200, body: "ok" });
    const ua = capturedHeaders(fakeFetch, 0)["User-Agent"];
    expect(typeof ua).toBe("string");
    expect(ua).toMatch(/Mozilla|Chrome|Safari/);
  });

  it("selects User-Agent by destination host: dm-runtime/0.1 for archive.org, browser UA elsewhere", async () => {
    const fakeFetch = vi.fn(async (_url: string, _init?: RequestInit) => {
      return { status: 200, text: async () => "ok" } as Response;
    });
    vi.stubGlobal("fetch", fakeFetch);

    const fetcher = realFetcher();
    await fetcher("https://web.archive.org/cdx/search/cdx?url=https%3A%2F%2Fexample.com%2F");
    await fetcher("https://archive.org/some/path");
    await fetcher("https://query1.finance.yahoo.com/v8/finance/chart/AAPL");

    const waybackUa = capturedHeaders(fakeFetch, 0)["User-Agent"];
    const archiveRootUa = capturedHeaders(fakeFetch, 1)["User-Agent"];
    const yahooUa = capturedHeaders(fakeFetch, 2)["User-Agent"];

    expect(waybackUa).toBe("dm-runtime/0.1");
    expect(archiveRootUa).toBe("dm-runtime/0.1");
    expect(yahooUa).toMatch(/Mozilla|Chrome|Safari/);
    expect(yahooUa).not.toBe("dm-runtime/0.1");
  });

  it("passes an AbortSignal (request timeout) on every request", async () => {
    let sawSignal: unknown;
    const fakeFetch = vi.fn(async (_url: string, init?: RequestInit) => {
      sawSignal = init?.signal;
      return { status: 200, text: async () => "ok" } as Response;
    });
    vi.stubGlobal("fetch", fakeFetch);

    const fetcher = realFetcher();
    await fetcher("https://example.com/whatever");

    expect(sawSignal).toBeInstanceOf(AbortSignal);
  });

  it("turns a thrown network/timeout error into a non-200 FetchResponse, never a throw", async () => {
    const fakeFetch = vi.fn(async () => {
      throw new DOMException("The operation was aborted.", "TimeoutError");
    });
    vi.stubGlobal("fetch", fakeFetch);

    const fetcher = realFetcher();
    const resp = await fetcher("https://example.com/whatever");

    expect(resp.status).toBe(0);
    expect(resp.body).toBe("");
  });
});
