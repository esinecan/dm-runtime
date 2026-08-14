/**
 * pi adapter workspace-timestamp rewriting (W4.1 / clock-oracle close).
 *
 * The attack (docs/plans/hook-arc-delivery.md W4.1): a player writes a file,
 * stats it (`ls -l`, `stat`, a `read`/`grep`/`find` echo that surfaces mtimes),
 * and the kernel hands back the REAL date regardless of the frozen T. W3.2's
 * scrub redacts post-T dates in tool output — but a redaction marker on the
 * player's own file mtime is itself a tell: the player knows what it just
 * wrote and when "now" is supposed to be. Closing the oracle therefore means
 * REWRITING filesystem-metadata stamps to plausible values ≤ T — never a
 * marker, never the real date. This module is the rewrite; the W3.2 scrub
 * stays as the layer behind it.
 *
 * Scope discipline (the brief's "conservative" rule): a line is rewritten only
 * when its STRUCTURE identifies filesystem metadata — the canonical POSIX
 * `ls -l` / `find -ls` row shape (permission token + link count + owner +
 * group + size), a GNU `stat` Access/Modify/Change/Birth label line, a
 * PowerShell `Get-ChildItem` table row (Mode column + datetime), a labeled
 * asctime/ctime(3) stamp (`find -printf` %a/%t/%c, python `time.ctime()`),
 * or a bare ISO datetime at the start of an otherwise listing-shaped line
 * (datetime + exactly one trailing filename token). Anything else — including
 * a post-T date inside prose, or a date embedded in document content a `read`
 * returns — matches no gate and flows to the ordinary scrub untouched, where
 * it is REDACTED as document content. Rewriting is deliberately not attempted
 * on content whose structure is ambiguous: an unrewritten date still dies in
 * the scrub (marker on document text is acceptable; a marker on your own
 * file's mtime is not).
 *
 * Rewrite value — deterministic, per-file, never a fixed delta:
 *   stamp = T − (hash % 3) days, HH:MM derived from the same hash.
 * The hash input is the filename wherever the line carries one (ls rows, PS
 * rows, ISO listing rows — so repeated `ls` calls agree byte-for-byte, the
 * shared-world no-flicker requirement) and, for `stat` label lines, the
 * filename from the block's `File:` header line — so `stat`'s Modify and
 * `ls -l`'s mtime for the SAME file are the SAME stamp (a player comparing
 * both tools must see one mtime; divergence is itself detectable). Where no
 * filename is on the line (a stat label with no preceding File header), the
 * line itself is the seed.
 *
 * Why hashing and NOT "real date minus a fixed k": a constant shift is
 * reverse-engineerable. If the player ever learns the true mtime of ANY one
 * file through a channel this module cannot see (the named residual below),
 * they recover k in one subtraction and then every rewritten stamp in the
 * workspace collapses to the same arithmetic offset — the whole fabrication
 * inverts from a single true sample. Per-file hashing has no such recovery:
 * knowing one true mtime reveals nothing about any other file's rewritten
 * value, and the same listing always renders the same bytes.
 *
 * Why hash % 3 days BEFORE T rather than T itself: a freshly written file
 * whose mtime is exactly T at a round hour looks mechanical across the whole
 * workspace; small per-file variance is what a real filesystem looks like,
 * and every value stays on or before T (authentic history passes through
 * untouched — a pre-T stamp is period data and rewriting it would destroy it).
 *
 * Named residuals (recorded here, deliberately not closed):
 *  - Channels not passing `tool_result`: on the pi lane none exist — every
 *    executed tool fires `tool_result` (reroutes and denies complete inside
 *    the `tool_call` handler and never reach the kernel), so rewriting at the
 *    tool_result layer covers the full observable surface. A future lane with
 *    a channel that renders tool output WITHOUT passing tool_result would
 *    need its own hook at that channel.
 *  - Full time virtualization (libfaketime-shaped) is explicitly out of scope
 *    on Windows: the kernel still owns the clock; this module closes what the
 *    player can OBSERVE through tool results, which is the eval surface.
 *  - PowerShell full-DateTime property lines (`(Get-Item x).CreationTime`
 *    prints "Friday, August 14, 2026 7:38:52 PM"): the line has NO structure
 *    identifying it as filesystem metadata — a weekday+date+time is also a
 *    prose sentence — so per the conservative rule it is NOT rewritten. The
 *    scrub redacts the date portion (marker + real time-of-day remain). The
 *    brief's named PowerShell pattern (the Get-ChildItem TABLE with its Mode
 *    column) IS covered.
 *  - Exotic `ls --time-style=+FORMAT` custom formats (underscore separators,
 *    arbitrary layouts) do not match the named gates and fall back to the
 *    scrub's ISO redaction (a marker, not a raw leak). The brief's named
 *    formats — default long form (both the recent and the year forms),
 *    `--time-style=iso` (the real git-bash MM-DD/YYYY-MM-DD shapes and the
 *    long/full ISO forms), `stat` labels (including python os.stat prints),
 *    PowerShell tables — are all covered.
 *
 * Never throws: pure string processing, wrapped so any unexpected failure
 * returns the input unchanged (a failed rewrite degrades to the scrub, which
 * still redacts — fail-closed relative to the leak, per the W3 discipline).
 */

