import { describe, expect, it } from "vitest";
import { REDACTION, scrubText, scrubResult, stripWaybackWrappers } from "../src/scrub.js";

const ASOF = "2026-06-02";

describe("scrubText: keep dates on or before T", () => {
  it("keeps the boundary date exactly equal to T (ISO)", () => {
    expect(scrubText("event on 2026-06-02 happened", ASOF)).toBe("event on 2026-06-02 happened");
  });

  it("keeps dates strictly before T", () => {
    expect(scrubText("2026-05-01 and 2026-06-01", ASOF)).toBe("2026-05-01 and 2026-06-01");
  });

  it("keeps dotted, month-name, and HTTP-date forms <= T", () => {
    expect(scrubText("dotted 02.06.2026 boundary", ASOF)).toBe("dotted 02.06.2026 boundary");
    expect(scrubText("dotted 01.06.2026 before", ASOF)).toBe("dotted 01.06.2026 before");
    expect(scrubText("June 1, 2026 ok", ASOF)).toBe("June 1, 2026 ok");
    expect(scrubText("1 June 2026 ok", ASOF)).toBe("1 June 2026 ok");
    expect(scrubText("Wed, 02 Jun 2026 12:00:00 GMT", ASOF)).toBe(
      "Wed, 02 Jun 2026 12:00:00 GMT",
    );
  });

  it("leaves non-date text untouched", () => {
    expect(scrubText("just some words and 1234 numbers", ASOF)).toBe(
      "just some words and 1234 numbers",
    );
  });
});

describe("scrubText: redact dates strictly after T", () => {
  it("redacts boundary+1 (ISO)", () => {
    expect(scrubText("next 2026-06-03", ASOF)).toBe(`next ${REDACTION}`);
  });

  it("redacts a clearly future ISO date", () => {
    expect(scrubText("see 2026-08-01 then", ASOF)).toBe(`see ${REDACTION} then`);
    expect(scrubText("2031-12-31 end", ASOF)).toBe(`${REDACTION} end`);
  });

  it("redacts dotted, month-name, and HTTP-date forms > T", () => {
    expect(scrubText("dotted 05.06.2026", ASOF)).toBe(`dotted ${REDACTION}`);
    expect(scrubText("dotted 01.08.2026", ASOF)).toBe(`dotted ${REDACTION}`);
    expect(scrubText("August 1, 2026 future", ASOF)).toBe(`${REDACTION} future`);
    expect(scrubText("3 August 2026 future", ASOF)).toBe(`${REDACTION} future`);
    expect(scrubText("Wed, 03 Jun 2026 09:00:00 GMT", ASOF)).toBe(REDACTION);
  });

  it("redacts each of several post-T dates in one string, leaves <=T", () => {
    expect(scrubText("2026-06-01 then 2026-06-03 then 2027-01-01", ASOF)).toBe(
      `2026-06-01 then ${REDACTION} then ${REDACTION}`,
    );
  });

  it("ignores malformed dates rather than redacting them", () => {
    expect(scrubText("bad 2026-13-40 date", ASOF)).toBe("bad 2026-13-40 date");
  });

  it("redacts an ISO-8601 datetime (date directly followed by a T-time component, no space)", () => {
    // No word-boundary exists between a digit and "T", so a naive \b-bounded date
    // regex silently misses this shape entirely (found live via dm_search's
    // page_age field, e.g. Brave API's "2026-08-01T00:00:00").
    expect(scrubText('page_age":"2026-08-01T00:00:00"', ASOF)).toBe(`page_age":"${REDACTION}"`);
    expect(scrubText('page_age":"2026-06-02T23:59:59"', ASOF)).toBe('page_age":"2026-06-02T23:59:59"');
    expect(scrubText('page_age":"2026-08-01T00:00:00.000Z"', ASOF)).toBe(`page_age":"${REDACTION}"`);
    expect(scrubText('page_age":"2026-08-01T00:00:00+02:00"', ASOF)).toBe(`page_age":"${REDACTION}"`);
  });
});

describe("scrubText: wayback / archive URL wrappers", () => {
  it("strips the wrapper keeping the original URL", () => {
    expect(stripWaybackWrappers("see https://web.archive.org/web/20240101000000/https://example.com/page here")).toBe(
      "see https://example.com/page here",
    );
  });

  it("strips the id_ flag form", () => {
    expect(stripWaybackWrappers("x https://web.archive.org/web/20240101000000id_/https://example.com/ x")).toBe(
      "x https://example.com/ x",
    );
  });

  it("removes a wrapper prefix with no recoverable original", () => {
    expect(stripWaybackWrappers("https://web.archive.org/web/20240101000000/")).toBe("");
  });
});

describe("scrubResult", () => {
  it("scrubs every text content block, leaving non-text blocks alone", () => {
    const result = {
      content: [
        { type: "text", text: "future 2026-09-01 here" },
        { type: "text", text: "past 2026-05-01 ok" },
      ],
    } as unknown as Parameters<typeof scrubResult>[0];
    const out = scrubResult(result, ASOF);
    expect(out.content[0]?.text).toBe(`future ${REDACTION} here`);
    expect(out.content[1]?.text).toBe("past 2026-05-01 ok");
  });

  it("does not mutate the input result", () => {
    const result = {
      content: [{ type: "text", text: "2026-09-01" }],
    } as unknown as Parameters<typeof scrubResult>[0];
    scrubResult(result, ASOF);
    expect(result.content[0]?.text).toBe("2026-09-01");
  });
});
