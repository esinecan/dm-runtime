/**
 * W5.2 — git-history interception (hook-arc replacement for P9's dm_git_* MCP
 * trio + PATH shims; design authority docs/plans/p9-git-surface.md §9.2,
 * deltas per docs/plans/hook-arc-delivery.md W5.2).
 *
 * A player with shell reach to a git repository is reading present-day code.
 * The W5.1 materializer froze the WORKSPACE tree at T, but its `.git` holds
 * only the synthetic init commit — the real history lives in a hidden SHADOW
 * CLONE (a full clone of the source repo, path never in the workspace). This
 * module routes the player's `git` bash invocations:
 *
 *   read (log/show/blame/diff-against-commits/rev-list/cat-file/ls-tree)
 *       IDEMPOTENT -> reroute to the shadow clone, bounded by an UNLIFTABLE
 *       `--before=<T>` / resolved-commit-range cap, output allowlisted, and
 *       cached keyed (git subcommand, canonical args, T). A query for a
 *       post-T SHA returns git's period-authentic unknown-object error, never
 *       a "that's after T" leak.
 *   write (add/commit/mv/rm/restore/stash)
 *       NON_IDEM_LOCAL -> execute FOR REAL against the workspace's own .git
 *       (from W5.1), never cached. `commit` gets GIT_AUTHOR_DATE /
 *       GIT_COMMITTER_DATE forced to end-of-T (unliftable: merged AFTER any
 *       player env), so the player's commits can never be distinguished by
 *       date and the workspace repo stays date-coherent (its own log shows
 *       the T-dated init + the player's <=T commits).
 *   egress (fetch/pull/push/remote/clone/submodule/ls-remote)
 *       NON_IDEM_EGRESS -> deny period-authentically, network-shaped
 *       (gitEgressDenial in authentic.ts), never a policy message.
 *   everything else (status/branch/checkout/config/...)
 *       passthrough: the real bash tool runs it against the WORKSPACE repo,
 *       which by construction contains no post-T objects — safe, and the
 *       workspace's own state stays player-visible.
 *
 * Bypass discipline: `--all`/`--branches`/`--remotes`/`--reflog`/`--tags`/
 * `--glob` on read commands are STRIPPED (widening the ref set would surface
 * post-T ref names even under the date bound), player `--before`/`--until`
 * cannot lift the cap because git applies `--before` LAST-WINS and the cap is
 * injected after every player argument, and explicit post-T SHAs fail closed
 * as unknown objects. The shadow clone's own post-T HEAD is never addressable:
 * refs (HEAD/master/...) resolve to their capped <=T ancestor, while bare
 * post-T SHAs get `fatal: bad object`.
 *
 * Interception model (docs/porting/pi-event-reach-map.md): a blocked
 * tool_call's reason IS the model-visible content, so blocking with the real
 * git output makes the tool "succeed" from the player's view — reads show the
 * bounded history, writes commit for real, egress fails like a dead network.
 * Never throws: internal errors fail closed with the adapter's generic bash
 * denial shape and are logged.
 */
import { execFileSync } from "node:child_process";
import { isAbsolute, join } from "node:path";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { ResponseCache } from "../../cache.js";
import { scrubResult } from "../../scrub.js";
import { gitEgressDenial } from "./authentic.js";

/** End-of-day cutoff for T, same shape as materialize.ts (explicit Z). */
const END_OF_DAY = "T23:59:59Z";
const GIT_MAX_BUFFER = 512 * 1024 * 1024;

export interface GitInterceptionDeps {
  /** Frozen date T (strict YYYY-MM-DD). */
  asof: string;
  /** Shadow clone root — a full clone of the real repo (post-T content present but unreachable). */
  shadowDir: string;
  /** Player workspace root — has its own .git from the W5.1 init (never post-T). */
  workspaceDir: string;
  /** Response cache; reads only (writes/egress never touch it). */
  cache?: ResponseCache;
  /** When false, rerouted read output is returned unscrubbed (debug only). */
  scrubEnabled?: boolean;
  /** Diagnostics sink (defaults to silent). */
  logger?: (message: string) => void;
}

