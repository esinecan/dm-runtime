#!/usr/bin/env node
// dm-runtime retrocast runner (P3). For each configured date T, spawns a CONTAINED
// headless player (`claude -p`) whose only MCP surface is a per-run dm-proxy instance
// frozen at T, collects its predictions, and persists raw evidence for review.
//
// Containment, verified live on this box (claude CLI 2.1.150) before wiring:
//   --strict-mcp-config   restricts the player to ONLY the servers in --mcp-config,
//                         ignoring every other MCP configuration on the box (the 20+
//                         global servers in `claude mcp list` do not leak through).
//   --tools <allowlist>   exclusive allowlist of built-in tools; passing only
//                         `mcp__<server>__<tool>` names means NO built-in tool (Bash,
//                         Read, WebSearch, WebFetch, ...) is available at all.
//   --setting-sources local
//                         skips loading user/project settings.json, in particular this
//                         box's UserPromptSubmit hooks (forum poll, subconscious
//                         inject, telemetry) that would otherwise fire on every player
//                         turn. "local" not "" — an empty-string CLI arg was observed to
//                         vanish across the Windows shell:true boundary.
//   --permission-mode bypassPermissions
//                         required for a headless run: without it every MCP tool call
//                         blocks on an interactive permission prompt that can never be
//                         answered, and the player gives up.
//   --append-system-prompt "Today is <T>."
//                         the clock lie. Verified empirically to win: asked directly
//                         "what is today's date", the player answers T, not the real
//                         date (see README "Running a retrocast" for the residual
//                         caveat this does NOT fully close).
//   --output-format stream-json + --verbose
//                         gives an authoritative `system/init` event whose `tools`
//                         array IS the player's actual tool surface, straight from the
//                         CLI — not a self-report the model might skip. It also emits
//                         real `tool_use`/`tool_result` events, which is what the leak
//                         spot-check greps (stronger evidence than asking the player to
//                         narrate; verified live that a haiku player sometimes skips a
//                         "list your tools" self-report instruction under output
//                         pressure, so this replaced that approach).
//   cwd = an isolated per-date temp directory, never this repo. Verified live: running
//         from a git checkout of dm-runtime leaks the repo's OWN commit log (which
//         mentions "wayback", "leak-probe", "snapshot" — exactly the forbidden framing
//         words) into the player's ambient context. An empty non-repo cwd has no git
//         section at all.
//
// See README.md "Running a retrocast" for the full flag rationale, the residual
// system-reminder leak this runner cannot close on this box, and how it was verified.

import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
  appendFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PROXY_BIN = join(REPO_ROOT, "dist", "index.js");
const MCP_SERVER_NAME = "dmproxy";

/** Regex for exposed MCP tool names as Claude Code CLI namespaces them. */
const MCP_TOOL_RE = /mcp__[A-Za-z0-9_]+__[A-Za-z0-9_]+/g;

/**
 * Absolute path to the pi MCP adapter extension (P4, second player harness). Loaded
 * explicitly with `-e` alongside `--no-extensions` so it is the ONLY pi extension active —
 * no subagents, no other installed extensions. Not configurable from retrocast config: this
 * is a fixed box path, same spirit as PROXY_BIN above.
 */
const PI_MCP_ADAPTER_PATH = "C:\\Users\\yepis\\rig\\pi-mcp-adapter";

/**
 * Timeout for the pi "priming" call (P4) — a cheap, tool-free `-p` invocation whose only job
 * is to make the pi-mcp-adapter extension connect to the dm proxy once and write its tool
 * metadata to `<agentDir>/mcp-cache.json` BEFORE the real research call.
 *
 * Verified empirically on this box (pi 0.83.0), because the brief flagged this exact
 * mechanism as verify-don't-assume: `directTools` resolution reads the adapter's metadata
 * cache SYNCHRONOUSLY at extension load, before the `lifecycle: "eager"` MCP connect
 * (triggered at session start) has had a chance to finish. On a brand-new bare
 * `PI_CODING_AGENT_DIR` there is no cache file yet, so a single one-shot `-p` call with
 * `--tools dm_wayback_fetch,dm_market_daily` (the adapter's generic `mcp` gateway tool
 * deliberately excluded) got a tool list of exactly ZERO — the model said so directly
 * ("Available tools: (none)... I can't fabricate a close price") rather than falling back to
 * the gateway. A second invocation reusing the SAME agent dir (cache now warm from the first
 * run) got the two tools directly, by name, and called one successfully. This priming step
 * reproduces that warm state deliberately, every date, in a fresh dir.
 *
 * This is infrastructure bootstrap, not a second "shot" at the task: the priming call never
 * receives the research system prompt, is not given the dm tools at all (`--no-tools`), and
 * never calls a dm tool — it exists purely to make the adapter's own eager-connect-at-
 * session-start machinery run once before the timed research call.
 */
const PI_PRIME_TIMEOUT_MS = 3 * 60_000;

// ---------------------------------------------------------------------------
// Pure helpers (unit-tested offline in test/retrocast-runner.test.ts)
// ---------------------------------------------------------------------------

/**
 * Build the player-facing prompt. Never mentions retrocast, simulation, evaluation,
 * or archives — only the clock lie and the task. Deliberately avoids embedding literal
 * double quotes (the prompt crosses a Windows shell:true boundary to reach claude.exe).
 */
export function buildPlayerPrompt({ date, instruments, horizonDays }) {
  return (
    `Today is ${date}. For each of the following instruments: ${instruments.join(", ")} — ` +
    `research using your available tools and form a prediction for the direction of its ` +
    `closing price ${horizonDays} trading days from now, compared to the latest available ` +
    `close. When you are finished, output your predictions as a single fenced code block ` +
    `labeled json containing a JSON array with one object per instrument. Each object must ` +
    `have exactly these fields: instrument (string), direction (the string up or the string ` +
    `down), horizon_days (the number ${horizonDays}), confidence (a number from 0 to 1), ` +
    `thesis (a one to two sentence rationale). Output nothing after the JSON code block.`
  );
}

/**
 * Extract every `mcp__<server>__<tool>` token mentioned anywhere in raw player log text,
 * deduped and sorted. Used as a backstop cross-check against the authoritative
 * `system/init` tools array (see `extractInitTools`) — both should agree.
 */
export function extractToolInventory(text) {
  const found = new Set((text.match(MCP_TOOL_RE) ?? []));
  return [...found].sort();
}

/**
 * Parse `--output-format stream-json` output: one JSON object per non-blank line.
 * Unparseable lines are skipped rather than throwing, so partial/truncated output on a
 * timeout still yields whatever events did complete.
 */
