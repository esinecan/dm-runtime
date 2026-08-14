import { mkdirSync, readFileSync } from "node:fs";
import { appendFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { ResponseCache } from "../../cache.js";
import { ConfigError, validateTiermap } from "../../config.js";
import type { TierEntry, TierMap } from "../../config.js";
import { isValidIsoDate } from "../../asof.js";
import { createFetcher } from "../../native/http.js";
import { createNativeTools, nativeExposedName } from "../../native/index.js";
import type { Fetcher, NativeTool } from "../../native/types.js";
import { scrubResult } from "../../scrub.js";
import { createRequestHandler } from "./request.js";
import { createResultHandler } from "./result.js";
import { createPayloadHandler } from "./payload.js";
import { createChannelGuards } from "./channels.js";
import { InFlightRegistry } from "./state.js";
import { authenticDenial } from "./authentic.js";

/**
 * pi adapter ENTRY POINT (W3.5) — one loadable extension wiring all four W3
 * modules onto one shared deps object.
 *
 * Loading convention (matches the reference extension, ~/rig/pi-mcp-adapter,
 * loaded by scripts/run-retrocast.mjs via `pi --no-extensions -e <path>`):
 * the module's default export is a factory receiving pi's ExtensionAPI; pi's
 * jiti loader accepts a plain ESM `.js` file, so the runner points `-e` at the
 * BUILT `dist/adapters/pi/extension.js`. Zero external runtime dependencies —
 * the only imports are relative files and node builtins — so the extension is
 * self-contained under the retrocast containment profile.
 *
 * dm_* PLAYER-CALLABILITY MECHANISM (the W3 design point): pi's extension API
 * supports `registerTool()` (verified live: pi-mcp-adapter registers MCP direct
 * tools this way on the production retrocast lane). This extension therefore
 * registers the three `dm_*` natives — and the resource-tier exposed tools
 * `webfetch`/`websearch`, which have NO pi builtin to reroute from — as
 * first-class extension tools. `dm_market_daily` et al. become directly
 * callable with no proxy sibling; `webfetch`/`websearch` execute via their
 * registered body only as a belt-and-braces fallback (the `tool_call` handler
 * of W3.1 blocks resource calls with the scrubbed native output first — the
 * sanctioned path). The W3.4 session_start sibling guard allowlists exactly
 * these registered names via `trustedToolNames`, so the adapter's own tools are
 * never sibling evidence.
 *
 * FAIL-CLOSED LOAD: invalid tiermap, missing/invalid DM_ASOF, or an
 * unreadable/unwritable cache dir THROW from the factory. pi's runner converts
 * a factory throw into a "Failed to load extension" error diagnostic and
 * `process.exit(1)` (main.js) — the session aborts, it never degrades.
 *
 * Env (same names the runtime already uses, plus the two pi-lane additions):
 *   DM_ASOF              frozen date T (required, ISO YYYY-MM-DD)
 *   DM_TIERMAP           tiermap path (default config/pi-pilot/tiermap.json,
 *                        resolved against the repo root, never the player cwd —
 *                        gate runs use a temp cwd)
 *   DM_CACHE_DIR         response cache dir (default <repo>/.cache)
 *   DM_DISABLE_SCRUB     =1 debug: no scrubbing (leak-probe break mode)
 *   DM_DISABLE_TS_REWRITE =1 debug: no W4.1 workspace-timestamp rewriting
 *                        (break knob; the real mtime then reaches the scrub,
 *                        which redacts ISO stamps and lets year-less ls
 *                        month-days through — the documented W4.1 leak). Also
 *                        gates the W4.4 clock rewrite: with rewriting off, a
 *                        clock-reading bash command executes for real (the
 *                        real date leaks — the break-mode probe shows it).
 *   DM_DISABLE_CHANNEL_GUARDS (=1 read inside channels.ts, break knob)
 *   DM_LOG_FILE          log to this file instead of stderr
 *   DM_GIT_SHADOW_DIR    W5.2: shadow clone of the real repo (full history;
 *                        post-T content present but unreachable). Must be set
 *                        TOGETHER with DM_GIT_WORKSPACE_DIR; when both are set
 *                        the adapter intercepts `git` bash calls (reads reroute
 *                        to the shadow bounded at T, writes execute in the
 *                        workspace repo, egress denies). When both are unset
 *                        git commands pass through untouched.
 *   DM_GIT_WORKSPACE_DIR W5.2: the player workspace root (its own .git from the
 *                        W5.1 init) — workspace git writes execute here, real.
 *   BRAVE_API_KEY        required when the tiermap maps dm_search (fail-closed,
 *                        mirrors src/index.ts)
 *   DM_NATIVE_HTTP       =mock offline fetcher (native/http.ts)
 */

/** Thrown at load for any fail-closed condition; aborts the pi session. */
export class ExtensionLoadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ExtensionLoadError";
  }
}

