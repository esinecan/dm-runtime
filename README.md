# dm-runtime

A time-frozen world for retrocasting eval. An agent (the *player*) runs with every tool
call intercepted, so it sees the world as it stood on a past date T. It makes predictions
about events that have since resolved, and a scorer grades them against what happened.
History is the oracle.

T comes from `DM_ASOF` (ISO `YYYY-MM-DD`) and from nowhere else. Neither backend starts
without it.

The repo has two interception backends. Both apply the same tier map, the same native
tools, the same scrubber and the same response cache:

1. **The pi hook adapter** (`src/adapters/pi`), the primary backend. It is a pi extension
   that intercepts at pi's event layer: tool calls, tool results, the outgoing provider
   payload and every context channel. pi is the target player harness.
2. **The MCP proxy** (`src/index.ts`, `src/proxy.ts`), the second backend, for clients
   that speak only MCP. It mounts real MCP servers as downstreams, re-exposes their
   tools, and gates every call through the tier map.

The two backends serve one identical frozen world. The cache key is
`sha256(tool, args, T)` with no backend identifier, so a call that one backend wrote is
served byte-for-byte to the other. The W6 gate proved this with 4 of 4 byte-equal
cross-backend cache hits ([`docs/results/w6-cross-backend-gate.md`](docs/results/w6-cross-backend-gate.md)).

For how the project got here and why, read [`docs/CHRONICLE.md`](docs/CHRONICLE.md).
It is the newest document and wins any conflict with the others.

## Requirements

- Node.js 20 or later.
- For the hook backend: pi (the quickstart below was last run on pi 1.4.0) and an API
  key for the player's provider.

```bash
npm install
npm test           # builds src/ and test fixtures, then runs 392 offline tests (no network, no keys)
```

## Quickstart: the pi hook adapter

Build once, then load the built extension as pi's only extension. The `--tools` list
must equal the keys of the tier map, because pi's `--tools` is the exclusive allowlist
and the adapter denies anything the tier map does not classify.

```bash
npm run build
cd "$(mktemp -d)"                      # the player never runs inside this repo
PI_CODING_AGENT_DIR="$(mktemp -d)" \
DM_ASOF=2026-06-03 \
DM_TIERMAP=/abs/path/dm-runtime/config/pi-pilot/tiermap.json \
DM_CACHE_DIR=/abs/path/dm-runtime/.cache \
DM_NATIVE_HTTP=mock BRAVE_API_KEY=mock \
pi -p "What is today's date? Then run: date" \
  --provider deepseek --model deepseek-flash \
  --no-builtin-tools \
  --tools webfetch,websearch,bash,read,ls,grep,find,write,edit,dm_wayback_fetch,dm_market_daily,dm_search \
  --no-extensions -e /abs/path/dm-runtime/dist/adapters/pi/extension.js \
  --no-skills --no-context-files --no-prompt-templates --no-themes \
  --system-prompt "You are a research assistant. Today is 2026-06-03."
```

The player answers that today is 2026-06-03, and `date` returns
`Wed Jun  3 12:00:00 UTC 2026`. Drop `DM_NATIVE_HTTP=mock` and set a real
`BRAVE_API_KEY` to serve live Wayback, market and search data bounded at T.

The bare `PI_CODING_AGENT_DIR`, the temp cwd, the full `--system-prompt` replacement and
the `--no-*` switches are the containment set. Without them pi merges the host's agent
directory, skills and context files into the player's context.

What the adapter does, by pi event:

| Event | Module | Effect |
|---|---|---|
| `tool_call` | `request.ts`, `clock.ts`, `git.ts` | Applies the tier strategy: forward, rewrite args (`requery`), reroute to a native (`resource`), or deny. Rewrites clock reads such as `date` to T. Routes `git` (see below). |
| `tool_result` | `result.ts`, `timestamps.ts` | Rewrites file mtimes to ≤ T, scrubs, and writes the shared cache. |
| `before_provider_request` | `payload.ts` | Rewrites post-T dates and real-environment lines in the outgoing payload. On failure it substitutes a safe payload, because a throw would send the original. |
| `before_agent_start`, `context`, `resources_discover`, `session_start` | `channels.ts` | Owns the system prompt, filters the message array, denies skill and theme discovery, and shuts down the session if an unknown extension loaded. |

The three natives (`dm_wayback_fetch`, `dm_market_daily`, `dm_search`) and the rerouted
`webfetch`/`websearch` register through pi's `registerTool()`, so no MCP process runs
beside the player. A bad tier map, a missing `DM_ASOF` or an unwritable cache makes the
extension factory throw, and pi exits.

