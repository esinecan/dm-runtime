import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

/**
 * The outbound scrubber. Applied to EVERY tool result before it reaches the player
 * (and before it is written to the response cache, so cached entries are scrubbed
 * too). Belt-and-braces: the per-tool tier strategy is the primary leak defence;
 * this catches drips — a date that slipped through, an archived URL a downstream
 * echoed back, an HTTP-date header rendered into text.
 *
 * Leak discipline:
 *  (a) calendar dates strictly AFTER DM_ASOF are replaced with the literal REDACTION;
 *      dates on or before T pass through untouched.
 *  (b) `web.archive.org/web/<ts>/` (and `archive.org`) wrappers are stripped, leaving
 *      the original URL.
 *  (c) RFC 1123 / HTTP-date strings after T are redacted.
 *  (d) optional, dm_search-only (`ScrubOptions.redactYearlessMonthDay`): bare
 *      month-day fragments with no year ("June 9", "9 June"), interpreted in T's
 *      calendar year and redacted when strictly after T. OFF by default because
 *      the same-year reading is only sound for freshness-bounded search output.
 *
 * Conservative by design: when a date string is ambiguous (locale), it is redacted if
 * ANY plausible reading falls after T. Over-redaction is cosmetic; under-redaction is
 * a leak.
 */
export const REDACTION = "[\u2026]";

/** Options controlling the scrubber's optional rules. */
export interface ScrubOptions {
  /**
   * Redact YEAR-LESS month-day fragments ("June 9", "Jun 9", "June 9th", "9 June")
   * when the month-day, interpreted in T's calendar year, is strictly after T's
   * month-day. OFF by default — only `dm_search` opts in (see src/proxy.ts): its
   * snippets are freshness-bounded to <= T, so a year-less month-day there is
   * overwhelmingly same-year material, and the one dangerous class found in P5 (a
   * post-T event report phrased as a bare "Aug 04..." month-day) must die. Other
   * tools' payloads may legitimately mention month-days of any year ("August 4th
   * we shipped") and keep the old behavior byte-identical.
   */
  redactYearlessMonthDay?: boolean;
}

const MONTHS: Record<string, number> = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
  jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12,
  january: 1, february: 2, march: 3, april: 4, june: 6,
  july: 7, august: 8, september: 9, october: 10, november: 11, december: 12,
};

/** Calendar year of a YYYYMMDD day number. */
function yearOf(dayNumber: number): number {
  return Math.floor(dayNumber / 10_000);
}

/** Integer YYYYMMDD used for calendar-day comparison. */
function dayNumber(year: number, month1: number, day: number): number | null {
  if (
    !Number.isInteger(year) ||
    !Number.isInteger(month1) ||
    !Number.isInteger(day) ||
    month1 < 1 || month1 > 12 ||
    day < 1 || day > 31
  ) {
    return null;
  }
  const parsed = new Date(Date.UTC(year, month1 - 1, day));
  if (
    parsed.getUTCFullYear() !== year ||
    parsed.getUTCMonth() !== month1 - 1 ||
    parsed.getUTCDate() !== day
  ) {
    return null;
  }
  return year * 10_000 + month1 * 100 + day;
}

function asofDayNumber(asof: string): number {
  const parts = asof.split("-").map(Number);
  const y = parts[0] ?? 0;
  const m = parts[1] ?? 0;
  const d = parts[2] ?? 0;
  return y * 10_000 + m * 100 + d;
}

/** One date-detection rule: a global regex whose capture groups feed `parse`. */
export interface DateDetection {
  re: RegExp;
  /** `cutoff` is the T day number (YYYYMMDD); year-less rules read its year. */
  parse: (groups: string[], cutoff: number) => number | null;
}

/**
 * The ordered calendar-date detections shared by scrubText (redaction) and
 * rewritePostAsofDates (ambient-date rewriting, W3.3/G1.3). ORDER MATTERS: the
 * RFC-1123 HTTP-date rule must run before the bare month-name rules so the whole
 * HTTP-date is consumed atomically, and the year-less rules (YEARLESS_DETECTIONS)
 * always run AFTER every year-bearing rule has consumed (or kept) its matches —
 * re-interpreting a fully-dated past event in T's year would over-fire.
 */