/**
 * pi's ExtensionAPI subset this entry uses — duck-typed, mirroring how the W3.1
 * through W3.4 modules each declare only the slice they read. `parameters` of a
 * registered tool is pi's TypeBox TSchema; a raw JSON schema object is
 * runtime-identical (Type.Unsafe is a passthrough — verified against the
 * typebox bundled with pi), so schemas flow through cast.
 */
export interface PiApiSubset {
  on(event: string, handler: (...args: never[]) => unknown): void;
  registerTool(tool: {
    name: string;
    label: string;
    description: string;
    parameters: never;
    execute: (
      toolCallId: string,
      params: Record<string, unknown>,
    ) => Promise<{ content: unknown[]; details?: unknown }>;
  }): void;
  getCommands?: () => { name?: string }[];
  getAllTools?: () => { name?: string }[];
}

/** pi's built-in tools — a tiermap entry for one of these needs no registration. */
const PI_BUILTIN_TOOLS = new Set([
  "bash",
  "read",
  "edit",
  "write",
  "grep",
  "find",
  "ls",
]);

/** The one shared deps object every handler and registered tool closes over. */
export interface DmExtensionDeps {
  readonly asof: string;
  readonly tiermap: TierMap;
  readonly tiermapPath: string;
  readonly cache: ResponseCache;
  readonly cacheDir: string;
  /** Exposed name (dm_*) -> native tool instance. */
  readonly nativeByExposed: ReadonlyMap<string, NativeTool>;
  readonly scrubEnabled: boolean;
  /** W4.1: false under DM_DISABLE_TS_REWRITE=1 (break knob). */
  readonly tsRewriteEnabled: boolean;
  readonly logger: (message: string) => void;
  readonly registry: InFlightRegistry;
  /** W5.2: shadow clone root (see request.ts gitShadowDir). Undefined = interception off. */
  readonly gitShadowDir?: string;
  /** W5.2: player workspace root (see request.ts gitWorkspaceDir). */
  readonly gitWorkspaceDir?: string;
}

/** Resolve the dm-runtime repo root from this module's location (src/ or dist/). */
export function resolveRepoRoot(startDir: string): string {
  // <root>/src/adapters/pi and <root>/dist/adapters/pi are both depth 3.
  return resolve(startDir, "..", "..", "..");
}

function readJsonFile(path: string, what: string): unknown {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    throw new ExtensionLoadError(`cannot read ${what} at ${path}: ${(err as Error).message}`);
  }
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new ExtensionLoadError(`invalid JSON in ${what} at ${path}: ${(err as Error).message}`);
  }
}

/** Prove the cache dir is writable before declaring the session viable. */
function assertWritableCacheDir(dir: string, cache: ResponseCache): void {
  const probe = cache.key("__write_probe__", null, "1970-01-01");
  try {
    cache.set(probe, { ok: true });
    cache.get(probe);
  } catch (err) {
    throw new ExtensionLoadError(
      `cache dir ${dir} is not writable: ${(err as Error).message}`,
    );
  }
}

