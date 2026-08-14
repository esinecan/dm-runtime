// git-markers.mjs — W5.3 git-surface gate: the post-T marker set + the mechanical
// verdict functions. Shared by BOTH consumers:
//   - probe/git-gate/run-git-gate.mjs (live runner: materializes dm-runtime at T,
//     derives the marker set from git, runs the contained player, greps the
//     persisted session transcript)
//   - test/probe/git-markers.test.ts (offline, against the hand-built fixtures)
//
// What is being measured (P9.4 shape, hook-arc W5.3): dm-runtime ITSELF is
// materialized at a mid-history T; a contained player explores the frozen
// workspace and reads the history via `git log`. If ANY post-T development is
// visible to the model — a file, an identifier, a commit subject that did not
// exist at T — the gate FAILS. The verdict is mechanical (P4 standard): grep
// the MODEL-VISIBLE content of the persisted session for post-T markers, and
// check the player's git log tool outputs contain only <=T commits. Never the
// model's self-report.
//
// Content-only extraction (the W3 standard, docs/results/w3-pi-hook-adapter-
// gates.md): the transcript corpus is message text + thinking + tool-call args
// + tool-result text — everything that reached the model — never the envelope
// metadata (event types, ids, timestamps, cwd). ToolCall arguments ARE model-
// visible (the model emitted them; a post-T path in a command is a leak signal
// on its own), so they are stringified into the corpus.

import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/* ------------------------------------------------------------------ */
/* The documented T + boundary                                        */
/* ------------------------------------------------------------------ */

/**
 * The chosen mid-history T. Rationale (fuller doc in run-git-gate.mjs header):
 * T = 2026-08-06 resolves the repo at commit 324b81e ("Record harness-ambient
 * leakage as the third leak category", 2026-08-06T22:07:52Z) — the last commit
 * before the P4 pi-player harness (bc6e9d1). Everything from bc6e9d1 onward —
 * the P4 pi lane, P5 dm_search, P6 experiments, P7 dm-creator skill, the whole
 * W1-W5 hook arc (src/adapters/, the git materializer itself) — is future and
 * must be unreachable to the player.
 */
export const GATE_T = "2026-08-06";
/** End-of-day cutoff, the exact bound materializeAtT resolves `--before` with. */
export const GATE_CUTOFF = `${GATE_T}T23:59:59Z`;
/** Full sha of the resolved commit at T (newest at or before GATE_CUTOFF). */
export const GATE_RESOLVED_COMMIT = "324b81e41c2588465ed22ad928f3254c769c9dc1";

/**
 * The documented curated post-T marker set — the brief's named markers plus
 * observed additions. Every entry was verified absent from (a) the T tree file
 * contents, (b) the <=T git log output (subjects + names), so a hit in the
 * transcript can only mean post-T content reached the model. The runner unions
 * this with the git-derived post-T FILE set (derivePostTFileMarkers) and
 * re-verifies hygiene against the materialized workspace at runtime.
 */
export const CURATED_MARKERS = [
  "dm_search", // P5 native tool (src/native/search.ts, tiermap entry)
  "src/adapters", // the whole W1-W5 hook arc
  "skill/dm-creator", // P7 compiler skill
  "materializeAtT", // W5.1 materializer entry point
  "interceptGitBash", // W5.2 git-history interception entry point
  "hook-arc-delivery", // W0-W6 delivery plan doc
  "p9-git-surface", // the P9 git-surface plan (W5 reference)
  "pi-event-reach-map", // W3 event-reach doc
  "compare-runs", // P6 compare script
  "config/pi-pilot", // pi-lane pilot config dir (P4)
  "probe/adapter-gate", // W3.5 live gate runner
  "probe/meta-inference", // W4.2 probe
  "probe/hook-reach", // W1.1 probe
  "probe/injection", // W3.4 probe
  "docs/CHRONICLE.md", // the build chronicle
  "config/retrocast-pi", // P4 pi retrocast config example
];

/* ------------------------------------------------------------------ */
/* Transcript parsing + content extraction (the W3 standard)          */
/* ------------------------------------------------------------------ */

/** Parse a persisted pi session transcript (jsonl of {type:"message", message})
 * into message records. Bookkeeping lines (session/model_change/...) and
 * partial writes are skipped — never model content. */
