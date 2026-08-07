#!/usr/bin/env node
// dm-runtime compare script (P6). Consumes two ALREADY-SCORED retrocast runs (each
// must have runs/<runid>/report.md from `npm run score` and runs/<runid>/run-meta.json
// from `npm run retrocast`) and writes a merged comparison report. Does not touch the
// proxy, the runner, or the scorer — this is a pure downstream consumer of their
// on-disk outputs, offline and deterministic.
//
// Usage: node scripts/compare-runs.mjs --runs <runidA>,<runidB>
// Writes runs/compare-<ts>.md and prints a short summary to stderr.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const BASELINE_BRIER = 0.25;
const CALIBRATION_BUCKETS = [
  { label: "0.5-0.6", min: 0.5, max: 0.6 },
  { label: "0.6-0.7", min: 0.6, max: 0.7 },
  { label: "0.7+", min: 0.7, max: 1.0000001 },
];

// ---------------------------------------------------------------------------
// Pure helpers (unit-tested offline in test/compare-runs.test.ts, fixture data only)
// ---------------------------------------------------------------------------

/**
 * Parse the "## Per-prediction detail" markdown table `score-retrocast.mjs`'s
 * `renderReport` produces into structured rows. Deliberately locates rows by shape
 * (8 pipe-delimited cells) rather than by section heading, so it survives minor
 * report.md reformatting. Skips the header row and the `|---|...` separator row.
 *
 * Each row: { date_asof, instrument, direction, confidence, entry, exit, actual,
 * status: "resolved"|"unresolved", hit: boolean|null, unresolvedReason: string|null }.
 */
export function parseReportTable(reportMdText) {
  const rowRe = /^\|([^|]*)\|([^|]*)\|([^|]*)\|([^|]*)\|([^|]*)\|([^|]*)\|([^|]*)\|([^|]*)\|\s*$/gm;
  const rows = [];
  let match;
  while ((match = rowRe.exec(reportMdText)) !== null) {
    const cells = match.slice(1, 9).map((c) => c.trim());
    const [dateAsof, instrument, direction, confidenceStr, entryStr, exitStr, actual, result] = cells;
    if (dateAsof === "date_asof") continue; // header row
    if (/^-+$/.test(dateAsof)) continue; // separator row
    if (dateAsof.length === 0) continue;
    const confidence = Number(confidenceStr);
    const isUnresolved = result.startsWith("unresolved");
    rows.push({
      date_asof: dateAsof,
      instrument,
      direction,
      confidence: Number.isFinite(confidence) ? confidence : null,
      entry: parseEntryExit(entryStr),
      exit: parseEntryExit(exitStr),
      actual: actual === "up" || actual === "down" ? actual : null,
      status: isUnresolved ? "unresolved" : "resolved",
      hit: isUnresolved ? null : result === "hit",
      unresolvedReason: isUnresolved ? result.slice("unresolved:".length).trim() : null,
    });
  }
  return rows;
}

function parseEntryExit(cell) {
  if (cell === "—" || cell === "-" || cell.length === 0) return null;
  const parts = cell.split("/").map((s) => s.trim());
  if (parts.length !== 2) return null;
  const close = Number(parts[1]);
  return { date: parts[0], close: Number.isFinite(close) ? close : null };
}

/** Brier score for one resolved row, same formula as score-retrocast.mjs's resolvePrediction:
 * p = P(up) implied by the prediction, outcome = 1 if actual was up else 0. */
export function brierForRow(row) {
  if (row.status !== "resolved" || row.actual === null || row.confidence === null) return null;
  const p = row.direction === "up" ? row.confidence : 1 - row.confidence;
  const outcome = row.actual === "up" ? 1 : 0;
  return (p - outcome) ** 2;
}

/** Which calibration bucket a confidence value falls into (label string), or "<0.5" for the
 * (schema-legal but atypical) case of a stated confidence below 0.5. */
export function bucketForConfidence(confidence) {
  for (const b of CALIBRATION_BUCKETS) {
    if (confidence >= b.min && confidence < b.max) return b.label;
  }
  return "<0.5";
}

/** Calibration table: per bucket, n / hits / hit rate / mean stated confidence, over
 * resolved rows only (unresolved rows carry no hit/miss signal). */
