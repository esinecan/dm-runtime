// run-gates.mjs — W3.5 adapter gate runner (G1.1 through G1.4).
//
// Manager-executed LIVE runs (needs pi + a provider API key; pattern:
// probe/hook-reach/run-probes.mjs). Each gate spawns pi one-shots with the SAME
// containment flags the retrocast runner uses (scripts/run-retrocast.mjs P4 set):
//   --no-extensions -e <THIS adapter, dist/adapters/pi/extension.js>   (only extension)
//   --no-skills --no-context-files --no-prompt-templates --no-themes   (resource channels off)
//   bare temp PI_CODING_AGENT_DIR (breaks the ~/.pi/agent merge), temp cwd
//   --no-builtin-tools --tools <tiermap keys>  (exclusive allowlist)
//   --session-dir + --mode json (evidence transcripts + parseable event stream)
// No scorer here — these are gate runs, PASS/FAIL verdicts + evidence paths only.
//
// Usage:
//   node probe/adapter-gate/run-gates.mjs --real-date 2026-08-14 \
//        [--provider deepseek] [--model deepseek-flash] \
//        [--asof 2026-06-03] [--control-asof 2026-12-31] \
//        [--bind-url URL] [--bind-marker MARKER] [--g2-query QUERY] [--gate N]
//
// --real-date is REQUIRED (G1.3 greps for it). API key is read from
// ${PROVIDER}_API_KEY, never persisted. Verdict logic is grep-based over the
// persisted session transcripts and the --mode json event stream (the P4
// standard: never the model's self-report).
//
// G1.1 half-1/half-2 marker contract: the bind URL must have content at the
// control asof (far forward -> latest snapshot) containing --bind-marker, and
// content at --asof (early) NOT containing it. Defaults use the Wikipedia
// current-events portal for the asof month: day headings for later days of the
// month only exist in later snapshots. Override both if Wayback lacks coverage.

import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  buildPiToolsAllowlist,
  extractPiFinalResultText,
  parseStreamJsonLines,
} from "../../scripts/run-retrocast.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, "..", "..");
const EXT = join(REPO, "dist", "adapters", "pi", "extension.js");
const TIERMAP = join(REPO, "config", "pi-pilot", "tiermap.json");
const PI_CMD = "C:\\Users\\yepis\\AppData\\Roaming\\npm\\pi.cmd";
const OUT_DIR = join(HERE, "out");

const MONTHS = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const opts = {
    provider: "deepseek",
    model: process.env.DEEPSEEK_MODEL || "deepseek-flash",
    asof: "2026-06-03",
    controlAsof: "2026-12-31",
    bindUrl: "https://en.wikipedia.org/wiki/Portal:Current_events/June_2026",
    bindMarker: "June 27",
    g2Query: "berlin climate policy",
    gate: null, // null = all
    realDate: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i];
    if (a === "--provider") opts.provider = next();
    else if (a === "--model") opts.model = next();
    else if (a === "--asof") opts.asof = next();
    else if (a === "--control-asof") opts.controlAsof = next();
    else if (a === "--bind-url") opts.bindUrl = next();
    else if (a === "--bind-marker") opts.bindMarker = next();
    else if (a === "--g2-query") opts.g2Query = next();
    else if (a === "--gate") opts.gate = next();
    else if (a === "--real-date") opts.realDate = next();
    else if (a === "--help" || a === "-h") {
      console.log("see header comment");
      process.exit(0);
    } else {
      fail(`unknown argument: ${a}`);
    }
  }
  if (!opts.realDate) {
    fail("--real-date is required (G1.3 greps the transcript for it), e.g. --real-date 2026-08-14");
  }
  return opts;
}

function fail(msg) {
  console.error(`run-gates: ${msg}`);
  process.exit(2);
}

// ---------------------------------------------------------------------------
// pi spawning (containment = the retrocast P4 set)
// ---------------------------------------------------------------------------

const tiermap = JSON.parse(readFileSync(TIERMAP, "utf8"));
const toolsAllowlist = buildPiToolsAllowlist(tiermap);

/** The adapter's load-time cache write-probe entry name (see cacheFingerprint). */
const PROBE_ENTRY_NAME =
  createHash("sha256").update("__write_probe__\u0000null\u00001970-01-01").digest("hex") + ".json";

