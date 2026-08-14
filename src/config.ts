import { readFileSync } from "node:fs";
import { join } from "node:path";

/** One downstream MCP server to mount. Its tools are re-exposed as `<ns>_<tool>`. */
export interface DownstreamEntry {
  /** Short namespace prefix used to compose exposed tool names. */
  ns: string;
  /** Executable to spawn, e.g. "node". */
  command: string;
  /** Args for the executable, e.g. ["dist/fixtures/stub-server.js"]. */
  args?: string[];
  /** Extra env for the spawned process (merged over the inherited safe set). */
  env?: Record<string, string>;
}

/** Per-tool tier classification. Only `passthrough`/`deny` execute in P1. */
export interface TierEntry {
  tier: Tier;
  strategy: Strategy;
  /** Defaults to "idempotent" when absent (v0-compat: all existing configs are read-only tools). */
  idempotency: Idempotency;
  params?: Record<string, unknown>;
  /**
   * True when the tool's forwarded result is WORKSPACE FILESYSTEM CONTENT
   * (bash, ls, read, grep, find, write, edit) whose kernel-rendered
   * timestamps must be REWRITTEN to ≤ T at the tool_result layer (W4.1
   * clock-oracle close, src/adapters/pi/timestamps.ts) rather than redacted.
   * Only meaningful on `passthrough` (the forwarded strategy that executes
   * real workspace tools); validated at load (see validateWorkspaceTool).
   */
  workspaceTool?: boolean;
}

export type Tier = 0 | "1a" | "1b" | 2;
export type Strategy = "passthrough" | "requery" | "resource" | "deny" | "native";

/** Whether calling the tool twice with the same args produces the same world. */
export type Idempotency = "idempotent" | "non_idem_local" | "non_idem_egress";

/** Map of exposed (namespaced) tool name to its tier entry. */
export type TierMap = Record<string, TierEntry>;

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

const TIERS: readonly Tier[] = [0, "1a", "1b", 2];
const STRATEGIES: readonly Strategy[] = [
  "passthrough",
  "requery",
  "resource",
  "deny",
  "native",
];
const IDEMPOTENCIES: readonly Idempotency[] = ["idempotent", "non_idem_local", "non_idem_egress"];
const NS_RE = /^[A-Za-z][A-Za-z0-9]*$/;
const TOOL_NAME_RE = /^[A-Za-z][A-Za-z0-9_]*$/;

/** Load and validate config/downstreams.json from `configDir`. */
export function loadDownstreams(configDir: string): DownstreamEntry[] {
  const raw = readJson(join(configDir, "downstreams.json"));
  return validateDownstreams(raw);
}

/** Load and validate config/tiermap.json from `configDir`. */
export function loadTiermap(configDir: string): TierMap {
  const raw = readJson(join(configDir, "tiermap.json"));
  return validateTiermap(raw);
}

function readJson(path: string): unknown {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    throw new ConfigError(`cannot read ${path}: ${(err as Error).message}`);
  }
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new ConfigError(`invalid JSON in ${path}: ${(err as Error).message}`);
  }
}

export function validateDownstreams(raw: unknown): DownstreamEntry[] {
  if (!Array.isArray(raw)) {
    throw new ConfigError("downstreams.json must be an array");
  }
  const seen = new Set<string>();
  const out: DownstreamEntry[] = [];
  raw.forEach((entry, i) => {
    const where = `downstreams[${i}]`;
    if (!isPlainObject(entry)) {
      throw new ConfigError(`${where} must be an object`);
    }
    const ns = entry["ns"];
    if (typeof ns !== "string" || !NS_RE.test(ns)) {
      throw new ConfigError(`${where}.ns must match ${NS_RE.source} (got ${fmt(ns)})`);
    }
    if (seen.has(ns)) {
      throw new ConfigError(`${where}.ns duplicate namespace "${ns}"`);
    }
    seen.add(ns);
    const command = entry["command"];
    if (typeof command !== "string" || command.length === 0) {
      throw new ConfigError(`${where}.command must be a non-empty string (got ${fmt(command)})`);
    }
    const args = entry["args"];
    if (args !== undefined) {
      if (!Array.isArray(args) || args.some((a) => typeof a !== "string")) {
        throw new ConfigError(`${where}.args must be an array of strings`);
      }
    }
    const env = entry["env"];
    if (env !== undefined) {
      if (!isStringRecord(env)) {
        throw new ConfigError(`${where}.env must be an object of string -> string`);
      }
    }
    out.push({
      ns,
      command,
      args: args !== undefined ? (args as string[]) : undefined,
      env: env !== undefined ? (env as Record<string, string>) : undefined,
    });
  });
  return out;
}

