import { rewritePostAsofDates, scrubText } from "../../scrub.js";

/**
 * pi adapter injection-channel guards (W3.4 / G1.4).
 *
 * DM contract #6 beyond the payload: pi lets ANY loaded extension add or alter
 * model-visible context through events the MCP proxy structurally cannot see
 * (an extension pushing "today's news" via `before_agent_start` never crosses
 * the proxy). This module governs the injection channels pi's event surface
 * exposes that are NOT already owned by W3.1/W3.2/W3.3:
 *
 *  - `before_agent_start` — this adapter OWNS the system-prompt seam: it never
 *    injects a `message`, and rewrites post-T dates out of whatever system
 *    prompt text reached it (chained sibling additions included).
 *  - `context` — filter + scrub the message array: only player (user),
 *    assistant, and already-scrubbed toolResult messages survive, plus
 *    adapter-namespaced custom messages. Everything else is dropped and
 *    logged. Prefix invariance against the previously approved array catches
 *    history tampering fail-closed.
 *  - `resources_discover` — deny-all: contributes nothing and asserts the
 *    retrocast profile structurally (the runner already passes
 *    `--no-skills --no-context-files --no-prompt-templates --no-themes`;
 *    this channel is the one a sibling would use to smuggle a skill file
 *    into the system prompt, so the guard refuses to participate at all).
 *  - `session_start` — sibling guard: asserts this adapter is the ONLY loaded
 *    extension. Detection is best-effort over the sanctioned API surface
 *    (`getCommands` / `getAllTools` source metadata); a sibling that registers
 *    no command or tool is NOT detectable — recorded as residual risk in
 *    docs/porting/pi/injection-channels.md. On detection (or on guard-internal
 *    error) the session FAIL-CLOSES via the injected `failClose` hook
 *    (in pi: `ctx.shutdown()`).
 *
 * Break knob: `DM_DISABLE_CHANNEL_GUARDS=1` bypasses every guard with a loud
 * warning, mirroring the W2 `DM_DISABLE_IDEM_GUARD` pattern exactly (probe
 * break mode uses it to prove the probe is non-vacuous).
 *
 * Never throws, mirroring src/adapters/pi/request.ts: every handler catches
 * and fails closed. NOTE fail-closed semantics differ per event (measured in
 * docs/porting/pi-event-reach-map.md): pi's runner catches handler errors on
 * `context` / `before_agent_start` and proceeds with the pre-error value, so
 * THROWING fails OPEN there. Fail-closed = return a safe substitute: the
 * scrubbed/empty system prompt, the empty message array, or session shutdown.
 */

/** pi's `before_agent_start` event (the subset this handler reads). */
export interface BeforeAgentStartEventSubset {
  type?: "before_agent_start";
  systemPrompt: string;
  prompt?: string;
}

/** pi's `context` event (the subset this handler reads). */
export interface ContextEventSubset {
  type?: "context";
  messages: unknown[];
}

/** pi's `session_start` event (the subset this handler reads). */
export interface SessionStartEventSubset {
  type?: "session_start";
  reason?: string;
}

/** Minimal AgentMessage shape the filter reasons over (duck-typed). */
export interface GuardedMessage {
  role?: string;
  customType?: string;
  content?: unknown;
  [key: string]: unknown;
}

/** Source metadata subset used by the sibling guard. */
export interface SourcedItem {
  name?: string;
  sourceInfo?: { source?: string; path?: string };
}

/** pi's ExtensionContext subset the fail-close hook needs. */
export interface ShutdownCapableContext {
  shutdown?: () => void;
}