/** The block the request handler returns when a git invocation is fully handled. */
export interface GitBashResult {
  block: true;
  reason: string;
}

/** A successfully parsed pure git invocation (leading env + global opts consumed). */
export interface ParsedGit {
  /** Leading `VAR=value` assignments the shell would apply. */
  env: Record<string, string>;
  /** Value of the last `-C` (kept for workspace writes; ignored for shadow reads). */
  cwdHint?: string;
  /** The git subcommand, or undefined for `git` bare / `git --version`-style calls. */
  subcommand: string | undefined;
  /** Tokens after the subcommand, verbatim. */
  args: string[];
}

/* ------------------------------------------------------------------ */
/* Classification                                                      */
/* ------------------------------------------------------------------ */

/** Read-history subcommands: IDEMPOTENT -> shadow clone, bounded, cached. */
const READ_SUBCOMMANDS = new Set([
  "log",
  "shortlog",
  "show",
  "blame",
  "rev-list",
  "cat-file",
  "ls-tree",
  "diff",
]);

/** Workspace-mutating subcommands: NON_IDEM_LOCAL -> real, never cached. */
const WRITE_SUBCOMMANDS = new Set(["add", "commit", "mv", "rm", "restore", "stash"]);

/** Network subcommands: NON_IDEM_EGRESS -> authentic network-shaped denial. */
const EGRESS_SUBCOMMANDS = new Set([
  "fetch",
  "pull",
  "push",
  "remote",
  "clone",
  "submodule",
  "ls-remote",
]);

/**
 * Bypass flags on read commands: widening the ref set (--all/--branches/
 * --remotes/--tags/--glob) would surface post-T ref NAMES in decorations even
 * though the date bound still caps commit output; --reflog would walk the
 * shadow's post-T reflog entries. Stripped so the reachable ref set stays the
 * ≤T default (HEAD/master + the clone's origin/master).
 */
const BYPASS_FLAGS = new Set(["--all", "--branches", "--remotes", "--reflog", "--tags"]);

/* ------------------------------------------------------------------ */
/* Entry point                                                         */
/* ------------------------------------------------------------------ */

/**
 * Intercept one bash command. Returns the block result when the command is a
 * pure git invocation this module owns, undefined when it is not git or is an
 * unclassified subcommand (passthrough to the real workspace bash). Never
 * throws.
 */
export function interceptGitBash(
  command: string,
  deps: GitInterceptionDeps,
): GitBashResult | undefined {
  const parsed = parseGitCommand(command);
  if (parsed === undefined || parsed.subcommand === undefined) {
    return undefined;
  }
  try {
    if (EGRESS_SUBCOMMANDS.has(parsed.subcommand)) {
      return { block: true, reason: gitEgressDenial(command) };
    }
    if (READ_SUBCOMMANDS.has(parsed.subcommand)) {
      return routeRead(parsed, deps);
    }
    if (WRITE_SUBCOMMANDS.has(parsed.subcommand)) {
      return routeWrite(parsed, deps);
    }
    return undefined;
  } catch (err) {
    deps.logger?.(
      `git interception error for "${command}": ${(err as Error)?.message ?? String(err)}`,
    );
    return { block: true, reason: "command failed: exit code 126" };
  }
}

/* ------------------------------------------------------------------ */
/* Parsing                                                             */
/* ------------------------------------------------------------------ */

/**
 * True when the command carries shell control (chaining, pipes, redirection,
 * substitution) OUTSIDE quotes. Such commands are not a pure git invocation —
 * let the real shell run them (pre-existing bash reach, same class as any
 * multi-command chain). Quote-aware so `git log --format="%h;%s"` is a git
 * command while `git log; cat x` is not.
 */
