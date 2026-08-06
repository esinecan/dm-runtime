import { afterEach, describe, expect, it, vi } from "vitest";
import { realFetcher } from "../src/native/http.js";

/**
 * `realFetcher` is what production native tools use to reach Yahoo/Wayback. Both are
 * keyless endpoints that were verified (06.08) to require a browser User-Agent from
 * non-browser clients. This test stubs the global `fetch` — no network touched, fully
 * offline — and asserts the header is present on every request.
 */
describe("realFetcher (mocked global fetch, no network)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("sends a browser User-Agent header on every request", async () => {
    const calls: Array<{ url: string; headers: Record<string, string> }> = [];
    const fakeFetch = vi.fn(async (url: string, init?: RequestInit) => {
      const headers: Record<string, string> = {};
      const h = init?.headers;
      if (h !== undefined) {
        for (const [k, v] of Object.entries(h as Record<string, string>)) {
          headers[k] = v;
        }
      }
      calls.push({ url, headers });
      return {
        status: 200,
        text: async () => "ok",
      } as Response;
    });
    vi.stubGlobal("fetch", fakeFetch);

    const fetcher = realFetcher();
    const resp = await fetcher("https://example.com/whatever");

    expect(resp).toEqual({ status: 200, body: "ok" });
    expect(calls.length).toBe(1);
    const ua = calls[0]?.headers["User-Agent"];
    expect(typeof ua).toBe("string");
    expect(ua).toMatch(/Mozilla|Chrome|Safari/);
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
