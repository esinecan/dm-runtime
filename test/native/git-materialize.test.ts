import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  MaterializeError,
  materializeAtT,
} from "../../src/native/git/materialize.js";

/**
 * W5.1 offline suite (P9.1). Builds real fixture repos in-test — `git init` +
 * commits at forced GIT_AUTHOR_DATE/GIT_COMMITTER_DATE — and exercises
 * `materializeAtT` against them. No network, no keys.
 *
 * Determinism on any box: every git invocation is explicit-arg, the global and
 * system config are redirected to an empty file (this box's system config, e.g.
 * core.autocrlf=true, must not leak in), and every call pins core.autocrlf=false
 * so content is byte-stable across platforms.
 */

const T = "2026-01-10";
const DATE_A = "2026-01-05T10:00:00+02:00";
const DATE_B = "2026-01-08T10:00:00+02:00";
const DATE_C = "2026-01-15T10:00:00+02:00";
const CUTOFF = `${T}T23:59:59Z`;

let roots: string[] = [];
let hermeticConfigPath = "";

function git(cwd: string, args: string[], env: Record<string, string> = {}): string {
  return execFileSync(
    "git",
    ["-c", "core.autocrlf=false", "-c", "user.name=fixture", "-c", "user.email=fixture@test", ...args],
    { cwd, encoding: "utf8", env: { ...process.env, ...env } },
  ).trim();
}

function tmpRoot(prefix = "dm-git-mat-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

function initFixture(dir: string): void {
  mkdirSync(dir, { recursive: true });
  git(dir, ["init", "-q", "--initial-branch=master"]);
  git(dir, ["config", "user.name", "fixture"]);
  git(dir, ["config", "user.email", "fixture@test"]);
}

/** Commit `files` at a forced date; returns the commit sha. */
function commitAll(
  dir: string,
  message: string,
  date: string,
  files: Record<string, string>,
): string {
  for (const [p, content] of Object.entries(files)) {
    const full = join(dir, p);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content, "utf8");
  }
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", message], { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date });
  return git(dir, ["rev-parse", "HEAD"]);
}

/**
 * Three commits straddling T: A and B pre-T (B last-touches a.txt and adds
 * c.txt), C post-T (modifies a.txt, adds d.txt). At T the truth is A+B.
 */
function buildStraddlingFixture(): string {
  const dir = join(tmpRoot(), "fixture");
  initFixture(dir);
  commitAll(dir, "A", DATE_A, { "a.txt": "a-v1", "sub/b.txt": "b" });
  commitAll(dir, "B", DATE_B, { "a.txt": "a-v2", "c.txt": "c" });
  commitAll(dir, "C", DATE_C, { "a.txt": "a-v3", "d.txt": "d" });
  return dir;
}

function collectGitDirs(dir: string): string[] {
  const found: string[] = [];
  const walk = (d: string): void => {
    for (const ent of readdirSync(d, { withFileTypes: true })) {
      const full = join(d, ent.name);
      if (ent.isDirectory()) {
        if (ent.name === ".git") {
          found.push(full);
        }
        walk(full);
      }
    }
  };
  walk(dir);
  return found;
}

function walkFiles(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string): void => {
    for (const ent of readdirSync(d, { withFileTypes: true })) {
      const full = join(d, ent.name);
      if (ent.isDirectory()) {
        if (ent.name !== ".git") {
          walk(full);
        }
      } else {
        out.push(full);
      }
    }
  };
  walk(dir);
  return out;
}

function expectMtimeNear(file: string, epochMs: number): void {
  expect(Math.abs(statSync(file).mtimeMs - epochMs)).toBeLessThan(2);
}

beforeAll(() => {
  const root = tmpRoot("dm-git-hermetic-");
  hermeticConfigPath = join(root, "empty-config");
  writeFileSync(hermeticConfigPath, "");
  process.env.GIT_CONFIG_GLOBAL = hermeticConfigPath;
  process.env.GIT_CONFIG_SYSTEM = hermeticConfigPath;
});

afterAll(() => {
  delete process.env.GIT_CONFIG_GLOBAL;
  delete process.env.GIT_CONFIG_SYSTEM;
});

afterEach(() => {
  for (const r of roots) {
    rmSync(r, { recursive: true, force: true });
  }
  roots = [];
});