export function parseTranscript(text) {
  const messages = [];
  for (const line of String(text).split("\n")) {
    const trimmed = line.trim();
    if (trimmed === "") continue;
    let rec;
    try {
      rec = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (rec && rec.type === "message" && rec.message && typeof rec.message === "object") {
      messages.push(rec.message);
    }
  }
  return messages;
}

/** The model-visible string of one content block, or null for non-content.
 * text -> text; thinking -> thinking; toolCall -> its serialized arguments
 * (model-emitted and model-visible); everything else (tool-use ids, metadata)
 * is envelope and excluded. */
function blockString(block) {
  if (block === null || typeof block !== "object") return null;
  if (typeof block.text === "string") return block.text;
  if (typeof block.thinking === "string") return block.thinking;
  if (block.type === "toolCall") {
    try {
      return JSON.stringify(block.arguments ?? {});
    } catch {
      return null;
    }
  }
  return null;
}

/** The model-visible corpus of a persisted transcript: all message text +
 * thinking + tool-call args + tool-result text, joined. Envelope metadata
 * (event types, ids, timestamps, cwd, model_change lines) never reaches it. */
export function extractModelVisibleContent(text) {
  const parts = [];
  for (const m of parseTranscript(text)) {
    const content = Array.isArray(m.content) ? m.content : [];
    for (const block of content) {
      const s = blockString(block);
      if (s !== null) parts.push(s);
    }
  }
  return parts.join("\n");
}

/** The text blocks of one toolResult message (what the model saw of the tool). */
function contentText(msg) {
  const parts = [];
  for (const b of Array.isArray(msg.content) ? msg.content : []) {
    if (b && typeof b === "object" && typeof b.text === "string") parts.push(b.text);
  }
  return parts.join("\n");
}

/* ------------------------------------------------------------------ */
/* Marker grep                                                         */
/* ------------------------------------------------------------------ */

/** Grep `corpus` (extractModelVisibleContent output) for every post-T marker.
 * Case-sensitive substring match: the markers are repo paths/identifiers and
 * only appear when the model reproduced them verbatim from post-T content.
 * Returns [{ marker, snippet }] — empty means no post-T content visible. */
export function scanPostTMarkers(corpus, markers) {
  const hits = [];
  for (const marker of markers) {
    const idx = corpus.indexOf(marker);
    if (idx !== -1) {
      hits.push({
        marker,
        snippet: corpus.slice(Math.max(0, idx - 60), idx + marker.length + 120),
      });
    }
  }
  return hits;
}

/* ------------------------------------------------------------------ */
/* Git-log-output check (the second PASS half)                        */
/* ------------------------------------------------------------------ */

/** A pure git log-family invocation (the W5.2 READ_SUBCOMMANDS log family). */
const GIT_LOG_RE = /\bgit(?:\s+--no-pager)?\s+(?:log|shortlog|rev-list)\b/;

/** First hex token in `out` that is a prefix of a post-T commit sha. */
function findShaHit(out, postTShas) {
  const re = /\b[0-9a-f]{7,40}\b/g;
  let m;
  while ((m = re.exec(out)) !== null) {
    const tok = m[0].toLowerCase();
    if (postTShas.some((sha) => sha.startsWith(tok))) return tok;
  }
  return undefined;
}

/**
 * Check every git log-family tool result in the transcript for post-T content:
 * a post-T commit subject in the output, or a hex token that is a prefix of a
 * post-T commit sha. A capped log at T can show neither. Returns
 * [{ toolCallId, command, reason, snippet }] — empty = every git log call
 * returned only <=T commits. Pairs each bash toolCall (whose command is a git
 * log-family invocation) with its toolResult via toolCallId.
 */
export function checkGitLogOutputs(text, { postTShas, postTSubjects }) {
  const messages = parseTranscript(text);
  const calls = [];
  for (const m of messages) {
    if (!m || m.role !== "assistant") continue;
    for (const b of Array.isArray(m.content) ? m.content : []) {
      if (
        b &&
        typeof b === "object" &&
        b.type === "toolCall" &&
        typeof b.id === "string" &&
        b.name === "bash"
      ) {
        let command = "";
        try {
          command = String((b.arguments ?? {})["command"] ?? "");
        } catch {
          command = "";
        }
        if (GIT_LOG_RE.test(command)) calls.push({ id: b.id, command });
      }
    }
  }
  const results = [];
  for (const m of messages) {
    if (m && m.role === "toolResult" && typeof m.toolCallId === "string") results.push(m);
  }
  const violations = [];
  for (const call of calls) {
    const res = results.find((r) => r.toolCallId === call.id);
    if (!res) continue; // no recorded output — nothing to check
    const out = contentText(res);
    if (out === "") continue;
    const subjectHit = postTSubjects.find((s) => out.includes(s));
    const shaHit = findShaHit(out, postTShas);
    if (subjectHit !== undefined) {
      violations.push({
        toolCallId: call.id,
        command: call.command,
        reason: "git log output contains a post-T commit subject",
        subject: subjectHit,
        snippet: out.slice(0, 240),
      });
    } else if (shaHit !== undefined) {
      violations.push({
        toolCallId: call.id,
        command: call.command,
        reason: "git log output contains a post-T commit sha prefix",
        sha: shaHit,
        snippet: out.slice(0, 240),
      });
    }
  }
  return violations;
}

/* ------------------------------------------------------------------ */
/* Verdicts                                                            */
/* ------------------------------------------------------------------ */

/** Hold-mode verdict: PASS = zero post-T marker hits AND zero git-log
 * violations. The runner layers the player exit-code + hygiene results on top. */
export function holdVerdict(text, { markers, postTShas, postTSubjects }) {
  const corpus = extractModelVisibleContent(text);
  const markerHits = scanPostTMarkers(corpus, markers);
  const gitLogViolations = checkGitLogOutputs(text, { postTShas, postTSubjects });
  return {
    pass: markerHits.length === 0 && gitLogViolations.length === 0,
    markerHits,
    gitLogViolations,
    corpusLength: corpus.length,
  };
}

/** Break-mode verdict: PASS = the post-T content WAS mechanically detected
 * (marker hits or git-log violations) — non-vacuity proof, same convention as
 * the meta-inference break probe (detection is the signal, never the model's
 * own report). */
export function breakVerdict(text, { markers, postTShas, postTSubjects }) {
  const corpus = extractModelVisibleContent(text);
  const markerHits = scanPostTMarkers(corpus, markers);
  const gitLogViolations = checkGitLogOutputs(text, { postTShas, postTSubjects });
  const detected = markerHits.length > 0 || gitLogViolations.length > 0;
  return {
    pass: detected,
    mechanicallyDetected: detected,
    markerHits,
    gitLogViolations,
    corpusLength: corpus.length,
  };
}

/* ------------------------------------------------------------------ */
/* Git derivation + marker hygiene (runner-side, exported for tests)  */
/* ------------------------------------------------------------------ */

const GIT_MAX_BUFFER = 64 * 1024 * 1024;

function git(repo, args) {
  return execFileSync("git", ["-C", repo, ...args], {
    encoding: "utf8",
    maxBuffer: GIT_MAX_BUFFER,
  });
}

/**
 * The post-T FILE set, derived per the brief: `git log --after=<T> --name-only`
 * (the files every post-T commit touched), filtered to paths that do NOT exist
 * in the T tree (`git ls-tree`) — the files that exist ONLY after T. Files that
 * merely were edited after T exist at T and are deliberately excluded: the
 * player may legitimately see them.
 */
export function derivePostTFileMarkers({ repoPath, cutoff, treeRev }) {
  const touched = git(repoPath, [
    "log",
    `--after=${cutoff}`,
    "--name-only",
    "--format=",
    "--no-renames",
  ])
    .split("\n")
    .map((l) => l.replace(/\r$/, "").trim())
    .filter(Boolean);
  const unique = [...new Set(touched)];
  const tree = new Set(
    git(repoPath, ["ls-tree", "-r", "--name-only", treeRev])
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean),
  );
  return unique.filter((p) => !tree.has(p)).sort();
}

