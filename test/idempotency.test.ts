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
import { ConfigError, validateTiermap } from "../src/config.js";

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
  const tmpDir = mkdtempSync(join(tmpdir(), "dm-runtime-idem-"));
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

function cacheFileCount(env: Env): number {
  return readdirSync(env.cacheDir).filter((f) => f.endsWith(".json")).length;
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
  env: Env,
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
    setTimeout(() => {
      proc.kill("SIGKILL");
      rejectP(new Error("proxy did not exit within timeout"));
    }, 15_000).unref();
  });
}

describe("idempotency axis — validateTiermap", () => {
  it("defaults an absent idempotency field to idempotent (v0-compat)", () => {
    const map = validateTiermap({ stub_echo: { tier: 0, strategy: "passthrough" } });
    expect(map["stub_echo"]?.idempotency).toBe("idempotent");
  });

  it("rejects an invalid idempotency value, naming the key", () => {
    expect(() =>
      validateTiermap({
        stub_echo: { tier: 0, strategy: "passthrough", idempotency: "sneaky" },
      }),
    ).toThrowError(ConfigError);
    expect(() =>
      validateTiermap({
        stub_echo: { tier: 0, strategy: "passthrough", idempotency: "sneaky" },
      }),
    ).toThrowError(/stub_echo.*idempotency/);
  });

  it("rejects non_idem_egress combined with requery, naming the key", () => {
    expect(() =>
      validateTiermap({
        stub_echo: { tier: "1b", strategy: "requery", idempotency: "non_idem_egress" },
      }),
    ).toThrowError(/stub_echo.*non_idem_egress.*deny/);
  });

  it("rejects non_idem_local combined with resource, naming the key", () => {
    expect(() =>
      validateTiermap({
        stub_echo: {
          tier: 2,
          strategy: "resource",
          idempotency: "non_idem_local",
          params: { nativeTool: "dm_market_daily", argMap: { message: "ticker" } },
        },
      }),
    ).toThrowError(/stub_echo.*non_idem_local.*(passthrough|deny)/);
  });

  it("loads non_idem_local with passthrough", () => {
    const map = validateTiermap({
      stub_echo: { tier: 0, strategy: "passthrough", idempotency: "non_idem_local" },
    });
    expect(map["stub_echo"]?.idempotency).toBe("non_idem_local");
    expect(map["stub_echo"]?.strategy).toBe("passthrough");
  });

  it("rejects non_idem_local combined with requery and with native, naming the key", () => {
    expect(() =>
      validateTiermap({
        stub_add: { tier: "1a", strategy: "requery", idempotency: "non_idem_local" },
      }),
    ).toThrowError(/stub_add/);
    expect(() =>
      validateTiermap({
        dm_search: { tier: "1b", strategy: "native", idempotency: "non_idem_local" },
      }),
    ).toThrowError(/dm_search/);
  });
});

