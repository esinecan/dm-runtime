#!/usr/bin/env node
// dm-runtime retrocast scorer (P3). Reads runs/<runid>/predictions.jsonl and resolves
// each prediction against REAL (unbounded, present-day) Yahoo Finance daily closes —
// the scorer runs OUTSIDE the capsule on purpose, it needs to see past T to grade it.
//
// Deterministic + idempotent over a fixed run dir: re-running overwrites report.md.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createFetcher } from "../dist/native/http.js";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const BASELINE_BRIER = 0.25;

// ---------------------------------------------------------------------------
// Pure helpers (unit-tested offline in test/retrocast-scorer.test.ts)
// ---------------------------------------------------------------------------

/**
 * Parse `chart.result[0].timestamp[]` + `indicators.quote[0].close[]` into an
 * ascending {date, close}[] array. Unlike the proxy's native market tool, this does
 * NOT truncate at any asof bound — the scorer needs closes strictly after T to resolve
 * the exit leg. Still never reads `chart.result[0].meta` (unneeded, keeps the code
 * consistent with the rest of the repo). Returns `null` on any structural mismatch.
 */
export function parseChartBars(json) {
  const chart = isRecord(json) ? json["chart"] : undefined;
  const resultArr = isRecord(chart) ? chart["result"] : undefined;
  if (!Array.isArray(resultArr) || resultArr.length === 0) return null;
  const result0 = resultArr[0];
  if (!isRecord(result0)) return null;
  const timestamps = result0["timestamp"];
  const indicators = result0["indicators"];
  const quoteArr = isRecord(indicators) ? indicators["quote"] : undefined;
  if (!Array.isArray(timestamps) || !Array.isArray(quoteArr) || quoteArr.length === 0) return null;
  const quote0 = quoteArr[0];
  if (!isRecord(quote0)) return null;
  const closes = quote0["close"];
  if (!Array.isArray(closes)) return null;

  const bars = [];
  for (let i = 0; i < timestamps.length; i++) {
    const ts = timestamps[i];
    const c = closes[i];
    if (typeof ts !== "number" || c === null || c === undefined) continue;
    const close = typeof c === "number" ? c : Number(c);
    if (!Number.isFinite(close)) continue;
    bars.push({ date: epochSecondsToIsoDate(ts), close });
  }
  bars.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  return bars;
}

function epochSecondsToIsoDate(ts) {
  return new Date(ts * 1000).toISOString().slice(0, 10);
}