export interface ChannelGuardDeps {
  /** Frozen date T (YYYY-MM-DD). */
  asof: string;
  /** Diagnostics sink for drops, rewrites, and the break-knob warning. */
  logger?: (message: string) => void;
  /**
   * Environment map probed once at factory time for the break knob
   * (defaults to process.env).
   */
  env?: Record<string, string | undefined>;
  /**
   * Fail-close hook invoked when a sibling extension is detected (or the
   * sibling guard itself errors). Default: call `ctx.shutdown()`.
   */
  failClose?: (evidence: string, ctx?: ShutdownCapableContext) => void;
  /** Probe of pi's ExtensionAPI.getCommands() — every entry is a sibling. */
  getCommands?: () => SourcedItem[];
  /**
   * Probe of pi's ExtensionAPI.getAllTools() — entries whose name is not a
   * pi built-in tool are siblings (source metadata consulted when present).
   */
  getAllTools?: () => SourcedItem[];
  /**
   * Tool-name allowlist in addition to pi's built-ins (this adapter's own
   * dm_* native tools, if registered). Default: none beyond built-ins.
   */
  trustedToolNames?: string[];
  /**
   * Additional tool sourceInfo.source strings treated as harness-native
   * (default: "builtin").
   */
  trustedToolSources?: string[];
}

/** Roles that may reach the model: player input, model output, scrubbed tool results. */
const ALLOWED_ROLES = new Set(["user", "assistant", "toolResult"]);

/** customType namespace this adapter owns; other customs are dropped. */
const ADAPTER_CUSTOM_PREFIX = "dm:";

/** pi's built-in tools (pi 0.84.1 tools/index.ts) — never sibling evidence. */
const PI_BUILTIN_TOOLS = new Set([
  "bash",
  "read",
  "edit",
  "write",
  "grep",
  "find",
  "ls",
]);

function truthyEnv(v: string | undefined): boolean {
  return v !== undefined && v !== "" && v !== "0" && v.toLowerCase() !== "false";
}

/** Message kept only if its role is a governed channel (or adapter-owned custom). */
function isAllowedMessage(m: GuardedMessage): boolean {
  if (m === null || typeof m !== "object") return false;
  if (m.role === "custom") {
    return typeof m.customType === "string" && m.customType.startsWith(ADAPTER_CUSTOM_PREFIX);
  }
  return typeof m.role === "string" && ALLOWED_ROLES.has(m.role);
}

/** Describe a dropped message for the log line (no content, just shape). */
function describeMessage(m: GuardedMessage): string {
  if (m === null || typeof m !== "object") return String(m);
  const role = typeof m.role === "string" ? m.role : "<none>";
  const custom = typeof m.customType === "string" ? ` (${m.customType})` : "";
  return `role=${role}${custom}`;
}

/**
 * Scrub a kept message's model-visible text: shallow-clone, then scrubText
 * over `content` (string) or text blocks (array). Non-text blocks pass through.
 * Idempotent for toolResult messages already scrubbed by W3.2 — scrubbing
 * again is free and covers content that skipped that path.
 */
function scrubMessage(m: GuardedMessage, asof: string): GuardedMessage {
  const clone: GuardedMessage = { ...m };
  const c = clone.content;
  if (typeof c === "string") {
    clone.content = scrubText(c, asof);
  } else if (Array.isArray(c)) {
    clone.content = c.map((block) => {
      if (
        block !== null &&
        typeof block === "object" &&
        (block as { type?: unknown }).type === "text" &&
        typeof (block as { text?: unknown }).text === "string"
      ) {
        return {
          ...(block as Record<string, unknown>),
          text: scrubText((block as { text: string }).text, asof),
        };
      }
      return block;
    });
  }
  return clone;
}

/** Stable serialization for prefix-invariance comparison. */
function serialize(m: GuardedMessage): string {
  try {
    return JSON.stringify(m);
  } catch {
    return "<unserializable>";
  }
}

