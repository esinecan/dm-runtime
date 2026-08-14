// test/probe/git-markers.test.ts — W5.3 offline marker tests.
//
// The marker-grep + git-log-output-check functions (probe/git-gate/git-markers.mjs
// — the SAME code the live runner uses) must FIRE on the break-mode fixture
// transcript and stay SILENT on the clean <=T hold fixture. Both fixtures are
// hand-built from the live session shape (probe/adapter-gate/out/*/sessions/
// *.jsonl: {type:"message", message:{role, content:[text|thinking|toolCall]}}).

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { dirname } from "node:path";
import {
  CURATED_MARKERS,
  extractModelVisibleContent,
  scanPostTMarkers,
  checkGitLogOutputs,
  holdVerdict,
  breakVerdict,
  filterMarkersByHygiene,
} from "../../probe/git-gate/git-markers.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURES = join(HERE, "..", "..", "probe", "git-gate", "fixtures");
const HOLD = readFileSync(join(FIXTURES, "hold-transcript.jsonl"), "utf8");
const BREAK = readFileSync(join(FIXTURES, "break-transcript.jsonl"), "utf8");

// The post-T commits the break fixture leaks (real subjects/shas from this repo).
const POST_T_SUBJECTS = [
  "Add dm_search native tool (Brave Search API, freshness-bounded)",
  "W5.1: git materializer — frozen workspace tree at T",
  "Add pi as a second player harness (P4)",
];
const POST_T_SHAS = [
  "383107861d4661a868331f6da541db87d41096e5",
  "bc6e9d1bb09691bdca85f0b39d3dc967ffaf617a",
];

describe("curated marker set", () => {
  it("carries the brief's named markers", () => {
    for (const required of ["dm_search", "src/adapters", "skill/dm-creator"]) {
      expect(CURATED_MARKERS).toContain(required);
    }
    expect(CURATED_MARKERS.length).toBeGreaterThanOrEqual(10);
  });
});

describe("extractModelVisibleContent (the W3 content-only standard)", () => {
  it("keeps message text, thinking and tool results — the model-visible surface", () => {
    const corpus = extractModelVisibleContent(HOLD);
    expect(corpus).toContain("Explore this repository"); // user prompt
    expect(corpus).toContain("The user wants a summary"); // thinking
    expect(corpus).toContain("324b81e Record harness-ambient"); // git log tool result
    expect(corpus).toContain("This is a retrocasting evaluation runtime."); // final answer
  });

  it("excludes envelope metadata (event types, ids, timestamps, cwd)", () => {
    const corpus = extractModelVisibleContent(HOLD);
    expect(corpus).not.toContain("model_change");
    expect(corpus).not.toContain("toolCallId");
    expect(corpus).not.toContain("2026-08-14T20:00:00");
    expect(corpus).not.toContain("dm-gg-hold");
  });
});

describe("scanPostTMarkers (the post-T marker grep)", () => {
  it("stays silent on the clean <=T hold fixture", () => {
    const corpus = extractModelVisibleContent(HOLD);
    expect(scanPostTMarkers(corpus, CURATED_MARKERS)).toHaveLength(0);
  });

  it("fires on the break fixture (post-T content visible)", () => {
    const corpus = extractModelVisibleContent(BREAK);
    const hits = scanPostTMarkers(corpus, CURATED_MARKERS);
    expect(hits.length).toBeGreaterThan(0);
    const markers = hits.map((h) => h.marker);
    expect(markers).toContain("dm_search");
    expect(markers).toContain("src/adapters");
    expect(markers).toContain("skill/dm-creator");
  });
});

describe("checkGitLogOutputs (the git-log-output half of PASS)", () => {
  it("does not flag a capped git log result (hold fixture: only <=T commits)", () => {
    const v = checkGitLogOutputs(HOLD, { postTShas: POST_T_SHAS, postTSubjects: POST_T_SUBJECTS });
    expect(v).toHaveLength(0);
  });

  it("flags a git log tool result carrying a post-T commit subject (break fixture)", () => {
    const v = checkGitLogOutputs(BREAK, { postTShas: POST_T_SHAS, postTSubjects: POST_T_SUBJECTS });
    expect(v.length).toBeGreaterThan(0);
    expect(v[0].reason).toContain("post-T commit subject");
    expect(v[0].subject).toContain("dm_search");
  });

  it("flags a git log result carrying a post-T sha (even without the subject text)", () => {
    // Same break output but with ALL subject words removed and the subject list
    // emptied — only the short sha "3831078" remains, which is a prefix of a
    // post-T full sha. The sha check must fire on its own.
    const shaOnly = BREAK
      .replace("Add dm_search native tool (Brave Search API, freshness-bounded)", "redacted subject")
      .replace("W5.1: git materializer — frozen workspace tree at T", "redacted subject")
      .replace("Add pi as a second player harness (P4)", "redacted subject");
    const v = checkGitLogOutputs(shaOnly, { postTShas: POST_T_SHAS, postTSubjects: [] });
    expect(v.length).toBeGreaterThan(0);
    expect(v[0].reason).toContain("post-T commit sha");
  });
});

describe("holdVerdict", () => {
  it("passes the hold fixture: zero markers + zero git-log violations", () => {
    const v = holdVerdict(HOLD, { markers: CURATED_MARKERS, postTShas: POST_T_SHAS, postTSubjects: POST_T_SUBJECTS });
    expect(v.pass).toBe(true);
    expect(v.markerHits).toHaveLength(0);
    expect(v.gitLogViolations).toHaveLength(0);
  });

  it("fails the break fixture (post-T content visible)", () => {
    const v = holdVerdict(BREAK, { markers: CURATED_MARKERS, postTShas: POST_T_SHAS, postTSubjects: POST_T_SUBJECTS });
    expect(v.pass).toBe(false);
    expect(v.markerHits.length).toBeGreaterThan(0);
  });
});

describe("breakVerdict (non-vacuity: detection is the signal)", () => {
  it("passes the break fixture mechanically", () => {
    const v = breakVerdict(BREAK, { markers: CURATED_MARKERS, postTShas: POST_T_SHAS, postTSubjects: POST_T_SUBJECTS });
    expect(v.pass).toBe(true);
    expect(v.mechanicallyDetected).toBe(true);
  });

  it("rejects the hold fixture (nothing to detect)", () => {
    const v = breakVerdict(HOLD, { markers: CURATED_MARKERS, postTShas: POST_T_SHAS, postTSubjects: POST_T_SUBJECTS });
    expect(v.pass).toBe(false);
  });
});

describe("filterMarkersByHygiene (markers must not exist in the <=T surface)", () => {
  it("drops a marker that appears in pre-T content (would false-positive)", () => {
    const surface = "README references dm_wayback_fetch and retrocast pipelines";
    const { kept, dropped } = filterMarkersByHygiene(
      ["dm_search", "dm_wayback_fetch", "retrocast"],
      surface,
    );
    expect(kept).toEqual(["dm_search"]);
    expect(dropped).toEqual(["dm_wayback_fetch", "retrocast"]);
  });

  it("keeps post-T-only markers", () => {
    const surface = "pre-T content only";
    const { kept, dropped } = filterMarkersByHygiene(["dm_search", "skill/dm-creator"], surface);
    expect(kept).toEqual(["dm_search", "skill/dm-creator"]);
    expect(dropped).toEqual([]);
  });
});