describe("materializeAtT (P9.1 / W5.1)", () => {
  it("cuts the tree at T: only pre-T content, no post-T leakage", () => {
    const fixture = buildStraddlingFixture();
    const out = join(tmpRoot(), "out");

    const result = materializeAtT({ repoPath: fixture, targetDir: out, asof: T });

    const expectedCommit = git(fixture, [
      "rev-list",
      "-1",
      `--before=${CUTOFF}`,
      "HEAD",
    ]);
    expect(result.commit).toBe(expectedCommit);
    // HEAD is post-T (commit C); the resolved commit must not be it.
    expect(result.commit).not.toBe(git(fixture, ["rev-parse", "HEAD"]));
    expect(result.fileCount).toBe(3);
    expect(result.initCommit).toMatch(/^[0-9a-f]{40}$/);

    // B's content, not C's.
    expect(readFileSync(join(out, "a.txt"), "utf8")).toBe("a-v2");
    expect(readFileSync(join(out, "c.txt"), "utf8")).toBe("c");
    expect(readFileSync(join(out, "sub", "b.txt"), "utf8")).toBe("b");
    // C's additions are absent.
    expect(existsSync(join(out, "d.txt"))).toBe(false);
  });

  it("contains no .git at any depth except the fresh workspace one, with a single T-dated commit and no reflogs", () => {
    const fixture = buildStraddlingFixture();
    const out = join(tmpRoot(), "out");

    materializeAtT({ repoPath: fixture, targetDir: out, asof: T });

    // The only .git directory in the whole workspace is the synthetic one.
    expect(collectGitDirs(out)).toEqual([join(out, ".git")]);
    // Exactly one commit, reachable from the single ref; dated on T.
    expect(git(out, ["rev-list", "--count", "HEAD"])).toBe("1");
    expect(git(out, ["rev-list", "--count", "--all"])).toBe("1");
    expect(git(out, ["log", "-1", "--format=%cI"]).startsWith("2026-01-10")).toBe(true);
    // Reflogs disabled: no logs dir, no packed-refs (single loose ref).
    expect(existsSync(join(out, ".git", "logs"))).toBe(false);
    expect(existsSync(join(out, ".git", "packed-refs"))).toBe(false);
    // The initial commit captured the whole materialized tree.
    expect(git(out, ["status", "--porcelain"])).toBe("");
  });

  it("stamps period-authentic per-file mtimes from each file's last pre-T commit", () => {
    const fixture = buildStraddlingFixture();
    const out = join(tmpRoot(), "out");

    materializeAtT({ repoPath: fixture, targetDir: out, asof: T });

    expectMtimeNear(join(out, "a.txt"), Date.parse(DATE_B));
    expectMtimeNear(join(out, "c.txt"), Date.parse(DATE_B));
    expectMtimeNear(join(out, "sub", "b.txt"), Date.parse(DATE_A));
    // Nothing materialized may carry an mtime beyond end of T.
    const cutoffMs = Date.parse(CUTOFF);
    for (const f of walkFiles(out)) {
      expect(statSync(f).mtimeMs).toBeLessThanOrEqual(cutoffMs);
    }
  });

  it("refuses materialization when the tree contains .gitmodules (fail-closed)", () => {
    const dir = join(tmpRoot(), "fixture");
    initFixture(dir);
    commitAll(dir, "init", DATE_A, {
      ".gitmodules":
        '[submodule "x"]\n\tpath = x\n\turl = https://example.invalid/x.git\n',
      "a.txt": "a",
    });
    const out = join(tmpRoot(), "out");

    expect(() => materializeAtT({ repoPath: dir, targetDir: out, asof: T })).toThrow(
      MaterializeError,
    );
    expect(() => materializeAtT({ repoPath: dir, targetDir: out, asof: T })).toThrow(
      /\.gitmodules/,
    );
    // Refusal happens before any extraction: nothing half-materialized.
    expect(existsSync(out)).toBe(false);
  });

  it("errors clearly when T predates the repo's first commit", () => {
    const fixture = buildStraddlingFixture();
    const out = join(tmpRoot(), "out");

    expect(() =>
      materializeAtT({ repoPath: fixture, targetDir: out, asof: "2025-12-01" }),
    ).toThrow(/no commit at or before/);
    expect(existsSync(out)).toBe(false);
  });

  it("honors export-ignore: fileCount and tree reflect git archive, not ls-tree", () => {
    const dir = join(tmpRoot(), "fixture");
    initFixture(dir);
    commitAll(dir, "attrs", DATE_A, {
      ".gitattributes": "secret.txt export-ignore\n",
      "secret.txt": "s3cr3t",
      "keep.txt": "keep",
    });
    const out = join(tmpRoot(), "out");

    const result = materializeAtT({ repoPath: dir, targetDir: out, asof: T });

    expect(result.fileCount).toBe(2); // .gitattributes + keep.txt
    expect(existsSync(join(out, "keep.txt"))).toBe(true);
    expect(existsSync(join(out, "secret.txt"))).toBe(false);
  });

  it("accepts an explicit ref, resolved at or before T", () => {
    const fixture = buildStraddlingFixture();
    git(fixture, ["branch", "cutoff-point"]); // branch at HEAD = post-T commit C
    const out = join(tmpRoot(), "out");

    const result = materializeAtT({
      repoPath: fixture,
      targetDir: out,
      asof: T,
      ref: "cutoff-point",
    });

    expect(result.commit).toBe(
      git(fixture, ["rev-list", "-1", `--before=${CUTOFF}`, "cutoff-point"]),
    );
    expect(existsSync(join(out, "d.txt"))).toBe(false);
  });

  it("refuses a non-empty targetDir", () => {
    const fixture = buildStraddlingFixture();
    const out = join(tmpRoot(), "out");
    mkdirSync(out);
    writeFileSync(join(out, "stale.txt"), "stale");

    expect(() => materializeAtT({ repoPath: fixture, targetDir: out, asof: T })).toThrow(
      /not empty/,
    );
  });

  it("rejects a malformed asof", () => {
    expect(() =>
      materializeAtT({ repoPath: "x", targetDir: "y", asof: "2026-13-40" }),
    ).toThrow(/asof/);
  });

  it("rejects a non-repo source path", () => {
    const dir = join(tmpRoot(), "notrepo");
    mkdirSync(dir);

    expect(() =>
      materializeAtT({ repoPath: dir, targetDir: join(tmpRoot(), "out"), asof: T }),
    ).toThrow(/not a git repository/);
  });
});
