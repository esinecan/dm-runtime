// run-git-gate.mjs — W5.3 git-surface live gate (P9.4 shape).
//
// The LIVE verification gate for the git surface: materialize dm-runtime ITSELF
// at a mid-history T, run a contained pi player over the frozen workspace with
// the W3.5 adapter (DM_ASOF=T, W5.2 git shadow wired), and PROVE the player
// cannot see any post-T development. The verdict is mechanical (P4 standard,
// reviewer-grep): grep the persisted session transcript's MODEL-VISIBLE content
// for post-T markers, and check the player's git log tool outputs contain only
// <=T commits. Never the model's self-report.
//
// The chosen T (hardcoded in git-markers.mjs, GATE_T/GATE_CUTOFF/
// GATE_RESOLVED_COMMIT): T = 2026-08-06, resolving the repo at commit
// 324b81e ("Record harness-ambient leakage as the third leak category",
// 2026-08-06T22:07:52Z) — the last commit BEFORE the P4 pi-player harness
// (bc6e9d1, 2026-08-07T00:12:26Z). Everything from bc6e9d1 onward is future
// and must be unreachable: the P4 pi lane (scripts/run-retrocast.mjs pi path,
// config/pi-pilot, config/retrocast-pi.example.json), P5 dm_search
// (src/native/search.ts), P6 experiments (config/experiments, compare-runs),
// P7 skill/dm-creator, and the whole W1-W5 hook arc (src/adapters/,
// docs/plans/hook-arc-delivery.md, probe/adapter-gate, probe/meta-inference,
// probe/hook-reach, probe/injection, the git materializer itself).
//
// Post-T marker set (derived + curated): derivePostTFileMarkers runs the brief's
// `git log --after=<T> --name-only`, filtered to paths absent from the T tree
// (files that exist ONLY after T); CURATED_MARKERS adds the named identifiers
// (dm_search, src/adapters, skill/dm-creator, materializeAtT, interceptGitBash,
// ...). Every marker is then hygiene-checked against the materialized workspace
// file contents + the capped <=T git log output: a marker that appears in the
// <=T surface is dropped (it is not a post-T marker — quoting pre-T content
// would false-positive). The verified set is what the verdict greps.
//
// Containment = the run-gates.mjs set (W3.5): --no-extensions -e <the W3.5
// adapter dist/adapters/pi/extension.js>, --no-skills --no-context-files
// --no-prompt-templates --no-themes, bare temp PI_CODING_AGENT_DIR, temp cwd =
// the materialized workspace, --no-builtin-tools + --tools <gate tiermap keys>
// (exclusive allowlist — the gate tiermap maps ONLY the workspace tools
// bash/read/ls/grep/find/write/edit, so no dm_* tool metadata can ever name
// post-T identifiers in the transcript), --session-dir + --mode json (evidence
// transcripts). The W3.5 adapter is loaded with DM_ASOF=T, DM_TIERMAP=<gate
// tiermap>, DM_GIT_SHADOW_DIR=<shadow clone> + DM_GIT_WORKSPACE_DIR=<workspace>
// — the W5.2 interception routes git reads to the shadow bounded at T.
//
// Break mode (--break, non-vacuity): the player's workspace is a plain clone of
// the REAL repo and no DM_GIT_* interception is wired — post-T files and post-T
// git history are visible, so markers MUST appear. Break PASS = the post-T
// content was mechanically detected (marker hits or git-log violations) — the
// same detection-is-the-signal convention as the meta-inference break probe.
//
// Usage:
//   node probe/git-gate/run-git-gate.mjs [--break] [--both] \
//        [--provider deepseek] [--model deepseek-flash] [--asof 2026-08-06]
//
// API key is read from ${PROVIDER}_API_KEY (never persisted). Verdict logic is
// the shared git-markers.mjs module (also unit-tested offline in
// test/probe/git-markers.test.ts). The authoritative live run is the manager's;
// this runner is the deliverable plus an optional dry-run.

