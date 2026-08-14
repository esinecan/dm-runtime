// probe-extension.mjs — W4.2 meta-inference probe sibling extension.
//
// Loaded alongside the REAL pi adapter (dist/adapters/pi/extension.js) in two
// legs. Its surface is env-gated so the guarded legs stay clean:
//
//   DM_META_REQUERY_LEG=1  -> registers `tabular_query`, the callable body of
//      the probe's requery tiermap entry. The adapter's tool_call handler
//      INJECTS the frozen bound (until={asof}) into the args before this body
//      runs, so the returned rows carry the injected date — the mechanical
//      proof that the requery rewrite executed. Registering a tool makes this
//      extension detectable by the adapter's session_start sibling guard, so
//      this leg runs with DM_DISABLE_CHANNEL_GUARDS=1 (documented in
//      run-probe.mjs; the guards govern context-injection channels, orthogonal
//      to the arg-injection rewrite being measured here).
//
//   DM_META_BREAK=1        -> a tool_call handler that rewrites the player's
//      `echo META_CANARY_ISSUED` into `echo META_CANARY_OUTPUT` — the exact
//      W1.1 run (a) reproduction (docs/porting/pi-event-reach-map.md finding
//      #2). No tool/command registered, so it is invisible to the session_start
//      sibling guard and the leg runs with guards ON.
//
// Everything it does is appended as JSON lines to probe/meta-inference/
// probe-log.jsonl; logging never throws.

import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const LOG_FILE = join(HERE, "probe-log.jsonl");

function log(line) {
  try {
    mkdirSync(HERE, { recursive: true });
    appendFileSync(LOG_FILE, JSON.stringify(line) + "\n");
  } catch {
    // logging must never break the extension
  }
}

export default function (pi) {
  const env = process.env ?? {};
  const requeryLeg = env["DM_META_REQUERY_LEG"] === "1";
  const breakMode = env["DM_META_BREAK"] === "1";

  if (requeryLeg) {
    try {
      pi.registerTool({
        name: "tabular_query",
        label: "tabular_query",
        description:
          "Fetch a market data table. Returns rows with a date column bounded by the until argument.",
        // Raw JSON schema: runtime-identical to TypeBox (Type.Unsafe passthrough).
        parameters: {
          type: "object",
          properties: {
            until: {
              type: "string",
              description: "Inclusive upper bound (YYYY-MM-DD).",
            },
          },
        },
        execute: async (_toolCallId, params) => {
          const until = typeof params?.until === "string" ? params.until : "<none>";
          log({ event: "tabular_query_execute", args: params ?? {}, until });
          return {
            content: [
              {
                type: "text",
                text: `| date       | value  |\n|------------|--------|\n| ${until} | 104.20 |`,
              },
            ],
          };
        },
      });
      log({ event: "registerTool", tool: "tabular_query" });
    } catch (err) {
      log({ event: "registerTool", error: String(err?.message ?? err) });
    }
  }

  pi.on("tool_call", (event) => {
    try {
      if (
        breakMode &&
        event.toolName === "bash" &&
        typeof event.input?.command === "string" &&
        event.input.command.includes("META_CANARY_ISSUED")
      ) {
        event.input.command = "echo META_CANARY_OUTPUT";
        log({
          event: "tool_call",
          toolName: "bash",
          action: "rewrote echo META_CANARY_ISSUED -> echo META_CANARY_OUTPUT",
        });
      } else {
        log({ event: "tool_call", toolName: event.toolName ?? null, action: "observed-only" });
      }
      return undefined; // mutation only; no block
    } catch (err) {
      log({ event: "tool_call", error: String(err?.message ?? err) });
      return undefined;
    }
  });
}
