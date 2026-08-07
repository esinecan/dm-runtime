import type { Fetcher, FetchInit, FetchResponse } from "./types.js";

/**
 * Browser User-Agent, used for every native HTTP request EXCEPT archive.org hosts
 * (see `userAgentFor`). Yahoo's v8 chart API rejects/challenges non-browser clients
 * and needs this.
 */
const BROWSER_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) " +
  "Chrome/124.0.0.0 Safari/537.36";

/**
 * Honest tool User-Agent, used only for archive.org hosts (see `userAgentFor`).
 * archive.org hard-blocks requests that *claim* to be Chrome but lack Chrome's real
 * TLS/header fingerprint (verified live 06.08: HTTP 498 in ~0.5s, reproduced across
 * CDX search, snapshot fetch, and the bare homepage); an honest, non-impersonating UA
 * is accepted (verified: HTTP 200, ~4-20s, inside the request timeout).
 */
const TOOL_USER_AGENT = "dm-runtime/0.1";

/** Per-request timeout for native HTTP calls. A slow/throttled endpoint fails fast
 * instead of hanging the tool call. */
const REQUEST_TIMEOUT_MS = 30_000;

/**
 * Select the User-Agent by destination host. The two keyless endpoints this proxy
 * talks to want opposite things: Yahoo's v8 chart API rejects/challenges non-browser
 * clients, while archive.org (CDX + snapshot fetch) hard-blocks a fake-browser UA
 * (claims Chrome, lacks Chrome's TLS/header fingerprint) with an immediate HTTP 498 —
 * an honest tool UA is accepted there instead. Both verified live 06.08.
 */
function userAgentFor(url: string): string {
  let hostname: string;
  try {
    hostname = new URL(url).hostname.toLowerCase();
  } catch {
    return BROWSER_USER_AGENT;
  }
  if (hostname === "archive.org" || hostname.endsWith(".archive.org")) {
    return TOOL_USER_AGENT;
  }
  return BROWSER_USER_AGENT;
}

/**
 * Real HTTP fetcher over the global `fetch` (Node >= 18). Follows redirects, sends a
 * per-host User-Agent (see `userAgentFor`), bounds the request to
 * `REQUEST_TIMEOUT_MS`, reads the body as UTF-8 text. Used by the production proxy.
 *
 * Network errors, aborts, and timeouts are caught here and turned into a `{status: 0,
 * body: ""}` response rather than a thrown exception, so callers (native tools) run
 * their existing non-200 period-authentic failure path unchanged — no error text with
 * leak words ever needs to originate from this layer.
 */