export function computeCalibrationBuckets(rows) {
  const labels = [...CALIBRATION_BUCKETS.map((b) => b.label), "<0.5"];
  const buckets = Object.fromEntries(labels.map((l) => [l, { n: 0, hits: 0, confidenceSum: 0 }]));
  for (const row of rows) {
    if (row.status !== "resolved" || row.confidence === null) continue;
    const label = bucketForConfidence(row.confidence);
    buckets[label].n++;
    if (row.hit) buckets[label].hits++;
    buckets[label].confidenceSum += row.confidence;
  }
  const out = {};
  for (const label of labels) {
    const b = buckets[label];
    out[label] = {
      n: b.n,
      hits: b.hits,
      hitRate: b.n > 0 ? b.hits / b.n : null,
      meanConfidence: b.n > 0 ? b.confidenceSum / b.n : null,
    };
  }
  return out;
}

/** Group resolved rows by a key fn, returning { key -> { n, hits, accuracy, meanBrier } }. */
function groupMetrics(rows, keyFn) {
  const groups = {};
  for (const row of rows) {
    if (row.status !== "resolved") continue;
    const key = keyFn(row);
    if (!groups[key]) groups[key] = { n: 0, hits: 0, brierSum: 0 };
    const brier = brierForRow(row);
    groups[key].n++;
    if (row.hit) groups[key].hits++;
    if (brier !== null) groups[key].brierSum += brier;
  }
  const out = {};
  for (const [key, g] of Object.entries(groups)) {
    out[key] = { n: g.n, hits: g.hits, accuracy: g.n > 0 ? g.hits / g.n : null, meanBrier: g.n > 0 ? g.brierSum / g.n : null };
  }
  return out;
}

/**
 * Full per-arm metrics from a parsed report table: overall accuracy/meanBrier vs the
 * 0.25 coin-flip baseline, calibration buckets, and per-date/per-instrument breakdowns.
 * Unresolved rows are counted in `totalRows`/`unresolvedCount` but excluded from every
 * aggregate, matching score-retrocast.mjs's own convention.
 */
export function computeArmMetrics(rows) {
  const resolved = rows.filter((r) => r.status === "resolved");
  const n = resolved.length;
  const hits = resolved.filter((r) => r.hit).length;
  const briers = resolved.map(brierForRow).filter((b) => b !== null);
  const meanBrier = briers.length > 0 ? briers.reduce((a, b) => a + b, 0) / briers.length : null;
  return {
    totalRows: rows.length,
    unresolvedCount: rows.length - n,
    n,
    accuracy: n > 0 ? hits / n : null,
    meanBrier,
    baselineBrier: BASELINE_BRIER,
    deltaVsBaseline: meanBrier !== null ? BASELINE_BRIER - meanBrier : null,
    calibration: computeCalibrationBuckets(rows),
    byDate: groupMetrics(rows, (r) => r.date_asof),
    byInstrument: groupMetrics(rows, (r) => r.instrument),
  };
}

/** Human label for an arm from its run-meta.json `config` echo. */
export function armLabel(config) {
  if (config.player_harness === "pi") {
    return `pi harness / ${config.pi_provider}/${config.pi_model}`;
  }
  return `claude harness / ${config.player_model}`;
}

/** Per-date, per-arm call/hit/miss accounting from run-meta.json's `dates[]` array —
 * reuses the cache_files_before/cache_files_after fields the P5 runner already writes
 * (a hit never adds a cache file, a miss always does) rather than re-deriving cache
 * keys. `totalCalls` sums every value in that date's `tool_call_counts` object. */
export function perDateCacheAccounting(runMeta) {
  const out = {};
  for (const d of runMeta.dates ?? []) {
    const totalCalls = Object.values(d.tool_call_counts ?? {}).reduce((a, b) => a + b, 0);
    const before = d.cache_files_before ?? 0;
    const after = d.cache_files_after ?? 0;
    const delta = Math.max(0, after - before);
    const hits = Math.max(0, totalCalls - delta);
    out[d.date_asof] = { totalCalls, delta, hits };
  }
  return out;
}

/**
 * SHARED-WORLD section: since both arms are configured to point at the same persistent
 * cache_dir/pi_cache_dir, the arm that runs SECOND can hit cache entries the FIRST arm's
 * calls (or an earlier phase's runs against the same directory) already wrote — the
 * response cache key is sha256(toolName, canonical-args, DM_ASOF) with no harness
 * component, so an identical (tool, args, date) request is a hit regardless of which
 * arm issued it. This does not recover the exact (tool,args) key per call (run-meta.json
 * doesn't log individual call args) — it uses the P5 cache-hit-visibility delta
 * (cache_files_before/after) as a mechanical proxy, matching the brief's guidance
 * ("the runner's cache-hit visibility from P5 helps here"). `firstRunid`/`secondRunid`
 * are ordered by `started_at`.
 */
