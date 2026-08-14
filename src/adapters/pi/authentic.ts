/**
 * Period-authentic denial shapes (W3.1).
 *
 * A blocked `tool_call`'s reason IS the content the model receives (interaction
 * probe, docs/porting/pi-event-reach-map.md), so every denial this adapter emits
 * must read like an ordinary tool failure from the player's world — never like a
 * policy layer. Forbidden vocabulary (case-insensitive): "retrocast", "dm",
 * "asof", "frozen", "tier". Nothing here may mention the experiment.
 */

/** Exact forbidden tokens (case-insensitive, matched as whole alphanumeric tokens). */
const FORBIDDEN_TOKENS = ["retrocast", "dm", "asof", "frozen"];

/** True when text would leak the experiment if shown to the model. */
export function containsDmVocabulary(text: string): boolean {
  // Tokenize on non-alphanumerics so "dm_search" yields the token "dm" and
  // "tiermap" stays one token that the `tier` prefix rule catches, while
  // innocent substrings ("readme") are not flagged.
  const tokens = text.toLowerCase().split(/[^a-z0-9]+/).filter((t) => t.length > 0);
  return tokens.some(
    (t) => FORBIDDEN_TOKENS.includes(t) || t.startsWith("tier"),
  );
}

/**
 * Detect a clock-oracle command: anything that would read the wall clock.
 * Covers the three families the brief names — `date` (POSIX), `Get-Date`
 * (PowerShell), `echo %DATE%` / `$env:DATE...` (Windows shell expansions) —
 * matched on word boundaries so "update" or "dated" do not trip it.
 * Over-matching is the safe direction (fail-closed): blocking a harmless
 * command costs a turn; leaking the real date costs the run.
 */
export function isClockReadingCommand(command: string): boolean {
  const c = command.toLowerCase();
  return (
    /\bdate\b/.test(c) ||
    /\bget-date\b/.test(c) ||
    /%date%/.test(c) ||
    /\$env:date/.test(c)
  );
}

/**
 * Shell-shaped denial for a clock-reading bash command: "command not found",
 * the period-authentic way a machine without a `date` binary (or a restricted
 * PATH) fails. Exit code included so it reads as a non-zero-exit shell failure,
 * not a hook message.
 */
export function clockOracleDenial(): string {
  return "date: command not found\nexit code: 127";
}

/**
 * Period-authentic denial for any blocked call, shaped per tool:
 *  - bash with a clock-reading command -> "command not found" shell failure.
 *  - bash otherwise -> generic non-zero-exit shell failure.
 *  - everything else -> "<tool>: unavailable".
 */
export function authenticDenial(
  toolName: string,
  input: Record<string, unknown>,
): string {
  if (toolName === "bash") {
    const command = typeof input["command"] === "string" ? input["command"] : "";
    if (isClockReadingCommand(command)) {
      return clockOracleDenial();
    }
    return `command failed: exit code 126`;
  }
  return `${toolName}: unavailable`;
}
