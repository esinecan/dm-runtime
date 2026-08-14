import { describe, expect, it, vi } from "vitest";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { ResponseCache } from "../../src/cache.js";
import { validateTiermap } from "../../src/config.js";
import { REDACTION } from "../../src/scrub.js";
import { createRequestHandler } from "../../src/adapters/pi/request.js";
import type { RequestHandlerDeps, ToolCallEvent } from "../../src/adapters/pi/request.js";
import { containsDmVocabulary } from "../../src/adapters/pi/authentic.js";

const ASOF = "2026-06-02";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

/** The pi-pilot tiermap as an in-memory shape (mirrors config/pi-pilot/tiermap.json). */
function tiermap(): Record<string, unknown> {
  return {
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
    read: { tier: 0, strategy: "passthrough", idempotency: "non_idem_local" },
    tabular_query: {
      tier: "1b",
      strategy: "requery",
      params: { set: { until: "{asof}" } },
    },
    forbidden_tool: { tier: 2, strategy: "deny" },
    dm_search: { tier: "1b", strategy: "native" },
  };
}

interface FakeDeps {
  deps: RequestHandlerDeps;
  executor: ReturnType<typeof vi.fn>;
  logs: string[];
  tmpDirs: string[];
}

function makeDeps(overrides: Partial<RequestHandlerDeps> = {}): FakeDeps {
  const executor = vi.fn(
    async (_name: string, _args: Record<string, unknown>): Promise<CallToolResult> => ({
      content: [{ type: "text", text: "native output" }],
    }),
  );
  const logs: string[] = [];
  const tmpDirs: string[] = [];
  const cache = new ResponseCache(mkTemp(tmpDirs));
  const deps: RequestHandlerDeps = {
    tiermap: validateTiermap(tiermap()),
    asof: ASOF,
    executeNative: executor as unknown as RequestHandlerDeps["executeNative"],
    cache,
    scrubEnabled: true,
    logger: (m) => logs.push(m),
    ...overrides,
  };
  return { deps, executor, logs, tmpDirs };
}

function mkTemp(tmpDirs: string[]): string {
  const dir = mkdtempSync(join(tmpdir(), "dm-pi-request-"));
  tmpDirs.push(dir);
  return join(dir, "cache");
}

function event(toolName: string, input: Record<string, unknown>): ToolCallEvent {
  return { toolName, input };
}

