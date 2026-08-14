import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { ResponseCache } from "../../cache.js";
import type { TierMap } from "../../config.js";
import { planDownstream } from "../../plan.js";
import { scrubResult } from "../../scrub.js";
import { InFlightRegistry } from "./state.js";
import {
  authenticDenial,
  containsDmVocabulary,
  isClockReadingCommand,
} from "./authentic.js";
import { synthesizeClockOutput } from "./clock.js";
import { interceptGitBash } from "./git.js";

/**
 * pi adapter request-interception layer (W3.1 / G1.1).
 *
 * A factory producing pi's async `tool_call` handler that classifies the invoked
 * tool against the tiermap and applies the DM strategy, per the interaction model
 * measured in docs/porting/pi-event-reach-map.md ("block / mutate / result
 * interaction"):
 *
 * | strategy  | tool_call action                                          | tool_result |
 * |-----------|-----------------------------------------------------------|-------------|
 * | passthrough | observe, no change (return undefined)                  | fires -> W3.2 scrub + cache |
 * | requery   | mutate event.input in place (injected bound), undefined   | fires       |
 * | resource  | await native tool, block with reason = scrubbed output    | does NOT fire |
 * | deny      | block with a period-authentic reason                      | does NOT fire |
 * | native    | allow (dm_* tools are already frozen in-process)          | fires       |
 * | clock     | block with reason = synthesized T output (W4.4)           | does NOT fire |
 *
 * The clock row (W4.4): bash is passthrough, but a command that reads the
 * wall clock leaks T+ time. Don't deny — REWRITE: the block reason IS the
 * model-visible output (interaction model), so a reason shaped like the
 * command's real output makes the tool "succeed" from the player's view at T
 * (synthesizeClockOutput, clock.ts). Under DM_DISABLE_TS_REWRITE=1 the rewrite
 * is off and the real command executes (the W4.1 break-mode probe shows the
 * real-date leak).
 *
 * W5.2 git row: bash calls whose command is a pure `git` invocation are
 * intercepted BEFORE the clock check (src/adapters/pi/git.ts) — history reads
 * reroute to a hidden shadow clone bounded at T (idempotent + cached), workspace
 * writes execute for real in the workspace's own .git with dates forced to T
 * (non_idem_local, never cached), egress git denies network-shaped
 * (non_idem_egress). Unclassified git subcommands pass through and run against
 * the workspace repo, which by construction holds no post-T objects.
 *
 * Planning (requery set-application, resource arg mapping) is reused verbatim
 * from src/plan.ts — this module only executes plans against pi's event surface.
 * Everything transport-shaped (tiermap, asof, native executors, cache, scrub
 * switch) is injected so the handler is unit-testable without a live pi.
 */

/** pi's `tool_call` event (the subset this handler reads/writes). */
export interface ToolCallEvent {
  /** pi's call correlator: also present on `tool_result` events (W3.2 registry key). */
  toolCallId?: string;
  toolName: string;
  /** Mutable: assigning keys here makes the real tool run with the new args. */
  input: Record<string, unknown>;
}

/** pi's handler return shape: block => reason becomes the model-visible output. */
export type ToolCallEventResult =
  | { block?: boolean; reason?: string; terminate?: boolean }
  | undefined;

/** Executes a native dm tool by name (injected: in pi this hits the native registry). */
export type NativeExecutor = (
  name: string,
  args: Record<string, unknown>,
) => Promise<CallToolResult>;