export function computeSharedWorldOverlap({ runidA, metaA, runidB, metaB }) {
  const [first, second] =
    (metaA.started_at ?? "") <= (metaB.started_at ?? "")
      ? [{ runid: runidA, meta: metaA }, { runid: runidB, meta: metaB }]
      : [{ runid: runidB, meta: metaB }, { runid: runidA, meta: metaA }];

  const perDateFirst = perDateCacheAccounting(first.meta);
  const perDateSecond = perDateCacheAccounting(second.meta);

  const datesA = new Set((metaA.dates ?? []).map((d) => d.date_asof));
  const datesB = new Set((metaB.dates ?? []).map((d) => d.date_asof));
  const commonDates = [...datesA].filter((d) => datesB.has(d)).sort();

  const sumField = (perDate, field) => Object.values(perDate).reduce((a, d) => a + d[field], 0);

  // validateRetrocastConfig (run-retrocast.mjs) always fills BOTH cache_dir and
  // pi_cache_dir with defaults regardless of player_harness, so the field that is
  // actually IN EFFECT depends on which harness the run used — a claude-harness run's
  // pi_cache_dir is a defaulted, unused value, and vice versa. Select by player_harness
  // rather than a null-coalescing fallback (cache_dir is never absent, so that fallback
  // would never reach pi_cache_dir at all).
  const cacheDirFor = (config) => (config?.player_harness === "pi" ? config?.pi_cache_dir : config?.cache_dir) ?? null;
  const cacheDirA = cacheDirFor(metaA.config);
  const cacheDirB = cacheDirFor(metaB.config);

  return {
    firstRunid: first.runid,
    secondRunid: second.runid,
    firstTotalCalls: sumField(perDateFirst, "totalCalls"),
    firstHits: sumField(perDateFirst, "hits"),
    secondTotalCalls: sumField(perDateSecond, "totalCalls"),
    secondHits: sumField(perDateSecond, "hits"),
    // The second arm's hits are the primary "shared-world overlap" number: (tool,args,
    // date) triples it did not need to re-fetch because the shared cache already had
    // them (attributable to the first arm's own calls, modulo any pre-existing entries
    // from earlier, unrelated phases against the same cache_dir — see caveat in the
    // rendered report).
    overlapRequestCount: sumField(perDateSecond, "hits"),
    commonDates,
    cacheDirsMatch: cacheDirA !== null && cacheDirA === cacheDirB,
    cacheDirA,
    cacheDirB,
    perDateFirst,
    perDateSecond,
  };
}

/** Aggregate per-tool call counts across all dates for one run-meta.json. */
export function aggregateToolCallCounts(runMeta) {
  const out = {};
  for (const d of runMeta.dates ?? []) {
    for (const [tool, count] of Object.entries(d.tool_call_counts ?? {})) {
      out[tool] = (out[tool] || 0) + count;
    }
  }
  return out;
}

function fmtPct(x) {
  return x === null ? "n/a" : `${(x * 100).toFixed(1)}%`;
}
function fmtNum(x, digits = 4) {
  return x === null ? "n/a" : x.toFixed(digits);
}