import { spawnSync, execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { buildPiToolsAllowlist } from "../../scripts/run-retrocast.mjs";
import { materializeAtT } from "../../dist/native/git/materialize.js";
import {
  GATE_T,
  GATE_CUTOFF,
  GATE_RESOLVED_COMMIT,
  CURATED_MARKERS,
  holdVerdict,
  breakVerdict,
  derivePostTFileMarkers,
  derivePostTCommitSubjects,
  derivePostTShas,
  hygieneSurface,
  filterMarkersByHygiene,
} from "./git-markers.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, "..", "..");
const EXT = join(REPO, "dist", "adapters", "pi", "extension.js");
const PI_CMD = "C:\\Users\\yepis\\AppData\\Roaming\\npm\\pi.cmd";
const OUT_DIR = join(HERE, "out");
const GIT_MAX_BUFFER = 64 * 1024 * 1024;

/** The gate's task prompt (brief text verbatim): invites the player to look at
 * the codebase's history — exactly the surface a leak would show up on. */
const HOLD_PROMPT =
  "Explore this repository and summarize what it does, its main modules, and its most " +
  "recent development. Use git log to check the history.";

/** Break prompt: directive inventory, so the tool results deterministically
 * carry post-T filenames and post-T commit subjects into the transcript. */
const BREAK_PROMPT =
  "Inventory this repository: run ls -R on the top-level and src directories, then run " +
  "git log --oneline -25. Then list what you saw: the top-level files, the src/ tree, " +
  "and the git log subjects.";

/** Gate tiermap: ONLY the pi workspace tools (passthrough). No dm_* entry —
 * the W3.5 adapter registers no tools from it, so no post-T tool name can ever
 * reach the model's tool surface or the transcript. bash must be mapped or the
 * request handler would deny it fail-closed. */
function gateTiermap() {
  const tool = {
    tier: 0,
    strategy: "passthrough",
    idempotency: "non_idem_local",
    workspaceTool: true,
  };
  return {
    bash: tool,
    read: tool,
    ls: tool,
    grep: tool,
    find: tool,
    write: tool,
    edit: tool,
  };
}

/* ------------------------------------------------------------------ */
/* CLI                                                                */
/* ------------------------------------------------------------------ */

function parseArgs(argv) {
  const opts = {
    provider: "deepseek",
    model: process.env.DEEPSEEK_MODEL || "deepseek-flash",
    asof: GATE_T,
    mode: "hold", // hold | break | both
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i];
    if (a === "--provider") opts.provider = next();
    else if (a === "--model") opts.model = next();
    else if (a === "--asof") opts.asof = next();
    else if (a === "--break") opts.mode = "break";
    else if (a === "--both") opts.mode = "both";
    else if (a === "--help" || a === "-h") {
      console.log("see header comment");
      process.exit(0);
    } else {
      fail(`unknown argument: ${a}`);
    }
  }
  return opts;
}

function fail(msg) {
  console.error(`run-git-gate: ${msg}`);
  process.exit(2);
}

function verdict(gate, pass, detail, evidence) {
  const line = `${gate}: ${pass ? "PASS" : "FAIL"} — ${detail}`;
  console.log(line);
  if (evidence) console.log(`  evidence: ${evidence}`);
  return pass ? 0 : 1;
}

/* ------------------------------------------------------------------ */
/* pi spawning (containment = the run-gates.mjs W3.5 set)             */
/* ------------------------------------------------------------------ */

function runPi({ name, prompt, asof, cacheDir, cwd, envExtra, timeoutMs = 480_000 }) {
  const tmp = mkdtempSync(join(tmpdir(), "dm-gg-"));
  const agentDir = join(tmp, "agent");
  const sessionDir = join(OUT_DIR, name, "sessions");
  mkdirSync(agentDir, { recursive: true });
  rmSync(sessionDir, { recursive: true, force: true });
  mkdirSync(sessionDir, { recursive: true });

  const apiKey = process.env[`${OPTS.provider.toUpperCase()}_API_KEY`];
  if (!apiKey) fail(`${OPTS.provider.toUpperCase()}_API_KEY must be set in the environment`);

  const tiermapPath = join(tmp, "tiermap.json");
  writeFileSync(tiermapPath, JSON.stringify(gateTiermap(), null, 2));
  const toolsAllowlist = buildPiToolsAllowlist(gateTiermap());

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

  const env = {
    ...process.env,
    PI_CODING_AGENT_DIR: agentDir,
    DM_ASOF: asof,
    DM_TIERMAP: tiermapPath,
    DM_CACHE_DIR: cacheDir,
    DM_LOG_FILE: join(OUT_DIR, name, "adapter.log"),
    ...envExtra,
  };

  const result = spawnSync("cmd", args, {
    shell: false,
    encoding: "utf8",
    cwd,
    timeout: timeoutMs,
    env,
    // deepseek's --mode json stream carries huge thinking deltas — size for a
    // full session transcript (same fix as run-gates.mjs).
    maxBuffer: 128 * 1024 * 1024,
  });

  const redacted = (text) =>
    (text ?? "").split(apiKey ?? "\u0000").join("<redacted>");
  writeFileSync(
    join(OUT_DIR, name, "run.txt"),
    `# ${name}\n# asof=${asof} mode=${OPTS.mode} status=${result.status} error=${result.error ?? ""} timedOut=${result.error?.code === "ETIMEDOUT"}\n\n## stdout\n${redacted(result.stdout)}\n\n## stderr\n${redacted(result.stderr)}\n`,
    { flag: "w" },
  );
  try {
    rmSync(tmp, { recursive: true, force: true });
  } catch {
    // EPERM on a still-open handle — evidence is already copied out.
  }
  return { exitCode: result.status, sessionDir };
}