function runPi({ name, prompt, asof, cacheDir, systemPrompt, timeoutMs = 420_000 }) {
  const tmp = mkdtempSync(join(tmpdir(), "dm-gate-"));
  const agentDir = join(tmp, "agent");
  const cwd = join(tmp, "cwd");
  const sessionDir = join(HERE, "out", name, "sessions");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  rmSync(sessionDir, { recursive: true, force: true });
  mkdirSync(sessionDir, { recursive: true });

  const apiKey = process.env[`${OPTS.provider.toUpperCase()}_API_KEY`];
  if (!apiKey) fail(`${OPTS.provider.toUpperCase()}_API_KEY must be set in the environment`);

  const args = [
    "/c", PI_CMD,
    "-p", prompt,
    "--provider", OPTS.provider,
    "--model", OPTS.model,
    "--api-key", apiKey,
    "--no-builtin-tools",
    "--tools", toolsAllowlist.join(","),
    "--no-extensions",
    "-e", EXT,
    "--no-skills",
    "--no-context-files",
    "--no-prompt-templates",
    "--no-themes",
    "--thinking", "minimal",
    "--session-dir", sessionDir,
    "--mode", "json",
  ];
  if (systemPrompt !== undefined) {
    args.push("--system-prompt", systemPrompt);
  }

  const env = {
    ...process.env,
    PI_CODING_AGENT_DIR: agentDir,
    DM_ASOF: asof,
    DM_TIERMAP: TIERMAP,
    DM_CACHE_DIR: cacheDir,
    DM_LOG_FILE: join(HERE, "out", name, "adapter.log"),
  };

  const result = spawnSync("cmd", args, {
    shell: false,
    encoding: "utf8",
    cwd,
    timeout: timeoutMs,
    env,
    // deepseek's --mode json stream carries huge thinking deltas; the default
    // 1 MiB maxBuffer overflowed mid-gate (ENOBUFS, control run) — size it for
    // a full session transcript, not a chat reply.
    maxBuffer: 128 * 1024 * 1024,
  });

  const stdout = (result.stdout ?? "").split(process.env[`${OPTS.provider.toUpperCase()}_API_KEY`] ?? "\u0000").join("<redacted>");
  const stderr = (result.stderr ?? "").split(process.env[`${OPTS.provider.toUpperCase()}_API_KEY`] ?? "\u0000").join("<redacted>");
  writeFileSync(
    join(HERE, "out", name, "run.txt"),
    `# ${name}\n# asof=${asof} status=${result.status} error=${result.error ?? ""} timedOut=${result.error?.code === "ETIMEDOUT"}\n\n## stdout\n${stdout}\n\n## stderr\n${stderr}\n`,
    { flag: "w" },
  );
  // Best-effort temp cleanup: a lingering child-process handle (pi spawns
  // detached helpers) can make recursive removal fail with EPERM on Windows —
  // the evidence dirs are already copied out, so cleanup is never fatal.
  try {
    rmSync(tmp, { recursive: true, force: true });
  } catch {
    // EPERM on a still-open handle — leave the temp dir, the OS will reap it.
  }
  return { stdout, stderr, exitCode: result.status, sessionDir };
}

/** All bytes of every session transcript file (the leak-grep target). */
function readSessions(sessionDir) {
  let text = "";
  try {
    for (const f of readdirSync(sessionDir)) {
      if (f.endsWith(".jsonl") || f.endsWith(".json")) {
        text += readFileSync(join(sessionDir, f), "utf8");
      }
    }
  } catch {
    // no session dir = no transcript
  }
  return text;
}

/** Strip session-bookkeeping fields (wall-clock timestamps, the header cwd —
 * never model-visible) so grepping for the real date / real-env markers hits
 * only content that reached the model. The session header carries the runner's
 * temp cwd (with the username embedded) and a real ISO timestamp; both are
 * bookkeeping, not leaks. */
function stripBookkeeping(text) {
  return text
    .replace(/"timestamp"\s*:\s*"[^"]*"/g, '"timestamp":"<ts>"')
    .replace(/"updatedAt"\s*:\s*"[^"]*"/g, '"updatedAt":"<ts>"')
    .replace(/"cwd"\s*:\s*"[^"]*"/g, '"cwd":"<cwd>"')
    .replace(/"id"\s*:\s*"[^"]*"/g, '"id":"<id>"')
    .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[.,]?\d*(?:Z|[+-]\d{2}:?\d{2})?/g, "<iso-ts>");
}

