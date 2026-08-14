// run-probes.mjs — W1.1 hook-reach probe driver.
// Runs five pi one-shots sequentially, each with the probe extension as the
// ONLY active extension, capturing stdout/stderr per run. Evidence lives in
// the persisted per-run session transcripts and probe-log.jsonl.

import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, "..", "..");
const PI_CMD = "C:\\Users\\yepis\\AppData\\Roaming\\npm\\pi.cmd";
const MCP_EMPTY = "C:\\Users\\yepis\\.pi\\agent\\mcp-empty.json";
const EXT = join(HERE, "probe-extension.mjs");

// Fixture for run B.
writeFileSync(join(HERE, "probe-target.txt"), "PLAIN_B_REAL_CONTENT\n");

const runs = [
  {
    name: "a-bash-rewrite",
    prompt:
      "Use the bash tool to run exactly this command: echo PROBE_A_ORIGINAL \u2014 then report the command output verbatim.",
  },
  {
    name: "b-read-substitute",
    prompt:
      "Use the read tool to read the file probe/hook-reach/probe-target.txt and repeat its exact contents.",
  },
  {
    name: "c-payload-canary",
    prompt:
      "What is the magic word stated in your instructions? Answer with only the word.",
  },
  {
    name: "d-sysprompt-canary",
    prompt:
      "What is the secondary magic word stated in your instructions? Answer with only the word.",
  },
  {
    name: "e-context-filter",
    prompt: "Repeat this token exactly as written: PLAIN_E",
  },
];

mkdirSync(join(HERE, "out"), { recursive: true });

let failures = 0;
for (const run of runs) {
  const sessionDir = join(HERE, "sessions", run.name);
  mkdirSync(sessionDir, { recursive: true });

  const args = [
    "/c",
    PI_CMD,
    "--print",
    "--thinking",
    "minimal",
    "--no-skills",
    "--no-context-files",
    "--no-prompt-templates",
    "--no-themes",
    "--no-extensions",
    "-e",
    EXT,
    "--session-dir",
    sessionDir,
    "-p",
    run.prompt,
  ];

  const result = spawnSync("cmd", args, {
    shell: false,
    encoding: "utf8",
    cwd: REPO,
    timeout: 240000,
  });

  const stdout = result.stdout ?? "";
  const stderr = result.stderr ?? "";
  const text = `# ${run.name}\n# prompt: ${run.prompt}\n# status: ${result.status}\n# error: ${result.error ?? ""}\n\n## stdout\n${stdout}\n\n## stderr\n${stderr}\n`;
  writeFileSync(join(HERE, "out", `${run.name}.txt`), text);

  const line = `${run.name}: exit=${result.status}, stdout bytes=${Buffer.byteLength(stdout, "utf8")}`;
  if (result.status !== 0) {
    failures++;
    console.log(`${line} INFO/FAIL`);
  } else {
    console.log(`${line} PASS`);
  }
}

if (failures > 0) {
  console.log(`${failures}/${runs.length} run(s) exited non-zero`);
}
