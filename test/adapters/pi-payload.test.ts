import { describe, expect, it } from "vitest";
import {
  createPayloadHandler,
  REFUSED_PAYLOAD,
  type BeforeProviderRequestEvent,
  type PayloadHandlerDeps,
} from "../../src/adapters/pi/payload.js";

/**
 * W3.3 / G1.3 — the payload close. The OpenAI fixture copies the REAL zai/GLM
 * top-level key structure from docs/porting/pi-event-reach-map.md finding #1
 * (probe run c, 14.08.2026): model, messages, stream, prompt_cache_key,
 * prompt_cache_retention, stream_options, max_tokens, tools, tool_stream,
 * thinking, reasoning_effort — NO top-level `system`; the system prompt is a
 * role:"system" entry inside messages[]. The Anthropic fixture is the
 * synthesized twin: same governed content, top-level `system` string.
 */

const ASOF = "2026-06-02"; // T. 2026-06-02 is a Tuesday.
const REAL_DATE = "2026-08-14"; // the probe's wall-clock date (post-T).

/** The real zai/GLM key structure with ambient date + env content in system. */
function openAiFixture(): Record<string, unknown> {
  return {
    model: "glm-5.2",
    messages: [
      {
        role: "system",
        content:
          "You are pi, a coding agent.\n" +
          `Current local date: Friday, August 14, 2026.\n` +
          "Current working directory: C:\\Users\\yepis\\dev\\dm-runtime\n" +
          `ISO stamp: ${REAL_DATE}T14:35:19.928Z\n` +
          "Knowledge: history before June 1, 2026 may be cited.",
      },
      {
        role: "user",
        // Player speech: dates here are the player's own and must survive.
        content: `Today is ${REAL_DATE} and on August 15, 2026 something will happen.`,
      },
      {
        role: "assistant",
        content: "Understood.",
      },
    ],
    stream: true,
    prompt_cache_key: "session-abc",
    prompt_cache_retention: "24h",
    stream_options: { include_usage: true },
    max_tokens: 8192,
    tools: [
      {
        type: "function",
        function: {
          name: "bash",
          // A date inside a tool definition must pass byte-identical.
          description: `Run a shell command (added 2026-08-14).`,
          parameters: { type: "object", properties: { command: { type: "string" } } },
        },
      },
    ],
    tool_stream: true,
    thinking: { budget_tokens: 1024 },
    reasoning_effort: "medium",
  };
}

/** Synthesized Anthropic twin: top-level system string. */
function anthropicFixture(): Record<string, unknown> {
  return {
    model: "claude-4-sonnet",
    system:
      "You are pi, a coding agent.\n" +
      `Current local date: Friday, August 14, 2026.\n` +
      "cwd: /home/yepis/dev/dm-runtime",
    messages: [
      { role: "user", content: `What happened on ${REAL_DATE}?` },
    ],
    max_tokens: 1024,
    stream: true,
    tools: [
      { name: "bash", description: "Run a shell command", input_schema: { type: "object" } },
    ],
  };
}

function makeDeps(overrides: Partial<PayloadHandlerDeps> = {}): PayloadHandlerDeps {
  const logs: string[] = [];
  return {
    asof: ASOF,
    logger: (m) => logs.push(m),
    ...overrides,
  };
}

function event(payload: unknown): BeforeProviderRequestEvent {
  return { type: "before_provider_request", payload };
}