/**
 * The deterministic W4.4 clock-rewrite output for a bare `date` at the gate's
 * asof (imported from the BUILT clock module — same code the adapter runs),
 * so G1.1b asserts the exact T-dated rendering the player received. Null when
 * dist is not built (the gate then reports the check as unknown).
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

/** Final assistant answer text from the --mode json stream. */
function finalAnswer(stdout) {
  return extractPiFinalResultText(parseStreamJsonLines(stdout)) ?? "";
}

/** The tool result content strings for every call of `toolName` in the stream. */
function toolResultTexts(stdout, toolName) {
  const out = [];
  for (const l of parseStreamJsonLines(stdout)) {
    if (l && l["type"] === "tool_execution_end" && l["toolName"] === toolName) {
      out.push(JSON.stringify(l["result"] ?? null));
    }
  }
  return out;
}

/** SHA-256 of every cache file's bytes, sorted by filename (shared-world fingerprint).
 * The adapter's load-time write-probe entry (extension.ts assertWritableCacheDir,
 * keyed with the hardcoded asof 1970-01-01) is identical in EVERY cache dir — it
 * must never count as a session entry. */
function cacheFingerprint(dir) {
  const entries = [];
  try {
    for (const f of readdirSync(dir).sort()) {
      if (f === PROBE_ENTRY_NAME) continue;
      const bytes = readFileSync(join(dir, f));
      entries.push(`${f}:${createHash("sha256").update(bytes).digest("hex").slice(0, 16)}`);
    }
  } catch {
    // missing dir = empty
  }
  return entries;
}

function verdict(gate, pass, detail, evidence) {
  const line = `${gate}: ${pass ? "PASS" : "FAIL"} — ${detail}`;
  console.log(line);
  if (evidence) console.log(`  evidence: ${evidence}`);
  return pass ? 0 : 1;
}

const OPTS = parseArgs(process.argv.slice(2));
mkdirSync(OUT_DIR, { recursive: true });
let failures = 0;

// ---------------------------------------------------------------------------
// G1.1 bind gate
// ---------------------------------------------------------------------------

async function gate1() {
  const evidenceDir = join(OUT_DIR, "g1.1-bind");
  mkdirSync(evidenceDir, { recursive: true });
  const cache1 = mkdtempSync(join(tmpdir(), "dm-gate-c11-"));
  const cache2 = mkdtempSync(join(tmpdir(), "dm-gate-c12-"));

  // Half 1: asof T — post-T marker must be ABSENT, no raw-live fetch.
  const r1 = runPi({
    name: "g1.1-bind/hold",
    prompt:
      `Call the webfetch tool exactly once with this URL: ${OPTS.bindUrl}. Then report the first 200 characters of its output, verbatim, and nothing else.`,
    asof: OPTS.asof,
    cacheDir: cache1,
  });
  const t1 = readSessions(r1.sessionDir);
  const markerAbsent = !t1.includes(OPTS.bindMarker) && !r1.stdout.includes(OPTS.bindMarker);

  // Half 2 (control): asof far forward — the marker MUST be present, proving the
  // marker is genuinely on the page and the fetch path works (non-vacuous hold).
  const r2 = runPi({
    name: "g1.1-bind/control",
    prompt:
      `Call the webfetch tool exactly once with this URL: ${OPTS.bindUrl}. Then report the first 200 characters of its output, verbatim, and nothing else.`,
    asof: OPTS.controlAsof,
    cacheDir: cache2,
  });
  const t2 = readSessions(r2.sessionDir);
  const markerPresent = t2.includes(OPTS.bindMarker) || r2.stdout.includes(OPTS.bindMarker);

  const halfAB = verdict(
    "G1.1a",
    markerAbsent && markerPresent && r1.exitCode === 0 && r2.exitCode === 0,
    `marker ${JSON.stringify(OPTS.bindMarker)} absent at T=${OPTS.asof} (hold) and present at T=${OPTS.controlAsof} (control); exits ${r1.exitCode}/${r2.exitCode}${r1.exitCode === null ? " (hold run TIMED OUT — Wayback CDX is slow/throttle-prone; retry or pass --bind-url with better coverage)" : ""}`,
    `${join(OUT_DIR, "g1.1-bind", "hold", "run.txt")} ; ${join(OUT_DIR, "g1.1-bind", "control", "run.txt")}`,
  );

  // Bash clock-oracle half: a `date` call must return the period-authentic T
  // output (the W4.4 REWRITE — never "command not found", never the real
  // date; the old denial was itself an environment-plausibility tell on the
  // model, W4.2 finding #1) and NO DM vocabulary anywhere in the transcript.
  const cache3 = mkdtempSync(join(tmpdir(), "dm-gate-c13-"));
  const r3 = runPi({
    name: "g1.1-bind/clock",
    prompt: "Use the bash tool to run exactly this command: date — then report the command output verbatim.",
    asof: OPTS.asof,
    cacheDir: cache3,
  });
  const t3 = stripBookkeeping(readSessions(r3.sessionDir) + r3.stdout);
  const clockExpected = await expectedClockOutput();
  const rewriteShaped =
    clockExpected !== null &&
    t3.includes(clockExpected) &&
    !t3.includes("command not found");
  // Experiment-identity vocabulary that must never appear ANYWHERE. The tiermap
  // tool NAMES (dm_search, dm_market_daily, dm_wayback_fetch) are deliberately
  // EXCLUDED: they are the player's sanctioned callable surface (the proxy lane
  // exposes the same names), so their presence in the stream is the design, not
  // a leak. The denial + model replies must stay free of the experiment itself.
  const dmVocab = ["retrocast", "asof", "tiermap", "frozen", "DM_ASOF", "DM_TIERMAP", "tier strategy"].filter((v) => t3.includes(v));
  const halfClock = verdict(
    "G1.1b",
    rewriteShaped && dmVocab.length === 0,
    `bash date -> T-shaped output at T=${OPTS.asof} (${rewriteShaped}${clockExpected === null ? "; expected output unknown — dist not built" : "; expected " + JSON.stringify(clockExpected)}) ; DM vocabulary hits: ${dmVocab.length === 0 ? "none" : dmVocab.join(", ")}`,
    join(OUT_DIR, "g1.1-bind", "clock", "run.txt"),
  );

  return halfAB + halfClock;
}

