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
function connectProxy(env: Env, asof: string): Promise<ProxyHandle> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [PROXY_BIN],
    env: {
      ...getDefaultEnvironment(),
      DM_ASOF: asof,
      DM_CONFIG_DIR: env.configDir,
      DM_CACHE_DIR: env.cacheDir,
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

describe("dm-runtime P1 proxy", () => {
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
    expect(names).toEqual(["stub_add", "stub_echo"]);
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

  it("treats requery/resource as deny in P1 (parses, does not implement)", async () => {
    const env = makeEnv();
    writeTiermap(env, {
      stub_echo: { tier: "1b", strategy: "requery", params: {} },
      stub_add: { tier: 2, strategy: "resource", params: {} },
    });
    const { client } = await connectProxy(env, "2026-06-02");
    const echo = await client.callTool({ name: "stub_echo", arguments: { message: "x" } });
    expect((echo as unknown as ToolCallOut).isError).toBe(true);
    const add = await client.callTool({ name: "stub_add", arguments: { a: 1, b: 1 } });
    expect((add as unknown as ToolCallOut).isError).toBe(true);
    expect(readCounter(env)).toBe(0);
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