export const DATE_DETECTIONS: readonly DateDetection[] = [
  // ISO YYYY-MM-DD with optional ISO-8601 time swallowed whole (`T` immediately
  // follows the day digit, so a bare `\b` after the day never matches there —
  // both are word characters, no boundary between them — and would silently leave
  // a full "2026-08-01T00:00:00" datetime unredacted otherwise; found live via
  // dm_search's `page_age` field, which the Brave API returns in exactly this shape).
  {
    re: /\b(\d{4})-(\d{2})-(\d{2})(?:T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)?\b/g,
    parse: (g) => dayNumber(Number(g[0]), Number(g[1]), Number(g[2])),
  },
  // DD.MM.YYYY (European / German)
  {
    re: /\b(\d{1,2})\.(\d{1,2})\.(\d{4})\b/g,
    parse: (g) => dayNumber(Number(g[2]), Number(g[1]), Number(g[0])),
  },
  // Slashed DD/MM/YYYY — locale ambiguous. Returns the MAXIMUM valid reading so
  // the `> cutoff` test holds exactly when ANY plausible reading is post-T.
  {
    re: /\b(\d{1,2})\/(\d{1,2})\/(\d{4})\b/g,
    parse: (g) => {
      const d1 = dayNumber(Number(g[2]), Number(g[1]), Number(g[0])); // DD/MM/YYYY
      const d2 = dayNumber(Number(g[2]), Number(g[0]), Number(g[1])); // MM/DD/YYYY
      const readings = [d1, d2].filter((x): x is number => x !== null);
      return readings.length > 0 ? Math.max(...readings) : null;
    },
  },
  // YYYY/MM/DD
  {
    re: /\b(\d{4})\/(\d{1,2})\/(\d{1,2})\b/g,
    parse: (g) => dayNumber(Number(g[0]), Number(g[1]), Number(g[2])),
  },
  // RFC 1123 / HTTP-date: "Wed, 02 Jun 2026 12:00:00 GMT"
  {
    re: /\b(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun),\s+(\d{1,2})\s+([A-Za-z]{3,9})\s+(\d{4})\s+\d{1,2}:\d{2}:\d{2}\s+GMT\b/g,
    parse: (g) => {
      const month = MONTHS[String(g[1] ?? "").toLowerCase()];
      return month === undefined ? null : dayNumber(Number(g[2]), month, Number(g[0]));
    },
  },
  // "June 5, 2026", "Jun 5 2026"
  {
    re: /\b([A-Za-z]{3,9})\s+(\d{1,2}),?\s+(\d{4})\b/g,
    parse: (g) => {
      const month = MONTHS[String(g[0] ?? "").toLowerCase()];
      return month === undefined ? null : dayNumber(Number(g[2]), month, Number(g[1]));
    },
  },
  // "5 June 2026", "5 Jun 2026"
  {
    re: /\b(\d{1,2})\s+([A-Za-z]{3,9})\s+(\d{4})\b/g,
    parse: (g) => {
      const month = MONTHS[String(g[1] ?? "").toLowerCase()];
      return month === undefined ? null : dayNumber(Number(g[2]), month, Number(g[0]));
    },
  },
];

/** Year-less month-day rules (see ScrubOptions.redactYearlessMonthDay). */
export const YEARLESS_DETECTIONS: readonly DateDetection[] = [
  // "June 9", "Jun 9", "June 9th" — but never a day directly followed by a
  // 4-digit year: the year-bearing rules above own those.
  {
    re: /\b([A-Za-z]{3,9})\s+(\d{1,2})(?:st|nd|rd|th)?(?!\s*,?\s*\d{4})\b/g,
    parse: (g, cutoff) => {
      const month = MONTHS[String(g[0] ?? "").toLowerCase()];
      return month === undefined ? null : dayNumber(yearOf(cutoff), month, Number(g[1]));
    },
  },
  // "9 June", "9th June"
  {
    re: /\b(\d{1,2})(?:st|nd|rd|th)?\s+([A-Za-z]{3,9})(?!\s*,?\s*\d{4})\b/g,
    parse: (g, cutoff) => {
      const month = MONTHS[String(g[1] ?? "").toLowerCase()];
      return month === undefined ? null : dayNumber(yearOf(cutoff), month, Number(g[0]));
    },
  },
];

