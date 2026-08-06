/**
 * Single stderr-based logger. The proxy speaks MCP over stdout, so all human-facing
 * diagnostics must go to stderr to avoid corrupting the protocol stream.
 */
export function log(message: string): void {
  process.stderr.write(`[dm-runtime] ${message}\n`);
}

export function logTodo(message: string): void {
  process.stderr.write(`[dm-runtime] TODO: ${message}\n`);
}