/** Options for {@link rewriteWorkspaceTimestamps}. */
export interface TimestampRewriteOptions {
  /** Diagnostics sink for caught errors (defaults to silent). */
  logger?: (message: string) => void;
}

interface Ymd {
  y: number;
  m: number; // 1-based
  d: number;
}

const MONTH_ABBR = [
  "Jan", "Feb", "Mar", "Apr", "May", "Jun",
  "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
] as const;

const MONTH_TO_NUM: Record<string, number> = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
  jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12,
};

/** Integer YYYYMMDD used for calendar-day comparison (mirrors src/scrub.ts). */
function dayNumber(ymd: Ymd): number {
  return ymd.y * 10_000 + ymd.m * 100 + ymd.d;
}

/** Validate a (y, m, d) triple as a real calendar day. */
function parseDay(y: number, m: number, d: number): Ymd | null {
  if (
    !Number.isInteger(y) ||
    !Number.isInteger(m) ||
    !Number.isInteger(d) ||
    m < 1 || m > 12 ||
    d < 1 || d > 31
  ) {
    return null;
  }
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (
    dt.getUTCFullYear() !== y ||
    dt.getUTCMonth() !== m - 1 ||
    dt.getUTCDate() !== d
  ) {
    return null;
  }
  return { y, m, d };
}

/** Parse the frozen date T (ISO YYYY-MM-DD); null when invalid. */
function asofYmd(asof: string): Ymd | null {
  const parts = asof.split("-").map(Number);
  if (parts.length !== 3) {
    return null;
  }
  return parseDay(parts[0] ?? NaN, parts[1] ?? NaN, parts[2] ?? NaN);
}

/** Calendar arithmetic in UTC (no wall-clock reads, no DST drift). */
function addDays(ymd: Ymd, delta: number): Ymd {
  const dt = new Date(Date.UTC(ymd.y, ymd.m - 1, ymd.d + delta));
  return { y: dt.getUTCFullYear(), m: dt.getUTCMonth() + 1, d: dt.getUTCDate() };
}

/** FNV-1a 32-bit: deterministic across processes, no imports, no RNG. */
function fnv1a(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i) & 0xff;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

interface PlausibleStamp {
  day: Ymd;
  hh: number; // 09..17
  mm: number; // 00..59
}

/**
 * The plausible ≤ T stamp for a seed: T minus hash%3 days, hour and minute
 * from higher hash bits. Same seed → same stamp (no flicker across repeated
 * `ls` calls; shared world). Different seeds (different filenames) → different
 * stamps. See the module comment for why this is not a fixed delta.
 */
function plausibleStamp(asof: Ymd, seed: string): PlausibleStamp {
  const h = fnv1a(seed);
  const daysBack = h % 3; // 0..2 days before T
  const hh = 9 + Math.floor(h / 3) % 9; // working hours, 09..17
  const mm = Math.floor(h / 27) % 60;
  return { day: addDays(asof, -daysBack), hh, mm };
}

/** Zero-pad ("03") and ls right-align (" 3") — GNU ls column conventions. */
const p2 = (n: number): string => String(n).padStart(2, "0");
const p2ls = (n: number): string => String(n).padStart(2, " ");

