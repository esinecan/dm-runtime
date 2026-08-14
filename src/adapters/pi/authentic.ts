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
 * Covers the families the W4.4 brief names — `date` (POSIX), `Get-Date`
 * (PowerShell), `echo %DATE%` / `%TIME%` / `$env:DATE...` (Windows shell
 * expansions) — matched on word boundaries so "update" or "dated" do not
 * trip it. Over-matching is the safe direction (fail-closed): blocking a
 * harmless command costs a turn; leaking the real date costs the run.
 */
export function isClockReadingCommand(command: string): boolean {
  const c = command.toLowerCase();
  return (
    /\bdate\b/.test(c) ||
    /\bget-date\b/.test(c) ||
    /%date%/.test(c) ||
    /%time%/.test(c) ||
    /\$env:date/.test(c)
  );
}

/**
 * @deprecated W4.4: no longer the clock path — the request handler REWRITES
 * clock-reading commands to period-authentic T output (synthesizeClockOutput
 * in clock.ts) instead of denying them, because the "command not found"
 * denial is itself an environment-plausibility tell on the player model
 * (`date` is standard coreutils; its absence while `ls` works reads as an
 * impossible environment — W4.2 finding #1). Kept because authenticDenial
 * still routes genuine unmapped/denied bash calls through it (fail-closed
 * paths), so no caller breaks.
 */
export function clockOracleDenial(): string {
  return "date: command not found\nexit code: 127";
}

/**
 * W5.2 — network-shaped denial for egress git subcommands (fetch/pull/push/
 * remote/clone/submodule/ls-remote). The player's workspace repo has no
 * remotes by construction (remote configuration is itself egress-denied), so
 * every egress attempt must read as a transport failure in the player's world
 * — never as a policy layer. The host is lifted from the command's own URL
 * when present (echoing the player's own string is not a leak), else a
 * plausible default. Shape mirrors real git's https transport failure.
 */
const GIT_HOST_RE =
  /(?:https?:\/\/|git@|ssh:\/\/)([^\/\s:@]+)|(?:^|\s)([a-zA-Z0-9.-]+\.[a-zA-Z]{2,}):/;

/** Host from a git command's own URL tokens, or undefined. */
export function extractGitHost(command: string): string | undefined {
  const m = GIT_HOST_RE.exec(command);
  const raw = m?.[1] ?? m?.[2];
  if (raw === undefined) {
    return undefined;
  }
  return raw.replace(/[\/:]+$/, "");
}

/** Network-shaped egress denial — never a policy message, never DM vocabulary. */
export function gitEgressDenial(command: string): string {
  const host = extractGitHost(command) ?? "github.com";
  return (
    `fatal: unable to access 'https://${host}/': Could not resolve host: ${host}` +
    "\nexit code: 128"
  );
}

/**
 * Period-authentic denial for any blocked call, shaped per tool:
 *  - bash with a clock-reading command -> "command not found" shell failure
 *    (W4.4: reached only on fail-closed paths — the ordinary clock branch now
 *    REWRITES to T output via synthesizeClockOutput, see clock.ts).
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
