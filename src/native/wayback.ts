import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { Fetcher, NativeExecContext, NativeTool } from "./types.js";
import { periodError } from "./types.js";
import { log } from "../log.js";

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
 *  - A snapshot that extracts to a near-empty shell (client-side-rendered page with
 *    no server-side content) is ALSO a period-authentic failure: silently returning
 *    the blank would starve the player of context while looking like a real page.
 *    Detection is `classifyBlankShell` (below); on detection the tool returns the
 *    SAME "could not reach the page" error the no-snapshot path uses, so the player
 *    cannot distinguish the two. The real classification goes to stderr only.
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
    const verdict = classifyBlankShell(resp.body, text);
    if (verdict.blank) {
      // G5: a curator fallback would hook in here (e.g. retry the snapshot with a
      // rendering-capable fetch and merge whatever content survives). Until then a
      // blank shell is an authentic failure, never a silent blank handed to the
      // player. The classification below is operator-facing (stderr), not
      // player-facing.
      log(`wayback_fetch blank-shell url=${url} detail=${verdict.detail}`);
      return periodError("fetch failed: could not reach the page");
    }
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

/**
 * Blank-shell detection for `dm_wayback_fetch` (W4.3).
 *
 * A client-side-rendered page (React/Vue SPA) returns an HTML shell whose only
 * meaningful content lives in JS bundles that `extractText` cannot run, so it
 * extracts to a near-empty string. Without detection that near-empty string is
 * returned as if it were the page.
 *
 * Thresholds (documented, tuned against test/native/wayback-blank.test.ts):
 *  - `BLANK_TEXT_HARD_FLOOR = 40` chars of extracted text. Below this, the page has
 *    no server-delivered prose at all -> blank shell regardless of markers.
 *  - `BLANK_TEXT_LOW = 200` chars of extracted text. Between the hard floor and this,
 *    a page is only a blank shell if BOTH extra signals fire:
 *      - the raw HTML carries SPA markers (id="root"/id="app" mount points,
 *        hydration state blobs, bundle-script srcs), AND
 *      - `BLANK_RATIO_FLOOR = 0.02`: extracted-text length over raw-HTML length. A
 *        shell is mostly markup/bundle bytes, so the ratio is tiny; a short-but-real
 *        page (error page, stub README) has little HTML around its prose and sits far
 *        above the floor.
 *    The SPA-marker requirement is what keeps short real pages from false-positiving:
 *    no markers -> never blank, whatever the ratio.
 */
export interface BlankShellVerdict {
  blank: boolean;
  /** Operator-facing summary of which signals/thresholds fired (never player-facing). */
  detail: string;
}

export const BLANK_TEXT_HARD_FLOOR = 40;
export const BLANK_TEXT_LOW = 200;
export const BLANK_RATIO_FLOOR = 0.02;

/** SPA markers, name -> pattern. "bundle-script" covers large script-src bundles:
 * built-app script URLs under /static/, /assets/, /dist/ or named bundle/app/main. */
const SPA_MARKERS: ReadonlyArray<readonly [string, RegExp]> = [
  ['id="root"', /\bid\s*=\s*["']root["']/i],
  ['id="app"', /\bid\s*=\s*["']app["']/i],
  ["data-reactroot", /data-reactroot/i],
  ["__NEXT_DATA__", /__NEXT_DATA__/],
  ["__NUXT__", /__NUXT__/],
  ["__INITIAL_STATE__", /__INITIAL_STATE__/],
  ["__PRELOADED_STATE__", /__PRELOADED_STATE__/],
  [
    "bundle-script",
    /<script\b[^>]*\bsrc\s*=\s*["'][^"']*(?:\/static\/|\/assets\/|\/dist\/|bundle|app\.js|main\.js)[^"']*["']/i,
  ],
];

/** Which SPA markers are present in the raw HTML (names only, for the operator log). */
function spaMarkers(html: string): string[] {
  const found: string[] = [];
  for (const [name, re] of SPA_MARKERS) {
    if (re.test(html)) {
      found.push(name);
    }
  }
  return found;
}

/**
 * Classify an extracted result as a blank shell or not. `html` is the RAW response
 * body (markers + ratio are judged against it, including its script/style bytes);
 * `text` is the already whitespace-collapsed `extractText` output.
 */
export function classifyBlankShell(html: string, text: string): BlankShellVerdict {
  const textLen = text.length;
  const htmlLen = html.length;
  const ratio = htmlLen === 0 ? 0 : textLen / htmlLen;

  if (textLen < BLANK_TEXT_HARD_FLOOR) {
    return {
      blank: true,
      detail: `text=${textLen} < hard floor ${BLANK_TEXT_HARD_FLOOR}`,
    };
  }

  if (textLen < BLANK_TEXT_LOW) {
    const markers = spaMarkers(html);
    if (markers.length > 0 && ratio < BLANK_RATIO_FLOOR) {
      return {
        blank: true,
        detail:
          `text=${textLen} < ${BLANK_TEXT_LOW}, ` +
          `text/html ratio=${ratio.toFixed(4)} < ${BLANK_RATIO_FLOOR}, ` +
          `spa markers=[${markers.join(",")}]`,
      };
    }
  }

  return {
    blank: false,
    detail: `text=${textLen}, ratio=${ratio.toFixed(4)}`,
  };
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