describe("idempotency axis — proxy cache guard", () => {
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

  it("non_idem_local/passthrough bypasses cache read AND write: downstream hit twice, no cache file", async () => {
    const env = makeEnv();
    writeTiermap(env, {
      stub_echo: { tier: 0, strategy: "passthrough", idempotency: "non_idem_local" },
    });
    const { client } = await connectProxy(env, "2026-06-02");

    // Two identical calls. The stub counts every downstream hit in the counter file,
    // which is the incrementing value this test observes: call 1 -> counter 1,
    // call 2 -> counter 2. Different counter values means no cache read served the
    // second call.
    const first = await client.callTool({ name: "stub_echo", arguments: { message: "mutate" } });
    expect(readCounter(env)).toBe(1);
    const second = await client.callTool({ name: "stub_echo", arguments: { message: "mutate" } });
    expect(resultText(first as unknown as ToolCallOut)).toBe("mutate");
    expect(resultText(second as unknown as ToolCallOut)).toBe("mutate");
    expect(readCounter(env)).toBe(2);

    // No cache write either: the cache dir gained no entry for the tool.
    expect(cacheFileCount(env)).toBe(0);
  });

  it("idempotent/passthrough (absent field) still caches: second identical call is a hit", async () => {
    const env = makeEnv();
    writeTiermap(env, { stub_echo: { tier: 0, strategy: "passthrough" } });
    const { client } = await connectProxy(env, "2026-06-02");

    await client.callTool({ name: "stub_echo", arguments: { message: "once" } });
    expect(readCounter(env)).toBe(1);
    const second = await client.callTool({ name: "stub_echo", arguments: { message: "once" } });
    expect(resultText(second as unknown as ToolCallOut)).toBe("once");
    // Same downstream counter: served from cache.
    expect(readCounter(env)).toBe(1);
    expect(cacheFileCount(env)).toBe(1);
  });

  it("DM_DISABLE_IDEM_GUARD=1 restores old behavior: the non-idem entry IS cached, with a loud warning", async () => {
    const env = makeEnv();
    writeTiermap(env, {
      stub_echo: { tier: 0, strategy: "passthrough", idempotency: "non_idem_local" },
    });
    // The knob is read by the proxy process at startup, so it travels via spawn env,
    // not this test process's env — set and restore nothing here; the extraEnv map
    // below is the deliberate, scoped equivalent of set/restore.
    const { client } = await connectProxy(env, "2026-06-02", { DM_DISABLE_IDEM_GUARD: "1" });

    await client.callTool({ name: "stub_echo", arguments: { message: "mutate" } });
    expect(readCounter(env)).toBe(1);
    await client.callTool({ name: "stub_echo", arguments: { message: "mutate" } });
    // Guard off -> old behavior: second call is a cache hit, counter frozen.
    expect(readCounter(env)).toBe(1);
    expect(cacheFileCount(env)).toBe(1);

    // And the knob is loud at startup.
    const { stderr } = await runProxyRaw(env, {
      DM_ASOF: "2026-06-02",
      DM_CONFIG_DIR: env.configDir,
      DM_CACHE_DIR: env.cacheDir,
      DM_DISABLE_IDEM_GUARD: "1",
    });
    expect(stderr).toMatch(/DM_DISABLE_IDEM_GUARD/);
    expect(stderr).toMatch(/WARNING/);
  });

  it("non_idem_egress/deny is denied outright and nothing is cached", async () => {
    const env = makeEnv();
    writeTiermap(env, {
      stub_echo: { tier: 0, strategy: "deny", idempotency: "non_idem_egress" },
    });
    const { client } = await connectProxy(env, "2026-06-02");
    const res = await client.callTool({ name: "stub_echo", arguments: { message: "push" } });
    expect((res as unknown as ToolCallOut).isError).toBe(true);
    expect(resultText(res as unknown as ToolCallOut)).toMatch(/deny/i);
    // Downstream never reached, nothing written.
    expect(readCounter(env)).toBe(0);
    expect(cacheFileCount(env)).toBe(0);
  });

  it("exits nonzero at startup on an invalid idempotency value, naming the key", async () => {
    const env = makeEnv();
    writeTiermap(env, {
      stub_echo: { tier: 0, strategy: "passthrough", idempotency: "eventual" },
    });
    const { code, stderr } = await runProxyRaw(env, {
      DM_ASOF: "2026-06-02",
      DM_CONFIG_DIR: env.configDir,
      DM_CACHE_DIR: env.cacheDir,
    });
    expect(code).not.toBe(0);
    expect(stderr).toContain("stub_echo");
    expect(stderr).toMatch(/idempotency/);
  });

  it("exits nonzero at startup when non_idem_egress is paired with a non-deny strategy", async () => {
    const env = makeEnv();
    writeTiermap(env, {
      stub_echo: { tier: 0, strategy: "passthrough", idempotency: "non_idem_egress" },
    });
    const { code, stderr } = await runProxyRaw(env, {
      DM_ASOF: "2026-06-02",
      DM_CONFIG_DIR: env.configDir,
      DM_CACHE_DIR: env.cacheDir,
    });
    expect(code).not.toBe(0);
    expect(stderr).toContain("stub_echo");
    expect(stderr).toMatch(/non_idem_egress/);
  });
});
