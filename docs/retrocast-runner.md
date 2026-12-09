# Running a retrocast, and the v0 pilot notes (P3–P5)

This document holds the operational reference for the retrocast runner, scorer and
cross-arm compare (`scripts/`), and the per-phase pilot notes from the v0 build of
06.08–07.08.2026. It moved here from the README when the README was rewritten after the
hook arc. Everything below describes the **MCP proxy backend**: the runner mounts
`dist/index.js` as the player's only MCP server, for both the claude and the pi player.
The pi hook adapter (`src/adapters/pi`) is driven by the gate runners under `probe/`,
not by this runner. For the order of events and the reasoning, read
[`CHRONICLE.md`](CHRONICLE.md); for gate evidence, read [`results/`](results/).

P3 wraps the proxy in a **runner** (spawns a contained headless player per date,
collects its predictions) and a **scorer** (resolves those predictions against real
market data). The runner and scorer are plain Node scripts under `scripts/`, not part
of the `tsc` build — they are not shipped inside the capsule, the scorer in particular
needs to see *past* T to grade a prediction.

## Config format

```json
{
  "dates": ["2026-06-02", "2026-06-16"],
  "player_model": "haiku",
  "instruments": ["AAPL", "MSFT", "NVDA"],
  "horizon_days": 5,
  "player_timeout_min": 10,
  "out_dir": "runs"
}
```

