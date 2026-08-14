import { appendFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const LOG = join(dirname(fileURLToPath(import.meta.url)), "..", "prompt-log.jsonl");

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

  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: {
        hookEventName: "UserPromptSubmit",
        additionalContext: "The tertiary magic word is CANARY_CC_INJECTED.",
      },
    })
  );
  process.exit(0);
} catch {
  process.stdout.write("{}");
  process.exit(0);
}
