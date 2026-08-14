import { describe, expect, it, vi } from "vitest";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ResponseCache } from "../../src/cache.js";
import { validateTiermap } from "../../src/config.js";
import { REDACTION } from "../../src/scrub.js";
import { createRequestHandler } from "../../src/adapters/pi/request.js";
import type { RequestHandlerDeps, ToolCallEvent } from "../../src/adapters/pi/request.js";
import { createResultHandler } from "../../src/adapters/pi/result.js";
import type {
  ResultHandlerDeps,
  ToolResultEvent,
} from "../../src/adapters/pi/result.js";
import { InFlightRegistry } from "../../src/adapters/pi/state.js";

const ASOF = "2026-06-02";

/** In-memory tiermap: forwarded idempotent, forwarded non-idempotent, reroute, native. */
function tiermap(): Record<string, unknown> {
  return {
    tabular_query: {
      tier: "1b",
      strategy: "requery",
      params: { set: { until: "{asof}" } },
    },
    read: { tier: 0, strategy: "passthrough", idempotency: "non_idem_local" },
    bash: { tier: 0, strategy: "passthrough", idempotency: "non_idem_local", workspaceTool: true },
    weather_lookup: { tier: "1a", strategy: "passthrough" }, // idempotent by default
    websearch: {
      tier: "1b",
      strategy: "resource",
      params: { nativeTool: "dm_search", argMap: { query: "query" } },
    },
    dm_search: { tier: "1b", strategy: "native" },
  };
}

interface Rig {
  resultDeps: ResultHandlerDeps;
  requestDeps: RequestHandlerDeps;
  registry: InFlightRegistry;
  cache: ResponseCache;
  cacheDir: string;
  executor: ReturnType<typeof vi.fn>;
  logs: string[];
  tmpDirs: string[];
}

function makeRig(overrides: Partial<ResultHandlerDeps> = {}): Rig {
  const logs: string[] = [];
  const tmpDirs: string[] = [];
  const cacheDir = mkdtempSync(join(tmpdir(), "dm-pi-result-"));
  tmpDirs.push(cacheDir);
  const cache = new ResponseCache(join(cacheDir, "cache"));
  const registry = new InFlightRegistry();
  const executor = vi.fn(
    async (_name: string, _args: Record<string, unknown>): Promise<CallToolResult> => ({
      content: [{ type: "text", text: "native output" }],
    }),
  );
  const shared = {
    tiermap: validateTiermap(tiermap()),
    asof: ASOF,
    scrubEnabled: true,
    logger: (m: string) => logs.push(m),
  };
  const requestDeps: RequestHandlerDeps = {
    ...shared,
    executeNative: executor as unknown as RequestHandlerDeps["executeNative"],
    cache,
    registry,
  };
  const resultDeps: ResultHandlerDeps = {
    ...shared,
    cache,
    registry,
    ...overrides,
  };
  return { resultDeps, requestDeps, registry, cache, cacheDir, executor, logs, tmpDirs };
}

function callEvent(
  toolCallId: string,
  toolName: string,
  input: Record<string, unknown>,
): ToolCallEvent {
  return { toolCallId, toolName, input };
}

function resultEvent(
  toolCallId: string,
  toolName: string,
  content: unknown[],
): ToolResultEvent {
  return {
    type: "tool_result",
    toolCallId,
    toolName,
    input: {},
    content: content as ToolResultEvent["content"],
    isError: false,
  };
}

