import { rewritePostAsofDates } from "../../scrub.js";

/**
 * pi adapter payload close (W3.3 / G1.3) — the ambient-date channel at the
 * provider-payload layer (DM contract #1 sole-source-of-T, #6 context
 * governance). Retires P11.2 on the pi lane.
 *
 * `before_provider_request` is the LAST seam before the wire: whatever the
 * harness assembled into the system prompt — ambient date line, cwd, hostname —
 * arrives here serialized inside the provider payload. This handler rewrites
 * that content so the outgoing payload is indistinguishable from one an
 * honestly-dated harness at T would have produced (rewrite, never redact:
 * holes are themselves detectable), and drops real-environment lines outright.
 *
 * Shape branch (docs/porting/pi-event-reach-map.md finding #1, seed:
 * probe/hook-reach/probe-extension.mjs):
 *  - OpenAI-shaped (zai/GLM): top-level `messages[]`; the system prompt is a
 *    `role:"system"` entry INSIDE messages; no top-level `system` field.
 *  - Anthropic-shaped: top-level `system` (string or array of text blocks).
 *
 * Fail-closed discipline: pi's `before_provider_request` API supports ONLY
 * payload replacement (`BeforeProviderRequestEventResult = unknown`; the
 * runner assigns the return value, runner.js `emitBeforeProviderRequest`). A
 * THROWN error is caught by the runner and the ORIGINAL payload proceeds —
 * throwing fails OPEN, so it is NOT a refusal mechanism here. The sanctioned
 * fail-closed mechanism is therefore SAFE SUBSTITUTION (see REFUSED_PAYLOAD):
 * replace the payload with a minimal one that errors downstream rather than
 * leak. Refusal is used when the payload matches no known shape or a system
 * entry resists parsing, under `strict` (default true).
 *
 * Never throws, mirroring src/adapters/pi/request.ts: any internal error fails
 * closed (strict) or passes through with a log line (non-strict debug).
 */

/** pi's `before_provider_request` event (the subset this handler reads). */
export interface BeforeProviderRequestEvent {
  type?: "before_provider_request";
  payload: unknown;
}

export interface PayloadHandlerDeps {
  /** Frozen date T (YYYY-MM-DD). */
  asof: string;
  /** Diagnostics sink for refusals and caught errors (defaults to silent). */
  logger?: (message: string) => void;
  /**
   * Fail closed on unknown payload shapes / unparseable system entries
   * (default true). false = debug-only passthrough.
   */
  strict?: boolean;
}

/**
 * The safe-substitution payload returned on refusal. Empty `messages` makes
 * every OpenAI-shaped provider reject the request with a 400 before any model
 * sees it, and the `model` marker makes the refusal diagnosable in provider
 * logs. Carries ZERO bytes of the refused payload.
 */
export const REFUSED_PAYLOAD: Readonly<Record<string, unknown>> = Object.freeze({
  model: "dm-payload-refused",
  messages: [],
});