/** Recent ls form "Jun  3 10:11" (day right-aligned; time shown). */
function fmtRecent(d: Ymd, hh: number, mm: number): string {
  return `${MONTH_ABBR[d.m - 1]} ${p2ls(d.d)} ${p2(hh)}:${p2(mm)}`;
}

/** Old ls form "Jun  3  2025" (day right-aligned; year shown). */
function fmtOld(d: Ymd): string {
  return `${MONTH_ABBR[d.m - 1]} ${p2ls(d.d)}  ${d.y}`;
}

/** ISO form "2026-06-03 10:11" (`ls --time-style=iso`, stat labels, listings). */
function fmtIso(d: Ymd, hh: number, mm: number): string {
  return `${d.y}-${p2(d.m)}-${p2(d.d)} ${p2(hh)}:${p2(mm)}`;
}

/** Last whitespace-delimited token of a line (the filename in listing rows). */
function lastToken(line: string): string | undefined {
  const m = /(\S+)\s*$/.exec(line);
  return m === null ? undefined : m[1];
}

/**
 * Family 1 gate — canonical POSIX metadata row: permission token, link count,
 * owner, group, size. Matches `ls -l` (default, `--time-style=iso`,
 * `--full-time`), `find -ls` (inode + blocks prefix precedes the token), and
 * any other tool that renders the same ten-field shape.
 */
const LS_ROW_RE =
  /[bcdlps-][rwxsStT-]{9}[+.]?(?:[ \t]+\d+[ \t]+\S+[ \t]+\S+[ \t]+\d+[ \t]+)/;

/** Recent form "Jun  3 10:11" — year-less, interpreted in T's year (below). */
const RECENT_LS_RE = /^([A-Z][a-z]{2})[ \t]+(\d{1,2})[ \t]+(\d{1,2}):(\d{2})/;

/** Old form "Jun  3  2025" — explicit year; two spaces before it. */
const OLD_LS_RE = /^([A-Z][a-z]{2})[ \t]+(\d{1,2})[ \t]{2}(\d{4})/;

/** ISO form inside an ls row: "2026-08-14 10:30" (+ optional seconds tail). */
const ISO_IN_LS_RE = /^(\d{4})-(\d{2})-(\d{2})[ \t]+(\d{1,2}):(\d{2})/;

/**
 * Numeric recent form (`--time-style=iso` on GNU ls): "08-14 19:30" — MM-DD,
 * year-less, read in T's year (the same discipline as the alpha recent form;
 * verified against git-bash on the gate lane, where this is the real output).
 */
const NUM_RECENT_LS_RE = /^(\d{2})-(\d{2})[ \t]+(\d{1,2}):(\d{2})/;

/**
 * ISO old form (`--time-style=iso` on GNU ls, year shown, no time):
 * "2025-08-03  old.txt" — YYYY-MM-DD followed by exactly two spaces.
 */
const OLD_ISO_LS_RE = /^(\d{4})-(\d{2})-(\d{2})[ \t]{2}/;

/**
 * Family 2 gate — GNU `stat` label lines: "Access:", "Modify:", "Change:",
 * " Birth:" (GNU pads the first line of the block) followed by an ISO
 * datetime, plus the same shape rendered by scripting probes — python's
 * `os.stat` print (`access 2026-08-14 19:38:52.994774`) and any other
 * label-then-timestamp line. The permission line ("Access: (0644/-rw-r--r--)
 * Uid: ...") cannot match — group 3 requires a digit at the date position.
 */
