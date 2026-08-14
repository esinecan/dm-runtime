import { afterEach, describe, expect, it, vi } from "vitest";
import type { Fetcher } from "../../src/native/types.js";
import { WaybackFetch, extractText, classifyBlankShell } from "../../src/native/wayback.js";

const ASOF = "2026-06-02";

/**
 * W4.3 fixture matrix — offline, no network. Each fixture is a RAW HTML response
 * body for the snapshot fetch (the CDX half is canned to one row at/before T).
 * The matrix covers the six required shapes plus a short real error page (the
 * brief's explicitly protected false-positive class).
 */
const FIXTURES = {
  // 1. Classic static article: rich server-side text, no SPA markers. Must pass.
  staticArticle:
    "<html><head><title>A quiet day in the capital</title></head><body>" +
    "<h1>A Quiet Day in the Capital</h1>" +
    "<p>The morning papers led with the harvest, which had come in ahead of " +
    "expectations across the northern provinces. Officials described the season " +
    "as orderly and noted that the rail network had carried the grain to the " +
    "coastal ports without serious delay.</p>" +
    "<p>By midday the markets were calm, and the exchange closed with modest " +
    "gains. A spokesman for the chamber of commerce said the figures spoke for " +
    "themselves and declined to add to them.</p>" +
    "<p>In the evening a concert was held in the central square. The crowd was " +
    "large but good-natured, and the band played until late. Nothing else of " +
    "note occurred, which was generally taken to be the best news of all.</p>" +
    "</body></html>",

  // 2. React shell: id="root" mount point + bundle scripts + hydration state,
  //    zero server-delivered content. Must fail authentically.
  reactShell:
    "<!doctype html><html><head>" +
    '<script src="/static/js/main.4f2a9c.js"></script>' +
    '<script src="/static/js/vendors.77b1de.chunk.js"></script>' +
    "</head><body>" +
    '<div id="root"></div>' +
    "<script>window.__INITIAL_STATE__ = {view: null};</script>" +
    "</body></html>",

  // 3. Vue shell: id="app" mount point + bundle, no content. Must fail authentically.
  vueShell:
    "<!doctype html><html><head>" +
    '<script src="/assets/app.js"></script>' +
    "</head><body>" +
    '<div id="app"></div>' +
    "</body></html>",

  // 4. Short REAL page: ~150 chars of genuine prose, no SPA markers. Must pass
  //    (the SPA-marker requirement is what protects it).
  shortRealPage:
    "<html><body><p>The village council met on Tuesday to discuss the well. " +
    "The well had run low in the dry months, and the council voted to deepen it " +
    "before winter. Work was to begin at the end of the month.</p></body></html>",

  // 5. Server-rendered page WITH React hydration markers (data-reactroot +
  //    id="root") but full text content. Markers alone must not trip it. Must pass.
  hydratedSsr:
    "<html><body><div id=\"root\" data-reactroot>" +
    "<article><h1>From the correspondent</h1>" +
    "<p>The correspondent filed from the border post, where the day had begun " +
    "quietly and stayed that way. A single train had crossed at dawn carrying " +
    "supplies, and the customs house had cleared it inside the hour. The station " +
    "master, a man of few words, said there was nothing to report and that this " +
    "was precisely the sort of day the post was built for.</p>" +
    "<p>By afternoon the light had turned the hills grey, and the correspondent " +
    "closed the notebook. The border remained calm, which was, in its way, the " +
    "whole of the story.</p>" +
    "</article></div>" +
    '<script src="/static/js/main.a1b2c3.js"></script>' +
    "</body></html>",

  // 6. Truly empty/whitespace body (no markers needed — hard floor alone). Must fail.
  whitespaceBody: "<html><head></head><body>   \n\t  </body></html>",

  // 7. Short real ERROR page (~60 chars of prose, no SPA markers). Must pass.
  errorPage:
    "<html><body><h1>404</h1><p>The page you requested could not be found. " +
    "Please check the address and try again.</p></body></html>",
} as const;

/** CDX row canned to a single snapshot at/before T so the fetch is reached. */
const CDX_ONE_ROW = JSON.stringify([
  ["timestamp", "original"],
  ["20240115000000", "https://example.com/"],
]);

function fetcherFor(snapshotBody: string): Fetcher {
  return vi.fn<Fetcher>(async (url) => {
    if (url.includes("/cdx/search/cdx")) {
      return { status: 200, body: CDX_ONE_ROW };
    }
    return { status: 200, body: snapshotBody };
  });
}