/** Redact every match of `re` for which `parse(groups)` yields a day number strictly after `cutoff`. */
function redact(
  text: string,
  re: RegExp,
  parse: (groups: string[], cutoff: number) => number | null,
  cutoff: number,
): string {
  return text.replace(re, (match, ...rest) => {
    // The trailing two callback args are `offset` and `string`; everything before is
    // a capture group.
    const groups = rest.slice(0, rest.length - 2).map(String);
    const parsed = parse(groups, cutoff);
    if (parsed === null) {
      return match;
    }
    return parsed > cutoff ? REDACTION : match;
  });
}

/** Apply an ordered rule list, redacting matches parsed strictly after `cutoff`. */
function redactAll(text: string, rules: readonly DateDetection[], cutoff: number): string {
  let out = text;
  for (const rule of rules) {
    out = redact(out, rule.re, rule.parse, cutoff);
  }
  return out;
}

/** Strip `web.archive.org/web/<ts>[flag]/<original>` to `<original>`. */
export function stripWaybackWrappers(text: string): string {
  let out = text.replace(
    /https?:\/\/web\.archive\.org\/web\/\d+[a-z_]*\/(https?:\/\/[^\s)"'<>]+)/gi,
    (_m, url) => url,
  );
  // Any leftover wrapper prefix with no recoverable original URL is dropped whole.
  out = out.replace(/https?:\/\/web\.archive\.org\/web\/\d+[a-z_]*\/?/gi, "");
  // archive.org (non-web) wrappers — same treatment, rare.
  out = out.replace(
    /https?:\/\/archive\.org\/web\/\d+[a-z_]*\/(https?:\/\/[^\s)"'<>]+)/gi,
    (_m, url) => url,
  );
  return out;
}

export function scrubText(text: string, asof: string, options: ScrubOptions = {}): string {
  const cutoff = asofDayNumber(asof);
  let out = stripWaybackWrappers(text);

  out = redactAll(out, DATE_DETECTIONS, cutoff);

  // (d) Year-less month-day fragments — dm_search-only (see ScrubOptions): "June 9",
  // "Jun 9", "June 9th", "9 June", "9th June". Interpreted in T's calendar year,
  // redacted only when strictly after T's month-day. Runs last (see
  // YEARLESS_DETECTIONS above for the ordering argument).
  if (options.redactYearlessMonthDay === true) {
    out = redactAll(out, YEARLESS_DETECTIONS, cutoff);
  }

  return out;
}

/**
 * REWRITE, don't redact: replace every calendar date strictly after `asof` with
 * the literal `replacement` string (dates on or before T pass through untouched —
 * same cutoff discipline as scrubText). Used by the pi payload handler
 * (W3.3 / G1.3, src/adapters/pi/payload.ts) for the ambient-date channel: the
 * outgoing system prompt must read as a payload an honestly-dated harness at T
 * would have produced, not as one with holes punched in it.
 */
export function rewritePostAsofDates(
  text: string,
  asof: string,
  replacement: string,
  options: ScrubOptions = {},
): string {
  const cutoff = asofDayNumber(asof);
  const rules =
    options.redactYearlessMonthDay === true
      ? [...DATE_DETECTIONS, ...YEARLESS_DETECTIONS]
      : [...DATE_DETECTIONS];
  let out = text;
  for (const rule of rules) {
    out = out.replace(rule.re, (match, ...rest) => {
      const groups = rest.slice(0, rest.length - 2).map(String);
      const parsed = rule.parse(groups, cutoff);
      return parsed !== null && parsed > cutoff ? replacement : match;
    });
  }
  return out;
}

/**
 * Scrub every text block of a CallToolResult. Returns a shallow-cloned result so the
 * cached/original objects are not mutated. Non-text blocks pass through unchanged.
 */
export function scrubResult(
  result: CallToolResult,
  asof: string,
  options: ScrubOptions = {},
): CallToolResult {
  if (!result || !Array.isArray(result.content)) {
    return result;
  }
  const content = result.content.map((block) => {
    if (block !== null && typeof block === "object" && block.type === "text" && typeof (block as { text?: unknown }).text === "string") {
      const textBlock = block as { type: "text"; text: string };
      return { ...textBlock, text: scrubText(textBlock.text, asof, options) };
    }
    return block;
  });
  return { ...result, content };
}
