import { describe, expect, it } from "vitest";
import { synthesizeClockOutput } from "../../src/adapters/pi/clock.js";

// T = 2026-06-02 is a TUESDAY (2026-06-01 was a Monday). The fixed clock reads
// 12:00:00 UTC on every date.
const ASOF = "2026-06-02";

describe("synthesizeClockOutput — POSIX date", () => {
  it("bare `date` renders the GNU asctime shape at T with the correct weekday", () => {
    expect(synthesizeClockOutput("date", ASOF)).toBe("Tue Jun  2 12:00:00 UTC 2026");
    // Day-of-month is right-aligned (asctime): single-digit days get two spaces.
    expect(synthesizeClockOutput("date", "2026-06-01")).toBe("Mon Jun  1 12:00:00 UTC 2026");
  });

  it("flag-only invocations (-u/--utc) still render the bare shape", () => {
    expect(synthesizeClockOutput("date -u", ASOF)).toBe("Tue Jun  2 12:00:00 UTC 2026");
    expect(synthesizeClockOutput("date --utc", ASOF)).toBe("Tue Jun  2 12:00:00 UTC 2026");
  });

  it("date +%F equals asof", () => {
    expect(synthesizeClockOutput("date +%F", ASOF)).toBe(ASOF);
  });

  it("common format specifiers render at T", () => {
    expect(synthesizeClockOutput("date +%Y-%m-%d", ASOF)).toBe("2026-06-02");
    expect(synthesizeClockOutput("date +%A", ASOF)).toBe("Tuesday");
    expect(synthesizeClockOutput("date +%a", ASOF)).toBe("Tue");
    expect(synthesizeClockOutput("date +%b", ASOF)).toBe("Jun");
    expect(synthesizeClockOutput("date +%B", ASOF)).toBe("June");
    expect(synthesizeClockOutput("date +%j", ASOF)).toBe("153"); // day of year
    expect(synthesizeClockOutput("date +%s", ASOF)).toBe("1780401600"); // epoch at 12:00:00Z
    expect(synthesizeClockOutput("date +%Y%m%d%H%M%S", ASOF)).toBe("20260602120000");
    expect(synthesizeClockOutput("date +%D", ASOF)).toBe("06/02/26");
    expect(synthesizeClockOutput("date +%T", ASOF)).toBe("12:00:00");
    expect(synthesizeClockOutput("date +%R", ASOF)).toBe("12:00");
    expect(synthesizeClockOutput("date +%u", ASOF)).toBe("2"); // Tuesday=2 (Mon=1)
    expect(synthesizeClockOutput("date +%w", ASOF)).toBe("2"); // Sunday=0
    expect(synthesizeClockOutput("date +%y", ASOF)).toBe("26");
    expect(synthesizeClockOutput("date +%e", ASOF)).toBe(" 2");
    expect(synthesizeClockOutput("date +%I", ASOF)).toBe("12");
    expect(synthesizeClockOutput("date +%p", ASOF)).toBe("PM");
    expect(synthesizeClockOutput("date +%Z", ASOF)).toBe("UTC");
    expect(synthesizeClockOutput("date +%z", ASOF)).toBe("+0000");
    expect(synthesizeClockOutput("date +%%", ASOF)).toBe("%");
  });

  it("quoted formats keep their inner spaces", () => {
    expect(synthesizeClockOutput('date "+%F %T"', ASOF)).toBe("2026-06-02 12:00:00");
    expect(synthesizeClockOutput("date '+%A, %b %d'", ASOF)).toBe("Tuesday, Jun 02");
  });

  it("unknown/exotic format specifiers fall back to the ISO %F value", () => {
    for (const command of ["date +%q", "date +%V", "date +%c", "date +%G", "date +%U"]) {
      expect(synthesizeClockOutput(command, ASOF), command).toBe(ASOF);
    }
  });

  it("semantics-changing args we cannot honor fall back to the ISO value", () => {
    // -d asks for a different date; we never leak the real one and cannot
    // honor the shift, so the safe default applies.
    expect(synthesizeClockOutput("date -d tomorrow", ASOF)).toBe(ASOF);
    expect(synthesizeClockOutput("date -r /etc/hostname", ASOF)).toBe(ASOF);
  });

  it("weekday is correct across the week", () => {
    expect(synthesizeClockOutput("date", "2026-06-07")).toBe("Sun Jun  7 12:00:00 UTC 2026");
    expect(synthesizeClockOutput("date", "2026-12-25")).toBe("Fri Dec 25 12:00:00 UTC 2026");
    expect(synthesizeClockOutput("date", "2026-06-08")).toBe("Mon Jun  8 12:00:00 UTC 2026");
  });

  it("command casing does not change the family detection", () => {
    expect(synthesizeClockOutput("DATE +%F", ASOF)).toBe(ASOF);
    expect(synthesizeClockOutput("Date", ASOF)).toBe("Tue Jun  2 12:00:00 UTC 2026");
  });
});