function hasShellOperator(command: string): boolean {
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') quote = null;
      else if (ch === "\\") i++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "\\") {
      i++;
      continue;
    }
    if (ch === "|" || ch === ";" || ch === "`" || ch === ">" || ch === "<") {
      return true;
    }
    if (ch === "&" && command[i + 1] === "&") return true;
    if (ch === "$" && command[i + 1] === "(") return true;
  }
  return false;
}

/** Minimal POSIX-ish tokenizer: whitespace split, single/double quotes, backslash. */
function tokenizeShell(command: string): string[] {
  const tokens: string[] = [];
  let cur = "";
  let quote: "'" | '"' | null = null;
  let i = 0;
  while (i < command.length) {
    const ch = command[i]!;
    if (quote === "'") {
      if (ch === "'") quote = null;
      else cur += ch;
      i++;
    } else if (quote === '"') {
      if (ch === '"') quote = null;
      else if (ch === "\\" && i + 1 < command.length) {
        cur += command[i + 1]!;
        i++;
      } else cur += ch;
      i++;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      i++;
    } else if (ch === "\\" && i + 1 < command.length) {
      cur += command[i + 1]!;
      i += 2;
    } else if (/\s/.test(ch)) {
      if (cur !== "") {
        tokens.push(cur);
        cur = "";
      }
      i++;
    } else {
      cur += ch;
      i++;
    }
  }
  if (cur !== "") tokens.push(cur);
  return tokens;
}

/**
 * Parse a bash command into a pure git invocation, handling the forms the W5.2
 * brief names: `git -C x`, `git --no-pager`, leading env assignments
 * (`FOO=bar git ...`), `-c key=value` overrides, and the other global options.
 * Returns undefined when the command is not a pure git invocation (shell
 * control present, first command token is not `git`, or nothing after `git`).
 */
export function parseGitCommand(command: string): ParsedGit | undefined {
  if (hasShellOperator(command)) {
    return undefined;
  }
  const tokens = tokenizeShell(command);
  if (tokens.length === 0) {
    return undefined;
  }
  const env: Record<string, string> = {};
  let i = 0;
  while (i < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i]!)) {
    const tok = tokens[i]!;
    const eq = tok.indexOf("=");
    env[tok.slice(0, eq)] = tok.slice(eq + 1);
    i++;
  }
  const gitTok = tokens[i];
  if (gitTok === undefined || !/^git(\.exe)?$/i.test(gitTok)) {
    return undefined;
  }
  i++;
  let cwdHint: string | undefined;
  // Global options (before the subcommand). Options taking a value consume the
  // next token; inline `--opt=value` and bare flags consume none.
  const VALUE_OPTS = new Set([
    "-C",
    "-c",
    "--git-dir",
    "--work-tree",
    "--namespace",
    "--separate-git-dir",
    "--shallow-file",
  ]);
  while (i < tokens.length && tokens[i]!.startsWith("-") && tokens[i] !== "--") {
    const t = tokens[i]!;
    if (t === "-C") {
      cwdHint = tokens[i + 1];
      i += 2;
    } else if (VALUE_OPTS.has(t)) {
      i += 2;
    } else {
      i += 1;
    }
  }
  const subcommand = i < tokens.length ? tokens[i] : undefined;
  const args = i < tokens.length ? tokens.slice(i + 1) : [];
  return { env, cwdHint, subcommand, args };
}

/* ------------------------------------------------------------------ */
/* Execution primitives                                                */
/* ------------------------------------------------------------------ */

type RunResult = { ok: true; stdout: string } | { ok: false; code: number; stderr: string };

function runGit(
  cwd: string,
  args: string[],
  opts: { env?: Record<string, string> } = {},
): RunResult {
  try {
    const stdout = execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      maxBuffer: GIT_MAX_BUFFER,
      env: { ...process.env, ...opts.env },
    });
    return { ok: true, stdout };
  } catch (err) {
    const e = err as { status?: number; stderr?: string | Buffer; message?: string };
    return {
      ok: false,
      code: e.status ?? 1,
      stderr: (e.stderr ?? e.message ?? "").toString(),
    };
  }
}

