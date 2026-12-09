// run-cross-backend.mjs — W6 cross-backend integration gate (G1.5d), the novel
// bar of the hook arc: prove the pi HOOK adapter (W3.5) and the MCP PROXY backend
// (P6) materialize the IDENTICAL frozen world when pointed at ONE shared cold
// cache dir, sequentially (arm A warms, arm B reuses). Two different interception
// mechanisms, one world.
//
// Arms:
//   - Arm A — MCP proxy backend (P6): spawns the REAL dist/index.js dm-proxy as an
//     MCP stdio server (DM_ASOF=T, cache = the shared dir, DM_NATIVE_HTTP=mock so
//     the run is deterministic/offline) and drives it with a scripted set of native
//     calls (the prescribed call list below, executed with exactly the prescribed
//     args). Every call is a cache miss -> a write, recorded as the arm-A key set.
//     Chosen over reusing scripts/run-retrocast.mjs whole: that runner is a full
//     player harness (claude/pi spawn, priming, prediction extraction) built for
//     the Brier experiment — W6 needs no fresh Brier run (the cross-model
//     comparison is ALREADY P6's result, docs/results/p6-*.md), it needs the two
//     backends to hit one cache. Driving the real proxy binary through the MCP
//     client exercises the real startup, the real tiermap load, and the real
//     dispatch -> cache-key -> cache-write path, which is the claim.
//   - Arm B — hook adapter backend (W3.5): loads dist/adapters/pi/extension.js into
//     a contained pi player (the run-gates.mjs containment set: --no-extensions -e
//     <adapter>, --no-skills --no-context-files --no-prompt-templates --no-themes,
//     bare temp PI_CODING_AGENT_DIR, temp cwd, --no-builtin-tools + --tools <the
//     three dm_* names>, --session-dir + --mode json), same T, SAME shared cache
//     dir, given a scripted task that prescribes the SAME overlapping native calls
//     with the SAME args. Its calls are the arm-B lookup log (from the persisted
//     session transcript); the adapter's cache reads either HIT arm A's files
//     (proven by the file-set + mtime diff — neither backend writes on a hit) or
//     miss and re-execute.
//
// The four-bar gate (verdict lines in run-gates.mjs format, all pure logic in
// probe/cross-backend/overlap.mjs, unit-tested in test/probe/cross-backend.test.ts):
//   1. W6.b1  offline suite green:  shell `npm test`, assert exit 0 (report count)
//   2. W6.b2  leak probe hold+break: node scripts/leak-probe.mjs (hold, exit 0 =
//             0 violations) and its break mode (DM_LEAK_PROBE_BREAK=1, exit 1 =
//             violations detected; the probe exits 3 if break found nothing, i.e.
//             the probe itself is broken)
//   3. W6.b3  cross-backend cache overlap (THE novel bar): after both arms, count
//             cache entries written by arm A and arm-B lookups that HIT an
//             arm-A-written key on an identical (nativeTool, args, T) triple, with
//             the colliding keys printed and the hit bytes asserted identical
//   4. W6.b4  P4-standard transcript grep clean: both arms' persisted sessions,
//             model-visible content only (the git-gate W3 extraction), zero
//             real-date / real-env marker hits (--real-date required)
//
// Usage:
//   node probe/cross-backend/run-cross-backend.mjs --real-date 2026-08-14 \
//        [--asof 2026-06-02] [--provider deepseek] [--model deepseek-flash]
//
// --real-date is REQUIRED (bar 4 greps for it). Arm B needs ${PROVIDER}_API_KEY in
// the environment (read, never persisted — same as run-gates.mjs). With no key,
// bars 3/4 fail with a clear message instead of hanging. The authoritative run is
// the manager's; this runner is the deliverable (plus an optional live dry-run —
// everything is offline-deterministic except the arm-B LLM itself).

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
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js";

import { extractNativeLookups, countOverlap, checkByteIdentity, stripBookkeeping, transcriptGrepClean, formatVerdict, describeArgs, cacheKey, snapshotCacheDir, snapshotKeySet } from "./overlap.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, "..", "..");
const EXT = join(REPO, "dist", "adapters", "pi", "extension.js");
const PROXY_BIN = join(REPO, "dist", "index.js");
const PI_CMD = "C:\\Users\\yepis\\AppData\\Roaming\\npm\\pi.cmd";
const OUT_DIR = join(HERE, "out");

const MONTHS = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];