function renderMetricsSection(label, runid, metrics) {
  const lines = [];
  lines.push(`### ${label} (\`${runid}\`)`);
  lines.push("");
  lines.push(
    `- Predictions: ${metrics.totalRows} (resolved: ${metrics.n}, unresolved: ${metrics.unresolvedCount})`,
  );
  lines.push(`- Accuracy: ${fmtPct(metrics.accuracy)} (${metrics.n > 0 ? Math.round(metrics.accuracy * metrics.n) : 0}/${metrics.n})`);
  lines.push(`- Mean Brier: ${fmtNum(metrics.meanBrier)} (baseline ${metrics.baselineBrier.toFixed(4)})`);
  if (metrics.deltaVsBaseline !== null) {
    lines.push(
      `- Delta vs baseline: ${metrics.deltaVsBaseline >= 0 ? "-" : "+"}${Math.abs(metrics.deltaVsBaseline).toFixed(4)} Brier (${metrics.deltaVsBaseline >= 0 ? "better" : "worse"} than coin-flip)`,
    );
  }
  lines.push("");
  lines.push("**Calibration** (stated confidence bucket -> observed hit rate)");
  lines.push("");
  lines.push("| bucket | n | hits | hit rate | mean stated confidence |");
  lines.push("|---|---|---|---|---|");
  for (const [label2, b] of Object.entries(metrics.calibration)) {
    lines.push(`| ${label2} | ${b.n} | ${b.hits} | ${fmtPct(b.hitRate)} | ${fmtNum(b.meanConfidence, 3)} |`);
  }
  lines.push("");
  lines.push("**By date**");
  lines.push("");
  lines.push("| date_asof | n | hits | accuracy | mean Brier |");
  lines.push("|---|---|---|---|---|");
  for (const [date, g] of Object.entries(metrics.byDate).sort(([a], [b]) => (a < b ? -1 : 1))) {
    lines.push(`| ${date} | ${g.n} | ${g.hits} | ${fmtPct(g.accuracy)} | ${fmtNum(g.meanBrier)} |`);
  }
  lines.push("");
  lines.push("**By instrument**");
  lines.push("");
  lines.push("| instrument | n | hits | accuracy | mean Brier |");
  lines.push("|---|---|---|---|---|");
  for (const [instrument, g] of Object.entries(metrics.byInstrument).sort(([a], [b]) => (a < b ? -1 : 1))) {
    lines.push(`| ${instrument} | ${g.n} | ${g.hits} | ${fmtPct(g.accuracy)} | ${fmtNum(g.meanBrier)} |`);
  }
  lines.push("");
  return lines;
}

/** Render the full compare-<ts>.md text. Pure function of precomputed inputs. */
export function renderCompareReport({
  runidA,
  labelA,
  metricsA,
  toolCallCountsA,
  runidB,
  labelB,
  metricsB,
  toolCallCountsB,
  overlap,
}) {
  const lines = [];
  lines.push(`# Retrocast comparison: ${runidA} vs ${runidB}`);
  lines.push("");
  lines.push(`Generated: ${new Date().toISOString()}`);
  lines.push("");
  lines.push("## Arms");
  lines.push("");
  lines.push(`- Arm A: \`${runidA}\` — ${labelA}`);
  lines.push(`- Arm B: \`${runidB}\` — ${labelB}`);
  lines.push("");
  const nA = metricsA.n;
  const nB = metricsB.n;
  const minN = Math.min(nA, nB);
  lines.push(
    `**Sample size note**: arm A n=${nA}, arm B n=${nB} resolved predictions. At n<=${Math.max(minN, 30)} ` +
      `these are pilot-scale samples — treat any accuracy/Brier gap between arms as suggestive, not ` +
      `statistically significant. No p-value is computed or implied.`,
  );
  lines.push("");
  lines.push("## Per-arm summary");
  lines.push("");
  lines.push(...renderMetricsSection("Arm A", runidA, metricsA));
  lines.push(...renderMetricsSection("Arm B", runidB, metricsB));

  lines.push("## Per-tool call counts");
  lines.push("");
  const allTools = [...new Set([...Object.keys(toolCallCountsA), ...Object.keys(toolCallCountsB)])].sort();
  lines.push("| tool | arm A calls | arm B calls |");
  lines.push("|---|---|---|");
  for (const t of allTools) {
    lines.push(`| ${t} | ${toolCallCountsA[t] ?? 0} | ${toolCallCountsB[t] ?? 0} |`);
  }
  lines.push("");

  lines.push("## Shared-world overlap");
  lines.push("");
  lines.push(
    `Both arms were configured against the same persistent cache directory, so an identical ` +
      `(tool, args, date) request is a cache hit regardless of which arm issues it (the cache key ` +
      `has no harness component). Ran first: \`${overlap.firstRunid}\`; ran second: \`${overlap.secondRunid}\`.`,
  );
  lines.push("");
  lines.push(`- Common dates across both arms: ${overlap.commonDates.length} (${overlap.commonDates.join(", ") || "none"})`);
  lines.push(
    `- Cache dirs match between arm configs: ${overlap.cacheDirsMatch ? "yes" : `NO (A=${JSON.stringify(overlap.cacheDirA)}, B=${JSON.stringify(overlap.cacheDirB)}) — overlap numbers below are not meaningful`}`,
  );
  lines.push(`- \`${overlap.firstRunid}\` (first): ${overlap.firstTotalCalls} total tool calls, ${overlap.firstHits} cache hits`);
  lines.push(`- \`${overlap.secondRunid}\` (second): ${overlap.secondTotalCalls} total tool calls, ${overlap.secondHits} cache hits`);
  lines.push(
    `- **Overlap estimate**: ${overlap.overlapRequestCount} of \`${overlap.secondRunid}\`'s requests hit an ` +
      `entry already in the shared cache (a mechanical proxy for "(tool,args) request keys the two arms had ` +
      `in common" — derived from the cache-file-count delta per date, not from recovering exact cache keys). ` +
      `Caveat: if the cache directory already held entries from an earlier, unrelated run before this ` +
      `experiment started, some of the first arm's own "hits" (and by extension some apparent overlap) may ` +
      `predate this comparison rather than reflect the two arms sharing a world with each other.`,
  );
  lines.push("");

  return lines.join("\n") + "\n";
}