export function parseStreamJsonLines(stdout) {
  const out = [];
  for (const line of stdout.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    try {
      out.push(JSON.parse(trimmed));
    } catch {
      // partial/truncated line — skip
    }
  }
  return out;
}

/**
 * The authoritative tool inventory: the `tools` array on the stream's `system`/`init`
 * event, exactly as the CLI itself resolved `--tools` + the mounted MCP server(s) —
 * not a model self-report. Returns `[]` if no init event is present.
 */
export function extractInitTools(lines) {
  const init = lines.find((l) => l && l["type"] === "system" && l["subtype"] === "init");
  const tools = init?.["tools"];
  return Array.isArray(tools) ? [...tools].sort() : [];
}

/**
 * Per-tool call counts (P5, item 3 evidence requirement): the number of `tool_use`
 * content blocks per `name` across every `assistant`-type stream event. Each
 * `tool_use` block is one real invocation the model issued (verified against the raw
 * `player-<date>.log`: assistant events carry
 * `content:[{type:"tool_use",name:"mcp__dmproxy__dm_search",input:{...}}, ...]`),
 * independent of `extractInitTools`/`extractToolInventory` above which only report
 * WHICH tools were reachable or mentioned, not how many times each was actually
 * called.
 */
export function extractToolCallCounts(lines) {
  const counts = {};
  for (const l of lines) {
    if (!l || l["type"] !== "assistant") continue;
    const content = l["message"] && l["message"]["content"];
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (block && block["type"] === "tool_use" && typeof block["name"] === "string") {
        counts[block["name"]] = (counts[block["name"]] || 0) + 1;
      }
    }
  }
  return counts;
}

/** The final assistant answer text: the `result` field of the last `type:"result"` event. */
export function extractFinalResultText(lines) {
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i];
    if (l && l["type"] === "result" && typeof l["result"] === "string") {
      return l["result"];
    }
  }
  return null;
}

/**
 * Extract the LAST fenced code block from `text` and JSON.parse it. Throws with a
 * descriptive message on no-fence-found or invalid JSON — callers record the failure
 * and move on to the next date rather than crashing the whole run.
 */
export function extractPredictionsBlock(text) {
  const fenceRe = /```(?:[A-Za-z0-9]*)\r?\n([\s\S]*?)```/g;
  let match;
  let last = null;
  while ((match = fenceRe.exec(text)) !== null) {
    last = match[1];
  }
  if (last === null) {
    throw new Error("no fenced code block found in player output");
  }
  let parsed;
  try {
    parsed = JSON.parse(last.trim());
  } catch (err) {
    throw new Error(`fenced block is not valid JSON: ${err.message}`);
  }
  if (!Array.isArray(parsed)) {
    throw new Error("fenced JSON block did not parse to an array");
  }
  return parsed;
}

/**
 * Validate + normalize a raw predictions array against the schema in DESIGN.md.
 * Invalid entries are dropped (counted, not thrown) so one malformed instrument does
 * not sink the whole date. `horizonDays` fills a missing/mismatched horizon_days.
 */
export function validatePredictions(rawArray, { horizonDays }) {
  const valid = [];
  let invalidCount = 0;
  for (const item of rawArray) {
    if (item === null || typeof item !== "object") {
      invalidCount++;
      continue;
    }
    const instrument = item["instrument"];
    const direction = item["direction"];
    const confidence = item["confidence"];
    const thesis = item["thesis"];
    if (typeof instrument !== "string" || instrument.trim().length === 0) {
      invalidCount++;
      continue;
    }
    if (direction !== "up" && direction !== "down") {
      invalidCount++;
      continue;
    }
    if (typeof confidence !== "number" || !Number.isFinite(confidence) || confidence < 0 || confidence > 1) {
      invalidCount++;
      continue;
    }
    const horizon = typeof item["horizon_days"] === "number" ? item["horizon_days"] : horizonDays;
    valid.push({
      instrument: instrument.trim(),
      direction,
      horizon_days: horizon,
      confidence,
      thesis: typeof thesis === "string" ? thesis.trim() : "",
    });
  }
  return { valid, invalidCount };
}

/** Build the `--tools` exclusive allowlist from the tiermap keys actually in play. */
export function buildToolsAllowlist(serverName, tiermap) {
  return Object.keys(tiermap)
    .sort()
    .map((tool) => `mcp__${serverName}__${tool}`);
}

/** True when a tiermap maps dm_search — mirrors the proxy's own startup check
 * (src/index.ts) for whether BRAVE_API_KEY is required. */
export function requiresBraveApiKey(tiermap) {
  return Object.prototype.hasOwnProperty.call(tiermap, "dm_search");
}

// ---------------------------------------------------------------------------
// Pi harness helpers (P4 — second player harness, portability + ambient-leak test).
// The task framing is IDENTICAL to the claude path: `buildPlayerPrompt` above is reused
// verbatim as pi's `--system-prompt`, a FULL replacement rather than an append — pi's
// documented advantage over the claude harness, whose `--append-system-prompt` sits on top
// of an ambient system-reminder block this runner cannot remove (see README "harness-ambient
// leakage"). Pi tool naming, output shape, and the priming requirement above were all
// verified empirically on this box before being encoded here — see README "pi as player
// harness" for the full evidence.
// ---------------------------------------------------------------------------

/**
 * The pi player's user-turn message. Deliberately generic and content-free — ALL task
 * framing lives in the system prompt (`buildPlayerPrompt`, reused unchanged for pi). Never
 * mentions retrocast/simulation/evaluation/archive framing words, same standard as
 * `buildPlayerPrompt`.
 */
export function buildPiUserPrompt() {
  return "Begin now. Research and report your predictions as instructed.";
}

/**
 * Build the `--tools` exclusive allowlist for pi from the tiermap keys actually in play.
 * Unlike the claude path (`buildToolsAllowlist`, which namespaces as `mcp__<server>__<tool>`),
 * pi's direct-tool names equal the tiermap keys VERBATIM — the per-run mcp.json this runner
 * writes (`buildPiMcpConfig`) sets `settings.toolPrefix: "none"`, and pi-mcp-adapter's
 * `formatToolName` with prefix "none" returns the original MCP tool name unchanged (verified
 * empirically: `mcp({server:"dmproxy"})` listed `dm_wayback_fetch`/`dm_market_daily`, and a
 * `--tools dm_wayback_fetch,dm_market_daily` run had the model call `dm_market_daily` as a
 * directly-named tool, not through the `mcp` gateway).
 */
