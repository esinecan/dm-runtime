import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { Fetcher, NativeExecContext, NativeTool } from "./types.js";
import { periodError } from "./types.js";

const DEFAULT_COUNT = 10;
const MAX_COUNT = 20;
const FRESHNESS_START = "2000-01-01";

/**
 * `dm_search` — tier 1b native tool. Calls the Brave Search API directly (recon on
 * 07.08 killed the original v0 plan of routing through the box's brave-search MCP
 * downstream under a `requery` strategy: that downstream's tool schema exposes only
 * query/count/offset, with no freshness arg to inject — see DESIGN.md). The Brave
 * HTTP API itself honors a `freshness=<from>to<to>` range directly, verified live
 * 07.08 with the box's key.
 *
 * Leak discipline:
 *  - The outgoing request is date-bounded with `freshness=2000-01-01to<DM_ASOF>`, so
 *    every result the API returns is dated at or before T by construction.
 *  - The API key travels ONLY in the `X-Subscription-Token` header, never the URL,
 *    never logged, never cached, never surfaces in any player-visible string.
 *  - The output is a hard allowlist of four fields per result — `{ title, url,
 *    snippet, date }` — read from `web.results[].{title,url,description,page_age|
 *    age}`. Nothing else from the response passes through: no `query` object (which
 *    echoes/alters the search terms back — a present-day context vector in its own
 *    right), no `mixed`/bookkeeping fields, nothing.
 *  - Residual leak (accepted for v0/v1 per DESIGN.md tier 1b): result RANKING is
 *    today's ranker, even though every document it ranks is date-bounded. A ranking
 *    that surfaces documents in an order shaped by outcomes after T is a real, subtler
 *    leak channel this tool does not and cannot close — only requery-bounded document
 *    dates are enforced here.
 *  - SECOND residual leak, found live during the P5 smoke test (not hypothetical):
 *    a result's own `description`/snippet text can itself carry a bare month-day
 *    fragment with NO year — e.g. a finviz snippet returned "Aug 04, 11:15 AM..."
 *    while that same result's `page_age` was safely 2026-05-26, T was 2026-06-07 —
 *    almost certainly a live/dynamic ticker element on the crawled page bleeding
 *    into the indexed snippet text, independent of the page's own crawl-age
 *    metadata. CLOSED in P6: the outbound scrubber now redacts year-less month-day
 *    fragments ("June 9", "9 June", ordinals) interpreted in T's calendar year
 *    when strictly after T, via the `redactYearlessMonthDay` scrub option — which
 *    the proxy enables for `dm_search` output ONLY (snippets are freshness-bounded
 *    to <= T, so the same-year reading is sound there; other tools' payloads may
 *    legitimately mention month-days of any year and keep the old byte-identical
 *    behavior). See src/scrub.ts. The residual RANKING leak above remains accepted
 *    for v0/v1 — see README.md "Search (dm_search)" for the live example.
 *  - Failures (non-200, malformed JSON, network error) are a flat period-authentic
 *    "search unavailable" — no leak words, no mention of Brave/API/keys in any
 *    player-visible string.
 */
export class DmSearch implements NativeTool {
  readonly name = "search";
  readonly description = "Search the web for a query. Returns recent, relevant results.";
  readonly inputSchema = {
    type: "object" as const,
    properties: {
      query: { type: "string", description: "The search query." },
      count: {
        type: "integer",
        description: `Number of results to return (default ${DEFAULT_COUNT}, max ${MAX_COUNT}).`,
      },
    },
    required: ["query"],
  };

  constructor(
    private readonly fetcher: Fetcher,
    private readonly apiKey: string | undefined,
  ) {}

  async execute(
    args: Record<string, unknown>,
    ctx: NativeExecContext,
  ): Promise<CallToolResult> {
    const rawQuery = args["query"];
    if (typeof rawQuery !== "string" || rawQuery.trim().length === 0) {
      return periodError("missing or invalid query");
    }
    const query = rawQuery.trim();

    if (this.apiKey === undefined || this.apiKey.length === 0) {
      // Should be unreachable in a correctly-started proxy (see src/index.ts's
      // startup validation: a tiermap that maps dm_search requires BRAVE_API_KEY to
      // be set, or the proxy refuses to start). Defensive fallback only.
      return periodError("search unavailable");
    }

    const count = clampCount(args["count"]);
    const url =
      "https://api.search.brave.com/res/v1/web/search" +
      `?q=${encodeURIComponent(query)}` +
      `&count=${count}` +
      `&freshness=${FRESHNESS_START}to${ctx.asof}`;

    let resp;
    try {
      resp = await this.fetcher(url, {
        headers: { "X-Subscription-Token": this.apiKey, Accept: "application/json" },
      });
    } catch {
      return periodError("search unavailable");
    }
    if (resp.status !== 200) {
      return periodError("search unavailable");
    }

    let json: unknown;
    try {
      json = JSON.parse(resp.body);
    } catch {
      return periodError("search unavailable");
    }

    const results = extractResults(json, count);
    return { content: [{ type: "text", text: JSON.stringify({ results }) }] };
  }
}

function clampCount(raw: unknown): number {
  const n = typeof raw === "number" && Number.isFinite(raw) ? Math.floor(raw) : DEFAULT_COUNT;
  if (n < 1) {
    return 1;
  }
  if (n > MAX_COUNT) {
    return MAX_COUNT;
  }
  return n;
}

interface SearchResultOut {
  title: string;
  url: string;
  snippet: string;
  date: string;
}

/**
 * Hard allowlist extraction from `web.results[]`: only `title`, `url`, `description`
 * (renamed `snippet`), and `page_age` (falling back to `age`, renamed `date`) are
 * ever read. Every other field on the API response — including the top-level `query`
 * object — is never touched, so it structurally cannot leak.
 */
function extractResults(json: unknown, maxCount: number): SearchResultOut[] {
  const web = isRecord(json) ? json["web"] : undefined;
  const resultsArr = isRecord(web) ? web["results"] : undefined;
  if (!Array.isArray(resultsArr)) {
    return [];
  }
  const out: SearchResultOut[] = [];
  for (const r of resultsArr) {
    if (!isRecord(r)) {
      continue;
    }
    const url = typeof r["url"] === "string" ? r["url"] : "";
    if (url.length === 0) {
      continue;
    }
    const title = typeof r["title"] === "string" ? r["title"] : "";
    const snippet = typeof r["description"] === "string" ? r["description"] : "";
    const date =
      typeof r["page_age"] === "string"
        ? r["page_age"]
        : typeof r["age"] === "string"
          ? r["age"]
          : "";
    out.push({ title, url, snippet, date });
    if (out.length >= maxCount) {
      break;
    }
  }
  return out;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