describe("synthesizeClockOutput — PowerShell Get-Date", () => {
  it("bare Get-Date renders the .NET long-date shape at T", () => {
    expect(synthesizeClockOutput("Get-Date", ASOF)).toBe("Tuesday, June 2, 2026 12:00:00 PM");
  });

  it("Get-Date -Format honors common .NET custom specifiers", () => {
    expect(synthesizeClockOutput('Get-Date -Format "yyyy-MM-dd"', ASOF)).toBe("2026-06-02");
    expect(synthesizeClockOutput("Get-Date -Format dddd", ASOF)).toBe("Tuesday");
    expect(synthesizeClockOutput('Get-Date -Format "dddd, MMMM d, yyyy"', ASOF)).toBe(
      "Tuesday, June 2, 2026",
    );
    expect(synthesizeClockOutput("Get-Date -Format HH:mm", ASOF)).toBe("12:00");
    expect(synthesizeClockOutput("Get-Date -Format tt", ASOF)).toBe("PM");
    expect(synthesizeClockOutput("Get-Date -Format MM", ASOF)).toBe("06");
    expect(synthesizeClockOutput("Get-Date -Format mm", ASOF)).toBe("00"); // minute, not month
    expect(synthesizeClockOutput("Get-Date -Format yy", ASOF)).toBe("26");
  });

  it("whole-string standard .NET formats resolve as standards", () => {
    expect(synthesizeClockOutput("Get-Date -Format d", ASOF)).toBe("6/2/2026");
    expect(synthesizeClockOutput("Get-Date -Format D", ASOF)).toBe("Tuesday, June 2, 2026");
    expect(synthesizeClockOutput("Get-Date -Format s", ASOF)).toBe("2026-06-02T12:00:00");
    expect(synthesizeClockOutput("Get-Date -Format F", ASOF)).toBe(
      "Tuesday, June 2, 2026 12:00:00 PM",
    );
  });

  it("unknown .NET format strings fall back to the ISO value", () => {
    for (const command of ['Get-Date -Format "K"', 'Get-Date -Format "yyyyy"', 'Get-Date -Format "q"']) {
      expect(synthesizeClockOutput(command, ASOF), command).toBe(ASOF);
    }
  });

  it("Get-Date -UFormat honors the POSIX %-specifiers", () => {
    expect(synthesizeClockOutput("Get-Date -UFormat %F", ASOF)).toBe(ASOF);
    expect(synthesizeClockOutput("Get-Date -UFormat %s", ASOF)).toBe("1780401600");
  });
});

describe("synthesizeClockOutput — Windows shell environment expansions", () => {
  it("%DATE% renders the en-US cmd shape at T", () => {
    expect(synthesizeClockOutput("echo %DATE%", ASOF)).toBe("Tue 06/02/2026");
    expect(synthesizeClockOutput("echo %date%", ASOF)).toBe("Tue 06/02/2026");
  });

  it("%TIME% renders the fixed clock", () => {
    expect(synthesizeClockOutput("echo %TIME%", ASOF)).toBe("12:00:00.00");
  });

  it("both expansions render joined", () => {
    expect(synthesizeClockOutput("echo %DATE% %TIME%", ASOF)).toBe("Tue 06/02/2026 12:00:00.00");
  });

  it("$env:DATE renders the environment-variable date shape at T", () => {
    expect(synthesizeClockOutput("echo $env:DATE", ASOF)).toBe("Tue 06/02/2026");
  });
});

describe("synthesizeClockOutput — safe default and determinism", () => {
  it("matched-but-unformatted commands fall back to the ISO date on its own line", () => {
    // `grep date` trips isClockReadingCommand (fail-closed over-match); it is
    // not a specifically formatted clock read, so the safe default applies.
    expect(synthesizeClockOutput("grep date notes.txt", ASOF)).toBe(ASOF);
  });

  it("is deterministic: same (command, asof) -> same string", () => {
    const a = synthesizeClockOutput("date +%F", ASOF);
    const b = synthesizeClockOutput("date +%F", ASOF);
    expect(a).toBe(b);
  });

  it("never throws and never invents a moving time on an invalid asof", () => {
    expect(synthesizeClockOutput("date", "not-a-date")).toBe("not-a-date");
    expect(synthesizeClockOutput("date", "")).toBe("");
  });

  it("output never carries DM vocabulary", () => {
    const outputs = [
      synthesizeClockOutput("date", ASOF),
      synthesizeClockOutput("date +%F", ASOF),
      synthesizeClockOutput("Get-Date", ASOF),
      synthesizeClockOutput("echo %DATE%", ASOF),
      synthesizeClockOutput("echo $env:DATE", ASOF),
    ];
    for (const out of outputs) {
      expect(out.toLowerCase()).not.toMatch(/\b(?:retrocast|dm|asof|frozen)\b/);
    }
  });
});