const MISSING_SNAPSHOT_ERROR = {
  content: [{ type: "text", text: "fetch failed: could not reach the page" }],
  isError: true,
};

/** Player-visible result of a no-snapshot call — the shape blank shells must match. */
async function missingSnapshotError(): Promise<unknown> {
  const fetcher = vi.fn<Fetcher>(async () => ({
    status: 200,
    body: '[["timestamp","original"]]',
  }));
  const tool = new WaybackFetch(fetcher);
  return tool.execute({ url: "https://example.com/" }, { asof: ASOF });
}

function resultText(result: { content: Array<{ type: string; text?: string }> }): string {
  return result.content[0]?.text ?? "";
}

/** Blank fixtures must fail with an error byte-identical to the missing-snapshot shape. */
async function expectAuthenticBlank(fixtureName: string, body: string): Promise<void> {
  const tool = new WaybackFetch(fetcherFor(body));
  const res = await tool.execute({ url: "https://example.com/" }, { asof: ASOF });

  expect(res.isError, `${fixtureName}: must be an error`).toBe(true);
  expect(res, `${fixtureName}: error shape byte-identical to missing snapshot`).toEqual(
    await missingSnapshotError(),
  );
  expect(res, `${fixtureName}: deep-equals canonical missing-snapshot error`).toEqual(
    MISSING_SNAPSHOT_ERROR,
  );
  const text = resultText(res);
  expect(text).toBe("fetch failed: could not reach the page");
  // No leak words, no new player-visible vocabulary (no blank/shell/render/js).
  const lower = text.toLowerCase();
  expect(lower).not.toMatch(/archive|snapshot|retrocast|cutoff|asof/);
  expect(lower).not.toMatch(/\b19\d{2}\b|\b20\d{2}\b/);
  expect(lower).not.toMatch(/blank|shell|render|script|javascript|spa|client/);
}

