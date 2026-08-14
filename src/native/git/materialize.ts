/**
 * P9.1 / W5.1 — git tree materializer.
 *
 * Operator-side tooling: given a source repository and a frozen date T (DM_ASOF
 * shape, strict YYYY-MM-DD), materialize the repository's tree exactly as of T
 * into a fresh workspace directory.
 *
 * Invariants (design authority: docs/plans/p9-git-surface.md §9.1, deltas per
 * docs/plans/hook-arc-delivery.md W5.1):
 *  1. Extraction is `git archive`-based — no `.git` can ever exist in the
 *     workspace other than the synthetic one created at the end, and no git
 *     objects are ever copied or left behind, even transiently. Never
 *     clone-then-delete-`.git`.
 *  2. Per-file mtimes are stamped from that path's last commit at or before T
 *     (`git log -1 --format=%cI -- <path>` semantics), not from the tree commit
 *     and never from "now".
 *  3. Submodules are UNSUPPORTED and fail closed: a `.gitmodules` file in the
 *     resolved tree refuses materialization (archive extraction would silently
 *     render submodule dirs empty — hook-arc W5.1 prefers refusal).
 *  4. Workspace git init with reflogs disabled, neutral identity, and one
 *     synthetic initial commit dated at T — the player can commit its own work
 *     on top, and `git log` then shows only ≤T history (the synthetic commit at
 *     T, then its own commits; W5.2 date-freezes interception).
 *
 * This is operator-side tooling, not a player-facing handler: errors are thrown
 * as `MaterializeError` with clear messages, never period-authentic silence.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, utimesSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { isValidIsoDate } from "../../asof.js";

export interface MaterializeOptions {
  /** Path to the source repository. Its `.git` is never read beyond what git
   * commands do — it is never mutated. */
  repoPath: string;
  /** Directory to materialize into. Must not exist, or must be empty. */
  targetDir: string;
  /** Frozen date T, strict YYYY-MM-DD (DM_ASOF shape). */
  asof: string;
  /** Revision resolved `--before T`; defaults to HEAD. */
  ref?: string;
}

export interface MaterializeResult {
  /** Full sha of the resolved source commit (newest commit at or before T). */
  commit: string;
  /** Number of files materialized — the truth is `git archive` output
   * (export-ignore honored), not `ls-tree`. */
  fileCount: number;
  /** Full sha of the workspace's synthetic initial commit (dated at end of T). */
  initCommit: string;
}

/** Operator-side failure with a clear, actionable message. */
export class MaterializeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MaterializeError";
  }
}

/** Neutral identity for the workspace repo — never the operator's own. */
const NEUTRAL_NAME = "dm-materializer";
const NEUTRAL_EMAIL = "dm-materializer@invalid";
/**
 * End-of-day cutoff in UTC. Explicit `Z` (not bare local time) keeps the bound
 * deterministic on any box regardless of the machine timezone — fixture dates in
 * tests carry their own offsets, so nothing depends on the host TZ.
 */
const END_OF_DAY = "T23:59:59Z";
const GIT_MAX_BUFFER = 512 * 1024 * 1024;

/**
 * Materialize `repoPath`'s tree as of `asof` into `targetDir`. Throws
 * `MaterializeError` on any failure (younger-than-T repo, submodules present,
 * unsafe paths, extraction mismatch, non-empty target, malformed asof).
 */
export function materializeAtT(opts: MaterializeOptions): MaterializeResult {
  const { asof } = opts;
  if (!isValidIsoDate(asof)) {
    throw new MaterializeError(
      `asof must be a strict ISO date YYYY-MM-DD, got: ${JSON.stringify(asof)}`,
    );
  }
  const repo = resolve(opts.repoPath);
  const target = resolve(opts.targetDir);
  const ref = opts.ref ?? "HEAD";
  const cutoff = `${asof}${END_OF_DAY}`;

  assertGitRepo(repo);
  guardTargetOutsideRepo(repo, target);

  const commit = resolveCommit(repo, asof, cutoff, ref);
  refuseSubmodules(repo, commit);

  const archive = gitArchive(repo, commit);
  const entries = archiveFileEntries(archive);
  validatePaths(entries);

  prepareTargetDir(target);
  extractArchive(archive, target);
  verifyExtraction(entries, target);

  const stamp = collectPathDates(repo, commit, cutoff);
  const fallbackMs = commitDateMs(repo, commit);
  for (const entry of entries) {
    const ms = stamp.get(entry) ?? fallbackMs;
    const at = new Date(ms);
    utimesSync(join(target, entry), at, at);
  }

  const initCommit = initWorkspace(target, asof, cutoff);

  return { commit, fileCount: entries.length, initCommit };
}

