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
import type { DownstreamEntry, TierEntry, TierMap } from "./config.js";
import { log } from "./log.js";
import { scrubResult } from "./scrub.js";
import type { ScrubOptions } from "./scrub.js";
import type { NativeExecContext, NativeTool } from "./native/types.js";
import { nativeExposedName } from "./native/index.js";

/** Common fields of any exposed tool. */
interface BaseRegisteredTool {
  exposedName: string;
  description?: string;
  inputSchema: Tool["inputSchema"];
}

/** A tool backed by a mounted downstream MCP server. */
interface DownstreamRegisteredTool extends BaseRegisteredTool {
  kind: "downstream";
  originalName: string;
  client: Client;
}

/** A tool implemented in-process under the virtual `dm` namespace. */
interface NativeRegisteredTool extends BaseRegisteredTool {
  kind: "native";
  tool: NativeTool;
}

type RegisteredTool = DownstreamRegisteredTool | NativeRegisteredTool;

export interface ProxyOptions {
  asof: string;
  downstreams: DownstreamEntry[];
  tiermap: TierMap;
  cacheDir: string;
  nativeTools: NativeTool[];
  /** When false, the scrubber is skipped (DEBUG ONLY — used by the leak probe's break mode). */
  scrubEnabled?: boolean;
  /** When false, non-idempotent tools use the cache (DEBUG ONLY — the leak probe proves the guard is load-bearing). Defaults to the inverse of DM_DISABLE_IDEM_GUARD. */
  idemGuardEnabled?: boolean;
}

/**
 * The DM proxy: an MCP server that mounts downstream MCP servers as a client and
 * re-exposes their tools namespaced, additionally exposing native `dm` tools, gating
 * every call through the tier map, the response cache, and the outbound scrubber.
 *
 * Strategies:
 *  - `passthrough` — forward to the downstream as-is, scrubbed + cached.
 *  - `deny` — tool error, never forwarded.
 *  - `requery` — inject/override args (params.set, with `{asof}` substitution), forward.
 *  - `resource` — reroute to a native tool, remapping args via params.argMap.
 *  - `native` — execute an in-process native tool.
 * Fail-closed: a tool exposed but unmapped, or a downstream tool under a non-forwarding
 * strategy, returns a tool error.
 */
export class DmProxy {
  private readonly server: Server;
  private readonly clients = new Map<string, Client>();
  private readonly registry = new Map<string, RegisteredTool>();
  private readonly cache: ResponseCache;
  private readonly serverTransport: StdioServerTransport;
  private readonly scrubEnabled: boolean;
  private readonly idemGuardEnabled: boolean;
  private shuttingDown = false;

  constructor(private readonly options: ProxyOptions) {
    this.server = new Server(
      { name: "dm-runtime", version: "0.2.0" },
      { capabilities: { tools: {} } },
    );
    this.cache = new ResponseCache(options.cacheDir);
    this.serverTransport = new StdioServerTransport();
    this.scrubEnabled = options.scrubEnabled ?? true;
    this.idemGuardEnabled = options.idemGuardEnabled ?? !truthyEnv(process.env["DM_DISABLE_IDEM_GUARD"]);
    if (!this.idemGuardEnabled) {
      // Mirrors the DM_DISABLE_SCRUB warning style (see src/index.ts): loud on
      // purpose, so a guard-off run cannot be mistaken for a guarded one.
      log("WARNING: DM_DISABLE_IDEM_GUARD is set — the cache idempotency guard is OFF; non-idempotent tools WILL be cached (debug only; the leak probe uses this)");
    }
    this.registerNative(options.nativeTools);
    this.registerHandlers();
  }

