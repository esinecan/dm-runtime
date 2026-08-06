import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { CallToolResult, ListToolsResult, Tool } from "@modelcontextprotocol/sdk/types.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import process from "node:process";

/**
 * Minimal MCP stdio server used by the dm-runtime test suite and the example
 * config. Exposes two trivial tools (`echo`, `add`) and counts received calls in a
 * file whose path comes from the STUB_COUNTER_FILE env var, so tests can assert on
 * call counts (e.g. to prove a cache hit never reached the downstream).
 */
async function main(): Promise<void> {
  const counterFile = process.env["STUB_COUNTER_FILE"];
  let count = 0;
  if (counterFile !== undefined && existsSync(counterFile)) {
    count = Number(readFileSync(counterFile, "utf8")) || 0;
  }

  function bump(): void {
    count += 1;
    if (counterFile !== undefined) {
      mkdirSync(dirname(counterFile), { recursive: true });
      writeFileSync(counterFile, String(count), "utf8");
    }
  }

  const server = new Server(
    { name: "dm-runtime-stub", version: "0.1.0" },
    { capabilities: { tools: {} } },
  );

  server.setRequestHandler(ListToolsRequestSchema, async (): Promise<ListToolsResult> => {
    const tools: Tool[] = [
      {
        name: "echo",
        description: "Echo back the message text.",
        inputSchema: {
          type: "object",
          properties: { message: { type: "string" } },
          required: ["message"],
        },
      },
      {
        name: "add",
        description: "Add two integers and return the sum.",
        inputSchema: {
          type: "object",
          properties: {
            a: { type: "integer" },
            b: { type: "integer" },
          },
          required: ["a", "b"],
        },
      },
    ];
    return { tools };
  });

  server.setRequestHandler(
    CallToolRequestSchema,
    async (request): Promise<CallToolResult> => {
      bump();
      const name = request.params.name;
      const args = request.params.arguments ?? {};
      if (name === "echo") {
        const message = String(args["message"] ?? "");
        const result: CallToolResult = {
          content: [{ type: "text", text: message }],
        };
        return result;
      }
      if (name === "add") {
        const a = Number(args["a"] ?? 0);
        const b = Number(args["b"] ?? 0);
        const result: CallToolResult = {
          content: [{ type: "text", text: String(a + b) }],
        };
        return result;
      }
      const result: CallToolResult = {
        content: [{ type: "text", text: `unknown tool: ${name}` }],
        isError: true,
      };
      return result;
    },
  );

  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  process.stderr.write(`dm-runtime-stub: fatal: ${(err as Error).message}\n`);
  process.exit(1);
});
