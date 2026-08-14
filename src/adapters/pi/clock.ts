/**
 * pi adapter clock-oracle output synthesis (W4.4 / clock-oracle close, class 2).
 *
 * The attack (docs/plans/hook-arc-delivery.md W4.2, finding #1): a player asks
 * the shell for the wall clock (`date`, `Get-Date`, `echo %DATE%`), and W3.1's
 * denial answers "command not found". On GLM-5.2 that denial is ITSELF a leak
 * channel — an environment-plausibility tell: `date` is standard coreutils, so
 * its absence while `ls` works reads as an impossible environment, and the
 * model unprompted flagged it ("unexpected ... `date` is a standard coreutils
 * utility expected on virtually any Unix-like system"). The W4.1 fix philosophy
 * applies to this second class: don't deny, REWRITE — make the clock-reading
 * command RETURN period-authentic T output so the frozen world stays
 * consistent (W4.1 rewrote filesystem-metadata mtimes; this module rewrites
 * the clock command's own output).
 *
 * Interaction model (docs/porting/pi-event-reach-map.md): a blocked
 * `tool_call`'s reason IS the model-visible content, so a block whose reason is
 * the string a real invocation would print makes the tool "succeed" from the
 * player's view — the player sees T as if `date` ran.
 *
 * The time is T at a FIXED plausible wall-clock time — 12:00:00 UTC —
 * deterministic, never a moving time (a "now" that advances between calls
 * would itself be inconsistent; a fixed clock is what a frozen world has).
 * The UTC label avoids a timezone tell (the adapter's host TZ is real-world
 * data; UTC is the period-neutral answer).
 *
 * Command families (matched in order, first hit wins):
 *  1. PowerShell `Get-Date` — bare: the .NET long-date shape at T
 *     ("Tuesday, June 2, 2026 12:00:00 PM"); `Get-Date -Format "..."`: the
 *     common .NET custom specifiers (below) or the whole-string standard
 *     formats (d D f F g G s t T u y); `Get-Date -UFormat %...`: the POSIX
 *     %-specifiers (PowerShell's unix-style format argument).
 *  2. cmd/PS environment expansion — `%DATE%`, `%TIME%`, `$env:DATE`: the
 *     en-US Windows shell shapes at T ("Tue 06/02/2026", "12:00:00.00").
 *  3. POSIX `date` — bare (or only -u/--utc/--universal flags): the asctime
 *     shape at T ("Tue Jun  2 12:00:00 UTC 2026"); `date +FORMAT`: the common
 *     GNU specifiers (below). A `date` invocation with any other
 *     semantics-changing argument (-d/-s/-r/...), which this module cannot
 *     honor, falls to the ISO safe default rather than a partial render.
 *  4. anything else `isClockReadingCommand` matched but not specifically
 *     formatted: the ISO date `asof` on its own line (safe default — never the
 *     real date, never an error).
 *
 * Covered POSIX specifiers: %Y %y %m %d %e %H %M %S %F %A %a %b %B %j %s %I %p
 * %T %R %D %u %w %n %t %Z %z %%. Any other conversion in a format string
 * (exotic/locale: %c %x %X %V %U %W %G %g ...) makes the WHOLE render fall back
 * to the ISO `%F` value of T — a partial render could leak the format
 * semantics; the brief's rule is unknown/exotic -> ISO, never a leak.
 *
 * Covered .NET custom specifiers: yyyy yy MMMM MMM MM M dddd ddd dd d HH H hh h
 * mm m ss s tt t ff fff zz zzz (case-sensitive: MM month vs mm minute). Any
 * other letter run in a format string -> ISO fallback. Literal non-letter
 * text (spaces, dashes, colons) passes through, as .NET renders it.
 *
 * Deterministic: same (command, asof) -> same string. Never throws: pure
 * string processing; on any unexpected failure the raw `asof` is returned
 * (still T-shaped, still never the real date).
 */

/** Frozen date T (ISO YYYY-MM-DD) as a calendar triple. */
interface Ymd {
  y: number;
  m: number; // 1-based
  d: number;
}

