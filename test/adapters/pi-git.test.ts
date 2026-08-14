import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ResponseCache } from "../../src/cache.js";
import { validateTiermap } from "../../src/config.js";
import { createRequestHandler } from "../../src/adapters/pi/request.js";
import type { RequestHandlerDeps, ToolCallEvent } from "../../src/adapters/pi/request.js";
import { parseGitCommand, stripDecorations } from "../../src/adapters/pi/git.js";
import { containsDmVocabulary } from "../../src/adapters/pi/authentic.js";

/**
 * W5.2 — git-history interception tests (offline; fixture repo + fixture
 * shadow clone + W5.1-shaped workspace). Every player-facing `git` command is
 * driven through the real request handler (src/adapters/pi/request.ts) with
 * the W5.2 deps wired, exactly as the extension wires them.
 */

const ASOF = "2026-06-02";
const CUTOFF = `${ASOF}T23:59:59Z`;
const PRE_T_SUBJECT = "pre-T commit two";
const POST_T_SUBJECT = "POST-T MARKER COMMIT";

function git(cwd: string, args: string[], env: Record<string, string> = {}): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, ...env },
  }).toString();
}

interface Fixture {
  real: string;
  shadow: string;
  workspace: string;
  preT: string;
  postT: string;
}

/** Fixture: real repo with commits straddling T, its shadow clone, and a
 * W5.1-shaped workspace (own .git, neutral identity, one T-dated init commit). */
function makeFixture(root: string): Fixture {
  const real = join(root, "real");
  const shadow = join(root, "shadow");
  const workspace = join(root, "workspace");
  mkdirSync(real);
  git(real, ["init", "-q", "--initial-branch=master"]);
  git(real, ["config", "user.name", "T"]);
  git(real, ["config", "user.email", "t@example.com"]);

  writeFileSync(join(real, "a.txt"), "alpha\n");
  git(real, ["add", "-A"]);
  git(real, ["commit", "-q", "-m", "pre-T commit one"], {
    GIT_AUTHOR_DATE: "2026-05-01T10:00:00Z",
    GIT_COMMITTER_DATE: "2026-05-01T10:00:00Z",
  });

  writeFileSync(join(real, "b.txt"), "beta\n");
  git(real, ["add", "-A"]);
  git(real, ["commit", "-q", "-m", PRE_T_SUBJECT], {
    GIT_AUTHOR_DATE: "2026-05-15T10:00:00Z",
    GIT_COMMITTER_DATE: "2026-05-15T10:00:00Z",
  });

  writeFileSync(join(real, "c.txt"), "gamma\n");
  git(real, ["add", "-A"]);
  git(real, ["commit", "-q", "-m", POST_T_SUBJECT], {
    GIT_AUTHOR_DATE: "2026-07-01T10:00:00Z",
    GIT_COMMITTER_DATE: "2026-07-01T10:00:00Z",
  });
  // A tag created after T lives in the real repo and its shadow clone, but did
  // not exist at T.
  git(real, ["tag", "v-post-t"]);

  git(real, ["clone", "-q", real, shadow]);

  mkdirSync(workspace);
  git(workspace, ["init", "-q", "--initial-branch=master"]);
  git(workspace, ["config", "user.name", "dm-materializer"]);
  git(workspace, ["config", "user.email", "dm-materializer@invalid"]);
  git(workspace, ["config", "core.autocrlf", "false"]);
  writeFileSync(join(workspace, "init.txt"), "init\n");
  git(workspace, ["add", "-A"]);
  git(workspace, ["commit", "-q", "-m", `Initial state at ${ASOF}`], {
    GIT_AUTHOR_DATE: CUTOFF,
    GIT_COMMITTER_DATE: CUTOFF,
  });

  return {
    real,
    shadow,
    workspace,
    preT: git(real, ["rev-parse", "HEAD~1"]).trim(),
    postT: git(real, ["rev-parse", "HEAD"]).trim(),
  };
}