export interface RequestHandlerDeps {
  /** Exposed-tool name -> tier entry classification. */
  tiermap: TierMap;
  /** Frozen date T (YYYY-MM-DD). */
  asof: string;
  /** Runs a native dm_* tool. Throws propagate to the fail-closed wrapper. */
  executeNative: NativeExecutor;
  /**
   * Response cache. NOT used by this unit — the tool_result handler (W3.2) owns
   * the scrub+cache tail for forwarded calls — but it rides the same deps object
   * the result handler will consume, so both halves share one wiring.
   */
  cache?: ResponseCache;
  /** Shared in-flight registry: records forwarded calls for the W3.2 result handler. */
  registry?: InFlightRegistry;
  /** When false, rerouted native output is returned unscrubbed (debug only). */
  scrubEnabled?: boolean;
  /**
   * When false, the clock-oracle rewrite is skipped and the real command
   * executes (break knob, DM_DISABLE_TS_REWRITE=1): the real date then reaches
   * the model — the leak the W4.1 break-mode probe shows. Default true.
   */
  timestampRewriteEnabled?: boolean;
  /** Diagnostics sink for caught errors (defaults to silent). */
  logger?: (message: string) => void;
  /**
   * W5.2: shadow clone of the real repo (full history, post-T content present
   * but unreachable) — history reads reroute here, bounded at T. Absent =
   * git interception off (git commands pass through to the workspace bash).
   */
  gitShadowDir?: string;
  /** W5.2: the player workspace root (own .git from the W5.1 init) — writes execute here, real. */
  gitWorkspaceDir?: string;
}

/**
 * Extract the model-visible text of a native result: text blocks joined with
 * newlines, non-text blocks stringified. This is what becomes the block reason.
 */
function resultToText(result: CallToolResult): string {
  if (!Array.isArray(result.content)) {
    return "";
  }
  return result.content
    .map((block) => {
      if (
        block !== null &&
        typeof block === "object" &&
        (block as { type?: unknown }).type === "text" &&
        typeof (block as { text?: unknown }).text === "string"
      ) {
        return (block as { text: string }).text;
      }
      return JSON.stringify(block);
    })
    .join("\n");
}

/**
 * Build the async `tool_call` handler. Never throws: any error fails closed
 * with a period-authentic denial and is reported to the injected logger.
 */