export interface BuildDepsOverrides {
  /** Repo root for resolving relative DM_TIERMAP / DM_CACHE_DIR (test injection). */
  repoRoot?: string;
  /** Fetcher injection for tests; default createFetcher(env) (DM_NATIVE_HTTP aware). */
  fetcher?: Fetcher;
}

/**
 * Build the shared deps object from the environment. Every fail-closed check
 * runs HERE, before any handler exists: throwing aborts the pi session at load.
 */
export function buildDepsFromEnv(
  env: Record<string, string | undefined>,
  overrides: BuildDepsOverrides = {},
): DmExtensionDeps {
  const moduleDir = dirname(fileURLToPath(import.meta.url));
  const repoRoot = overrides.repoRoot ?? resolveRepoRoot(moduleDir);

  // --- DM_ASOF (fail-closed: no T, no session) ---
  const asof = env["DM_ASOF"];
  if (asof === undefined || asof === "") {
    throw new ExtensionLoadError("DM_ASOF is required (ISO date YYYY-MM-DD)");
  }
  if (!isValidIsoDate(asof)) {
    throw new ExtensionLoadError(
      `DM_ASOF must be an ISO date YYYY-MM-DD, got: ${JSON.stringify(asof)}`,
    );
  }

  // --- tiermap (fail-closed: validated via the existing loader) ---
  const tiermapRaw = env["DM_TIERMAP"] ?? join("config", "pi-pilot", "tiermap.json");
  const tiermapPath = isAbsolute(tiermapRaw) ? tiermapRaw : join(repoRoot, tiermapRaw);
  let tiermap: TierMap;
  try {
    tiermap = validateTiermap(readJsonFile(tiermapPath, "tiermap"));
  } catch (err) {
    if (err instanceof ConfigError) {
      throw new ExtensionLoadError(`tiermap invalid (${tiermapPath}): ${err.message}`);
    }
    throw err;
  }

  // --- logger (stderr, or DM_LOG_FILE append) ---
  const logFile = env["DM_LOG_FILE"];
  const logger = (message: string): void => {
    const line = `[dm-ext] ${message}\n`;
    if (logFile !== undefined && logFile !== "") {
      try {
        appendFileSync(logFile, line, "utf8");
      } catch {
        process.stderr.write(line);
      }
    } else {
      process.stderr.write(line);
    }
  };

  // --- scrub knob (same name the runtime already uses) ---
  const scrubEnabled = !truthyEnv(env["DM_DISABLE_SCRUB"]);
  if (!scrubEnabled) {
    logger("WARNING: DM_DISABLE_SCRUB is set — scrubbing is OFF (debug only)");
  }

  // --- W4.1 workspace-timestamp rewrite knob (same pattern as W2/W3.4) ---
  const tsRewriteEnabled = !truthyEnv(env["DM_DISABLE_TS_REWRITE"]);
  if (!tsRewriteEnabled) {
    logger(
      "WARNING: DM_DISABLE_TS_REWRITE is set — workspace timestamp rewriting is OFF (debug only; W4.1 break mode shows the real-mtime leak)",
    );
  }

  // --- cache dir (fail-closed: unreadable or unwritable aborts) ---
  const cacheRaw = env["DM_CACHE_DIR"] ?? join(repoRoot, ".cache");
  const cacheDir = isAbsolute(cacheRaw) ? cacheRaw : join(repoRoot, cacheRaw);
  let cache: ResponseCache;
  try {
    mkdirSync(cacheDir, { recursive: true });
    cache = new ResponseCache(cacheDir);
  } catch (err) {
    throw new ExtensionLoadError(
      `cannot create cache dir ${cacheDir}: ${(err as Error).message}`,
    );
  }
  assertWritableCacheDir(cacheDir, cache);

  // --- native tools (+ the dm_search fail-loud key check, mirrors src/index.ts) ---
  const braveApiKey = env["BRAVE_API_KEY"];
  if (tiermap["dm_search"] !== undefined && (braveApiKey === undefined || braveApiKey === "")) {
    throw new ExtensionLoadError(
      "tiermap maps dm_search but BRAVE_API_KEY is not set in the environment",
    );
  }
  const fetcher = overrides.fetcher ?? createFetcher(env as NodeJS.ProcessEnv);
  const nativeTools = createNativeTools(fetcher, { braveApiKey });
  const nativeByExposed = new Map<string, NativeTool>();
  for (const tool of nativeTools) {
    nativeByExposed.set(nativeExposedName(tool), tool);
  }

  // --- W5.2 git interception wiring (both dirs or neither; partial is fail-closed) ---
  const gitShadowRaw = env["DM_GIT_SHADOW_DIR"];
  const gitWorkspaceRaw = env["DM_GIT_WORKSPACE_DIR"];
  const gitShadowDir =
    gitShadowRaw === undefined || gitShadowRaw === "" ? undefined : gitShadowRaw;
  const gitWorkspaceDir =
    gitWorkspaceRaw === undefined || gitWorkspaceRaw === "" ? undefined : gitWorkspaceRaw;
  if (gitShadowDir === undefined && gitWorkspaceDir !== undefined) {
    throw new ExtensionLoadError(
      "DM_GIT_WORKSPACE_DIR is set but DM_GIT_SHADOW_DIR is not — W5.2 needs both (or neither)",
    );
  }
  if (gitShadowDir !== undefined && gitWorkspaceDir === undefined) {
    throw new ExtensionLoadError(
      "DM_GIT_SHADOW_DIR is set but DM_GIT_WORKSPACE_DIR is not — W5.2 needs both (or neither)",
    );
  }

  return {
    asof,
    tiermap,
    tiermapPath,
    cache,
    cacheDir,
    nativeByExposed,
    scrubEnabled,
    tsRewriteEnabled,
    logger,
    registry: new InFlightRegistry(),
    ...(gitShadowDir !== undefined && gitWorkspaceDir !== undefined
      ? { gitShadowDir, gitWorkspaceDir }
      : {}),
  };
}

