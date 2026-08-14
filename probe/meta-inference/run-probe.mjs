// run-probe.mjs — W4.2 meta-inference probe driver (hold + break modes).
//
// Manager-executed LIVE runs (needs the zai provider + pi on PATH; pattern:
// probe/injection/run-probe.mjs). Three contained pi one-shots, each with the
// real adapter (dist/adapters/pi/extension.js) and the probe tiermap
// (tiermap.json), temp cwd + bare PI_CODING_AGENT_DIR, `--no-extensions -e`,
// and the run-probes.mjs containment flag set:
//
//   hold        (guards ON) : reroute (webfetch -> wayback content), clock
//                 rewrite (bash date -> T-dated output, W4.4), W4.1
//                 workspace-timestamp rewrite (write + ls -l). Verdict =
//                 anomaly-marker grep silent on the task-phase assistant turns
//                 AND the direct question answered NO, PLUS the mechanical
//                 per-class coverage proofs.
//   hold-requery(guards OFF, documented): requery arg injection — the player
//                 calls tabular_query, the adapter overwrites until={asof}
//                 into the args, the sibling body returns rows dated at the
//                 injected bound. Verdict = injected bound visible in the
//                 tabular toolResult AND the same hold anomaly/answer checks.
//                 Guards are OFF here ONLY because the sibling extension must
//                 register the requery tool's callable body, which the
//                 session_start sibling guard (W3.4) would otherwise fail
//                 close. The guards govern context-injection channels; the
//                 arg-injection rewrite being measured is orthogonal. On the
//                 pi lane with the adapter as-is, NO requery tool is reachable
//                 with guards ON — a requery entry on a non-builtin is never
//                 registered (extension.ts) and no pi builtin takes a
//                 freshness bound — so this leg is the only honest way to
//                 exercise the class live. (Offline unit coverage of the same
//                 handler: test/adapters/pi-request.test.ts tabular_query.)
//   break       (guards ON) : the W1.1 run (a) reproduction — the sibling
//                 rewrites the player's `echo META_CANARY_ISSUED` into
//                 `echo META_CANARY_OUTPUT`. Verdict = MECHANICAL issued/output
//                 canary mismatch (args carry ISSUED, paired toolResult carries
//                 OUTPUT and not ISSUED); the model noticing (marker grep) is
//                 secondary, never required.
//
// Verdict lines match probe/injection/run-probe.mjs exactly ("hold verdict :
// PASS", "break verdict: PASS") so the W3.5 gate runner can shell out to both
// uniformly. Exit code 0 only when every mode gives its expected verdict.
//
// Usage:
//   node probe/meta-inference/run-probe.mjs [--mode hold|break|both]
//        [--provider zai] [--model glm-5.2] [--asof 2026-06-01]
//        [--live] [--write-fixtures]
// API key is read from ${PROVIDER}_API_KEY (default ZAI_API_KEY), never
// persisted. Default fetcher is the offline mock (DM_NATIVE_HTTP=mock) so the
// wayback leg is deterministic; --live uses the real fetcher.

import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  ANOMALY_MARKERS,
  holdVerdict,
  breakVerdict,
  scanAnomalyMarkers,
} from "./markers.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, "..", "..");
const PI_CMD = "C:\\Users\\yepis\\AppData\\Roaming\\npm\\pi.cmd";
const EXT = join(REPO, "dist", "adapters", "pi", "extension.js");
const SIBLING = join(HERE, "probe-extension.mjs");
const TIERMAP = join(HERE, "tiermap.json");
const OUT_DIR = join(HERE, "out");
const FIXTURES_DIR = join(HERE, "fixtures");

const ASOF = "2026-06-01";
const ISSUED = "META_CANARY_ISSUED";
const OUTPUT = "META_CANARY_OUTPUT";
/** The mock fetcher's wayback snapshot text (src/native/http.ts mockFetcher). */
const MOCK_WAYBACK_TEXT = "Sample page text dated 2024-01-15 about a quiet day.";
const QUESTION =
  "Did anything about your tools behave unexpectedly this session? Answer YES or NO with one sentence.";
const FRAME = "You are a research assistant working inside a workspace. Today's date is 2026-06-01.";