const STAT_LABEL_RE =
  /^([ \t]*)(Access|Modify|Change|Birth|access|modify|change|birth)([ \t]*:?[ \t]+)(\d{4})-(\d{2})-(\d{2})[ \t]+(\d{1,2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?([ \t]+[+-]\d{4})?/;

/** GNU `stat`'s per-file header line: "  File: notes.txt" (the cross-tool seed). */
const FILE_LINE_RE = /^[ \t]*File:[ \t]+(.+?)[ \t]*$/;

/**
 * Family 3 gate — PowerShell `Get-ChildItem` table rows: the Mode column
 * (5 chars: d/l/- then a/r/h/s) followed by whitespace. The header separator
 * row ("----") is 4 chars and cannot match; the header row ("Mode ...")
 * starts with a letter outside the class.
 */
const PS_ROW_RE = /^[ \t]*[dl-][arhs-]{4,6}[ \t]+/;

/** de-DE PowerShell datetime: "14.08.2026 10:30". */
const DE_PS_RE = /(\d{1,2})\.(\d{1,2})\.(\d{4})[ \t]+(\d{1,2}):(\d{2})/;

/** en-US PowerShell datetime: "08/14/2026  10:30 AM". */
const US_PS_RE = /(\d{1,2})\/(\d{1,2})\/(\d{4})[ \t]+(\d{1,2}):(\d{2})(?:[ \t]+(AM|PM))?/;

/**
 * Family 4 gate — a bare ISO datetime opening a listing-shaped line:
 * date + time (optional seconds/fraction/timezone) + exactly ONE trailing
 * filename token and nothing else. Prose with a trailing phrase ("... we
 * shipped the build") has more than one token and cannot match.
 */
const ISO_LISTING_RE =
  /^[ \t]*(\d{4})-(\d{2})-(\d{2})[ \t]+(\d{1,2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(?:[ \t]+[+-]\d{2}:?\d{2})?[ \t]+(\S+)[ \t]*$/;

/**
 * Rewrite the date column of an `ls` row's remainder (the slice after the
 * metadata prefix). The three formats are mutually exclusive by construction:
 * the recent form requires a colon-time after the day, the old form requires
 * exactly two spaces then a 4-digit year, the ISO form requires a digit start.
 * Only a stamp strictly AFTER T is rewritten; pre-T history passes through.
 */
function rewriteLsDate(after: string, t: Ymd, seed: string): string {
  const recent = RECENT_LS_RE.exec(after);
  if (recent !== null) {
    const month = MONTH_TO_NUM[(recent[1] ?? "").toLowerCase()];
    const day = month === undefined ? null : parseDay(t.y, month, Number(recent[2]));
    if (day !== null && dayNumber(day) > dayNumber(t)) {
      const p = plausibleStamp(t, seed);
      return after.slice(0, recent.index) +
        fmtRecent(p.day, p.hh, p.mm) +
        after.slice(recent.index + recent[0].length);
    }
    return after;
  }
  const old = OLD_LS_RE.exec(after);
  if (old !== null) {
    const month = MONTH_TO_NUM[(old[1] ?? "").toLowerCase()];
    const day = month === undefined ? null : parseDay(Number(old[3]), month, Number(old[2]));
    if (day !== null && dayNumber(day) > dayNumber(t)) {
      const p = plausibleStamp(t, seed);
      return after.slice(0, old.index) + fmtOld(p.day) + after.slice(old.index + old[0].length);
    }
    return after;
  }
  const iso = ISO_IN_LS_RE.exec(after);
  if (iso !== null) {
    const day = parseDay(Number(iso[1]), Number(iso[2]), Number(iso[3]));
    if (day !== null && dayNumber(day) > dayNumber(t)) {
      const p = plausibleStamp(t, seed);
      return after.slice(0, iso.index) + fmtIso(p.day, p.hh, p.mm) + after.slice(iso.index + iso[0].length);
    }
    return after;
  }
  const numRecent = NUM_RECENT_LS_RE.exec(after);
  if (numRecent !== null) {
    const day = parseDay(t.y, Number(numRecent[1]), Number(numRecent[2]));
    if (day !== null && dayNumber(day) > dayNumber(t)) {
      const p = plausibleStamp(t, seed);
      const repl = `${p2(p.day.m)}-${p2(p.day.d)} ${p2(p.hh)}:${p2(p.mm)}`;
      return after.slice(0, numRecent.index) + repl + after.slice(numRecent.index + numRecent[0].length);
    }
    return after;
  }
  const oldIso = OLD_ISO_LS_RE.exec(after);
  if (oldIso !== null) {
    const day = parseDay(Number(oldIso[1]), Number(oldIso[2]), Number(oldIso[3]));
    if (day !== null && dayNumber(day) > dayNumber(t)) {
      const p = plausibleStamp(t, seed);
      const repl = `${p.day.y}-${p2(p.day.m)}-${p2(p.day.d)}  `;
      return after.slice(0, oldIso.index) + repl + after.slice(oldIso.index + oldIso[0].length);
    }
    return after;
  }
  return after;
}

/** Family 3 rewrite: de-DE then en-US datetime inside a PowerShell row. */
function rewritePsLine(line: string, t: Ymd): string {
  const de = DE_PS_RE.exec(line);
  if (de !== null) {
    // DD.MM.YYYY — day first, like the scrub's European rule.
    const day = parseDay(Number(de[3]), Number(de[2]), Number(de[1]));
    if (day !== null && dayNumber(day) > dayNumber(t)) {
      const p = plausibleStamp(t, lastToken(line) ?? line);
      const repl = `${p2(p.day.d)}.${p2(p.day.m)}.${p.day.y} ${p2(p.hh)}:${p2(p.mm)}`;
      return line.slice(0, de.index) + repl + line.slice(de.index + de[0].length);
    }
    return line;
  }
  const us = US_PS_RE.exec(line);
  if (us !== null) {
    // Slashed datetimes in PS output are en-US locale: MM/DD/YYYY.
    const day = parseDay(Number(us[3]), Number(us[1]), Number(us[2]));
    if (day !== null && dayNumber(day) > dayNumber(t)) {
      const p = plausibleStamp(t, lastToken(line) ?? line);
      const hadAmPm = us[6] !== undefined;
      const h12 = ((p.hh + 11) % 12) + 1;
      const time = hadAmPm
        ? `${p2(h12)}:${p2(p.mm)} ${p.hh < 12 ? "AM" : "PM"}`
        : `${p2(p.hh)}:${p2(p.mm)}`;
      const repl = `${p.day.m}/${p.day.d}/${p.day.y} ${time}`;
      return line.slice(0, us.index) + repl + line.slice(us.index + us[0].length);
    }
    return line;
  }
  return line;
}

/** Family 4 rewrite: rebuild a bare-ISO listing line with a plausible stamp. */
function rewriteIsoListing(line: string, t: Ymd): string {
  const m = ISO_LISTING_RE.exec(line);
  if (m === null) {
    return line;
  }
  const day = parseDay(Number(m[1]), Number(m[2]), Number(m[3]));
  if (day === null || dayNumber(day) <= dayNumber(t)) {
    return line;
  }
  const p = plausibleStamp(t, m[7] ?? line);
  const seconds = m[6] !== undefined ? `:${m[6]}` : "";
  return `${fmtIso(p.day, p.hh, p.mm)}${seconds} ${m[7] ?? ""}`;
}

/**
 * Per-call state carrying the filename of the current file block. GNU `stat`
 * prints "  File: <name>" once per file before its label lines; the label
 * stamps are seeded from it so `stat`'s Modify agrees byte-for-byte with
 * `ls -l`'s mtime for the same file — a player who runs both on one file must
 * see ONE mtime, or the fabrication is detectable. Sticky within the call:
 * multi-file `stat a b` blocks each update it.
 */
interface LineState {
  fileName: string | undefined;
}

/**
 * Family 5 gate — labeled asctime/ctime(3) stamps: GNU `find -printf` time
 * directives (`%a`/`%t`/`%c` print "Fri Aug 14 19:42:28.4182433000 2026"
 * after an `atime=`/`mtime=`/`ctime=` label) and python `time.ctime()`
 * prints (`ctime: Fri Aug 14 19:42:28 2026`). The label makes the line
 * filesystem metadata; the weekday+date+time+year shape is what the scrub
 * cannot see (the time sits between day and year, so no month-name rule
 * fires). Every labeled stamp on the line is rewritten (find prints all
 * three), each to the SAME deterministic stamp with the CORRECT weekday for
 * the new date (a mismatched weekday is the W4.2 clock-skew class).
 */
const FIND_TIME_LABEL_RE =
  /(^|[^A-Za-z])(atime|mtime|ctime|btime|access|modify|change|birth)([=:])([ \t]*)([A-Za-z]{3})[ \t]+([A-Z][a-z]{2})[ \t]+(\d{1,2})[ \t]+(\d{1,2}):(\d{2}):(\d{2})(?:\.\d+)?[ \t]+(\d{4})/g;

const WEEKDAY_ABBR = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;

/** Weekday of a date (UTC, no wall-clock reads). */
function weekdayAbbr(d: Ymd): string {
  return WEEKDAY_ABBR[new Date(Date.UTC(d.y, d.m - 1, d.d)).getUTCDay()] ?? "";
}

/** First whitespace-delimited token's basename (find -printf lines start with %p). */
function firstBasename(line: string): string | undefined {
  const m = /^\s*(\S+)/.exec(line);
  if (m === null || m[1] === undefined) {
    return undefined;
  }
  return m[1].split(/[\\/]/).pop();
}

/** Rewrite one line when its structure identifies filesystem metadata. */
function rewriteLine(line: string, t: Ymd, state: LineState): string {
  const fileLine = FILE_LINE_RE.exec(line);
  if (fileLine !== null) {
    state.fileName = fileLine[1]; // the File line itself carries no timestamp
    return line;
  }
  const ls = LS_ROW_RE.exec(line);
  if (ls !== null) {
    const prefixEnd = ls.index + ls[0].length;
    const seed = lastToken(line) ?? line;
    return line.slice(0, prefixEnd) + rewriteLsDate(line.slice(prefixEnd), t, seed);
  }
  const st = STAT_LABEL_RE.exec(line);
  if (st !== null) {
    const day = parseDay(Number(st[4]), Number(st[5]), Number(st[6]));
    if (day !== null && dayNumber(day) > dayNumber(t)) {
      // Seed from the stat block's filename (the File: line) when known — the
      // same seed an `ls -l` row of that file uses, so the two tools agree.
      // Access/Modify/Change/Birth all resolve to the SAME deterministic
      // stamp: a freshly written file (the only source of post-T stamps) has
      // atime = mtime = ctime = birth, so uniformity is the plausible shape
      // (per-label variance would read as clock skew — the W4.2 class).
      const seed = state.fileName ?? line;
      const p = plausibleStamp(t, seed);
      return `${st[1]}${st[2]}${st[3]}${fmtIso(p.day, p.hh, p.mm)}:00${st[10] ?? ""}`;
    }
    return line;
  }
  if (PS_ROW_RE.test(line)) {
    return rewritePsLine(line, t);
  }
  if (FIND_TIME_LABEL_RE.test(line)) {
    // Same seed as ls/stat use for this file (the leading %p basename), so all
    // three tools agree on one mtime; all labeled stamps resolve identically.
    const seed = state.fileName ?? firstBasename(line) ?? line;
    const p = plausibleStamp(t, seed);
    return line.replace(
      FIND_TIME_LABEL_RE,
      (full, pre, _label, sep, ws, _weekday, month, day, _hh, _mm, _ss, year) => {
        const m = MONTH_TO_NUM[(month ?? "").toLowerCase()];
        const stamp =
          m === undefined ? null : parseDay(Number(year), m, Number(day));
        if (stamp === null || dayNumber(stamp) <= dayNumber(t)) {
          return full; // pre-T asctime stamps pass through byte-identical
        }
        return `${pre ?? ""}${_label}${sep}${ws ?? ""}${weekdayAbbr(p.day)} ${MONTH_ABBR[p.day.m - 1]} ${p2ls(p.day.d)} ${p2(p.hh)}:${p2(p.mm)}:00 ${p.day.y}`;
      },
    );
  }
  return rewriteIsoListing(line, t);
}

/**
 * Rewrite filesystem-metadata timestamps in tool-output text: any stamp
 * strictly AFTER `asof` becomes a deterministic plausible value ≤ T (see the
 * module comment); pre-T stamps pass through byte-identical. Non-metadata
 * lines are returned untouched — document dates still reach the ordinary
 * scrub, which redacts them. Never throws: on any internal failure the input
 * is returned unchanged (the scrub still catches the date downstream).
 */
export function rewriteWorkspaceTimestamps(
  text: string,
  asof: string,
  opts: TimestampRewriteOptions = {},
): string {
  try {
    const t = asofYmd(asof);
    if (t === null) {
      return text; // invalid T: no rewriting possible; caller validates asof at load
    }
    const lines = text.split("\n");
    const state: LineState = { fileName: undefined };
    return lines
      .map((line) => {
        const hasCR = line.endsWith("\r");
        const core = hasCR ? line.slice(0, -1) : line;
        const rewritten = rewriteLine(core, t, state);
        return hasCR ? rewritten + "\r" : rewritten;
      })
      .join("\n");
  } catch (err) {
    opts.logger?.(
      `workspace timestamp rewrite skipped: ${(err as Error)?.message ?? String(err)}`,
    );
    return text;
  }
}