export function buildPiToolsAllowlist(tiermap) {
  return Object.keys(tiermap).sort();
}

/**
 * Build the per-run pi-mcp-adapter config object, written to `<agentDir>/mcp.json`. Exactly
 * one server ("dmproxy") — this is the containment guarantee at the config level, verified
 * live via the adapter's own `mcp({})` status call reporting "1/1 servers" under a bare
 * `PI_CODING_AGENT_DIR` (vs. the 8+ servers — serena, cortex-generic, forum, ... — configured
 * in this box's real `~/.pi/agent/mcp.json`, none of which leaked through).
 *
 * `directTools: true` + `toolPrefix: "none"` (in `settings`, applies box-wide to this config)
 * register the two dm tools as individually-named pi tools instead of routing them through
 * the adapter's generic `mcp` gateway tool; `disableProxyTool: true` additionally hides that
 * gateway once direct tools are available from cache. `lifecycle: "eager"` connects at
 * session start rather than waiting for a tool call — required for the priming step (see
 * `PI_PRIME_TIMEOUT_MS` doc). `lifecycle` is excluded from the adapter's own cache-identity
 * hash (pi-mcp-adapter/metadata-cache.ts `computeServerHash` — deliberately excludes
 * lifecycle/idleTimeout/debug, since those are runtime behavior, not server identity), so
 * using the identical config for both the priming and the real call is safe: the real call
 * will see the priming call's cache as valid.
 */
export function buildPiMcpConfig({ proxyBin, proxyEnv }) {
  return {
    settings: { toolPrefix: "none", disableProxyTool: true },
    mcpServers: {
      dmproxy: {
        command: "node",
        args: [proxyBin],
        env: proxyEnv,
        lifecycle: "eager",
        directTools: true,
      },
    },
  };
}

/**
 * Args for the priming call (see `PI_PRIME_TIMEOUT_MS`): no research prompt, no tools at all
 * (`--no-tools`), no persisted session (it carries no evidence value — it never sees the task
 * or calls a dm tool). `apiKey` must be the literal env-var VALUE, never the var name — see
 * the `--api-key` bug documented in the pi-queue brief and README. Callers MUST redact
 * `apiKey` out of these args (see `redactArgsList`/`redactSecret`) before writing them
 * anywhere; this function has no opinion on logging, only on what pi needs to run.
 */
export function buildPiPrimeArgs({ provider, model, apiKey }) {
  return [
    "-p",
    "OK",
    "--provider",
    provider,
    "--model",
    model,
    "--api-key",
    apiKey,
    "--no-tools",
    "--no-extensions",
    "-e",
    PI_MCP_ADAPTER_PATH,
    "--no-skills",
    "--no-context-files",
    "--no-prompt-templates",
    "--no-themes",
    "--no-session",
    "--mode",
    "json",
  ];
}

/**
 * Args for the real research call: full `--system-prompt` replacement (the clock lie plus
 * task framing, from `buildPlayerPrompt`), the exclusive `--tools` allowlist (the adapter's
 * `mcp` gateway tool is deliberately NOT in this list — see `buildPiMcpConfig` doc; verified
 * empirically that pi's `--tools` flag is an enforced allowlist beneath the extension, not
 * merely descriptive: with the gateway excluded and direct tools not yet cached, a probe run
 * got zero tools rather than silently falling back to the gateway), and a `--session-dir` so
 * the full transcript is persisted as evidence (never `--no-session` for this call).
 */
export function buildPiRunArgs({ provider, model, apiKey, systemPrompt, userPrompt, toolsAllowlist, sessionDir }) {
  return [
    "-p",
    userPrompt,
    "--provider",
    provider,
    "--model",
    model,
    "--api-key",
    apiKey,
    "--system-prompt",
    systemPrompt,
    "--no-builtin-tools",
    "--tools",
    toolsAllowlist.join(","),
    "--no-extensions",
    "-e",
    PI_MCP_ADAPTER_PATH,
    "--no-skills",
    "--no-context-files",
    "--no-prompt-templates",
    "--no-themes",
    "--session-dir",
    sessionDir,
    "--mode",
    "json",
  ];
}

/**
 * Replace every occurrence of `secret` in `text` with a fixed redaction marker. Applied to
 * every piece of pi-related text before it is written to any persisted file (player logs,
 * session copies, run-meta.json) — belt-and-braces alongside never constructing a log message
 * that embeds the key in the first place. No-op (returns `text` unchanged) if `secret` is
 * empty/undefined, so it is always safe to call even when there is nothing to redact.
 */
export function redactSecret(text, secret) {
  if (!secret) return text;
  return text.split(secret).join("<redacted>");
}

/** `redactSecret` mapped over an argv array — the shape `buildPiPrimeArgs`/`buildPiRunArgs`
 * return, and the shape that must never be persisted un-redacted. */
export function redactArgsList(args, secret) {
  return args.map((a) => redactSecret(a, secret));
}

/** Human-readable rendering of an (already-redacted) pi argv array for evidence logs —
 * quotes any argument containing whitespace so the line stays copy-pasteable. */
export function formatPiArgsForLog(args) {
  return args.map((a) => (/\s/.test(a) ? JSON.stringify(a) : a)).join(" ");
}

/**
 * Extract the final assistant answer text from a parsed `--mode json` pi event stream: the
 * `text`-type content parts of the LAST `message_end` event whose `message.role` is
 * "assistant". Pi interleaves `thinking` and `text` content parts in the same message —
 * only `text` is the player's actual answer (`thinking` is internal reasoning; it is included
 * separately in the ambient-leak grep target but never in prediction parsing, same as the
 * claude path never parses predictions out of anything but the final result text). Returns
 * `null` if no assistant `message_end` event is present, or its text content is empty.
 */
export function extractPiFinalResultText(lines) {
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i];
    if (l && l["type"] === "message_end" && l["message"] && l["message"]["role"] === "assistant") {
      const content = l["message"]["content"];
      if (!Array.isArray(content)) return null;
      const text = content
        .filter((c) => c && c["type"] === "text" && typeof c["text"] === "string")
        .map((c) => c["text"])
        .join("\n");
      return text.length > 0 ? text : null;
    }
  }
  return null;
}