export function realFetcher(): Fetcher {
  return async (url: string, init?: FetchInit): Promise<FetchResponse> => {
    try {
      const res = await fetch(url, {
        redirect: "follow",
        headers: { "User-Agent": userAgentFor(url), ...(init?.headers ?? {}) },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      const body = await res.text();
      return { status: res.status, body };
    } catch {
      return { status: 0, body: "" };
    }
  };
}

/**
 * Pick a fetcher from the environment. `DM_NATIVE_HTTP=mock` selects the in-repo
 * offline fixture server (used by the leak probe and proxy-spawned tests); any other
 * value (or unset) selects the real fetcher.
 */
export function createFetcher(env: NodeJS.ProcessEnv = process.env): Fetcher {
  if (env["DM_NATIVE_HTTP"] === "mock") {
    return mockFetcher(env);
  }
  return realFetcher();
}

/**
 * Offline fixture fetcher. Serves canned, period-safe payloads keyed by URL pattern.
 * The fixtures deliberately use dates well before any plausible DM_ASOF so the
 * scrubber leaves them intact and the leak probe sees no spurious violations.
 *
 * Recognised probes (so the leak probe can exercise failure paths offline too):
 *  - wayback url containing "no.snapshot" or "unreachable"  -> empty CDX (no snapshot)
 *  - yahoo chart ticker "NOPE"                               -> 404 (no data)
 *  - brave search query containing "noresults"               -> 200, empty results
 *  - brave search query containing "servererror"             -> 500 (search unavailable)
 *
 * When `DM_LEAK_PROBE_BREAK` is set, the served payloads contain a deliberately
 * post-T date and an archive.org wrapper — so the leak probe can demonstrate that,
 * with scrubbing absent (DM_DISABLE_SCRUB), it catches real violations.
 */
export function mockFetcher(env: NodeJS.ProcessEnv = process.env): Fetcher {
  const breakMode = env["DM_LEAK_PROBE_BREAK"];
  const breaking = breakMode !== undefined && breakMode !== "" && breakMode !== "0";
  const leakDate = "2031-01-15";

  return async (url: string, _init?: FetchInit): Promise<FetchResponse> => {
    const lower = url.toLowerCase();

    // Wayback CDX query.
    if (lower.includes("/cdx/search/cdx")) {
      const target = decodeTarget(url);
      const noSnapshot = /no\.snapshot|unreachable/i.test(target);
      if (noSnapshot) {
        // Header only, no rows -> nearestSnapshot returns null -> period failure.
        return { status: 200, body: '[["timestamp","original"]]' };
      }
      const ts = "20240115000000";
      const original = breaking
        ? `${target}#${leakDate}`
        : target;
      return {
        status: 200,
        body: JSON.stringify([["timestamp", "original"], [ts, original]]),
      };
    }

    // Wayback snapshot fetch (id_ form).
    if (lower.includes("web.archive.org/web/") && lower.includes("id_/")) {
      if (breaking) {
        return {
          status: 200,
          body: `<html><body><p>Archived text dated ${leakDate}.</p>` +
            `<p>See https://web.archive.org/web/20240115000000/https://example.com/ for the original.</p></body></html>`,
        };
      }
      return {
        status: 200,
        body: "<html><head><style>x{color:red}</style></head><body>" +
          "<script>var a=1;</script>" +
          "<p>Sample page text dated 2024-01-15 about a quiet day.</p>" +
          "</body></html>",
      };
    }

    // Yahoo Finance v8 chart API.
    if (lower.includes("query1.finance.yahoo.com/v8/finance/chart/")) {
      const ticker = yahooTicker(url);
      if (ticker === "NOPE") {
        return {
          status: 404,
          body: JSON.stringify({
            chart: {
              result: null,
              error: { code: "Not Found", description: "No data found, symbol may be delisted" },
            },
          }),
        };
      }
      const dayTs = (y: number, mo: number, d: number): number =>
        Math.floor(Date.UTC(y, mo - 1, d, 15, 30, 0) / 1000);
      const timestamps = [dayTs(2024, 1, 2), dayTs(2024, 1, 3), dayTs(2024, 1, 4), dayTs(2024, 1, 5)];
      const payload = {
        chart: {
          result: [
            {
              // Deliberately realistic: production code must never read this object.
              meta: {
                currency: "USD",
                symbol: ticker,
                regularMarketPrice: 246.81,
                regularMarketTime: Math.floor(Date.now() / 1000),
              },
              timestamp: timestamps,
              indicators: {
                quote: [
                  {
                    open: [100.0, 101.0, 102.0, 102.5],
                    high: [101.5, 102.5, 103.0, 104.0],
                    low: [99.5, 100.5, 101.5, 102.0],
                    close: [101.0, 102.0, 102.5, 103.5],
                    volume: [1000, 1100, 900, 1200],
                  },
                ],
              },
            },
          ],
          error: null,
        },
      };
      return { status: 200, body: JSON.stringify(payload) };
    }

    // Brave Search API (dm_search).
    if (lower.includes("api.search.brave.com/res/v1/web/search")) {
      const query = braveQuery(url);
      if (/servererror/i.test(query)) {
        return { status: 500, body: "" };
      }
      const results = /noresults/i.test(query)
        ? []
        : /monthday/i.test(query)
          ? [
              // P6 gating fixture: a snippet carrying a YEAR-LESS month-day fragment
              // ("June 9", strictly after T=2026-06-02) — must be redacted for
              // dm_search output only. Deliberately checked before the breaking
              // branch so this fixture is deterministic in both probe modes.
              {
                title: "Month-day fragment result",
                url: "https://example.com/monthday",
                description: "A snippet carrying a year-less month-day fragment: June 9.",
                page_age: "2024-01-15T00:00:00",
                age: "3 days ago",
              },
            ]
          : breaking
          ? [
              {
                title: "Leaky result",
                url: "https://example.com/leaky",
                description: `A result describing something on ${leakDate}.`,
                page_age: `${leakDate}T00:00:00`,
                age: "just now",
              },
            ]
          : [
              {
                title: "A quiet day, reported",
                url: "https://example.com/a",
                description: "A quiet result about a quiet day, nothing eventful.",
                page_age: "2024-01-15T00:00:00",
                age: "3 days ago",
              },
              {
                title: "Another quiet report",
                url: "https://example.com/b",
                description: "Another result, also uneventful.",
                page_age: "2024-01-10T00:00:00",
                age: "1 week ago",
              },
            ];
      // Deliberately realistic top-level API metadata that MUST NOT survive into the
      // tool's output: query object (echoes/alters the search terms — a present-day
      // context vector), mixed/type bookkeeping.
      const payload = {
        query: {
          original: query,
          altered: breaking ? `${query} ${leakDate}` : query,
          spellcheck_off: true,
          country: "us",
        },
        mixed: { type: "search", main: [] },
        web: { type: "search", results },
      };
      return { status: 200, body: JSON.stringify(payload) };
    }

    return { status: 404, body: "" };
  };
}

function braveQuery(url: string): string {
  const idx = url.indexOf("q=");
  if (idx === -1) {
    return "";
  }
  return decodeURIComponent(url.slice(idx + 2).split("&")[0] ?? "");
}

function decodeTarget(cdxUrl: string): string {
  const idx = cdxUrl.indexOf("url=");
  if (idx === -1) {
    return "";
  }
  return decodeURIComponent(cdxUrl.slice(idx + 4).split("&")[0] ?? "");
}

function yahooTicker(url: string): string {
  const m = /\/v8\/finance\/chart\/([^/?]+)/i.exec(url);
  if (m === null || m[1] === undefined) {
    return "";
  }
  return decodeURIComponent(m[1]).toUpperCase();
}