function isRecord(v) {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * Resolve one prediction against an ascending {date, close}[] bars array (unbounded,
 * may include dates before AND after date_asof).
 *
 * entry = last close with date <= date_asof.
 * exit  = close of the horizon_days-th trading day strictly after entry.
 * actual direction: exit >= entry counts as "up" (a flat/unchanged close is treated as
 * a non-negative return, i.e. "up" — documented convention, not a "correct" universal
 * one but a fixed, stated tie-break so scoring is reproducible).
 *
 * Returns `{ status: "unresolved", reason }` if there is no entry close at or before
 * date_asof, or if the horizon runs past the available bars.
 */
export function resolvePrediction(bars, prediction) {
  const asof = prediction.date_asof;
  let entryIndex = -1;
  for (let i = bars.length - 1; i >= 0; i--) {
    if (bars[i].date <= asof) {
      entryIndex = i;
      break;
    }
  }
  if (entryIndex === -1) {
    return { status: "unresolved", reason: "no entry close at or before date_asof" };
  }
  const exitIndex = entryIndex + prediction.horizon_days;
  if (exitIndex >= bars.length) {
    return { status: "unresolved", reason: "exit day beyond available history" };
  }
  const entry = bars[entryIndex];
  const exit = bars[exitIndex];
  const actualDirection = exit.close >= entry.close ? "up" : "down";
  const hit = prediction.direction === actualDirection;
  const p = prediction.direction === "up" ? prediction.confidence : 1 - prediction.confidence;
  const outcome = actualDirection === "up" ? 1 : 0;
  const brier = (p - outcome) ** 2;
  return {
    status: "resolved",
    entry,
    exit,
    actualDirection,
    hit,
    p,
    outcome,
    brier,
  };
}

/** Aggregate accuracy + mean Brier over resolved results only. */
export function aggregate(resolvedResults) {
  const n = resolvedResults.length;
  if (n === 0) {
    return { n: 0, accuracy: null, meanBrier: null, baselineBrier: BASELINE_BRIER };
  }
  const hits = resolvedResults.filter((r) => r.hit).length;
  const meanBrier = resolvedResults.reduce((sum, r) => sum + r.brier, 0) / n;
  return { n, accuracy: hits / n, meanBrier, baselineBrier: BASELINE_BRIER };
}

/** Render the full report.md text. Pure function of the computed rows + aggregate. */
export function renderReport({ runid, rows, agg }) {
  const lines = [];
  lines.push(`# Retrocast score report: ${runid}`);
  lines.push("");
  lines.push(`Generated: ${new Date().toISOString()}`);
  lines.push("");
  lines.push("## Summary");
  lines.push("");
  const resolvedCount = rows.filter((r) => r.status === "resolved").length;
  const unresolvedCount = rows.length - resolvedCount;
  lines.push(`- Predictions: ${rows.length} (resolved: ${resolvedCount}, unresolved: ${unresolvedCount})`);
  if (agg.n > 0) {
    lines.push(`- Accuracy: ${(agg.accuracy * 100).toFixed(1)}% (${Math.round(agg.accuracy * agg.n)}/${agg.n})`);
    lines.push(`- Mean Brier score: ${agg.meanBrier.toFixed(4)}`);
    lines.push(`- Coin-flip baseline Brier (p=0.5 always): ${agg.baselineBrier.toFixed(4)}`);
    const delta = agg.baselineBrier - agg.meanBrier;
    lines.push(
      `- Delta vs baseline: ${delta >= 0 ? "-" : "+"}${Math.abs(delta).toFixed(4)} Brier (${delta >= 0 ? "better" : "worse"} than coin-flip)`,
    );
  } else {
    lines.push("- No resolved predictions — accuracy/Brier not computable.");
  }
  lines.push("");
  lines.push("## Per-prediction detail");
  lines.push("");
  lines.push(
    "| date_asof | instrument | direction | confidence | entry (date/close) | exit (date/close) | actual | result |",
  );
  lines.push("|---|---|---|---|---|---|---|---|");
  for (const r of rows) {
    if (r.status === "resolved") {
      lines.push(
        `| ${r.prediction.date_asof} | ${r.prediction.instrument} | ${r.prediction.direction} | ` +
          `${r.prediction.confidence.toFixed(2)} | ${r.entry.date} / ${r.entry.close.toFixed(2)} | ` +
          `${r.exit.date} / ${r.exit.close.toFixed(2)} | ${r.actualDirection} | ${r.hit ? "hit" : "miss"} |`,
      );
    } else {
      lines.push(
        `| ${r.prediction.date_asof} | ${r.prediction.instrument} | ${r.prediction.direction} | ` +
          `${r.prediction.confidence.toFixed(2)} | — | — | — | unresolved: ${r.reason} |`,
      );
    }
  }
  lines.push("");
  if (unresolvedCount > 0) {
    lines.push("## Unresolved predictions (excluded from aggregates)");
    lines.push("");
    for (const r of rows.filter((r) => r.status === "unresolved")) {
      lines.push(`- ${r.prediction.date_asof} ${r.prediction.instrument}: ${r.reason}`);
    }
    lines.push("");
  }
  return lines.join("\n") + "\n";
}

// ---------------------------------------------------------------------------
// I/O
// ---------------------------------------------------------------------------

/** Parse predictions.jsonl into an array, skipping blank/malformed lines (warn, don't throw). */
export function parsePredictionsJsonl(text) {
  const out = [];
  const lines = text.split("\n");
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    try {
      out.push(JSON.parse(trimmed));
    } catch {
      console.error(`score-retrocast: skipping malformed predictions.jsonl line: ${trimmed.slice(0, 120)}`);
    }
  }
  return out;
}

