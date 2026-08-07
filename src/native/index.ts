import type { Fetcher, NativeTool } from "./types.js";
import { MarketDaily } from "./market.js";
import { DmSearch } from "./search.js";
import { WaybackFetch } from "./wayback.js";

/** Virtual namespace prefix for native tools: `dm_<toolname>`. */
export const NATIVE_NS = "dm";

/** The player-facing exposed name for a native tool. */
export function nativeExposedName(tool: NativeTool): string {
  return `${NATIVE_NS}_${tool.name}`;
}

export interface NativeToolsOptions {
  /** Brave Search API key for `dm_search`. Read from env at construction time only —
   * never persisted, never logged. Undefined is fine as long as `dm_search` is not
   * mapped in the tiermap (src/index.ts enforces this at startup). */
  braveApiKey?: string;
}

/**
 * Construct all native tools wired to the given fetcher. The proxy registers each one
 * under `dm_<name>`; each still needs a `native` tiermap entry to be callable.
 */
export function createNativeTools(fetcher: Fetcher, options: NativeToolsOptions = {}): NativeTool[] {
  return [new WaybackFetch(fetcher), new MarketDaily(fetcher), new DmSearch(fetcher, options.braveApiKey)];
}