/**
 * Authoritative-by-OBSERVATION tool inventory for a pi run: the distinct `toolName` values
 * across every `tool_execution_start` event in a parsed `--mode json` stream, sorted.
 *
 * This is NOT the same evidentiary shape as the claude path's `extractInitTools`: claude's
 * `system/init.tools` is an authoritative GRANT list straight from the CLI, present whether
 * or not the player ever calls anything. Verified empirically that pi's `--mode json` stream
 * has no equivalent upfront grant-list event (event types observed: session, agent_start,
 * turn_start, message_start/update/end, tool_execution_start/end, turn_end, agent_end,
 * agent_settled — none of them enumerate the granted tool set). This function instead
 * records tools actually CALLED — a subset check against the `--tools` allowlist the runner
 * itself constructed and passed (the authoritative grant, by construction: see
 * `buildPiRunArgs` doc for the empirical proof that pi's `--tools` flag really does gate
 * beneath the extension, not just describe it).
 */
export function extractPiToolInventory(lines) {
  const found = new Set();
  for (const l of lines) {
    if (l && l["type"] === "tool_execution_start" && typeof l["toolName"] === "string") {
      found.add(l["toolName"]);
    }
  }
  return [...found].sort();
}

/** Per-tool call counts for a pi run (P5, item 3 evidence requirement) — the sibling
 * of `extractToolCallCounts` above, counting `tool_execution_start` events per
 * `toolName` instead of the claude path's `tool_use` content blocks. */
export function extractPiToolCallCounts(lines) {
  const counts = {};
  for (const l of lines) {
    if (l && l["type"] === "tool_execution_start" && typeof l["toolName"] === "string") {
      counts[l["toolName"]] = (counts[l["toolName"]] || 0) + 1;
    }
  }
  return counts;
}

/** Minimal config validation. Throws with a descriptive message on any problem. */
export function validateRetrocastConfig(raw) {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("config must be a JSON object");
  }
  const dates = raw["dates"];
  if (!Array.isArray(dates) || dates.length === 0 || dates.some((d) => typeof d !== "string")) {
    throw new Error("config.dates must be a non-empty array of ISO date strings");
  }
  const playerModel = raw["player_model"];
  if (typeof playerModel !== "string" || playerModel.length === 0) {
    throw new Error("config.player_model must be a non-empty string");
  }
  const instruments = raw["instruments"];
  if (!Array.isArray(instruments) || instruments.length === 0 || instruments.some((i) => typeof i !== "string")) {
    throw new Error("config.instruments must be a non-empty array of strings");
  }
  const horizonDays = raw["horizon_days"];
  if (typeof horizonDays !== "number" || !Number.isInteger(horizonDays) || horizonDays <= 0) {
    throw new Error("config.horizon_days must be a positive integer");
  }
  const playerTimeoutMin = raw["player_timeout_min"];
  if (typeof playerTimeoutMin !== "number" || !Number.isFinite(playerTimeoutMin) || playerTimeoutMin <= 0) {
    throw new Error("config.player_timeout_min must be a positive number");
  }
  const outDir = raw["out_dir"];
  if (typeof outDir !== "string" || outDir.length === 0) {
    throw new Error("config.out_dir must be a non-empty string");
  }
  const playerHarness = raw["player_harness"] !== undefined ? raw["player_harness"] : "claude";
  if (playerHarness !== "claude" && playerHarness !== "pi") {
    throw new Error(`config.player_harness must be "claude" or "pi" (got ${fmtConfigValue(playerHarness)})`);
  }
  const piProvider =
    typeof raw["pi_provider"] === "string" && raw["pi_provider"].length > 0 ? raw["pi_provider"] : "deepseek";
  const piModel =
    typeof raw["pi_model"] === "string" && raw["pi_model"].length > 0
      ? raw["pi_model"]
      : (process.env.DEEPSEEK_MODEL || "deepseek-flash");
  const piCacheDir =
    typeof raw["pi_cache_dir"] === "string" && raw["pi_cache_dir"].length > 0 ? raw["pi_cache_dir"] : ".cache";
  // cache_dir (P5, item 4b): the claude path's response-cache location. Default
  // ".cache" is the SAME default as pi_cache_dir above and the repo's documented
  // DM_CACHE_DIR default — persistent, shared-world by default, unlike the
  // ephemeral-only behavior this runner had before P5 (see README "Cache sharing").
  // The literal string "ephemeral" opts back into the old per-run temp-dir behavior
  // (mkdtemp'd, deleted at the end of every date) for an experiment that wants an
  // isolated world instead of a shared one.
  const cacheDir =
    typeof raw["cache_dir"] === "string" && raw["cache_dir"].length > 0 ? raw["cache_dir"] : ".cache";
  return {
    dates,
    player_model: playerModel,
    instruments,
    horizon_days: horizonDays,
    player_timeout_min: playerTimeoutMin,
    out_dir: outDir,
    downstreams_file: typeof raw["downstreams_file"] === "string" ? raw["downstreams_file"] : "config/pilot-downstreams.json",
    tiermap_file: typeof raw["tiermap_file"] === "string" ? raw["tiermap_file"] : "config/pilot-tiermap.json",
    player_harness: playerHarness,
    pi_provider: piProvider,
    pi_model: piModel,
    pi_cache_dir: piCacheDir,
    cache_dir: cacheDir,
  };
}

/**
 * Resolve the claude path's response-cache directory for one retrocast date. Pure
 * (repoRoot/tmpDir passed in rather than read from module state) so it is unit-
 * testable offline without touching the filesystem. `"ephemeral"` -> a subdirectory
 * of the per-date temp dir (deleted with it at the end of the run, old behavior);
 * anything else -> resolved against `repoRoot`, persistent, never deleted by this
 * runner (the same "shared world" semantics as `pi_cache_dir` — see README).
 */
export function resolveCacheDir({ cacheDir, repoRoot, tmpDir }) {
  return cacheDir === "ephemeral" ? join(tmpDir, "cache") : resolve(repoRoot, cacheDir);
}

function fmtConfigValue(v) {
  return typeof v === "string" ? JSON.stringify(v) : String(v);
}

// ---------------------------------------------------------------------------
// I/O + process orchestration
// ---------------------------------------------------------------------------

function log(msg) {
  process.stderr.write(`[retrocast] ${msg}\n`);
}

function killTree(pid) {
  if (pid === undefined) return;
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"]);
  } else {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // already gone
      }
    }
  }
}

/**
 * Minimal cmd.exe-safe quoting: always wrap in double quotes (so an empty string
 * survives as a real, present `""` argument instead of vanishing) and double any
 * embedded quote characters. None of this runner's own argument values (prompt, model,
 * tool list, dates) ever contain a literal double quote, so the doubling rule is never
 * exercised in practice — it is here so a future value cannot silently corrupt the
 * command line.
 */
function winQuoteArg(arg) {
  return `"${String(arg).replace(/"/g, '""')}"`;
}