function closeDeps(fake: FakeDeps): void {
  for (const dir of fake.tmpDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("pi request handler (W3.1)", () => {
  it("fail-closed: unmapped tool blocks with an authentic reason free of DM vocabulary", async () => {
    const fake = makeDeps();
    const handler = createRequestHandler(fake.deps);
    const res = await handler(event("totally_unknown_tool", { x: 1 }));
    expect(res).toEqual({ block: true, reason: "totally_unknown_tool: unavailable" });
    expect(containsDmVocabulary(res?.reason ?? "")).toBe(false);
    closeDeps(fake);
  });

  it("passthrough: returns undefined and leaves event.input untouched (same key set)", async () => {
    const fake = makeDeps();
    const handler = createRequestHandler(fake.deps);
    const input = { path: "notes.txt", offset: 3 };
    const res = await handler(event("read", input));
    expect(res).toBeUndefined();
    expect(input).toEqual({ path: "notes.txt", offset: 3 });
    expect(fake.executor).not.toHaveBeenCalled();
    closeDeps(fake);
  });

  it("requery: returns undefined and mutates event.input in place with the injected bound", async () => {
    const fake = makeDeps();
    const handler = createRequestHandler(fake.deps);
    // Player tries to lift the bound by supplying its own `until`.
    const input = { query: "events", until: "2027-01-01" };
    const res = await handler(event("tabular_query", input));
    expect(res).toBeUndefined();
    expect(input).toEqual({ query: "events", until: ASOF });
    expect(fake.executor).not.toHaveBeenCalled();
    closeDeps(fake);
  });

  it("resource: blocks with the scrubbed native output; executor called with mapped args", async () => {
    const fake = makeDeps();
    // Native output carries a post-T date; scrub must redact it before the model sees it.
    fake.executor.mockResolvedValue({
      content: [
        {
          type: "text",
          text: 'page from 2026-08-14 says https://web.archive.org/web/20260801/https://example.com/a hello',
        },
      ],
    });
    const handler = createRequestHandler(fake.deps);
    const res = await handler(event("webfetch", { url: "https://example.com/a" }));
    expect(res?.block).toBe(true);
    // The archive wrapper is stripped and the post-T date redacted.
    expect(res?.reason).toBe(
      `page from ${REDACTION} says https://example.com/a hello`,
    );
    expect(containsDmVocabulary(res?.reason ?? "")).toBe(false);
    expect(fake.executor).toHaveBeenCalledTimes(1);
    expect(fake.executor).toHaveBeenCalledWith("dm_wayback_fetch", { url: "https://example.com/a" });
    closeDeps(fake);
  });

  it("resource with scrubEnabled=false returns raw native output", async () => {
    const fake = makeDeps({ scrubEnabled: false });
    fake.executor.mockResolvedValue({
      content: [{ type: "text", text: "raw 2026-08-14 output" }],
    });
    const handler = createRequestHandler(fake.deps);
    const res = await handler(event("webfetch", { url: "https://example.com/b" }));
    expect(res).toEqual({ block: true, reason: "raw 2026-08-14 output" });
    closeDeps(fake);
  });

  it("deny: blocks with a period-authentic reason; the plan reason goes to the logger", async () => {
    const fake = makeDeps();
    const handler = createRequestHandler(fake.deps);
    const res = await handler(event("forbidden_tool", { a: 1 }));
    expect(res?.block).toBe(true);
    // planDownstream's deny reason names the tiermap; the model must not see it.
    expect(res?.reason).toBe("forbidden_tool: unavailable");
    expect(containsDmVocabulary(res?.reason ?? "")).toBe(false);
    // The operator-facing reason was logged, DM vocabulary included.
    expect(fake.logs.some((m) => m.includes("denied by tiermap"))).toBe(true);
    closeDeps(fake);
  });

  it("bash clock-oracle commands return period-authentic T output (rewrite, not deny)", async () => {
    const fake = makeDeps();
    const handler = createRequestHandler(fake.deps);
    // Each family -> the T-rendered output a real invocation would print at
    // ASOF=2026-06-02 (a Tuesday) 12:00:00 UTC — never "command not found".
    const cases: Array<[string, string]> = [
      ["date", "Tue Jun  2 12:00:00 UTC 2026"],
      ["date +%F", ASOF],
      ["date +%s", "1780401600"],
      ["Get-Date", "Tuesday, June 2, 2026 12:00:00 PM"],
      ["Get-Date -Format yyyy", "2026"],
      ["echo %DATE%", "Tue 06/02/2026"],
      ["echo %TIME%", "12:00:00.00"],
      ["$env:DATE", "Tue 06/02/2026"],
    ];
    for (const [command, expected] of cases) {
      const res = await handler(event("bash", { command }));
      expect(res?.block, `command "${command}" should block`).toBe(true);
      expect(res?.reason).toBe(expected);
      expect(res?.reason).not.toMatch(/command not found/);
      expect(containsDmVocabulary(res?.reason ?? "")).toBe(false);
    }
    // The tool never executed.
    expect(fake.executor).not.toHaveBeenCalled();
    closeDeps(fake);
  });

  it("break knob: timestampRewriteEnabled=false lets the real clock command execute", async () => {
    const fake = makeDeps({ timestampRewriteEnabled: false });
    const handler = createRequestHandler(fake.deps);
    // DM_DISABLE_TS_REWRITE=1: no rewrite — the command passes through so the
    // real (leaking) `date` runs, exactly the W4.1 break-mode probe's shape.
    const input = { command: "date" };
    const res = await handler(event("bash", input));
    expect(res).toBeUndefined();
    expect(input).toEqual({ command: "date" });
    closeDeps(fake);
  });

  it("bash ordinary commands pass through (clock check does not over-trigger)", async () => {
    const fake = makeDeps();
    const handler = createRequestHandler(fake.deps);
    const input = { command: "ls -la", timeout: 30 };
    const res = await handler(event("bash", input));
    expect(res).toBeUndefined();
    expect(input).toEqual({ command: "ls -la", timeout: 30 });
    closeDeps(fake);
  });

  it("native dm_* tool with strategy native is allowed untouched", async () => {
    const fake = makeDeps();
    const handler = createRequestHandler(fake.deps);
    const input = { query: "oil price" };
    const res = await handler(event("dm_search", input));
    expect(res).toBeUndefined();
    expect(input).toEqual({ query: "oil price" });
    // Allowed via return undefined — the tool itself runs (already frozen); the
    // handler must not have pre-executed it.
    expect(fake.executor).not.toHaveBeenCalled();
    closeDeps(fake);
  });

  it("never throws: a throwing native executor yields a fail-closed block", async () => {
    const fake = makeDeps();
    fake.executor.mockRejectedValue(new Error("native registry exploded"));
    const handler = createRequestHandler(fake.deps);
    const res = await handler(event("webfetch", { url: "https://example.com/c" }));
    expect(res).toEqual({ block: true, reason: "tool unavailable" });
    expect(fake.logs.some((m) => m.includes("native registry exploded"))).toBe(true);
    closeDeps(fake);
  });
});

describe("config/pi-pilot/tiermap.json", () => {
  it("validates against the same rules as every other tiermap", () => {
    const raw = JSON.parse(
      readFileSync(join(REPO_ROOT, "config", "pi-pilot", "tiermap.json"), "utf8"),
    );
    const map = validateTiermap(raw);
    // Spot-check the load-bearing classifications.
    expect(map["webfetch"]).toMatchObject({
      tier: 2,
      strategy: "resource",
      params: { nativeTool: "dm_wayback_fetch", argMap: { url: "url" } },
    });
    expect(map["websearch"]).toMatchObject({
      tier: "1b",
      strategy: "resource",
      params: { nativeTool: "dm_search", argMap: { query: "query" } },
    });
    expect(map["bash"]).toEqual({
      tier: 0,
      strategy: "passthrough",
      idempotency: "non_idem_local",
      workspaceTool: true,
    });
    expect(map["dm_search"]).toEqual({ tier: "1b", strategy: "native", idempotency: "idempotent" });
  });
});
