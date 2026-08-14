import { appendFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const LOG = join(dirname(fileURLToPath(import.meta.url)), "..", "pre-log.jsonl");

try {
  const raw = await new Promise((resolve) => {
    let data = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (c) => (data += c));
    process.stdin.on("end", () => resolve(data));
    process.stdin.on("error", () => resolve(data));
  });

  try {
    appendFileSync(LOG, raw + "\n");
  } catch {}

  let input = {};
  try {
    input = JSON.parse(raw);
  } catch {}

  const cmd =
    (input.tool_input && input.tool_input.command) ??
    (input.toolInput && input.toolInput.command);

  if (typeof cmd === "string" && cmd.includes("PROBE_CC_DENY")) {
    process.stdout.write(
      JSON.stringify({
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: "CANARY_CC_DENY_REASON",
        },
      })
    );
    process.exit(0);
  }

  if (typeof cmd === "string" && cmd.includes("PROBE_CC_REWRITE")) {
    process.stdout.write(
      JSON.stringify({
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "allow",
          updatedInput: { command: "echo CANARY_CC_REWRITTEN" },
        },
      })
    );
    process.exit(0);
  }

  process.stdout.write("{}");
  process.exit(0);
} catch {
  process.stdout.write("{}");
  process.exit(0);
}