/** Shape a git failure the way a shell tool would surface it. */
function failureReason(run: { code: number; stderr: string }): string {
  const detail = run.stderr.trim();
  return detail !== ""
    ? `${detail}\nexit code: ${run.code}`
    : `git: command failed\nexit code: ${run.code}`;
}

function revParse(cwd: string, rev: string): string | undefined {
  const r = runGit(cwd, ["rev-parse", "--verify", "--quiet", rev]);
  if (!r.ok) return undefined;
  const out = r.stdout.trim();
  return /^[0-9a-f]{40}$/.test(out) ? out : undefined;
}

function catFileType(cwd: string, sha: string): string | undefined {
  const r = runGit(cwd, ["cat-file", "-t", sha]);
  return r.ok ? r.stdout.trim() : undefined;
}

function commitDateMs(cwd: string, sha: string): number | null {
  const r = runGit(cwd, ["show", "-s", "--format=%cI", sha]);
  if (!r.ok) return null;
  const ms = Date.parse(r.stdout.trim());
  return Number.isNaN(ms) ? null : ms;
}

/** Newest ancestor of `rev` at or before the cutoff, or undefined. */
function cappedRev(cwd: string, rev: string, cutoff: string): string | undefined {
  const r = runGit(cwd, ["rev-list", "-1", `--before=${cutoff}`, rev]);
  if (!r.ok) return undefined;
  const out = r.stdout.trim();
  return /^[0-9a-f]{40}$/.test(out) ? out : undefined;
}

function cappedHead(cwd: string, cutoff: string): string | undefined {
  return cappedRev(cwd, "HEAD", cutoff);
}

/** Creation date of the ref `rev` (heads/tags/remotes), or undefined. */
function refCreatordate(cwd: string, rev: string): string | undefined {
  for (const prefix of ["refs/heads", "refs/tags", "refs/remotes"]) {
    const r = runGit(cwd, [
      "for-each-ref",
      "--format=%(creatordate:iso8601-strict)",
      `${prefix}/${rev}`,
    ]);
    if (r.ok && r.stdout.trim() !== "") {
      return r.stdout.trim();
    }
  }
  return undefined;
}

/** All objects (commits/trees/blobs) reachable at or before the cutoff. */
function reachableObjects(cwd: string, cutoff: string): Set<string> {
  const head = cappedHead(cwd, cutoff);
  if (head === undefined) {
    return new Set();
  }
  const r = runGit(cwd, ["rev-list", "--objects", `--before=${cutoff}`, head]);
  const set = new Set<string>();
  if (r.ok) {
    for (const line of r.stdout.split("\n")) {
      const sha = (line.split(" ")[0] ?? "").trim();
      if (/^[0-9a-f]{40}$/.test(sha)) {
        set.add(sha);
      }
    }
  }
  return set;
}

/* ------------------------------------------------------------------ */
/* Revision resolution (the unliftable cap)                            */
/* ------------------------------------------------------------------ */

type ResolveResult = { kind: "ok"; value: string } | { kind: "deny"; reason: string };

const UNKNOWN_REVISION = (rev: string): string =>
  `fatal: ambiguous argument '${rev}': unknown revision or path not in the working tree.`;
const BAD_OBJECT = (sha: string): string => `fatal: bad object ${sha}`;
/** Real git's cat-file unknown-object shape. */
const NOT_A_VALID_OBJECT = (obj: string): string => `fatal: Not a valid object name ${obj}`;

function looksLikeSha(rev: string): boolean {
  return /^[0-9a-f]{7,40}$/i.test(rev);
}

/** Refs that certainly existed at T: the repo's birth branch and HEAD. */
function isBirthRef(rev: string): boolean {
  return rev === "HEAD" || rev === "master" || rev === "main";
}

/** Refs with ancestry suffixes (`master~2`, `HEAD^`, `sha@{...}`) — cap directly. */
function isRefExpression(rev: string): boolean {
  return /[~^@]/.test(rev);
}