function assertGitRepo(repo: string): void {
  try {
    execFileSync("git", ["-C", repo, "rev-parse", "--git-dir"], { stdio: "ignore" });
  } catch {
    throw new MaterializeError(`not a git repository: ${repo}`);
  }
}

/** The workspace must not live inside the source repo (or be the repo itself):
 * extraction + workspace init would pollute the source working tree. */
function guardTargetOutsideRepo(repo: string, target: string): void {
  const rel = relative(repo, target);
  if (rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))) {
    throw new MaterializeError(
      `targetDir must be outside the source repository; ${target} is inside ${repo}`,
    );
  }
}

function resolveCommit(repo: string, asof: string, cutoff: string, ref: string): string {
  let out: string;
  try {
    out = git(repo, ["rev-list", "-1", `--before=${cutoff}`, ref]).trim();
  } catch (err) {
    throw new MaterializeError(
      `cannot resolve ref ${JSON.stringify(ref)} against ${cutoff}: ${(err as Error).message}`,
    );
  }
  if (out === "") {
    throw new MaterializeError(
      `repo has no commit at or before ${asof} — the repository is younger than T; ` +
        `nothing to materialize (ref: ${JSON.stringify(ref)})`,
    );
  }
  return out;
}

/**
 * Fail-closed submodule check: `.gitmodules` present in the resolved tree →
 * refuse. `git archive` would include the file but render submodule directories
 * as silent empty dirs — a worse failure than a refusal.
 */
function refuseSubmodules(repo: string, commit: string): void {
  let present = false;
  try {
    execFileSync("git", ["-C", repo, "cat-file", "-e", `${commit}:.gitmodules`], {
      stdio: "ignore",
    });
    present = true;
  } catch {
    present = false;
  }
  if (present) {
    throw new MaterializeError(
      `refusing to materialize ${commit}: the tree contains .gitmodules — submodules are ` +
        `UNSUPPORTED (P9 §Risks; hook-arc W5.1 fail-closed ruling). Archive extraction would ` +
        `render submodule directories as silent empty dirs; refusing instead.`,
    );
  }
}

/** `git archive` to stdout (raw tar bytes). Reads objects only — no working tree,
 * no filters, no line-ending conversion. */
function gitArchive(repo: string, commit: string): Buffer {
  try {
    return execFileSync("git", ["-C", repo, "archive", "--format=tar", commit], {
      maxBuffer: GIT_MAX_BUFFER,
    });
  } catch (err) {
    throw wrapGitError(["archive", "--format=tar", commit], err);
  }
}

/** File entries in the archive (directories carry a trailing slash in tar
 * listings and are excluded). This is the archive's truth — export-ignore
 * honored — and it feeds fileCount, extraction verification and mtime stamping. */
function archiveFileEntries(archive: Buffer): string[] {
  const r = spawnSync("tar", ["-tf", "-"], { input: archive, encoding: "utf8" });
  if (r.status !== 0) {
    throw new MaterializeError(
      `tar -tf failed: ${(r.stderr ?? "").toString().trim() || "unknown error"}`,
    );
  }
  const entries: string[] = [];
  for (const line of (r.stdout as string).split("\n")) {
    const p = line.replace(/\r$/, "");
    if (p === "" || p.endsWith("/")) {
      continue;
    }
    entries.push(p);
  }
  return entries;
}

/** Paranoia: git trees cannot hold absolute or `..` paths, but if one ever
 * reached the archive, tar must not be allowed to write outside the target. */
function validatePaths(entries: string[]): void {
  for (const p of entries) {
    if (p.startsWith("/") || /^[A-Za-z]:/.test(p) || p.split("/").includes("..")) {
      throw new MaterializeError(
        `archive contains an unsafe path (${JSON.stringify(p)}); refusing to extract`,
      );
    }
  }
}

function prepareTargetDir(target: string): void {
  if (existsSync(target)) {
    if (readdirSync(target).length > 0) {
      throw new MaterializeError(
        `targetDir already exists and is not empty: ${target} — refusing to mix trees`,
      );
    }
  } else {
    mkdirSync(target, { recursive: true });
  }
}

/** Extract via cwd, not `-C` (GNU tar on Windows chokes on backslash paths). */
function extractArchive(archive: Buffer, target: string): void {
  const r = spawnSync("tar", ["-x", "-f", "-"], { cwd: target, input: archive });
  if (r.status !== 0) {
    throw new MaterializeError(
      `tar extraction failed: ${(r.stderr ?? "").toString().trim() || "unknown error"}`,
    );
  }
}

