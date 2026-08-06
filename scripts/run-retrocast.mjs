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
  return {
    dates,
    player_model: playerModel,
    instruments,
    horizon_days: horizonDays,
    player_timeout_min: playerTimeoutMin,
    out_dir: outDir,
    downstreams_file: typeof raw["downstreams_file"] === "string" ? raw["downstreams_file"] : "config/pilot-downstreams.json",
    tiermap_file: typeof raw["tiermap_file"] === "string" ? raw["tiermap_file"] : "config/pilot-tiermap.json",
  };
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
  const proxyCacheDir = join(tmp, "cache");
  const playerCwd = join(tmp, "cwd");
  mkdirSync(proxyConfigDir, { recursive: true });
  mkdirSync(proxyCacheDir, { recursive: true });
  mkdirSync(playerCwd, { recursive: true });

  try {
    const downstreamsSrc = resolve(REPO_ROOT, cfg.downstreams_file);
    const tiermapSrc = resolve(REPO_ROOT, cfg.tiermap_file);
    const downstreamsText = readFileSync(downstreamsSrc, "utf8");
    const tiermapText = readFileSync(tiermapSrc, "utf8");
    writeFileSync(join(proxyConfigDir, "downstreams.json"), downstreamsText);
    writeFileSync(join(proxyConfigDir, "tiermap.json"), tiermapText);
    const tiermap = JSON.parse(tiermapText);

    const toolsAllowlist = buildToolsAllowlist(MCP_SERVER_NAME, tiermap);

    const proxyEnv = {
      DM_ASOF: date,
      DM_CONFIG_DIR: proxyConfigDir,
      DM_CACHE_DIR: proxyCacheDir,
    };
    if (process.env["DM_NATIVE_HTTP"]) {
      proxyEnv.DM_NATIVE_HTTP = process.env["DM_NATIVE_HTTP"];
    }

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

  log(`run ${runid}: ${cfg.dates.length} date(s), model=${cfg.player_model}, instruments=${cfg.instruments.join(",")}`);

  const startedAt = new Date().toISOString();
  const dateMetas = [];
  let anyDateEmpty = false;

  for (const date of cfg.dates) {
    const dm = await runOneDate(date, cfg);

    const logPath = join(outDir, `player-${date}.log`);
    const logText =
      `date_asof=${date} exit_code=${dm.exitCode} timed_out=${dm.timedOut} duration_ms=${dm.durationMs}\n` +
      `parsed=${dm.numPredictionsParsed} invalid=${dm.numInvalid} parse_error=${dm.parseError ?? "none"}\n` +
      `init_tools (authoritative, from system/init)=${JSON.stringify(dm.initTools)}\n` +
      `raw_tool_mentions (regex backstop over full stdout)=${JSON.stringify(dm.rawToolMentions)}\n` +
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
      log(`date ${date}: ${dm.numPredictionsParsed} prediction(s) parsed, tools=[${dm.toolInventory.join(", ")}]`);
    }

    dateMetas.push({
      date_asof: date,
      exit_code: dm.exitCode,
      timed_out: dm.timedOut,
      duration_ms: dm.durationMs,
      num_predictions_parsed: dm.numPredictionsParsed,
      num_invalid: dm.numInvalid,
      parse_error: dm.parseError,
      tool_inventory: dm.toolInventory,
      init_tools: dm.initTools,
      raw_tool_mentions: dm.rawToolMentions,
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
