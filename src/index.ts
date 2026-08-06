import { resolve } from "node:path";
import { DmProxy } from "./proxy.js";
import { requireAsof } from "./asof.js";
import { ConfigError, loadDownstreams, loadTiermap } from "./config.js";
import { log } from "./log.js";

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

  const proxy = new DmProxy({ asof, downstreams, tiermap, cacheDir });
  await proxy.start();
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
  // We cannot know downstream tool names without mounting, so this is a best-effort
  // hint keyed on namespace prefixes present in the tiermap vs. downstreams declared.
  const declaredNs = new Set(downstreams.map((d) => d.ns));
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