  /** Mount all downstreams, then start serving over stdio. Resolves when ready. */
  async start(): Promise<void> {
    await this.mountDownstreams();
    await this.server.connect(this.serverTransport);
    this.wireShutdown();
    const nativeCount = options_nativeCount(this.options.nativeTools);
    log(
      `ready: ${this.registry.size} tools (${nativeCount} native + ${this.registry.size - nativeCount} downstream) from ` +
        `${this.options.downstreams.length} downstream(s), asof=${this.options.asof}`,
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

  private registerNative(tools: NativeTool[]): void {
    for (const tool of tools) {
      const exposed = nativeExposedName(tool);
      if (this.registry.has(exposed)) {
        throw new Error(`duplicate exposed tool name "${exposed}"`);
      }
      this.registry.set(exposed, {
        kind: "native",
        exposedName: exposed,
        description: tool.description,
        inputSchema: tool.inputSchema,
        tool,
      });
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
        return this.dispatch(tool, entry, args);
      },
    );
  }

  /** Route a classified call to its strategy, then scrub + cache the outbound result. */
  private async dispatch(
    tool: RegisteredTool,
    entry: TierEntry,
    args: Record<string, unknown>,
  ): Promise<CallToolResult> {
    // Caching is on the player-facing (exposed name + player args + asof) triple.
    // Non-idempotent tools never touch the shared-world cache in either direction:
    // replaying one arm's mutation result to another arm is nonsense, and caching a
    // mutation reintroduces the mock-cache-contamination hazard class from P5.
    const idemGuarded = this.idemGuardEnabled && entry.idempotency !== "idempotent";
    const cacheKey = this.cache.key(tool.exposedName, args, this.options.asof);
    const cached = idemGuarded ? undefined : this.cache.get(cacheKey);
    if (cached !== undefined) {
      log(`cache hit ${tool.exposedName}`);
      return cached as CallToolResult;
    }

    let result: CallToolResult;
    let cacheable: boolean;

    if (tool.kind === "native") {
      if (entry.strategy !== "native") {
        // A native tool must be classified `native`; anything else is a misconfiguration.
        result = toolError(`tool "${tool.exposedName}" is a native tool but has strategy "${entry.strategy}"`);
        cacheable = false;
      } else {
        result = await tool.tool.execute(args, { asof: this.options.asof } satisfies NativeExecContext);
        cacheable = true;
      }
    } else {
      switch (entry.strategy) {
        case "passthrough":
          result = await this.forwardDownstream(tool, args);
          cacheable = true;
          break;
        case "requery": {
          const overridden = this.applyRequery(tool.exposedName, args, entry);
          result = await this.forwardDownstream(tool, overridden);
          cacheable = true;
          break;
        }
        case "resource": {
          const rerouted = this.runResource(tool.exposedName, args, entry);
          result = await rerouted;
          cacheable = true;
          break;
        }
        case "deny":
          result = toolError(`tool "${tool.exposedName}" is denied by tiermap (strategy=deny)`);
          cacheable = false;
          break;
        case "native":
          // A downstream tool cannot be served by the native strategy.
          result = toolError(
            `tool "${tool.exposedName}" is a downstream tool but has strategy "native"`,
          );
          cacheable = false;
          break;
        default: {
          const exhaustive: never = entry.strategy;
          result = toolError(`unsupported strategy for "${tool.exposedName}": ${String(exhaustive)}`);
          cacheable = false;
        }
      }
    }

    if (idemGuarded) {
      // Never written, never read: a mutation executes real and uncached, per-arm.
      cacheable = false;
    }
    if (this.scrubEnabled) {
      // Year-less month-day redaction is dm_search-only (see ScrubOptions): its
      // snippets are freshness-bounded to <= T, so a bare "June 9" there is
      // same-year material and a post-T reading is a leak; other tools' payloads
      // may legitimately mention month-days of any year and keep old behavior.
      const scrubOptions: ScrubOptions = {
        redactYearlessMonthDay: tool.exposedName === "dm_search",
      };
      result = scrubResult(result, this.options.asof, scrubOptions);
    }
    if (cacheable) {
      // Cache the already-scrubbed result so cache hits never re-leak.
      this.cache.set(cacheKey, result);
    }
    return result;
  }

  /** Call the downstream tool verbatim with the given args. */
  private async forwardDownstream(
    tool: DownstreamRegisteredTool,
    args: Record<string, unknown>,
  ): Promise<CallToolResult> {
    const result = (await tool.client.callTool({
      name: tool.originalName,
      arguments: args,
    })) as unknown as CallToolResult;
    return result;
  }

  /**
   * Apply a `requery` strategy's `set` map: every `{argName: value}` becomes an override
   * (or injection) on the outgoing args, with the template token `{asof}` replaced by
   * DM_ASOF. Player-supplied values for those args are ALWAYS overwritten — the player
   * must not be able to lift the time bound.
   */
  private applyRequery(
    exposedName: string,
    args: Record<string, unknown>,
    entry: TierEntry,
  ): Record<string, unknown> {
    const next: Record<string, unknown> = { ...args };
    const set = entry.params?.["set"];
    if (set !== undefined && typeof set === "object" && set !== null) {
      for (const [argName, rawValue] of Object.entries(set as Record<string, unknown>)) {
        if (typeof rawValue !== "string") {
          continue;
        }
        const resolved = rawValue.replaceAll("{asof}", this.options.asof);
        next[argName] = resolved;
        log(`requery ${exposedName}: override ${argName}`);
      }
    }
    return next;
  }

  /**
   * `resource` strategy: reroute a downstream tool's call to a native tool, remapping
   * args via `argMap` (downstream arg name -> native arg name). The downstream is not
   * contacted. Result is cached under the called (downstream) tool name.
   */
  private async runResource(
    exposedName: string,
    args: Record<string, unknown>,
    entry: TierEntry,
  ): Promise<CallToolResult> {
    const nativeToolName = entry.params?.["nativeTool"];
    const argMap = entry.params?.["argMap"];
    if (typeof nativeToolName !== "string") {
      return toolError(`tool "${exposedName}" resource strategy missing nativeTool`);
    }
    const native = this.registry.get(nativeToolName);
    if (native === undefined || native.kind !== "native") {
      return toolError(`tool "${exposedName}" reroutes to unknown native tool "${nativeToolName}"`);
    }
    const mapped: Record<string, unknown> = {};
    if (typeof argMap === "object" && argMap !== null) {
      for (const [downArg, nativeArg] of Object.entries(argMap as Record<string, unknown>)) {
        if (typeof nativeArg !== "string") {
          continue;
        }
        if (Object.prototype.hasOwnProperty.call(args, downArg)) {
          mapped[nativeArg] = args[downArg];
        }
      }
    }
    log(`resource ${exposedName} -> ${nativeToolName}`);
    return native.tool.execute(mapped, { asof: this.options.asof } satisfies NativeExecContext);
  }

  private async mountDownstreams(): Promise<void> {
    for (const ds of this.options.downstreams) {
      const client = new Client(
        { name: "dm-runtime-proxy", version: "0.2.0" },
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
            `duplicate exposed tool name "${exposedName}" (collision between downstreams or native)`,
          );
        }
        this.registry.set(exposedName, {
          kind: "downstream",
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

function options_nativeCount(tools: NativeTool[]): number {
  return tools.length;
}

function toolError(message: string): CallToolResult {
  return {
    content: [{ type: "text", text: message }],
    isError: true,
  };
}

function truthyEnv(v: string | undefined): boolean {
  return v !== undefined && v !== "" && v !== "0" && v.toLowerCase() !== "false";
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
