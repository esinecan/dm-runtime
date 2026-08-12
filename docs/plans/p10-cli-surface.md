# P10 — CLI surface

**Status:** planned 12.08.2026. Unstarted. Independent of P9 and P11.

## The gap

The architecture's core assumption is that interception happens at the MCP layer, below the
harness. A CLI invoked through a shell goes around that completely.

This is not hypothetical for this box. The house paradigm for turning a site into a tool is
site → CLI → MCP wrapper, chosen for flexibility: MCP is not always connectable and is not
useful to human operators, so the CLI is the durable artifact and the MCP is a shell over
it. Third parties ship the same shape — `gh`, Atlassian's CLI, Scalable Capital's CLI. Any
of these is a live window onto the present that the DM cannot see.

The runtime's current answer is that **the player has no shell at all**: `--tools` is an
exclusive allowlist and built-in Bash is off. That is a real capability ceiling rather than
a solution, and it is the reason this plan exists.

## The key insight

**The tier taxonomy is surface-agnostic; only the interception mechanism is
surface-specific.** `gh` is tier 1a — the GitHub API is timestamped and takes date bounds.
Atlassian's CLI likewise. Scalable Capital is tier 3, present-only positions with no
archive. The classification procedure in `skill/dm-creator/references/classification.md`
needs no new questions.

So the compiler grows a **second backend**, not a second taxonomy.

## Design

**PATH shimming.** Place a wrapper directory first on the player's `PATH` containing one
shim per allowed CLI. The shim captures `argv`, routes the intent through the DM, and
returns period-authentic `stdout`, `stderr` and exit code. This is the direct analogue of
the MCP proxy, and it preserves **intent**: the shim sees `gh pr list --state merged` and
can bind a date to it, which an HTTP-layer interceptor could only guess at from a URL.

**The containment change is the risky part and must be explicit.** Enabling any CLI means
giving the player a shell, which reopens the hole the current design closed by denying one.
Non-negotiable conditions:

- `PATH` contains **only** the shim directory. No system paths, no package manager paths.
- Every shim is fail-closed: an unshimmed binary name is not found, exactly as a real
  missing binary behaves.
- Shell builtins that reach the environment are denied — no `curl`, `wget`, `nc`, `ssh`,
  no interpreter that could open a socket (`python`, `node`, `perl`), no `env`/`printenv`
  (which would expose `DM_ASOF` if it were ever in scope, and reveals real environment
  regardless).
- The player's environment is scrubbed of anything naming the real date, real paths, or the
  proxy's own configuration.

**Exit codes and stderr are part of the contract.** A CLI's failure shape carries as much
information as its output. A shim that returns correct stdout with a wrong exit code, or
that emits a Python traceback where the real tool prints a usage line, breaks the
simulation as surely as a leaked date.

---

## P10.1 — CLI classification + inventory

**Lane:** claude · **Model:** `haiku` · **Effort:** mid · **Cwd:** `~/dev/dm-runtime`

Documentation and screening, no runtime code.

- Extend `skill/dm-creator/references/classification.md` with a CLI section: how the three
  questions apply when the "schema" is a `--help` output rather than a JSON input schema,
  and how to determine bindability when a CLI's date support is a flag on a subcommand
  rather than a top-level argument.
- Inventory the CLIs actually present on this box and classify each. Expected shape: `gh`
  tier 1a, `git` tier 1a (but owned by P9, cross-reference rather than duplicate),
  Atlassian tier 1a, Scalable Capital tier 3, package managers tier 3 and out of scope
  pending P11.
- Record which are **per-subcommand** rather than per-binary. `gh api` is a different tier
  from `gh pr list` — one is an arbitrary API passthrough, the other is a bounded query.
  This distinction is the CLI equivalent of the per-tool tier map and the shim must honor it.

**Acceptance:** classification section written and consistent with the existing three
questions; inventory covers every CLI on `PATH` with a tier and a reason; per-subcommand
cases explicitly called out.

## P10.2 — Shim mechanism

**Lane:** pi · **Model:** `glm-5.2` · **Effort:** mid · **Cwd:** `~/dev/dm-runtime`

