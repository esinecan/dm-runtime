// guard-adapter.mjs — W3.4 probe-side wiring of the channel guards.
// A minimal pi extension that loads the BUILT adapter guards
// (dist/adapters/pi/channels.js) so the live probe exercises the real module,
// not a copy. Not the full DM adapter (tool_call/tool_result/payload handlers
// live in request.ts/result.ts/payload.ts and are wired by the runner in a
// later wave); it owns the four W3.4 channels.
//
// Env: DM_ASOF (default 2026-06-01), DM_DISABLE_CHANNEL_GUARDS (break knob,
// handled inside channels.ts).

import { createChannelGuards } from "../../dist/adapters/pi/channels.js";

export default function (pi) {
  const guards = createChannelGuards({
    asof: process.env.DM_ASOF ?? "2026-06-01",
    logger: (m) => console.error(`[dm-guard] ${m}`),
    // Default failClose calls ctx.shutdown(); we just make it loud.
    getCommands: () => {
      try {
        return pi.getCommands();
      } catch {
        return [];
      }
    },
    getAllTools: () => {
      try {
        return pi.getAllTools();
      } catch {
        return [];
      }
    },
  });

  pi.on("before_agent_start", (event) => guards.onBeforeAgentStart(event));
  pi.on("context", (event) => guards.onContext(event));
  pi.on("resources_discover", () => guards.onResourcesDiscover());
  pi.on("session_start", (event, ctx) => guards.onSessionStart(event, ctx));
}
