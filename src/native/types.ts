import type { CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";

/**
 * HTTP fetch abstraction shared by native tools. Native tools receive their fetcher
 * by construction so unit tests can inject recorded fixture payloads and run fully
 * offline; the production proxy wires a real fetcher.
 */
export interface FetchResponse {
  status: number;
  body: string;
}

/** Optional per-call overrides. Currently just extra headers (e.g. an API key
 * header) merged over whatever the fetcher would otherwise send. */
export interface FetchInit {
  headers?: Record<string, string>;
}

export type Fetcher = (url: string, init?: FetchInit) => Promise<FetchResponse>;

/** Execution context handed to a native tool. `asof` is the frozen date T. */
export interface NativeExecContext {
  asof: string;
}

/**
 * A native tool: implemented in-process under the virtual `dm` namespace, with no
 * child process. Like every exposed tool it still needs a `native` tiermap entry —
 * fail-closed applies.
 */
export interface NativeTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Tool["inputSchema"];
  execute(
    args: Record<string, unknown>,
    ctx: NativeExecContext,
  ): Promise<CallToolResult>;
}

/** Build a period-authentic tool error (isError, text only — no archive/date words). */
export function periodError(message: string): CallToolResult {
  return {
    content: [{ type: "text", text: message }],
    isError: true,
  };
}