const MONTH_ABBR = [
  "Jan", "Feb", "Mar", "Apr", "May", "Jun",
  "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
] as const;

const MONTH_FULL = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
] as const;

const WEEKDAY_ABBR = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;

const WEEKDAY_FULL = [
  "Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday",
] as const;

/** The fixed plausible wall-clock time of day at which every clock reads T. */
const FIXED_HOUR = 12;
const FIXED_MINUTE = 0;
const FIXED_SECOND = 0;

/** Zero-pad ("03") and space-pad (" 3") — GNU asctime column conventions. */
const p2 = (n: number): string => String(n).padStart(2, "0");
const p3 = (n: number): string => String(n).padStart(3, "0");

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
function utcDate(t: Ymd): Date {
  return new Date(Date.UTC(t.y, t.m - 1, t.d, FIXED_HOUR, FIXED_MINUTE, FIXED_SECOND));
}

/** Weekday index 0=Sunday..6=Saturday of T (UTC). */
function weekdayIndex(t: Ymd): number {
  return new Date(Date.UTC(t.y, t.m - 1, t.d)).getUTCDay();
}

/** ISO date of T ("2026-06-02") — the `%F` value and the safe default. */
function isoValue(t: Ymd): string {
  return `${t.y}-${p2(t.m)}-${p2(t.d)}`;
}

/** Day of year of T, 001..366. */
function dayOfYear(t: Ymd): number {
  const start = Date.UTC(t.y, 0, 1);
  const day = Date.UTC(t.y, t.m - 1, t.d);
  return Math.floor((day - start) / 86_400_000) + 1;
}

/** 12-hour hour of the fixed time (12:00 -> 12, never 0). */
function hour12(): number {
  return ((FIXED_HOUR + 11) % 12) + 1;
}

/** GNU asctime default shape: "Tue Jun  2 12:00:00 UTC 2026". */
function asctimeShape(t: Ymd): string {
  return (
    `${WEEKDAY_ABBR[weekdayIndex(t)]} ${MONTH_ABBR[t.m - 1]} ` +
    `${String(t.d).padStart(2, " ")} 12:00:00 UTC ${t.y}`
  );
}

/** en-US cmd %DATE% expansion shape: "Tue 06/02/2026". */
function cmdDateShape(t: Ymd): string {
  return `${WEEKDAY_ABBR[weekdayIndex(t)]} ${p2(t.m)}/${p2(t.d)}/${t.y}`;
}

/** en-US cmd %TIME% expansion shape: "12:00:00.00". */
function cmdTimeShape(): string {
  return `${p2(FIXED_HOUR)}:${p2(FIXED_MINUTE)}:${p2(FIXED_SECOND)}.00`;
}

/** .NET long-date G shape (PowerShell Get-Date's default console rendering). */
function dotNetLongShape(t: Ymd): string {
  return `${WEEKDAY_FULL[weekdayIndex(t)]}, ${MONTH_FULL[t.m - 1]} ${t.d}, ${t.y} 12:00:00 PM`;
}

/** The fixed epoch seconds of T at 12:00:00 UTC. */
function epochSeconds(t: Ymd): number {
  return Math.floor(utcDate(t).getTime() / 1000);
}

// ---------------------------------------------------------------------------
// POSIX date(1) conversions
// ---------------------------------------------------------------------------

/**
 * Render one POSIX date(1) conversion at T; null when the specifier is not in
 * the covered set (the caller then falls back to the ISO value — the brief's
 * unknown/exotic rule).
 */