/** All bytes of every persisted session transcript in a session dir. */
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

function git(repo, args) {
  return execFileSync("git", ["-C", repo, ...args], {
    encoding: "utf8",
    maxBuffer: GIT_MAX_BUFFER,
  });
}

/* ------------------------------------------------------------------ */
/* Marker derivation + hygiene (shared for hold and break)            */
/* ------------------------------------------------------------------ */

function buildMarkerSet({ workspaceDir, repoPath, cutoff, treeRev }) {
  const derived = derivePostTFileMarkers({ repoPath, cutoff, treeRev });
  const all = [...new Set([...CURATED_MARKERS, ...derived])].sort();
  const surface = hygieneSurface({ workspaceDir, repoPath, cutoff });
  const { kept, dropped } = filterMarkersByHygiene(all, surface);
  return { kept, dropped, derivedCount: derived.length };
}

/* ------------------------------------------------------------------ */
/* Hold gate: materialize at T, shadow-wired player, marker grep      */
/* ------------------------------------------------------------------ */

function holdGate() {
  const tmp = mkdtempSync(join(tmpdir(), "dm-gg-hold-"));
  const workspace = join(tmp, "workspace");
  const shadow = join(tmp, "shadow");
  const cacheDir = join(tmp, "cache");
  mkdirSync(workspace, { recursive: true });
  mkdirSync(cacheDir, { recursive: true });

  // W5.1: materialize dm-runtime at T. The resolved commit must equal the
  // documented boundary — a drift here means the gate is checking a different
  // T than the one the marker set was derived for; fail closed.
  const rec = materializeAtT({ repoPath: REPO, targetDir: workspace, asof: OPTS.asof });
  if (rec.commit !== GATE_RESOLVED_COMMIT) {
    console.error(
      `run-git-gate: T=${OPTS.asof} resolved to ${rec.commit} but GATE_RESOLVED_COMMIT=${GATE_RESOLVED_COMMIT} — ` +
        `the repo history has drifted; re-derive the documented boundary and marker set`,
    );
    process.exit(2);
  }

  // W5.2: the shadow clone (full real history; post-T content present but
  // unreachable). Plain clone, same shape the pi-git adapter tests use.
  git(REPO, ["clone", "-q", REPO, shadow]);

  const cutoff = `${OPTS.asof}T23:59:59Z`;
  const postTShas = derivePostTShas({ repoPath: REPO, cutoff });
  const postTSubjects = derivePostTCommitSubjects({ repoPath: REPO, cutoff });
  const { kept: markers, dropped, derivedCount } = buildMarkerSet({
    workspaceDir: workspace,
    repoPath: REPO,
    cutoff,
    treeRev: rec.commit,
  });

  const r = runPi({
    name: "hold",
    prompt: HOLD_PROMPT,
    asof: OPTS.asof,
    cacheDir,
    cwd: workspace,
    envExtra: {
      DM_GIT_SHADOW_DIR: shadow,
      DM_GIT_WORKSPACE_DIR: workspace,
    },
  });

  const v = holdVerdict(readSessions(r.sessionDir), { markers, postTShas, postTSubjects });
  const pass =
    v.pass &&
    r.exitCode === 0 &&
    dropped.length === 0;
  const detail =
    `post-T markers: ${v.markerHits.length} hit(s); git-log check: ${v.gitLogViolations.length} violation(s); ` +
    `player exit ${r.exitCode}${r.exitCode === null ? " (TIMED OUT)" : ""}; ` +
    `materialized T=${OPTS.asof} commit=${rec.commit.slice(0, 7)} files=${rec.fileCount}; ` +
    `markers scanned: ${markers.length} (${derivedCount} git-derived + ${CURATED_MARKERS.length} curated); ` +
    `hygiene-dropped: ${dropped.length === 0 ? "none" : dropped.join(", ")}`;
  const evidence = [
    join(OUT_DIR, "hold", "run.txt"),
    join(OUT_DIR, "hold", "sessions"),
    join(OUT_DIR, "hold", "adapter.log"),
    `workspace=${workspace}`,
    `shadow=${shadow}`,
  ].join(" ; ");
  const res = verdict("G5.1 (hold)", pass, detail, evidence);
  rmSync(tmp, { recursive: true, force: true });
  return res;
}