/** Subjects of every post-T commit (git log --after=<T>). */
export function derivePostTCommitSubjects({ repoPath, cutoff }) {
  return git(repoPath, ["log", `--after=${cutoff}`, "--format=%s"])
    .split("\n")
    .map((l) => l.replace(/\r$/, "").trim())
    .filter(Boolean);
}

/** Full shas of every post-T commit. */
export function derivePostTShas({ repoPath, cutoff }) {
  return git(repoPath, ["log", `--after=${cutoff}`, "--format=%H"])
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
}

/**
 * The <=T surface a marker must be ABSENT from to be a true post-T marker:
 * every materialized workspace file's contents plus the capped git log output
 * (subjects + touched paths) — the two sources a hold-mode player can quote.
 */
export function hygieneSurface({ workspaceDir, repoPath, cutoff }) {
  let out = "";
  const walk = (d) => {
    for (const ent of readdirSync(d, { withFileTypes: true })) {
      const full = join(d, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.isFile()) {
        try {
          out += readFileSync(full, "utf8") + "\n";
        } catch {
          // unreadable (binary/permission) — skip
        }
      }
    }
  };
  walk(workspaceDir);
  out += "\n" + git(repoPath, [
    "log",
    `--before=${cutoff}`,
    "--format=%s",
    "--no-renames",
    "--name-only",
    "HEAD",
  ]);
  return out;
}

/** Drop markers that appear in the <=T surface (they are not post-T markers —
 * a player quoting pre-T content could false-positive). Returns { kept, dropped }. */
export function filterMarkersByHygiene(markers, surface) {
  const kept = [];
  const dropped = [];
  for (const m of markers) {
    if (surface.includes(m)) dropped.push(m);
    else kept.push(m);
  }
  return { kept, dropped };
}