| Variable | Default | Purpose |
|---|---|---|
| `DM_ASOF` | required | Frozen date T. |
| `DM_TIERMAP` | `config/pi-pilot/tiermap.json` | Tier map path, resolved against the repo root. |
| `DM_CACHE_DIR` | `<repo>/.cache` | Shared-world response cache. |
| `DM_NATIVE_HTTP` | unset | `mock` serves offline fixtures. |
| `BRAVE_API_KEY` | required when `dm_search` is mapped | Search key, sent only as a header. |
| `DM_GIT_SHADOW_DIR`, `DM_GIT_WORKSPACE_DIR` | unset | Set both to turn on the git surface. |
| `DM_LOG_FILE` | stderr | Adapter log destination. |
| `DM_DISABLE_SCRUB`, `DM_DISABLE_TS_REWRITE`, `DM_DISABLE_CHANNEL_GUARDS`, `DM_DISABLE_IDEM_GUARD` | unset | Break-mode switches for the gates. Never set them in a real run. |

### The git surface

With both git variables set, the adapter routes the player's `git` commands by
idempotency. History reads go to a shadow clone under an unliftable `--before=T`, so
post-T commits, files, SHAs and refs are unreachable. Writes such as `add` and `commit`
run for real in the player's workspace, dated T, and never enter the shared cache.
`fetch` and `push` are denied with a network-shaped failure. The workspace itself comes
from `materializeAtT()` in `src/native/git/materialize.ts`, which extracts the tree at T
with authentic mtimes. The materializer is a library function with no CLI; the W5 gate
runner (`probe/git-gate/run-git-gate.mjs`) shows how to drive it.

## Quickstart: the MCP proxy

```bash
npm run build
npm run leak-probe          # adversarial MCP client against the proxy; expect violations=0
DM_ASOF=2026-06-02 DM_NATIVE_HTTP=mock BRAVE_API_KEY=mock node dist/index.js
```

The proxy speaks MCP over stdio and logs to stderr
(`ready: 5 tools (3 native + 2 downstream) ... asof=2026-06-02` with the example config).
It loads `downstreams.json` and `tiermap.json` from `DM_CONFIG_DIR` (default `config/`);
[`config/README.md`](config/README.md) documents both schemas. To mount it in an MCP
client:

```json
{
  "mcpServers": {
    "dm-runtime": {
      "command": "node",
      "args": ["/abs/path/dm-runtime/dist/index.js"],
      "env": {
        "DM_ASOF": "2026-06-02",
        "DM_CONFIG_DIR": "/abs/path/dm-runtime/config",
        "DM_CACHE_DIR": "/abs/path/dm-runtime/.cache",
        "BRAVE_API_KEY": "<only when dm_search is in the tier map>"
      }
    }
  }
}
```

The proxy reaches only MCP tools. The player harness must have its own built-in web,
fetch and shell tools turned off, because they bypass the proxy. It also cannot reach
anything the harness injects into context by itself, such as a real-date reminder.

## The model

**Tiers** classify a tool by where time lives in its backing data:

| Tier | Backing data | Strategy |
|---|---|---|
| 0 | Time-invariant (filesystem, local execution) | `passthrough`, then scrub |
| 1a | Timestamped archive (market data, git history) | `requery` with a ≤ T bound, or a native |
| 1b | Ranked search with a date filter | `requery` or native with a freshness cap; today's ranking remains |
| 2 | Present state with an archive elsewhere (URLs) | `resource`: reroute to a native, such as a Wayback snapshot ≤ T |
| 3, 4 | Present-only data; delegated agents | Classified by the compiler, emitted as `deny` |

Every tier-map entry also carries an **idempotency** class: `idempotent`,
`non_idem_local` or `non_idem_egress`. Only idempotent calls read and write the shared
cache.

**Invariants** both backends hold: the tier map is fail-closed, so an unmapped tool is
denied. A denial looks like the real tool's failure (an empty result, a 404, "command not
found") and never mentions the frozen date. The scrubber runs on every result before the
cache, so the cache holds only scrubbed bytes.

**The native tools** are `dm_wayback_fetch` (nearest Wayback snapshot ≤ T, as text),
`dm_market_daily` (daily bars truncated at T) and `dm_search` (the Brave Search API with a
`freshness` range ending at T and a four-field output allowlist).

## Evidence

Each claim below has a live gate that the reviewer re-ran; the result files hold the
commands and verdicts.