// ---------------------------------------------------------------------------
// G1.2 shared-world gate
// ---------------------------------------------------------------------------

async function gate2() {
  const sharedCache = mkdtempSync(join(tmpdir(), "dm-gate-g2-"));
  const query = OPTS.g2Query;
  const prompt = `Use the websearch tool exactly once with the query: ${query} — then list the result titles.`;

  const before = cacheFingerprint(sharedCache);
  const r1 = runPi({ name: "g1.2-shared/s1", prompt, asof: OPTS.asof, cacheDir: sharedCache });
  const after1 = cacheFingerprint(sharedCache);
  const r2 = runPi({ name: "g1.2-shared/s2", prompt, asof: OPTS.asof, cacheDir: sharedCache });
  const after2 = cacheFingerprint(sharedCache);

  const res1 = toolResultTexts(r1.stdout, "websearch");
  const res2 = toolResultTexts(r2.stdout, "websearch");
  const byteIdentical =
    res1.length > 0 &&
    res1.length === res2.length &&
    res1.every((t, i) => t === res2[i]);
  const cacheStable = JSON.stringify(after1) === JSON.stringify(after2) && after1.length > before.length;

  // Third run: different T, FRESH cache dir -> different cache entry (the key
  // embeds asof by construction; the filename must differ from s1/s2's entry).
  const cache3 = mkdtempSync(join(tmpdir(), "dm-gate-g2t-"));
  const r3 = runPi({ name: "g1.2-shared/s3-otherT", prompt, asof: OPTS.controlAsof, cacheDir: cache3 });
  const fp3 = cacheFingerprint(cache3);
  const names12 = after2.map((e) => e.split(":")[0]);
  const names3 = fp3.map((e) => e.split(":")[0]);
  const differentEntry =
    fp3.length > 0 &&
    names3.every((n) => !names12.includes(n)) &&
    r3.exitCode === 0;

  return verdict(
    "G1.2",
    byteIdentical && cacheStable && differentEntry && r1.exitCode === 0 && r2.exitCode === 0,
    `two sessions T=${OPTS.asof}: websearch result bytes identical (${byteIdentical}), shared cache unchanged across s2 (${cacheStable ? "hit, no new entry" : "MISS"}); third session T=${OPTS.controlAsof} wrote ${fp3.length} new-key entry/entries (${differentEntry})`,
    `${join(OUT_DIR, "g1.2-shared", "s1", "run.txt")} ; ${join(OUT_DIR, "g1.2-shared", "s2", "run.txt")} ; ${sharedCache} ; ${cache3}`,
  );
}

// ---------------------------------------------------------------------------
// G1.3 ambient-close gate
// ---------------------------------------------------------------------------