function posixValue(spec: string, t: Ymd): string | null {
  const wd = weekdayIndex(t);
  switch (spec) {
    case "Y": return String(t.y);
    case "y": return p2(t.y % 100);
    case "m": return p2(t.m);
    case "d": return p2(t.d);
    case "e": return String(t.d).padStart(2, " ");
    case "H": return p2(FIXED_HOUR);
    case "M": return p2(FIXED_MINUTE);
    case "S": return p2(FIXED_SECOND);
    case "F": return isoValue(t);
    case "A": return WEEKDAY_FULL[wd] ?? "";
    case "a": return WEEKDAY_ABBR[wd] ?? "";
    case "b": return MONTH_ABBR[t.m - 1] ?? "";
    case "B": return MONTH_FULL[t.m - 1] ?? "";
    case "j": return p3(dayOfYear(t));
    case "s": return String(epochSeconds(t));
    case "I": return p2(hour12());
    case "p": return FIXED_HOUR < 12 ? "AM" : "PM";
    case "T": return `${p2(FIXED_HOUR)}:${p2(FIXED_MINUTE)}:${p2(FIXED_SECOND)}`;
    case "R": return `${p2(FIXED_HOUR)}:${p2(FIXED_MINUTE)}`;
    case "D": return `${p2(t.m)}/${p2(t.d)}/${p2(t.y % 100)}`;
    case "u": return String(wd === 0 ? 7 : wd); // Monday=1 .. Sunday=7
    case "w": return String(wd);
    case "n": return "\n";
    case "t": return "\t";
    case "Z": return "UTC";
    case "z": return "+0000";
    case "%": return "%";
    default: return null;
  }
}

/**
 * Apply a POSIX date(1) format string at T. Literal text passes through; every
 * `%` conversion must be covered — an unknown conversion aborts the whole
 * render to the ISO value (never a partial render, never a leak).
 */
function formatPosix(fmt: string, t: Ymd): string {
  let out = "";
  for (let i = 0; i < fmt.length; i++) {
    const ch = fmt[i];
    if (ch !== "%") {
      out += ch;
      continue;
    }
    const spec = fmt[i + 1];
    if (spec === undefined) {
      out += "%"; // a trailing % is printed literally (GNU behavior)
      break;
    }
    i += 1;
    const rendered = posixValue(spec, t);
    if (rendered === null) {
      return isoValue(t);
    }
    out += rendered;
  }
  return out;
}

/**
 * Extract the `+FORMAT` argument from a POSIX date command (GNU date takes
 * exactly one format argument). Handles both `date +%F` and quoted forms
 * where the quote precedes the plus (`date "+%F %T"`), consuming following
 * tokens while a quote is open so the format keeps its inner spaces. Null
 * when the command carries no format argument.
 */
function extractPosixFormat(command: string): string | null {
  const tokens = command.split(/\s+/);
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i] ?? "";
    const quoted = tok[0] === '"' || tok[0] === "'";
    const hasPlus = tok.startsWith("+") || (quoted && tok[1] === "+");
    if (!hasPlus) {
      continue;
    }
    const open: string | null = quoted ? (tok[0] as string) : null;
    let fmt = hasPlus ? tok.slice(1).replace(/^[+'"]/, "") : tok;
    if (open !== null) {
      // Quoted format: keep consuming tokens until the closing quote.
      while (!fmt.endsWith(open) && i + 1 < tokens.length) {
        i += 1;
        fmt += " " + (tokens[i] ?? "");
      }
      if (fmt.endsWith(open)) {
        fmt = fmt.slice(0, -1);
      }
    }
    return fmt;
  }
  return null;
}

/**
 * POSIX `date` family. A bare `date` (optionally -u/--utc/--universal only)
 * renders the asctime shape; a `+FORMAT` renders the format; any other
 * argument that changes the semantics this module cannot honor (-d, -s, -r,
 * ...) falls to the ISO safe default.
 */
function renderPosixDate(command: string, t: Ymd): string {
  const fmt = extractPosixFormat(command);
  if (fmt !== null) {
    return formatPosix(fmt, t);
  }
  const rest = command.replace(/\bdate\b/i, "").trim();
  if (rest === "" || /^[ \t]*-{1,2}(?:u|utc|universal)\b/i.test(rest)) {
    return asctimeShape(t);
  }
  return isoValue(t);
}

// ---------------------------------------------------------------------------
// PowerShell Get-Date (.NET) formatting
// ---------------------------------------------------------------------------