/** The extracted file set must equal the archive's file set — any mismatch means
 * the workspace silently differs from `git archive` truth and must not ship. */
function verifyExtraction(entries: string[], target: string): void {
  const extracted = listFiles(target);
  const missing = entries.filter((p) => !extracted.has(p));
  const extra = [...extracted].filter((p) => !entries.includes(p));
  if (missing.length > 0 || extra.length > 0) {
    throw new MaterializeError(
      `extraction integrity mismatch: missing from workspace: [${missing.join(", ")}]; ` +
        `extra: [${extra.join(", ")}]`,
    );
  }
}

function listFiles(dir: string): Set<string> {
  const out = new Set<string>();
  const walk = (d: string): void => {
    for (const ent of readdirSync(d, { withFileTypes: true })) {
      const full = join(d, ent.name);
      if (ent.isDirectory()) {
        walk(full);
      } else if (ent.isFile()) {
        out.add(relative(dir, full).split("\\").join("/"));
      }
    }
  };
  walk(dir);
  return out;
}

/**
 * Per-path last-touch dates at or before T, batched as one `git log --name-only`
 * walk newest-first (P9 ruling: O(paths) accepted, but this is one invocation).
 * `%x1e` frame separates the committer date from each commit's file block; the
 * first (newest) commit naming a path wins. Files only ever touched after T are
 * not in the resolved tree and cannot appear here. `--no-renames` keeps the
 * walk deterministic: a rename is always delete+add, so the new path inherits
 * the rename commit's date — matching `git log -1 -- <path>` semantics.
 */
function collectPathDates(repo: string, commit: string, cutoff: string): Map<string, number> {
  const out = new Map<string, number>();
  const raw = git(repo, [
    "-c",
    "core.quotePath=false",
    "log",
    "--no-renames",
    "--name-only",
    "--format=%x1e%cI%x1e",
    `--before=${cutoff}`,
    commit,
  ]);
  const tokens = raw.split("\x1e");
  // tokens[0] is the empty prefix; then [date, names-block] pairs, newest first.
  for (let i = 1; i + 1 < tokens.length; i += 2) {
    const dateStr = tokens[i]!.trim();
    if (dateStr === "") {
      continue;
    }
    const ms = Date.parse(dateStr);
    if (Number.isNaN(ms)) {
      continue;
    }
    const block = tokens[i + 1] ?? "";
    for (const line of block.split("\n")) {
      const p = line.trim();
      if (p === "") {
        continue;
      }
      if (!out.has(p)) {
        out.set(p, ms);
      }
    }
  }
  return out;
}

function commitDateMs(repo: string, commit: string): number {
  return Date.parse(git(repo, ["show", "-s", "--format=%cI", commit]).trim());
}

/** Synthetic workspace repo: reflogs OFF, neutral identity, autocrlf off for
 * deterministic staging, one initial commit of the materialized tree dated at
 * the end of T. The player commits its own work on top of this. */
function initWorkspace(target: string, asof: string, cutoff: string): string {
  git(target, ["init", "-q", "--initial-branch=master"]);
  git(target, ["config", "core.logAllRefUpdates", "false"]);
  git(target, ["config", "core.autocrlf", "false"]);
  git(target, ["config", "user.name", NEUTRAL_NAME]);
  git(target, ["config", "user.email", NEUTRAL_EMAIL]);
  git(target, ["add", "-A"]);
  git(target, ["commit", "-q", "--allow-empty", "-m", `Initial state at ${asof}`], {
    GIT_AUTHOR_DATE: cutoff,
    GIT_COMMITTER_DATE: cutoff,
  });
  return git(target, ["rev-parse", "HEAD"]).trim();
}

function git(dir: string, args: string[], env: NodeJS.ProcessEnv = {}): string {
  try {
    return execFileSync("git", ["-C", dir, ...args], {
      encoding: "utf8",
      maxBuffer: GIT_MAX_BUFFER,
      env: { ...process.env, ...env },
    });
  } catch (err) {
    throw wrapGitError(args, err);
  }
}

function wrapGitError(args: string[], err: unknown): MaterializeError {
  const e = err as { stderr?: string | Buffer; message?: string };
  const detail = (e.stderr ?? e.message ?? String(err)).toString().trim();
  return new MaterializeError(`git ${args.join(" ")} failed: ${detail}`);
}
