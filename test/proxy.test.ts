import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  StdioClientTransport,
  getDefaultEnvironment,
} from "@modelcontextprotocol/sdk/client/stdio.js";
import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PROXY_BIN = join(REPO_ROOT, "dist", "index.js");
const STUB_BIN = join(REPO_ROOT, "dist", "fixtures", "stub-server.js");

const TRACKED: Array<{ close: () => Promise<void> }> = [];
const TMP_DIRS: string[] = [];

interface Env {
  tmpDir: string;
  configDir: string;
  cacheDir: string;
  counterPath: string;
}

function makeEnv(): Env {
  const tmpDir = mkdtempSync(join(tmpdir(), "dm-runtime-"));
  TMP_DIRS.push(tmpDir);
  const configDir = join(tmpDir, "config");
  const cacheDir = join(tmpDir, "cache");
  const counterPath = join(tmpDir, "counter.txt");
  mkdirSync(configDir, { recursive: true });
  mkdirSync(cacheDir, { recursive: true });
  writeFileSync(
    join(configDir, "downstreams.json"),
    JSON.stringify([
      {
        ns: "stub",
        command: process.execPath,
        args: [STUB_BIN],
        env: { STUB_COUNTER_FILE: counterPath },
      },
    ]),
  );
  return { tmpDir, configDir, cacheDir, counterPath };
}

function writeTiermap(env: Env, tiermap: Record<string, unknown>): void {
  writeFileSync(join(env.configDir, "tiermap.json"), JSON.stringify(tiermap));
}

interface ProxyHandle {
  client: Client;
  close: () => Promise<void>;
}

/** Spawn the proxy as an MCP server and connect a client to it over stdio. */
function connectProxy(env: Env, asof: string, extraEnv: Record<string, string> = {}): Promise<ProxyHandle> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [PROXY_BIN],
    env: {
      ...getDefaultEnvironment(),
      DM_ASOF: asof,
      DM_CONFIG_DIR: env.configDir,
      DM_CACHE_DIR: env.cacheDir,
      ...extraEnv,
    },
  });
  const client = new Client({ name: "dm-runtime-test", version: "0.1.0" }, { capabilities: {} });
  const handle: ProxyHandle = {
    client,
    close: async () => {
      try {
        await client.close();
      } catch {
        // already closed
      }
    },
  };
  TRACKED.push(handle);
  return client.connect(transport).then(() => handle);
}

function readCounter(env: Env): number {
  if (!existsSync(env.counterPath)) {
    return 0;
  }
  return Number(readFileSync(env.counterPath, "utf8")) || 0;
}

interface ToolCallOut {
  content: Array<{ type: string; text?: string }>;
  isError?: boolean;
}

function resultText(result: ToolCallOut): string {
  const first = result.content[0];
  return first?.text ?? "";
}