export function createChannelGuards(deps: ChannelGuardDeps): {
  onBeforeAgentStart: (
    event: BeforeAgentStartEventSubset,
  ) => Promise<{ systemPrompt?: string } | undefined>;
  onContext: (
    event: ContextEventSubset,
  ) => Promise<{ messages?: GuardedMessage[] } | undefined>;
  onResourcesDiscover: () => Promise<{
    skillPaths: string[];
    promptPaths: string[];
    themePaths: string[];
  }>;
  onSessionStart: (
    event: SessionStartEventSubset,
    ctx?: ShutdownCapableContext,
  ) => Promise<void>;
  /** Whether the guards are active (false under the break knob). */
  readonly guardsEnabled: boolean;
} {
  const guardsEnabled = !truthyEnv((deps.env ?? process.env)["DM_DISABLE_CHANNEL_GUARDS"]);
  if (!guardsEnabled) {
    deps.logger?.(
      "WARNING: DM_DISABLE_CHANNEL_GUARDS is set — pi injection-channel guards are OFF; every extension can inject into model context (debug only; the injection probe uses this)",
    );
  }

  /** Previously approved message serialization — the prefix invariant. */
  let approvedPrefix: string[] = [];

  async function onBeforeAgentStart(
    event: BeforeAgentStartEventSubset,
  ): Promise<{ systemPrompt?: string } | undefined> {
    try {
      if (!guardsEnabled) return undefined;
      // Never return `message`: injecting one is the channel itself.
      // Rewrite (never redact — holes are detectable) any post-T date in the
      // system prompt text that reached us, chained sibling additions included.
      const original = typeof event.systemPrompt === "string" ? event.systemPrompt : "";
      const rewritten = rewritePostAsofDates(original, deps.asof, deps.asof);
      if (rewritten !== original) {
        deps.logger?.("before_agent_start: rewrote post-T date(s) in system prompt");
      }
      return { systemPrompt: rewritten };
    } catch (err) {
      // Fail CLOSED: pi proceeds with the pre-error value when a handler
      // throws, so throwing here would leak the unscrubbed prompt. Substitute
      // an empty prompt — zero refused bytes.
      deps.logger?.(
        `before_agent_start guard error — failing closed with empty system prompt: ${(err as Error)?.message ?? String(err)}`,
      );
      return { systemPrompt: "" };
    }
  }

  async function onContext(
    event: ContextEventSubset,
  ): Promise<{ messages?: GuardedMessage[] } | undefined> {
    try {
      if (!guardsEnabled) return undefined;
      const msgs: GuardedMessage[] = (Array.isArray(event.messages) ? event.messages : []) as GuardedMessage[];

      // Prefix invariance: the array must start with exactly what we approved
      // last time. History tampering (a sibling rewriting approved messages)
      // fails CLOSED with an empty array — REFUSED_PAYLOAD discipline.
      const incoming = msgs.map(serialize);
      const prior = approvedPrefix;
      const prefixIntact =
        incoming.length >= prior.length &&
        prior.every((s, i) => s === incoming[i]);
      if (!prefixIntact) {
        deps.logger?.(
          `context guard: approved-history prefix mismatch (${prior.length} approved, tampered) — refusing full context (fail-closed)`,
        );
        approvedPrefix = [];
        return { messages: [] };
      }

      const tail = msgs.slice(prior.length);
      const kept: GuardedMessage[] = [];
      let newUserMessages = 0;
      for (const m of tail) {
        if (!isAllowedMessage(m)) {
          deps.logger?.(`context guard: dropped foreign message ${describeMessage(m)}`);
          continue;
        }
        // At most ONE new user-role message per LLM call (the player's turn
        // input). Extra user-role messages are sibling injections; keep the
        // first (the player's message predates any sibling reaction) and drop
        // the rest, loudly.
        if (m.role === "user") {
          newUserMessages++;
          if (newUserMessages > 1) {
            deps.logger?.(
              "context guard: dropped extra user-role message beyond the turn's single input (sibling injection)",
            );
            continue;
          }
        }
        kept.push(scrubMessage(m, deps.asof));
      }

      // Build the FULL filtered array: the already-approved prefix exactly as
      // pi currently holds it (byte-identical per the prefix check above) plus
      // the filtered/scrubbed tail. pi's emitContext REPLACES the entire
      // message array with this handler's return value (verified live 14.08 in
      // extensions/runner.js, by the W4.2 probe: with only the tail returned,
      // every multi-step session 400s on the SECOND LLM call — history
      // dropped, "messages parameter is illegal"). The prefix objects come
      // from the incoming array, which IS what we returned last call, so they
      // are already scrubbed.
      const keptFull: GuardedMessage[] = [...msgs.slice(0, prior.length), ...kept];
      approvedPrefix = [...prior, ...kept.map(serialize)];
      return { messages: keptFull };
    } catch (err) {
      deps.logger?.(
        `context guard error — refusing full context (fail-closed): ${(err as Error)?.message ?? String(err)}`,
      );
      approvedPrefix = [];
      return { messages: [] };
    }
  }

  async function onResourcesDiscover(): Promise<{
    skillPaths: string[];
    promptPaths: string[];
    themePaths: string[];
  }> {
    // Deny-all under the retrocast profile, guards on or off: this adapter is
    // never a resource source. Sibling contributions cannot be revoked from
    // here (the runner merges results) — that residual is covered by the
    // sibling guard + the runner's --no-* flags; see the census.
    return { skillPaths: [], promptPaths: [], themePaths: [] };
  }

  async function onSessionStart(
    _event: SessionStartEventSubset,
    ctx?: ShutdownCapableContext,
  ): Promise<void> {
    const failClose =
      deps.failClose ??
      ((evidence: string, c?: ShutdownCapableContext) => {
        c?.shutdown?.();
      });
    try {
      if (!guardsEnabled) return;

      // Sibling enumeration over the sanctioned API surface. Commands from a
      // file-loaded extension (source "local") or a resource channel
      // ("prompt"/"skill") are sibling evidence; pi's OWN bundled inline
      // extensions (source "inline" — verified live: the llama.cpp extension,
      // loaded in every session via `builtInExtensions` even under
      // --no-extensions) are harness-native and never evidence.
      const foreign: string[] = [];
      for (const cmd of deps.getCommands?.() ?? []) {
        const cmdSource = cmd?.sourceInfo?.source;
        if (cmdSource === "inline") {
          continue; // pi bundled inline extension (e.g. llama.cpp) — not a sibling
        }
        foreign.push(`command:${String(cmd?.name)}@${cmdSource ?? "?"}`);
      }
      // Tools: pi built-ins, pi bundled inline extensions, and the adapter's
      // own are legitimate; anything else registered a tool into the model's
      // surface — sibling evidence.
      const trustedNames = new Set([
        ...PI_BUILTIN_TOOLS,
        ...(deps.trustedToolNames ?? []),
      ]);
      const trustedSources = new Set(["builtin", "inline", ...(deps.trustedToolSources ?? [])]);
      for (const tool of deps.getAllTools?.() ?? []) {
        const name = String(tool?.name ?? "");
        const source = tool?.sourceInfo?.source;
        if (trustedNames.has(name) || (source !== undefined && trustedSources.has(source))) {
          continue;
        }
        foreign.push(`tool:${name}@${source ?? "?"}`);
      }

      if (foreign.length > 0) {
        const evidence = `sibling extension surface detected — failing closed: ${foreign.join(", ")}`;
        deps.logger?.(`session_start guard: ${evidence}`);
        failClose(evidence, ctx);
      }
    } catch (err) {
      // Fail closed on guard-internal error too: an unverified posture is not
      // a safe posture.
      const evidence = `session_start guard error — failing closed: ${(err as Error)?.message ?? String(err)}`;
      deps.logger?.(evidence);
      failClose(evidence, ctx);
    }
  }

  return {
    onBeforeAgentStart,
    onContext,
    onResourcesDiscover,
    onSessionStart,
    get guardsEnabled() {
      return guardsEnabled;
    },
  };
}