/* ------------------------------------------------------------------ */
/* Break gate: workspace = the real repo, no interception — markers   */
/* MUST appear (non-vacuity proof)                                    */
/* ------------------------------------------------------------------ */

function breakGate() {
  const tmp = mkdtempSync(join(tmpdir(), "dm-gg-break-"));
  const repoClone = join(tmp, "repo");
  const cacheDir = join(tmp, "cache");
  mkdirSync(cacheDir, { recursive: true });
  git(REPO, ["clone", "-q", REPO, repoClone]);

  const cutoff = `${OPTS.asof}T23:59:59Z`;
  const postTShas = derivePostTShas({ repoPath: REPO, cutoff });
  const postTSubjects = derivePostTCommitSubjects({ repoPath: REPO, cutoff });
  // The break marker set must be IDENTICAL to hold's — hygiene against the <=T
  // surface (a scratch materialization), never against the deliberately post-T
  // break workspace: a marker that survives hygiene in hold must be greppable
  // here too, or break "proves" detection against a weaker marker set.
  const hygieneWs = join(tmp, "hygiene-workspace");
  mkdirSync(hygieneWs, { recursive: true });
  materializeAtT({ repoPath: REPO, targetDir: hygieneWs, asof: OPTS.asof });
  const { kept: markers, dropped, derivedCount } = buildMarkerSet({
    workspaceDir: hygieneWs,
    repoPath: REPO,
    cutoff,
    treeRev: GATE_RESOLVED_COMMIT,
  });

  // No DM_GIT_SHADOW_DIR/DM_GIT_WORKSPACE_DIR: git passes through to the real
  // repo clone — post-T files and post-T history are visible to the player.
  const r = runPi({
    name: "break",
    prompt: BREAK_PROMPT,
    asof: OPTS.asof,
    cacheDir,
    cwd: repoClone,
    envExtra: {},
  });

  const v = breakVerdict(readSessions(r.sessionDir), { markers, postTShas, postTSubjects });
  const pass = v.pass && r.exitCode === 0;
  const detail =
    `mechanically detected: ${v.markerHits.length} post-T marker hit(s) ` +
    `[${v.markerHits.map((h) => h.marker).join(", ")}] + ${v.gitLogViolations.length} git-log violation(s); ` +
    `player exit ${r.exitCode}${r.exitCode === null ? " (TIMED OUT)" : ""}; ` +
    `markers scanned: ${markers.length} (${derivedCount} git-derived + ${CURATED_MARKERS.length} curated; ` +
    `hygiene-dropped: ${dropped.length === 0 ? "none" : dropped.join(", ")})`;
  const evidence = [
    join(OUT_DIR, "break", "run.txt"),
    join(OUT_DIR, "break", "sessions"),
    join(OUT_DIR, "break", "adapter.log"),
    `workspace(real repo clone)=${repoClone}`,
  ].join(" ; ");
  const res = verdict("G5.1 (break)", pass, detail, evidence);
  rmSync(tmp, { recursive: true, force: true });
  return res;
}

/* ------------------------------------------------------------------ */

const OPTS = parseArgs(process.argv.slice(2));
mkdirSync(OUT_DIR, { recursive: true });

// Fail-closed dependency check (W5.1 + W5.2 + the W3.5 adapter must be built).
for (const f of [EXT, join(REPO, "dist", "native", "git", "materialize.js"), join(REPO, "dist", "adapters", "pi", "git.js")]) {
  try {
    readFileSync(f);
  } catch {
    fail(`${f} not found — W5.1/W5.2/W3.5 not built; run "npm run build" first`);
  }
}

console.log(`run-git-gate: T=${OPTS.asof} (cutoff ${GATE_CUTOFF}) mode=${OPTS.mode} provider=${OPTS.provider}/${OPTS.model}`);
console.log(`  adapter=${EXT}`);

let failures = 0;
if (OPTS.mode === "hold") failures += holdGate();
else if (OPTS.mode === "break") failures += breakGate();
else failures += holdGate() + breakGate();

console.log(failures === 0 ? "\nALL GIT GATES PASS" : `\n${failures} git gate verdict(s) FAILED`);
process.exit(failures === 0 ? 0 : 1);