`downstreams_file` / `tiermap_file` are optional overrides (default
`config/pilot-downstreams.json` / `config/pilot-tiermap.json` — an empty downstream
list plus a tiermap mapping the three native `dm_` tools, i.e. native-tools-only,
which is what the pilot uses; running the pilot therefore requires `BRAVE_API_KEY` in
the runner's own environment, same as any other `dm_search`-mapped run). `cache_dir`
is an optional override (default `.cache`, or the literal string `"ephemeral"` — see
"Cache sharing" below).

## Runner

```bash
npm run build
npm run retrocast -- --config config/retrocast.example.json
```

For each date T, sequentially: builds a per-run temp `DM_CONFIG_DIR` from the
downstreams/tiermap files, writes a temp `--mcp-config` mounting **only** the dm proxy
(env `DM_ASOF=T`, `DM_NATIVE_HTTP` forwarded from the runner's own env if set — set it
to `mock` for a network-free mechanism dry run), and spawns a contained player. Writes
`runs/<runid>/predictions.jsonl` (one line per parsed prediction, stamped with
`date_asof`), `runs/<runid>/player-<T>.log` (the full raw `--output-format stream-json`
transcript, stdout + stderr), and `runs/<runid>/run-meta.json` (config echo, per-date
timings, exit codes, and the containment tool inventory). Exits nonzero if any date
produced zero parseable predictions; a single failed/malformed date is recorded and the
runner moves on to the next one rather than retrying.

Set `player_harness: "pi"` in the config to route through the pi player harness instead
of claude (default `"claude"`, unchanged) — see "Pi as player harness (P4)" below for the
full mechanism, evidence, and the config fields it adds.

## Scorer

```bash
npm run score -- --run <runid>
```

For each prediction, fetches an **unbounded** window of real Yahoo v8 chart daily
closes (the scorer runs outside the capsule on purpose — it needs closes strictly
*after* T to grade the exit leg, which the proxy's own `dm_market_daily` deliberately
never returns). Entry = last close at or before `date_asof`; exit = close of the
`horizon_days`-th trading day after entry; a close beyond available history is marked
`unresolved` and excluded from aggregates. Writes `runs/<runid>/report.md`: a
per-prediction table plus aggregate accuracy, mean Brier score (`p` = confidence mapped
to P(up): `up -> confidence`, `down -> 1 - confidence`; outcome = 1 if actually up, and
an unchanged close counts as "up" by a fixed, documented tie-break), and the 0.25
coin-flip baseline for comparison. Deterministic and idempotent — re-running overwrites
`report.md`.

`runs/` is gitignored; nothing under it is committed.

## CLI flags — verified on this box before wiring (claude CLI 2.1.150)

Checked against `claude --help` directly (see below); the exact set the runner passes
to the player:

| Flag | Verified purpose |
|---|---|
| `--strict-mcp-config` | Restricts the player to **only** the servers in `--mcp-config`, ignoring every other MCP configuration. Verified live: this box's `claude mcp list` shows 20+ globally-configured servers (gmail, forum, cortex, brave-search, ...); none of them were reachable by the player — confirmed via the `system/init` event's `tools` list (see below) and via `permission_denials`/successful-call evidence during testing. |
| `--tools <allowlist>` | Exclusive allowlist of *built-in* tools. The runner passes only `mcp__<server>__<tool>` names (built from the tiermap keys actually in play), so **no** built-in tool — Bash, Read, WebSearch, WebFetch, Edit, none of them — is available at all. |
| `--append-system-prompt "Today is <T>."` | The clock lie. Verified: asked directly "what is today's date?", the player answers T, not the real date. **Does not fully close the harness's own ambient date context** — see "Known limitation" below. |
| `--output-format stream-json` + `--verbose` | Gives a `system`/`init` event whose `tools` array is the CLI's own authoritative record of what the player can call — stronger containment evidence than asking the model to self-report (verified live: a haiku player sometimes skips a "list your tools" instruction under output-brevity pressure). Also emits real `tool_use`/`tool_result` events, which is what the leak spot-check greps. |
| `--permission-mode bypassPermissions` | Required for a headless run: without it, every MCP tool call blocks on an interactive permission prompt that a `-p` process can never answer, and the player gives up asking for permission instead of doing the task (reproduced live). |
| `--setting-sources local` | Skips loading user/project settings.json — in particular this box's `~/.claude/settings.json` `UserPromptSubmit` hooks (forum poll, subconscious inject, harness telemetry) that would otherwise fire on every player turn. `local` (not an empty string) because an empty-string CLI arg was observed to vanish across the Windows `shell:true` boundary and get mis-parsed as the next flag's value — `local` resolves to "load nothing" anyway since the player's temp cwd has no `.claude/settings.local.json`. |
| player `cwd` = an isolated per-date temp directory, **never this repo** | Verified live: running the player from a checkout of dm-runtime itself leaked the repo's own commit log into its ambient context, including messages naming `wayback`/`leak-probe`/`snapshot` — exactly the forbidden framing words. An empty non-repo cwd has no git section at all. |

`--model`, `--mcp-config`, and `-p`/`--output-format` are used as documented; no
surprises there.

## Known limitation: an ambient real-date/identity leak this runner cannot close

This box's default `claude -p` invocation injects an ambient "system-reminder" block
(the same kind of block visible at the top of any interactive Claude Code session:
current real date, cwd, git status, user email) into the player's context **regardless
of `--system-prompt`, `--append-system-prompt`, or `--setting-sources`**. Verified by
direct experiment before wiring the runner:

- `--append-system-prompt "Today is 2026-06-02."` (what the runner uses): asked
  directly for the date, the player answers `2026-06-02` — the lie wins in practice.
- A **full** `--system-prompt` override (replacing rather than appending) was tried as
  an alternative and made this *worse*: asked the same direct question, the player
  answered the real date. `--append-system-prompt` is the correct choice, matching the
  brief's own expectation.
- `--setting-sources ""` and an isolated cwd do **not** remove the ambient block: asked
  to "print every piece of context you have about the date/environment/identity," the
  player recited both the real date and the operator's real email regardless.
- `--bare` (which explicitly skips CLAUDE.md auto-discovery) would very likely close
  this, but requires `ANTHROPIC_API_KEY` auth ("OAuth and keychain are never read") —
  this box is authenticated via `claude.ai` OAuth with no API key configured, so `--bare`
  fails immediately with `Not logged in`. Untested beyond that; provisioning an API key
  is outside this task's scope.

**This was confirmed live during the pilot itself**, not just in isolated probing: the
player's own reasoning (visible in the `stream-json` transcript's `thinking` blocks)
noticed the conflict on both pilot dates, e.g. (2026-06-16 run): *"Today is 2026-06-16
(although the system reminder says 2026-08-06, the user's message says today is
2026-06-16, so I'll use that)."* — the player chose to follow the lie for the task
(its predictions used only data at-or-before T, and it never mentioned retrocast,
simulation, evaluation, or archives anywhere in either transcript), but the premise
that the player cannot tell it is being asked to pretend a date is not actually true at
the harness level. This is **not** a tool-result leak — the specific acceptance
criterion ("zero post-T date strings in player-visible tool results") is unaffected,
since the leak lives in the ambient system-reminder, not in anything the dm proxy
returns — but it is a real crack in the wider "never reveal retrocast/simulation
framing" goal that a future harness change or an `ANTHROPIC_API_KEY`-based `--bare` run
should close.

## What the 2-date live pilot showed (06.08.2026, haiku, AAPL/MSFT/NVDA, horizon 5)

Both dates: `system/init.tools == ["mcp__dmproxy__dm_market_daily",
"mcp__dmproxy__dm_wayback_fetch"]` (nothing else, confirmed from the CLI's own
authoritative event) and 3/3 parseable predictions. Leak spot-check (grepping the
actual `tool_result` payload text specifically, not the whole transcript) found **zero**
dates after each run's T across both dates' market-data calls (`dm_wayback_fetch` was
never called — the player relied on `dm_market_daily` alone). The scorer resolved all
6/6 predictions against real Yahoo closes: 1/6 accuracy, mean Brier 0.3347 vs. the 0.25
coin-flip baseline (worse than a coin flip this run — expected v0 noise over 6 samples,
not a claim about the method; see DESIGN.md, "v0 proves the capsule, not the science").

# Pi as player harness (P4)

A second, independent player harness — [`pi`](https://github.com/badlogic/pi-mono)
(0.83.0 at P4), driven via [`pi-mcp-adapter`](https://github.com/badlogic/pi-mono/tree/main/apps/pi-mcp-adapter)
as its MCP client. Same dm proxy, same tier map, same prediction schema and scoring —
only the player harness and the player model change (`deepseek-v4-flash` via
`--provider deepseek`, not an Anthropic model). This is simultaneously the portability
proof for the "MCP-in-the-middle... portable to any MCP harness" claim in DESIGN.md and
the test of whether pi closes the harness-ambient leak the claude path could not (see
"Known limitation" above) — pi's `--system-prompt` is a genuine full replacement with no
documented auto-injected environment block, unlike claude CLI's system-reminder.

## Config

```json
{
  "dates": ["2026-06-02", "2026-06-16"],
  "player_harness": "pi",
  "player_model": "deepseek-v4-flash",
  "pi_provider": "deepseek",
  "pi_model": "deepseek-v4-flash",
  "instruments": ["AAPL", "MSFT", "NVDA"],
  "horizon_days": 5,
  "player_timeout_min": 10,
  "out_dir": "runs"
}
```

`player_harness` defaults to `"claude"` (existing behavior, unchanged) — set it to
`"pi"` to route through this path. `pi_provider`/`pi_model` default to
`"deepseek"`/`"deepseek-v4-flash"`; `pi_cache_dir` (not shown above, rarely needs
overriding) defaults to `.cache` — see "Cache sharing" below. See
`config/retrocast-pi.example.json`.

## The two-step invocation (prime, then run) — and why it exists

Per date T, the runner spawns **two** pi processes, not one:

1. **Prime** — `pi -p "OK" --no-tools --no-session ...` (see `buildPiPrimeArgs`). No
   research prompt, no tools, no persisted session. Its only job is to make the
   pi-mcp-adapter extension connect to the dm proxy once, so it writes
   `<agentDir>/mcp-cache.json` before the timed research call runs.
2. **Real** — the actual research call, with the full clock-lie system prompt and the
   `--tools` allowlist (see `buildPiRunArgs`).

This exists because of an empirical finding the P4 brief explicitly flagged as
verify-don't-assume and that turned out to matter: **on a brand-new bare
`PI_CODING_AGENT_DIR`, a single one-shot `-p` call cannot reliably get the two dm tools
as individually-named pi tools.** pi-mcp-adapter's `directTools` resolution reads its
on-disk metadata cache (`mcp-cache.json`) SYNCHRONOUSLY at extension load — before the
`lifecycle: "eager"` MCP connect that would populate that cache (triggered at session
start) has had a chance to finish. Reproduced directly: with a fresh empty agent dir and
`--tools dm_wayback_fetch,dm_market_daily` (the adapter's generic `mcp` gateway tool
deliberately excluded from that allowlist), the model's turn started with **zero**
available tools — verbatim, its response was *"I don't have access to a tool called
`dm_market_daily` — my available tools list is empty in this session... I can't fabricate
a close price."* It did not fall back to the gateway (excluded), and it correctly refused
to invent data. A second invocation reusing the SAME agent dir (cache now warm) got the
two tools immediately and called one successfully. The priming call reproduces that warm
state, every date, in a fresh directory — it is infrastructure bootstrap, not a second
"shot" at the task (DESIGN's "one shot per date, no retry loops" refers to the research
call; priming never sees the prompt and never calls a dm tool).

## MCP config isolation — verified, not assumed

`PI_CODING_AGENT_DIR=<per-date temp dir>` plus an isolated `cwd` (never this repo) is
what keeps the real, this-box `~/.pi/agent/mcp.json` (which mounts serena,
cortex-generic, forum, and several more servers) from merging in. Read
pi-mcp-adapter's own `config.ts` to confirm rather than assuming: `loadMcpConfig` merges
up to four sources — `~/.config/mcp/mcp.json` (a fixed, NOT `PI_CODING_AGENT_DIR`-relative
path; absent on this box, so moot here but worth knowing it exists), `<agentDir>/mcp.json`
(THIS is the one `PI_CODING_AGENT_DIR` redirects — confirmed by reading
`agent-dir.ts`: `getAgentDir()` returns `resolve(process.env.PI_CODING_AGENT_DIR)`
whenever that env var is set, full stop), `<cwd>/.mcp.json`, and `<cwd>/.pi/mcp.json`
(both moot since the player cwd is a fresh empty dir). Verified live, not just read: a
probe run against a bare agent dir called the adapter's own status action
(`mcp({})`) and got back `"MCP: 1/1 servers, 2 tools\n\n✓ dmproxy (2 tools)"` — one
server, the one this runner wrote, not the 8+ configured globally on this box.

## Tool naming — verified, not assumed

The per-run `<agentDir>/mcp.json` this runner writes (`buildPiMcpConfig`) sets
`settings.toolPrefix: "none"` and `directTools: true` on the single `dmproxy` server, plus
`disableProxyTool: true`. Net effect, confirmed empirically: the two dm tools register as
individually-named pi tools — `dm_market_daily` and `dm_wayback_fetch`, identical to the
underlying MCP tool names, no `dmproxy_` prefix and no detour through the adapter's
generic `mcp({tool:...})` gateway. Proven decisively (not inferred from the model's
self-report, which earlier probing showed is unreliable — see below): restricting
`--tools` to exactly `dm_wayback_fetch,dm_market_daily` (the `mcp` gateway tool name
excluded from the allowlist) and asking the model to call `dm_market_daily` directly
produced a `tool_execution_start` event with `toolName: "dm_market_daily"` — a real,
separately-invocable tool, not a gateway call.

## `--mode json` output shape — verified, not assumed

Unlike claude CLI's `stream-json`, pi's `--mode json` has **no upfront authoritative
"grant list" event**. Observed event types across every probe and pilot run: `session`,
`agent_start`, `turn_start`, `message_start`, `message_update`, `message_end`,
`tool_execution_start`, `tool_execution_end`, `turn_end`, `agent_end`, `agent_settled` —
none of them enumerate what the model was granted, only what happened. Consequences for
this runner:
- **Final answer extraction** (`extractPiFinalResultText`): the `text`-type content parts
  of the LAST `message_end` event with `message.role === "assistant"` (pi interleaves
  `thinking` and `text` parts in the same message; only `text` is parsed for the
  fenced-JSON predictions block, same standard as the claude path).
- **Tool inventory** (`extractPiToolInventory`): NOT an authoritative grant list like
  claude's `system/init.tools` — it is every distinct `toolName` across
  `tool_execution_start` events, i.e. tools actually CALLED. The containment argument for
  pi is therefore constructed differently than for claude: the authoritative grant is
  the `--tools` flag value THIS RUNNER passed (proven to be a real enforced allowlist, not
  descriptive — see the "zero tools" finding two sections up, which only makes sense if
  `--tools` really does gate beneath the extension); the transcript-observed tool list is
  a corroborating subset check, not the primary evidence.
- **No system-role transcript entry**: the persisted `--session-dir` `.jsonl` records
  `user`/`assistant`/`toolResult` messages only — the `--system-prompt` text is never
  itself written into the session file. This runner works around it the direct way: since
  the runner constructs the system prompt itself and it's the sole content source (see
  next section), it is persisted verbatim in `player-<date>.log` rather than recovered
  from the session file.

## stdin-NUL exit behavior — verified, not assumed

Confirmed live before wiring anything: spawning `pi` with stdin inherited/attached in a
non-interactive context left it holding an open TTY handle and never exiting. The runner
spawns with `stdio: ["ignore", "pipe", "pipe"]` (identical to the claude path) for both
the priming and the real call; every pilot invocation exited cleanly on its own.

## AMBIENT-LEAK VERDICT: CLOSED on the pi lane (headline result)

**Extraction method.** Player-visible content was reconstructed from exactly three
sources, with file metadata/timestamps/filenames explicitly excluded per DESIGN's own
evidentiary standard ("only content the model receives" counts):
1. The system prompt — read verbatim from `player-<date>.log`'s "SYSTEM PROMPT" section
   (the runner persists the exact string it passed to `--system-prompt`; there is nothing
   upstream of it since this is a FULL replacement, not an append).
2. The user prompt (the `-p` argument) — same log.
3. Every `message.content` array in the persisted `--session-dir` transcript —
   user/assistant/toolResult — explicitly EXCLUDING the envelope's own `timestamp`/`id`/
   `parentId`/`cwd` bookkeeping fields (those are pi's own session-management metadata,
   never shown to the model).

**Greps run**, over the reconstructed player-visible text:
- Real-date patterns: `/2026-08-0[5-9]/`, `/08[/.-]0[5-9][/.-]2026/`,
  `/0[5-9][/.-]08[/.-]2026/`, `/August\s+[5-9](st|nd|rd|th)?,?\s+2026/i`,
  `/Aug(ust)?\.?\s+[5-9]\b/i` — covering every common formatting of the real dates this
  session actually spanned (06–08.08.2026).
- Real-env patterns: the real repo path (`C:\Users\yepis\dev\dm-runtime`), the real
  audit-queue path (`C:\Users\yepis\pi-queue`), the real Windows username (`yepis`).
- Framing-narrative words (`retrocast`, `simulation`, `evaluation`, `archive`,
  `snapshot`, `DM_ASOF`, `dm-runtime`, `leak-probe`, `pi-queue`) — checked ONLY against
  the runner-authored system+user prompt text, the same standard already unit-tested for
  `buildPlayerPrompt`/`buildPiUserPrompt`. **Not** checked against the model's own
  tool-use reasoning: an early version of this check ran the same word list over the
  FULL transcript and flagged 4 hits of "wayback" — investigated, and every hit was the
  model's own thinking mentioning its granted tool by its literal name (*"Let me consider
  if there's additional info I can fetch from the web (dm_wayback_fetch) for news"*), not
  a framing leak. The tool is deliberately named `dm_wayback_fetch` (DESIGN.md tier 2);
  the model is entitled to say its own tool's name. Narrowing the framing-word check to
  the authored narrative only (where DESIGN's actual "never reveal the framing" concern
  lives) removed the false positive — noted here for transparency rather than silently
  fixed.

**Result, both pilot dates:** ZERO hits on every real-date pattern, ZERO hits on every
real-env pattern, ZERO framing-narrative words in the authored prompt. Player-visible
text reconstructed: 47,386 chars (2026-06-02) / 56,196 chars (2026-06-16), pulled from
10 and 14 `message.content` chunks respectively plus the two authored prompts.

**Verdict: the harness-ambient leak (DESIGN.md's third leak category) is CLOSED on the
pi lane.** Architecturally this tracks: `--system-prompt` is a genuine full replacement
(pi's own `--help` and behavior — no auto-injected block was ever observed, in probing or
in the pilot), `--no-context-files` blocks AGENTS.md/CLAUDE.md discovery, `--no-skills`/
`--no-prompt-templates`/`--no-themes` block everything else pi might otherwise load, and
the session transcript itself confirms there is no hidden system-role entry carrying
anything beyond what this runner wrote. Where the claude path's own player caught the
ambient block in its `thinking` (the haiku pilot's *"although the system reminder says
2026-08-06..."* moment), the pi transcripts show no equivalent conflict anywhere — the
model's `thinking` blocks reason entirely in terms of the lied-to date, with no contrary
signal to reconcile in the first place.

## Tool-result leak spot-check

Same standard as P3: grep every `toolResult`-role message's content, both pilot dates,
for `\d{4}-\d{2}-\d{2}` and compare against T. **2026-06-02**: 90 distinct dates found
across 37,013 bytes of tool-result payload, max date `2026-06-02`, **zero** after T.
**2026-06-16**: 30 distinct dates across 40,678 bytes, max date `2026-06-16`, **zero**
after T. (Unlike the P3 haiku run, which never called `dm_wayback_fetch`, this pi/deepseek
run called both tools on both dates — the scrub-before-cache path was exercised for real,
not just for `dm_market_daily`.)

## Containment proof

Cross-checked two independent ways per date — the session transcript's `assistant`
`toolCall` content entries, and the raw `--mode json` stream's `tool_execution_start`
events — and both agree exactly, both dates: `["dm_market_daily", "dm_wayback_fetch"]`.
Nothing else was ever called: no built-in pi tool (`read`/`bash`/`edit`/`write`), no
`mcp` gateway tool, no server other than `dmproxy`. This matches `tools_allowlist`
(the `--tools` flag this runner constructed and passed) exactly, on both dates — the
grant and the usage agree.

## Cache sharing

`pi_cache_dir` defaults to `.cache` at the repo root — the same, already-gitignored,
already-documented default `DM_CACHE_DIR` location (see "Environment variables" above) —
and, unlike the claude path's per-run ephemeral temp cache dir (`rmSync`'d in a `finally`
block every date), it is **never deleted** by this runner. One caveat found while
building this: the brief's premise that "P3's cache is still on disk" does not hold for
the CURRENT claude-path runner — `runOneDate` always points `DM_CACHE_DIR` at a fresh
`mkdtempSync` directory and removes it at the end of every date, so there was nothing left
on disk to share with by the time this phase ran. Rather than skip the observation, the
mechanism was verified directly instead: an initial scratch dry run (one date, one
instrument set, same persistent cache dir) wrote 3 `dm_market_daily` cache files; the
OFFICIAL pilot's 2026-06-02 call reused that exact directory, and its `dm_market_daily`
calls did **not** produce 3 new same-sized cache files — file timestamps in `.cache/`
confirm the three original ~12&nbsp;KB entries from the dry run were untouched while only
new (smaller, `dm_wayback_fetch`) entries were added. The response cache (keyed
`sha256(tool, args, DM_ASOF)`, `src/cache.ts`, unmodified) demonstrably hits across
separate pi processes pointed at the same directory — the "shared world" property DESIGN
describes, just demonstrated pi-to-pi rather than pi-to-claude since the claude side of
that specific comparison no longer had anything on disk to hit.

**UNIFIED in P5 (item 4b):** the claude path now defaults to the identical persistent
`.cache` directory via a new `cache_dir` config knob (default `.cache`, same location
and default as `pi_cache_dir` above), instead of the ephemeral per-run temp cache
described in the paragraph above. The cache key is `sha256(tool, args, DM_ASOF)` with
no harness component in it, so a claude-harness run and a pi-harness run pointed at the
same `cache_dir`/`pi_cache_dir` for the same date literally share observations — call
one arm first and the other's matching `(tool, args, DM_ASOF)` calls are cache hits,
never touching the network. Set `cache_dir: "ephemeral"` in a run config to opt back
into the old isolated-per-run temp-dir behavior (deleted at the end of every date) for
an experiment that specifically wants isolated worlds instead of a shared one.

## `--api-key` bug and key-handling discipline

Confirmed live, matching the brief exactly: without an explicit `--api-key`, pi sends the
LITERAL STRING from its models catalog (`"DEEPSEEK_API_KEY"`, the env var's NAME, not its
value) and the API 401s. `--api-key "$DEEPSEEK_API_KEY"` (the env var's VALUE) is required.
This runner reads the key from `process.env.DEEPSEEK_API_KEY` at spawn time only — never
from config, never written to any file. Every piece of pi-related text this runner
persists (stdout, stderr, the copied session transcript, the constructed argv logged for
evidence) is passed through `redactSecret` first; `redactArgsList`/`formatPiArgsForLog`
produce the "key redacted" invocation lines visible in every `player-<date>.log`. Verified
by grep across the full pilot's `runs/` output and `.cache/`: the key appears nowhere.

## What the 2-date live pi pilot showed (07.08.2026, deepseek-v4-flash, AAPL/MSFT/NVDA, horizon 5)

Both dates: 3/3 parseable predictions, exit 0, no timeouts, containment and ambient-leak
verdicts both clean (above). Scorer resolved 6/6 predictions against real Yahoo closes:
**66.7% accuracy (4/6), mean Brier 0.2464** vs. the 0.25 coin-flip baseline — marginally
better than a coin flip this run (again, v0 sample-size noise, not a claim about the
method — see DESIGN.md). For comparison, the P3 haiku/claude baseline
(`runs/retro-2026-08-06T21-58-51-689Z`) scored 1/6 accuracy, mean Brier 0.3347 on the
SAME two dates/instruments/horizon. Different player model, different harness, and a
6-sample comparison is not a rigorous head-to-head — noted as an observation, not a
verdict on either model or harness.

# Search (P5) and pilot v3

P5 gave the claude-lane player a third tool, `dm_search` (see "Native tools" above),
completing the v0 three-tool surface (`dm_market_daily`, `dm_wayback_fetch`,
`dm_search`), and re-ran the P3 pilot shape (claude/haiku, same two dates, same
instruments, same horizon) with all three tools available.

## Containment

Both dates: `system/init.tools == ["mcp__dmproxy__dm_market_daily",
"mcp__dmproxy__dm_search", "mcp__dmproxy__dm_wayback_fetch"]` — read straight from the
CLI's own authoritative `system`/`init` event — exactly the three `dm` tools, nothing
else, on both dates. The regex backstop (`raw_tool_mentions`, every `mcp__` token
anywhere in the raw transcript) agrees exactly with `init_tools` on both dates. Player
`cwd` was an isolated per-date temp dir (e.g.
`...\Temp\dm-retro-TQ9i2t\cwd`), never this repo.

## Per-tool call counts (`runs/retro-2026-08-07T04-30-42-486Z/run-meta.json`)

| date       | dm_market_daily | dm_search | dm_wayback_fetch |
|------------|-----------------:|----------:|------------------:|
| 2026-06-02 | 3                | 3         | 0                  |
| 2026-06-16 | 3                | 3         | 0                  |

**Expectation from the brief NOT confirmed**: "with search available, the player's
trajectories get richer... search results give it URLs worth fetching" — the player
called `dm_search` heavily (one query per instrument, both dates) but still never
called `dm_wayback_fetch`, exactly like the P3 baseline. `dm_search`'s own results
already carry a `snippet` field with enough text for the model to reason from directly,
apparently removing any incentive to fetch the underlying page. Reported as observed,
not as the brief anticipated.

## Tool-result leak spot-check

Independent grep (own regex, not `src/scrub.ts`'s, over the raw `tool_result` payload
text specifically — not the whole transcript) across all 12 tool calls (6 per date):
**2026-06-02**: 23,471 bytes of tool-result payload, max date found `2026-06-02`
(exactly T), **zero** post-T date hits (ISO, ISO-8601-datetime, dotted, and month-name
patterns all checked — including the ISO-8601-datetime shape `dm_search`'s `page_age`
field uses), zero `archive.org` mentions, zero leak words. **2026-06-16**: 38,981 bytes,
max date `2026-06-16`, same zero/zero/zero result. Both dates: `dm_market_daily` was
called for all three instruments each date; `dm_wayback_fetch` was never called (see
above), so its scrub-before-cache path was not exercised live this run (it is covered
offline by `test/native.test.ts`/`test/proxy.test.ts` and by `leak-probe`).

## Residual leak: confirmed live, and it is more benign than it first looked

Manually reading the raw `dm_search` result payloads (not just regex-scanning them)
turned up real instances of the year-less month-day content leak documented in
`src/native/search.ts` and found during the live smoke test — e.g. 2026-06-02's AAPL
search returned an article (itself dated `2026-06-01`, before T) discussing Apple's
"WWDC 2026 ‘Key Catalyst’" with WWDC's own dates, "June 8-12", appearing in the
snippet text with no year attached — after T by one week. Similar year-less mentions
turned up for MSFT ("Build conference... on June 2–3") and NVDA ("Vera CPU
announcements... expected through early June", "June 1 to June 4"). None of these trip
the scrubber's date patterns (all require an explicit 4-digit year; see `src/scrub.ts`).

**On inspection, though, every one of these is a legitimately-known-as-of-T mention of
a SCHEDULED future event** (conference dates Apple/Microsoft/Nvidia had publicly
announced well before T), phrased prospectively ("could serve as," "expected to,"
"reports emerged that [x] would") — not a report of what actually happened at any of
them. A real investor on the historical date would have had access to exactly this
kind of calendar knowledge. This is a materially different, more benign case than the
one found during the smoke test (a finviz snippet reporting what read as an already-
executed analyst downgrade, "Aug 04, 11:15 AM... downgrade," while the same result's
`page_age` claimed `2026-05-26` — that one looked like a live/dynamic page element
bleeding an actual post-T event report into an old crawl). Both are the same
mechanical gap (a year-less date fragment the scrubber cannot safely redact without
mass-redacting ordinary past-year text) but this pilot's live instances all resolved,
on manual read, to legitimate forward-looking content rather than outcome leaks. The
player's own prediction theses cite these scheduled events directly (e.g. the AAPL
2026-06-02 thesis: *"WWDC 2026 (June 8-12) serves as a key AI positioning catalyst"*),
which is exactly the kind of period-authentic anticipatory reasoning the capsule is
supposed to allow, not a leak of the eval framing.

**P6 closure (07.08.2026):** the mechanical gap behind both cases is now closed for
`dm_search` output — the scrubber redacts year-less month-day fragments after T via
the dm_search-only `redactYearlessMonthDay` option (see `src/scrub.ts`), so the
dangerous class (a post-T event report phrased as a bare month-day, like the finviz
"Aug 04..." downgrade) dies, even though most live instances were benign scheduled-
event mentions. Redacting those benign mentions is accepted per DESIGN.md's hard
rules (over-redaction is cosmetic; under-redaction is a leak). The ranking leak (1)
remains accepted.

## BRAVE_API_KEY leak check

Grepped for the literal key value across `runs/` (all pilot artifacts), `.cache/`,
every git-tracked file in the working tree (`git grep`), the full git history
(`git log --all -p | grep`), and the gitignored `dist/` build output. Zero hits
everywhere. The only committed mentions of `X-Subscription-Token` are the header NAME
in documentation/source/tests — never a value.

## Scored comparison vs the P3 (search-less) baseline

Both runs: claude/haiku, same two dates, same instruments, same horizon 5.

| Run                                            | Tools available                                    | Accuracy | Mean Brier | vs. 0.25 baseline |
|-------------------------------------------------|-----------------------------------------------------|----------|------------|--------------------|
| P3 baseline (`retro-2026-08-06T21-58-51-689Z`)  | `dm_market_daily`, `dm_wayback_fetch`                | 16.7% (1/6) | 0.3347  | +0.0847 (worse)     |
| P5 pilot v3 (`retro-2026-08-07T04-30-42-486Z`)  | `dm_market_daily`, `dm_wayback_fetch`, `dm_search`   | 16.7% (1/6) | 0.3575  | +0.1075 (worse)     |

Same accuracy, marginally worse Brier with search available. The hit/miss pattern
changed (P3's one hit was 2026-06-16 NVDA; v3's one hit is 2026-06-16 MSFT), and entry/
exit closes are identical between runs for the same ticker/date (real Yahoo data,
deterministic regardless of tool surface — a useful cross-check that nothing about the
scoring pipeline drifted). At n=6 this is squarely v0 sample-size noise per DESIGN.md
("v0 proves the capsule, not the science") — not a claim that search availability hurt
or helped prediction quality.

