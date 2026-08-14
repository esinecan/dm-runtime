import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildDepsFromEnv, createDmExtension, ExtensionLoadError } from "../../src/adapters/pi/extension.js";

/**
 * W3.5 offline tests: deps construction from env (fail-closed load) and the
 * handler-registration map (all seven DM-contract events wired against the
 * registration calls, never by running pi). All native HTTP goes through the
 * mock fetcher (DM_NATIVE_HTTP=mock) so nothing here touches the network.
 */

const BASE_ENV = {
  DM_ASOF: "2026-06-01",
  DM_NATIVE_HTTP: "mock",
};

/** A pilot-shaped tiermap written to a temp repo root. */
function makeConfigDir(
  root: string,
  tiermap: unknown = {
    webfetch: {
      tier: 2,
      strategy: "resource",
      params: { nativeTool: "dm_wayback_fetch", argMap: { url: "url" } },
    },
    websearch: {
      tier: "1b",
      strategy: "resource",
      params: { nativeTool: "dm_search", argMap: { query: "query" } },
    },
    bash: { tier: 0, strategy: "passthrough", idempotency: "non_idem_local" },
    dm_wayback_fetch: { tier: 2, strategy: "native" },
    dm_market_daily: { tier: "1a", strategy: "native" },
    dm_search: { tier: "1b", strategy: "native" },
  },
): { root: string; tiermapPath: string } {
  mkdirSync(join(root, "config", "pi-pilot"), { recursive: true });
  const tiermapPath = join(root, "config", "pi-pilot", "tiermap.json");
  writeFileSync(tiermapPath, JSON.stringify(tiermap), "utf8");
  return { root, tiermapPath };
}

const roots: string[] = [];

function makeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "dm-ext-test-"));
  roots.push(root);
  return root;
}

afterEach(() => {
  while (roots.length > 0) {
    rmSync(roots.pop()!, { recursive: true, force: true });
  }
});

describe("buildDepsFromEnv (fail-closed load)", () => {
  it("loads a valid config: asof, validated tiermap, writable cache, native tools", () => {
    // The pilot-shaped fixture maps dm_search, which fail-closes without
    // BRAVE_API_KEY (asserted separately below) — a valid config therefore
    // carries the key, exactly like a real pilot run.
    const { root, tiermapPath } = makeConfigDir(makeRoot());
    const deps = buildDepsFromEnv(
      { ...BASE_ENV, BRAVE_API_KEY: "test-key", DM_TIERMAP: tiermapPath, DM_CACHE_DIR: join(root, "cache") },
      { repoRoot: root },
    );
    expect(deps.asof).toBe("2026-06-01");
    expect(Object.keys(deps.tiermap)).toContain("webfetch");
    expect(deps.tiermap["dm_search"]?.strategy).toBe("native");
    expect(deps.nativeByExposed.get("dm_search")).toBeDefined();
    expect(deps.nativeByExposed.get("dm_wayback_fetch")).toBeDefined();
    expect(deps.nativeByExposed.get("dm_market_daily")).toBeDefined();
    expect(deps.scrubEnabled).toBe(true);
  });

  it("resolves the default tiermap path (config/pi-pilot/tiermap.json) against the repo root", () => {
    const { root } = makeConfigDir(makeRoot());
    const deps = buildDepsFromEnv(
      { ...BASE_ENV, BRAVE_API_KEY: "test-key", DM_CACHE_DIR: join(root, "cache") },
      { repoRoot: root },
    );
    expect(deps.tiermapPath).toBe(join(root, "config", "pi-pilot", "tiermap.json"));
    expect(Object.keys(deps.tiermap).length).toBeGreaterThan(0);
  });

  it("aborts fail-closed when DM_ASOF is missing", () => {
    const { root, tiermapPath } = makeConfigDir(makeRoot());
    expect(() =>
      buildDepsFromEnv(
        { DM_TIERMAP: tiermapPath, DM_CACHE_DIR: join(root, "cache") },
        { repoRoot: root },
      ),
    ).toThrow(ExtensionLoadError);
  });

  it("aborts fail-closed when DM_ASOF is not an ISO date", () => {
    const { root, tiermapPath } = makeConfigDir(makeRoot());
    expect(() =>
      buildDepsFromEnv(
        { ...BASE_ENV, DM_ASOF: "June 1, 2026", DM_TIERMAP: tiermapPath, DM_CACHE_DIR: join(root, "cache") },
        { repoRoot: root },
      ),
    ).toThrow(/DM_ASOF/);
  });

  it("aborts fail-closed on an unreadable tiermap path", () => {
    const root = makeRoot();
    expect(() =>
      buildDepsFromEnv(
        { ...BASE_ENV, DM_TIERMAP: join(root, "nope", "tiermap.json"), DM_CACHE_DIR: join(root, "cache") },
        { repoRoot: root },
      ),
    ).toThrow(/cannot read/);
  });

  it("aborts fail-closed on a semantically invalid tiermap (bad strategy)", () => {
    const { root, tiermapPath } = makeConfigDir(makeRoot(), {
      webfetch: { tier: 9 as unknown as 0, strategy: "passthrough" },
    });
    expect(() =>
      buildDepsFromEnv(
        { ...BASE_ENV, DM_TIERMAP: tiermapPath, DM_CACHE_DIR: join(root, "cache") },
        { repoRoot: root },
      ),
    ).toThrow(ExtensionLoadError);
  });

  it("aborts fail-closed on an unwritable cache dir (a file occupies the path)", () => {
    const { root, tiermapPath } = makeConfigDir(makeRoot());
    const blocker = join(root, "cache");
    writeFileSync(blocker, "i am a file", "utf8");
    expect(() =>
      buildDepsFromEnv({ ...BASE_ENV, DM_TIERMAP: tiermapPath, DM_CACHE_DIR: blocker }, { repoRoot: root }),
    ).toThrow(/cache dir/i);
  });

  it("aborts fail-closed when the tiermap maps dm_search without BRAVE_API_KEY", () => {
    const { root, tiermapPath } = makeConfigDir(makeRoot());
    expect(() =>
      buildDepsFromEnv(
        { ...BASE_ENV, DM_TIERMAP: tiermapPath, DM_CACHE_DIR: join(root, "cache") },
        { repoRoot: root },
      ),
    ).toThrow(/BRAVE_API_KEY/);
  });

  it("accepts dm_search when BRAVE_API_KEY is present", () => {
    const { root, tiermapPath } = makeConfigDir(makeRoot());
    const deps = buildDepsFromEnv(
      { ...BASE_ENV, BRAVE_API_KEY: "test-key", DM_TIERMAP: tiermapPath, DM_CACHE_DIR: join(root, "cache") },
      { repoRoot: root },
    );
    expect(deps.nativeByExposed.get("dm_search")).toBeDefined();
  });
});

