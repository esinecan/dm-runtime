/**
 * Shared in-flight registry for the pi adapter (W3.2 / G1.1).
 *
 * The request handler (`tool_call`, W3.1) records the plan context of every
 * FORWARDED call (passthrough / requery) keyed on pi's `toolCallId` — present on
 * both `ToolCallEvent` and `ToolResultEvent` (pi 0.84.1
 * dist/core/extensions/types.d.ts, ToolCallEventBase / ToolResultEventBase) —
 * and the result handler (`tool_result`, W3.2) consumes + deletes the entry.
 *
 * Reroute and deny never register: those calls completed inside the `tool_call`
 * handler (blocked calls do not fire `tool_result`; see the interaction probe in
 * docs/porting/pi-event-reach-map.md).
 *
 * Bounded: entries are deleted on consume, and a capacity cap evicts the oldest
 * entry (insertion order) so a burst of forwarded calls whose `tool_result`
 * never fires (pi crash, early termination) cannot leak memory.
 */

/** What the result handler needs about one forwarded call. */
export interface InFlightEntry {
  /** Exposed (pi) tool name — cache-key and tiermap-reclassification basis. */
  toolName: string;
  /**
   * Snapshot of the POST-MUTATION input the real tool executed with (requery
   * bounds already injected). Copied at record time so later in-place edits by
   * other `tool_call` handlers cannot change the cache-key basis retroactively.
   */
  args: Record<string, unknown>;
}

/** Default cap: comfortably above any plausible concurrent forwarded batch. */
export const IN_FLIGHT_CAPACITY_DEFAULT = 128;

export class InFlightRegistry {
  private readonly entries = new Map<string, InFlightEntry>();

  constructor(
    private readonly capacity: number = IN_FLIGHT_CAPACITY_DEFAULT,
  ) {}

  get size(): number {
    return this.entries.size;
  }

  /**
   * Record the plan context for a forwarded call. Evicts the oldest entry when
   * at capacity (an unfired tool_result loses its context — the result handler
   * then treats the late result as unknown and passes it through governed-only
   * fail-open, which is safe; it never loses a write-through opportunity for a
   * call that DID fire, because consume deletes first).
   */
  record(toolCallId: string, entry: InFlightEntry): void {
    if (
      this.entries.size >= this.capacity &&
      !this.entries.has(toolCallId)
    ) {
      const oldest = this.entries.keys().next();
      if (!oldest.done) {
        this.entries.delete(oldest.value);
      }
    }
    this.entries.set(toolCallId, entry);
  }

  /** Take (and delete) the entry for a call id. Second consume returns undefined. */
  consume(toolCallId: string): InFlightEntry | undefined {
    const entry = this.entries.get(toolCallId);
    if (entry !== undefined) {
      this.entries.delete(toolCallId);
    }
    return entry;
  }
}