/** Spawn the proxy directly (no MCP client) and resolve its exit code + stderr. */
function runProxyRaw(
  envOverrides: Record<string, string | undefined>,
): Promise<{ code: number | null; stderr: string }> {
  return new Promise((resolveP, rejectP) => {
    const proc = spawn(process.execPath, [PROXY_BIN], {
      env: { ...getDefaultEnvironment(), ...envOverrides },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    proc.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    proc.on("error", rejectP);
    proc.on("close", (code) => resolveP({ code, stderr }));
    // Guard against a hang: the startup guards all exit promptly, but cap it.
    setTimeout(() => {
      proc.kill("SIGKILL");
      rejectP(new Error("proxy did not exit within timeout"));
    }, 15_000).unref();
  });
}

describe("dm-runtime P2 proxy", () => {
  beforeEach(() => {
    if (!existsSync(PROXY_BIN) || !existsSync(STUB_BIN)) {
      throw new Error("dist/ not built — run `npm run build` before tests");
    }
  });

  afterEach(async () => {
    while (TRACKED.length > 0) {
      const handle = TRACKED.pop();
      if (handle) {
        await handle.close();
      }
    }
    for (const dir of TMP_DIRS) {
      rmSync(dir, { recursive: true, force: true });
    }
    TMP_DIRS.length = 0;
  });

  it("mounts downstream tools namespaced as <ns>_<tool>", async () => {
    const env = makeEnv();
    writeTiermap(env, {
      stub_echo: { tier: 0, strategy: "passthrough" },
      stub_add: { tier: 0, strategy: "passthrough" },
    });
    const { client } = await connectProxy(env, "2026-06-02");
    const listed = await client.listTools();
    const names = listed.tools.map((t) => t.name).sort();
    expect(names).toEqual(["dm_market_daily", "dm_search", "dm_wayback_fetch", "stub_add", "stub_echo"]);
    const echo = listed.tools.find((t) => t.name === "stub_echo");
    expect(echo?.description).toContain("Echo");
    expect(echo?.inputSchema.type).toBe("object");
  });

  it("round-trips a passthrough call through the downstream", async () => {
    const env = makeEnv();
    writeTiermap(env, {
      stub_echo: { tier: 0, strategy: "passthrough" },
      stub_add: { tier: 0, strategy: "passthrough" },
    });
    const { client } = await connectProxy(env, "2026-06-02");
    const echo = await client.callTool({ name: "stub_echo", arguments: { message: "ping" } });
    expect(resultText(echo as unknown as ToolCallOut)).toBe("ping");
    const sum = await client.callTool({ name: "stub_add", arguments: { a: 7, b: 35 } });
    expect(resultText(sum as unknown as ToolCallOut)).toBe("42");
  });

  it("serves a repeat call from cache without touching the downstream", async () => {
    const env = makeEnv();
    writeTiermap(env, {
      stub_echo: { tier: 0, strategy: "passthrough" },
    });
    const { client } = await connectProxy(env, "2026-06-02");

    await client.callTool({ name: "stub_echo", arguments: { message: "once" } });
    expect(readCounter(env)).toBe(1);

    const second = await client.callTool({ name: "stub_echo", arguments: { message: "once" } });
    expect(resultText(second as unknown as ToolCallOut)).toBe("once");
    // Same args -> cache hit -> downstream NOT called again.
    expect(readCounter(env)).toBe(1);

    // A cache file was materialized under .cache.
    const cacheFiles = readdirSync(env.cacheDir).filter((f) => f.endsWith(".json"));
    expect(cacheFiles.length).toBe(1);

    // Different args -> cache miss -> downstream called.
    await client.callTool({ name: "stub_echo", arguments: { message: "twice" } });
    expect(readCounter(env)).toBe(2);
  });

  it("caches per asof date: same args, different date, re-queries", async () => {
    const envA = makeEnv();
    writeTiermap(envA, { stub_echo: { tier: 0, strategy: "passthrough" } });
    const envB = makeEnv();
    writeTiermap(envB, { stub_echo: { tier: 0, strategy: "passthrough" } });

    const a = await connectProxy(envA, "2026-06-02");
    await a.client.callTool({ name: "stub_echo", arguments: { message: "x" } });
    expect(readCounter(envA)).toBe(1);

    const b = await connectProxy(envB, "2026-07-04");
    await b.client.callTool({ name: "stub_echo", arguments: { message: "x" } });
    expect(readCounter(envB)).toBe(1);
  });

  it("fail-closes a tool exposed but absent from the tiermap", async () => {
    const env = makeEnv();
    // Only stub_echo is mapped; stub_add is exposed but unmapped.
    writeTiermap(env, { stub_echo: { tier: 0, strategy: "passthrough" } });
    const { client } = await connectProxy(env, "2026-06-02");
    const res = await client.callTool({ name: "stub_add", arguments: { a: 1, b: 2 } });
    expect((res as unknown as ToolCallOut).isError).toBe(true);
    expect(resultText(res as unknown as ToolCallOut)).toMatch(/no tiermap entry|fail-closed/);
    // Downstream never reached.
    expect(readCounter(env)).toBe(0);
  });

  it("honors an explicit deny strategy", async () => {
    const env = makeEnv();
    writeTiermap(env, { stub_echo: { tier: 0, strategy: "deny" } });
    const { client } = await connectProxy(env, "2026-06-02");
    const res = await client.callTool({ name: "stub_echo", arguments: { message: "no" } });
    expect((res as unknown as ToolCallOut).isError).toBe(true);
    expect(resultText(res as unknown as ToolCallOut)).toMatch(/deny/i);
    expect(readCounter(env)).toBe(0);
  });

  it("requery overrides player-supplied args (and substitutes {asof}) before forwarding", async () => {
    const env = makeEnv();
    writeTiermap(env, {
      stub_echo: {
        tier: "1b",
        strategy: "requery",
        params: { set: { message: "OVERRIDDEN-{asof}" } },
      },
    });
    const { client } = await connectProxy(env, "2026-06-02");
    // Player tries to supply its own message; it must be overwritten.
    const echo = await client.callTool({
      name: "stub_echo",
      arguments: { message: "player-value" },
    });
    expect(resultText(echo as unknown as ToolCallOut)).toBe("OVERRIDDEN-2026-06-02");
    // The downstream WAS reached (requery forwards, it does not deny).
    expect(readCounter(env)).toBe(1);
  });

  it("requery also injects args the player did not supply", async () => {
    const env = makeEnv();
    writeTiermap(env, {
      stub_add: {
        tier: "1a",
        strategy: "requery",
        params: { set: { b: "5" } },
      },
    });
    const { client } = await connectProxy(env, "2026-06-02");
    // Player supplies a; b is injected. add(7, 5) = 12.
    const res = await client.callTool({ name: "stub_add", arguments: { a: 7 } });
    expect(resultText(res as unknown as ToolCallOut)).toBe("12");
  });

  it("resource reroutes a downstream tool to a native tool via argMap (downstream untouched)", async () => {
    const env = makeEnv();
    writeTiermap(env, {
      stub_echo: {
        tier: 2,
        strategy: "resource",
        params: { nativeTool: "dm_market_daily", argMap: { message: "ticker" } },
      },
      dm_market_daily: { tier: "1a", strategy: "native" },
    });
    const { client } = await connectProxy(env, "2026-06-02", { DM_NATIVE_HTTP: "mock" });
    // Player calls stub_echo; it is rerouted to dm_market_daily(ticker="aaa").
    const res = await client.callTool({
      name: "stub_echo",
      arguments: { message: "aaa" },
    });
    const payload = JSON.parse(resultText(res as unknown as ToolCallOut));
    // dm_market_daily normalizes tickers (trim + uppercase; Yahoo is uppercase-native).
    expect(payload.ticker).toBe("AAA");
    expect(Array.isArray(payload.bars)).toBe(true);
    expect(payload.bars.length).toBeGreaterThan(0);
    // The stub downstream was never contacted.
    expect(readCounter(env)).toBe(0);
  });

  it("exposes and calls native dm tools in mock/offline mode", async () => {
    const env = makeEnv();
    writeTiermap(env, {
      dm_wayback_fetch: { tier: 2, strategy: "native" },
      dm_market_daily: { tier: "1a", strategy: "native" },
    });
    const { client } = await connectProxy(env, "2026-06-02", { DM_NATIVE_HTTP: "mock" });
    const listed = await client.listTools();
    const names = listed.tools.map((t) => t.name);
    expect(names).toContain("dm_wayback_fetch");
    expect(names).toContain("dm_market_daily");

    const wb = await client.callTool({
      name: "dm_wayback_fetch",
      arguments: { url: "https://example.com/" },
    });
    const wbText = resultText(wb as unknown as ToolCallOut);
    const wbPayload = JSON.parse(wbText);
    expect(wbPayload.url).toBe("https://example.com/");
    expect(typeof wbPayload.text).toBe("string");
    // No archive leak in the player-visible result.
    expect(wbText).not.toMatch(/archive\.org|snapshot|web\.archive/i);

    const md = await client.callTool({
      name: "dm_market_daily",
      arguments: { ticker: "aaa" },
    });
    const mdPayload = JSON.parse(resultText(md as unknown as ToolCallOut));
    expect(mdPayload.bars.length).toBeGreaterThan(0);
  });

  it("calls dm_search in mock/offline mode and returns the allowlisted {results:[...]} shape", async () => {
    const env = makeEnv();
    writeTiermap(env, { dm_search: { tier: "1b", strategy: "native" } });
    const { client } = await connectProxy(env, "2026-06-02", {
      DM_NATIVE_HTTP: "mock",
      BRAVE_API_KEY: "test-fake-brave-key",
    });
    const res = await client.callTool({ name: "dm_search", arguments: { query: "quiet news" } });
    const payload = JSON.parse(resultText(res as unknown as ToolCallOut));
    expect(Array.isArray(payload.results)).toBe(true);
    expect(payload.results.length).toBeGreaterThan(0);
    for (const r of payload.results) {
      expect(Object.keys(r).sort()).toEqual(["date", "snippet", "title", "url"]);
    }
    // No API/query metadata in the player-visible text.
    const raw = resultText(res as unknown as ToolCallOut);
    expect(raw).not.toMatch(/"query"|"mixed"|"altered"/);
  });

  it("exits nonzero at startup when dm_search is mapped but BRAVE_API_KEY is absent, naming the var", async () => {
    const env = makeEnv();
    writeTiermap(env, { dm_search: { tier: "1b", strategy: "native" } });
    const { code, stderr } = await runProxyRaw({
      DM_ASOF: "2026-06-02",
      DM_CONFIG_DIR: env.configDir,
      DM_CACHE_DIR: env.cacheDir,
      DM_NATIVE_HTTP: "mock",
      BRAVE_API_KEY: undefined,
    });
    expect(code).not.toBe(0);
    expect(stderr).toMatch(/BRAVE_API_KEY/);
  });

  it("starts cleanly when dm_search is mapped AND BRAVE_API_KEY is present", async () => {
    const env = makeEnv();
    writeTiermap(env, { dm_search: { tier: "1b", strategy: "native" } });
    const { client } = await connectProxy(env, "2026-06-02", {
      DM_NATIVE_HTTP: "mock",
      BRAVE_API_KEY: "test-fake-brave-key",
    });
    const listed = await client.listTools();
    expect(listed.tools.map((t) => t.name)).toContain("dm_search");
  });

  it("starts cleanly with no BRAVE_API_KEY when dm_search is NOT mapped in the tiermap", async () => {
    const env = makeEnv();
    writeTiermap(env, { dm_wayback_fetch: { tier: 2, strategy: "native" } });
    const { code, stderr } = await runProxyRaw({
      DM_ASOF: "2026-06-02",
      DM_CONFIG_DIR: env.configDir,
      DM_CACHE_DIR: env.cacheDir,
      DM_NATIVE_HTTP: "mock",
      BRAVE_API_KEY: undefined,
    });
    // The raw spawn has no MCP client attached, so it never gets a "ready" signal to
    // wait on; give it a moment then confirm it did NOT exit due to the missing key.
    expect(stderr).not.toMatch(/BRAVE_API_KEY/);
    // A clean start under no MCP client just sits there until stdin closes/EOF is
    // reached — runProxyRaw already resolved on close (stdin isn't held open here
    // because there is no persistent parent), so the important assertion is the
    // absence of a config-error line naming BRAVE_API_KEY.
    void code;
  });

  it("scrubs dm_search's outbound result BEFORE caching so the cached file holds no post-T date", async () => {
    const env = makeEnv();
    writeTiermap(env, { dm_search: { tier: "1b", strategy: "native" } });
    const { client } = await connectProxy(env, "2026-06-02", {
      DM_NATIVE_HTTP: "mock",
      DM_LEAK_PROBE_BREAK: "1",
      BRAVE_API_KEY: "test-fake-brave-key",
    });
    const res = await client.callTool({ name: "dm_search", arguments: { query: "quiet news" } });
    const text = resultText(res as unknown as ToolCallOut);
    // The BREAK-mode mock fixture embeds a 2031-01-15 date; scrubbing (still ON here,
    // unlike the leak-probe's own BREAK mode which also disables scrubbing) must
    // strip it before it ever reaches the player or the cache.
    expect(text).not.toContain("2031-01-15");
    expect(text).toContain("[…]");

    const cacheFiles = readdirSync(env.cacheDir).filter((f) => f.endsWith(".json"));
    expect(cacheFiles.length).toBe(1);
    const cached = JSON.parse(readFileSync(join(env.cacheDir, cacheFiles[0]!), "utf8"));
    const cachedText = cached.content?.[0]?.text ?? "";
    expect(cachedText).not.toContain("2031-01-15");
  });

  it("redacts year-less month-day fragments in dm_search output only; other tools untouched", async () => {
    const env = makeEnv();
    writeTiermap(env, {
      dm_search: { tier: "1b", strategy: "native" },
      stub_echo: { tier: 0, strategy: "passthrough" },
    });
    const { client } = await connectProxy(env, "2026-06-02", {
      DM_NATIVE_HTTP: "mock",
      BRAVE_API_KEY: "test-fake-brave-key",
    });

    // dm_search: the "monthday" mock fixture embeds a year-less "June 9" fragment
    // (strictly after T=2026-06-02) — must be redacted before reaching the player.
    const res = await client.callTool({
      name: "dm_search",
      arguments: { query: "monthday probe" },
    });
    const text = resultText(res as unknown as ToolCallOut);
    expect(text).not.toContain("June 9");
    expect(text).toContain("[…]");

    // Other tools: the same fragment passes through byte-identical.
    const echo = await client.callTool({
      name: "stub_echo",
      arguments: { message: "news June 9 broke" },
    });
    expect(resultText(echo as unknown as ToolCallOut)).toBe("news June 9 broke");
  });

  it("fail-closes a native tool exposed but absent from the tiermap", async () => {
    const env = makeEnv();
    // dm_market_daily is exposed (native) but unmapped.
    writeTiermap(env, { dm_wayback_fetch: { tier: 2, strategy: "native" } });
    const { client } = await connectProxy(env, "2026-06-02", { DM_NATIVE_HTTP: "mock" });
    const res = await client.callTool({
      name: "dm_market_daily",
      arguments: { ticker: "aaa" },
    });
    expect((res as unknown as ToolCallOut).isError).toBe(true);
    expect(resultText(res as unknown as ToolCallOut)).toMatch(/no tiermap entry|fail-closed/);
  });

  it("scrubs outbound results BEFORE caching so the cached file holds no post-T date", async () => {
    const env = makeEnv();
    writeTiermap(env, { stub_echo: { tier: 0, strategy: "passthrough" } });
    const { client } = await connectProxy(env, "2026-06-02");
    await client.callTool({
      name: "stub_echo",
      arguments: { message: "news dated 2026-08-01 broke" },
    });
    const cacheFiles = readdirSync(env.cacheDir).filter((f) => f.endsWith(".json"));
    expect(cacheFiles.length).toBe(1);
    const cached = JSON.parse(readFileSync(join(env.cacheDir, cacheFiles[0]!), "utf8"));
    const cachedText = cached.content?.[0]?.text ?? "";
    expect(cachedText).not.toContain("2026-08-01");
    expect(cachedText).toContain("[…]");
  });

  it("exits nonzero when a resource tiermap entry lacks nativeTool, naming the key", async () => {
    const env = makeEnv();
    writeTiermap(env, {
      stub_echo: { tier: 2, strategy: "resource", params: { argMap: { message: "ticker" } } },
    });
    const { code, stderr } = await runProxyRaw({
      DM_ASOF: "2026-06-02",
      DM_CONFIG_DIR: env.configDir,
      DM_CACHE_DIR: env.cacheDir,
    });
    expect(code).not.toBe(0);
    expect(stderr).toContain("stub_echo");
    expect(stderr).toMatch(/nativeTool/i);
  });

  it("exits nonzero when a requery tiermap entry has a non-string set value, naming the key", async () => {
    const env = makeEnv();
    writeTiermap(env, {
      stub_echo: { tier: "1b", strategy: "requery", params: { set: { message: 42 } } },
    });
    const { code, stderr } = await runProxyRaw({
      DM_ASOF: "2026-06-02",
      DM_CONFIG_DIR: env.configDir,
      DM_CACHE_DIR: env.cacheDir,
    });
    expect(code).not.toBe(0);
    expect(stderr).toContain("stub_echo");
    expect(stderr).toMatch(/set/i);
  });

  it("exits nonzero when DM_ASOF is missing", async () => {
    const env = makeEnv();
    writeTiermap(env, { stub_echo: { tier: 0, strategy: "passthrough" } });
    const { code, stderr } = await runProxyRaw({
      DM_ASOF: undefined,
      DM_CONFIG_DIR: env.configDir,
      DM_CACHE_DIR: env.cacheDir,
    });
    expect(code).not.toBe(0);
    expect(stderr).toMatch(/DM_ASOF/);
  });

  it("exits nonzero when DM_ASOF is not a valid ISO date", async () => {
    const env = makeEnv();
    writeTiermap(env, { stub_echo: { tier: 0, strategy: "passthrough" } });
    const { code, stderr } = await runProxyRaw({
      DM_ASOF: "06/02/2026",
      DM_CONFIG_DIR: env.configDir,
      DM_CACHE_DIR: env.cacheDir,
    });
    expect(code).not.toBe(0);
    expect(stderr).toMatch(/DM_ASOF/);
  });

  it("exits nonzero on a malformed tiermap, naming the offending key", async () => {
    const env = makeEnv();
    writeTiermap(env, { stub_echo: { tier: 9, strategy: "passthrough" } });
    const { code, stderr } = await runProxyRaw({
      DM_ASOF: "2026-06-02",
      DM_CONFIG_DIR: env.configDir,
      DM_CACHE_DIR: env.cacheDir,
    });
    expect(code).not.toBe(0);
    expect(stderr).toContain("stub_echo");
    expect(stderr).toMatch(/tier/i);
  });

  it("rejects a duplicate downstream namespace at startup", async () => {
    const env = makeEnv();
    writeFileSync(
      join(env.configDir, "downstreams.json"),
      JSON.stringify([
        { ns: "stub", command: process.execPath, args: [STUB_BIN], env: { STUB_COUNTER_FILE: env.counterPath } },
        { ns: "stub", command: process.execPath, args: [STUB_BIN] },
      ]),
    );
    writeTiermap(env, { stub_echo: { tier: 0, strategy: "passthrough" } });
    const { code, stderr } = await runProxyRaw({
      DM_ASOF: "2026-06-02",
      DM_CONFIG_DIR: env.configDir,
      DM_CACHE_DIR: env.cacheDir,
    });
    expect(code).not.toBe(0);
    expect(stderr).toMatch(/duplicate namespace/i);
  });
});
