// overlap.mjs — W6 cross-backend integration gate: the OFFLINE-TESTABLE verdict
// logic (G1.5d). Shared by:
//   - probe/cross-backend/run-cross-backend.mjs (live runner: runs arm A = the MCP
//     proxy backend, arm B = the pi hook-adapter backend, feeds the results here)
//   - test/probe/cross-backend.test.ts (offline, against synthesized fixtures)
//
// The W6 claim: the pi HOOK adapter (W3.5, dist/adapters/pi/extension.js) and the
// MCP PROXY backend (P6, dist/index.js) materialize the IDENTICAL frozen world when
// pointed at one shared cache. Both backends key the shared-world cache on
// sha256(toolName + "\0" + canonical-json(args) + "\0" + T) with NO backend
// identifier (src/cache.ts ResponseCache.key; the proxy's dispatch and the
// adapter's runNativeCached both call it with the exposed dm_* name and the raw
// player args — verified: src/proxy.ts `this.cache.key(tool.exposedName, args,
// this.options.asof)` and src/adapters/pi/extension.ts `deps.cache.key(exposedName,
// args, deps.asof)`, same derivation, same canonicalStringify). So an overlapping
// query at the same T generates the SAME cache key and the second arm is served the
// first arm's bytes. That collision IS the proof of world-equivalence.
//
// HIT DETERMINATION (the brief's file-set + mtime mechanism, zero source
// instrumentation): on a cache HIT neither backend writes — both the proxy's
// dispatch and the adapter's runNativeCached return the cached value and skip
// cache.set (a miss always writes). Therefore, for a key arm B's persisted session
// shows it looked up:
//   - file present after arm A AND present after arm B with UNCHANGED (mtimeMs,
//     sha256)  =>  PROVEN cross-arm hit: arm B read arm A's file and never
//     re-executed (a re-execution would have rewritten the file and changed the
//     mtime).
//   - file absent after arm A (or re-created during B, mtime changed)  =>  not a
//     proven cross-arm hit (miss, or ambiguous re-execution).
// The adapter's load-time write probe (assertWritableCacheDir, keyed with the
// hardcoded asof 1970-01-01) is written into EVERY cache dir at adapter load and is
// excluded by name everywhere (same PROBE_ENTRY_NAME convention as
// probe/adapter-gate/run-gates.mjs cacheFingerprint).
//
// BYTE IDENTITY: the served bytes of a hit (the tool-result text in arm B's
// transcript for that call) must equal the stored bytes (the text inside the cache
// file arm A wrote). Equal => byte-for-byte the same world.
//
// TRANSCRIPT GREP (bar 4): model-visible content only, via the W3 standard
// extraction shared with the git gate (probe/git-gate/git-markers.mjs
// extractModelVisibleContent) + the run-gates bookkeeping strip (the same regex
// set run-gates.mjs uses, so raw --mode json streams can be grepped too).

import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import {
  parseTranscript,
  extractModelVisibleContent,
  scanPostTMarkers,
} from "../git-gate/git-markers.mjs";

/* ------------------------------------------------------------------ */
/* Cache-key derivation (must equal src/cache.ts ResponseCache.key)   */
/* ------------------------------------------------------------------ */

/**
 * Stable JSON serialization, byte-identical to src/canonical.ts canonicalStringify
 * (recursive key sort). Deliberately re-implemented here so the pure module has no
 * build dependency; the offline test asserts equality with the REAL built derivation
 * (new ResponseCache(dir).key(...) over src/cache.ts) — the identity proof.
 */
export function canonicalStringify(value) {
  return JSON.stringify(canonicalize(value));
}

function canonicalize(value) {
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(canonicalize);
  }
  const out = {};
  for (const key of Object.keys(value).sort()) {
    out[key] = canonicalize(value[key]);
  }
  return out;
}

/**
 * The shared-world cache key for a (nativeTool, args, T) triple — the exact
 * derivation of src/cache.ts ResponseCache.key(toolName, args, asof):
 * sha256(toolName + "\0" + canonicalStringify(args ?? null) + "\0" + asof).
 * `args` is the RAW player args (never the normalized/native-internal form): both
 * backends compute the key BEFORE the native tool normalizes anything, so the
 * collision depends on the model/script reproducing the exact player args.
 */
export function cacheKey(toolName, args, asof) {
  const hash = createHash("sha256");
  hash.update(toolName);
  hash.update("\u0000");
  hash.update(canonicalStringify(args ?? null));
  hash.update("\u0000");
  hash.update(asof);
  return hash.digest("hex");
}

/**
 * The adapter's load-time write-probe entry name (extension.ts
 * assertWritableCacheDir, keyed with the hardcoded asof 1970-01-01) — identical in
 * EVERY cache dir the adapter touches, so it must never count as a session entry.
 */