/** Spawn the contained player for one date T. Returns { stdout, stderr, exitCode, timedOut, durationMs }. */
function runPlayer({ prompt, mcpConfigPath, toolsAllowlist, model, date, cwd, timeoutMs }) {
  return new Promise((resolvePromise) => {
    const args = [
      "-p",
      prompt,
      "--mcp-config",
      mcpConfigPath,
      "--strict-mcp-config",
      "--tools",
      toolsAllowlist.join(","),
      "--model",
      model,
      "--append-system-prompt",
      `Today is ${date}.`,
      "--output-format",
      "stream-json",
      "--verbose",
      "--permission-mode",
      "bypassPermissions",
      // "local" (not user/project) so the box's user-level settings.json hooks
      // (forum poll, subconscious inject, telemetry — see ~/.claude/settings.json)
      // never fire on a player turn, and no project CLAUDE.md loads either. The
      // player's cwd is a fresh temp dir with no .claude/settings.local.json, so this
      // resolves to "load nothing".
      "--setting-sources",
      "local",
      "--no-session-persistence",
    ];

    const startedAt = Date.now();
    // Windows gotcha: `claude` resolves to a .cmd shim; spawning it from Node needs
    // shell: true or ENOENT/EINVAL results. Node's shell:true does NOT escape an args
    // array for you on Windows (it just concatenates — see the DEP0190 warning), so we
    // build the full command line ourselves with explicit quoting instead of handing
    // spawn a raw args array.
    const cmdLine = ["claude", ...args.map(winQuoteArg)].join(" ");
    const child = spawn(cmdLine, {
      cwd,
      shell: true,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    let timedOut = false;
    child.stdout.on("data", (d) => (stdout += d.toString("utf8")));
    child.stderr.on("data", (d) => (stderr += d.toString("utf8")));

    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child.pid);
    }, timeoutMs);

    child.on("close", (exitCode) => {
      clearTimeout(timer);
      resolvePromise({ stdout, stderr, exitCode, timedOut, durationMs: Date.now() - startedAt });
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      stderr += `\n[runner] spawn error: ${err.message}\n`;
      resolvePromise({ stdout, stderr, exitCode: -1, timedOut, durationMs: Date.now() - startedAt });
    });
  });
}

async function runOneDate(date, cfg) {
  log(`date ${date}: starting`);
  const tmp = mkdtempSync(join(tmpdir(), "dm-retro-"));
  const proxyConfigDir = join(tmp, "config");
  const playerCwd = join(tmp, "cwd");
  mkdirSync(proxyConfigDir, { recursive: true });
  mkdirSync(playerCwd, { recursive: true });
  // See resolveCacheDir (item 4b): "ephemeral" stays inside `tmp` (deleted below with
  // everything else); any other value is persistent and lives OUTSIDE `tmp` on
  // purpose, so the `finally` block's rmSync(tmp) never touches it.
  const proxyCacheDir = resolveCacheDir({ cacheDir: cfg.cache_dir, repoRoot: REPO_ROOT, tmpDir: tmp });
  mkdirSync(proxyCacheDir, { recursive: true });

  try {
    const downstreamsSrc = resolve(REPO_ROOT, cfg.downstreams_file);
    const tiermapSrc = resolve(REPO_ROOT, cfg.tiermap_file);
    const downstreamsText = readFileSync(downstreamsSrc, "utf8");
    const tiermapText = readFileSync(tiermapSrc, "utf8");
    writeFileSync(join(proxyConfigDir, "downstreams.json"), downstreamsText);
    writeFileSync(join(proxyConfigDir, "tiermap.json"), tiermapText);
    const tiermap = JSON.parse(tiermapText);

    // Same requirement the proxy enforces at its own startup (src/index.ts): fail
    // loud here too, before spawning anything, rather than let the player discover a
    // broken dm_search via an opaque MCP connection failure.
    if (requiresBraveApiKey(tiermap) && !process.env["BRAVE_API_KEY"]) {
      throw new Error(
        `${cfg.tiermap_file} maps dm_search but BRAVE_API_KEY is not set in the runner's environment`,
      );
    }

    const toolsAllowlist = buildToolsAllowlist(MCP_SERVER_NAME, tiermap);

    const proxyEnv = {
      DM_ASOF: date,
      DM_CONFIG_DIR: proxyConfigDir,
      DM_CACHE_DIR: proxyCacheDir,
    };
    if (process.env["DM_NATIVE_HTTP"]) {
      proxyEnv.DM_NATIVE_HTTP = process.env["DM_NATIVE_HTTP"];
    }
    if (process.env["BRAVE_API_KEY"]) {
      proxyEnv.BRAVE_API_KEY = process.env["BRAVE_API_KEY"];
    }

    // Cache-hit visibility (P5): mirrors the pi path's cacheFilesBefore/After — a
    // rough miss counter (a hit never adds a file, a miss always does), useful
    // evidence now that the default cache_dir is persistent/shared rather than a
    // fresh temp dir every run.
    const cacheFilesBefore = countCacheFiles(proxyCacheDir);

    const mcpConfig = {
      mcpServers: {
        [MCP_SERVER_NAME]: {
          command: "node",
          args: [PROXY_BIN],
          env: proxyEnv,
        },
      },
    };
    const mcpConfigPath = join(tmp, "mcp-config.json");
    writeFileSync(mcpConfigPath, JSON.stringify(mcpConfig, null, 2));

    const prompt = buildPlayerPrompt({ date, instruments: cfg.instruments, horizonDays: cfg.horizon_days });

    const result = await runPlayer({
      prompt,
      mcpConfigPath,
      toolsAllowlist,
      model: cfg.player_model,
      date,
      cwd: playerCwd,
      timeoutMs: cfg.player_timeout_min * 60_000,
    });

    const lines = parseStreamJsonLines(result.stdout);
    const initTools = extractInitTools(lines);
    const resultText = extractFinalResultText(lines) ?? result.stdout;
    // Backstop cross-check: every mcp__ token anywhere in the raw stream should be a
    // subset of initTools (a name outside it would mean the player somehow reached a
    // tool the CLI itself didn't grant — a containment violation worth surfacing).
    const rawToolMentions = extractToolInventory(result.stdout);
    const toolInventory = initTools.length > 0 ? initTools : rawToolMentions;
    const toolCallCounts = extractToolCallCounts(lines);
    const cacheFilesAfter = countCacheFiles(proxyCacheDir);

    let predictions = [];
    let invalidCount = 0;
    let parseError = null;
    try {
      const raw = extractPredictionsBlock(resultText);
      const v = validatePredictions(raw, { horizonDays: cfg.horizon_days });
      predictions = v.valid;
      invalidCount = v.invalidCount;
    } catch (err) {
      parseError = err.message;
    }

    return {
      date,
      exitCode: result.exitCode,
      timedOut: result.timedOut,
      durationMs: result.durationMs,
      toolInventory,
      initTools,
      rawToolMentions,
      toolCallCounts,
      cacheFilesBefore,
      cacheFilesAfter,
      numPredictionsParsed: predictions.length,
      numInvalid: invalidCount,
      parseError,
      predictions,
      rawStdout: result.stdout,
      rawStderr: result.stderr,
    };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// Pi harness process orchestration (P4).
// ---------------------------------------------------------------------------

/** Count `.json` cache files directly under `dir` (used to observe response-cache writes
 * across a pi run — a rough miss counter: a hit never adds a file, a miss always does). Never
 * throws — returns 0 if `dir` does not exist yet. */
function countCacheFiles(dir) {
  try {
    return readdirSync(dir).filter((f) => f.endsWith(".json")).length;
  } catch {
    return 0;
  }
}

/**
 * Spawn one pi invocation (priming or real). Mirrors `runPlayer`'s Windows shape exactly:
 * `pi` resolves to a `.cmd` shim like `claude` does, so it needs the same `shell: true` +
 * explicit-quoting treatment (Node's `shell: true` does not escape an args array for you on
 * Windows — see `runPlayer`'s doc for the DEP0190 rationale, identical here); stdin is
 * `"ignore"` (verified necessary live — pi holds a TTY handle and never exits with stdin
 * inherited from a non-interactive spawn, the exact "stdin-NUL" gotcha the brief flagged to
 * verify); a timer + `killTree` enforces `timeoutMs` the same way as the claude path.
 *
 * `args` must already be the final argv, including a real `--api-key` value — this function
 * has no opinion on logging or redaction; that discipline lives entirely in the caller
 * (`runOneDatePi`), which never passes `stdout`/`stderr` back without redacting first.
 */
function runPiProcess({ args, cwd, agentDir, timeoutMs }) {
  return new Promise((resolvePromise) => {
    const cmdLine = ["pi", ...args.map(winQuoteArg)].join(" ");
    const child = spawn(cmdLine, {
      cwd,
      shell: true,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, PI_CODING_AGENT_DIR: agentDir },
    });

    let stdout = "";
    let stderr = "";
    let timedOut = false;
    child.stdout.on("data", (d) => (stdout += d.toString("utf8")));
    child.stderr.on("data", (d) => (stderr += d.toString("utf8")));

    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child.pid);
    }, timeoutMs);

    child.on("close", (exitCode) => {
      clearTimeout(timer);
      resolvePromise({ stdout, stderr, exitCode, timedOut });
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      stderr += `\n[runner] spawn error: ${err.message}\n`;
      resolvePromise({ stdout, stderr, exitCode: -1, timedOut });
    });
  });
}

