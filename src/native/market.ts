import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { Fetcher, NativeExecContext, NativeTool } from "./types.js";
import { periodError } from "./types.js";

/**
 * `dm_market_daily` — tier 1a native tool. Daily OHLCV bars for a ticker from Stooq
 * (keyless CSV), truncated to rows with date <= DM_ASOF, returning the last
 * `lookback_days` rows (default 90). Bar dates on or before T are period-authentic.
 *
 * Period-authentic failure: an unknown symbol / empty CSV yields a plain "no data for
 * symbol" tool error — never anything referencing archives, dates, or the cutoff.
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
    const ticker = args["ticker"];
    if (typeof ticker !== "string" || ticker.length === 0) {
      return periodError("missing or invalid ticker");
    }
    const lookbackRaw = args["lookback_days"];
    const lookback =
      typeof lookbackRaw === "number" && Number.isFinite(lookbackRaw) && lookbackRaw > 0
        ? Math.floor(lookbackRaw)
        : 90;

    const url = `https://stooq.com/q/d/l/?s=${encodeURIComponent(ticker.toLowerCase())}&i=d`;
    const resp = await this.fetcher(url);
    if (resp.status !== 200 || resp.body.trim().length === 0) {
      return periodError(`no data for symbol: ${ticker}`);
    }

    const bars = parseBars(resp.body, ctx.asof);
    if (bars.length === 0) {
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

/** Parse a Stooq CSV body, dropping rows dated strictly after `asof` (ISO lexical compare). */
function parseBars(body: string, asof: string): Bar[] {
  const lines = body.split(/\r?\n/);
  const bars: Bar[] = [];
  let started = false;
  for (const line of lines) {
    if (line.trim().length === 0) {
      continue;
    }
    const cells = line.split(",");
    if (!started) {
      started = true;
      // First non-empty line is the header. Skip it.
      continue;
    }
    if (cells.length < 6) {
      continue;
    }
    const date = cells[0];
    if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      continue;
    }
    if (date > asof) {
      continue;
    }
    const bar: Bar = {
      date,
      o: num(cells[1]),
      h: num(cells[2]),
      l: num(cells[3]),
      c: num(cells[4]),
      v: num(cells[5]),
    };
    bars.push(bar);
  }
  bars.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  return bars;
}

function num(s: string | undefined): number {
  if (typeof s !== "string") {
    return 0;
  }
  const n = Number(s);
  return Number.isFinite(n) ? n : 0;
}