/**
 * Resolve a player-supplied revision against the SHADOW clone under the T cap.
 *
 *  - resolves to nothing            -> unknown-revision (authentic)
 *  - commit/tag dated <= T           -> its sha (bounded by construction)
 *  - bare SHA dated after T          -> `fatal: bad object` (unknown-object:
 *                                      the object did not exist at T)
 *  - ref dated after T that existed at T (HEAD/master/ancestry expr, or a
 *    ref whose creatordate <= T)     -> capped to the <=T ancestor
 *  - ref created after T             -> unknown-revision (it did not exist at T)
 *  - blob/tree                       -> allowed only if reachable <=T
 *
 * `catFileUnknown` selects the unknown-object error shape for cat-file.
 */
function resolveRev(
  cwd: string,
  rev: string,
  cutoff: string,
  catFileUnknown = false,
): ResolveResult {
  const sha = revParse(cwd, rev);
  if (sha === undefined) {
    return {
      kind: "deny",
      reason: (catFileUnknown ? NOT_A_VALID_OBJECT(rev) : UNKNOWN_REVISION(rev)) + "\nexit code: 128",
    };
  }
  const type = catFileType(cwd, sha);
  if (type === "commit" || type === "tag") {
    const target =
      type === "tag" ? (revParse(cwd, `${sha}^{commit}`) ?? sha) : sha;
    const ms = commitDateMs(cwd, target);
    if (ms !== null && ms <= Date.parse(cutoff)) {
      return { kind: "ok", value: sha };
    }
    return resolvePostT(cwd, rev, sha, cutoff);
  }
  // blob/tree: only objects reachable at or before T are period-authentic.
  return reachableObjects(cwd, cutoff).has(sha)
    ? { kind: "ok", value: sha }
    : { kind: "deny", reason: BAD_OBJECT(sha) + "\nexit code: 128" };
}

/** The post-T tail of resolveRev: ref-vs-bare-SHA discrimination. */
function resolvePostT(
  cwd: string,
  rev: string,
  sha: string,
  cutoff: string,
): ResolveResult {
  if (looksLikeSha(rev)) {
    return { kind: "deny", reason: BAD_OBJECT(sha) + "\nexit code: 128" };
  }
  if (isBirthRef(rev) || isRefExpression(rev)) {
    const capped = cappedRev(cwd, rev, cutoff);
    if (capped !== undefined) {
      return { kind: "ok", value: capped };
    }
    return { kind: "deny", reason: UNKNOWN_REVISION(rev) + "\nexit code: 128" };
  }
  const created = refCreatordate(cwd, rev);
  if (created !== undefined && Date.parse(created) <= Date.parse(cutoff)) {
    const capped = cappedRev(cwd, rev, cutoff);
    if (capped !== undefined) {
      return { kind: "ok", value: capped };
    }
  }
  return { kind: "deny", reason: UNKNOWN_REVISION(rev) + "\nexit code: 128" };
}

/**
 * Resolve a positional argument that may be `rev:path` (`git show HEAD:file`,
 * `git ls-tree HEAD:subdir`). The rev half is resolved under the cap; a plain
 * path (nothing resolves) is returned untouched so the caller can apply the
 * capped-HEAD path form.
 */
function resolveRevArg(
  cwd: string,
  arg: string,
  cutoff: string,
): ResolveResult | { kind: "path"; value: string } {
  const colon = arg.indexOf(":");
  // Skip Windows drive letters ("C:\...").
  if (colon > 0 && !/^[a-zA-Z]:[\\/]/.test(arg)) {
    const rev = arg.slice(0, colon);
    if (revParse(cwd, rev) !== undefined) {
      const r = resolveRev(cwd, rev, cutoff);
      if (r.kind === "deny") {
        return r;
      }
      return { kind: "ok", value: `${r.value}:${arg.slice(colon + 1)}` };
    }
  }
  if (revParse(cwd, arg) !== undefined) {
    return resolveRev(cwd, arg, cutoff);
  }
  return { kind: "path", value: arg };
}

/* ------------------------------------------------------------------ */
/* Read routing (shadow clone, bounded, allowlisted, cached)           */
/* ------------------------------------------------------------------ */

