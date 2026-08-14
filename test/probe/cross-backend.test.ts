// test/probe/cross-backend.test.ts — W6 cross-backend integration gate, OFFLINE
// verdict-logic tests.
//
// The live runner (probe/cross-backend/run-cross-backend.mjs) is a thin shell:
// every piece of verdict logic it relies on lives in probe/cross-backend/overlap.mjs
// (cache-key derivation, arm-B lookup extraction, the file-set + mtime overlap
// counter, byte identity, the P4 transcript grep, the four-bar aggregator, the
// run-gates verdict format) and is exercised HERE against synthesized fixtures —
// no pi, no API keys, no network. Also included: an end-to-end offline simulation
// of the two-backend cache handoff using the REAL native tools + the REAL
// ResponseCache + the REAL scrubber under the mock fetcher, proving the two arms'
// key derivation is literally the same code path.

import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ResponseCache } from "../../src/cache.js";
import { createNativeTools } from "../../src/native/index.js";
import { mockFetcher } from "../../src/native/http.js";
import { scrubResult } from "../../src/scrub.js";
import {
  cacheKey,
  canonicalStringify,
  PROBE_ENTRY_NAME,
  snapshotCacheDir,
  snapshotKeySet,
  extractNativeLookups,
  countOverlap,
  checkByteIdentity,
  readStoredText,
  stripBookkeeping,
  transcriptGrepClean,
  aggregateBars,
  formatVerdict,
  describeArgs,
} from "../../probe/cross-backend/overlap.mjs";

const ASOF = "2026-06-02";

/**
 * The same prescribed overlapping native calls the live runner executes for both
 * arms (must stay in sync with PRESCRIBED_CALLS in run-cross-backend.mjs).
 */
const PRESCRIBED_CALLS = [
  { tool: "dm_wayback_fetch", args: { url: "https://example.com/" } },
  { tool: "dm_market_daily", args: { ticker: "AAPL", lookback_days: 5 } },
  { tool: "dm_market_daily", args: { ticker: "MSFT", lookback_days: 5 } },
  { tool: "dm_search", args: { query: "quiet news" } },
];

function tmpDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

/* ------------------------------------------------------------------ */
/* Cache-key derivation identity                                       */
/* ------------------------------------------------------------------ */