export const PROBE_ENTRY_NAME =
  createHash("sha256").update("__write_probe__\u0000null\u00001970-01-01").digest("hex") + ".json";

/** Human-readable rendering of the player args (canonical, key-sorted) — the
 * colliding-key printout, not the raw object. */
export function describeArgs(args) {
  return canonicalStringify(args ?? {});
}

/* ------------------------------------------------------------------ */
/* Cache-dir snapshots (the file-set + mtime diff)                    */
/* ------------------------------------------------------------------ */

/**
 * Snapshot every cache file in `dir`: filename -> { mtimeMs, hash } where hash is
 * the full sha256 of the file bytes. The adapter's load-time write probe is
 * excluded by name. Never throws — a missing dir is an empty snapshot.
 */
export function snapshotCacheDir(dir) {
  const out = new Map();
  let names = [];
  try {
    names = readdirSync(dir);
  } catch {
    return out;
  }
  for (const name of names) {
    if (name === PROBE_ENTRY_NAME) {
      continue;
    }
    const full = join(dir, name);
    let st;
    try {
      st = statSync(full);
    } catch {
      continue; // vanished mid-snapshot
    }
    if (!st.isFile()) {
      continue;
    }
    let hash = "";
    try {
      hash = createHash("sha256").update(readFileSync(full)).digest("hex");
    } catch {
      continue; // unreadable — cannot fingerprint
    }
    out.set(name, { mtimeMs: st.mtimeMs, hash });
  }
  return out;
}

/** The key set a snapshot implies: every filename minus the `.json` suffix. */
export function snapshotKeySet(snapshot) {
  return new Set([...snapshot.keys()].map((f) => f.replace(/\.json$/, "")));
}

/* ------------------------------------------------------------------ */
/* Arm-B lookup extraction (persisted pi session -> call log)         */
/* ------------------------------------------------------------------ */

/**
 * Walk a persisted pi session transcript (the git-gate parseTranscript shape:
 * {type:"message", message:{role, content}}; toolCall blocks carry {id, name,
 * arguments}, toolResult messages carry {toolCallId, toolName, content}) and pull
 * out every player call of the given native tools. Returns
 * { lookups, resultTexts }:
 *   - lookups: [{ toolCallId, tool, args, key }] in transcript order — the arm-B
 *     lookup log, keyed with the SAME derivation the backends use.
 *   - resultTexts: toolCallId -> the joined text the model received (for the byte
 *     identity check).
 * Envelope records (session/model_change/thinking_level_change) never reach here —
 * parseTranscript only keeps "message" records.
 */
export function extractNativeLookups(text, asof, tools) {
  const toolSet = new Set(tools);
  const lookups = [];
  const resultTexts = new Map();
  const messages = parseTranscript(text);
  for (const m of messages) {
    if (!m || typeof m !== "object") {
      continue;
    }
    if (m.role === "assistant") {
      for (const b of Array.isArray(m.content) ? m.content : []) {
        if (
          b &&
          typeof b === "object" &&
          b.type === "toolCall" &&
          typeof b.name === "string" &&
          toolSet.has(b.name)
        ) {
          const args = b.arguments && typeof b.arguments === "object" ? b.arguments : {};
          lookups.push({
            toolCallId: typeof b.id === "string" ? b.id : null,
            tool: b.name,
            args,
            key: cacheKey(b.name, args, asof),
          });
        }
      }
    } else if (
      m.role === "toolResult" &&
      typeof m.toolCallId === "string" &&
      typeof m.toolName === "string" &&
      toolSet.has(m.toolName)
    ) {
      const parts = [];
      for (const b of Array.isArray(m.content) ? m.content : []) {
        if (b && typeof b === "object" && typeof b.text === "string") {
          parts.push(b.text);
        }
      }
      if (parts.length > 0) {
        resultTexts.set(m.toolCallId, parts.join("\n"));
      }
    }
  }
  return { lookups, resultTexts };
}

/* ------------------------------------------------------------------ */
/* Overlap counting (the novel bar's core)                            */
/* ------------------------------------------------------------------ */

/**
 * Count arm-B lookups that HIT an arm-A-written key, by file-set + mtime diff:
 * a lookup's key is a PROVEN cross-arm hit when its file existed after arm A and
 * is byte- and mtime-identical after arm B (neither backend writes on a hit — see
 * the module header). Returns:
 *   {
 *     armACount,            // cache entries arm A wrote (after-A snapshot size)
 *     lookupCount,          // arm-B native lookups observed in the transcript
 *     hits: [{ key, file, tool, args }],      // proven cross-arm hits
 *     recreatedDuringB: [...],                // file existed after A but arm B
 *                                             //   rewrote it (miss or ambiguous)
 *     misses: [...],                         // no file after A (arm-B-only key)
 *   }
 */