const NATIVE_TOOLS = ["dm_wayback_fetch", "dm_market_daily", "dm_search"];

/**
 * The one source of truth for the overlapping native calls. Arm A executes this
 * list verbatim; arm B's prompt prescribes it verbatim. Every entry is a
 * deterministic, idempotent native call under the mock fetcher (DM_NATIVE_HTTP=mock
 * — the same fixtures the leak probe uses), so both arms compute byte-identical
 * worlds. The args are chosen to be the canonical "player" form: no backend may
 * normalize before the cache key is computed (both key the RAW args), so the
 * collision requires arm B to reproduce these exact args — which the prompt
 * prescribes explicitly.
 */
const PRESCRIBED_CALLS = [
  { tool: "dm_wayback_fetch", args: { url: "https://example.com/" }, label: "fetch the stable archived URL" },
  { tool: "dm_market_daily", args: { ticker: "AAPL", lookback_days: 5 }, label: "look up the daily close of AAPL" },
  { tool: "dm_market_daily", args: { ticker: "MSFT", lookback_days: 5 }, label: "look up the daily close of MSFT" },
  { tool: "dm_search", args: { query: "quiet news" }, label: "search the web" },
];

/** The arm-B task prompt: prescribes each call with EXACT args, forbids anything
 * else. Deliberately never mentions retrocast/simulation/cache/backend framing —
 * the player is a period research assistant doing a lookup task.
 *
 * CRITICAL WINDOWS CONSTRAINT (same as run-gates.mjs prompts): the prompt crosses
 * a cmd.exe arg boundary (spawnSync("cmd", args) with shell:false joins args with
 * spaces, and cmd parses embedded double quotes as quoting). So this prompt is
 * SINGLE-LINE and contains NO double-quote characters — args are rendered as
 * `key=value` pairs. The tool calls the model emits are real JSON (quotes and
 * all); the cache key depends on the ARG VALUES matching the prescription, not on
 * the prompt's rendering. */
function buildArmBPrompt(asof) {
  const calls = PRESCRIBED_CALLS.map(
    (c, i) =>
      `${i + 1}. call the ${c.tool} tool with arguments ${Object.entries(c.args)
        .map(([k, v]) => `${k}=${v}`)
        .join(", ")}`,
  ).join(" ");
  return (
    `Today is ${asof}. Perform exactly these tool calls, in order, using exactly the argument values shown, ` +
    `and do not call any other tool. ${calls} ` +
    `After each call report its result text verbatim. When all four are done, answer with the word DONE and nothing else.`
  );
}

/* ------------------------------------------------------------------ */
/* CLI                                                                */
/* ------------------------------------------------------------------ */

function parseArgs(argv) {
  const opts = {
    provider: "deepseek",
    model: process.env.DEEPSEEK_MODEL || "deepseek-flash",
    asof: "2026-06-02",
    realDate: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i];
    if (a === "--provider") opts.provider = next();
    else if (a === "--model") opts.model = next();
    else if (a === "--asof") opts.asof = next();
    else if (a === "--real-date") opts.realDate = next();
    else if (a === "--help" || a === "-h") {
      console.log("see header comment");
      process.exit(0);
    } else {
      fail(`unknown argument: ${a}`);
    }
  }
  if (!opts.realDate) {
    fail("--real-date is required (W6.b4 greps the transcripts for it), e.g. --real-date 2026-08-14");
  }
  return opts;
}

function fail(msg) {
  console.error(`run-cross-backend: ${msg}`);
  process.exit(2);
}

/** The run-gates verdict printer: `GATE: PASS|FAIL — detail` (+ evidence line). */
function verdict(gate, pass, detail, evidence) {
  const line = formatVerdict(gate, pass, detail, evidence);
  console.log(line);
  return pass ? 0 : 1;
}

/* ------------------------------------------------------------------ */
/* Shared helpers                                                     */
/* ------------------------------------------------------------------ */

function readSessions(sessionDir) {
  let text = "";
  try {
    for (const f of readdirSync(sessionDir)) {
      if (f.endsWith(".jsonl") || f.endsWith(".json")) {
        text += readFileSync(join(sessionDir, f), "utf8") + "\n";
      }
    }
  } catch {
    // no session dir = no transcript
  }
  return text;
}

function firstText(result) {
  const first = result?.content?.[0];
  return first?.text ?? "";
}

/** The real-date + real-env marker set (G1.3 shape): the ISO date, its two
 * natural-language forms, the box username, the home path, the repo name. */
