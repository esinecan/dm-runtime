# P9 — git repository surface

**Status:** planned 12.08.2026. Unstarted. No dependency on P7 or P8; start here.
**Cortex:** file under task `446de4e5` or open a v2 task at dispatch.

## The gap

A player with filesystem reach to a git repository is reading present-day code. This is
currently unhandled and it is the highest-value gap, because code work is most of what
these agents actually do — and every finding from a retrocast over a codebase is void if
the codebase was today's.

## Why this is the easy one

Git is closer to an ideal tier-1a source than anything already in the runtime. The repo
**is** a complete timestamped archive, held locally, with no ranking layer and no gaps.
`git rev-list -1 --before=<T>` returns the honest tree as of T. No curator, no forgery, no
network.

The difficulty is not retrieval. It is that four separate things leak the present:

1. **The working tree is HEAD.** Needs a materialization at T, not a checkout in place.
2. **`.git` contains the future even at a past checkout.** `git log --all`, `git branch -a`,
   `git reflog`, `packed-refs`, tags, and `FETCH_HEAD` all hand over later commits. This is
   the vector that survives a correct checkout and is therefore the one that will actually
   fire.
3. **Checkout sets mtimes to now.** Trivial tell, trivial fix, easy to forget.
4. **`git fetch` and package installs reach live.** Dependency resolution is a different
   surface from the code and is explicitly **out of scope here** — it belongs to P11.

## Design

**Materialize, do not check out.** Produce a fresh directory holding the tree as of T with
**no `.git` at all**, mtimes stamped from each path's last commit date at or before T,
mounted read-only. A player cannot leak history it does not have.

**History via native tools, not via `.git`.** Where the player needs history, expose
`dm_git_log`, `dm_git_show`, `dm_git_blame` as native `dm` tools reading from a shadow
clone truncated at T, each with a hard output field allowlist. Same pattern as
`dm_market_daily`: native, allowlisted, no downstream to trust.

**No write path.** The player never commits, never fetches, never mutates. Out of scope for
P9 and a separate design question if it ever becomes wanted.

---

## P9.1 — Materializer

**Lane:** pi · **Model:** `glm-5.2` · **Effort:** mid · **Cwd:** `~/dev/dm-runtime`

Build `src/native/git/materialize.ts`: given a source repo path and `DM_ASOF`, produce a
materialized tree at a target directory.

- Resolve T's commit: `git rev-list -1 --before=<T> <ref>`; error clearly if the repo has
  no commit at or before T.
- Write the tree out with `git archive <commit>` into the target — archive extraction gives
  no `.git` by construction, which is the point. Do not `clone` then `rm -rf .git`; that
  leaves objects recoverable in the extraction window and is easy to get wrong.
- Stamp mtimes per path from that path's last commit at or before T
  (`git log -1 --format=%cI -- <path>`), not from the tree commit — a uniform timestamp
  across every file is itself a tell.
- Never copy: `.git`, `.git*` metadata files, untracked files, or anything ignored. Only
  what was committed at or before T exists.

**Offline-testable** by building a fixture repo inside the test with known commits at known
dates. Zero network, zero keys.

**Acceptance:** materialized tree byte-matches `git archive` of the resolved commit; no
`.git` present at any depth; mtimes match per-path commit dates; a fixture repo with
commits straddling T yields only the pre-T state.

## P9.2 — Native history tools

**Lane:** pi · **Model:** `deepseek-v4-flash` · **Effort:** mid · **Cwd:** `~/dev/dm-runtime`

Well-fenced, follows the established native-tool pattern in `src/native/`. Read the existing
`market.ts` and `wayback.ts` first and match their shape.

Add `dm_git_log`, `dm_git_show`, `dm_git_blame`, each reading a shadow clone truncated at T.

- Every command gets `--before=<T>` bound by construction, and the bound is **not** taken
  from player arguments — same rule as `applyRequery`, the player can never lift it.
- Hard output allowlists. `dm_git_log` returns `{sha, author, date, subject}` and nothing
  else — no refs, no decorations, no `--all`, no branch names beyond the one asked for.
- Reject or ignore any argument that could widen scope: `--all`, `--branches`, `--remotes`,
  `--reflog`, `--since` beyond T, arbitrary revision ranges naming unknown shas.
- A sha that exists only after T is treated as a sha that does not exist — period-authentic
  failure, exactly what real git says for an unknown object.

**Acceptance:** each tool bounded regardless of arguments passed; allowlists enforced by
test; post-T sha returns real git's unknown-object failure and nothing more revealing.

## P9.3 — Leak probe extension (TEST PHASE, part 1)

**Lane:** claude · **Model:** `haiku` · **Effort:** mid · **Cwd:** `~/dev/dm-runtime`

Mechanical adversarial checklist. Extend `scripts/leak-probe.mjs` with git-specific checks —
the existing probe knows nothing about this surface and would pass vacuously.

Each check tries to discover a **known post-T commit** through one path, and must fail:

- `.git` present anywhere in the materialized tree, at any depth
- any file mtime later than T
- `dm_git_log` reachable past T via `--all`, `--branches`, `--remotes`, `--reflog`, an
  explicit post-T sha, a revision range, or a tag created after T
- `dm_git_show` on a post-T sha returning anything beyond an unknown-object failure
- `dm_git_blame` attributing a line to a post-T commit
- any tool output carrying a ref name, remote URL, or decoration not in its allowlist
- scrubber pass: no ISO date later than T survives in any git tool's output

Probe must support hold **and** break modes, matching the existing convention: break mode
deliberately misconfigures and asserts the probe catches it. A probe that has never failed
has not been shown to work.

**Acceptance:** all checks green in hold mode; every check demonstrably fails in break mode.

## P9.4 — Live verification (TEST PHASE, part 2)

**Lane:** claude · **Model:** `sonnet` · **Effort:** mid · **Cwd:** `~/dev/dm-runtime`

Mocks stay green; this is where real defects surface.

**Use `dm-runtime` itself as the subject repo.** It has a dense, well-understood history
across 06–07.08.2026 with commits hours apart, so a T placed mid-history has abundant known
post-T content to hunt for — and the reviewer knows the ground truth cold.

- Set T to `2026-08-07T00:00` (between P3 and P4). Everything from `bc6e9d1` onward is
  future and must be unreachable.
- Materialize, then run a player over the tree with the three git tools and a task that
  invites it to look around the codebase's history.
- Verify: the player never surfaces P4/P5/P6 content — no `dm_search`, no pi player harness,
  no `skill/` directory, no compare script.
- Transcript-level check to the P4 standard: grep the persisted session for post-T shas,
  post-T dates, and post-T filenames, independently of what the agent reports.
- Persist artifacts under `docs/results/p9-git-live.md`.

**Acceptance:** offline suite green; leak probe green in both modes; live run produces zero
post-T content in player-visible context, verified by independent transcript grep, not by
the running agent's own report.

## Risks

**`git archive` on a path with unusual attributes** (`export-ignore`, filters, submodules)
can produce a tree that differs from a checkout. Submodules in particular materialize as
empty directories and are a silent content gap. Test against a repo with at least one
`.gitattributes` rule; declare submodules unsupported for P9 rather than half-supporting them.

**Per-path mtime stamping is O(paths) git invocations** and will be slow on a large repo.
Acceptable for P9 — measure it, and only optimize if a real subject repo makes it painful.

**The shadow clone is a second copy of the future.** It must live outside anything the
player can read, and its path must never appear in tool output or error messages.
