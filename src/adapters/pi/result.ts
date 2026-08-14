import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { ResponseCache } from "../../cache.js";
import type { TierMap } from "../../config.js";
import { scrubResult } from "../../scrub.js";
import { authenticDenial } from "./authentic.js";
import type { InFlightRegistry } from "./state.js";
import { rewriteWorkspaceTimestamps } from "./timestamps.js";

/**
 * pi adapter result-interception layer (W3.2 / G1.2).
 *
 * The scrub + cache tail FORWARDED calls only. Per the interaction model measured
 * in docs/porting/pi-event-reach-map.md ("block / mutate / result interaction"):
 * one path per call — reroute and deny completed inside the `tool_call` handler
 * (blocked calls never fire `tool_result`), and native dm_* tools are frozen
 * in-process and never registered. This handler therefore:
 *
 *  1. correlates the result to the plan the request handler chose, via the shared
 *     in-flight registry keyed on pi's `toolCallId` (present on both event types,
 *     pi 0.84.1 types.d.ts);
 *  2. scrubs the result content and returns `{content}` so the model sees the
 *     scrubbed text (probe b: the real content never reaches the transcript);
 *  3. writes the shared-world cache for `idempotent` tools, keyed
 *     (toolName, canonical args, T) — the same canonicalization the MCP proxy
 *     uses (src/cache.ts) — consulting the W2 idempotency classification from the
 *     tiermap BEFORE writing. Never reads: the forwarded call has already
 *     executed by the time `tool_result` fires (read-through belongs to the
 *     reroute path in request.ts, where execution can still be avoided).
 *
 * Never throws: a scrub failure fails CLOSED (period-authentic substitute, no
 * raw leak); a cache failure degrades to scrub-only. Everything transport-shaped
 * is injected, mirroring request.ts.
 */

/** Minimal pi content-block shape (TextContent | ImageContent subset). */
export type PiContentBlock = { type: string } & Record<string, unknown>;

/** pi's `tool_result` event (the subset this handler reads). */
export interface ToolResultEvent {
  type?: "tool_result";
  /** Correlator shared with the `tool_call` event (registry key). */
  toolCallId: string;
  toolName: string;
  /** The (post-mutation) input the tool executed with. */
  input?: Record<string, unknown>;
  content: PiContentBlock[];
  isError?: boolean;
}

/** pi's `tool_result` handler return shape: `{content}` replaces the result. */
export type ToolResultEventResult =
  | { content?: PiContentBlock[]; isError?: boolean }
  | undefined;

export interface ResultHandlerDeps {
  /** Exposed-tool name -> tier entry classification (W2 idempotency source). */
  tiermap: TierMap;
  /** Frozen date T (YYYY-MM-DD). */
  asof: string;
  /** Response cache; write-only here for forwarded calls. */
  cache?: ResponseCache;
  /** Shared with the request handler: forwarded-call plan contexts. */
  registry: InFlightRegistry;
  /** When false, results flow raw and nothing is substituted (debug only). */
  scrubEnabled?: boolean;
  /**
   * When false, the W4.1 workspace-timestamp rewriter is skipped (break knob,
   * DM_DISABLE_TS_REWRITE=1): real kernel mtimes then reach the scrub, which
   * redacts ISO stamps to markers and lets year-less ls month-days through
   * untouched — the documented leak break mode shows. Default true.
   */
  timestampRewriteEnabled?: boolean;
  /** Diagnostics sink for caught errors (defaults to silent). */
  logger?: (message: string) => void;
}

/**
 * Apply the W4.1 workspace-timestamp rewriter to every text block of a
 * result, returning a shallow clone (mirrors scrubResult's cloning so the
 * cached/original objects are never mutated). Non-text blocks pass through.
 */
function rewriteResultTimestamps(
  result: CallToolResult,
  asof: string,
  enabled: boolean,
): CallToolResult {
  if (!enabled || !result || !Array.isArray(result.content)) {
    return result;
  }
  const content = result.content.map((block) => {
    if (
      block !== null &&
      typeof block === "object" &&
      block.type === "text" &&
      typeof (block as { text?: unknown }).text === "string"
    ) {
      const textBlock = block as { type: "text"; text: string };
      return { ...textBlock, text: rewriteWorkspaceTimestamps(textBlock.text, asof) };
    }
    return block;
  });
  return { ...result, content };
}

/**
 * Build the async `tool_result` handler. Never throws: unknown results fail open
 * (see the registry-miss comment below), scrub errors fail closed, cache errors
 * degrade to scrub-only.
 */