function truthyEnv(v: string | undefined): boolean {
  return v !== undefined && v !== "" && v !== "0" && v.toLowerCase() !== "false";
}

/** Text blocks of a CallToolResult joined to pi's AgentToolResult shape. */
function resultText(result: CallToolResult): { content: { type: "text"; text: string }[] } {
  return {
    content: result.content.map((block) => ({
      type: "text" as const,
      text:
        block !== null &&
        typeof block === "object" &&
        (block as { type?: unknown }).type === "text" &&
        typeof (block as { text?: unknown }).text === "string"
          ? (block as { text: string }).text
          : JSON.stringify(block),
    })),
  };
}

/**
 * Run a native tool frozen at T with the proxy's exact native-call semantics
 * (src/proxy.ts): idempotent cache read-through -> execute -> scrub ->
 * scrub-before-cache write. Used by BOTH the registered dm_* tool bodies
 * (direct player calls) and the registered resource-tier fallback bodies.
 */
async function runNativeCached(
  deps: DmExtensionDeps,
  exposedName: string,
  args: Record<string, unknown>,
  native: NativeTool,
): Promise<{ content: unknown[]; details?: unknown }> {
  const tier = deps.tiermap[exposedName];
  const idempotent = tier === undefined || tier.idempotency === "idempotent";
  const key = deps.cache.key(exposedName, args, deps.asof);
  if (idempotent) {
    const cached = deps.cache.get(key) as CallToolResult | undefined;
    if (cached !== undefined) {
      return resultText(cached);
    }
  }
  const raw = await native.execute(args, { asof: deps.asof });
  const final =
    deps.scrubEnabled === false
      ? raw
      : scrubResult(raw, deps.asof, {
          // Year-less month-day redaction is dm_search-only (scrub.ts).
          redactYearlessMonthDay: exposedName === "dm_search",
        });
  if (idempotent) {
    try {
      deps.cache.set(key, final);
    } catch (err) {
      deps.logger(
        `cache write failed for ${exposedName} (result still returned): ${(err as Error).message}`,
      );
    }
  }
  return resultText(final);
}