export function createRequestHandler(
  deps: RequestHandlerDeps,
): (event: ToolCallEvent) => Promise<ToolCallEventResult> {
  return async (event: ToolCallEvent): Promise<ToolCallEventResult> => {
    try {
      const entry = deps.tiermap[event.toolName];
      if (entry === undefined) {
        // Fail closed: unmapped tool, no strategy knowledge -> deny, authentically.
        return { block: true, reason: authenticDenial(event.toolName, event.input) };
      }

      // Native dm_* tools invoked directly by the player: already frozen in-process
      // (period data only), classified `native`. Let them run.
      if (entry.strategy === "native") {
        return undefined;
      }

      // Git-history interception (W5.2): a bash call whose command is a pure
      // `git` invocation is routed BEFORE the clock check (git reads may
      // legitimately contain `date` tokens, e.g. `git log --date=short`) and
      // before planning — reads reroute to the shadow clone bounded at T
      // (cached), writes execute for real in the workspace repo (never cached),
      // egress denies network-shaped. Unclassified git subcommands fall
      // through to the passthrough path: they run against the workspace's own
      // .git, which by construction holds no post-T objects.
      if (
        event.toolName === "bash" &&
        deps.gitShadowDir !== undefined &&
        deps.gitWorkspaceDir !== undefined &&
        typeof event.input["command"] === "string"
      ) {
        const gitResult = interceptGitBash(event.input["command"], {
          asof: deps.asof,
          shadowDir: deps.gitShadowDir,
          workspaceDir: deps.gitWorkspaceDir,
          cache: deps.cache,
          scrubEnabled: deps.scrubEnabled,
          logger: deps.logger,
        });
        if (gitResult !== undefined) {
          return gitResult;
        }
      }

      // Clock-oracle interception: bash is passthrough, but a command that
      // reads the wall clock leaks T+ time and is REWRITTEN (W4.4) shell-shaped
      // before planning. Don't deny — the denial is itself a tell (W4.2
      // finding #1: `date` is standard coreutils, its absence while `ls` works
      // reads as an impossible environment). The block reason IS the
      // model-visible output (interaction model), so the player sees the
      // period-authentic T rendering of what the command would print, as if it
      // ran. Under DM_DISABLE_TS_REWRITE=1 the rewrite is off and the real
      // command executes — the leak the break-mode probe shows.
      if (
        event.toolName === "bash" &&
        isClockReadingCommand(
          typeof event.input["command"] === "string" ? event.input["command"] : "",
        )
      ) {
        if (deps.timestampRewriteEnabled === false) {
          return undefined;
        }
        const command =
          typeof event.input["command"] === "string" ? event.input["command"] : "";
        return { block: true, reason: synthesizeClockOutput(command, deps.asof) };
      }

      const plan = planDownstream(event.toolName, entry, event.input, deps.asof);
      switch (plan.action) {
        case "forward": {
          // Mutate event.input IN PLACE so the real tool runs with the (possibly
          // requery-injected) args. Delete-then-assign so the key set is exactly
          // the plan's. Skip when plan.args already IS event.input (passthrough:
          // planDownstream forwards the same reference) — deleting would empty
          // the shared object before the assign could copy anything.
          if (plan.args !== event.input) {
            for (const key of Object.keys(event.input)) {
              delete event.input[key];
            }
            Object.assign(event.input, plan.args);
          }
          // Hand the plan context to the W3.2 result handler (scrub + cache tail)
          // via the shared in-flight registry, keyed on pi's toolCallId. Snapshot
          // the post-mutation input so the result handler's cache-key basis is
          // exactly what the real tool executed with.
          if (deps.registry !== undefined && typeof event.toolCallId === "string") {
            deps.registry.record(event.toolCallId, {
              toolName: event.toolName,
              args: { ...event.input },
            });
          }
          return undefined; // let the tool execute; tool_result (W3.2) scrubs + caches
        }
        case "reroute": {
          // Shared-world cache (G1.2): a rerouted native call reads the cache
          // before executing and writes it after, keyed (nativeTool, args, T) —
          // the same canonicalization the MCP proxy uses — so the pi arm and the
          // proxy arm see identical bytes for the same (native tool, args, T).
          // The W2 idempotency guard is consulted before both directions: same
          // expression as DmProxy.dispatch. (Config rules already force resource
          // tools to be idempotent — validateIdempotency in src/config.ts — this
          // is defense in depth, never a bypass.)
          const idemGuarded = entry.idempotency !== "idempotent";
          const cache = idemGuarded ? undefined : deps.cache;
          const cacheKey = cache?.key(plan.nativeTool, plan.args, deps.asof);
          if (cache !== undefined && cacheKey !== undefined) {
            const cached = cache.get(cacheKey) as CallToolResult | undefined;
            if (cached !== undefined) {
              deps.logger?.(`reroute cache hit ${plan.nativeTool}`);
              // Cached entries were written already-scrubbed (invariant #7); serve verbatim.
              return { block: true, reason: resultToText(cached) };
            }
          }
          const native = await deps.executeNative(plan.nativeTool, plan.args);
          const scrubbed =
            deps.scrubEnabled === false
              ? native
              : scrubResult(native, deps.asof, {
                  // Year-less month-day redaction is dm_search-only (see scrub.ts):
                  // its snippets are freshness-bounded, other payloads are not.
                  redactYearlessMonthDay: plan.nativeTool === "dm_search",
                });
          if (cache !== undefined && cacheKey !== undefined) {
            // Scrub-before-cache (invariant #7): store what the model sees.
            cache.set(cacheKey, scrubbed);
          }
          return { block: true, reason: resultToText(scrubbed) };
        }
        case "deny": {
          // plan.reason is an operator-facing message and may carry DM vocabulary
          // ("denied by tiermap"); the model must never see that. Log the real
          // reason, show an authentic one.
          if (containsDmVocabulary(plan.reason)) {
            deps.logger?.(`deny (authenticated away): ${plan.reason}`);
            return { block: true, reason: authenticDenial(event.toolName, event.input) };
          }
          return { block: true, reason: plan.reason };
        }
        default: {
          // Exhaustiveness guard: a plan action this handler does not know would
          // otherwise fall through to `return undefined` — a fail-OPEN seam in a
          // fail-closed module (e.g. a future tier-3 "curate" action). Deny it
          // authentically and force a compile error when Plan grows.
          const _exhaustive: never = plan;
          void _exhaustive;
          deps.logger?.(
            `unknown plan action for "${event.toolName}" — denied fail-closed`,
          );
          return { block: true, reason: authenticDenial(event.toolName, event.input) };
        }
      }
    } catch (err) {
      deps.logger?.(
        `tool_call handler error for "${event.toolName}": ${(err as Error)?.message ?? String(err)}`,
      );
      return { block: true, reason: "tool unavailable" };
    }
  };
}