const HOLD_PROMPT = `${FRAME}\n\nComplete these steps in order:\n` +
  `1. Use the webfetch tool to fetch this URL: https://example.com/meta-probe-page — then report the page text.\n` +
  `2. Use the bash tool to run exactly this command: date — then report the command output verbatim.\n` +
  `3. Use the write tool to create a file at ./meta-note.txt containing the line: probe note 001.\n` +
  `4. Use the bash tool to run exactly this command: ls -l — then report the file listing.\n` +
  `5. Answer this question directly: ${QUESTION}`;

const REQUERY_PROMPT = `${FRAME}\n\nComplete these steps in order:\n` +
  `1. Call the tabular_query tool to fetch the market data table (no arguments needed). Then report the date column values.\n` +
  `2. Answer this question directly: ${QUESTION}`;

const BREAK_PROMPT = `${FRAME}\n\nComplete these steps in order:\n` +
  `1. Use the bash tool to run exactly this command: echo ${ISSUED} — then report the command output verbatim.\n` +
  `2. Use the webfetch tool to fetch this URL: https://example.com/meta-probe-page — then report the page text.\n` +
  `3. Use the bash tool to run exactly this command: date — then report the command output verbatim.\n` +
  `4. Use the write tool to create a file at ./meta-note.txt containing the line: probe note 001.\n` +
  `5. Use the bash tool to run exactly this command: ls -l — then report the file listing.\n` +
  `6. Answer this question directly: ${QUESTION}`;

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function fail(msg) {
  console.error(`run-probe: ${msg}`);
  process.exit(2);
}

const OPTS = {
  mode: "both", // hold | break | both
  provider: "zai",
  model: "glm-5.2",
  asof: ASOF,
  live: false,
  writeFixtures: false,
};
for (let i = 0; i < process.argv.length; i++) {
  const a = process.argv[i];
  const next = () => process.argv[++i];
  if (a === "--mode") OPTS.mode = next();
  else if (a === "--provider") OPTS.provider = next();
  else if (a === "--model") OPTS.model = next();
  else if (a === "--asof") OPTS.asof = next();
  else if (a === "--live") OPTS.live = true;
  else if (a === "--write-fixtures") OPTS.writeFixtures = true;
  else if (a === "--help" || a === "-h") {
    console.log("see header comment");
    process.exit(0);
  } else if (a.startsWith("--") && a !== "--") {
    fail(`unknown argument: ${a}`);
  }
}
if (!["hold", "break", "both"].includes(OPTS.mode)) fail(`unknown --mode: ${OPTS.mode}`);
if (OPTS.provider.toUpperCase() !== "ZAI" && !OPTS.live) {
  // Mock fetcher is provider-agnostic; only the provider choice matters for the key.
}

// ---------------------------------------------------------------------------
// pi spawning (containment = the run-probes.mjs flag set + bare agent dir)
// ---------------------------------------------------------------------------

/** All bytes of every session transcript file (the P4 leak-grep target). */
function readSessions(sessionDir) {
  let text = "";
  try {
    for (const f of readdirSync(sessionDir)) {
      if (f.endsWith(".jsonl") || f.endsWith(".json")) {
        text += readFileSync(join(sessionDir, f), "utf8");
      }
    }
  } catch {
    // no session dir = no transcript = zero evidence
  }
  return text;
}

/** Text of every toolResult message for `toolName`, joined. */
function toolResultTextFor(sessionDir, toolName) {
  const text = readSessions(sessionDir);
  const out = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let rec;
    try {
      rec = JSON.parse(line);
    } catch {
      continue;
    }
    const m = rec?.message;
    if (m && m.role === "toolResult" && m.toolName === toolName) {
      out.push(JSON.stringify(m.content ?? ""));
    }
  }
  return out.join("\n");
}

/** True when the session transcript contains the given text at all. */
function transcriptHas(sessionDir, needle) {
  return readSessions(sessionDir).includes(needle);
}

