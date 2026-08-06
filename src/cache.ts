import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { canonicalStringify } from "./canonical.js";

/**
 * On-disk response cache for passthrough tool calls. Keyed by
 * sha256(toolName + canonical-json(args) + DM_ASOF). A hit returns the stored
 * CallToolResult without touching the downstream; a miss forwards, then writes.
 *
 * The cache is per-date by construction (DM_ASOF is part of the key), which is
 * what makes retrocasts reproducible and cheap to re-run.
 */
export class ResponseCache {
  constructor(private readonly dir: string) {
    mkdirSync(dir, { recursive: true });
  }

  /** Stable hash key for a (toolName, args, asof) triple. */
  key(toolName: string, args: unknown, asof: string): string {
    const hash = createHash("sha256");
    hash.update(toolName);
    hash.update("\u0000");
    hash.update(canonicalStringify(args ?? null));
    hash.update("\u0000");
    hash.update(asof);
    return hash.digest("hex");
  }

  /** Returns the cached value, or undefined on miss. */
  get(key: string): unknown | undefined {
    const path = this.pathFor(key);
    if (!existsSync(path)) {
      return undefined;
    }
    return JSON.parse(readFileSync(path, "utf8"));
  }

  /** Writes the value for the given key. */
  set(key: string, value: unknown): void {
    writeFileSync(this.pathFor(key), JSON.stringify(value), "utf8");
  }

  private pathFor(key: string): string {
    return join(this.dir, `${key}.json`);
  }
}
