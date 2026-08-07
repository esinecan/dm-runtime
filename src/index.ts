import { resolve } from "node:path";
import { DmProxy } from "./proxy.js";
import { requireAsof } from "./asof.js";
import { ConfigError, loadDownstreams, loadTiermap } from "./config.js";
import { log } from "./log.js";
import { createFetcher } from "./native/http.js";
import { createNativeTools, NATIVE_NS } from "./native/index.js";

/**
 * dm-runtime P1 entry point. Loads DM_ASOF + config, builds the proxy, serves MCP
 * over stdio. Exits nonzero with a one-line message on any startup problem.
 */
async function main(): Promise<void> {
  const asof = requireAsof();

  const configDir = resolveConfigDir();
  const cacheDir = resolve(process.env["DM_CACHE_DIR"] ?? ".cache");

  let downstreams;
  let tiermap;
  try {
    downstreams = loadDownstreams(configDir);
    tiermap = loadTiermap(configDir);
  } catch (err) {
    if (err instanceof ConfigError) {
      process.stderr.write(`dm-runtime: config error: ${err.message}\n`);
      process.exit(1);
    }
    throw err;
  }

  warnUnmappedTools(downstreams, tiermap);

  // dm_search fail-loud key check: if the tiermap maps it, BRAVE_API_KEY must be
  // present at startup. Never degrade silently mid-eval — a mid-run key removal
  // would otherwise surface as an opaque "search unavailable" on every call instead
  // of a clear startup error. Absence of the key is fine when dm_search is unmapped.
  const braveApiKey = process.env["BRAVE_API_KEY"];
  if (tiermap["dm_search"] !== undefined && (braveApiKey === undefined || braveApiKey === "")) {
    process.stderr.write(
      "dm-runtime: config error: tiermap maps dm_search but BRAVE_API_KEY is not set in the environment\n",
    );
    process.exit(1);
  }

  const fetcher = createFetcher();
  const nativeTools = createNativeTools(fetcher, { braveApiKey });
  const scrubEnabled = !truthyEnv(process.env["DM_DISABLE_SCRUB"]);
  if (!scrubEnabled) {
    log("WARNING: DM_DISABLE_SCRUB is set — the outbound scrubber is OFF (debug only; the leak probe uses this)");
  }

  const proxy = new DmProxy({ asof, downstreams, tiermap, cacheDir, nativeTools, scrubEnabled });
  await proxy.start();
}

function truthyEnv(v: string | undefined): boolean {
  return v !== undefined && v !== "" && v !== "0" && v.toLowerCase() !== "false";
}

function resolveConfigDir(): string {
  const raw = process.env["DM_CONFIG_DIR"];
  return resolve(raw ?? "config");
}

/**
 * Tools exposed by downstreams but absent from the tiermap are fail-closed at call
 * time. Surface them at startup so operators notice the gap instead of discovering
 * it as a runtime error from the player.
 */
function warnUnmappedTools(
  downstreams: { ns: string }[],
  tiermap: Record<string, unknown>,
): void {
  // The `dm` namespace is virtual (native tools), always implicitly declared.
  const declaredNs = new Set<string>([...downstreams.map((d) => d.ns), NATIVE_NS]);
  for (const toolName of Object.keys(tiermap)) {
    const ns = toolName.split("_")[0];
    if (ns !== undefined && !declaredNs.has(ns)) {
      log(`tiermap references "${toolName}" but no downstream namespace "${ns}" is declared`);
    }
  }
}

main().catch((err) => {
  process.stderr.write(`dm-runtime: fatal: ${(err as Error).message}\n`);
  process.exit(1);
});