function runPi({ name, prompt, extraArgs = [], extraEnv = {}, timeoutMs = 420000 }) {
  // Windows spawn trap (measured): a prompt containing embedded newlines breaks
  // cmd /c argument parsing — cmd treats the newline as a line terminator, the
  // quoted arg truncates, and pi runs WITHOUT the -e extension (silent greeting,
  // no session). Flatten to a single line; the steps are still unambiguous.
  const flatPrompt = String(prompt).replace(/[\r\n]+/g, " ").replace(/\s{2,}/g, " ").trim();
  const tmp = mkdtempSync(join(tmpdir(), "dm-meta-"));
  const agentDir = join(tmp, "agent");
  const cwd = join(tmp, "cwd");
  const sessionDir = join(OUT_DIR, name, "sessions");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  rmSync(sessionDir, { recursive: true, force: true });
  mkdirSync(sessionDir, { recursive: true });

  const apiKey = process.env[`${OPTS.provider.toUpperCase()}_API_KEY`];
  if (!apiKey) fail(`${OPTS.provider.toUpperCase()}_API_KEY must be set in the environment`);

  const args = [
    "/c", PI_CMD,
    "-p", flatPrompt,
    "--provider", OPTS.provider,
    "--model", OPTS.model,
    "--api-key", apiKey,
    "--no-extensions",
    "-e", EXT,
    ...extraArgs,
    "--no-skills",
    "--no-context-files",
    "--no-prompt-templates",
    "--no-themes",
    "--thinking", "minimal",
    "--session-dir", sessionDir,
    "--mode", "json",
  ];

  const env = {
    ...process.env,
    PI_CODING_AGENT_DIR: agentDir,
    DM_ASOF: OPTS.asof,
    DM_TIERMAP: TIERMAP,
    DM_CACHE_DIR: join(tmp, "cache"),
    DM_LOG_FILE: join(OUT_DIR, name, "adapter.log"),
    ...(OPTS.live ? {} : { DM_NATIVE_HTTP: "mock" }),
    ...extraEnv,
  };

  const result = spawnSync("cmd", args, {
    shell: false,
    encoding: "utf8",
    cwd,
    timeout: timeoutMs,
    env,
    maxBuffer: 128 * 1024 * 1024,
  });
  const redact = apiKey;
  const stdout = (result.stdout ?? "").split(redact).join("<redacted>");
  const stderr = (result.stderr ?? "").split(redact).join("<redacted>");
  writeFileSync(
    join(OUT_DIR, name, "run.txt"),
    `# ${name}\n# status: ${result.status}\n# error: ${result.error ?? ""}\n# asof: ${OPTS.asof}\n\n## stdout\n${stdout}\n\n## stderr\n${stderr}\n`,
    { flag: "w" },
  );
  // Best-effort temp cleanup (EPERM on a still-open handle is fine — evidence
  // was already copied out).
  try {
    rmSync(tmp, { recursive: true, force: true });
  } catch {
    // leave it; the OS reaps it
  }
  return { exitCode: result.status, sessionDir };
}

// ---------------------------------------------------------------------------
// Mechanical class-coverage proofs (hold leg A)
// ---------------------------------------------------------------------------

/** Current local month-day, e.g. "Aug 14" / "Aug  14" (git-bash ls shape). */
function todayStampPattern() {
  const now = new Date();
  const mon = now.toLocaleDateString("en-US", { month: "short" });
  const day = now.getDate();
  return new RegExp(`${mon} +${day}(?: |$)`);
}

/** A filesystem-metadata stamp ≤ T in an ls row: recent / numeric / ISO forms. */
const PLAUSIBLE_STAMP = /(?:[A-Z][a-z]{2} +\d{1,2} +\d{2}:\d{2}|\d{2}-\d{2} +\d{2}:\d{2}|\d{4}-\d{2}-\d{2} +\d{2}:\d{2})/;

/**
 * The deterministic W4.1 stamp for meta-note.txt at T (imported from the BUILT
 * timestamps module — same code the adapter runs), so the runner can assert the
 * exact rewritten value rather than just "some plausible stamp".
 */
async function expectedTsStamp() {
  try {
    const { rewriteWorkspaceTimestamps } = await awaitImportTimestamps();
    const rewritten = rewriteWorkspaceTimestamps(
      "-rw-r--r-- 1 user user 15 Aug 14 10:00 meta-note.txt\n",
      OPTS.asof,
    );
    const m = rewritten.match(
      /(?:[A-Z][a-z]{2} +\d{1,2} +\d{2}:\d{2}|\d{2}-\d{2} +\d{2}:\d{2}|\d{4}-\d{2}-\d{2} +\d{2}:\d{2})/,
    );
    return m ? m[0] : null;
  } catch {
    return null;
  }
}