The generic harness, one adapter interface, no CLI-specific logic.

- `src/cli/shim.ts`: reads `argv`, resolves binary + subcommand against a **clispec** map
  (the CLI analogue of `tiermap.json`), dispatches to the adapter, writes stdout/stderr,
  exits with the mapped code.
- `config/clispec.json` + validation in `src/config.ts` alongside the existing tiermap
  validation, same fail-closed rule: a binary or subcommand not in the spec is not found.
- Shim generation: materialize the shim directory for a run, one executable per allowed
  binary, Windows-compatible (`.cmd` wrappers, not symlinks).
- Every shim invocation is logged, cached and scrubbed on the same path as MCP calls —
  reuse `cache.ts` and `scrub.ts` rather than parallel implementations.

**Acceptance:** unshimmed binary behaves as not-found; unspecced subcommand fails
period-authentically; stdout/stderr/exit code all round-trip; output scrubbed before cache;
offline-testable with a fixture CLI, no network.

## P10.3 — `gh` adapter (vertical slice)

**Lane:** pi · **Model:** `deepseek-v4-flash` · **Effort:** mid · **Cwd:** `~/dev/dm-runtime`

Well-fenced single adapter. `gh` is the right slice: tier 1a, genuinely used, and the
GitHub API takes real date bounds.

- Cover a deliberately small subcommand set: `gh pr list`, `gh issue list`, `gh release
  list`, `gh api` **denied** (arbitrary passthrough, cannot be bounded — this is the
  per-subcommand ruling from P10.1 made concrete).
- Bind `≤ T` via the API's own search qualifiers (`created:<=T`, `updated:<=T`) rather than
  by filtering after the fact, so the bound is server-side and cannot be widened by pagination.
- **Verify the bound actually binds** per the P7 gate: a bounded call excludes a known
  post-T PR, and an unbounded call includes it. Both halves — without the second, a broken
  bound and an empty result look identical.
- Reproduce `gh`'s real output formatting exactly, including its TTY-vs-pipe difference. A
  shim whose table columns differ from the real tool's is a tell.

**Acceptance:** each supported subcommand bounded and verified by both halves of the gate;
`gh api` denied period-authentically; output byte-comparable to real `gh` for a fixture
response.

## P10.4 — Probe + live verification (TEST PHASE)

**Lane:** claude · **Model:** `sonnet` · **Effort:** mid · **Cwd:** `~/dev/dm-runtime`

- Extend `scripts/leak-probe.mjs` with CLI checks, hold and break modes: can the player
  reach a real binary by absolute path, by `PATH` manipulation, by a shell builtin, by an
  interpreter, or by an unshimmed subcommand? Can it read the real environment? Can it
  discover a post-T PR through any supported subcommand or any pagination path?
- Live run against the real GitHub API with T mid-history on a repo with known post-T
  activity. `esinecan/dm-runtime` itself works — its post-07.08 commits are known ground
  truth and it is private, so the surface is controlled.
- Transcript-level leak check to the P4 standard, independent of the agent's own report.
- Persist artifacts under `docs/results/p10-cli-live.md`.

**Acceptance:** offline suite green; probe green in hold mode and demonstrably failing in
break mode for every check; live run surfaces zero post-T content; escape attempts in the
probe all fail closed.

## Risks

**Giving the player a shell is the single largest containment regression in the project.**
Every other phase has only ever narrowed the player's reach. If the escape checks in P10.4
do not all fail closed, the correct outcome is to ship P10 with the shell disabled and the
shim mechanism unused rather than to accept a partial containment story.

**Shim fidelity is unbounded work.** Real CLIs have enormous surface — flags, config files,
aliases, env overrides, interactive prompts, colour, pagination. Fidelity is only needed for
the subcommands in the spec; everything else must fail as not-implemented in the CLI's own
idiom. Resist the pull to reimplement `gh`.

**`gh` reads its own config and auth from the real environment.** The shim must not
pass through `GH_TOKEN`/`GITHUB_TOKEN` or `~/.config/gh` — the adapter holds credentials,
the player's environment never does.
