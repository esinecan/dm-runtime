import { describe, expect, it } from "vitest";
import {
  buildPiMcpConfig,
  buildPiPrimeArgs,
  buildPiRunArgs,
  buildPiToolsAllowlist,
  buildPiUserPrompt,
  buildPlayerPrompt,
  buildToolsAllowlist,
  extractFinalResultText,
  extractInitTools,
  extractPiFinalResultText,
  extractPiToolCallCounts,
  extractPiToolInventory,
  extractPredictionsBlock,
  extractToolCallCounts,
  extractToolInventory,
  formatPiArgsForLog,
  parseStreamJsonLines,
  redactArgsList,
  redactSecret,
  requiresBraveApiKey,
  resolveCacheDir,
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

describe("extractToolCallCounts", () => {
  it("counts tool_use blocks per name across assistant events", () => {
    const lines = [
      {
        type: "assistant",
        message: {
          content: [
            { type: "tool_use", name: "mcp__dmproxy__dm_search", input: { query: "AAPL" } },
            { type: "text", text: "researching" },
          ],
        },
      },
      {
        type: "assistant",
        message: {
          content: [
            { type: "tool_use", name: "mcp__dmproxy__dm_search", input: { query: "MSFT" } },
            { type: "tool_use", name: "mcp__dmproxy__dm_market_daily", input: { ticker: "AAPL" } },
          ],
        },
      },
      { type: "result", result: "done" },
    ];
    expect(extractToolCallCounts(lines)).toEqual({
      mcp__dmproxy__dm_search: 2,
      mcp__dmproxy__dm_market_daily: 1,
    });
  });

  it("returns an empty object when no tool was ever called", () => {
    expect(extractToolCallCounts([{ type: "result", result: "x" }])).toEqual({});
  });
});

describe("extractPiToolCallCounts", () => {
  it("counts tool_execution_start events per toolName", () => {
    const lines = [
      { type: "tool_execution_start", toolName: "dm_market_daily", args: { ticker: "AAPL" } },
      { type: "tool_execution_start", toolName: "dm_search", args: { query: "x" } },
      { type: "tool_execution_start", toolName: "dm_market_daily", args: { ticker: "MSFT" } },
      { type: "tool_execution_end", toolName: "dm_market_daily" },
    ];
    expect(extractPiToolCallCounts(lines)).toEqual({ dm_market_daily: 2, dm_search: 1 });
  });

  it("returns an empty object when no tool was ever called", () => {
    expect(extractPiToolCallCounts([{ type: "turn_end" }])).toEqual({});
  });
});

describe("requiresBraveApiKey", () => {
  it("is true when the tiermap maps dm_search", () => {
    expect(requiresBraveApiKey({ dm_search: { tier: "1b", strategy: "native" } })).toBe(true);
  });

  it("is false when the tiermap does not map dm_search", () => {
    expect(requiresBraveApiKey({ dm_market_daily: {} })).toBe(false);
    expect(requiresBraveApiKey({})).toBe(false);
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

  it("defaults player_harness to claude and leaves pi fields at their defaults", () => {
    const cfg = validateRetrocastConfig(base);
    expect(cfg.player_harness).toBe("claude");
    expect(cfg.pi_provider).toBe("deepseek");
    expect(cfg.pi_model).toBe(process.env.DEEPSEEK_MODEL || "deepseek-flash");
    expect(cfg.pi_cache_dir).toBe(".cache");
  });

  it("defaults cache_dir to .cache (persistent, shared world — item 4b)", () => {
    const cfg = validateRetrocastConfig(base);
    expect(cfg.cache_dir).toBe(".cache");
  });

  it("respects an explicit cache_dir override, including the ephemeral sentinel", () => {
    expect(validateRetrocastConfig({ ...base, cache_dir: ".cache-custom" }).cache_dir).toBe(".cache-custom");
    expect(validateRetrocastConfig({ ...base, cache_dir: "ephemeral" }).cache_dir).toBe("ephemeral");
  });

  it("accepts player_harness: pi", () => {
    const cfg = validateRetrocastConfig({ ...base, player_harness: "pi" });
    expect(cfg.player_harness).toBe("pi");
  });

  it("respects explicit pi_provider/pi_model/pi_cache_dir overrides", () => {
    const cfg = validateRetrocastConfig({
      ...base,
      player_harness: "pi",
      pi_provider: "someprovider",
      pi_model: "some-model",
      pi_cache_dir: ".cache-custom",
    });
    expect(cfg.pi_provider).toBe("someprovider");
    expect(cfg.pi_model).toBe("some-model");
    expect(cfg.pi_cache_dir).toBe(".cache-custom");
  });

  it("rejects an invalid player_harness value", () => {
    expect(() => validateRetrocastConfig({ ...base, player_harness: "gemini" })).toThrow(/player_harness/);
  });
});

describe("buildPiUserPrompt", () => {
  it("never mentions retrocast/simulation/archive framing words", () => {
    const prompt = buildPiUserPrompt();
    const forbidden = /retrocast|simulation|evaluation|archive|wayback|snapshot|DM_ASOF|cutoff/i;
    expect(prompt).not.toMatch(forbidden);
  });

  it("is a non-empty string (pi -p requires a prompt)", () => {
    expect(typeof buildPiUserPrompt()).toBe("string");
    expect(buildPiUserPrompt().length).toBeGreaterThan(0);
  });
});

describe("buildPiToolsAllowlist", () => {
  it("returns tiermap keys verbatim, sorted (no server prefix, unlike the claude path)", () => {
    const tiermap = { dm_market_daily: {}, dm_wayback_fetch: {} };
    expect(buildPiToolsAllowlist(tiermap)).toEqual(["dm_market_daily", "dm_wayback_fetch"]);
  });
});

describe("buildPiMcpConfig", () => {
  it("configures exactly one server (dmproxy) with direct tools, no prefix, and the proxy tool hidden", () => {
    const cfg = buildPiMcpConfig({
      proxyBin: "C:/repo/dist/index.js",
      proxyEnv: { DM_ASOF: "2026-06-02", DM_CONFIG_DIR: "C:/tmp/config", DM_CACHE_DIR: "C:/tmp/cache" },
    });
    expect(Object.keys(cfg.mcpServers)).toEqual(["dmproxy"]);
    expect(cfg.settings).toEqual({ toolPrefix: "none", disableProxyTool: true });
    expect(cfg.mcpServers.dmproxy).toEqual({
      command: "node",
      args: ["C:/repo/dist/index.js"],
      env: { DM_ASOF: "2026-06-02", DM_CONFIG_DIR: "C:/tmp/config", DM_CACHE_DIR: "C:/tmp/cache" },
      lifecycle: "eager",
      directTools: true,
    });
  });
});

describe("buildPiPrimeArgs", () => {
  const args = buildPiPrimeArgs({ provider: "deepseek", model: "deepseek-flash", apiKey: "sk-super-secret" });

  it("passes the literal api key value (not the env var name)", () => {
    expect(args).toContain("sk-super-secret");
    expect(args).not.toContain("DEEPSEEK_API_KEY");
  });

  it("disables all tools and skips session persistence — infrastructure only, no research task", () => {
    expect(args).toContain("--no-tools");
    expect(args).toContain("--no-session");
    expect(args).not.toContain("--tools");
    expect(args).not.toContain("--system-prompt");
  });

  it("loads only the pi-mcp-adapter extension", () => {
    expect(args).toContain("--no-extensions");
    const eIndex = args.indexOf("-e");
    expect(eIndex).toBeGreaterThanOrEqual(0);
    expect(args[eIndex + 1]).toMatch(/pi-mcp-adapter/);
  });

  it("requests json output mode", () => {
    const modeIndex = args.indexOf("--mode");
    expect(args[modeIndex + 1]).toBe("json");
  });
});

describe("buildPiRunArgs", () => {
  const args = buildPiRunArgs({
    provider: "deepseek",
    model: "deepseek-flash",
    apiKey: "sk-super-secret",
    systemPrompt: "Today is 2026-06-02. Research AAPL.",
    userPrompt: "Begin now.",
    toolsAllowlist: ["dm_market_daily", "dm_wayback_fetch"],
    sessionDir: "C:/tmp/pi-sessions",
  });

  it("passes the literal api key value", () => {
    expect(args).toContain("sk-super-secret");
  });

  it("uses a full --system-prompt replacement, not --append-system-prompt", () => {
    const idx = args.indexOf("--system-prompt");
    expect(idx).toBeGreaterThanOrEqual(0);
    expect(args[idx + 1]).toBe("Today is 2026-06-02. Research AAPL.");
    expect(args).not.toContain("--append-system-prompt");
  });

  it("passes an exclusive --tools allowlist excluding the mcp gateway tool, and no --no-tools", () => {
    const idx = args.indexOf("--tools");
    expect(args[idx + 1]).toBe("dm_market_daily,dm_wayback_fetch");
    expect(args).not.toContain("--no-tools");
    expect(args).not.toContain("mcp");
  });

  it("disables built-in tools and persists the session", () => {
    expect(args).toContain("--no-builtin-tools");
    const idx = args.indexOf("--session-dir");
    expect(args[idx + 1]).toBe("C:/tmp/pi-sessions");
    expect(args).not.toContain("--no-session");
  });
});

describe("redactSecret / redactArgsList / formatPiArgsForLog", () => {
  it("replaces every occurrence of the secret with a fixed marker", () => {
    expect(redactSecret("--api-key sk-abc123 --model x sk-abc123", "sk-abc123")).toBe(
      "--api-key <redacted> --model x <redacted>",
    );
  });

  it("is a no-op when the secret is empty/undefined", () => {
    expect(redactSecret("hello", "")).toBe("hello");
    expect(redactSecret("hello", undefined)).toBe("hello");
  });

  it("redacts the secret out of a full constructed argv (the real never-persist-the-key path)", () => {
    const args = buildPiRunArgs({
      provider: "deepseek",
      model: "deepseek-flash",
      apiKey: "sk-super-secret",
      systemPrompt: "Today is 2026-06-02.",
      userPrompt: "Begin now.",
      toolsAllowlist: ["dm_market_daily"],
      sessionDir: "C:/tmp/pi-sessions",
    });
    const safe = redactArgsList(args, "sk-super-secret");
    expect(safe.join(" ")).not.toContain("sk-super-secret");
    expect(safe).toContain("<redacted>");
  });

  it("quotes args containing whitespace when formatting for a log line", () => {
    const rendered = formatPiArgsForLog(["--system-prompt", "Today is 2026-06-02. Research AAPL.", "--no-tools"]);
    expect(rendered).toBe('--system-prompt "Today is 2026-06-02. Research AAPL." --no-tools');
  });
});

describe("extractPiFinalResultText", () => {
  const streamText = [
    JSON.stringify({ type: "session", id: "x" }),
    JSON.stringify({
      type: "message_end",
      message: {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "internal reasoning, not the answer" },
          { type: "text", text: '```json\n[{"instrument":"AAPL","direction":"up"}]\n```' },
        ],
      },
    }),
  ].join("\n");

  it("joins only text-type content parts from the last assistant message_end, skipping thinking", () => {
    const lines = parseStreamJsonLines(streamText);
    const text = extractPiFinalResultText(lines);
    expect(text).toContain('"instrument":"AAPL"');
    expect(text).not.toContain("internal reasoning");
  });

  it("picks the LAST assistant message_end when several are present", () => {
    const lines = [
      { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "first" }] } },
      { type: "message_end", message: { role: "user", content: [{ type: "text", text: "ignored" }] } },
      { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "second" }] } },
    ];
    expect(extractPiFinalResultText(lines)).toBe("second");
  });

  it("returns null when there is no assistant message_end event", () => {
    expect(extractPiFinalResultText([{ type: "turn_end" }])).toBeNull();
  });

  it("returns null when the assistant's final content has no text parts", () => {
    const lines = [{ type: "message_end", message: { role: "assistant", content: [{ type: "thinking", thinking: "x" }] } }];
    expect(extractPiFinalResultText(lines)).toBeNull();
  });
});

describe("extractPiToolInventory", () => {
  it("collects distinct toolName values from tool_execution_start events, sorted", () => {
    const lines = [
      { type: "tool_execution_start", toolName: "dm_market_daily", args: { ticker: "AAPL" } },
      { type: "tool_execution_start", toolName: "dm_wayback_fetch", args: {} },
      { type: "tool_execution_start", toolName: "dm_market_daily", args: { ticker: "MSFT" } },
      { type: "tool_execution_end", toolName: "dm_market_daily" },
    ];
    expect(extractPiToolInventory(lines)).toEqual(["dm_market_daily", "dm_wayback_fetch"]);
  });

  it("returns an empty array when no tool was ever called", () => {
    expect(extractPiToolInventory([{ type: "turn_end" }])).toEqual([]);
  });
});