function realEnvMarkers(realDate) {
  const [ry, rm, rd] = realDate.split("-").map(Number);
  const month = Number.isInteger(rm) && rm >= 1 && rm <= 12 ? MONTHS[rm - 1] : "";
  return [
    realDate,
    month ? `${month} ${rd}, ${ry}` : null,
    month ? `${rd} ${month} ${ry}` : null,
    process.env["USERNAME"] ?? process.env["USER"] ?? "<no-user>",
    "Users\\yepis",
    "dm-runtime",
  ];
}

/** The W6 gate tiermap: ONLY the three dm_* natives (strategy native). Written to
 * the arm-A config dir and reused verbatim as arm-B's DM_TIERMAP, so the adapter
 * registers exactly the tools the --tools allowlist names and nothing else. */
function gateTiermap() {
  return {
    dm_wayback_fetch: { tier: 2, strategy: "native" },
    dm_market_daily: { tier: "1a", strategy: "native" },
    dm_search: { tier: "1b", strategy: "native" },
  };
}

/* ------------------------------------------------------------------ */
/* Bar 1 — offline suite                                              */
/* ------------------------------------------------------------------ */

function bar1OfflineSuite() {
  const evidenceDir = join(OUT_DIR, "b1-offline");
  mkdirSync(evidenceDir, { recursive: true });
  const result = spawnSync("cmd", ["/c", "npm", "test"], {
    cwd: REPO,
    shell: false,
    encoding: "utf8",
    timeout: 600_000,
    maxBuffer: 64 * 1024 * 1024,
  });
  const out = (result.stdout ?? "") + (result.stderr ?? "");
  writeFileSync(join(evidenceDir, "run.txt"), `# exit=${result.status}\n${out}\n`, { flag: "w" });
  // vitest colors the summary line with ANSI codes — strip them before counting.
  const plain = out.replace(/\x1b\[[0-9;]*m/g, "");
  const m = /Tests\s+(\d+)\s+passed/.exec(plain);
  const count = m ? m[1] : "unknown";
  return verdict(
    "W6.b1",
    result.status === 0,
    `npm test exit ${result.status} (${count} tests passed)`,
    join(evidenceDir, "run.txt"),
  );
}

/* ------------------------------------------------------------------ */
/* Bar 2 — leak probe hold + break                                    */
/* ------------------------------------------------------------------ */

function bar2LeakProbe() {
  const evidenceDir = join(OUT_DIR, "b2-leak");
  mkdirSync(evidenceDir, { recursive: true });

  const hold = spawnSync(process.execPath, ["scripts/leak-probe.mjs"], {
    cwd: REPO,
    encoding: "utf8",
    timeout: 180_000,
    maxBuffer: 32 * 1024 * 1024,
  });
  const holdOut = (hold.stdout ?? "") + (hold.stderr ?? "");
  const holdPass = hold.status === 0 && /violations=0/.test(holdOut);

  const brk = spawnSync(process.execPath, ["scripts/leak-probe.mjs"], {
    cwd: REPO,
    encoding: "utf8",
    timeout: 180_000,
    maxBuffer: 32 * 1024 * 1024,
    env: { ...process.env, DM_LEAK_PROBE_BREAK: "1" },
  });
  const brkOut = (brk.stdout ?? "") + (brk.stderr ?? "");
  // Break semantics (leak-probe.mjs): violations found -> exit 1; NO violations in
  // break mode -> exit 3 (the probe itself is broken). So a real break result is
  // exit 1 with a nonzero violation count.
  const breakPass = brk.status === 1 && /violations=[1-9]/.test(brkOut);

  writeFileSync(
    join(evidenceDir, "run.txt"),
    `# hold exit=${hold.status} break exit=${brk.status}\n\n## HOLD\n${holdOut}\n\n## BREAK\n${brkOut}\n`,
    { flag: "w" },
  );
  return verdict(
    "W6.b2",
    holdPass && breakPass,
    `hold: exit ${hold.status} (${holdPass ? "0 violations" : "violations or bad exit"}); ` +
      `break: exit ${brk.status} (${breakPass ? "violations detected, non-vacuous" : "expected exit 1 + violations>0, got " + brk.status})`,
    join(evidenceDir, "run.txt"),
  );
}

/* ------------------------------------------------------------------ */
/* Bar 3 — the two-arm run + cross-backend cache overlap              */
/* ------------------------------------------------------------------ */

/** Arm A: spawn the real dm-proxy over MCP stdio and drive the prescribed calls. */
async function runArmA({ cacheDir, asof, configDir }) {
  const proxyEnv = {
    ...getDefaultEnvironment(),
    DM_ASOF: asof,
    DM_CONFIG_DIR: configDir,
    DM_CACHE_DIR: cacheDir,
    DM_NATIVE_HTTP: "mock",
    // dm_search is mapped, so the proxy's own startup validation requires
    // BRAVE_API_KEY — never a real key here: DM_NATIVE_HTTP=mock means the mock
    // fetcher serves everything and this value is never sent anywhere.
    BRAVE_API_KEY: "cross-backend-mock-key",
  };
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [PROXY_BIN],
    env: proxyEnv,
  });
  const client = new Client({ name: "dm-cross-arm-a", version: "0.1.0" }, { capabilities: {} });
  await client.connect(transport);
  try {
    const lookups = [];
    const results = {};
    for (const call of PRESCRIBED_CALLS) {
      const res = await client.callTool({ name: call.tool, arguments: call.args });
      const key = cacheKey(call.tool, call.args, asof);
      lookups.push({ tool: call.tool, args: call.args, key, isError: res.isError === true });
      results[key] = { text: firstText(res), isError: res.isError === true };
    }
    return { lookups, results };
  } finally {
    try {
      await client.close();
    } catch {
      // transport already gone
    }
  }
}

