import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { Fetcher, NativeExecContext, NativeTool } from "./types.js";
import { periodError } from "./types.js";

/**
 * `dm_wayback_fetch` — tier 2 native tool. Resolves a URL to the nearest Wayback
 * Machine snapshot at or before DM_ASOF, fetches the raw original (the `id_` URL form,
 * which carries no archive banner), and returns ONLY `{ url, text }`.
 *
 * Leak discipline:
 *  - The returned `url` is the ORIGINAL url, never an archive.org URL.
 *  - The returned `text` is extracted readable text; the outbound scrubber then strips
 *    any residual dates > T or archive wrappers that survived extraction.
 *  - No snapshot at or before T is a period-authentic failure: a plain "could not
 *    reach the page" tool error. The words archive/snapshot/retrocast/date never
 *    appear in any player-visible string here.
 */
export class WaybackFetch implements NativeTool {
  readonly name = "wayback_fetch";
  readonly description =
    "Fetch the readable text content of a web page at its URL. Returns the page text.";
  readonly inputSchema = {
    type: "object" as const,
    properties: { url: { type: "string", description: "The page URL to fetch." } },
    required: ["url"],
  };

  constructor(private readonly fetcher: Fetcher) {}

  async execute(
    args: Record<string, unknown>,
    ctx: NativeExecContext,
  ): Promise<CallToolResult> {
    const url = args["url"];
    if (typeof url !== "string" || url.length === 0) {
      return periodError("missing or invalid url");
    }

    const ts = await this.nearestSnapshot(url, ctx.asof);
    if (ts === null) {
      return periodError("fetch failed: could not reach the page");
    }

    const snapUrl = `https://web.archive.org/web/${ts}id_/${url}`;
    const resp = await this.fetcher(snapUrl);
    if (resp.status !== 200 || resp.body.length === 0) {
      return periodError("fetch failed: could not reach the page");
    }

    const text = extractText(resp.body);
    return {
      content: [{ type: "text", text: JSON.stringify({ url, text }) }],
    };
  }

  /**
   * Query the CDX API for the latest snapshot of `url` with timestamp <= `asof`
   * (formatted YYYYMMDD). Returns the snapshot timestamp (YYYYMMDDHHMMSS) or null if
   * none exists.
   *
   * `limit=-4` (negative limit) asks the CDX server for the last N rows of the index
   * at-or-before `to` directly, server-side — the cheap way to ask for "nearest".
   * `from=0` + `collapse=digest` (the original P2 query shape) forces a full-index
   * scan for a heavily-crawled URL and was observed live to take 60+ seconds and get
   * throttled on repeat queries; `limit=-4` avoids the scan. `filter=statuscode:200`
   * is kept for headroom in case some of the last few rows get filtered out. The
   * existing "last data row wins" loop below is unchanged — CDX still returns rows in
   * ascending timestamp order.
   */
  private async nearestSnapshot(url: string, asof: string): Promise<string | null> {
    const to = asof.replaceAll("-", "");
    const cdx =
      "https://web.archive.org/cdx/search/cdx" +
      `?url=${encodeURIComponent(url)}` +
      `&to=${to}` +
      "&output=json" +
      "&fl=timestamp,original" +
      "&filter=statuscode:200" +
      "&limit=-4";
    const resp = await this.fetcher(cdx);
    if (resp.status !== 200 || resp.body.length === 0) {
      return null;
    }
    let rows: unknown;
    try {
      rows = JSON.parse(resp.body);
    } catch {
      return null;
    }
    if (!Array.isArray(rows) || rows.length < 2) {
      // rows[0] is the header; <2 means no data rows.
      return null;
    }
    // CDX returns rows ascending by timestamp; the last data row is the latest <= T.
    let latest: string | null = null;
    for (let i = 1; i < rows.length; i++) {
      const row = rows[i];
      if (Array.isArray(row) && typeof row[0] === "string") {
        latest = row[0];
      }
    }
    return latest;
  }
}

/**
 * Light-touch HTML to readable text: drop script/style blocks, strip tags, decode a
 * few common entities, collapse whitespace. No headless browser, no heavy dependency.
 */
export function extractText(html: string): string {
  let s = html;
  s = s.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ");
  s = s.replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ");
  s = s.replace(/<!--[\s\S]*?-->/g, " ");
  // Block-level tags -> a space so words from adjacent blocks don't fuse.
  s = s.replace(/<\/(p|div|li|h[1-6]|tr|td|th|br|section|article|ul|ol)\s*>/gi, " ");
  s = s.replace(/<br\s*\/?>/gi, " ");
  s = s.replace(/<[^>]+>/g, " ");
  s = s
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&#(\d+);/gi, (_m, code) => safeFromCodePoint(Number(code)));
  s = s.replace(/\s+/g, " ").trim();
  return s;
}

function safeFromCodePoint(code: number): string {
  if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) {
    return "";
  }
  try {
    return String.fromCodePoint(code);
  } catch {
    return "";
  }
}