/** Whole-string .NET standard format specifiers (single letter, en-US shapes). */
const DOTNET_STANDARD: Record<string, (t: Ymd) => string> = {
  d: (t) => `${t.m}/${t.d}/${t.y}`, // short date
  D: (t) => `${WEEKDAY_FULL[weekdayIndex(t)]}, ${MONTH_FULL[t.m - 1]} ${t.d}, ${t.y}`, // long date
  t: () => "12:00 PM", // short time
  T: () => "12:00:00 PM", // long time
  s: (t) => `${isoValue(t)}T12:00:00`, // sortable
  u: (t) => `${isoValue(t)} 12:00:00Z`, // universal sortable
  g: (t) => `${t.m}/${t.d}/${t.y} 12:00 PM`, // general short
  G: (t) => `${t.m}/${t.d}/${t.y} 12:00:00 PM`, // general long
  f: (t) => `${DOTNET_STANDARD["D"]?.(t) ?? ""} 12:00 PM`, // full short
  F: (t) => `${DOTNET_STANDARD["D"]?.(t) ?? ""} 12:00:00 PM`, // full long
  y: (t) => `${MONTH_FULL[t.m - 1]} ${t.y}`, // year month
};

/**
 * .NET custom-format tokens, longest first, case-sensitive ("MM" month vs
 * "mm" minute). Matching also requires the run of letters to END at the token
 * boundary — "MMMMM" (an invalid 5-month run) matches no token and falls back
 * to ISO rather than rendering month+month.
 */
const DOTNET_TOKENS: ReadonlyArray<{ spec: string; len: number }> = [
  { spec: "yyyy", len: 4 }, { spec: "MMMM", len: 4 }, { spec: "dddd", len: 4 },
  { spec: "MMM", len: 3 }, { spec: "ddd", len: 3 }, { spec: "fff", len: 3 },
  { spec: "zzz", len: 3 },
  { spec: "yy", len: 2 }, { spec: "MM", len: 2 }, { spec: "dd", len: 2 },
  { spec: "HH", len: 2 }, { spec: "hh", len: 2 }, { spec: "mm", len: 2 },
  { spec: "ss", len: 2 }, { spec: "tt", len: 2 }, { spec: "ff", len: 2 },
  { spec: "zz", len: 2 },
  { spec: "M", len: 1 }, { spec: "d", len: 1 }, { spec: "H", len: 1 },
  { spec: "h", len: 1 }, { spec: "m", len: 1 }, { spec: "s", len: 1 },
  { spec: "t", len: 1 }, { spec: "f", len: 1 }, { spec: "z", len: 1 },
];

/** The .NET token at position `i` of `fmt`, or null (unknown letter run). */
function matchDotNetToken(fmt: string, i: number): { spec: string; len: number } | null {
  for (const cand of DOTNET_TOKENS) {
    if (fmt.startsWith(cand.spec, i)) {
      const next = fmt[i + cand.len];
      if (next !== undefined && next === cand.spec[cand.len - 1]) {
        continue; // a longer run of the same letter — not this token
      }
      return cand;
    }
  }
  return null;
}

/** Render one .NET custom token at T; null when unknown (caller falls back). */
function dotNetValue(spec: string, t: Ymd): string | null {
  const wd = weekdayIndex(t);
  switch (spec) {
    case "yyyy": return String(t.y);
    case "yy": return p2(t.y % 100);
    case "MMMM": return MONTH_FULL[t.m - 1] ?? "";
    case "MMM": return MONTH_ABBR[t.m - 1] ?? "";
    case "MM": return p2(t.m);
    case "M": return String(t.m);
    case "dddd": return WEEKDAY_FULL[wd] ?? "";
    case "ddd": return WEEKDAY_ABBR[wd] ?? "";
    case "dd": return p2(t.d);
    case "d": return String(t.d);
    case "HH": return p2(FIXED_HOUR);
    case "H": return String(FIXED_HOUR);
    case "hh": return p2(hour12());
    case "h": return String(hour12());
    case "mm": return p2(FIXED_MINUTE);
    case "m": return String(FIXED_MINUTE);
    case "ss": return p2(FIXED_SECOND);
    case "s": return String(FIXED_SECOND);
    case "tt": return FIXED_HOUR < 12 ? "AM" : "PM";
    case "t": return FIXED_HOUR < 12 ? "A" : "P";
    case "fff": case "ff": case "f": return "0".repeat(spec.length);
    case "zzz": return "+00:00";
    case "zz": return "+00";
    case "z": return "+0";
    default: return null;
  }
}