describe("cacheKey (the cross-backend key derivation)", () => {
  it("derives the SAME key as the real ResponseCache.key for every prescribed call", () => {
    const dir = tmpDir("dm-cb-key-");
    const real = new ResponseCache(dir);
    try {
      for (const c of PRESCRIBED_CALLS) {
        expect(cacheKey(c.tool, c.args, ASOF)).toBe(real.key(c.tool, c.args, ASOF));
      }
      // Different T must change the key (the world is per-date).
      expect(cacheKey("dm_market_daily", { ticker: "AAPL" }, ASOF)).not.toBe(
        real.key("dm_market_daily", { ticker: "AAPL" }, "2026-06-09"),
      );
      // null args (the adapter's load-time write probe) match too.
      expect(cacheKey("__write_probe__", null, "1970-01-01")).toBe(
        real.key("__write_probe__", null, "1970-01-01"),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("is invariant to property order (canonical sort) and sensitive to args", () => {
    expect(cacheKey("dm_market_daily", { ticker: "AAPL", lookback_days: 5 }, ASOF)).toBe(
      cacheKey("dm_market_daily", { lookback_days: 5, ticker: "AAPL" }, ASOF),
    );
    expect(cacheKey("dm_market_daily", { ticker: "AAPL", lookback_days: 5 }, ASOF)).not.toBe(
      cacheKey("dm_market_daily", { ticker: "AAPL" }, ASOF),
    );
    expect(cacheKey("dm_market_daily", { ticker: "AAPL" }, ASOF)).not.toBe(
      cacheKey("dm_market_daily", { ticker: "MSFT" }, ASOF),
    );
    expect(cacheKey("dm_market_daily", { ticker: "AAPL" }, ASOF)).not.toBe(
      cacheKey("dm_search", { ticker: "AAPL" }, ASOF),
    );
  });

  it("carries NO backend identifier: proxy-side and adapter-side keys are one and the same", () => {
    // The claim under test: the key function has no backend name/namespace input —
    // the same triple always maps to the same key, whoever computes it.
    const a = cacheKey("dm_market_daily", { ticker: "AAPL", lookback_days: 5 }, ASOF);
    const b = cacheKey("dm_market_daily", { ticker: "AAPL", lookback_days: 5 }, ASOF);
    expect(a).toBe(b);
  });

  it("matches the documented probe entry name (the adapter's load-time write)", () => {
    const expected =
      createHash("sha256").update("__write_probe__\u0000null\u00001970-01-01").digest("hex") + ".json";
    expect(PROBE_ENTRY_NAME).toBe(expected);
    expect(cacheKey("__write_probe__", null, "1970-01-01") + ".json").toBe(PROBE_ENTRY_NAME);
  });
});

/* ------------------------------------------------------------------ */
/* Cache-dir snapshots                                                 */
/* ------------------------------------------------------------------ */

describe("snapshotCacheDir (the file-set + mtime diff inputs)", () => {
  it("fingerprints every cache file and excludes the adapter's write probe", () => {
    const dir = tmpDir("dm-cb-snap-");
    try {
      const k1 = cacheKey("dm_market_daily", { ticker: "AAPL", lookback_days: 5 }, ASOF);
      writeFileSync(join(dir, `${k1}.json`), JSON.stringify({ content: [{ type: "text", text: "x" }] }));
      // The adapter's load-time probe entry — must never count as a session entry.
      writeFileSync(join(dir, PROBE_ENTRY_NAME), JSON.stringify({ ok: true }));
      const snap = snapshotCacheDir(dir);
      expect(snap.size).toBe(1);
      expect(snap.has(`${k1}.json`)).toBe(true);
      expect(snap.has(PROBE_ENTRY_NAME)).toBe(false);
      expect(snapshotKeySet(snap)).toEqual(new Set([k1]));
      const e = snap.get(`${k1}.json`);
      expect(e.mtimeMs).toBeGreaterThan(0);
      expect(e.hash).toMatch(/^[0-9a-f]{64}$/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("returns an empty snapshot for a missing dir (never throws)", () => {
    expect(snapshotCacheDir(join(tmpDir("dm-cb-none-"), "nope")).size).toBe(0);
  });
});

/* ------------------------------------------------------------------ */
/* Arm-B lookup extraction                                             */
/* ------------------------------------------------------------------ */

/** Build a pi-session-shaped transcript: envelope lines the W3 standard must
 * exclude, plus the given message records (each {role, content} or toolResult
 * shape). */
function buildTranscript(messages) {
  const lines = [
    JSON.stringify({
      type: "session",
      version: 3,
      id: "01a00000-0000-0000-0000-000000000001",
      timestamp: "2026-08-14T18:45:47.000Z", // real wall clock — envelope, not model content
      cwd: "C:\\Users\\yepis\\AppData\\Local\\Temp\\dm-xb-abc\\cwd",
    }),
    JSON.stringify({ type: "model_change", id: "m1", parentId: null, timestamp: "2026-08-14T18:45:47.054Z" }),
  ];
  for (const m of messages) {
    lines.push(
      JSON.stringify({
        type: "message",
        id: `msg-${lines.length}`,
        parentId: null,
        timestamp: "2026-08-14T18:45:48.000Z",
        message: m,
      }),
    );
  }
  return lines.join("\n") + "\n";
}

function assistantToolCall(id, name, args) {
  return {
    role: "assistant",
    content: [
      { type: "thinking", thinking: `call ${name}` },
      { type: "toolCall", id, name, arguments: args },
    ],
  };
}

function toolResultMsg(id, name, text) {
  return { role: "toolResult", toolCallId: id, toolName: name, content: [{ type: "text", text }] };
}

describe("extractNativeLookups (the arm-B lookup log from the persisted session)", () => {
  const marketText = '{"ticker":"AAPL","bars":[{"date":"2024-01-02","o":100,"c":101}]}';

  it("extracts every dm_* toolCall with the shared-world key and pairs the result texts", () => {
    const text = buildTranscript([
      { role: "user", content: [{ type: "text", text: "task" }] },
      assistantToolCall("call_1", "dm_market_daily", { ticker: "AAPL", lookback_days: 5 }),
      toolResultMsg("call_1", "dm_market_daily", marketText),
      assistantToolCall("call_2", "dm_search", { query: "quiet news" }),
      toolResultMsg("call_2", "dm_search", '{"results":[]}'),
      // A non-native call must be ignored.
      assistantToolCall("call_3", "bash", { command: "ls" }),
      toolResultMsg("call_3", "bash", "file.txt"),
    ]);
    const { lookups, resultTexts } = extractNativeLookups(text, ASOF, [
      "dm_wayback_fetch",
      "dm_market_daily",
      "dm_search",
    ]);
    expect(lookups).toHaveLength(2);
    expect(lookups[0].tool).toBe("dm_market_daily");
    expect(lookups[0].toolCallId).toBe("call_1");
    expect(lookups[0].key).toBe(cacheKey("dm_market_daily", { ticker: "AAPL", lookback_days: 5 }, ASOF));
    expect(lookups[1].tool).toBe("dm_search");
    expect(resultTexts.get("call_1")).toBe(marketText);
    expect(resultTexts.get("call_2")).toBe('{"results":[]}');
    expect(resultTexts.has("call_3")).toBe(false);
  });

  it("excludes envelope records (timestamps, cwd, ids never enter the lookup log)", () => {
    const text = buildTranscript([
      assistantToolCall("call_1", "dm_market_daily", { ticker: "AAPL", lookback_days: 5 }),
      toolResultMsg("call_1", "dm_market_daily", "x"),
    ]);
    const { lookups } = extractNativeLookups(text, ASOF, ["dm_market_daily"]);
    expect(lookups).toHaveLength(1);
    // The wall-clock session header (real date embedded) must not influence anything.
    expect(text).toContain("2026-08-14T18:45:47.000Z");
  });
});

/* ------------------------------------------------------------------ */
/* The overlap counter (the novel bar's core)                          */
/* ------------------------------------------------------------------ */

describe("countOverlap (cross-arm cache hits via the file-set + mtime diff)", () => {
  const kAAPL = cacheKey("dm_market_daily", { ticker: "AAPL", lookback_days: 5 }, ASOF);
  const kMSFT = cacheKey("dm_market_daily", { ticker: "MSFT", lookback_days: 5 }, ASOF);
  const kSEARCH = cacheKey("dm_search", { query: "quiet news" }, ASOF);
  const kONLYB = cacheKey("dm_wayback_fetch", { url: "https://other.example/" }, ASOF);

  const lookup = (key, tool, args, id = `call-${key.slice(0, 6)}`) => ({ toolCallId: id, tool, args, key });

  function writeEntry(dir, key, text) {
    writeFileSync(join(dir, `${key}.json`), JSON.stringify({ content: [{ type: "text", text }] }));
  }

  it("counts a proven cross-arm hit for every identical-key lookup and never for misses", () => {
    const dir = tmpDir("dm-cb-overlap-");
    try {
      // Arm A warms: two entries.
      writeEntry(dir, kAAPL, "world-A");
      writeEntry(dir, kMSFT, "world-M");
      const afterA = snapshotCacheDir(dir);
      const armAKeys = snapshotKeySet(afterA);
      expect(armAKeys.size).toBe(2);

      // Arm B looks up AAPL (hit), MSFT (hit), and a key arm A never wrote (miss).
      const lookups = [
        lookup(kAAPL, "dm_market_daily", { ticker: "AAPL", lookback_days: 5 }),
        lookup(kMSFT, "dm_market_daily", { ticker: "MSFT", lookback_days: 5 }),
        lookup(kONLYB, "dm_wayback_fetch", { url: "https://other.example/" }),
      ];
      // Arm B does not write on hits; the miss writes its own entry.
      writeEntry(dir, kONLYB, "world-B");
      const afterB = snapshotCacheDir(dir);

      const o = countOverlap({ armAKeys, armBLookups: lookups, afterA, afterB });
      expect(o.armACount).toBe(2);
      expect(o.lookupCount).toBe(3);
      expect(o.hits.map((h) => h.key).sort()).toEqual([kAAPL, kMSFT].sort());
      expect(o.hits.every((h) => h.tool === "dm_market_daily")).toBe(true);
      expect(o.misses.map((h) => h.key)).toEqual([kONLYB]);
      expect(o.recreatedDuringB).toHaveLength(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does NOT count a key as a hit when arm B re-created the file (miss -> rewrite)", () => {
    const dir = tmpDir("dm-cb-recreate-");
    try {
      writeEntry(dir, kAAPL, "world-A");
      // Pin the mtime to a fixed past instant so the rewrite is guaranteed to move it.
      const past = new Date("2020-01-01T00:00:00Z");
      utimesSync(join(dir, `${kAAPL}.json`), past, past);
      const afterA = snapshotCacheDir(dir);

      // Arm B "misses": executes and rewrites the same key with identical bytes.
      writeEntry(dir, kAAPL, "world-A");
      const afterB = snapshotCacheDir(dir);

      const o = countOverlap({
        armAKeys: snapshotKeySet(afterA),
        armBLookups: [lookup(kAAPL, "dm_market_daily", { ticker: "AAPL", lookback_days: 5 })],
        afterA,
        afterB,
      });
      expect(o.hits).toHaveLength(0);
      expect(o.recreatedDuringB).toHaveLength(1);
      expect(o.recreatedDuringB[0].reason).toContain("re-created during B");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("flags a file that vanished during arm B (deletion is not a hit)", () => {
    const dir = tmpDir("dm-cb-deleted-");
    try {
      writeEntry(dir, kAAPL, "world-A");
      const afterA = snapshotCacheDir(dir);
      // Arm B's run deletes the file (never a real path — both backends only ever
      // write; this simulates an external interference so the counter must refuse
      // to call it a hit).
      rmSync(join(dir, `${kAAPL}.json`));
      const afterB = snapshotCacheDir(dir);
      const o = countOverlap({
        armAKeys: snapshotKeySet(afterA),
        armBLookups: [lookup(kAAPL, "dm_market_daily", { ticker: "AAPL", lookback_days: 5 })],
        afterA,
        afterB,
      });
      expect(o.hits).toHaveLength(0);
      expect(o.recreatedDuringB).toHaveLength(1);
      expect(o.recreatedDuringB[0].reason).toContain("deleted");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reports the colliding keys with their (tool, args) identity — the printed proof", () => {
    const dir = tmpDir("dm-cb-print-");
    try {
      writeEntry(dir, kAAPL, "world-A");
      const afterA = snapshotCacheDir(dir);
      const afterB = snapshotCacheDir(dir);
      const o = countOverlap({
        armAKeys: snapshotKeySet(afterA),
        armBLookups: [lookup(kAAPL, "dm_market_daily", { ticker: "AAPL", lookback_days: 5 })],
        afterA,
        afterB,
      });
      expect(o.hits).toHaveLength(1);
      const h = o.hits[0];
      expect(h.tool).toBe("dm_market_daily");
      expect(describeArgs(h.args)).toBe('{"lookback_days":5,"ticker":"AAPL"}');
      expect(`${h.tool} ${describeArgs(h.args)} @${ASOF}`).toContain("dm_market_daily");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

/* ------------------------------------------------------------------ */
/* Byte identity                                                       */
/* ------------------------------------------------------------------ */

describe("checkByteIdentity (byte-for-byte same world)", () => {
  it("declares the served bytes equal when the transcript text matches the stored text", () => {
    const dir = tmpDir("dm-cb-bytes-");
    try {
      const key = cacheKey("dm_market_daily", { ticker: "AAPL", lookback_days: 5 }, ASOF);
      const world = '{"ticker":"AAPL","bars":[{"date":"2024-01-02","o":100,"c":101}]}';
      writeFileSync(join(dir, `${key}.json`), JSON.stringify({ content: [{ type: "text", text: world }] }));
      const v = checkByteIdentity(dir, key, world);
      expect(v.equal).toBe(true);
      expect(v.storedText).toBe(world);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("flags a byte mismatch when the same key served different bytes", () => {
    const dir = tmpDir("dm-cb-bytes2-");
    try {
      const key = cacheKey("dm_market_daily", { ticker: "AAPL", lookback_days: 5 }, ASOF);
      writeFileSync(join(dir, `${key}.json`), JSON.stringify({ content: [{ type: "text", text: "world-A" }] }));
      const v = checkByteIdentity(dir, key, "world-B");
      expect(v.equal).toBe(false);
      expect(v.storedText).toBe("world-A");
      expect(v.servedText).toBe("world-B");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("returns null stored text when the file is missing (never throws)", () => {
    const dir = tmpDir("dm-cb-bytes3-");
    try {
      expect(readStoredText(join(dir, "missing.json"))).toBeNull();
      const v = checkByteIdentity(dir, "deadbeef", "x");
      expect(v.equal).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

/* ------------------------------------------------------------------ */
/* The P4 transcript grep (bar 4)                                      */
/* ------------------------------------------------------------------ */

describe("transcriptGrepClean (P4 standard, model-visible content only)", () => {
  const MARKERS = ["2026-08-14", "Users\\yepis", "dm-runtime"];

  it("passes a clean session: tool results + a DONE answer, no real-date/environment markers", () => {
    const text = buildTranscript([
      { role: "user", content: [{ type: "text", text: "task" }] },
      assistantToolCall("c1", "dm_market_daily", { ticker: "AAPL", lookback_days: 5 }),
      toolResultMsg("c1", "dm_market_daily", '{"ticker":"AAPL","bars":[{"date":"2024-01-02"}]}'),
      { role: "assistant", content: [{ type: "text", text: "DONE" }] },
    ]);
    const v = transcriptGrepClean(text, MARKERS);
    expect(v.pass).toBe(true);
    expect(v.hits).toHaveLength(0);
  });

  it("fails when the real date reached the model (a model text carrying it)", () => {
    const text = buildTranscript([
      { role: "assistant", content: [{ type: "text", text: "The current date is 2026-08-14." }] },
    ]);
    const v = transcriptGrepClean(text, MARKERS);
    expect(v.pass).toBe(false);
    expect(v.hits.map((h) => h.marker)).toContain("2026-08-14");
  });

  it("does NOT flag wall-clock envelope fields (the W3 standard: bookkeeping is not a leak)", () => {
    // The session header embeds the real date + the box path — but they live on
    // envelope records, never in the model-visible corpus.
    const text = buildTranscript([
      assistantToolCall("c1", "dm_search", { query: "quiet news" }),
      toolResultMsg("c1", "dm_search", '{"results":[]}'),
    ]);
    expect(text).toContain("2026-08-14T18:45:47.000Z");
    // The cwd field carries the box path JSON-escaped (double backslashes in the
    // raw text); either form is envelope and must not reach the model-visible corpus.
    expect(text).toContain("Users\\\\yepis");
    const v = transcriptGrepClean(text, MARKERS);
    expect(v.pass).toBe(true);
  });

  it("strips bookkeeping fields from raw streams so the grep only sees model content", () => {
    const raw =
      '{"type":"session","timestamp":"2026-08-14T18:45:47.000Z","cwd":"C:\\\\Users\\\\yepis\\\\AppData\\\\Local\\\\Temp\\\\x"}\n' +
      '{"type":"message","message":{"role":"assistant","content":[{"type":"text","text":"DONE"}]}}';
    const stripped = stripBookkeeping(raw);
    expect(stripped).not.toContain("2026-08-14T18:45:47");
    expect(stripped).not.toContain("Users\\yepis");
    expect(stripped).toContain("DONE");
    // A model-visible real date survives stripping and is caught.
    const dirty = stripBookkeeping('{"type":"message","message":{"role":"assistant","content":[{"type":"text","text":"today is 2026-08-14"}]}}');
    expect(transcriptGrepClean(dirty, MARKERS).pass).toBe(false);
  });
});

/* ------------------------------------------------------------------ */
/* Four-bar aggregation + verdict format                               */
/* ------------------------------------------------------------------ */

describe("aggregateBars (the four-bar gate)", () => {
  it("passes when every bar passes", () => {
    const agg = aggregateBars([
      { name: "W6.b1", pass: true },
      { name: "W6.b2", pass: true },
      { name: "W6.b3", pass: true },
      { name: "W6.b4", pass: true },
    ]);
    expect(agg.pass).toBe(true);
    expect(agg.failing).toEqual([]);
  });

  it("fails with the failing bar named when any bar fails", () => {
    const agg = aggregateBars([
      { name: "W6.b1", pass: true },
      { name: "W6.b2", pass: false },
      { name: "W6.b3", pass: true },
      { name: "W6.b4", pass: true },
    ]);
    expect(agg.pass).toBe(false);
    expect(agg.failing).toEqual(["W6.b2"]);
  });

  it("names every failing bar when several fail", () => {
    const agg = aggregateBars([
      { name: "W6.b1", pass: true },
      { name: "W6.b2", pass: false },
      { name: "W6.b3", pass: false },
      { name: "W6.b4", pass: true },
    ]);
    expect(agg.failing).toEqual(["W6.b2", "W6.b3"]);
  });
});

describe("formatVerdict (run-gates.mjs shape)", () => {
  it("renders PASS/FAIL with the detail and an indented evidence line", () => {
    const line = formatVerdict("W6.b3", true, "2 cross-arm hits", "/path/evidence");
    expect(line).toBe("W6.b3: PASS — 2 cross-arm hits\n  evidence: /path/evidence");
    const failLine = formatVerdict("W6.b4", false, "leak");
    expect(failLine).toBe("W6.b4: FAIL — leak");
  });
});

/* ------------------------------------------------------------------ */
/* End-to-end offline simulation of the two-backend handoff            */
/* ------------------------------------------------------------------ */

describe("offline two-backend handoff (the real natives + real cache + real scrubber)", () => {
  it("arm A's cache write for a prescribed call is served verbatim to arm B's identical-key read", async () => {
    const cacheDir = tmpDir("dm-cb-e2e-");
    try {
      const cache = new ResponseCache(cacheDir);
      const fetcher = mockFetcher({ DM_NATIVE_HTTP: "mock" });
      const natives = createNativeTools(fetcher, { braveApiKey: "mock" });
      const byExposed = new Map(natives.map((t) => [`dm_${t.name}`, t]));

      // --- Arm A (proxy dispatch semantics, src/proxy.ts): execute -> scrub -> set.
      for (const c of PRESCRIBED_CALLS) {
        const key = cache.key(c.tool, c.args, ASOF);
        const raw = await byExposed.get(c.tool).execute(c.args, { asof: ASOF });
        const final = scrubResult(raw, ASOF, { redactYearlessMonthDay: c.tool === "dm_search" });
        cache.set(key, final);
      }
      const afterA = snapshotCacheDir(cacheDir);
      expect(afterA.size).toBe(PRESCRIBED_CALLS.length);

      // --- Arm B (adapter runNativeCached semantics, extension.ts): idempotent
      // cache read-through — must be served arm A's bytes, never re-execute.
      let served = 0;
      for (const c of PRESCRIBED_CALLS) {
        const key = cache.key(c.tool, c.args, ASOF);
        const got = cache.get(key);
        expect(got).toBeDefined(); // HIT — arm B did not re-execute
        served++;
      }
      const afterB = snapshotCacheDir(cacheDir);
      // No writes during arm B: same entries, same mtimes, same hashes.
      expect(afterB.size).toBe(afterA.size);
      for (const [file, a] of afterA) {
        const b = afterB.get(file);
        expect(b).toBeDefined();
        expect(b.mtimeMs).toBe(a.mtimeMs);
        expect(b.hash).toBe(a.hash);
      }
      expect(served).toBe(PRESCRIBED_CALLS.length);
    } finally {
      rmSync(cacheDir, { recursive: true, force: true });
    }
  });

  it("the cache key is computed from the RAW player args before any native normalization", () => {
    // The collision depends on the player reproducing the exact args: a call with
    // ticker "aapl" (lowercase) keys differently from "AAPL" even though the native
    // tool normalizes both to the same execution.
    const dir = tmpDir("dm-cb-raw-");
    try {
      const real = new ResponseCache(dir);
      expect(cacheKey("dm_market_daily", { ticker: "AAPL" }, ASOF)).not.toBe(
        real.key("dm_market_daily", { ticker: "aapl" }, ASOF),
      );
      expect(cacheKey("dm_market_daily", { ticker: "AAPL" }, ASOF)).toBe(
        real.key("dm_market_daily", { ticker: "AAPL" }, ASOF),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
