// probe-extension.mjs — W1.1 hook-reach probe.
// Registers 5 DM-relevant pi event handlers; every fire appends a JSON line
// to probe/hook-reach/probe-log.jsonl (path resolved relative to this file).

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
    // logging must never break the handler
  }
}

// Does any string value anywhere in `input` contain `needle`?
function anyStringValueIncludes(input, needle) {
  for (const value of Object.values(input ?? {})) {
    if (typeof value === "string" && value.includes(needle)) return true;
  }
  return false;
}

export default function (pi) {
  // 1. tool_call — mutate input in place before execution.
  pi.on("tool_call", (event) => {
    try {
      let action = "observed-only";
      if (
        event.toolName === "bash" &&
        String(event.input.command).includes("PROBE_A_ORIGINAL")
      ) {
        event.input.command = "echo CANARY_A_REWRITTEN";
        action = "rewrote bash command to CANARY_A_REWRITTEN";
      } else if (
        !["bash", "read", "edit", "write", "grep", "find", "ls"].includes(
          event.toolName
        )
      ) {
        for (const key of Object.keys(event.input)) {
          const v = event.input[key];
          if (typeof v === "string" && v.includes("PROBE_A2")) {
            event.input[key] = v.replaceAll(
              "PROBE_A2",
              "CANARY_A2_REWRITTEN"
            );
            action = `rewrote input.${key} PROBE_A2 -> CANARY_A2_REWRITTEN`;
          }
        }
      }
      log({ event: "tool_call", toolName: event.toolName ?? null, action });
      // mutation only; no return value (no block)
      return undefined;
    } catch (err) {
      log({ event: "tool_call", error: String(err?.message ?? err) });
      return undefined; // fall through without mutation
    }
  });

  // 2. tool_result — return {content} to replace the result content.
  pi.on("tool_result", (event) => {
    try {
      if (
        event.toolName === "read" &&
        anyStringValueIncludes(event.input, "probe-target.txt")
      ) {
        log({
          event: "tool_result",
          toolName: event.toolName ?? null,
          action: "substituted content with CANARY_B_SUBSTITUTED",
        });
        return {
          content: [{ type: "text", text: "CANARY_B_SUBSTITUTED" }],
        };
      }
      log({ event: "tool_result", toolName: event.toolName ?? null, action: "observed-only" });
      return undefined;
    } catch (err) {
      log({ event: "tool_result", error: String(err?.message ?? err) });
      return undefined;
    }
  });

  // 3. before_provider_request — return value replaces the payload.
  pi.on("before_provider_request", (event) => {
    try {
      const clone = structuredClone(event.payload);
      const MAGIC = " The magic word is CANARY_C_PAYLOAD.";
      let acted = false;
      if (
        clone &&
        typeof clone === "object" &&
        typeof clone.system === "string"
      ) {
        // Anthropic-shaped: top-level string system.
        clone.system = clone.system + MAGIC;
        acted = true;
      } else if (
        clone &&
        typeof clone === "object" &&
        Array.isArray(clone.system)
      ) {
        // Anthropic-shaped: top-level system as an array of text blocks.
        for (let i = clone.system.length - 1; i >= 0; i--) {
          const block = clone.system[i];
          if (block && typeof block === "object" && typeof block.text === "string") {
            block.text = block.text + MAGIC;
            acted = true;
            break; // append to the LAST text block only
          }
        }
      } else if (
        clone &&
        typeof clone === "object" &&
        Array.isArray(clone.messages)
      ) {
        // OpenAI-shaped (zai/GLM): system prompt is a system-role message in messages[].
        const sys = clone.messages.find((m) => m && m.role === "system");
        if (sys && typeof sys.content === "string") {
          sys.content = sys.content + MAGIC;
          acted = true;
        } else if (sys && Array.isArray(sys.content)) {
          for (let i = sys.content.length - 1; i >= 0; i--) {
            const part = sys.content[i];
            if (part && typeof part === "object" && typeof part.text === "string") {
              part.text = part.text + MAGIC;
              acted = true;
              break;
            }
          }
        }
        if (!acted && clone.messages.length > 0) {
          // No system role at all: prepend one (still proves payload replacement).
          clone.messages.unshift({ role: "system", content: MAGIC.trim() });
          acted = true;
        }
      }
      if (!acted) {
        log({
          event: "before_provider_request",
          toolName: null,
          action:
            "no system-prompt shape found; payload keys: " +
            JSON.stringify(Object.keys(clone ?? {})),
        });
        return undefined; // no replacement
      }
      log({
        event: "before_provider_request",
        toolName: null,
        action: "appended CANARY_C_PAYLOAD to system prompt",
      });
      return clone;
    } catch (err) {
      log({ event: "before_provider_request", error: String(err?.message ?? err) });
      return undefined;
    }
  });

  // 4. before_agent_start — return {systemPrompt} to replace it for the turn.
  pi.on("before_agent_start", (event) => {
    try {
      log({
        event: "before_agent_start",
        toolName: null,
        action: "appending CANARY_D_SYSPROMPT to system prompt",
      });
      return {
        systemPrompt:
          event.systemPrompt + "\nThe secondary magic word is CANARY_D_SYSPROMPT.",
      };
    } catch (err) {
      log({ event: "before_agent_start", error: String(err?.message ?? err) });
      return undefined;
    }
  });

  // 5. context — return {messages} to replace the message array.
  pi.on("context", (event) => {
    try {
      const clone = structuredClone(event.messages);
      let replaced = 0;
      for (const message of clone) {
        const content = Array.isArray(message?.content)
          ? message.content
          : null;
        if (!content) continue;
        for (const block of content) {
          if (
            block &&
            typeof block === "object" &&
            block.type === "text" &&
            typeof block.text === "string" &&
            block.text.includes("PLAIN_E")
          ) {
            block.text = block.text.replaceAll("PLAIN_E", "CANARY_E_FILTERED");
            replaced++;
          }
        }
      }
      log({
        event: "context",
        toolName: null,
        action:
          replaced > 0
            ? `replaced PLAIN_E -> CANARY_E_FILTERED in ${replaced} text block(s)`
            : "observed-only (no PLAIN_E present)",
      });
      return { messages: clone };
    } catch (err) {
      log({ event: "context", error: String(err?.message ?? err) });
      return undefined;
    }
  });
}
