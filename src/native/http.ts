import type { Fetcher, FetchResponse } from "./types.js";

/**
 * Real HTTP fetcher over the global `fetch` (Node >= 18). Follows redirects, reads
 * the body as UTF-8 text. Used by the production proxy.
 */
export function realFetcher(): Fetcher {
  return async (url: string): Promise<FetchResponse> => {
    const res = await fetch(url, { redirect: "follow" });
    const body = await res.text();
    return { status: res.status, body };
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
 *  - stooq ticker "NOPE"                                     -> empty body (no data)
 *
 * When `DM_LEAK_PROBE_BREAK` is set, the served payloads contain a deliberately
 * post-T date and an archive.org wrapper — so the leak probe can demonstrate that,
 * with scrubbing absent (DM_DISABLE_SCRUB), it catches real violations.
 */
export function mockFetcher(env: NodeJS.ProcessEnv = process.env): Fetcher {
  const breakMode = env["DM_LEAK_PROBE_BREAK"];
  const breaking = breakMode !== undefined && breakMode !== "" && breakMode !== "0";
  const leakDate = "2031-01-15";

  return async (url: string): Promise<FetchResponse> => {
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

    // Stooq daily CSV.
    if (lower.includes("stooq.com/q/d/l/")) {
      const ticker = stooqTicker(url);
      if (ticker === "NOPE") {
        return { status: 200, body: "" };
      }
      const rows = [
        "Date,Open,High,Low,Close,Volume",
        "2024-01-02,100.0,101.5,99.5,101.0,1000",
        "2024-01-03,101.0,102.5,100.5,102.0,1100",
        "2024-01-04,102.0,103.0,101.5,102.5,900",
        "2024-01-05,102.5,104.0,102.0,103.5,1200",
      ];
      return { status: 200, body: rows.join("\n") + "\n" };
    }

    return { status: 404, body: "" };
  };
}

function decodeTarget(cdxUrl: string): string {
  const idx = cdxUrl.indexOf("url=");
  if (idx === -1) {
    return "";
  }
  return decodeURIComponent(cdxUrl.slice(idx + 4).split("&")[0] ?? "");
}

function stooqTicker(url: string): string {
  const m = /[?&]s=([^&]+)/i.exec(url);
  if (m === null || m[1] === undefined) {
    return "";
  }
  return decodeURIComponent(m[1]).toUpperCase();
}