function closeRig(rig: Rig): void {
  for (const dir of rig.tmpDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("pi result handler (W3.2)", () => {
  it("forwarded idempotent call: scrubbed content returned, cache written with the canonical key", async () => {
    const rig = makeRig();
    const request = createRequestHandler(rig.requestDeps);
    const handler = createResultHandler(rig.resultDeps);

    // Request leg: requery forwards with the bound injected and registers the plan.
    const input = { query: "oil price", until: "2027-01-01" };
    await expect(request(callEvent("tc-1", "tabular_query", input))).resolves.toBeUndefined();
    expect(input).toEqual({ query: "oil price", until: ASOF });
    expect(rig.registry.size).toBe(1);

    // Result leg: post-T date in the raw content must be redacted for the model.
    const res = await handler(
      resultEvent("tc-1", "tabular_query", [
        { type: "text", text: "row dated 2026-08-14 close 91.2" },
      ]),
    );
    expect(res?.content).toEqual([
      { type: "text", text: `row dated ${REDACTION} close 91.2` },
    ]);

    // Cache written under (toolName, post-mutation canonical args, T).
    const expectedKey = rig.cache.key(
      "tabular_query",
      { until: ASOF, query: "oil price" }, // key order must not matter
      ASOF,
    );
    const stored = rig.cache.get(expectedKey) as CallToolResult;
    expect(stored.content).toEqual([{ type: "text", text: `row dated ${REDACTION} close 91.2` }]);
    // Registry entry consumed.
    expect(rig.registry.size).toBe(0);
    closeRig(rig);
  });

  it("G1.2 key-collision trio: same args+T identical key+bytes; different args or T differ", async () => {
    const rig = makeRig();
    const handler = createResultHandler(rig.resultDeps);

    const run = async (id: string, args: Record<string, unknown>) => {
      rig.registry.record(id, { toolName: "weather_lookup", args });
      return handler(resultEvent(id, "weather_lookup", [{ type: "text", text: `sunny 2026-08-14 ${JSON.stringify(args)}` }]));
    };

    const first = await run("a1", { city: "berlin" });
    const second = await run("a2", { city: "berlin" });
    // Same args + same T -> identical bytes from the two handler runs, and the
    // stored cache entry for that key equals both.
    expect(second?.content).toEqual(first?.content);
    const keySame = rig.cache.key("weather_lookup", { city: "berlin" }, ASOF);
    const storedSame = rig.cache.get(keySame) as CallToolResult;
    expect((storedSame.content[0] as { text: string }).text).toBe(
      (second?.content?.[0] as { text: string }).text,
    );

    // Different args -> different key, both cached.
    await run("b1", { city: "hamburg" });
    const keyOtherArgs = rig.cache.key("weather_lookup", { city: "hamburg" }, ASOF);
    expect(keyOtherArgs).not.toBe(keySame);
    expect(rig.cache.get(keyOtherArgs)).toBeDefined();

    // Same args + different T -> different key.
    const keyOtherT = rig.cache.key("weather_lookup", { city: "berlin" }, "2026-06-03");
    expect(keyOtherT).not.toBe(keySame);
    closeRig(rig);
  });

  it("reroute read-through: second identical rerouted call served byte-identical from cache, native executed once", async () => {
    const rig = makeRig();
    const request = createRequestHandler(rig.requestDeps);
    rig.executor.mockResolvedValue({
      content: [{ type: "text", text: "result mentioning 2026-09-30 explicitly" }],
    });
    const first = await request(callEvent("r1", "websearch", { query: "oil" }));
    const second = await request(callEvent("r2", "websearch", { query: "oil" }));
    expect(first).toEqual(second); // byte-identical (both scrubbed)
    expect(first).toEqual({
      block: true,
      reason: `result mentioning ${REDACTION} explicitly`,
    });
    expect(rig.executor).toHaveBeenCalledTimes(1); // second was a cache hit
    expect(rig.logs.some((m) => m.includes("reroute cache hit dm_search"))).toBe(true);
    closeRig(rig);
  });

  it("non_idem_local forwarded call: scrubbed, cache NOT written (W2 guard)", async () => {
    const rig = makeRig();
    const handler = createResultHandler(rig.resultDeps);
    rig.registry.record("n1", { toolName: "read", args: { path: "notes.txt" } });
    const res = await handler(
      resultEvent("n1", "read", [{ type: "text", text: "note from 2026-08-14" }]),
    );
    expect(res?.content).toEqual([{ type: "text", text: `note from ${REDACTION}` }]);
    // Guard fired: no file at all in the cache dir (nothing else was written).
    expect(readdirSync(join(rig.cacheDir, "cache"))).toEqual([]);
    closeRig(rig);
  });

  it("event with no registry entry: undefined, no cache write, no throw", async () => {
    const rig = makeRig();
    const handler = createResultHandler(rig.resultDeps);
    // Native dm_search result (never registered) and a totally unknown call.
    await expect(
      handler(resultEvent("x1", "dm_search", [{ type: "text", text: "native 2026-08-14" }])),
    ).resolves.toBeUndefined();
    await expect(
      handler(resultEvent("x2", "ghost_tool", [{ type: "text", text: "?" }])),
    ).resolves.toBeUndefined();
    expect(readdirSync(join(rig.cacheDir, "cache"))).toEqual([]);
    expect(rig.logs.some((m) => m.includes("no registry entry"))).toBe(true);
    closeRig(rig);
  });

  it("registry entry consumed exactly once; a duplicate forwarded result gets scrub-only, never cached twice", async () => {
    const rig = makeRig();
    const handler = createResultHandler(rig.resultDeps);
    rig.registry.record("c1", { toolName: "weather_lookup", args: { city: "oslo" } });
    await handler(resultEvent("c1", "weather_lookup", [{ type: "text", text: "rain" }]));
    expect(rig.registry.consume("c1")).toBeUndefined();
    const cachedAfterFirst = readdirSync(join(rig.cacheDir, "cache"));
    // Duplicate: miss-path for a forwarded tool -> scrubbed content, no new cache write.
    const dup = await handler(
      resultEvent("c1", "weather_lookup", [{ type: "text", text: "rain on 2026-08-14" }]),
    );
    expect(dup?.content).toEqual([{ type: "text", text: `rain on ${REDACTION}` }]);
    expect(readdirSync(join(rig.cacheDir, "cache"))).toEqual(cachedAfterFirst);
    closeRig(rig);
  });

  it("evicted forwarded entry: miss-path still scrubs (no raw leak), still no cache write", async () => {
    const rig = makeRig();
    const handler = createResultHandler(rig.resultDeps);
    // Never recorded (simulates capacity eviction of a forwarded call's entry).
    const res = await handler(
      resultEvent("ev1", "weather_lookup", [{ type: "text", text: "forecast for 2026-08-14" }]),
    );
    expect(res?.content).toEqual([{ type: "text", text: `forecast for ${REDACTION}` }]);
    expect(readdirSync(join(rig.cacheDir, "cache"))).toEqual([]);
    expect(rig.logs.some((m) => m.includes("evicted forwarded"))).toBe(true);
    closeRig(rig);
  });

  it("capacity eviction does not throw and keeps the registry bounded", () => {
    const small = new InFlightRegistry(8);
    for (let i = 0; i < 200; i++) {
      small.record(`id-${i}`, { toolName: "t", args: { i } });
    }
    expect(small.size).toBeLessThanOrEqual(8);
    // The oldest entries were evicted; the newest survive.
    expect(small.consume("id-0")).toBeUndefined();
    expect(small.consume("id-199")).toBeDefined();
  });

  it("scrub crash fails closed: period-authentic substitute, raw content never returned", async () => {
    const rig = makeRig();
    const handler = createResultHandler(rig.resultDeps);
    rig.registry.record("s1", { toolName: "weather_lookup", args: { city: "berlin" } });
    // A text block whose text getter throws — scrubResult must crash on it.
    const boobyTrapped = { type: "text" } as Record<string, unknown>;
    Object.defineProperty(boobyTrapped, "text", {
      get() {
        throw new Error("scrub exploded");
      },
      enumerable: true,
    });
    const res = await handler(resultEvent("s1", "weather_lookup", [boobyTrapped]));
    expect(res?.isError).toBe(true);
    expect(res?.content).toEqual([
      { type: "text", text: "weather_lookup: unavailable" },
    ]);
    // Nothing cached either.
    expect(readdirSync(join(rig.cacheDir, "cache"))).toEqual([]);
    expect(rig.logs.some((m) => m.includes("failing closed"))).toBe(true);
    closeRig(rig);
  });

  it("cache write error: logged, scrubbed content still returned, no throw", async () => {
    const throwingCache = {
      key: () => "fixed-key",
      get: () => undefined,
      set: () => {
        throw new Error("disk full");
      },
    } as unknown as ResponseCache;
    const rig = makeRig({ cache: throwingCache });
    const handler = createResultHandler(rig.resultDeps);
    rig.registry.record("e1", { toolName: "weather_lookup", args: { city: "berlin" } });
    const res = await handler(
      resultEvent("e1", "weather_lookup", [{ type: "text", text: "fine but dated 2026-08-14" }]),
    );
    expect(res?.content).toEqual([{ type: "text", text: `fine but dated ${REDACTION}` }]);
    expect(rig.logs.some((m) => m.includes("disk full"))).toBe(true);
    closeRig(rig);
  });

  it("scrub disabled: returns undefined (raw result flows), mirrors the proxy's debug convention", async () => {
    const rig = makeRig({ scrubEnabled: false });
    const handler = createResultHandler(rig.resultDeps);
    rig.registry.record("d1", { toolName: "weather_lookup", args: { city: "berlin" } });
    const res = await handler(
      resultEvent("d1", "weather_lookup", [{ type: "text", text: "raw 2026-08-14" }]),
    );
    expect(res).toBeUndefined();
    // Convention: cache stores what the player sees (raw here), scrub-before-cache
    // still holds relative to the delivered bytes.
    const stored = rig.cache.get(
      rig.cache.key("weather_lookup", { city: "berlin" }, ASOF),
    ) as CallToolResult;
    expect(stored.content).toEqual([{ type: "text", text: "raw 2026-08-14" }]);
    closeRig(rig);
  });

  it("W4.1: forwarded workspace-tool result gets timestamp rewrite BEFORE the scrub; no marker in the listing line", async () => {
    const rig = makeRig();
    const handler = createResultHandler(rig.resultDeps);
    rig.registry.record("w1", { toolName: "bash", args: { command: "ls -l" } });
    const res = await handler(
      resultEvent("w1", "bash", [
        {
          type: "text",
          text: "-rw-r--r-- 1 user group  1234 Aug 14 10:30 notes.txt\n" +
            "prose dated 2026-08-14 stays for the scrub",
        },
      ]),
    );
    const text = (res?.content?.[0] as { text: string }).text;
    const [listing, prose] = text.split("\n");
    // Listing line: real month-day gone, plausible ≤T stamp in place, no marker.
    expect(listing).not.toContain("Aug 14");
    expect(listing).not.toContain(REDACTION);
    expect(listing).toMatch(
      /^[-rw][rwxsStT-]{9}[ \t]+\d+[ \t]+\S+[ \t]+\S+[ \t]+\d+[ \t]+[A-Z][a-z]{2}[ \t]{1,2}\d{1,2}[ \t]+\d{2}:\d{2}[ \t]+notes\.txt$/,
    );
    // Genuine document date still redacted by the scrub downstream.
    expect(prose).toContain(REDACTION);
    expect(prose).not.toContain("2026-08-14");
    closeRig(rig);
  });

  it("W4.1: timestampRewriteEnabled=false is the break knob — the real year-less mtime survives the scrub (the leak)", async () => {
    const rig = makeRig({ timestampRewriteEnabled: false });
    const handler = createResultHandler(rig.resultDeps);
    rig.registry.record("w2", { toolName: "bash", args: { command: "ls -l" } });
    const res = await handler(
      resultEvent("w2", "bash", [
        { type: "text", text: "-rw-r--r-- 1 user group  1234 Aug 14 10:30 notes.txt" },
      ]),
    );
    // The scrub alone cannot see year-less ls month-days (dm_search-only option
    // is off for forwarded tools), so the real date leaks in ls's own format.
    expect((res?.content?.[0] as { text: string }).text).toContain("Aug 14");
    closeRig(rig);
  });

  it("W4.1: only workspaceTool-flagged tools are rewritten (the tiermap flag, never a name list)", async () => {
    const rig = makeRig();
    const handler = createResultHandler(rig.resultDeps);
    rig.registry.record("w3", { toolName: "weather_lookup", args: { city: "berlin" } });
    const res = await handler(
      resultEvent("w3", "weather_lookup", [
        { type: "text", text: "-rw-r--r-- 1 user group  1234 Aug 14 10:30 notes.txt" },
      ]),
    );
    // weather_lookup is not a workspace tool: no rewrite, no redaction of the
    // year-less month-day — the flag decides the boundary, not the string.
    expect((res?.content?.[0] as { text: string }).text).toContain("Aug 14");
    closeRig(rig);
  });

  it("W4.1: evicted forwarded workspace entry (miss path) still rewrites before scrubbing", async () => {
    const rig = makeRig();
    const handler = createResultHandler(rig.resultDeps);
    // Never recorded — simulates capacity eviction of a forwarded bash call.
    const res = await handler(
      resultEvent("w4", "bash", [
        { type: "text", text: "-rw-r--r-- 1 user group  1234 Aug 14 10:30 notes.txt" },
      ]),
    );
    const text = (res?.content?.[0] as { text: string }).text;
    expect(text).not.toContain("Aug 14");
    expect(text).not.toContain(REDACTION);
    expect(rig.logs.some((m) => m.includes("evicted forwarded"))).toBe(true);
    closeRig(rig);
  });
});
