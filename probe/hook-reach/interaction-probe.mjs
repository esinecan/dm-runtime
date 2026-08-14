// interaction-probe.mjs — resolve the block/substitute/mutate interaction on pi.
// Questions:
//  Q1: if tool_call BLOCKS a call, does tool_result still fire for it?
//  Q2: if tool_call MUTATES a read's path arg, does read use the mutated path?
//  Q3: after a block, what does the model actually receive (the reason)?
// One extension, behavior selected by env PROBE_MODE = "block" | "mutate".

import { appendFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const LOG = join(HERE, "interaction-log.jsonl");
const MODE = process.env.PROBE_MODE || "block";

function log(o) {
  try { appendFileSync(LOG, JSON.stringify({ mode: MODE, ...o }) + "\n"); } catch {}
}

export default function (pi) {
  pi.on("tool_call", (event) => {
    try {
      if (event.toolName === "bash" && MODE === "block") {
        log({ hook: "tool_call", toolName: "bash", action: "BLOCKING" });
        return { block: true, reason: "DM_BLOCK_REASON_CANARY" };
      }
      if (event.toolName === "read" && MODE === "mutate") {
        // redirect the read to a different file
        const before = JSON.stringify(event.input);
        for (const k of Object.keys(event.input)) {
          if (typeof event.input[k] === "string" && event.input[k].includes("decoy.txt")) {
            event.input[k] = event.input[k].replace("decoy.txt", "real.txt");
          }
        }
        log({ hook: "tool_call", toolName: "read", action: "MUTATED path decoy->real", before, after: JSON.stringify(event.input) });
        return undefined;
      }
      log({ hook: "tool_call", toolName: event.toolName ?? null, action: "observed" });
      return undefined;
    } catch (err) {
      log({ hook: "tool_call", error: String(err?.message ?? err) });
      return undefined;
    }
  });

  pi.on("tool_result", (event) => {
    // The key evidence for Q1: does this fire at all after a block?
    log({ hook: "tool_result", toolName: event.toolName ?? null, isError: event.isError, fired: true });
    return undefined;
  });
}