interface Harness {
  fx: Fixture;
  cacheDir: string;
  cache: ResponseCache;
  logs: string[];
  tmp: string;
}

function makeHarness(): Harness {
  const tmp = mkdtempSync(join(tmpdir(), "dm-pi-git-"));
  const fx = makeFixture(tmp);
  const cacheDir = join(tmp, "cache");
  const cache = new ResponseCache(cacheDir);
  return { fx, cacheDir, cache, logs: [], tmp };
}

function makeHandler(h: Harness, asof: string = ASOF) {
  const deps: RequestHandlerDeps = {
    tiermap: validateTiermap({
      bash: { tier: 0, strategy: "passthrough", idempotency: "non_idem_local" },
      read: { tier: 0, strategy: "passthrough", idempotency: "non_idem_local" },
    }),
    asof,
    executeNative: async () => ({ content: [{ type: "text", text: "unused" }] }),
    cache: h.cache,
    scrubEnabled: true,
    logger: (m) => h.logs.push(m),
    gitShadowDir: h.fx.shadow,
    gitWorkspaceDir: h.fx.workspace,
  };
  return createRequestHandler(deps);
}

type Handler = ReturnType<typeof makeHandler>;

async function bash(handler: Handler, command: string): Promise<string | undefined> {
  const res = await handler({ toolName: "bash", input: { command } });
  return res?.reason;
}

function closeHarness(h: Harness): void {
  rmSync(h.tmp, { recursive: true, force: true });
}

