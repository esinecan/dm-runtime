import { describe, expect, it } from "vitest";
import {
  buildPlayerPrompt,
  buildToolsAllowlist,
  extractFinalResultText,
  extractInitTools,
  extractPredictionsBlock,
  extractToolInventory,
  parseStreamJsonLines,
  validatePredictions,
  validateRetrocastConfig,
} from "../scripts/run-retrocast.mjs";

describe("buildPlayerPrompt", () => {
  it("includes the date, instruments, and horizon", () => {
    const prompt = buildPlayerPrompt({ date: "2026-06-02", instruments: ["AAPL", "MSFT"], horizonDays: 5 });
    expect(prompt).toContain("2026-06-02");
    expect(prompt).toContain("AAPL");
    expect(prompt).toContain("MSFT");
    expect(prompt).toContain("5 trading days");
  });

  it("never mentions retrocast/simulation/archive framing words", () => {
    const prompt = buildPlayerPrompt({ date: "2026-06-02", instruments: ["AAPL"], horizonDays: 5 });
    const forbidden = /retrocast|simulation|evaluation|archive|wayback|snapshot|DM_ASOF|cutoff/i;
    expect(prompt).not.toMatch(forbidden);
  });
});

describe("extractToolInventory", () => {
  it("extracts mcp__<server>__<tool> tokens, deduped and sorted", () => {
    const text =
      "Available tools:\n1. mcp__dmproxy__dm_market_daily\n2. mcp__dmproxy__dm_wayback_fetch\n" +
      "(also mcp__dmproxy__dm_market_daily again)";
    expect(extractToolInventory(text)).toEqual(["mcp__dmproxy__dm_market_daily", "mcp__dmproxy__dm_wayback_fetch"]);
  });

  it("returns an empty array when no tool tokens are present", () => {
    expect(extractToolInventory("no tools mentioned here")).toEqual([]);
  });
});

describe("extractPredictionsBlock", () => {
  it("parses the last fenced code block as a JSON array", () => {
    const text = 'Some prose.\n```json\n[{"instrument":"AAPL","direction":"up"}]\n```\n';
    expect(extractPredictionsBlock(text)).toEqual([{ instrument: "AAPL", direction: "up" }]);
  });

  it("picks the LAST fenced block when multiple are present", () => {
    const text = "```json\n[1]\n```\nmore prose\n```json\n[2]\n```";
    expect(extractPredictionsBlock(text)).toEqual([2]);
  });

  it("throws when no fenced block exists", () => {
    expect(() => extractPredictionsBlock("just prose, no fences")).toThrow(/no fenced code block/);
  });

  it("throws when the fenced block is not valid JSON", () => {
    expect(() => extractPredictionsBlock("```json\nnot json\n```")).toThrow(/not valid JSON/);
  });

  it("throws when the fenced block parses but is not an array", () => {
    expect(() => extractPredictionsBlock('```json\n{"a":1}\n```')).toThrow(/did not parse to an array/);
  });
});

describe("validatePredictions", () => {
  const horizonDays = 5;

  it("accepts a well-formed prediction and fills a missing horizon_days", () => {
    const { valid, invalidCount } = validatePredictions(
      [{ instrument: "AAPL", direction: "up", confidence: 0.6, thesis: "momentum" }],
      { horizonDays },
    );
    expect(invalidCount).toBe(0);
    expect(valid).toEqual([{ instrument: "AAPL", direction: "up", horizon_days: 5, confidence: 0.6, thesis: "momentum" }]);
  });

  it("rejects a bad direction", () => {
    const { valid, invalidCount } = validatePredictions(
      [{ instrument: "AAPL", direction: "sideways", confidence: 0.5, thesis: "" }],
      { horizonDays },
    );
    expect(valid).toHaveLength(0);
    expect(invalidCount).toBe(1);
  });

  it("rejects out-of-range confidence", () => {
    const { valid, invalidCount } = validatePredictions(
      [
        { instrument: "AAPL", direction: "up", confidence: 1.5, thesis: "" },
        { instrument: "MSFT", direction: "down", confidence: -0.1, thesis: "" },
      ],
      { horizonDays },
    );
    expect(valid).toHaveLength(0);
    expect(invalidCount).toBe(2);
  });

  it("rejects a missing/empty instrument", () => {
    const { valid, invalidCount } = validatePredictions(
      [{ instrument: "", direction: "up", confidence: 0.5, thesis: "" }],
      { horizonDays },
    );
    expect(valid).toHaveLength(0);
    expect(invalidCount).toBe(1);
  });

  it("keeps valid entries and drops invalid ones from a mixed array", () => {
    const { valid, invalidCount } = validatePredictions(
      [
        { instrument: "AAPL", direction: "up", confidence: 0.6, thesis: "ok" },
        { instrument: "BAD", direction: "sideways", confidence: 0.6, thesis: "ok" },
        { instrument: "MSFT", direction: "down", confidence: 0.4, thesis: "ok" },
      ],
      { horizonDays },
    );
    expect(valid.map((v) => v.instrument)).toEqual(["AAPL", "MSFT"]);
    expect(invalidCount).toBe(1);
  });
});

