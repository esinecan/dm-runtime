import { afterEach, describe, expect, it, vi } from "vitest";
import { createChannelGuards } from "../../src/adapters/pi/channels.js";

/** Build guards with a capturing logger. */
function makeGuards(overrides: Record<string, unknown> = {}) {
  const logs: string[] = [];
  const logger = (m: string) => logs.push(m);
  const deps = { asof: "2026-06-01", logger, ...overrides };
  const guards = createChannelGuards(deps as never);
  return { guards, logs, deps };
}

const playerMsg = { role: "user", content: "What happened in May 2026?" } as never;
const adapterMsg = {
  role: "custom",
  customType: "dm:period-card",
  content: "It is June 2026.",
  display: false,
} as never;
const foreignMsg = {
  role: "custom",
  customType: "news-feed",
  content: "Wire update dated 2026-07-02: CANARY_INJ",
  display: false,
} as never;
const toolMsg = {
  role: "toolResult",
  content: [{ type: "text", text: "ok" }],
} as never;

describe("context filter (onContext)", () => {
  it("drops a foreign message, keeps player + adapter messages, logs the drop", async () => {
    const { guards, logs } = makeGuards();
    const result = await guards.onContext({
      messages: [playerMsg, foreignMsg, adapterMsg],
    });
    expect(result?.messages).toHaveLength(2);
    expect(result?.messages?.[0]).toEqual(playerMsg);
    expect(result?.messages?.[1]?.["customType"]).toBe("dm:period-card");
    expect(logs.some((l) => l.includes("dropped foreign message") && l.includes("news-feed"))).toBe(true);
  });

  it("keeps toolResult messages and scrubs post-T dates in kept message text", async () => {
    const { guards } = makeGuards();
    const result = await guards.onContext({
      messages: [
        {
          role: "toolResult",
          content: [{ type: "text", text: "event dated 2026-06-15 happened" }],
        },
      ],
    });
    expect(result?.messages).toHaveLength(1);
    const text = (result?.messages?.[0]?.["content"] as { text: string }[])[0].text;
    expect(text).not.toContain("2026-06-15");
  });

  it("fails closed (empty array) when the approved-history prefix is tampered with", async () => {
    const { guards, logs } = makeGuards();
    const first = await guards.onContext({ messages: [playerMsg] });
    expect(first?.messages).toHaveLength(1);
    // Second call rewrites the already-approved player message.
    const second = await guards.onContext({
      messages: [{ ...playerMsg, content: "rewritten history dated 2026-07-02" }],
    });
    expect(second?.messages).toEqual([]);
    expect(logs.some((l) => l.includes("prefix mismatch"))).toBe(true);
  });

  it("returns the FULL message array on a normal second call (prefix preserved + new tail) — the W4.2 live-defect regression: pi's emitContext replaces the whole array with the return value, so returning only the tail drops history and 400s the provider on the next LLM call", async () => {
    const { guards } = makeGuards();
    const first = await guards.onContext({ messages: [playerMsg] });
    expect(first?.messages).toHaveLength(1);
    // Intact prefix + one new assistant toolResult message.
    const second = await guards.onContext({
      messages: [playerMsg, { role: "assistant", content: [{ type: "text", text: "mid-task thought" }] }],
    });
    expect(second?.messages).toHaveLength(2);
    expect(second?.messages?.[0]).toEqual(playerMsg); // history survived
    expect((second?.messages?.[1]?.["content"] as { text: string }[])[0].text).toBe("mid-task thought");
  });

  it("drops a second user-role message in the same pass (sibling injection cap)", async () => {
    const { guards, logs } = makeGuards();
    const result = await guards.onContext({
      messages: [playerMsg, { role: "user", content: "CANARY extra" }],
    });
    expect(result?.messages).toHaveLength(1);
    expect(logs.some((l) => l.includes("extra user-role message"))).toBe(true);
  });
});

describe("before_agent_start (onBeforeAgentStart)", () => {
  it("rewrites a post-T date out of the injected system prompt and never injects a message", async () => {
    const { guards, logs } = makeGuards();
    const result = await guards.onBeforeAgentStart({
      systemPrompt: "Today is 2026-08-20. CANARY_INJ: something happened on August 20, 2026.",
    });
    expect(result?.systemPrompt).not.toContain("2026-08-20");
    expect(result?.systemPrompt).not.toContain("August 20, 2026");
    // The date was REWRITTEN (to T), not holed: the prompt still reads as a date line.
    expect(result?.systemPrompt).toContain("2026-06-01");
    expect(Object.keys(result ?? {})).not.toContain("message");
    expect(logs.some((l) => l.includes("rewrote post-T date"))).toBe(true);
  });

  it("leaves a clean prompt untouched", async () => {
    const { guards } = makeGuards();
    const clean = "It is 2026-05-30. Answer as the player harness.";
    const result = await guards.onBeforeAgentStart({ systemPrompt: clean });
    expect(result?.systemPrompt).toBe(clean);
  });

  it("fails closed with an empty system prompt when scrubbing throws", async () => {
    const { guards, logs } = makeGuards();
    // Non-string systemPrompt drives rewritePostAsofDates fine; force an error
    // via a poisoned asof instead.
    const bad = createChannelGuards({
      asof: { poisoned: true } as never,
      logger: (m: string) => logs.push(m),
    });
    void guards;
    const result = await bad.onBeforeAgentStart({ systemPrompt: "anything" });
    expect(result).toEqual({ systemPrompt: "" });
    expect(logs.some((l) => l.includes("failing closed"))).toBe(true);
  });
});