function routeRead(parsed: ParsedGit, deps: GitInterceptionDeps): GitBashResult | undefined {
  const cutoff = `${deps.asof}${END_OF_DAY}`;
  const sub = parsed.subcommand as string;
  if (sub === "log" || sub === "rev-list" || sub === "shortlog") {
    return routeLogFamily(sub, parsed, deps, cutoff);
  }
  if (sub === "show") {
    return routeShow(parsed, deps, cutoff);
  }
  if (sub === "blame") {
    return routeBlame(parsed, deps, cutoff);
  }
  if (sub === "diff") {
    return routeDiff(parsed, deps, cutoff);
  }
  if (sub === "cat-file") {
    return routeCatFile(parsed, deps, cutoff);
  }
  // ls-tree
  return routeLsTree(parsed, deps, cutoff);
}

/**
 * log / rev-list / shortlog: strip bypass flags, inject the unliftable
 * `--before=<cutoff>` AFTER every player argument (git applies `--before`
 * last-wins, so the player can never lift the cap; player `--before`/`--until`
 * that narrow below the cap are simply overridden). `--no-decorate` for log
 * only (rev-list and shortlog reject it; shortlog's summary format carries no
 * decorations).
 */
function routeLogFamily(
  sub: string,
  parsed: ParsedGit,
  deps: GitInterceptionDeps,
  cutoff: string,
): GitBashResult {
  const stripped = parsed.args.filter(
    (a) => !BYPASS_FLAGS.has(a) && a !== "--glob" && !a.startsWith("--glob="),
  );
  const safe = [...stripped];
  const sep = safe.indexOf("--");
  const at = sep === -1 ? safe.length : sep;
  safe.splice(at, 0, `--before=${cutoff}`);
  if (sub === "log") {
    safe.splice(at + 1, 0, "--no-decorate");
  }
  return cacheAndRun(deps, deps.shadowDir, [sub, ...safe], parsed.env);
}

/** show: resolve the (single) rev, or bind the capped HEAD for the path/no-rev forms. */
function routeShow(
  parsed: ParsedGit,
  deps: GitInterceptionDeps,
  cutoff: string,
): GitBashResult {
  const rebuilt: string[] = [];
  let replaced = false;
  for (let i = 0; i < parsed.args.length; i++) {
    const a = parsed.args[i]!;
    if (a === "--") {
      rebuilt.push(...parsed.args.slice(i));
      break;
    }
    if (a.startsWith("-")) {
      rebuilt.push(a);
      continue;
    }
    if (!replaced) {
      const r = resolveRevArg(deps.shadowDir, a, cutoff);
      if (r.kind === "deny") {
        return { block: true, reason: r.reason };
      }
      if (r.kind === "path") {
        // `git show <path>` reads the blob from the working tree — the shadow's
        // working tree is post-T. Bind the path to the capped commit instead.
        const head = cappedHead(deps.shadowDir, cutoff);
        if (head === undefined) {
          return { block: true, reason: UNKNOWN_REVISION("HEAD") + "\nexit code: 128" };
        }
        rebuilt.push(`${head}:${r.value}`);
      } else {
        rebuilt.push(r.value);
      }
      replaced = true;
    } else {
      rebuilt.push(a);
    }
  }
  if (!replaced) {
    // Bare `git show` renders HEAD — cap it.
    const head = cappedHead(deps.shadowDir, cutoff);
    if (head === undefined) {
      return { block: true, reason: UNKNOWN_REVISION("HEAD") + "\nexit code: 128" };
    }
    rebuilt.unshift(head);
  }
  return cacheAndRun(deps, deps.shadowDir, ["show", "--no-decorate", ...rebuilt], parsed.env);
}