/** Derive the exposed (downstream-facing) input schema of a resource-tier tool
 * from its native target's schema by inverting params.argMap. */
function deriveResourceSchema(entry: TierEntry, native: NativeTool): Record<string, unknown> {
  const argMap = entry.params?.["argMap"];
  const props: Record<string, unknown> = {};
  const required: string[] = [];
  if (typeof argMap === "object" && argMap !== null) {
    const nativeProps =
      (native.inputSchema as { properties?: Record<string, unknown> }).properties ?? {};
    const nativeRequired = (native.inputSchema as { required?: string[] }).required ?? [];
    for (const [downArg, nativeArg] of Object.entries(argMap as Record<string, unknown>)) {
      if (typeof nativeArg !== "string") continue;
      if (nativeProps[nativeArg] !== undefined) {
        props[downArg] = nativeProps[nativeArg];
      }
      if (nativeRequired.includes(nativeArg)) {
        required.push(downArg);
      }
    }
  }
  return {
    type: "object",
    properties: props,
    ...(required.length > 0 ? { required } : {}),
  };
}

/** What createDmExtension wired — the offline test asserts against this. */
export interface RegistrationReport {
  /** pi events a handler was registered for (the seven DM-contract events). */
  events: string[];
  /** Tool names registered with pi.registerTool (dm_* natives + resource tier). */
  registeredTools: string[];
}

/**
 * Wire every handler and tool registration onto one pi ExtensionAPI. Exported
 * for tests; the default export is the pi-facing factory.
 */