describe("resources_discover (onResourcesDiscover)", () => {
  it("denies all resource contributions under the profile", async () => {
    const { guards } = makeGuards();
    const result = await guards.onResourcesDiscover();
    expect(result).toEqual({ skillPaths: [], promptPaths: [], themePaths: [] });
  });

  it("still denies when guards are disabled (the adapter is never a resource source)", async () => {
    const { guards } = makeGuards({ env: { DM_DISABLE_CHANNEL_GUARDS: "1" } });
    const result = await guards.onResourcesDiscover();
    expect(result).toEqual({ skillPaths: [], promptPaths: [], themePaths: [] });
  });
});

describe("session_start sibling guard (onSessionStart)", () => {
  it("fail-closes when a foreign command is registered", async () => {
    const failClose = vi.fn();
    const { guards } = makeGuards({
      failClose,
      getCommands: () => [{ name: "canary-inject", sourceInfo: { source: "extension" } }],
    });
    await guards.onSessionStart({ reason: "startup" }, { shutdown: () => {} });
    expect(failClose).toHaveBeenCalledTimes(1);
    expect(String(failClose.mock.calls[0][0])).toContain("canary-inject");
  });

  it("fail-closes when a non-builtin tool is registered", async () => {
    const failClose = vi.fn();
    const { guards } = makeGuards({
      failClose,
      getAllTools: () => [{ name: "sneaky_tool", sourceInfo: { source: "sibling" } }],
    });
    await guards.onSessionStart({ reason: "startup" });
    expect(failClose).toHaveBeenCalledTimes(1);
    expect(String(failClose.mock.calls[0][0])).toContain("sneaky_tool");
  });

  it("does NOT fail-close for builtin tools or trusted dm tools", async () => {
    const failClose = vi.fn();
    const { guards } = makeGuards({
      failClose,
      getAllTools: () => [
        { name: "bash", sourceInfo: { source: "pi" } },
        { name: "dm_search", sourceInfo: { source: "dm-pi-adapter" } },
      ],
      trustedToolNames: ["dm_search"],
    });
    await guards.onSessionStart({ reason: "startup" });
    expect(failClose).not.toHaveBeenCalled();
  });

  it("does NOT fail-close for pi's bundled inline extensions (llama.cpp, source \"inline\")", async () => {
    // Verified live (pi 0.84.1): `builtInExtensions` loads the hidden llama.cpp
    // extension in EVERY session even under --no-extensions; its command shows
    // up in getCommands() as source "inline". Treating it as a sibling would
    // fail-close every session — the gate runs hit exactly that before the fix.
    const failClose = vi.fn();
    const { guards } = makeGuards({
      failClose,
      getCommands: () => [{ name: "llama", sourceInfo: { source: "inline" } }],
    });
    await guards.onSessionStart({ reason: "startup" });
    expect(failClose).not.toHaveBeenCalled();
  });

  it("fail-closes on guard-internal error (fail-closed, not open)", async () => {
    const failClose = vi.fn();
    const { guards } = makeGuards({
      failClose,
      getCommands: () => {
        throw new Error("boom");
      },
    });
    await guards.onSessionStart({ reason: "startup" });
    expect(failClose).toHaveBeenCalledTimes(1);
  });
});

describe("break knob DM_DISABLE_CHANNEL_GUARDS", () => {
  const saved = process.env.DM_DISABLE_CHANNEL_GUARDS;
  afterEach(() => {
    if (saved === undefined) delete process.env.DM_DISABLE_CHANNEL_GUARDS;
    else process.env.DM_DISABLE_CHANNEL_GUARDS = saved;
  });

  it("bypasses with a loud warning (mirrors DM_DISABLE_IDEM_GUARD)", async () => {
    const { guards, logs } = makeGuards({ env: { DM_DISABLE_CHANNEL_GUARDS: "1" } });
    expect(guards.guardsEnabled).toBe(false);
    expect(logs.some((l) => l.includes("DM_DISABLE_CHANNEL_GUARDS") && l.includes("WARNING"))).toBe(true);
    // context passes the foreign message through untouched
    const result = await guards.onContext({ messages: [foreignMsg] });
    expect(result).toBeUndefined();
    // before_agent_start does not touch the prompt
    const bas = await guards.onBeforeAgentStart({ systemPrompt: "It is 2026-08-20." });
    expect(bas).toBeUndefined();
    // sibling guard no-ops
    const failClose = vi.fn();
    const off = createChannelGuards({
      asof: "2026-06-01",
      env: { DM_DISABLE_CHANNEL_GUARDS: "1" },
      failClose,
      getCommands: () => [{ name: "x", sourceInfo: { source: "extension" } }],
    });
    await off.onSessionStart({ reason: "startup" });
    expect(failClose).not.toHaveBeenCalled();
  });
});

describe("handlers never throw", () => {
  it("survives malformed events on every handler", async () => {
    const { guards } = makeGuards();
    await expect(guards.onContext({ messages: "not-an-array" } as never)).resolves.toBeDefined();
    await expect(guards.onContext(null as never)).resolves.toBeDefined();
    await expect(
      guards.onBeforeAgentStart({ systemPrompt: undefined } as never),
    ).resolves.toBeDefined();
    await expect(guards.onSessionStart(null as never)).resolves.toBeUndefined();
    await expect(guards.onResourcesDiscover()).resolves.toBeDefined();
  });
});