function log(msg) {
  process.stderr.write(`[score] ${msg}\n`);
}

function dayEpochSeconds(isoDate) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate);
  if (m === null) return null;
  return Math.floor(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) / 1000);
}

async function fetchBars(fetcher, ticker, dateAsof, horizonDays, cache) {
  const cacheKey = `${ticker}|${dateAsof}|${horizonDays}`;
  if (cache.has(cacheKey)) return cache.get(cacheKey);

  const asofStart = dayEpochSeconds(dateAsof);
  if (asofStart === null) {
    cache.set(cacheKey, null);
    return null;
  }
  const period1 = asofStart - 10 * 86400;
  const bufferDays = Math.max(30, horizonDays * 3 + 15);
  const period2 = asofStart + bufferDays * 86400;

  const url =
    `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(ticker)}` +
    `?period1=${period1}&period2=${period2}&interval=1d`;

  let resp;
  try {
    resp = await fetcher(url);
  } catch {
    cache.set(cacheKey, null);
    return null;
  }
  if (resp.status !== 200) {
    cache.set(cacheKey, null);
    return null;
  }
  let json;
  try {
    json = JSON.parse(resp.body);
  } catch {
    cache.set(cacheKey, null);
    return null;
  }
  const bars = parseChartBars(json);
  cache.set(cacheKey, bars);
  return bars;
}

function parseArgs(argv) {
  let runid = null;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--run") {
      runid = argv[i + 1];
      i++;
    }
  }
  return { runid };
}

async function main() {
  const { runid } = parseArgs(process.argv.slice(2));
  if (!runid) {
    console.error("usage: score-retrocast.mjs --run <runid>");
    process.exit(2);
  }
  const runDir = isAbsolute(runid) || runid.includes("/") || runid.includes("\\")
    ? resolve(REPO_ROOT, runid)
    : resolve(REPO_ROOT, "runs", runid);
  const predictionsPath = join(runDir, "predictions.jsonl");
  if (!existsSync(predictionsPath)) {
    console.error(`score-retrocast: ${predictionsPath} not found`);
    process.exit(2);
  }

  const predictions = parsePredictionsJsonl(readFileSync(predictionsPath, "utf8"));
  if (predictions.length === 0) {
    console.error(`score-retrocast: no predictions found in ${predictionsPath}`);
    process.exit(1);
  }

  log(`run ${runid}: scoring ${predictions.length} prediction(s)`);
  // Defaults to process.env: DM_NATIVE_HTTP=mock (if set) serves offline fixtures, same
  // as everywhere else in this repo; unset uses the real Yahoo endpoint.
  const fetcher = createFetcher();
  const cache = new Map();

  const rows = [];
  for (const prediction of predictions) {
    const bars = await fetchBars(fetcher, prediction.instrument, prediction.date_asof, prediction.horizon_days, cache);
    if (bars === null || bars.length === 0) {
      rows.push({ status: "unresolved", reason: "no market data for symbol", prediction });
      continue;
    }
    const resolved = resolvePrediction(bars, prediction);
    rows.push({ ...resolved, prediction });
  }

  const agg = aggregate(rows.filter((r) => r.status === "resolved"));
  const report = renderReport({ runid, rows, agg });
  const reportPath = join(runDir, "report.md");
  writeFileSync(reportPath, report);

  log(`run ${runid}: resolved ${agg.n}/${rows.length}, wrote ${reportPath}`);
  // No explicit process.exit(0) here on purpose: forcing an immediate exit while a
  // just-settled AbortSignal.timeout() internal handle (from the native HTTP fetcher)
  // is still mid-teardown was observed to crash Node with a libuv assertion
  // (`UV_HANDLE_CLOSING`) on this box/Node version. Letting main() return and the
  // event loop drain naturally avoids it; Node exits 0 by default with no pending work.
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1]);
if (isMain) {
  main().catch((err) => {
    console.error(`score-retrocast: fatal: ${err?.stack || err?.message || err}`);
    process.exit(2);
  });
}