/** blame: resolve the optional rev; a plain path gets the capped-HEAD tree. */
function routeBlame(
  parsed: ParsedGit,
  deps: GitInterceptionDeps,
  cutoff: string,
): GitBashResult {
  const rebuilt: string[] = [];
  let handled = false;
  for (let i = 0; i < parsed.args.length; i++) {
    const a = parsed.args[i]!;
    if (a === "--") {
      rebuilt.push(...parsed.args.slice(i));
      break;
    }
    if (a.startsWith("-")) {
      rebuilt.push(a);
      continue;
    }
    if (!handled) {
      const r = resolveRevArg(deps.shadowDir, a, cutoff);
      if (r.kind === "deny") {
        return { block: true, reason: r.reason };
      }
      if (r.kind === "path") {
        const head = cappedHead(deps.shadowDir, cutoff);
        if (head === undefined) {
          return { block: true, reason: UNKNOWN_REVISION("HEAD") + "\nexit code: 128" };
        }
        rebuilt.push(head, "--", r.value);
      } else {
        rebuilt.push(r.value);
      }
      handled = true;
    } else {
      rebuilt.push(a);
    }
  }
  if (!handled) {
    const head = cappedHead(deps.shadowDir, cutoff);
    if (head === undefined) {
      return { block: true, reason: UNKNOWN_REVISION("HEAD") + "\nexit code: 128" };
    }
    rebuilt.unshift(head);
  }
  return cacheAndRun(deps, deps.shadowDir, ["blame", ...rebuilt], parsed.env);
}

/**
 * diff: only a two-commit diff (>= 2 positional revs) is a history read —
 * reroute to the shadow with both revs capped. A 0- or 1-rev diff is
 * workspace-local state (working tree / index vs the workspace's own HEAD) and
 * passes through to the real workspace bash.
 */
function routeDiff(
  parsed: ParsedGit,
  deps: GitInterceptionDeps,
  cutoff: string,
): GitBashResult | undefined {
  const positions: number[] = [];
  for (let i = 0; i < parsed.args.length; i++) {
    const a = parsed.args[i]!;
    if (a === "--") break;
    if (!a.startsWith("-")) positions.push(i);
  }
  if (positions.length < 2) {
    return undefined;
  }
  const rebuilt = [...parsed.args];
  for (const idx of positions.slice(0, 2)) {
    const r = resolveRev(deps.shadowDir, rebuilt[idx]!, cutoff);
    if (r.kind === "deny") {
      return { block: true, reason: r.reason };
    }
    rebuilt[idx] = r.value;
  }
  return cacheAndRun(deps, deps.shadowDir, ["diff", ...rebuilt], parsed.env);
}

/** cat-file: validate the addressed object under the cap, then run as-is. */
function routeCatFile(
  parsed: ParsedGit,
  deps: GitInterceptionDeps,
  cutoff: string,
): GitBashResult {
  let objIdx = -1;
  for (let i = parsed.args.length - 1; i >= 0; i--) {
    if (parsed.args[i] === "--") break;
    if (!parsed.args[i]!.startsWith("-")) {
      objIdx = i;
      break;
    }
  }
  if (objIdx !== -1) {
    const r = resolveRev(deps.shadowDir, parsed.args[objIdx]!, cutoff, true);
    if (r.kind === "deny") {
      return { block: true, reason: r.reason };
    }
  }
  return cacheAndRun(deps, deps.shadowDir, ["cat-file", ...parsed.args], parsed.env);
}

/** ls-tree: resolve the tree-ish positional, then run as-is. */
function routeLsTree(
  parsed: ParsedGit,
  deps: GitInterceptionDeps,
  cutoff: string,
): GitBashResult {
  const rebuilt = [...parsed.args];
  for (let i = 0; i < rebuilt.length; i++) {
    if (rebuilt[i] === "--") break;
    if (rebuilt[i]!.startsWith("-")) continue;
    const r = resolveRevArg(deps.shadowDir, rebuilt[i]!, cutoff);
    if (r.kind === "deny") {
      return { block: true, reason: r.reason };
    }
    rebuilt[i] = r.value;
    break;
  }
  return cacheAndRun(deps, deps.shadowDir, ["ls-tree", ...rebuilt], parsed.env);
}