describe("pi payload handler (W3.3 / G1.3)", () => {
  it("OpenAI shape: system date rewritten to T, weekday corrected, env line dropped; everything else deep-equal", async () => {
    const deps = makeDeps();
    const handler = createPayloadHandler(deps);
    const input = openAiFixture();
    const snapshot = structuredClone(input);
    const result = (await handler(event(input))) as Record<string, unknown>;

    const sys = (result["messages"] as { role: string; content: string }[])[0]!;
    expect(sys.content).toContain(`Current local date: Tuesday, ${ASOF}.`);
    expect(sys.content).toContain(`ISO stamp: ${ASOF}`);
    // Pre-T month-name date is period-authentic and survives.
    expect(sys.content).toContain("history before June 1, 2026 may be cited");
    // No post-T real date, no real weekday, no cwd anywhere in system content.
    expect(sys.content).not.toContain("August");
    expect(sys.content).not.toContain(REAL_DATE);
    expect(sys.content).not.toContain("Friday");
    expect(sys.content).not.toMatch(/yepis|Users|dm-runtime/i);

    // Surgical: every top-level key except messages deep-equal; every
    // non-system message deep-equal; tools byte-identical despite the date in
    // the description.
    const { messages: _m, ...rest } = result;
    const { messages: _im, ...inputRest } = input;
    expect(rest).toStrictEqual(inputRest);
    expect(result["messages"]).toHaveLength(3);
    expect((result["messages"] as unknown[])[1]).toStrictEqual(input["messages"][1]);
    expect((result["messages"] as unknown[])[2]).toStrictEqual(input["messages"][2]);
    expect(result["tools"]).toStrictEqual(input["tools"]);

    // The input payload is never mutated.
    expect(input).toStrictEqual(snapshot);
  });

  it("Anthropic shape: top-level system rewritten the same way; messages and tools deep-equal", async () => {
    const deps = makeDeps();
    const handler = createPayloadHandler(deps);
    const input = anthropicFixture();
    const snapshot = structuredClone(input);
    const result = (await handler(event(input))) as Record<string, unknown>;

    expect(result["system"]).toBe(
      `You are pi, a coding agent.\nCurrent local date: Tuesday, ${ASOF}.`,
    );
    expect(result["messages"]).toStrictEqual(input["messages"]);
    expect(result["tools"]).toStrictEqual(input["tools"]);
    expect(result["model"]).toBe(input["model"]);
    expect(input).toStrictEqual(snapshot);
  });

  it("clean payload: returned unchanged (idempotent on clean input)", async () => {
    const deps = makeDeps();
    const handler = createPayloadHandler(deps);
    const input = {
      model: "glm-5.2",
      messages: [
        { role: "system", content: `Current local date: Tuesday, ${ASOF}.\nPlain instructions only.` },
        { role: "user", content: "hello" },
      ],
      tools: [],
    };
    const result = await handler(event(input));
    expect(result).toStrictEqual(input);
    // And idempotent: rewriting the rewrite changes nothing.
    const second = await handler(event(structuredClone(result)));
    expect(second).toStrictEqual(input);
  });

  it("unknown shape under strict: refused via safe substitution, never passed through", async () => {
    const deps = makeDeps(); // strict defaults to true
    const handler = createPayloadHandler(deps);
    const input = { model: "glm-5.2", totally: "different", payload: "shape" };
    const result = await handler(event(input));
    expect(result).toStrictEqual(structuredClone(REFUSED_PAYLOAD));
    expect(result).not.toStrictEqual(input);
    expect(JSON.stringify(result)).not.toContain("different");
  });

  it("unknown shape with strict=false: passes through unchanged (debug)", async () => {
    const deps = makeDeps({ strict: false });
    const handler = createPayloadHandler(deps);
    const input = { model: "x", noMessagesHere: true };
    const result = await handler(event(input));
    expect(result).toBeUndefined();
    expect(input).toEqual({ model: "x", noMessagesHere: true });
  });

  it("system entry that resists parsing under strict: refused, not passed through", async () => {
    const deps = makeDeps();
    const handler = createPayloadHandler(deps);
    const input = {
      model: "glm-5.2",
      messages: [
        { role: "system", content: { nested: "unparseable-shape" } },
        { role: "user", content: "hi" },
      ],
    };
    const result = await handler(event(input));
    expect(result).toStrictEqual(structuredClone(REFUSED_PAYLOAD));
    expect(JSON.stringify(result)).not.toContain("unparseable");
  });

  it("user content with dates is NOT rewritten (player's own speech)", async () => {
    const deps = makeDeps();
    const handler = createPayloadHandler(deps);
    const input = openAiFixture();
    const result = (await handler(event(input))) as Record<string, unknown>;
    const user = (result["messages"] as { role: string; content: string }[])[1]!;
    expect(user.content).toBe(
      `Today is ${REAL_DATE} and on August 15, 2026 something will happen.`,
    );
  });

  it("tool definitions pass byte-identical, including embedded post-T dates", async () => {
    const deps = makeDeps();
    const handler = createPayloadHandler(deps);
    const input = anthropicFixture();
    const result = (await handler(event(input))) as Record<string, unknown>;
    expect(JSON.stringify(result["tools"])).toBe(JSON.stringify(input["tools"]));
    // Anthropic fixture tools carry no date; assert on the OpenAI fixture too.
    const oai = openAiFixture();
    const oaiResult = (await handler(event(oai))) as Record<string, unknown>;
    expect(JSON.stringify(oaiResult["tools"])).toContain("2026-08-14");
    expect(oaiResult["tools"]).toStrictEqual(oai["tools"]);
  });

  it("OpenAI shape with array-part system content: each text part rewritten", async () => {
    const deps = makeDeps();
    const handler = createPayloadHandler(deps);
    const input = {
      model: "glm-5.2",
      messages: [
        {
          role: "system",
          content: [
            { type: "text", text: `Today is ${REAL_DATE}.` },
            { type: "text", text: "Be concise." },
          ],
        },
        { role: "user", content: "hi" },
      ],
    };
    const result = (await handler(event(input))) as Record<string, unknown>;
    const sys = (result["messages"] as { role: string; content: { type: string; text: string }[] })[0]!;
    expect(sys.content[0]!.text).toBe(`Today is ${ASOF}.`);
    expect(sys.content[1]!.text).toBe("Be concise.");
  });

  it("handler never throws: internal errors fail closed under strict", async () => {
    const deps = makeDeps();
    const handler = createPayloadHandler(deps);
    // structuredClone throws on non-cloneable payloads -> caught, fail closed.
    const input = { model: "glm-5.2", messages: [], fn: () => {} };
    const result = await handler(event(input));
    expect(result).toStrictEqual(structuredClone(REFUSED_PAYLOAD));
  });
});
