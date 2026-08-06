import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { Fetcher, NativeExecContext, NativeTool } from "./types.js";
import { periodError } from "./types.js";

/**
 * `dm_market_daily` — tier 1a native tool. Daily OHLCV bars for a ticker from the
 * Yahoo Finance v8 chart API (keyless, requires a browser User-Agent), bounded to
 * `[T - ~2*lookback_days, end of T]` via `period1`/`period2`, and additionally
 * truncated to rows with date <= DM_ASOF as belt-and-braces. Returns the last
 * `lookback_days` rows (default 90).
 *
 * CRITICAL LEAK RULE: the response's `chart.result[0].meta` object is NEVER read.
 * It carries present-day fields (`regularMarketPrice`, `regularMarketTime`) that are
 * bare numbers/timestamps the outbound scrubber cannot catch — the only defence is
 * never parsing it. Only `timestamp[]` and `indicators.quote[0].{open,high,low,close,
 * volume}` are read.
 *
 * Period-authentic failure: an unknown symbol, non-200 response, or malformed JSON
 * yields a plain "no data for symbol" tool error — never anything referencing
 * archives, dates, or the cutoff.
 */
export class MarketDaily implements NativeTool {
  readonly name = "market_daily";
  readonly description =
    "Daily market bars (open, high, low, close, volume) for a stock ticker.";
  readonly inputSchema = {
    type: "object" as const,
    properties: {
      ticker: { type: "string", description: "Symbol, e.g. AAPL." },
      lookback_days: {
        type: "integer",
        description: "How many most-recent bars to return (default 90).",
      },
    },
    required: ["ticker"],
  };

  constructor(private readonly fetcher: Fetcher) {}

  async execute(
    args: Record<string, unknown>,
    ctx: NativeExecContext,
  ): Promise<CallToolResult> {
    const rawTicker = args["ticker"];
    if (typeof rawTicker !== "string") {
      return periodError("missing or invalid ticker");
    }
    // Ticker normalization: trim + uppercase. Bare AAPL is Yahoo-native.
    const ticker = rawTicker.trim().toUpperCase();
    if (ticker.length === 0) {
      return periodError("missing or invalid ticker");
    }

    const lookbackRaw = args["lookback_days"];
    const lookback =
      typeof lookbackRaw === "number" && Number.isFinite(lookbackRaw) && lookbackRaw > 0
        ? Math.floor(lookbackRaw)
        : 90;

    const asofStart = dayEpochSeconds(ctx.asof);
    if (asofStart === null) {
      return periodError(`no data for symbol: ${ticker}`);
    }
    const period2 = asofStart + 86399; // end of DM_ASOF day (23:59:59)
    const period1 = asofStart - 2 * lookback * 86400; // ~2x lookback calendar days of slack

    const url =
      `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(ticker)}` +
      `?period1=${period1}&period2=${period2}&interval=1d`;

    let resp;
    try {
      resp = await this.fetcher(url);
    } catch {
      return periodError(`no data for symbol: ${ticker}`);
    }
    if (resp.status !== 200) {
      return periodError(`no data for symbol: ${ticker}`);
    }

    let json: unknown;
    try {
      json = JSON.parse(resp.body);
    } catch {
      return periodError(`no data for symbol: ${ticker}`);
    }

    const bars = extractBars(json, ctx.asof);
    if (bars === null || bars.length === 0) {
      return periodError(`no data for symbol: ${ticker}`);
    }

    const limited = bars.slice(-lookback);
    return {
      content: [{ type: "text", text: JSON.stringify({ ticker, bars: limited }) }],
    };
  }
}

interface Bar {
  date: string;
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
}

/**
 * Parse `chart.result[0].timestamp[]` + `indicators.quote[0].{open,high,low,close,
 * volume}` into bars, dropping any bar dated strictly after `asof`. Deliberately never
 * reads `chart.result[0].meta` — see the CRITICAL LEAK RULE on the class doc comment.
 * Returns `null` on any structural mismatch (treated as "no data" by the caller).
 */
function extractBars(json: unknown, asof: string): Bar[] | null {
  const chart = isRecord(json) ? json["chart"] : undefined;
  const resultArr = isRecord(chart) ? chart["result"] : undefined;
  if (!Array.isArray(resultArr) || resultArr.length === 0) {
    return null;
  }
  const result0: unknown = resultArr[0];
  if (!isRecord(result0)) {
    return null;
  }
  // NOTE: result0["meta"] is intentionally never accessed.
  const timestamps = result0["timestamp"];
  const indicators = result0["indicators"];
  const quoteArr = isRecord(indicators) ? indicators["quote"] : undefined;
  if (!Array.isArray(timestamps) || !Array.isArray(quoteArr) || quoteArr.length === 0) {
    return null;
  }
  const quote0: unknown = quoteArr[0];
  if (!isRecord(quote0)) {
    return null;
  }
  const opens = quote0["open"];
  const highs = quote0["high"];
  const lows = quote0["low"];
  const closes = quote0["close"];
  const volumes = quote0["volume"];
  if (
    !Array.isArray(opens) ||
    !Array.isArray(highs) ||
    !Array.isArray(lows) ||
    !Array.isArray(closes) ||
    !Array.isArray(volumes)
  ) {
    return null;
  }

  const bars: Bar[] = [];
  for (let i = 0; i < timestamps.length; i++) {
    const ts: unknown = timestamps[i];
    const o: unknown = opens[i];
    const h: unknown = highs[i];
    const l: unknown = lows[i];
    const c: unknown = closes[i];
    const v: unknown = volumes[i];
    if (typeof ts !== "number") {
      continue;
    }
    if (o === null || h === null || l === null || c === null || v === null) {
      continue;
    }
    const date = epochSecondsToIsoDate(ts);
    if (date > asof) {
      // Belt-and-braces: period1/period2 already bound this, truncate again anyway.
      continue;
    }
    bars.push({ date, o: num(o), h: num(h), l: num(l), c: num(c), v: num(v) });
  }
  bars.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  return bars;
}

/** Epoch seconds at 00:00:00 UTC for an ISO `YYYY-MM-DD` date, or null if malformed. */
function dayEpochSeconds(isoDate: string): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate);
  if (m === null) {
    return null;
  }
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  return Math.floor(Date.UTC(y, mo - 1, d) / 1000);
}

function epochSecondsToIsoDate(ts: number): string {
  return new Date(ts * 1000).toISOString().slice(0, 10);
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function num(x: unknown): number {
  return typeof x === "number" && Number.isFinite(x) ? x : 0;
}