export function createResultHandler(
  deps: ResultHandlerDeps,
): (event: ToolResultEvent) => Promise<ToolResultEventResult> {
  return async (event: ToolResultEvent): Promise<ToolResultEventResult> => {
    let entry: ReturnType<InFlightRegistry["consume"]>;
    try {
      entry = deps.registry.consume(event.toolCallId);
    } catch (err) {
      deps.logger?.(
        `tool_result registry error for "${event.toolName}": ${(err as Error)?.message ?? String(err)}`,
      );
      return undefined;
    }

    if (entry === undefined) {
      // Fail-open here is safe for CACHE purposes: unknown results can only come
      // from calls the request handler already governed. pi fires tool_result
      // only for calls that executed, and every executing tool_call passed
      // through the request handler, which forwards (registers), reroutes/denies
      // (blocked — no tool_result), or admits native dm_* tools (frozen
      // in-process, never registered, period data only). An unregistered id
      // therefore means a reroute/deny that completed in tool_call, a native
      // call, an already-consumed duplicate — or a capacity-evicted FORWARDED
      // entry. That last case must not flow raw: if the tiermap says this tool
      // is a forwarded strategy, scrub anyway (no cache write — the
      // post-mutation args snapshot is gone with the evicted entry).
      const tier = deps.tiermap[event.toolName];
      const wasForwarded =
        tier !== undefined &&
        (tier.strategy === "passthrough" || tier.strategy === "requery");
      deps.logger?.(
        `tool_result with no registry entry for "${event.toolName}" (${wasForwarded ? "evicted forwarded — scrub-only" : "reroute/deny/native or duplicate — passthrough"})`,
      );
      if (wasForwarded && deps.scrubEnabled !== false) {
        try {
          const rawMiss: CallToolResult = {
            content: (Array.isArray(event.content)
              ? event.content
              : []) as unknown as CallToolResult["content"],
            isError: event.isError === true,
          };
          // W4.1: workspace tools get timestamp REWRITE before the scrub, so
          // their metadata stamps are plausible ≤ T and only genuine document
          // dates reach the redactor (a redaction marker on the player's own
          // file mtime is itself a tell).
          const missWithTimestamps =
            tier?.workspaceTool === true
              ? rewriteResultTimestamps(
                  rawMiss,
                  deps.asof,
                  deps.timestampRewriteEnabled !== false,
                )
              : rawMiss;
          const scrubbedMiss = scrubResult(
            missWithTimestamps,
            deps.asof,
            { redactYearlessMonthDay: false },
          );
          return {
            content: scrubbedMiss.content as unknown as PiContentBlock[],
          };
        } catch (err) {
          deps.logger?.(
            `tool_result miss-path scrub error for "${event.toolName}" — failing closed: ${(err as Error)?.message ?? String(err)}`,
          );
          return {
            content: [
              {
                type: "text",
                text: authenticDenial(event.toolName, event.input ?? {}),
              },
            ],
            isError: true,
          };
        }
      }
      return undefined;
    }

    const plan = entry;

    const raw: CallToolResult = {
      content: (Array.isArray(event.content)
        ? event.content
        : []) as unknown as CallToolResult["content"],
      isError: event.isError === true,
    };

    // Cache write-through (idempotent only). The W2 guard: consult the tiermap
    // classification BEFORE writing — same rule DmProxy.dispatch applies. A
    // missing tiermap entry is fail-safe non-idempotent (no write).
    const writeCache = (result: CallToolResult): void => {
      if (deps.cache === undefined) {
        return;
      }
      const tier = deps.tiermap[plan.toolName];
      if (tier === undefined || tier.idempotency !== "idempotent") {
        return;
      }
      const key = deps.cache.key(plan.toolName, plan.args, deps.asof);
      deps.cache.set(key, result); // caller catches cache errors
    };

    if (deps.scrubEnabled === false) {
      // Debug only: the model gets the raw forwarded result, mirroring the
      // proxy's scrub-off convention (cache stores what the player sees).
      try {
        writeCache(raw);
      } catch (err) {
        deps.logger?.(`tool_result cache write skipped: ${(err as Error)?.message ?? String(err)}`);
      }
      return undefined;
    }

    let scrubbed: CallToolResult;
    try {
      // W4.1 rewrite-before-scrub: workspace tools (tiermap `workspaceTool`)
      // have their filesystem-metadata timestamps rewritten to plausible ≤ T
      // values first; the scrub then redacts only genuine document dates. The
      // tier entry is consulted via the tiermap (the flag, never a hardcoded
      // name list), exactly as the request handler reclassifies on the same
      // map.
      const tier = deps.tiermap[plan.toolName];
      const withTimestamps =
        tier?.workspaceTool === true
          ? rewriteResultTimestamps(
              raw,
              deps.asof,
              deps.timestampRewriteEnabled !== false,
            )
          : raw;
      scrubbed = scrubResult(withTimestamps, deps.asof, {
        // Year-less month-day redaction is dm_search-only (see scrub.ts); a
        // forwarded call reaching here is a downstream tool, never dm_search
        // itself (native strategy), so this option stays off.
        redactYearlessMonthDay: false,
      });
    } catch (err) {
      deps.logger?.(
        `tool_result scrub error for "${plan.toolName}" — failing closed: ${(err as Error)?.message ?? String(err)}`,
      );
      // Fail closed: no raw leak on a scrub crash. Period-authentic substitute,
      // shaped exactly like a blocked tool_call's reason (W3.1 authentic.ts).
      return {
        content: [
          {
            type: "text",
            text: authenticDenial(plan.toolName, event.input ?? plan.args),
          },
        ],
        isError: true,
      };
    }

    try {
      writeCache(scrubbed); // scrub-before-cache (invariant #7): store the scrubbed bytes
    } catch (err) {
      deps.logger?.(
        `tool_result cache write failed for "${plan.toolName}" (scrubbed result still returned): ${(err as Error)?.message ?? String(err)}`,
      );
    }
    return { content: scrubbed.content as unknown as PiContentBlock[] };
  };
}
