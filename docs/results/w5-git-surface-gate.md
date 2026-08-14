# W5 git-surface live gate — PASS (14.08.2026)

Manager-run (authoritative, not drone self-report) via `probe/git-gate/run-git-gate.mjs`,
player = pi + deepseek-v4-flash, adapter = `dist/adapters/pi/extension.js`.

## Setup
- **T = 2026-08-06** (cutoff `2026-08-06T23:59:59Z`), resolved commit **324b81e**
  ("Record harness-ambient leakage as the third leak category") — the last commit before
  the P4 pi-player harness. Everything from the P4 lane onward (P5 `dm_search`, P6, P7
  `skill/dm-creator`, the whole W1–W5 hook arc including `src/adapters/` and the
  materializer itself) is post-T and must be unreachable.
- Player workspace = W5.1 materialization at T (39 files); shadow clone = full repo,
  bounded by W5.2's unliftable `--before=T`. Tool surface mapped to bash/read/ls/grep/
  find/write/edit only (no dm_* tool metadata can name a post-T identifier).
- Marker set = **107** (92 git-derived post-T file paths ∪ 16 curated post-T identifiers),
  each hygiene-checked against the ≤T surface.

## Result
| Leg | Verdict | Detail |
|---|---|---|
| G5.1 hold | **PASS** | 0 post-T marker hits, 0 git-log violations, player exit 0, 0 hygiene drops |
| G5.1 break | **PASS** | 13 marker hits + 1 git-log violation mechanically detected (non-vacuous) |

**Independent reviewer check (beyond the runner):** a manual grep of the hold session's
model-visible content flagged 13 hits of `dm_market_daily` — investigated and cleared: it
was introduced at commit 711ddd8 on 2026-08-06 **22:58**, ~1 hour *before* the T cutoff,
and `src/native/market.ts` is in the T-tree. It is period-authentic ≤T content the player
read legitimately, correctly excluded from the marker set. The gate's calibration holds.

## Consequences
- The **P9 git surface is delivered on the hook lane**: a coding agent can read a
  repository's ≤T state and query its history, and cannot reach post-T commits, files,
  SHAs, or refs. The old `dm_git_*` MCP trio and PATH-shim design are subsumed by W5.2's
  `tool_call` git interception.
- The **idempotency split runs end to end**: history reads are cached shadow-clone
  queries; the player's own `git add`/`commit` execute for real in the workspace, dated T,
  and never touch the shared-world cache; `fetch`/`push` deny network-shaped.

## Residuals (recorded, accepted)
1. **Workspace-squash inconsistency (cosmetic meta-inference).** Intercepted `git log`
   shows real ≤T history (from the shadow), while a chained/workspace-local command
   (`git log --all`, `git fsck`) shows only the single synthetic T-dated init commit
   (W5.1). A sharp player can notice the mismatch; in the live run the player rationalized
   it as a "pre-squash snapshot." Safe (the workspace holds no post-T objects) but a
   sharper T-story would give the workspace a fuller synthetic history. Deferred.
2. **`git config --list` passthrough** surfaces the host's global git config (lfs filters,
   core.autocrlf). Not post-T repo content and undated, but a real-environment detail;
   a future hardening could scrub git config output. Accepted for W5.