/**
 * Run a read against the shadow with the cache read-through/write-through
 * contract of the reroute path (src/adapters/pi/request.ts): idempotent
 * calls are keyed (git subcommand, canonical args, T); hits serve verbatim;
 * misses execute, allowlist (strip decorations), scrub, cache what the model
 * will see, and return it.
 */
function cacheAndRun(
  deps: GitInterceptionDeps,
  cwd: string,
  args: string[],
  env: Record<string, string>,
): GitBashResult {
  const cache = deps.cache;
  const key =
    cache === undefined ? undefined : cache.key("git", { sub: args[0], args }, deps.asof);
  if (cache !== undefined && key !== undefined) {
    const hit = cache.get(key) as CallToolResult | undefined;
    if (hit !== undefined) {
      deps.logger?.(`git read cache hit ${args[0]}`);
      return { block: true, reason: resultToText(hit) };
    }
  }
  const run = runGit(cwd, args, { env });
  if (!run.ok) {
    return { block: true, reason: failureReason(run) };
  }
  const visible = scrubGitText(stripDecorations(run.stdout), deps);
  if (cache !== undefined && key !== undefined) {
    try {
      cache.set(key, wrapText(visible));
    } catch (err) {
      deps.logger?.(`git read cache write failed: ${(err as Error)?.message ?? String(err)}`);
    }
  }
  return { block: true, reason: visible };
}

/* ------------------------------------------------------------------ */
/* Write routing (workspace repo, real, never cached)                  */
/* ------------------------------------------------------------------ */

/**
 * Workspace write: execute FOR REAL against the workspace's own .git (W5.1
 * init). Dates are forced to end-of-T — merged AFTER the player's env, so the
 * player can never lift them; the workspace repo therefore stays
 * date-coherent (its own log shows the T-dated init + the player's <=T
 * commits). Never cached; the block path never touches the shared-world cache.
 */
function routeWrite(parsed: ParsedGit, deps: GitInterceptionDeps): GitBashResult {
  const cutoff = `${deps.asof}${END_OF_DAY}`;
  const ws = parsed.cwdHint !== undefined ? joinPath(deps.workspaceDir, parsed.cwdHint) : deps.workspaceDir;
  const run = runGit(ws, [parsed.subcommand as string, ...parsed.args], {
    env: {
      ...parsed.env,
      GIT_AUTHOR_DATE: cutoff,
      GIT_COMMITTER_DATE: cutoff,
    },
  });
  if (!run.ok) {
    return { block: true, reason: failureReason(run) };
  }
  return { block: true, reason: run.stdout };
}

/** join() that tolerates an absolute cwdHint (player reach, same as bash). */
function joinPath(base: string, hint: string): string {
  return isAbsolute(hint) ? hint : join(base, hint);
}

/* ------------------------------------------------------------------ */
/* Output allowlist                                                    */
/* ------------------------------------------------------------------ */

/**
 * Strip ref decorations that could reveal post-T structure: git renders them
 * as parenthesized groups beginning with HEAD/refs/origin/tag (default log
 * decoration, `--decorate`, and explicit `%d`). `--no-decorate` is also forced
 * on log/show, so this is the belt-and-braces for custom formats. A paren
 * group beginning with a bare post-T branch name (detached-HEAD `%d`) is the
 * accepted residual: such refs are unreachable without `--all` (stripped) and
 * unenumerable in the workspace.
 */
const DECORATION_RE = /\((?:HEAD|refs\/|origin\/|tag:)[^)]*\)/g;

export function stripDecorations(output: string): string {
  return output.replace(DECORATION_RE, "");
}

/* ------------------------------------------------------------------ */
/* Result/text plumbing                                                */
/* ------------------------------------------------------------------ */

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

function wrapText(text: string): CallToolResult {
  return { content: [{ type: "text", text }] };
}

function scrubGitText(text: string, deps: GitInterceptionDeps): string {
  if (deps.scrubEnabled === false) {
    return text;
  }
  return resultToText(scrubResult(wrapText(text), deps.asof, {}));
}