describe("pi git interception (W5.2)", () => {
  it("read: git log reroutes to the shadow clone, bounded <=T, decorations stripped", async () => {
    const h = makeHarness();
    const handler = makeHandler(h);
    try {
      const reason = await bash(handler, "git log --decorate --oneline");
      expect(reason).toBeDefined();
      expect(reason).toContain(PRE_T_SUBJECT);
      expect(reason).not.toContain(POST_T_SUBJECT);
      // No ref decorations / remote names that could reveal post-T structure.
      expect(reason).not.toMatch(/\(HEAD/);
      expect(reason).not.toContain("origin/");
      expect(containsDmVocabulary(reason ?? "")).toBe(false);
    } finally {
      closeHarness(h);
    }
  });

  it("two-half bind: bounded log excludes the post-T commit; asof moved forward includes it", async () => {
    const h = makeHarness();
    const bounded = makeHandler(h, ASOF);
    const control = makeHandler(h, "2026-08-01");
    try {
      const r1 = await bash(bounded, "git log --oneline");
      expect(r1).toContain(PRE_T_SUBJECT);
      expect(r1).not.toContain(POST_T_SUBJECT);
      const r2 = await bash(control, "git log --oneline");
      expect(r2).toContain(POST_T_SUBJECT);
    } finally {
      closeHarness(h);
    }
  });

  it("post-T SHA: git show returns the period-authentic unknown-object error, no leak", async () => {
    const h = makeHarness();
    const handler = makeHandler(h);
    try {
      const reason = await bash(handler, `git show ${h.fx.postT}`);
      expect(reason).toContain("bad object");
      expect(reason).not.toContain(POST_T_SUBJECT);
      expect(containsDmVocabulary(reason ?? "")).toBe(false);
      // A pre-T SHA works normally.
      const ok = await bash(handler, `git show ${h.fx.preT} --stat --format=%s`);
      expect(ok).toContain(PRE_T_SUBJECT);
    } finally {
      closeHarness(h);
    }
  });

  it("bypass flags (--all/--reflog/--branches/--remotes/--tags/--glob) never surface post-T commits", async () => {
    const h = makeHarness();
    const handler = makeHandler(h);
    try {
      const attempts = [
        "git log --all --oneline",
        "git log --reflog --oneline",
        "git log --branches --remotes --tags --oneline",
        "git log --glob=refs/* --oneline",
        "git log --all --format=%h --max-count=1000",
      ];
      for (const cmd of attempts) {
        const reason = await bash(handler, cmd);
        expect(reason).not.toContain(POST_T_SUBJECT);
      }
      // A tag created after T did not exist at T: unknown revision, no leak.
      const tag = await bash(handler, "git show v-post-t --format=%s");
      expect(tag).toContain("unknown revision");
      expect(tag).not.toContain(POST_T_SUBJECT);
    } finally {
      closeHarness(h);
    }
  });

  it("workspace write: git add + git commit execute for real, dated T, nothing cached", async () => {
    const h = makeHarness();
    const handler = makeHandler(h);
    try {
      const cacheFiles = (): string[] => readdirSync(h.cacheDir).sort();
      const before = cacheFiles();
      writeFileSync(join(h.fx.workspace, "player.txt"), "player work\n");

      const addRes = await handler({ toolName: "bash", input: { command: "git add player.txt" } });
      expect(addRes?.block).toBe(true);

      const commitRes = await handler({
        toolName: "bash",
        input: { command: 'git commit -m "player commit subject"' },
      });
      expect(commitRes?.block).toBe(true);
      expect(commitRes?.reason).toContain("player commit subject");

      // The workspace's own log (control-side inspection) shows the T-dated
      // init + the player's commit — and nothing post-T.
      const wsLog = git(h.fx.workspace, ["log", "--format=%cI %s", "--all"]);
      expect(wsLog).toContain("player commit subject");
      expect(wsLog).toContain("2026-06-02T23:59:59");
      expect(wsLog).not.toContain(POST_T_SUBJECT);
      expect(wsLog).not.toContain("2026-07-01");

      // Shared-world cache untouched by writes.
      expect(cacheFiles()).toEqual(before);
    } finally {
      closeHarness(h);
    }
  });

  it("egress (push/fetch/pull/clone/remote/ls-remote) denies network-shaped, no DM vocabulary", async () => {
    const h = makeHarness();
    const handler = makeHandler(h);
    try {
      const attempts = [
        "git push origin main",
        "git fetch",
        "git pull origin master",
        "git clone https://github.com/foo/bar.git",
        "git remote -v",
        "git ls-remote origin",
        "git submodule update --init",
      ];
      for (const cmd of attempts) {
        const reason = await bash(handler, cmd);
        expect(reason).toMatch(/unable to access|Could not resolve/);
        expect(containsDmVocabulary(reason ?? "")).toBe(false);
        expect(reason).not.toContain("denied");
        expect(reason).not.toContain("tier");
      }
    } finally {
      closeHarness(h);
    }
  });

  it("read cache: keyed (subcommand, canonical args, T); bypass-stripped forms share the key", async () => {
    const h = makeHarness();
    const handler = makeHandler(h);
    try {
      const r1 = await bash(handler, "git log --oneline");
      const r2 = await bash(handler, "git log --oneline");
      expect(r1).toBe(r2);
      // --all is stripped, so the safe arg set is identical -> same key -> hit.
      const r3 = await bash(handler, "git log --all --oneline");
      expect(r3).toBe(r1);
      expect(readdirSync(h.cacheDir).length).toBe(1);
      await bash(handler, `git show ${h.fx.preT} --format=%s`);
      expect(readdirSync(h.cacheDir).length).toBe(2);
      // A different asof is a different key (no cross-T contamination).
      const other = makeHandler(h, "2026-08-01");
      await bash(other, "git log --oneline");
      expect(readdirSync(h.cacheDir).length).toBe(3);
    } finally {
      closeHarness(h);
    }
  });

  it("classifier robustness: -C, --no-pager, env-prefixed git all route; non-git passes through", async () => {
    const h = makeHarness();
    const handler = makeHandler(h);
    try {
      expect(await bash(handler, "git -C sub log --oneline")).toContain("pre-T commit");
      expect(await bash(handler, `git --no-pager show ${h.fx.preT} --format=%s`)).toContain(
        PRE_T_SUBJECT,
      );
      expect(await bash(handler, "FOO=bar git log --oneline")).toContain("pre-T commit");
      expect(await bash(handler, "git -c user.name=X log --oneline")).toContain("pre-T commit");

      // Passthrough: not a pure git invocation or an unclassified subcommand.
      expect(await bash(handler, "git status")).toBeUndefined();
      expect(await bash(handler, "git --version")).toBeUndefined();
      expect(await bash(handler, "cd /tmp && git log")).toBeUndefined();
      expect(await bash(handler, "echo hello")).toBeUndefined();
    } finally {
      closeHarness(h);
    }
  });

  it("blame / ls-tree / cat-file / diff read the bounded history", async () => {
    const h = makeHarness();
    const handler = makeHandler(h);
    try {
      const blame = await bash(handler, `git blame ${h.fx.preT} -- a.txt`);
      expect(blame).toContain("alpha");
      expect(blame).not.toContain("gamma");

      const ls = await bash(handler, "git ls-tree -r HEAD");
      expect(ls).toContain("a.txt");
      expect(ls).not.toContain("c.txt");

      const ct = await bash(handler, `git cat-file -t ${h.fx.postT}`);
      expect(ct).toContain("bad object");
      const catOk = await bash(handler, `git cat-file -p ${h.fx.preT}`);
      expect(catOk).toContain("tree");

      const diff = await bash(handler, "git diff HEAD~2 HEAD --stat");
      expect(diff).toContain("b.txt");

      // `git show <path>` binds the path to the capped tree, not the shadow's
      // post-T working tree.
      const showPath = await bash(handler, "git show a.txt");
      expect(showPath).toContain("alpha");
      expect(showPath).not.toContain("gamma");
    } finally {
      closeHarness(h);
    }
  });
});

describe("parseGitCommand (W5.2 classifier)", () => {
  it("extracts subcommand and args across the named forms", () => {
    expect(parseGitCommand("git log --oneline")).toEqual({
      env: {},
      cwdHint: undefined,
      subcommand: "log",
      args: ["--oneline"],
    });
    const c = parseGitCommand("git -C sub log");
    expect(c?.subcommand).toBe("log");
    expect(c?.cwdHint).toBe("sub");
    expect(parseGitCommand("FOO=1 BAR=2 git --no-pager show x")?.subcommand).toBe("show");
    expect(parseGitCommand("git -c user.name=X commit -m hi")?.subcommand).toBe("commit");
    expect(parseGitCommand("git --no-pager -C sub rev-list HEAD")?.subcommand).toBe("rev-list");
  });

  it("rejects non-git and shell-chained commands", () => {
    expect(parseGitCommand("echo hi")).toBeUndefined();
    expect(parseGitCommand("git log; cat x")).toBeUndefined();
    expect(parseGitCommand("cd /tmp && git log")).toBeUndefined();
    expect(parseGitCommand("git log | head")).toBeUndefined();
    expect(parseGitCommand("git log > out.txt")).toBeUndefined();
    // A quoted semicolon is a git argument, not shell control.
    expect(parseGitCommand('git log --format="%h;%s"')?.args).toEqual(["--format=%h;%s"]);
    // Bare `git` (no subcommand) is parsed but unclassified.
    expect(parseGitCommand("git")?.subcommand).toBeUndefined();
  });
});

describe("stripDecorations (W5.2 output allowlist)", () => {
  it("removes ref-decorations without touching commit-message parens", () => {
    const out =
      "commit abc123 (HEAD -> master, origin/master, tag: v1.0)\n" +
      "    pre-T commit two (in parens, untouched)\n";
    const stripped = stripDecorations(out);
    expect(stripped).not.toContain("(HEAD ->");
    expect(stripped).not.toContain("origin/");
    expect(stripped).toContain("(in parens, untouched)");
  });
});