/** Recording fake of pi's ExtensionAPI subset. */
function makePi() {
  const events = new Map<string, unknown[]>();
  const tools: { name: string; parameters: unknown }[] = [];
  const calls: { events: string[]; tools: string[] } = { events: [], tools: [] };
  const pi = {
    on(event: string, handler: unknown) {
      events.set(event, [...(events.get(event) ?? []), handler]);
    },
    registerTool(tool: { name: string; parameters: unknown }) {
      tools.push(tool);
      calls.tools.push(tool.name);
    },
    getCommands: () => [],
    getAllTools: () => [],
    // deno-lint-ignore no-explicit-any
  } as never as Record<string, unknown>;
  return { pi, events, tools, calls };
}

function validDeps(root: string, tiermapPath: string) {
  return buildDepsFromEnv(
    { ...BASE_ENV, BRAVE_API_KEY: "test-key", DM_TIERMAP: tiermapPath, DM_CACHE_DIR: join(root, "cache") },
    { repoRoot: root },
  );
}

describe("handler registration map (all seven events wired)", () => {
  it("registers exactly the seven DM-contract event handlers on one pi api", () => {
    const root = makeRoot();
    const { tiermapPath } = makeConfigDir(root);
    const deps = validDeps(root, tiermapPath);
    const { pi, events } = makePi();
    const report = createDmExtension(pi as never, deps);

    const expected = [
      "tool_call",
      "tool_result",
      "before_provider_request",
      "before_agent_start",
      "context",
      "resources_discover",
      "session_start",
    ];
    expect([...events.keys()].sort()).toEqual([...expected].sort());
    expect(report.events.sort()).toEqual([...expected].sort());
    // one handler each, no accidental double-registration
    for (const name of expected) {
      expect(events.get(name)).toHaveLength(1);
    }
  });

  it("registers the three dm_* natives plus the two resource-tier tools as player-callable", () => {
    const root = makeRoot();
    const { tiermapPath } = makeConfigDir(root);
    const deps = validDeps(root, tiermapPath);
    const { pi, tools } = makePi();
    const report = createDmExtension(pi as never, deps);

    expect(report.registeredTools.sort()).toEqual(
      ["dm_market_daily", "dm_search", "dm_wayback_fetch", "webfetch", "websearch"].sort(),
    );
    // every registered tool has a JSON-schema parameters object and an execute
    for (const t of tools) {
      const schema = t.parameters as { type?: string; properties?: unknown };
      expect(schema["type"]).toBe("object");
      expect(typeof (t as { execute?: unknown }).execute).toBe("function");
    }
    // resource-tier schema is derived via the inverse argMap (url/query required)
    const webfetch = tools.find((t) => t.name === "webfetch")!.parameters as {
      required?: string[];
      properties?: Record<string, unknown>;
    };
    expect(webfetch.required).toEqual(["url"]);
    expect(Object.keys(webfetch.properties ?? {})).toEqual(["url"]);
  });

  it("skips pi builtin names (no duplicate registration of bash/read/...)", () => {
    const root = makeRoot();
    const { tiermapPath } = makeConfigDir(root);
    const deps = validDeps(root, tiermapPath);
    const { pi, calls } = makePi();
    createDmExtension(pi as never, deps);
    expect(calls.tools).not.toContain("bash");
  });

  it("built dm tool bodies serve frozen, scrubbed, cached content offline (mock fetcher)", async () => {
    const root = makeRoot();
    const { tiermapPath } = makeConfigDir(root);
    const deps = validDeps(root, tiermapPath);
    const { pi, tools } = makePi();
    createDmExtension(pi as never, deps);

    const search = tools.find((t) => t.name === "dm_search") as unknown as {
      execute: (id: string, params: Record<string, unknown>) => Promise<{ content: { text: string }[] }>;
    };
    const first = await search.execute("t1", { query: "example query" });
    const text = first.content.map((c) => c.text).join("\n");
    // mock fetcher serves period-safe payloads; scrubber leaves them intact
    expect(text).not.toMatch(/20[2-9]\d-(0[7-9]|1[0-2])-\d{2}/); // no post-T ISO dates
    // second identical call is a cache hit serving the same bytes
    const second = await search.execute("t2", { query: "example query" });
    expect(second.content.map((c) => c.text).join("\n")).toBe(text);
  });
});