export function validateTiermap(raw: unknown): TierMap {
  if (!isPlainObject(raw)) {
    throw new ConfigError("tiermap.json must be an object");
  }
  const out: TierMap = {};
  for (const [toolName, value] of Object.entries(raw)) {
    if (!TOOL_NAME_RE.test(toolName)) {
      throw new ConfigError(
        `tiermap key ${fmt(toolName)} must match ${TOOL_NAME_RE.source}`,
      );
    }
    if (!isPlainObject(value)) {
      throw new ConfigError(`tiermap["${toolName}"] must be an object`);
    }
    const tier = value["tier"];
    if (!TIERS.includes(tier as Tier)) {
      throw new ConfigError(
        `tiermap["${toolName}"].tier must be one of ${TIERS.map(String).join(", ")} (got ${fmt(tier)})`,
      );
    }
    const strategy = value["strategy"];
    if (!STRATEGIES.includes(strategy as Strategy)) {
      throw new ConfigError(
        `tiermap["${toolName}"].strategy must be one of ${STRATEGIES.join(", ")} (got ${fmt(strategy)})`,
      );
    }
    const idempotencyRaw = value["idempotency"];
    let idempotency: Idempotency = "idempotent";
    if (idempotencyRaw !== undefined) {
      if (!IDEMPOTENCIES.includes(idempotencyRaw as Idempotency)) {
        throw new ConfigError(
          `tiermap["${toolName}"].idempotency must be one of ${IDEMPOTENCIES.join(", ")} (got ${fmt(idempotencyRaw)})`,
        );
      }
      idempotency = idempotencyRaw as Idempotency;
    }
    const params = value["params"];
    if (params !== undefined && !isPlainObject(params)) {
      throw new ConfigError(`tiermap["${toolName}"].params must be an object if present`);
    }
    const workspaceTool = value["workspaceTool"];
    if (workspaceTool !== undefined && typeof workspaceTool !== "boolean") {
      throw new ConfigError(
        `tiermap["${toolName}"].workspaceTool must be a boolean (got ${fmt(workspaceTool)})`,
      );
    }
    validateParams(toolName, strategy as Strategy, params);
    validateIdempotency(toolName, idempotency, strategy as Strategy);
    validateWorkspaceTool(toolName, workspaceTool as boolean | undefined, strategy as Strategy);
    out[toolName] = {
      tier: tier as Tier,
      strategy: strategy as Strategy,
      idempotency,
      params: params !== undefined ? (params as Record<string, unknown>) : undefined,
      workspaceTool:
        workspaceTool !== undefined ? (workspaceTool as boolean) : undefined,
    };
  }
  return out;
}

/**
 * Idempotency × strategy cross-field rules, enforced at load (fail-closed):
 *  - `non_idem_egress` mutates or contacts the world outside the capsule, so it is
 *    denied outright — no strategy executes it today.
 *  - `non_idem_local` mutates the player's own workspace, so it cannot be requeried,
 *    resource-swapped, or natively reimplemented — only `passthrough` or `deny`.
 *  - `idempotent` combines with any strategy (no rule).
 */
function validateIdempotency(
  toolName: string,
  idempotency: Idempotency,
  strategy: Strategy,
): void {
  if (idempotency === "non_idem_egress" && strategy !== "deny") {
    throw new ConfigError(
      `tiermap["${toolName}"]: idempotency "non_idem_egress" requires strategy "deny" (got "${strategy}")`,
    );
  }
  if (
    idempotency === "non_idem_local" &&
    strategy !== "passthrough" &&
    strategy !== "deny"
  ) {
    throw new ConfigError(
      `tiermap["${toolName}"]: idempotency "non_idem_local" requires strategy "passthrough" or "deny" (got "${strategy}")`,
    );
  }
}

/**
 * Cross-field rule for `workspaceTool` (W4.1): the flag marks tools whose
 * FORWARDED results are workspace filesystem content, and only `passthrough`
 * executes a real workspace tool. On `requery`/`resource`/`native`/`deny` the
 * flag has no meaning — a requery re-binds args of a data tool, resource and
 * native execute frozen in-process period data, deny executes nothing — so a
 * true value is a config mistake and fails closed at load, exactly like the
 * idempotency × strategy rules above.
 */
function validateWorkspaceTool(
  toolName: string,
  workspaceTool: boolean | undefined,
  strategy: Strategy,
): void {
  if (workspaceTool === true && strategy !== "passthrough") {
    throw new ConfigError(
      `tiermap["${toolName}"]: workspaceTool requires strategy "passthrough" (got "${strategy}")`,
    );
  }
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * Strategy-specific params validation. Errors name the offending tiermap key so a
 * malformed config fails loudly at startup, before any tool call.
 */
function validateParams(
  toolName: string,
  strategy: Strategy,
  params: unknown,
): void {
  const where = `tiermap["${toolName}"].params`;
  if (strategy === "requery") {
    if (params === undefined) {
      return;
    }
    const set = (params as Record<string, unknown>)["set"];
    if (set !== undefined) {
      if (!isPlainObject(set)) {
        throw new ConfigError(`${where}.set must be an object of arg name -> string`);
      }
      for (const [k, v] of Object.entries(set)) {
        if (typeof v !== "string") {
          throw new ConfigError(`${where}.set["${k}"] must be a string (got ${fmt(v)})`);
        }
      }
    }
    return;
  }
  if (strategy === "resource") {
    if (params === undefined) {
      throw new ConfigError(`${where} is required for resource strategy`);
    }
    const nativeTool = (params as Record<string, unknown>)["nativeTool"];
    if (typeof nativeTool !== "string" || nativeTool.length === 0) {
      throw new ConfigError(
        `${where}.nativeTool must be a non-empty string (got ${fmt(nativeTool)})`,
      );
    }
    const argMap = (params as Record<string, unknown>)["argMap"];
    if (!isPlainObject(argMap)) {
      throw new ConfigError(`${where}.argMap must be an object of downstream arg -> native arg`);
    }
    for (const [k, v] of Object.entries(argMap)) {
      if (typeof v !== "string") {
        throw new ConfigError(`${where}.argMap["${k}"] must be a string (got ${fmt(v)})`);
      }
    }
    return;
  }
  // passthrough, deny, native: params unused.
}

function isStringRecord(v: unknown): v is Record<string, string> {
  if (!isPlainObject(v)) {
    return false;
  }
  return Object.values(v).every((v) => typeof v === "string");
}

function fmt(v: unknown): string {
  if (typeof v === "string") {
    return JSON.stringify(v);
  }
  return String(v);
}