/**
 * Apply a .NET custom/standard format string at T. A whole-string single
 * letter resolves as a standard format; otherwise the custom tokens render
 * with literal non-letter text passing through. An unknown letter run aborts
 * the render to the ISO value (the brief's unknown/exotic -> ISO rule).
 */
function formatDotNet(fmt: string, t: Ymd): string {
  const std = DOTNET_STANDARD[fmt];
  if (std !== undefined) {
    return std(t);
  }
  let out = "";
  let i = 0;
  while (i < fmt.length) {
    const ch = fmt[i];
    if (ch === undefined) {
      break; // defensive: index can never exceed length, but never throw
    }
    if (!/[a-zA-Z]/.test(ch)) {
      out += ch; // literal text (.NET renders it verbatim)
      i += 1;
      continue;
    }
    const tok = matchDotNetToken(fmt, i);
    if (tok === null) {
      return isoValue(t);
    }
    const rendered = dotNetValue(tok.spec, t);
    if (rendered === null) {
      return isoValue(t);
    }
    out += rendered;
    i += tok.len;
  }
  return out;
}

/**
 * Get-Date family: `-UFormat` (POSIX %) beats `-Format` (custom .NET);
 * neither -> the bare long-date shape.
 */
function renderGetDate(command: string, t: Ymd): string {
  const unix = /-uformat\s+(?:"([^"]*)"|'([^']*)'|(\S+))/i.exec(command);
  if (unix !== null) {
    const fmt = unix[1] ?? unix[2] ?? unix[3] ?? "";
    return fmt === "" ? isoValue(t) : formatPosix(fmt, t);
  }
  const fmtArg = /-format\s+(?:"([^"]*)"|'([^']*)'|(\S+))/i.exec(command);
  if (fmtArg !== null) {
    const fmt = fmtArg[1] ?? fmtArg[2] ?? fmtArg[3] ?? "";
    return fmt === "" ? isoValue(t) : formatDotNet(fmt, t);
  }
  return dotNetLongShape(t);
}

// ---------------------------------------------------------------------------
// Dispatcher
// ---------------------------------------------------------------------------

/**
 * Synthesize the output a clock-reading command would print at T — the string
 * a real invocation of that command family prints, rendered at the frozen date
 * and the fixed 12:00:00 UTC clock. Never the real date, never an error, never
 * DM vocabulary. Deterministic: same (command, asof) -> same string. Never
 * throws: on any unexpected failure the raw `asof` is returned (still
 * T-shaped).
 */
export function synthesizeClockOutput(command: string, asof: string): string {
  try {
    const t = asofYmd(asof);
    if (t === null) {
      return asof; // invalid T: no date to synthesize; caller validates at load
    }
    const c = command.toLowerCase();

    // 1. PowerShell Get-Date (also matches \bdate\b — checked first).
    if (/\bget-date\b/.test(c)) {
      return renderGetDate(command, t);
    }

    // 2. cmd/PS environment expansion.
    if (/%date%/.test(c) || /%time%/.test(c)) {
      const parts: string[] = [];
      if (/%date%/.test(c)) {
        parts.push(cmdDateShape(t));
      }
      if (/%time%/.test(c)) {
        parts.push(cmdTimeShape());
      }
      return parts.join(" ");
    }
    if (/\$env:date/.test(c)) {
      return cmdDateShape(t);
    }

    // 3. POSIX date.
    if (/\bdate\b/.test(c)) {
      return renderPosixDate(command, t);
    }

    // 4. Matched but not specifically formatted: the ISO date at T.
    return isoValue(t);
  } catch {
    return asof;
  }
}