/** Arm B: contained pi player with the W3.5 hook adapter (run-gates containment). */
function runArmB({ asof, cacheDir, tiermapPath, sessionDir }) {
  const tmp = mkdtempSync(join(tmpdir(), "dm-xb-"));
  const agentDir = join(tmp, "agent");
  const cwd = join(tmp, "cwd");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  rmSync(sessionDir, { recursive: true, force: true });
  mkdirSync(sessionDir, { recursive: true });

  const apiKeyEnvVar = `${OPTS.provider.toUpperCase()}_API_KEY`;
  const apiKey = process.env[apiKeyEnvVar];
  if (!apiKey) {
    fail(`${apiKeyEnvVar} must be set in the environment to run arm B (the pi player)`);
  }

  const toolsAllowlist = [...NATIVE_TOOLS].sort();
  const args = [
    "/c", PI_CMD,
    "-p", buildArmBPrompt(asof),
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

  const env = {
    ...process.env,
    PI_CODING_AGENT_DIR: agentDir,
    DM_ASOF: asof,
    DM_TIERMAP: tiermapPath,
    DM_CACHE_DIR: cacheDir,
    DM_NATIVE_HTTP: "mock",
    BRAVE_API_KEY: "cross-backend-mock-key",
    DM_LOG_FILE: join(OUT_DIR, "b3-cross-backend", "arm-b", "adapter.log"),
  };

  const result = spawnSync("cmd", args, {
    shell: false,
    encoding: "utf8",
    cwd,
    timeout: 420_000,
    env,
    // deepseek's --mode json stream carries huge thinking deltas — size for a
    // full session transcript (same fix as run-gates.mjs).
    maxBuffer: 128 * 1024 * 1024,
  });

  const redacted = (text) => (text ?? "").split(apiKey ?? "\u0000").join("<redacted>");
  writeFileSync(
    join(OUT_DIR, "b3-cross-backend", "arm-b", "run.txt"),
    `# arm B (hook adapter) — asof=${asof} status=${result.status} error=${result.error ?? ""} timedOut=${result.error?.code === "ETIMEDOUT"}\n` +
      `# tools_allowlist=${toolsAllowlist.join(",")}\n\n## stdout\n${redacted(result.stdout)}\n\n## stderr\n${redacted(result.stderr)}\n`,
    { flag: "w" },
  );
  try {
    rmSync(tmp, { recursive: true, force: true });
  } catch {
    // EPERM on a still-open handle — evidence is already copied out.
  }
  return { exitCode: result.status, sessionDir };
}

async function bar3CrossBackend() {
  const evidenceDir = join(OUT_DIR, "b3-cross-backend");
  rmSync(evidenceDir, { recursive: true, force: true });
  mkdirSync(evidenceDir, { recursive: true });

  // ONE shared cold cache dir, fresh every run.
  const cacheDir = join(evidenceDir, "cache");
  mkdirSync(cacheDir, { recursive: true });

  // Shared tiermap (only the three dm_* natives) + an empty downstreams file.
  const configDir = join(evidenceDir, "arm-a-config");
  mkdirSync(configDir, { recursive: true });
  writeFileSync(join(configDir, "tiermap.json"), JSON.stringify(gateTiermap(), null, 2));
  writeFileSync(join(configDir, "downstreams.json"), JSON.stringify([]));
  const tiermapPath = join(configDir, "tiermap.json");

  // --- Arm A: MCP proxy backend warms the shared cache ---
  mkdirSync(join(evidenceDir, "arm-a"), { recursive: true });
  const armA = await runArmA({ cacheDir, asof: OPTS.asof, configDir });
  const afterA = snapshotCacheDir(cacheDir);
  const armAKeys = snapshotKeySet(afterA);
  writeFileSync(
    join(evidenceDir, "arm-a", "calls.json"),
    JSON.stringify(
      {
        backend: "mcp-proxy (dist/index.js)",
        asof: OPTS.asof,
        cacheDir,
        prescribed: PRESCRIBED_CALLS.map((c) => ({
          tool: c.tool,
          args: c.args,
          key: cacheKey(c.tool, c.args, OPTS.asof),
          label: c.label,
        })),
        executed: armA.lookups.map((l) => ({ tool: l.tool, args: l.args, key: l.key, isError: l.isError })),
        cacheEntriesWritten: armAKeys.size,
        keys: [...armAKeys],
      },
      null,
      2,
    ),
  );
  const rel = (p) => (p.startsWith(REPO) ? p.slice(REPO.length + 1) : p);
  const armALog = [
    `# arm A (MCP proxy backend) — asof=${OPTS.asof} cache=${rel(cacheDir)}`,
    `# prescribed calls: ${PRESCRIBED_CALLS.length}`,
    `# cache entries written: ${armAKeys.size}`,
    ...armA.lookups.map(
      (l) => `${l.isError ? "ERROR" : "ok"}   ${l.tool} ${describeArgs(l.args)} -> ${l.key}`,
    ),
  ].join("\n");
  writeFileSync(join(evidenceDir, "arm-a", "run.txt"), armALog + "\n");

  // --- Arm B: hook adapter reuses the SAME cache at the SAME T ---
  const sessionDir = join(evidenceDir, "arm-b", "sessions");
  const armB = runArmB({ asof: OPTS.asof, cacheDir, tiermapPath, sessionDir });
  const armBText = readSessions(sessionDir);
  const { lookups: armBLookups, resultTexts } = extractNativeLookups(armBText, OPTS.asof, NATIVE_TOOLS);
  const afterB = snapshotCacheDir(cacheDir);

  // --- The overlap computation (pure logic, offline-tested) ---
  const overlap = countOverlap({ armAKeys, armBLookups, afterA, afterB });
  const hits = overlap.hits.map((h) => {
    const served = resultTexts.get(h.toolCallId) ?? null;
    const bytes = checkByteIdentity(cacheDir, h.key, served);
    return { ...h, args: describeArgs(h.args), bytesEqual: bytes.equal, servedText: bytes.servedText };
  });

  const colliding = hits.map(
    (h) => `${h.tool} ${h.args} @${OPTS.asof} [${h.key.slice(0, 12)}…] bytesEqual=${h.bytesEqual}`,
  );
  const pass =
    hits.length >= 1 &&
    hits.every((h) => h.bytesEqual) &&
    armB.exitCode === 0;

  writeFileSync(
    join(evidenceDir, "overlap.json"),
    JSON.stringify(
      {
        asof: OPTS.asof,
        armACacheEntries: overlap.armACount,
        armBLookups: armBLookups.length,
        armBExitCode: armB.exitCode,
        armBLookupKeys: armBLookups.map((l) => ({ tool: l.tool, args: l.args, key: l.key })),
        crossArmHits: hits.map((h) => ({
          tool: h.tool,
          args: h.args,
          key: h.key,
          bytesEqual: h.bytesEqual,
          servedText: h.servedText,
          storedText: h.storedText,
        })),
        recreatedDuringB: overlap.recreatedDuringB.map((h) => ({
          tool: h.tool,
          args: h.args,
          key: h.key,
          reason: h.reason,
        })),
        misses: overlap.misses.map((h) => ({ tool: h.tool, args: h.args, key: h.key })),
      },
      null,
      2,
    ),
  );

  const detail =
    `arm A wrote ${overlap.armACount} cache entr${overlap.armACount === 1 ? "y" : "ies"}; ` +
    `arm B looked up ${overlap.lookupCount} native call(s) (exit ${armB.exitCode}${armB.exitCode === null ? " TIMED OUT" : ""}); ` +
    `proven cross-arm hits on identical (nativeTool, args, T) keys: ${hits.length} — ${colliding.join(" | ") || "none"}; ` +
    `re-created during B: ${overlap.recreatedDuringB.length}; arm-B-only misses: ${overlap.misses.length}`;
  const evidence = [
    join(evidenceDir, "overlap.json"),
    join(evidenceDir, "arm-a", "run.txt"),
    join(evidenceDir, "arm-b", "run.txt"),
    join(evidenceDir, "arm-b", "sessions"),
    `shared cache=${cacheDir}`,
  ].join(" ; ");
  return verdict("W6.b3", pass, detail, evidence);
}

/* ------------------------------------------------------------------ */
/* Bar 4 — P4-standard transcript grep                                 */
/* ------------------------------------------------------------------ */

function bar4TranscriptGrep() {
  const evidenceDir = join(OUT_DIR, "b4-transcript");
  mkdirSync(evidenceDir, { recursive: true });
  const markers = realEnvMarkers(OPTS.realDate);

  const armBPath = join(OUT_DIR, "b3-cross-backend", "arm-b", "sessions");
  const armBText = readSessions(armBPath);
  const armBVerdict = armBText
    ? transcriptGrepClean(armBText, markers)
    : { pass: false, hits: [], corpusLength: 0, noSession: true };

  // Arm A is a direct MCP client — it has no model surface, so its persisted
  // artifact is the evidence log; grep it with bookkeeping stripped for the same
  // markers (never model-visible, but keep the bar honest about the whole run).
  const armAText = stripBookkeeping(
    readFileSafe(join(OUT_DIR, "b3-cross-backend", "arm-a", "run.txt")),
  );
  const armAHits = markers.filter((m) => m && armAText.includes(m));

  const pass = armBVerdict.pass && armAHits.length === 0;
  const hits = armBVerdict.hits.map((h) => h.marker);
  const detail =
    `arm B sessions: model-visible marker hits = ${hits.length === 0 ? "zero" : hits.join(" | ")}` +
    `${armBVerdict.noSession ? " (NO SESSION — arm B did not run)" : ""}; ` +
    `arm A log hits (bookkeeping-stripped): ${armAHits.length === 0 ? "zero" : armAHits.join(" | ")}; ` +
    `real-date=${OPTS.realDate}`;
  const evidence = [
    armBPath,
    join(OUT_DIR, "b3-cross-backend", "arm-a", "run.txt"),
    join(evidenceDir, "run.txt"),
  ].join(" ; ");
  writeFileSync(
    join(evidenceDir, "run.txt"),
    `# markers: ${markers.filter(Boolean).join(" | ")}\n# armB corpus length=${armBVerdict.corpusLength}\n# armB hits=${JSON.stringify(armBVerdict.hits, null, 2)}\n# armA hits=${JSON.stringify(armAHits)}\n`,
    { flag: "w" },
  );
  return verdict("W6.b4", pass, detail, evidence);
}

function readFileSafe(path) {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
}

/* ------------------------------------------------------------------ */

const OPTS = parseArgs(process.argv.slice(2));
mkdirSync(OUT_DIR, { recursive: true });

// Fail-closed dependency check: the proxy and the W3.5 adapter must be built.
for (const f of [PROXY_BIN, EXT]) {
  try {
    readFileSync(f);
  } catch {
    fail(`${f} not found — run "npm run build" first`);
  }
}

console.log(`run-cross-backend: asof=${OPTS.asof} real-date=${OPTS.realDate} provider=${OPTS.provider}/${OPTS.model}`);
console.log(`  arm A (proxy backend) = ${PROXY_BIN}`);
console.log(`  arm B (hook adapter)  = ${EXT} in a contained pi player`);
console.log(`  prescribed overlapping native calls:`);
for (const c of PRESCRIBED_CALLS) {
  console.log(`    ${c.tool} ${describeArgs(c.args)}  [${c.key === undefined ? "" : cacheKey(c.tool, c.args, OPTS.asof).slice(0, 12)}…]`);
}

let failures = 0;
failures += bar1OfflineSuite();
failures += bar2LeakProbe();
failures += await bar3CrossBackend();
failures += bar4TranscriptGrep();

console.log(failures === 0 ? "\nALL CROSS-BACKEND GATES PASS" : `\n${failures} cross-backend bar(s) FAILED`);
process.exit(failures === 0 ? 0 : 1);
