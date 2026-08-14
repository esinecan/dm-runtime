import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { rewriteWorkspaceTimestamps } from "../../src/adapters/pi/timestamps.js";
import { REDACTION, scrubText } from "../../src/scrub.js";
import { ConfigError, validateTiermap } from "../../src/config.js";

const ASOF = "2026-06-03";
const T_DAY = 20_260_603; // YYYYMMDD of ASOF

/** Month-day of an `ls`-form stamp in a line, read in T's year (YYYYMMDD). */
function lsMonthDay(line: string): number {
  const m = /([A-Z][a-z]{2}) {1,2}\d{1,2}/.exec(line);
  if (m === null) throw new Error(`no ls month-day in: ${line}`);
  const months: Record<string, number> = {
    jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
    jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12,
  };
  const month = months[(m[1] ?? "").toLowerCase()];
  if (month === undefined) throw new Error(`bad month: ${m[1]}`);
  const day = Number(/([A-Z][a-z]{2}) {1,2}(\d{1,2})/.exec(line)?.[2]);
  return 2026 * 10_000 + month * 100 + day;
}

const lsRow = (mtime: string, name = "notes.txt"): string =>
  `-rw-r--r-- 1 user group  1234 ${mtime} ${name}`;

describe("rewriteWorkspaceTimestamps (W4.1 clock-oracle close)", () => {
  it("rewrites a post-T `ls -l` mtime to a plausible ≤T stamp, structure preserved", () => {
    const out = rewriteWorkspaceTimestamps(lsRow("Aug 14 10:30"), ASOF);
    expect(out).not.toContain("Aug 14");
    expect(out).not.toContain(REDACTION);
    // Still parses as an ls row: permission token + fields + date + name.
    expect(out).toMatch(
      /^-rw-r--r-- 1 user group  1234 [A-Z][a-z]{2} {1,2}\d{1,2} \d{2}:\d{2} notes\.txt$/,
    );
    expect(lsMonthDay(out)).toBeLessThanOrEqual(T_DAY);
  });

  it("is deterministic across calls; different filenames get different plausible stamps", () => {
    const a1 = rewriteWorkspaceTimestamps(lsRow("Aug 14 10:30", "notes.txt"), ASOF);
    const a2 = rewriteWorkspaceTimestamps(lsRow("Aug 14 10:30", "notes.txt"), ASOF);
    expect(a1).toBe(a2);
    const b = rewriteWorkspaceTimestamps(lsRow("Aug 14 10:30", "todo.md"), ASOF);
    expect(b).not.toBe(a1);
    expect(lsMonthDay(b)).toBeLessThanOrEqual(T_DAY);
  });

  it("rewrites the `ls --time-style=iso` form and keeps any seconds tail", () => {
    const out = rewriteWorkspaceTimestamps(lsRow("2026-08-14 10:30"), ASOF);
    expect(out).not.toContain("2026-08-14");
    expect(out).toMatch(/ 2026-06-0[1-3] \d{2}:\d{2} notes\.txt$/);
    const full = rewriteWorkspaceTimestamps(
      lsRow("2026-08-14 10:30:12.123456789 +0200"),
      ASOF,
    );
    expect(full).toMatch(/ 2026-06-0[1-3] \d{2}:\d{2}:12\.123456789 \+0200 notes\.txt$/);
  });

  it("rewrites the real git-bash `--time-style=iso` shapes (MM-DD recent, YYYY-MM-DD old)", () => {
    // GNU ls `--time-style=iso` on the gate lane renders recent stamps as
    // MM-DD HH:MM (year-less) and old stamps as YYYY-MM-DD with two spaces
    // before the name — verified against git-bash, both must be closed.
    const recent = lsRow("08-14 19:30");
    const outRecent = rewriteWorkspaceTimestamps(recent, ASOF);
    expect(outRecent).not.toContain("08-14");
    expect(outRecent).toMatch(/ \d{2}-\d{2} \d{2}:\d{2} notes\.txt$/);
    const old = "-rw-r--r-- 1 user group  0 2026-08-03  old.txt";
    const outOld = rewriteWorkspaceTimestamps(old, ASOF);
    expect(outOld).not.toContain("2026-08-03");
    expect(outOld).toMatch(/ 2026-06-0[1-3] {2}old\.txt$/);
    // Pre-T numeric/old-iso stamps stay authentic.
    expect(rewriteWorkspaceTimestamps(lsRow("05-20 10:30"), ASOF)).toBe(lsRow("05-20 10:30"));
    expect(rewriteWorkspaceTimestamps("-rw-r--r-- 1 user group  0 2025-08-03  old.txt", ASOF))
      .toBe("-rw-r--r-- 1 user group  0 2025-08-03  old.txt");
  });

  it("rewrites the old (year-shown) form when post-T, leaves pre-T years untouched", () => {
    const post = rewriteWorkspaceTimestamps(lsRow("Aug 14  2026"), ASOF);
    expect(post).not.toContain("Aug 14");
    expect(post).toMatch(/[A-Z][a-z]{2} {1,2}\d{1,2} {2}2026 notes\.txt$/);
    const pre = lsRow("Aug  3  2025");
    expect(rewriteWorkspaceTimestamps(pre, ASOF)).toBe(pre);
  });

  it("passes pre-T stamps through byte-identical (authentic history stays authentic)", () => {
    const recent = lsRow("May 20 10:30");
    const iso = lsRow("2026-05-20 10:30");
    expect(rewriteWorkspaceTimestamps(recent, ASOF)).toBe(recent);
    expect(rewriteWorkspaceTimestamps(iso, ASOF)).toBe(iso);
  });

  it("rewrites `stat` Modify/Change lines post-T, zeroes seconds, keeps the timezone", () => {
    const statText = [
      "  File: notes.txt",
      "  Size: 1234            Blocks: 8          IO Block: 4096   regular file",
      "Access: 2026-08-14 10:30:12.123456789 +0200",
      "Modify: 2026-08-14 10:30:12.123456789 +0200",
      "Change: 2026-08-14 10:30:12.123456789 +0200",
      " Birth: 2026-05-20 09:00:00.000000000 +0200",
    ].join("\n");
    const out = rewriteWorkspaceTimestamps(statText, ASOF);
    const lines = out.split("\n");
    // A freshly written file has atime = mtime = ctime: all post-T labels
    // resolve to the SAME deterministic stamp (uniformity is the plausible
    // shape — per-label variance would read as clock skew).
    expect(lines[2]).toMatch(/^Access: 2026-06-0[1-3] \d{2}:\d{2}:00 \+0200$/);
    expect(lines[3]).toBe(lines[2].replace(/^Access/, "Modify"));
    expect(lines[4]).toBe(lines[2].replace(/^Access/, "Change"));
    // Pre-T Birth untouched, including its leading alignment space.
    expect(lines[5]).toBe(" Birth: 2026-05-20 09:00:00.000000000 +0200");
    expect(out).not.toContain("2026-08-14");
    // Deterministic: repeated stat of the same file renders identical bytes.
    expect(rewriteWorkspaceTimestamps(statText, ASOF)).toBe(out);
    // Cross-tool consistency: `ls -l` of the same file shows the SAME day and
    // HH:MM that stat's Modify does (one mtime per file, however it is asked).
    const lsOut = rewriteWorkspaceTimestamps(lsRow("Aug 14 10:30", "notes.txt"), ASOF);
    const lsStamp = /([A-Z][a-z]{2}) {1,2}(\d{1,2}) (\d{2}:\d{2})/.exec(lsOut);
    const modifyStamp = /Modify: (\d{4}-\d{2}-\d{2}) (\d{2}:\d{2})/.exec(lines[3]);
    expect(lsStamp).not.toBeNull();
    expect(modifyStamp).not.toBeNull();
    const months: Record<string, string> = {
      jan: "01", feb: "02", mar: "03", apr: "04", may: "05", jun: "06",
      jul: "07", aug: "08", sep: "09", oct: "10", nov: "11", dec: "12",
    };
    const lsIso = `2026-${months[(lsStamp?.[1] ?? "").toLowerCase()]}-${String(Number(lsStamp?.[2] ?? 0)).padStart(2, "0")}`;
    expect(lsIso).toBe(modifyStamp?.[1]);
    expect(lsStamp?.[3]).toBe(modifyStamp?.[2]);
  });

  it("rewrites PowerShell Get-ChildItem rows (de-DE and en-US locales)", () => {
    const de = "-a----         14.08.2026     10:30           1234 notes.txt";
    const outDe = rewriteWorkspaceTimestamps(de, ASOF);
    expect(outDe).not.toContain("14.08.2026");
    expect(outDe).toMatch(/^\S+ +\d{2}\.06\.2026 \d{2}:\d{2} +1234 notes\.txt$/);
    const us = "-a----         08/14/2026  10:30 AM           1234 notes.txt";
    const outUs = rewriteWorkspaceTimestamps(us, ASOF);
    expect(outUs).not.toContain("08/14/2026");
    expect(outUs).toMatch(/^\S+ +\d{1,2}\/\d{1,2}\/2026 \d{2}:\d{2} (AM|PM) +1234 notes\.txt$/);
  });

  it("rewrites a bare ISO stamp on a listing-shaped line, not prose with a trailing phrase", () => {
    const listing = "2026-08-14 10:30 notes.txt";
    const out = rewriteWorkspaceTimestamps(listing, ASOF);
    expect(out).toMatch(/^2026-06-0[1-3] \d{2}:\d{2} notes\.txt$/);
    expect(out).not.toContain("2026-08-14");
    const prose = "2026-08-14 10:30 we shipped the build";
    expect(rewriteWorkspaceTimestamps(prose, ASOF)).toBe(prose);
  });

  it("rewrites scripting-probe label lines (python os.stat shape) with the same stamp as stat", () => {
    const probe = [
      "access 2026-08-14 19:38:52.994774",
      "modify 2026-08-14 19:38:52.973736",
      "change 2026-08-14 19:38:52.973736",
    ].join("\n");
    const out = rewriteWorkspaceTimestamps(probe, ASOF);
    expect(out).not.toContain("2026-08-14");
    const lines = out.split("\n");
    expect(lines[0]).toMatch(/^access 2026-06-0[1-3] \d{2}:\d{2}:00$/);
    expect(lines[1]).toMatch(/^modify 2026-06-0[1-3] \d{2}:\d{2}:00$/);
    expect(lines[2]).toMatch(/^change 2026-06-0[1-3] \d{2}:\d{2}:00$/);
    // Deterministic, and pre-T probe lines untouched.
    expect(rewriteWorkspaceTimestamps(probe, ASOF)).toBe(out);
    expect(rewriteWorkspaceTimestamps("modify 2026-05-20 09:00:00.100000", ASOF))
      .toBe("modify 2026-05-20 09:00:00.100000");
  });

  it("rewrites find -printf asctime stamps (atime=/mtime=/ctime=) and python ctime: prints", () => {
    const line =
      "probe.txt  atime=Fri Aug 14 19:42:28.4182433000 2026  mtime=Fri Aug 14 19:42:25.2400550000 2026  ctime=Fri Aug 14 19:42:25.2400550000 2026";
    const out = rewriteWorkspaceTimestamps(line, ASOF);
    expect(out).not.toContain("Aug 14");
    expect(out).not.toContain("19:42");
    // All three labels rewritten to the SAME stamp, with the correct weekday
    // for the new date (a wrong weekday would be a clock-skew tell).
    const stamp = /atime=([A-Z][a-z]{2} [A-Z][a-z]{2} {1,2}\d{1,2} \d{2}:\d{2}:00 \d{4})/.exec(out);
    expect(stamp).not.toBeNull();
    expect(out).toContain(`mtime=${stamp?.[1]}`);
    expect(out).toContain(`ctime=${stamp?.[1]}`);
    const wd = /^([A-Z][a-z]{2}) /.exec(stamp?.[1] ?? "")?.[1] ?? "";
    const day = Number(/([A-Z][a-z]{2}) {1,2}(\d{1,2})/.exec(stamp?.[1] ?? "")?.[2] ?? NaN);
    const realWd = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][
      new Date(Date.UTC(2026, 5, day)).getUTCDay()
    ];
    expect(wd).toBe(realWd);
    // Deterministic.
    expect(rewriteWorkspaceTimestamps(line, ASOF)).toBe(out);
    // Pre-T asctime stamps pass through byte-identical (fraction included).
    const pre = "old.txt  mtime=Fri May 20 09:00:00.123456 2026";
    expect(rewriteWorkspaceTimestamps(pre, ASOF)).toBe(pre);
    // python time.ctime() label-with-colon shape.
    const py = "ctime: Fri Aug 14 19:42:28 2026";
    const outPy = rewriteWorkspaceTimestamps(py, ASOF);
    expect(outPy).toMatch(/^ctime: [A-Z][a-z]{2} [A-Z][a-z]{2} {1,2}\d{1,2} \d{2}:\d{2}:00 \d{4}$/);
    expect(outPy).not.toContain("Aug 14");
  });

  it("mixed content: listing line rewritten, post-T prose date left for the scrub", () => {
    const text = [
      lsRow("Aug 14 10:30"),
      "The report, dated 2026-08-14, covered the quarter.",
    ].join("\n");
    const rewritten = rewriteWorkspaceTimestamps(text, ASOF);
    const lines = rewritten.split("\n");
    expect(lines[0]).not.toContain("Aug 14");
    expect(lines[1]).toContain("2026-08-14"); // this module never touches it
    const scrubbed = scrubText(rewritten, ASOF);
    expect(scrubbed.split("\n")[1]).toContain(REDACTION);
    expect(scrubbed.split("\n")[1]).not.toContain("2026-08-14");
  });

  it("CRLF line endings are preserved", () => {
    const line = `${lsRow("Aug 14 10:30")}\r\n`;
    const out = rewriteWorkspaceTimestamps(line, ASOF);
    expect(out.endsWith("\r\n")).toBe(true);
    expect(out).not.toContain("Aug 14");
  });

  it("invalid asof never rewrites (fail-open; the caller validates asof at load)", () => {
    const line = lsRow("Aug 14 10:30");
    expect(rewriteWorkspaceTimestamps(line, "not-a-date")).toBe(line);
  });

  it("closes the live git-bash capture: real ls -l / stat / iso output rewritten, prose untouched", () => {
    // Captured verbatim from the gate lane's git-bash (real date 2026-08-14,
    // T = 2026-06-03): the player's own stat of a just-written file.
    const statText = [
      "  File: notes.txt",
      "  Size: 0        \tBlocks: 0          IO Block: 65536  regular empty file",
      "Access: (0644/-rw-r--r--)  Uid: (197609/   yepis)   Gid: (197609/ UNKNOWN)",
      "Access: 2026-08-14 19:30:13.350085800 +0200",
      "Modify: 2026-08-14 19:30:13.350085800 +0200",
      "Change: 2026-08-14 19:30:13.346771000 +0200",
      " Birth: 2026-08-14 19:30:13.346771000 +0200",
    ].join("\n");
    const outStat = rewriteWorkspaceTimestamps(statText, ASOF);
    expect(outStat).not.toContain("2026-08-14");
    expect(outStat).toMatch(/^Access: 2026-06-0[1-3] \d{2}:\d{2}:00 \+0200$/m);
    expect(outStat).toMatch(/^ Birth: 2026-06-0[1-3] \d{2}:\d{2}:00 \+0200$/m);

    const lsText = [
      "total 0",
      "-rw-r--r-- 1 yepis 197609 0 Aug 14 19:30 notes.txt",
      "drwxr-xr-x 1 yepis 197609 0 Aug 14 19:30 sub",
      "-rw-r--r-- 1 yepis 197609 0 2026-08-14 19:30 todo.md",
      "a prose line dated 2026-08-14 stays for the scrub",
    ].join("\n");
    const outLs = rewriteWorkspaceTimestamps(lsText, ASOF);
    expect(outLs.split("\n")[1]).not.toContain("Aug 14");
    expect(outLs.split("\n")[2]).not.toContain("Aug 14");
    expect(outLs.split("\n")[3]).not.toContain("2026-08-14");
    expect(outLs.split("\n")[1]).toMatch(/^[-rw][rwxsStT-]{9}[ \t]+\d+[ \t]+\S+[ \t]+\S+[ \t]+\d+[ \t]+[A-Z][a-z]{2}[ \t]{1,2}\d{1,2}[ \t]+\d{2}:\d{2}[ \t]+notes\.txt$/);
    // "total 0" header and prose stay untouched.
    expect(outLs.split("\n")[0]).toBe("total 0");
    expect(outLs.split("\n")[4]).toBe("a prose line dated 2026-08-14 stays for the scrub");
  });
});