/** Real-environment line detectors: a line matching any of these is dropped. */
const ENV_LINE_PATTERNS: readonly RegExp[] = [
  // Windows absolute path (C:\Users\..., C:/Users/...) — stops at whitespace/quote.
  /[A-Za-z]:[\\/][^\s"'`]*/,
  // POSIX absolute paths whose first segment names a real-environment location.
  /\/(?:home|Users|root|mnt)\/[^\s"'`]*/,
  // user@host (shell prompts, remote targets) and email addresses — both embed
  // a username; the whole line goes.
  /[A-Za-z0-9._-]+@[A-Za-z0-9._-]+/,
  // Explicitly labeled hostname lines.
  /^\s*(?:hostname|host name|computer name)\s*[:=]/i,
];

const WEEKDAY_NAMES = [
  "Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday",
] as const;

function isRecord(x: unknown): x is Record<string, unknown> {
  return x !== null && typeof x === "object" && !Array.isArray(x);
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Weekday name of an ISO YYYY-MM-DD date (UTC, no wall-clock reads). */
function weekdayName(isoDate: string): string {
  const [y, m, d] = isoDate.split("-").map(Number);
  return WEEKDAY_NAMES[new Date(Date.UTC(y ?? 1970, (m ?? 1) - 1, d ?? 1)).getUTCDay()] ?? "";
}

function containsEnvContent(line: string): boolean {
  return ENV_LINE_PATTERNS.some((re) => re.test(line));
}

/**
 * Rewrite one system-content text in place at T:
 *  1. drop lines carrying real-environment content (paths, user@host, hostnames);
 *  2. REWRITE calendar dates strictly after T to the literal T string — the
 *     year-less month-day rules are ON here (unlike the proxy default): in
 *     system content a bare month-day is ambient freshness, not history;
 *  3. fix weekday tokens now stranded in front of the substituted T date, so
 *     "Friday, August 14, 2026" becomes T's weekday, not a mismatched one
 *     (a wrong weekday is itself a post-T tell — W4.2's meta-inference class).
 * Dates on or before T are period-authentic and pass through untouched.
 */
function rewriteSystemText(text: string, asof: string): string {
  const keptLines = text.split("\n").filter((line) => !containsEnvContent(line));
  let out = rewritePostAsofDates(keptLines.join("\n"), asof, asof, {
    redactYearlessMonthDay: true,
  });
  // A weekday immediately preceding a freshly-substituted T is now wrong for T's
  // calendar; replace it with T's own weekday (full and 3-letter forms), keeping
  // the original separator (", " or " ") so the prose shape is untouched.
  const weekdayFix = new RegExp(
    `\\b(?:${WEEKDAY_NAMES.join("|")}|Mon|Tue|Tues|Wed|Thu|Thur|Thurs|Fri|Sat|Sun)\\b(,?[\\t ]+)(?=${escapeRegExp(asof)})`,
    "g",
  );
  const tWeekday = weekdayName(asof);
  out = out.replace(weekdayFix, (_m, sep: string) => `${tWeekday}${sep}`);
  return out;
}

/**
 * OpenAI shape walk: every `role:"system"` message in `messages[]`. Content is
 * a string, or an array of parts each carrying string `text`. Returns false
 * when a system entry resists parsing (caller decides refusal). Non-system
 * messages are never touched — user content is the player's own speech.
 */
function rewriteOpenAISystem(clone: Record<string, unknown>, asof: string): boolean {
  const messages = clone["messages"];
  if (!Array.isArray(messages)) {
    return false;
  }
  for (const message of messages) {
    if (!isRecord(message) || message["role"] !== "system") {
      continue;
    }
    if (typeof message["content"] === "string") {
      message["content"] = rewriteSystemText(message["content"] as string, asof);
    } else if (Array.isArray(message["content"])) {
      for (const part of message["content"]) {
        if (isRecord(part) && typeof part["text"] === "string") {
          part["text"] = rewriteSystemText(part["text"] as string, asof);
        } else {
          return false; // system content part resists parsing
        }
      }
    } else {
      return false; // system message content resists parsing
    }
  }
  return true;
}

/**
 * Anthropic shape walk: the top-level `system` field — a string, or an array
 * of blocks each carrying string `text`. Returns false on any other shape
 * (caller decides refusal).
 */
function rewriteAnthropicSystem(clone: Record<string, unknown>, asof: string): boolean {
  const system = clone["system"];
  if (typeof system === "string") {
    clone["system"] = rewriteSystemText(system, asof);
    return true;
  }
  if (Array.isArray(system)) {
    for (const block of system) {
      if (isRecord(block) && typeof block["text"] === "string") {
        block["text"] = rewriteSystemText(block["text"] as string, asof);
      } else {
        return false; // system block resists parsing
      }
    }
    return true;
  }
  return false; // `system` present but neither string nor block array
}

/**
 * Build the async `before_provider_request` handler. Returns the rewritten
 * payload (replacing pi's) — deep-equal to the input when nothing needed
 * changing, so the handler is idempotent on clean input. Never mutates
 * `event.payload`; only system content differs, by construction of the clone.
 */
export function createPayloadHandler(
  deps: PayloadHandlerDeps,
): (event: BeforeProviderRequestEvent) => Promise<unknown> {
  const strict = deps.strict !== false;
  return async (event: BeforeProviderRequestEvent): Promise<unknown> => {
    try {
      const payload = event.payload;
      if (!isRecord(payload)) {
        deps.logger?.("payload refused: not a record");
        return strict ? structuredClone(REFUSED_PAYLOAD) : undefined;
      }
      const isAnthropic = payload["system"] !== undefined;
      const isOpenAI = !isAnthropic && Array.isArray(payload["messages"]);
      if (!isAnthropic && !isOpenAI) {
        deps.logger?.(
          `payload refused: unknown shape (keys: ${Object.keys(payload).join(",")})`,
        );
        return strict ? structuredClone(REFUSED_PAYLOAD) : undefined;
      }
      // Surgical by construction: rewrite a deep CLONE's system content only;
      // every other key (tools, messages of other roles, generation params) is
      // preserved byte-for-byte by the clone, and the original event.payload is
      // never mutated.
      const clone = structuredClone(payload);
      const ok = isAnthropic
        ? rewriteAnthropicSystem(clone, deps.asof)
        : rewriteOpenAISystem(clone, deps.asof);
      if (!ok) {
        deps.logger?.("payload refused: system entry resists parsing");
        return strict ? structuredClone(REFUSED_PAYLOAD) : undefined;
      }
      return clone;
    } catch (err) {
      deps.logger?.(
        `before_provider_request handler error: ${(err as Error)?.message ?? String(err)}`,
      );
      return strict ? structuredClone(REFUSED_PAYLOAD) : undefined;
    }
  };
}