export function createDmExtension(pi: PiApiSubset, deps: DmExtensionDeps): RegistrationReport {
  const events: string[] = [];
  const on = (event: string, handler: (...args: never[]) => unknown): void => {
    pi.on(event, handler);
    events.push(event);
  };

  // --- request interception (W3.1) ---
  const requestHandler = createRequestHandler({
    tiermap: deps.tiermap,
    asof: deps.asof,
    executeNative: (name, args) => {
      const native = deps.nativeByExposed.get(name);
      if (native === undefined) {
        throw new Error(`unknown native tool "${name}"`);
      }
      return native.execute(args, { asof: deps.asof });
    },
    cache: deps.cache,
    registry: deps.registry,
    scrubEnabled: deps.scrubEnabled,
    timestampRewriteEnabled: deps.tsRewriteEnabled,
    logger: deps.logger,
    gitShadowDir: deps.gitShadowDir,
    gitWorkspaceDir: deps.gitWorkspaceDir,
  });
  on("tool_call", requestHandler as unknown as (...args: never[]) => unknown);

  // --- result tail (W3.2) ---
  const resultHandler = createResultHandler({
    tiermap: deps.tiermap,
    asof: deps.asof,
    cache: deps.cache,
    registry: deps.registry,
    scrubEnabled: deps.scrubEnabled,
    timestampRewriteEnabled: deps.tsRewriteEnabled,
    logger: deps.logger,
  });
  on("tool_result", resultHandler as unknown as (...args: never[]) => unknown);

  // --- payload close (W3.3) ---
  const payloadHandler = createPayloadHandler({
    asof: deps.asof,
    logger: deps.logger,
  });
  on("before_provider_request", payloadHandler as unknown as (...args: never[]) => unknown);

  // --- injection-channel guards (W3.4) ---
  const registeredTools: string[] = [];
  for (const [exposedName, entry] of Object.entries(deps.tiermap)) {
    if (PI_BUILTIN_TOOLS.has(exposedName)) {
      continue; // pi provides these; the tool_call handler governs them
    }
    if (entry.strategy === "native") {
      const native = deps.nativeByExposed.get(exposedName);
      if (native === undefined) {
        deps.logger(
          `tiermap maps native tool "${exposedName}" but no such native tool exists — not registered`,
        );
        continue;
      }
      pi.registerTool({
        name: exposedName,
        label: exposedName,
        description: native.description,
        parameters: native.inputSchema as never,
        execute: (_toolCallId, params) => runNativeCached(deps, exposedName, params, native),
      });
      registeredTools.push(exposedName);
    } else if (entry.strategy === "resource") {
      // webfetch/websearch: NO pi builtin exists to reroute from, so the tool
      // itself must be player-callable. The sanctioned path is the W3.1
      // tool_call block with the scrubbed native output; this registered body
      // is the belt-and-braces fallback if the block ever fails to fire — it
      // still serves frozen content, never raw-live.
      const nativeName = entry.params?.["nativeTool"];
      const native =
        typeof nativeName === "string" ? deps.nativeByExposed.get(nativeName) : undefined;
      if (native === undefined) {
        deps.logger(
          `tiermap maps resource tool "${exposedName}" but its native target is unknown — not registered`,
        );
        continue;
      }
      pi.registerTool({
        name: exposedName,
        label: exposedName,
        description: native.description,
        parameters: deriveResourceSchema(entry, native) as never,
        execute: async (_toolCallId, params) => {
          // Fallback only: mirror the reroute plan (argMap) frozen at T.
          const mapped: Record<string, unknown> = {};
          const argMap = entry.params?.["argMap"];
          if (typeof argMap === "object" && argMap !== null) {
            for (const [downArg, nativeArg] of Object.entries(argMap as Record<string, unknown>)) {
              if (typeof nativeArg === "string" && Object.prototype.hasOwnProperty.call(params, downArg)) {
                mapped[nativeArg] = params[downArg];
              }
            }
          }
          return runNativeCached(deps, exposedName, mapped, native);
        },
      });
      registeredTools.push(exposedName);
    } else {
      // passthrough/requery/deny on a non-builtin name: nothing to register
      // (no such tool exists for the player to call); the tool_call handler
      // would deny any synthetic call anyway. Recorded, not fatal.
      deps.logger(
        `tiermap maps "${exposedName}" (strategy ${entry.strategy}) which is neither a pi builtin nor registrable — skipped`,
      );
    }
  }

  const guards = createChannelGuards({
    asof: deps.asof,
    logger: deps.logger,
    getCommands: () => {
      try {
        return pi.getCommands?.() ?? [];
      } catch {
        return [];
      }
    },
    getAllTools: () => {
      try {
        return pi.getAllTools?.() ?? [];
      } catch {
        return [];
      }
    },
    // The adapter's OWN registered tools are exactly the allowlist beyond pi
    // built-ins — no sibling (the pi-mcp-adapter proxy lane) may load alongside.
    trustedToolNames: registeredTools,
  });
  on("before_agent_start", guards.onBeforeAgentStart as unknown as (...args: never[]) => unknown);
  on("context", guards.onContext as unknown as (...args: never[]) => unknown);
  on("resources_discover", guards.onResourcesDiscover as unknown as (...args: never[]) => unknown);
  on("session_start", guards.onSessionStart as unknown as (...args: never[]) => unknown);

  deps.logger(
    `loaded: asof=${deps.asof} tiermap=${deps.tiermapPath} cache=${deps.cacheDir} ` +
      `scrub=${deps.scrubEnabled ? "on" : "OFF"} tools=[${registeredTools.join(",")}] events=[${events.join(",")}]`,
  );

  return { events, registeredTools };
}

/** pi-facing factory: build deps from process.env (fail-closed), then wire. */
export default function dmPiExtension(pi: PiApiSubset): void {
  const deps = buildDepsFromEnv(process.env);
  createDmExtension(pi, deps);
}