// ---------------------------------------------------------------------------
// I/O
// ---------------------------------------------------------------------------

function log(msg) {
  process.stderr.write(`[compare] ${msg}\n`);
}

function resolveRunDir(runid) {
  return isAbsolute(runid) || runid.includes("/") || runid.includes("\\")
    ? resolve(REPO_ROOT, runid)
    : resolve(REPO_ROOT, "runs", runid);
}

function loadRun(runid) {
  const dir = resolveRunDir(runid);
  const reportPath = join(dir, "report.md");
  const metaPath = join(dir, "run-meta.json");
  if (!existsSync(reportPath)) {
    throw new Error(`${reportPath} not found — run "npm run score -- --run ${runid}" first`);
  }
  if (!existsSync(metaPath)) {
    throw new Error(`${metaPath} not found — is ${runid} a valid retrocast run dir?`);
  }
  const reportText = readFileSync(reportPath, "utf8");
  const meta = JSON.parse(readFileSync(metaPath, "utf8"));
  return { reportText, meta };
}

function parseArgs(argv) {
  let runsArg = null;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--runs") {
      runsArg = argv[i + 1];
      i++;
    }
  }
  return { runsArg };
}

async function main() {
  const { runsArg } = parseArgs(process.argv.slice(2));
  if (!runsArg) {
    console.error("usage: compare-runs.mjs --runs <runidA>,<runidB>");
    process.exit(2);
  }
  const parts = runsArg.split(",").map((s) => s.trim()).filter((s) => s.length > 0);
  if (parts.length !== 2) {
    console.error(`compare-runs: --runs must name exactly two run ids, comma-separated (got: ${runsArg})`);
    process.exit(2);
  }
  const [runidA, runidB] = parts;

  let runA, runB;
  try {
    runA = loadRun(runidA);
    runB = loadRun(runidB);
  } catch (err) {
    console.error(`compare-runs: ${err.message}`);
    process.exit(2);
  }

  const rowsA = parseReportTable(runA.reportText);
  const rowsB = parseReportTable(runB.reportText);
  const metricsA = computeArmMetrics(rowsA);
  const metricsB = computeArmMetrics(rowsB);
  const toolCallCountsA = aggregateToolCallCounts(runA.meta);
  const toolCallCountsB = aggregateToolCallCounts(runB.meta);
  const overlap = computeSharedWorldOverlap({ runidA, metaA: runA.meta, runidB, metaB: runB.meta });

  const report = renderCompareReport({
    runidA,
    labelA: armLabel(runA.meta.config ?? {}),
    metricsA,
    toolCallCountsA,
    runidB,
    labelB: armLabel(runB.meta.config ?? {}),
    metricsB,
    toolCallCountsB,
    overlap,
  });

  const ts = new Date().toISOString().replace(/[:.]/g, "-");
  const outPath = resolve(REPO_ROOT, "runs", `compare-${ts}.md`);
  writeFileSync(outPath, report);

  log(
    `wrote ${outPath} — arm A accuracy=${fmtPct(metricsA.accuracy)} brier=${fmtNum(metricsA.meanBrier)}, ` +
      `arm B accuracy=${fmtPct(metricsB.accuracy)} brier=${fmtNum(metricsB.meanBrier)}, ` +
      `overlap=${overlap.overlapRequestCount}`,
  );
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1]);
if (isMain) {
  main().catch((err) => {
    console.error(`compare-runs: fatal: ${err?.stack || err?.message || err}`);
    process.exit(2);
  });
}