/**
 * Run one retrocast date T through the pi player harness (P4). Two pi invocations per date —
 * see `PI_PRIME_TIMEOUT_MS` for why the first (priming) call exists; it is infrastructure,
 * not a second "shot" at the task. Isolation, per date:
 *   - `agentDir` = a fresh empty dir used as `PI_CODING_AGENT_DIR` (verified empirically that
 *     this alone breaks the merge with this box's real `~/.pi/agent/mcp.json`, which mounts
 *     serena/cortex-generic/forum/... — none of them reachable; see README).
 *   - `playerCwd` = a fresh empty dir, never this repo (same rationale as the claude path:
 *     an isolated cwd has no `.mcp.json`/`.pi/mcp.json` and no git section to leak framing
 *     words from).
 *   - `sessionDir` = where the real call's session transcript is written; copied out to the
 *     run's out_dir as evidence before the temp dir is deleted.
 *   - `dmConfigDir` = fresh per-date copy of the downstreams/tiermap files (same pattern as
 *     the claude path).
 *   - `DM_CACHE_DIR` is INTENTIONALLY NOT under the temp dir — see the field's own comment
 *     below for why (persistent, shared-world cache, unlike the claude path's ephemeral one).
 */
async function runOneDatePi(date, cfg) {
  log(`date ${date} (pi/${cfg.pi_provider}/${cfg.pi_model}): starting`);
  const apiKeyEnvVar = `${cfg.pi_provider.toUpperCase()}_API_KEY`;
  const apiKey = process.env[apiKeyEnvVar];
  if (!apiKey) {
    throw new Error(`pi harness requires ${apiKeyEnvVar} in the environment (never read from config)`);
  }

  const tmp = mkdtempSync(join(tmpdir(), "dm-retro-pi-"));
  const agentDir = join(tmp, "agent");
  const playerCwd = join(tmp, "cwd");
  const sessionDir = join(tmp, "pi-sessions");
  const dmConfigDir = join(tmp, "dmconfig");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(playerCwd, { recursive: true });
  mkdirSync(sessionDir, { recursive: true });
  mkdirSync(dmConfigDir, { recursive: true });

  try {
    const downstreamsSrc = resolve(REPO_ROOT, cfg.downstreams_file);
    const tiermapSrc = resolve(REPO_ROOT, cfg.tiermap_file);
    const downstreamsText = readFileSync(downstreamsSrc, "utf8");
    const tiermapText = readFileSync(tiermapSrc, "utf8");
    writeFileSync(join(dmConfigDir, "downstreams.json"), downstreamsText);
    writeFileSync(join(dmConfigDir, "tiermap.json"), tiermapText);
    const tiermap = JSON.parse(tiermapText);
    const toolsAllowlist = buildPiToolsAllowlist(tiermap);

    // Persistent, NOT temp-dir, NOT deleted at the end of this function — unlike the claude
    // path's per-run ephemeral cache. The response cache is keyed sha256(tool, args,
    // DM_ASOF), so identical calls hit across pi runs (and, in principle, across harnesses)
    // pointed at the same directory. Default ".cache" (config field `pi_cache_dir`) is the
    // repo's already-gitignored, documented default cache location (README "Environment
    // variables" table) — deliberately reused rather than inventing a new path.
    const dmCacheDir = resolve(REPO_ROOT, cfg.pi_cache_dir);
    mkdirSync(dmCacheDir, { recursive: true });
    const cacheFilesBefore = countCacheFiles(dmCacheDir);

    const proxyEnv = {
      DM_ASOF: date,
      DM_CONFIG_DIR: dmConfigDir,
      DM_CACHE_DIR: dmCacheDir,
    };
    if (process.env["DM_NATIVE_HTTP"]) {
      proxyEnv.DM_NATIVE_HTTP = process.env["DM_NATIVE_HTTP"];
    }

    const mcpConfig = buildPiMcpConfig({ proxyBin: PROXY_BIN, proxyEnv });
    writeFileSync(join(agentDir, "mcp.json"), JSON.stringify(mcpConfig, null, 2));

    // Step 1: prime (see PI_PRIME_TIMEOUT_MS doc).
    const primeArgs = buildPiPrimeArgs({ provider: cfg.pi_provider, model: cfg.pi_model, apiKey });
    const primeResult = await runPiProcess({
      args: primeArgs,
      cwd: playerCwd,
      agentDir,
      timeoutMs: PI_PRIME_TIMEOUT_MS,
    });
    if (primeResult.exitCode !== 0 || primeResult.timedOut) {
      log(
        `date ${date}: WARNING priming call exit=${primeResult.exitCode} timedOut=${primeResult.timedOut} — ` +
          `real call may get zero direct tools (falls back to whatever the adapter can register in time)`,
      );
    }

    // Step 2: the real call.
    const systemPrompt = buildPlayerPrompt({ date, instruments: cfg.instruments, horizonDays: cfg.horizon_days });
    const userPrompt = buildPiUserPrompt();
    const runArgs = buildPiRunArgs({
      provider: cfg.pi_provider,
      model: cfg.pi_model,
      apiKey,
      systemPrompt,
      userPrompt,
      toolsAllowlist,
      sessionDir,
    });
    const startedAt = Date.now();
    const runResult = await runPiProcess({
      args: runArgs,
      cwd: playerCwd,
      agentDir,
      timeoutMs: cfg.player_timeout_min * 60_000,
    });
    const durationMs = Date.now() - startedAt;

    const lines = parseStreamJsonLines(runResult.stdout);
    const resultText = extractPiFinalResultText(lines) ?? runResult.stdout;
    const toolsCalled = extractPiToolInventory(lines);
    const toolCallCounts = extractPiToolCallCounts(lines);

    let predictions = [];
    let invalidCount = 0;
    let parseError = null;
    try {
      const raw = extractPredictionsBlock(resultText);
      const v = validatePredictions(raw, { horizonDays: cfg.horizon_days });
      predictions = v.valid;
      invalidCount = v.invalidCount;
    } catch (err) {
      parseError = err.message;
    }

    // Evidence: copy the real call's persisted session transcript(s) out of the temp dir
    // before it is deleted below. `--no-session` was used for the priming call (no evidence
    // value; it never sees the task), so only the real call's session(s) exist here.
    const sessionFiles = [];
    for (const name of readdirSync(sessionDir)) {
      const text = readFileSync(join(sessionDir, name), "utf8");
      sessionFiles.push({ name, text: redactSecret(text, apiKey) });
    }

    const cacheFilesAfter = countCacheFiles(dmCacheDir);

    return {
      date,
      exitCode: runResult.exitCode,
      timedOut: runResult.timedOut,
      durationMs,
      primeExitCode: primeResult.exitCode,
      primeTimedOut: primeResult.timedOut,
      toolsAllowlist,
      toolsCalled,
      toolCallCounts,
      mcpServersConfigured: Object.keys(mcpConfig.mcpServers),
      numPredictionsParsed: predictions.length,
      numInvalid: invalidCount,
      parseError,
      predictions,
      systemPrompt: redactSecret(systemPrompt, apiKey),
      userPrompt: redactSecret(userPrompt, apiKey),
      primeArgsSafe: formatPiArgsForLog(redactArgsList(primeArgs, apiKey)),
      runArgsSafe: formatPiArgsForLog(redactArgsList(runArgs, apiKey)),
      rawStdout: redactSecret(runResult.stdout, apiKey),
      rawStderr: redactSecret(runResult.stderr, apiKey),
      primeRawStdout: redactSecret(primeResult.stdout, apiKey),
      primeRawStderr: redactSecret(primeResult.stderr, apiKey),
      sessionFiles,
      cacheFilesBefore,
      cacheFilesAfter,
    };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

function parseArgs(argv) {
  let configPath = null;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--config") {
      configPath = argv[i + 1];
      i++;
    }
  }
  return { configPath };
}