describe("config: workspaceTool flag (W4.1)", () => {
  it("accepted on passthrough strategies", () => {
    const tm = validateTiermap({
      bash: { tier: 0, strategy: "passthrough", idempotency: "non_idem_local", workspaceTool: true },
    });
    expect(tm["bash"]?.workspaceTool).toBe(true);
  });

  it("rejected on non-passthrough strategies (cross-field rule, fail-closed at load)", () => {
    expect(() =>
      validateTiermap({ bash: { tier: 0, strategy: "requery", workspaceTool: true } }),
    ).toThrow(ConfigError);
    expect(() =>
      validateTiermap({ dm_search: { tier: "1b", strategy: "native", workspaceTool: true } }),
    ).toThrow(ConfigError);
    expect(() =>
      validateTiermap({ webfetch: { tier: 2, strategy: "resource", workspaceTool: true } }),
    ).toThrow(ConfigError);
  });

  it("rejected when present but not a boolean", () => {
    expect(() =>
      validateTiermap({ bash: { tier: 0, strategy: "passthrough", workspaceTool: "yes" } }),
    ).toThrow(ConfigError);
  });

  it("the shipped pi-pilot tiermap validates with the workspace tools flagged", () => {
    const raw = JSON.parse(
      readFileSync(join("config", "pi-pilot", "tiermap.json"), "utf8"),
    ) as Record<string, unknown>;
    const tm = validateTiermap(raw);
    for (const name of ["bash", "read", "ls", "grep", "find", "write", "edit"]) {
      expect(tm[name]?.workspaceTool).toBe(true);
    }
    // Non-workspace tools stay unflagged.
    expect(tm["websearch"]?.workspaceTool).toBeUndefined();
    expect(tm["dm_search"]?.workspaceTool).toBeUndefined();
  });
});
