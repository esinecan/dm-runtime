import type { TierEntry } from "./config.js";
import { log } from "./log.js";

/** A transport-agnostic decision: what to do with a classified call, args already resolved. */
export type Plan =
  | { action: "forward"; args: Record<string, unknown> } // run the tool (downstream or native) with these args
  | { action: "reroute"; nativeTool: string; args: Record<string, unknown> } // resource: run this native tool instead
  | { action: "deny"; reason: string };

/**
 * Apply a `requery` strategy's `set` map: every `{argName: value}` becomes an override
 * (or injection) on the outgoing args, with the template token `{asof}` replaced by the
 * asof date. Player-supplied values for those args are ALWAYS overwritten — the player
 * must not be able to lift the time bound.
 *
 * Pure: no transport, no cache, no scrubbing. Moved verbatim from DmProxy.applyRequery,
 * parameterized on `asof` instead of the proxy's options.
 */
export function applyRequery(
  exposedName: string,
  args: Record<string, unknown>,
  entry: TierEntry,
  asof: string,
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...args };
  const set = entry.params?.["set"];
  if (set !== undefined && typeof set === "object" && set !== null) {
    for (const [argName, rawValue] of Object.entries(set as Record<string, unknown>)) {
      if (typeof rawValue !== "string") {
        continue;
      }
      const resolved = rawValue.replaceAll("{asof}", asof);
      next[argName] = resolved;
      log(`requery ${exposedName}: override ${argName}`);
    }
  }
  return next;
}

/**
 * Decide the plan for a DOWNSTREAM tool by strategy. Native tools are not planned here
 * (the proxy handles native execution directly). Mirrors the downstream switch that used
 * to live in DmProxy.dispatch:
 *  - `passthrough` -> forward(args)
 *  - `requery`     -> forward(applyRequery(...))
 *  - `resource`    -> reroute(nativeTool, mappedArgs); a missing nativeTool denies with
 *                     the same message the old runResource emitted.
 *  - `deny`        -> deny(reason)
 *  - `native` on a downstream tool -> deny (misconfig)
 *
 * Pure input -> Plan: no transport, no cache, no scrubber, no `this`. The registry
 * lookup (is the named native tool actually mounted?) stays with the executor.
 */
export function planDownstream(
  exposedName: string,
  entry: TierEntry,
  args: Record<string, unknown>,
  asof: string,
): Plan {
  switch (entry.strategy) {
    case "passthrough":
      return { action: "forward", args };
    case "requery":
      return { action: "forward", args: applyRequery(exposedName, args, entry, asof) };
    case "resource": {
      const nativeToolName = entry.params?.["nativeTool"];
      const argMap = entry.params?.["argMap"];
      if (typeof nativeToolName !== "string") {
        return {
          action: "deny",
          reason: `tool "${exposedName}" resource strategy missing nativeTool`,
        };
      }
      const mapped: Record<string, unknown> = {};
      if (typeof argMap === "object" && argMap !== null) {
        for (const [downArg, nativeArg] of Object.entries(argMap as Record<string, unknown>)) {
          if (typeof nativeArg !== "string") {
            continue;
          }
          if (Object.prototype.hasOwnProperty.call(args, downArg)) {
            mapped[nativeArg] = args[downArg];
          }
        }
      }
      log(`resource ${exposedName} -> ${nativeToolName}`);
      return { action: "reroute", nativeTool: nativeToolName, args: mapped };
    }
    case "deny":
      return {
        action: "deny",
        reason: `tool "${exposedName}" is denied by tiermap (strategy=deny)`,
      };
    case "native":
      // A downstream tool cannot be served by the native strategy.
      return {
        action: "deny",
        reason: `tool "${exposedName}" is a downstream tool but has strategy "native"`,
      };
    default: {
      const exhaustive: never = entry.strategy;
      return {
        action: "deny",
        reason: `unsupported strategy for "${exposedName}": ${String(exhaustive)}`,
      };
    }
  }
}