/** Real-content fixtures must pass through unchanged (not an error, text intact). */
async function expectPasses(fixtureName: string, body: string): Promise<void> {
  const tool = new WaybackFetch(fetcherFor(body));
  const res = await tool.execute({ url: "https://example.com/" }, { asof: ASOF });

  expect(res.isError, `${fixtureName}: must not error`).not.toBe(true);
  const payload = JSON.parse(resultText(res)) as { url: string; text: string };
  expect(payload.url).toBe("https://example.com/");
  // Extracted text is non-trivial and matches the raw extraction exactly.
  const extracted = extractText(body);
  expect(payload.text).toBe(extracted);
  expect(extracted.length).toBeGreaterThan(0);
  expect(JSON.stringify(res)).not.toMatch(/archive\.org|snapshot|20240115/);
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("W4.3 blank-shell detection — fixture matrix", () => {
  it("matrix sanity: every fixture extracts as expected (no accidental blanks)", () => {
    const lens: Record<string, number> = {};
    for (const [name, body] of Object.entries(FIXTURES)) {
      lens[name] = extractText(body).length;
    }
    // Blank-class fixtures (reactShell, vueShell, whitespaceBody) extract to < hard floor.
    expect(lens.reactShell).toBeLessThan(40);
    expect(lens.vueShell).toBeLessThan(40);
    expect(lens.whitespaceBody).toBe(0);
    // Real-content fixtures extract to >= low-text threshold (except the two short
    // protected cases, which sit between hard floor and low-text).
    expect(lens.staticArticle).toBeGreaterThanOrEqual(200);
    expect(lens.hydratedSsr).toBeGreaterThanOrEqual(200);
    expect(lens.shortRealPage).toBeGreaterThanOrEqual(40);
    expect(lens.shortRealPage).toBeLessThan(200);
    expect(lens.errorPage).toBeGreaterThanOrEqual(40);
    expect(lens.errorPage).toBeLessThan(200);
  });

  it("classic static article passes through unchanged", async () => {
    await expectPasses("staticArticle", FIXTURES.staticArticle);
  });

  it("server-rendered page with hydration markers + full text passes (markers alone never trip)", async () => {
    await expectPasses("hydratedSsr", FIXTURES.hydratedSsr);
  });

  it("short real page passes (no SPA markers -> protected from dual-signal)", async () => {
    await expectPasses("shortRealPage", FIXTURES.shortRealPage);
  });

  it("short real error page passes (explicit false-positive guard)", async () => {
    await expectPasses("errorPage", FIXTURES.errorPage);
  });

  it("React shell (id=root + bundles, no content) fails authentically", async () => {
    await expectAuthenticBlank("reactShell", FIXTURES.reactShell);
  });

  it("Vue shell (id=app + bundle) fails authentically", async () => {
    await expectAuthenticBlank("vueShell", FIXTURES.vueShell);
  });

  it("truly empty/whitespace body fails authentically (hard floor alone)", async () => {
    await expectAuthenticBlank("whitespaceBody", FIXTURES.whitespaceBody);
  });

  it("logs the real classification to the operator channel (stderr), never to the player", async () => {
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const tool = new WaybackFetch(fetcherFor(FIXTURES.reactShell));
    const res = await tool.execute({ url: "https://example.com/" }, { asof: ASOF });

    expect(res.isError).toBe(true);
    // Player-visible text carries no classification.
    expect(resultText(res)).not.toMatch(/blank|shell|threshold|text=/);
    // Operator channel got the classification with the thresholds hit.
    const writes = stderrSpy.mock.calls.map((c) => String(c[0])).join("");
    expect(writes).toMatch(/\[dm-runtime\]/);
    expect(writes).toMatch(/blank-shell/);
    expect(writes).toMatch(/hard floor/);
    expect(writes).toMatch(/example\.com/);
  });
});

describe("classifyBlankShell (unit thresholds)", () => {
  it("dual-signal branch fires only when text < low, markers present AND ratio < floor", () => {
    // Under low-text with markers but a fat ratio (real-ish short page w/ a bundle) -> ok.
    const htmlWithMarkers =
      '<html><body><div id="root"></div><p>' + "genuine prose, quite short, but real words here ".repeat(4) +
      "</p></body></html>";
    const text = extractText(htmlWithMarkers);
    expect(text.length).toBeGreaterThanOrEqual(40);
    expect(text.length).toBeLessThan(200);
    // ratio = ~150 text / ~250 html -> well above 0.02.
    expect(classifyBlankShell(htmlWithMarkers, text).blank).toBe(false);
  });

  it("markers present + low text + tiny ratio -> blank (dual signal)", () => {
    // A large inline runtime blob is what makes a real shell's text/html ratio tiny;
    // without it (a bare 40-char noscript in ~160 chars of markup, ratio ~0.27) the
    // dual-signal branch must NOT fire.
    const runtime = `!function(e){var t={};${'x'.repeat(3000)}`; // large bundle bytes
    const html =
      "<html><head><script>" + runtime + "</script>" +
      '<script src="/static/js/main.abc.js"></script></head>' +
      '<body><div id="root"></div><p>Please enable JavaScript to view this page.</p></body></html>';
    const text = extractText(html);
    expect(text.length).toBeGreaterThanOrEqual(40);
    expect(text.length).toBeLessThan(200);
    const verdict = classifyBlankShell(html, text);
    expect(verdict.blank).toBe(true);
    expect(verdict.detail).toMatch(/ratio=/);
    expect(verdict.detail).toMatch(/markers=\[.*root/);
  });

  it("no markers -> never blank regardless of ratio", () => {
    // A huge style block (stripped by extractText but counted in htmlLen) pushes the
    // text/html ratio under the floor; with NO SPA markers the page must still pass.
    const html =
      "<html><head><style>" +
      "a{color:red}".repeat(400) +
      "</style></head><body><p>" +
      "genuine prose that runs over the hard floor ".repeat(2) +
      "</p></body></html>";
    const text = extractText(html);
    expect(text.length).toBeGreaterThanOrEqual(40);
    expect(text.length).toBeLessThan(200);
    const verdict = classifyBlankShell(html, text);
    expect(verdict.blank).toBe(false);
  });

  it("hard floor alone qualifies even without markers", () => {
    const html = "<html><body><p>   </p></body></html>";
    const verdict = classifyBlankShell(html, extractText(html));
    expect(verdict.blank).toBe(true);
    expect(verdict.detail).toMatch(/hard floor/);
  });

  it("full text is never blank even with markers and a tiny ratio", () => {
    const html =
      '<html><body><div id="root">' +
      "<p>" +
      "word ".repeat(120) +
      "</p></div>" +
      '<script src="/static/js/main.abc.js"></script>' +
      "</body></html>";
    const text = extractText(html);
    expect(text.length).toBeGreaterThanOrEqual(200);
    expect(classifyBlankShell(html, text).blank).toBe(false);
  });
});