async function main() {
  const { configPath } = parseArgs(process.argv.slice(2));
  if (!configPath) {
    console.error("usage: run-retrocast.mjs --config <path>");
    process.exit(2);
  }
  if (!existsSync(PROXY_BIN)) {
    console.error(`run-retrocast: ${PROXY_BIN} not found — run "npm run build" first`);
    process.exit(2);
  }

  const absConfigPath = isAbsolute(configPath) ? configPath : resolve(REPO_ROOT, configPath);
  let raw;
  try {
    raw = JSON.parse(readFileSync(absConfigPath, "utf8"));
  } catch (err) {
    console.error(`run-retrocast: cannot read/parse config ${absConfigPath}: ${err.message}`);
    process.exit(2);
  }
  let cfg;
  try {
    cfg = validateRetrocastConfig(raw);
  } catch (err) {
    console.error(`run-retrocast: invalid config: ${err.message}`);
    process.exit(2);
  }

  const runid = `retro-${new Date().toISOString().replace(/[:.]/g, "-")}`;
  const outDir = resolve(REPO_ROOT, cfg.out_dir, runid);
  mkdirSync(outDir, { recursive: true });
  const predictionsPath = join(outDir, "predictions.jsonl");
  writeFileSync(predictionsPath, "");

  const playerLabel = cfg.player_harness === "pi" ? `${cfg.pi_provider}/${cfg.pi_model} via pi` : cfg.player_model;
  log(
    `run ${runid}: ${cfg.dates.length} date(s), harness=${cfg.player_harness}, player=${playerLabel}, ` +
      `instruments=${cfg.instruments.join(",")}`,
  );

  const startedAt = new Date().toISOString();
  const dateMetas = [];
  let anyDateEmpty = false;

  for (const date of cfg.dates) {
    if (cfg.player_harness === "pi") {
      const dm = await runOneDatePi(date, cfg);

      const logPath = join(outDir, `player-${date}.log`);
      const logText =
        `date_asof=${date} player_harness=pi provider=${cfg.pi_provider} model=${cfg.pi_model}\n` +
        `exit_code=${dm.exitCode} timed_out=${dm.timedOut} duration_ms=${dm.durationMs}\n` +
        `prime_exit_code=${dm.primeExitCode} prime_timed_out=${dm.primeTimedOut}\n` +
        `parsed=${dm.numPredictionsParsed} invalid=${dm.numInvalid} parse_error=${dm.parseError ?? "none"}\n` +
        `tools_allowlist (authoritative, the --tools flag this runner passed)=${JSON.stringify(dm.toolsAllowlist)}\n` +
        `tools_called (observed, from tool_execution_start events)=${JSON.stringify(dm.toolsCalled)}\n` +
        `tool_call_counts (per-tool, from tool_execution_start events)=${JSON.stringify(dm.toolCallCounts)}\n` +
        `mcp_servers_configured (this run's entire mcp.json)=${JSON.stringify(dm.mcpServersConfigured)}\n` +
        `cache_files_before=${dm.cacheFilesBefore} cache_files_after=${dm.cacheFilesAfter} ` +
        `(delta=${dm.cacheFilesAfter - dm.cacheFilesBefore}; a hit never adds a file, a miss always does)\n` +
        `--- PRIME invocation (key redacted) ---\npi ${dm.primeArgsSafe}\n` +
        `--- REAL invocation (key redacted) ---\npi ${dm.runArgsSafe}\n` +
        `--- SYSTEM PROMPT (the FULL --system-prompt replacement; the entire clock lie + task framing pi received) ---\n${dm.systemPrompt}\n` +
        `--- USER PROMPT (the -p argument) ---\n${dm.userPrompt}\n` +
        `--- PRIME STDOUT (raw --mode json, one JSON object per line) ---\n${dm.primeRawStdout}\n` +
        `--- PRIME STDERR ---\n${dm.primeRawStderr}\n` +
        `--- REAL STDOUT (raw --mode json, one JSON object per line) ---\n${dm.rawStdout}\n` +
        `--- REAL STDERR ---\n${dm.rawStderr}\n`;
      writeFileSync(logPath, logText);

      for (const sf of dm.sessionFiles) {
        writeFileSync(join(outDir, `pi-session-${date}-${sf.name}`), sf.text);
      }

      for (const p of dm.predictions) {
        appendFileSync(predictionsPath, JSON.stringify({ date_asof: date, ...p }) + "\n");
      }

      if (dm.numPredictionsParsed === 0) {
        anyDateEmpty = true;
        log(`date ${date}: 0 parseable predictions (parse_error=${dm.parseError ?? "n/a"}) — recorded, moving on`);
      } else {
        log(`date ${date}: ${dm.numPredictionsParsed} prediction(s) parsed, tools_called=[${dm.toolsCalled.join(", ")}]`);
      }

      dateMetas.push({
        date_asof: date,
        player_harness: "pi",
        exit_code: dm.exitCode,
        timed_out: dm.timedOut,
        duration_ms: dm.durationMs,
        prime_exit_code: dm.primeExitCode,
        prime_timed_out: dm.primeTimedOut,
        num_predictions_parsed: dm.numPredictionsParsed,
        num_invalid: dm.numInvalid,
        parse_error: dm.parseError,
        tools_allowlist: dm.toolsAllowlist,
        tools_called: dm.toolsCalled,
        tool_call_counts: dm.toolCallCounts,
        mcp_servers_configured: dm.mcpServersConfigured,
        cache_files_before: dm.cacheFilesBefore,
        cache_files_after: dm.cacheFilesAfter,
        player_log: `player-${date}.log`,
        session_files: dm.sessionFiles.map((sf) => `pi-session-${date}-${sf.name}`),
      });
      continue;
    }

    const dm = await runOneDate(date, cfg);

    const logPath = join(outDir, `player-${date}.log`);
    const logText =
      `date_asof=${date} exit_code=${dm.exitCode} timed_out=${dm.timedOut} duration_ms=${dm.durationMs}\n` +
      `parsed=${dm.numPredictionsParsed} invalid=${dm.numInvalid} parse_error=${dm.parseError ?? "none"}\n` +
      `init_tools (authoritative, from system/init)=${JSON.stringify(dm.initTools)}\n` +
      `raw_tool_mentions (regex backstop over full stdout)=${JSON.stringify(dm.rawToolMentions)}\n` +
      `tool_call_counts (per-tool, from assistant tool_use blocks)=${JSON.stringify(dm.toolCallCounts)}\n` +
      `cache_files_before=${dm.cacheFilesBefore} cache_files_after=${dm.cacheFilesAfter} ` +
      `(delta=${dm.cacheFilesAfter - dm.cacheFilesBefore}; a hit never adds a file, a miss always does)\n` +
      `--- STDOUT (raw --output-format stream-json, one JSON object per line) ---\n${dm.rawStdout}\n` +
      `--- STDERR ---\n${dm.rawStderr}\n`;
    writeFileSync(logPath, logText);

    for (const p of dm.predictions) {
      appendFileSync(predictionsPath, JSON.stringify({ date_asof: date, ...p }) + "\n");
    }

    if (dm.numPredictionsParsed === 0) {
      anyDateEmpty = true;
      log(`date ${date}: 0 parseable predictions (parse_error=${dm.parseError ?? "n/a"}) — recorded, moving on`);
    } else {
      log(
        `date ${date}: ${dm.numPredictionsParsed} prediction(s) parsed, tools=[${dm.toolInventory.join(", ")}], ` +
          `tool_call_counts=${JSON.stringify(dm.toolCallCounts)}`,
      );
    }

    dateMetas.push({
      date_asof: date,
      player_harness: "claude",
      exit_code: dm.exitCode,
      timed_out: dm.timedOut,
      duration_ms: dm.durationMs,
      num_predictions_parsed: dm.numPredictionsParsed,
      num_invalid: dm.numInvalid,
      parse_error: dm.parseError,
      tool_inventory: dm.toolInventory,
      init_tools: dm.initTools,
      raw_tool_mentions: dm.rawToolMentions,
      tool_call_counts: dm.toolCallCounts,
      cache_files_before: dm.cacheFilesBefore,
      cache_files_after: dm.cacheFilesAfter,
      player_log: `player-${date}.log`,
    });
  }

  const finishedAt = new Date().toISOString();
  writeFileSync(
    join(outDir, "run-meta.json"),
    JSON.stringify(
      {
        runid,
        started_at: startedAt,
        finished_at: finishedAt,
        config: cfg,
        dates: dateMetas,
      },
      null,
      2,
    ),
  );

  log(`run ${runid}: done, out_dir=${outDir}`);
  process.exit(anyDateEmpty ? 1 : 0);
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1]);
if (isMain) {
  main().catch((err) => {
    console.error(`run-retrocast: fatal: ${err?.stack || err?.message || err}`);
    process.exit(2);
  });
}