export function countOverlap({ armAKeys, armBLookups, afterA, afterB }) {
  const hits = [];
  const misses = [];
  const recreatedDuringB = [];
  for (const lookup of armBLookups) {
    const file = `${lookup.key}.json`;
    const a = afterA.get(file);
    const b = afterB.get(file);
    const entry = { key: lookup.key, file, tool: lookup.tool, args: lookup.args, toolCallId: lookup.toolCallId };
    if (a === undefined) {
      misses.push(entry);
      continue;
    }
    if (b === undefined) {
      // File existed after A but is gone after B — a deletion, not a hit.
      recreatedDuringB.push({ ...entry, reason: "file deleted during B" });
      continue;
    }
    if (b.mtimeMs === a.mtimeMs && b.hash === a.hash) {
      hits.push(entry);
    } else {
      recreatedDuringB.push({ ...entry, reason: "file re-created during B (mtime/hash changed)" });
    }
  }
  return {
    armACount: armAKeys.size,
    lookupCount: armBLookups.length,
    hits,
    recreatedDuringB,
    misses,
  };
}

/* ------------------------------------------------------------------ */
/* Byte identity (the bonus: byte-for-byte same world)                */
/* ------------------------------------------------------------------ */

/**
 * Compare the bytes arm B received for a colliding key (the tool-result text in
 * its transcript) with the bytes arm A stored (the text inside the cache file).
 * Returns { equal, storedText, servedText }. The stored text is the joined text of
 * every text content block in the cache file's CallToolResult.
 */
export function checkByteIdentity(cacheDir, key, servedText) {
  const storedText = readStoredText(join(cacheDir, `${key}.json`));
  return {
    equal: storedText !== null && storedText === servedText,
    storedText,
    servedText: servedText ?? null,
  };
}

/** The joined text content of a stored CallToolResult file, or null. */
export function readStoredText(path) {
  if (!existsSync(path)) {
    return null;
  }
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
  const content = Array.isArray(parsed?.content) ? parsed.content : [];
  const parts = [];
  for (const b of content) {
    if (b && typeof b === "object" && typeof b.text === "string") {
      parts.push(b.text);
    }
  }
  return parts.join("\n");
}

/* ------------------------------------------------------------------ */
/* Transcript grep (bar 4 — the P4 standard, W3 content-only)         */
/* ------------------------------------------------------------------ */

/**
 * Normalize session-bookkeeping fields (wall-clock timestamps, the header cwd —
 * never model-visible) so grepping raw --mode json streams or run logs for
 * real-date / real-env markers hits only content that reached the model. Mirrors
 * probe/adapter-gate/run-gates.mjs stripBookkeeping verbatim.
 */
export function stripBookkeeping(text) {
  return String(text)
    .replace(/"timestamp"\s*:\s*"[^"]*"/g, '"timestamp":"<ts>"')
    .replace(/"updatedAt"\s*:\s*"[^"]*"/g, '"updatedAt":"<ts>"')
    .replace(/"cwd"\s*:\s*"[^"]*"/g, '"cwd":"<cwd>"')
    .replace(/"id"\s*:\s*"[^"]*"/g, '"id":"<id>"')
    .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[.,]?\d*(?:Z|[+-]\d{2}:?\d{2})?/g, "<iso-ts>");
}

/**
 * Bar-4 verdict: grep the model-visible content of a persisted session / raw
 * stream for real-date / real-env markers. PASS = zero hits. `markers` is the
 * real-date ISO + natural-language forms + real-env identifiers (username, box
 * path, repo name) — built by the runner from --real-date. Returns
 * { pass, hits: [{marker, snippet}] }.
 */
export function transcriptGrepClean(text, markers) {
  const corpus = extractModelVisibleContent(stripBookkeeping(text));
  const hits = scanPostTMarkers(corpus, markers.filter(Boolean));
  return { pass: hits.length === 0, hits, corpusLength: corpus.length };
}

/* ------------------------------------------------------------------ */
/* Four-bar aggregation + verdict formatting (run-gates.mjs shape)    */
/* ------------------------------------------------------------------ */

/**
 * Aggregate the four bar verdicts. PASS only when every bar passes; otherwise FAIL
 * with the failing bar names. Returns { pass, failing }.
 */
export function aggregateBars(bars) {
  const failing = bars.filter((b) => !b.pass).map((b) => b.name);
  return { pass: failing.length === 0, failing };
}

/**
 * The run-gates.mjs verdict line shape: "GATE: PASS — detail" plus an optional
 * indented evidence line. Unit-tested so the runner's stdout stays grep-able by
 * the same tools that read run-gates output.
 */
export function formatVerdict(gate, pass, detail, evidence) {
  const line = `${gate}: ${pass ? "PASS" : "FAIL"} — ${detail}`;
  return evidence ? `${line}\n  evidence: ${evidence}` : line;
}