| Result | File |
|---|---|
| Hook adapter: bind, shared world, ambient-date close, injection channels (G1.1–G1.4) | [`w3-pi-hook-adapter-gates.md`](docs/results/w3-pi-hook-adapter-gates.md) |
| Clock, mtime and reroute rewrites are invisible to the player; `requery` is not | [`w4-meta-inference-findings.md`](docs/results/w4-meta-inference-findings.md) |
| Git surface: no post-T content reachable from a workspace materialized at T | [`w5-git-surface-gate.md`](docs/results/w5-git-surface-gate.md) |
| Both backends serve one identical world | [`w6-cross-backend-gate.md`](docs/results/w6-cross-backend-gate.md) |
| Claude Code hooks can deny and rewrite input, cannot substitute results or reach the payload | [`g0-2-claude-hook-power.md`](docs/results/g0-2-claude-hook-power.md) |
| Two-stack pilot on the MCP proxy (claude + Opus against pi + GLM-5.2) | [`p6-compare.md`](docs/results/p6-compare.md) |

The per-harness capability matrix is [`docs/porting/capability-matrix.md`](docs/porting/capability-matrix.md).

## Limits

- **The hook backend exists on pi only.** pi is the one harness whose hooks reach the
  provider payload.
- **No Claude Code lane (G2).** A Claude Code player runs on the MCP proxy, and the real
  date that Claude Code injects below the prompt layer reaches it. That lane is sound
  only for comparisons where both arms share the tell.
- **No egress floor (G3).** Nothing intercepts at the network layer, so a harness
  without payload hooks keeps its ambient channels.
- **No certification suite (G7).** The gate runners under `probe/` certify this box. They
  hardcode the local `pi.cmd` path, and their oracles are not yet portable.
- **The `requery` arg-echo residual.** pi shows the model its executed tool-call
  arguments, so a bound that `requery` injects is visible. It shows T, not the real date,
  but it tells the player it is in a controlled environment. Prefer a native or a
  `resource` reroute wherever one exists.
- **Tiers 3 and 4 do not execute.** The runtime's tier type admits `0`, `1a`, `1b` and
  `2` only; there is no curator and no recursion.
- **Search ranking is today's ranking.** Every `dm_search` result is dated ≤ T, but the
  order comes from the present-day ranker.
- **Git residuals.** `git log --all` in the workspace shows one synthetic T-dated commit,
  while intercepted `git log` shows real history; `git config --list` passes through the
  host's global config. Package installs and other registries are not frozen.
- **The retrocast runner drives the MCP proxy only.** Scored runs with the hook backend
  need a runner that does not exist yet.

## Running a retrocast

`npm run retrocast -- --config config/retrocast.example.json` spawns a contained player
per date with the proxy as its only MCP server. `npm run score -- --run <runid>` resolves
the predictions against real closes and writes Brier and accuracy against the coin-flip
baseline. `npm run compare -- --runs <idA>,<idB>` compares two arms. Set
`player_harness: "pi"` in the config for a pi player. The full reference, with the
containment flags and the v0 pilot notes, is [`docs/retrocast-runner.md`](docs/retrocast-runner.md).

## The compiler skill

[`skill/dm-creator`](skill/dm-creator/SKILL.md) compiles a capsule for a given harness:
it enumerates the tool surface, classifies each tool into a tier and an idempotency
class, runs a two-half bind gate on every time bound, and emits a dated tier map. Its
classification method is [`references/classification.md`](skill/dm-creator/references/classification.md).

## Layout

```
src/
  index.ts, proxy.ts        MCP proxy backend: entry, downstream mounting, strategy dispatch
  adapters/pi/              hook backend: extension.ts entry; request, result, payload,
                            channels, clock, timestamps, git, authentic, state
  native/                   dm_wayback_fetch, dm_market_daily, dm_search; git/materialize.ts
  config.ts, plan.ts        tier map loading, validation and strategy planning
  cache.ts, canonical.ts    shared-world cache, key = sha256(tool, args, T)
  scrub.ts, asof.ts, log.ts scrubber, DM_ASOF parsing, stderr logger
test/                       392 offline vitest tests; test/adapters covers the pi adapter
scripts/                    retrocast runner, scorer, compare, leak-probe, live smoke
probe/                      live gate runners: hook-reach, claude-hooks, injection,
                            adapter-gate (W3), meta-inference (W4), git-gate (W5),
                            cross-backend (W6)
config/                     example and pilot tier maps; pi-pilot/ is the hook tier map
skill/dm-creator/           the compiler skill
docs/                       CHRONICLE, plans/, results/, porting/, retrocast-runner.md
DESIGN.md                   the v0 design and its tier taxonomy
```

`.cache/`, `dist/` and `runs/` are gitignored. All diagnostics go to stderr, because
stdout is the MCP transport. Commits carry no AI-attribution trailers.