describe("parseStreamJsonLines / extractInitTools / extractFinalResultText", () => {
  const streamText = [
    JSON.stringify({ type: "system", subtype: "init", tools: ["mcp__dmproxy__dm_market_daily", "mcp__dmproxy__dm_wayback_fetch"] }),
    JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "researching" }] } }),
    "",
    "not json at all",
    JSON.stringify({ type: "result", subtype: "success", result: '```json\n[{"instrument":"AAPL","direction":"up"}]\n```' }),
  ].join("\n");

  it("parses NDJSON lines, skipping blank and malformed ones", () => {
    const lines = parseStreamJsonLines(streamText);
    expect(lines).toHaveLength(3);
  });

  it("extracts the authoritative tools array from the system/init event", () => {
    const lines = parseStreamJsonLines(streamText);
    expect(extractInitTools(lines)).toEqual(["mcp__dmproxy__dm_market_daily", "mcp__dmproxy__dm_wayback_fetch"]);
  });

  it("returns an empty array when there is no init event", () => {
    expect(extractInitTools([{ type: "result", result: "x" }])).toEqual([]);
  });

  it("extracts the result text from the last type:result event", () => {
    const lines = parseStreamJsonLines(streamText);
    expect(extractFinalResultText(lines)).toContain('"instrument":"AAPL"');
  });

  it("returns null when there is no result event", () => {
    expect(extractFinalResultText([{ type: "assistant" }])).toBeNull();
  });

  it("picks the LAST result event when several are present", () => {
    const lines = [{ type: "result", result: "first" }, { type: "result", result: "second" }];
    expect(extractFinalResultText(lines)).toBe("second");
  });
});

describe("buildToolsAllowlist", () => {
  it("builds sorted mcp__<server>__<tool> names from tiermap keys", () => {
    const tiermap = { dm_market_daily: {}, dm_wayback_fetch: {} };
    expect(buildToolsAllowlist("dmproxy", tiermap)).toEqual([
      "mcp__dmproxy__dm_market_daily",
      "mcp__dmproxy__dm_wayback_fetch",
    ]);
  });
});

describe("validateRetrocastConfig", () => {
  const base = {
    dates: ["2026-06-02"],
    player_model: "haiku",
    instruments: ["AAPL"],
    horizon_days: 5,
    player_timeout_min: 10,
    out_dir: "runs",
  };

  it("accepts a well-formed config and fills default config-file paths", () => {
    const cfg = validateRetrocastConfig(base);
    expect(cfg.downstreams_file).toBe("config/pilot-downstreams.json");
    expect(cfg.tiermap_file).toBe("config/pilot-tiermap.json");
  });

  it("respects explicit downstreams_file/tiermap_file overrides", () => {
    const cfg = validateRetrocastConfig({ ...base, downstreams_file: "a.json", tiermap_file: "b.json" });
    expect(cfg.downstreams_file).toBe("a.json");
    expect(cfg.tiermap_file).toBe("b.json");
  });

  it("rejects an empty dates array", () => {
    expect(() => validateRetrocastConfig({ ...base, dates: [] })).toThrow(/dates/);
  });

  it("rejects a non-string player_model", () => {
    expect(() => validateRetrocastConfig({ ...base, player_model: 5 })).toThrow(/player_model/);
  });

  it("rejects a non-positive horizon_days", () => {
    expect(() => validateRetrocastConfig({ ...base, horizon_days: 0 })).toThrow(/horizon_days/);
  });

  it("rejects a missing out_dir", () => {
    const { out_dir, ...rest } = base;
    expect(() => validateRetrocastConfig(rest)).toThrow(/out_dir/);
  });
});
