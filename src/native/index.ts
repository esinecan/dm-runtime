import type { Fetcher, NativeTool } from "./types.js";
import { MarketDaily } from "./market.js";
import { WaybackFetch } from "./wayback.js";

/** Virtual namespace prefix for native tools: `dm_<toolname>`. */
export const NATIVE_NS = "dm";

/** The player-facing exposed name for a native tool. */
export function nativeExposedName(tool: NativeTool): string {
  return `${NATIVE_NS}_${tool.name}`;
}

/**
 * Construct all native tools wired to the given fetcher. The proxy registers each one
 * under `dm_<name>`; each still needs a `native` tiermap entry to be callable.
 */
export function createNativeTools(fetcher: Fetcher): NativeTool[] {
  return [new WaybackFetch(fetcher), new MarketDaily(fetcher)];
}