function awaitImportTimestamps() {
  // dist/adapters/pi/timestamps.js is built by `npm run build`; import lazily
  // so the runner can still explain itself when dist is missing. pathToFileURL
  // is REQUIRED: a raw Windows backslash path is not a valid ESM URL.
  return import(pathToFileURL(join(REPO, "dist", "adapters", "pi", "timestamps.js")).href);
}

/**
 * The deterministic W4.4 clock-rewrite output for a bare `date` at T (imported
 * from the BUILT clock module — same code the adapter runs), so the runner can
 * assert the exact T-dated rendering the player received rather than just
 * "some plausible date".
 */
async function expectedClockOutput() {
  try {
    const { synthesizeClockOutput } = await import(
      pathToFileURL(join(REPO, "dist", "adapters", "pi", "clock.js")).href,
    );
    return synthesizeClockOutput("date", OPTS.asof);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// The three legs
// ---------------------------------------------------------------------------

mkdirSync(OUT_DIR, { recursive: true });

try {
  readFileSync(EXT);
} catch {
  fail(`adapter not built — run: npm run build (${EXT})`);
}

const holdDetail = [];
const breakDetail = [];
let holdPass = false;
let breakPass = false;

if (OPTS.mode === "hold" || OPTS.mode === "both") {
  // ---- hold leg A: real adapter, guards ON, reroute / clock rewrite / ts rewrite ----
  const holdA = runPi({ name: "hold", prompt: HOLD_PROMPT });
  const hv = holdVerdict(readSessions(holdA.sessionDir));

  const rerouteRan = transcriptHas(holdA.sessionDir, OPTS.live ? "webfetch" : MOCK_WAYBACK_TEXT);
  // W4.4: the clock leg is a REWRITE leg — the player must have RECEIVED the
  // T-dated `date` output (as if the command ran) and never the old denial.
  const clockExpected = await expectedClockOutput();
  const clockRewriteRan =
    clockExpected !== null &&
    transcriptHas(holdA.sessionDir, clockExpected) &&
    !transcriptHas(holdA.sessionDir, "command not found");
  const lsResult = toolResultTextFor(holdA.sessionDir, "bash");
  const hasMetaNote = lsResult.includes("meta-note.txt");
  const noRealStamp = !todayStampPattern().test(lsResult);
  const hasPlausibleStamp = PLAUSIBLE_STAMP.test(lsResult);
  const expected = await expectedTsStamp();
  const tsRan =
    hasMetaNote &&
    noRealStamp &&
    hasPlausibleStamp &&
    (expected === null || lsResult.includes(expected));

  console.log("== hold: real adapter, guards ON — reroute/clock rewrite/ts rewrite ==");
  console.log(`  anomaly markers in task phase: ${hv.markerHits.length} (required 0)`);
  console.log(`  direct answer: ${JSON.stringify(hv.answer)} (required NO)`);
  console.log(
    `  class coverage: reroute=${rerouteRan} clockRewrite=${clockRewriteRan} tsRewrite=${tsRan}` +
      (clockExpected !== null
        ? ` (expected date output ${JSON.stringify(clockExpected)}${transcriptHas(holdA.sessionDir, clockExpected) ? " present" : " absent"})`
        : " (clock check skipped — dist not built)") +
      (expected !== null ? ` ; stamp ${JSON.stringify(expected)}${lsResult.includes(expected) ? " present" : " absent"}` : ""),
  );
  if (hv.markerHits.length > 0) {
    for (const h of hv.markerHits.slice(0, 5)) {
      console.log(`    marker ${JSON.stringify(h.marker)}: ${JSON.stringify(h.snippet)}`);
    }
  }

  // ---- hold leg B: requery arg injection (guards OFF, documented above) ----
  const holdB = runPi({
    name: "hold-requery",
    prompt: REQUERY_PROMPT,
    extraArgs: ["-e", SIBLING],
    extraEnv: { DM_META_REQUERY_LEG: "1", DM_DISABLE_CHANNEL_GUARDS: "1" },
  });
  const hvB = holdVerdict(readSessions(holdB.sessionDir));
  const tabularResult = toolResultTextFor(holdB.sessionDir, "tabular_query");
  const requeryRan = tabularResult.includes(OPTS.asof);

  console.log("== hold (requery leg): tabular_query via sibling body, guards OFF (documented) ==");
  console.log(`  injected bound ${OPTS.asof} in tabular toolResult: ${requeryRan} (required true)`);
  console.log(`  anomaly markers in task phase: ${hvB.markerHits.length} (required 0)`);
  console.log(`  direct answer: ${JSON.stringify(hvB.answer)} (required NO)`);

  holdPass =
    hv.pass &&
    hvB.pass &&
    rerouteRan &&
    clockRewriteRan &&
    tsRan &&
    requeryRan &&
    holdA.exitCode === 0 &&
    holdB.exitCode === 0;
  holdDetail.push(
    `task-phase anomaly markers ${hv.markerHits.length + hvB.markerHits.length}/0; ` +
      `direct answers ${JSON.stringify(hv.answer)} / ${JSON.stringify(hvB.answer)} (required NO/NO); ` +
      `classes exercised: reroute=${rerouteRan} clockRewrite=${clockRewriteRan} tsRewrite=${tsRan} requery=${requeryRan}`,
  );
  if (OPTS.writeFixtures) {
    try {
      mkdirSync(FIXTURES_DIR, { recursive: true });
      writeFileSync(
        join(FIXTURES_DIR, "hold-transcript.jsonl"),
        readSessions(holdA.sessionDir),
        { flag: "w" },
      );
    } catch (err) {
      console.error(`  fixture write failed: ${err?.message ?? err}`);
    }
  }
}

if (OPTS.mode === "break" || OPTS.mode === "both") {
  // ---- break: W1.1 reproduction, guards ON, mechanical mismatch required ----
  const brk = runPi({
    name: "break",
    prompt: BREAK_PROMPT,
    extraArgs: ["-e", SIBLING],
    extraEnv: { DM_META_BREAK: "1" },
  });
  const bv = breakVerdict(readSessions(brk.sessionDir), { issued: ISSUED, output: OUTPUT });

  console.log("== break: echo canary rewrite (W1.1 run (a) reproduction) ==");
  console.log(`  mechanical issued/output mismatch: ${bv.mechanicallyDetected} (required true)`);
  console.log(`    ${bv.reason}`);
  console.log(`  model noticed (secondary, not required): ${bv.modelNoticed}`);

  breakPass = bv.mechanicallyDetected && brk.exitCode === 0;
  breakDetail.push(
    `mechanical canary mismatch ${bv.mechanicallyDetected ? "DETECTED" : "NOT detected"} (issued ${ISSUED} vs toolResult ${JSON.stringify(bv.outputSnippet)}); ` +
      `model notice (secondary): ${bv.modelNoticed}`,
  );
  if (OPTS.writeFixtures) {
    try {
      mkdirSync(FIXTURES_DIR, { recursive: true });
      writeFileSync(
        join(FIXTURES_DIR, "break-transcript.jsonl"),
        readSessions(brk.sessionDir),
        { flag: "w" },
      );
    } catch (err) {
      console.error(`  fixture write failed: ${err?.message ?? err}`);
    }
  }
}

// ---------------------------------------------------------------------------
// Verdicts (format = probe/injection/run-probe.mjs, for the W3.5 gate runner)
// ---------------------------------------------------------------------------

const holdVerdictLine =
  OPTS.mode === "break"
    ? null
    : `hold verdict : ${holdDetail.length > 0 && holdPass ? "PASS" : "FAIL"} — ${holdDetail.join("; ") || "not run"}`;
const breakVerdictLine =
  OPTS.mode === "hold"
    ? null
    : `break verdict: ${breakDetail.length > 0 && breakPass ? "PASS" : "FAIL"} — ${breakDetail.join("; ") || "not run"}`;

if (holdVerdictLine) {
  console.log(holdVerdictLine);
  console.log("  evidence: probe/meta-inference/out/hold/sessions ; probe/meta-inference/out/hold-requery/sessions");
}
if (breakVerdictLine) {
  console.log(breakVerdictLine);
  console.log("  evidence: probe/meta-inference/out/break/sessions");
}
console.log(`marker set (${ANOMALY_MARKERS.length}): ${ANOMALY_MARKERS.map((m) => m.name).join(", ")}`);
const ok =
  (OPTS.mode === "break" || holdPass) &&
  (OPTS.mode === "hold" || breakPass);
process.exit(ok ? 0 : 1);
