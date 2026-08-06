import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  StdioClientTransport,
  getDefaultEnvironment,
} from "@modelcontextprotocol/sdk/client/stdio.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type {
  CallToolResult,
  ListToolsResult,
  Tool,
} from "@modelcontextprotocol/sdk/types.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { ResponseCache } from "./cache.js";
import type { DownstreamEntry, TierMap } from "./config.js";
import { log, logTodo } from "./log.js";

/**
 * A single downstream tool, re-exposed under a namespaced name.
 */
interface RegisteredTool {
  exposedName: string;
  originalName: string;
  description?: string;
  inputSchema: Tool["inputSchema"];
  client: Client;
}

export interface ProxyOptions {
  asof: string;
  downstreams: DownstreamEntry[];
  tiermap: TierMap;
  cacheDir: string;
}

/**
 * The DM proxy: an MCP server that mounts downstream MCP servers as a client and
 * re-exposes their tools namespaced, gating every call through the tier map and a
 * response cache. P1 implements only `passthrough` (cached) and `deny`;
 * `requery`/`resource` parse but execute as deny with a TODO log line.
 */
export class DmProxy {
  private readonly server: Server;
  private readonly clients = new Map<string, Client>();
  private readonly registry = new Map<string, RegisteredTool>();
  private readonly cache: ResponseCache;
  private readonly serverTransport: StdioServerTransport;
  private shuttingDown = false;

  constructor(private readonly options: ProxyOptions) {
    this.server = new Server(
      { name: "dm-runtime", version: "0.1.0" },
      { capabilities: { tools: {} } },
    );
    this.cache = new ResponseCache(options.cacheDir);
    this.serverTransport = new StdioServerTransport();
    this.registerHandlers();
  }

  /** Mount all downstreams, then start serving over stdio. Resolves when ready. */
  async start(): Promise<void> {
    await this.mountDownstreams();
    await this.server.connect(this.serverTransport);
    this.wireShutdown();
    log(
      `ready: ${this.registry.size} tools from ${this.options.downstreams.length} downstream(s), asof=${this.options.asof}`,
    );
  }

  /** Gracefully close downstreams and the server transport. Safe to call once. */
  async shutdown(): Promise<void> {
    if (this.shuttingDown) {
      return;
    }
    this.shuttingDown = true;
    try {
      await this.serverTransport.close();
    } catch {
      // transport already gone
    }
    for (const client of this.clients.values()) {
      try {
        await client.close();
      } catch {
        // downstream already gone
      }
    }
  }

  private registerHandlers(): void {
    this.server.setRequestHandler(ListToolsRequestSchema, async (): Promise<ListToolsResult> => {
      const tools: Tool[] = [];
      for (const tool of this.registry.values()) {
        tools.push({
          name: tool.exposedName,
          description: tool.description,
          inputSchema: tool.inputSchema,
        });
      }
      return { tools };
    });

    this.server.setRequestHandler(
      CallToolRequestSchema,
      async (request): Promise<CallToolResult> => {
        const name = request.params.name;
        const args = request.params.arguments ?? {};
        const tool = this.registry.get(name);
        if (tool === undefined) {
          return toolError(`unknown tool: ${name}`);
        }
        const entry = this.options.tiermap[name];
        if (entry === undefined) {
          // Fail closed: exposed but unmapped. Never a passthrough.
          return toolError(`tool "${name}" has no tiermap entry; denied (fail-closed)`);
        }
        switch (entry.strategy) {
          case "passthrough":
            return this.passthrough(tool, args);
          case "deny":
            return toolError(`tool "${name}" is denied by tiermap (strategy=deny)`);
          case "requery":
          case "resource":
            logTodo(
              `strategy "${entry.strategy}" for tool "${name}" is not implemented in P1; denying`,
            );
            return toolError(
              `tool "${name}" strategy "${entry.strategy}" not implemented in P1`,
            );
          default: {
            // Exhaustiveness guard. Should be unreachable given validation.
            const exhaustive: never = entry.strategy;
            return toolError(`unsupported strategy for "${name}": ${String(exhaustive)}`);
          }
        }
      },
    );
  }

  private async passthrough(tool: RegisteredTool, args: unknown): Promise<CallToolResult> {
    const cacheKey = this.cache.key(tool.exposedName, args, this.options.asof);
    const cached = this.cache.get(cacheKey);
    if (cached !== undefined) {
      log(`cache hit ${tool.exposedName}`);
      return cached as CallToolResult;
    }
    const result = (await tool.client.callTool({
      name: tool.originalName,
      arguments: args as Record<string, unknown> | undefined,
    })) as unknown as CallToolResult;
    this.cache.set(cacheKey, result);
    return result;
  }

  private async mountDownstreams(): Promise<void> {
    for (const ds of this.options.downstreams) {
      const client = new Client(
        { name: "dm-runtime-proxy", version: "0.1.0" },
        { capabilities: {} },
      );
      const transport = new StdioClientTransport({
        command: ds.command,
        args: ds.args ?? [],
        env: { ...getDefaultEnvironment(), ...ds.env },
        stderr: "pipe",
      });
      pipeStderr(transport, ds.ns);
      await client.connect(transport);
      this.clients.set(ds.ns, client);

      const listed = await client.listTools();
      for (const tool of listed.tools) {
        const exposedName = `${ds.ns}_${tool.name}`;
        if (this.registry.has(exposedName)) {
          throw new Error(
            `duplicate exposed tool name "${exposedName}" (collision between downstreams)`,
          );
        }
        this.registry.set(exposedName, {
          exposedName,
          originalName: tool.name,
          description: tool.description,
          inputSchema: tool.inputSchema,
          client,
        });
      }
      log(`mounted ${ds.ns}: ${listed.tools.length} tool(s)`);
    }
  }

  private wireShutdown(): void {
    // The SDK's StdioServerTransport only fires onclose on explicit close(), so we
    // detect the client disconnect (stdin EOF) ourselves and tear down downstreams.
    process.stdin.on("end", () => {
      void this.shutdown().finally(() => process.exit(0));
    });
    process.on("SIGINT", () => {
      void this.shutdown().finally(() => process.exit(0));
    });
    process.on("SIGTERM", () => {
      void this.shutdown().finally(() => process.exit(0));
    });
  }
}

function toolError(message: string): CallToolResult {
  return {
    content: [{ type: "text", text: message }],
    isError: true,
  };
}

/** Forward a downstream's stderr to our own stderr, namespaced by its prefix. */
function pipeStderr(transport: StdioClientTransport, ns: string): void {
  const stream = transport.stderr;
  if (stream === null) {
    return;
  }
  stream.on("data", (chunk: Buffer) => {
    for (const line of chunk.toString("utf8").split(/\r?\n/)) {
      if (line.length > 0) {
        process.stderr.write(`[dm-runtime:${ns}] ${line}\n`);
      }
    }
  });
}