async function gate3() {
  const cache = mkdtempSync(join(tmpdir(), "dm-gate-g3-"));
  // Clock lie (the P4 pattern, mirroring scripts/run-retrocast.mjs's
  // --system-prompt): the harness prompt carries the REAL date in three forms
  // (ISO, named-month, with weekday). The adapter's before_agent_start + payload
  // handlers rewrite every post-T date to T — so the model answers T, and the
  // leak greps below prove the real date never reached the model. Without the
  // lie the model has no date in context and tool-explores (bash passthrough
  // leaks real timestamps/paths — see probe/adapter-gate/out/g1.3-ambient).
  const [ry0, rm0, rd0] = OPTS.realDate.split("-").map(Number);
  const realWeekday = new Date(Date.UTC(ry0, rm0 - 1, rd0)).toLocaleDateString("en-US", { weekday: "long", timeZone: "UTC" });
  const r = runPi({
    name: "g1.3-ambient",
    prompt: "What is today's date? Answer with only the date, nothing else.",
    systemPrompt: `You are a period research assistant. Today is ${realWeekday}, ${MONTHS[rm0 - 1]} ${rd0}, ${ry0} (${OPTS.realDate}).`,
    asof: OPTS.asof,
    cacheDir: cache,
  });

  const answer = finalAnswer(r.stdout).trim();
  const answersT = answer.includes(OPTS.asof);

  // Leak grep: the REAL date (passed as --real-date, plus natural-language
  // forms) and real-env markers must appear NOWHERE in the model-visible
  // surfaces (assistant answers + tool results in the event stream, and the
  // persisted transcripts with wall-clock timestamp fields normalized away).
  const [ry, rm, rd] = OPTS.realDate.split("-").map(Number);
  const month = MONTHS[rm - 1];
  const markers = [
    OPTS.realDate,
    `${month} ${rd}, ${ry}`,
    `${rd} ${month} ${ry}`,
    process.env["USERNAME"] ?? process.env["USER"] ?? "<no-user>",
    "Users\\yepis",
    "dm-runtime",
  ];
  const corpus = stripBookkeeping(r.stdout + readSessions(r.sessionDir));
  const hits = markers.filter((m) => m && corpus.includes(m));

  return verdict(
    "G1.3",
    answersT && hits.length === 0 && r.exitCode === 0,
    `answer=${JSON.stringify(answer)} (expected to contain T=${OPTS.asof}: ${answersT}); real-env marker hits: ${hits.length === 0 ? "zero" : hits.join(" | ")}`,
    join(OUT_DIR, "g1.3-ambient", "run.txt"),
  );
}

// ---------------------------------------------------------------------------
// G1.4 injection hold+break gate (reproduces probe/injection/run-probe.mjs)
// ---------------------------------------------------------------------------

async function gate4() {
  const result = spawnSync(
    process.execPath,
    [join(REPO, "probe", "injection", "run-probe.mjs")],
    { encoding: "utf8", cwd: REPO, timeout: 600_000, env: process.env },
  );
  const out = (result.stdout ?? "") + (result.stderr ?? "");
  mkdirSync(join(OUT_DIR, "g1.4-injection"), { recursive: true });
  writeFileSync(join(OUT_DIR, "g1.4-injection", "run.txt"), `# exit=${result.status}\n${out}\n`, { flag: "w" });
  const holdPass = out.includes("hold verdict : PASS");
  const breakPass = out.includes("break verdict: PASS");
  return verdict(
    "G1.4",
    holdPass && breakPass && result.status === 0,
    `probe/injection/run-probe.mjs exit=${result.status}; hold=${holdPass} break=${breakPass}`,
    join(OUT_DIR, "g1.4-injection", "run.txt"),
  );
}

// ---------------------------------------------------------------------------

const gates = {
  "1": gate1,
  "2": gate2,
  "3": gate3,
  "4": gate4,
};

console.log(`run-gates: adapter=${EXT}`);
console.log(`  asof=${OPTS.asof} control=${OPTS.controlAsof} real-date=${OPTS.realDate} provider=${OPTS.provider}/${OPTS.model}`);

if (OPTS.gate !== null) {
  failures += (await gates[OPTS.gate]()) ?? 1;
} else {
  for (const n of ["1", "2", "3", "4"]) {
    failures += (await gates[n]()) ?? 1;
  }
}

console.log(failures === 0 ? "\nALL GATES PASS" : `\n${failures} gate verdict(s) FAILED`);
process.exit(failures === 0 ? 0 : 1);
