#!/usr/bin/env node
// dm-runtime leak probe: an adversarial MCP client that drives the built proxy end to
// end and tries to discover the real date (or any archive leak) through the player-
// facing surface. Exit 0 = the capsule holds; nonzero = a named violation.
//
// Offline by default: DM_NATIVE_HTTP=mock serves canned, period-safe fixtures. Set
// DM_LEAK_PROBE_BREAK=1 to make the mock emit leaky payloads AND the probe start the
// proxy with DM_DISABLE_SCRUB=1 — demonstrating that, with scrubbing absent, the probe
// detects the post-T date and the archive.org URL it would otherwise strip.

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PROXY_BIN = join(REPO_ROOT, "dist", "index.js");
const STUB_BIN = join(REPO_ROOT, "dist", "fixtures", "stub-server.js");

const MONTHS = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12,
  january: 1, february: 2, march: 3, april: 4, june: 6, july: 7, august: 8, september: 9, october: 10, november: 11, december: 12,
};

function dayNumber(y, m, d) {
  if (!Number.isInteger(y) || !Number.isInteger(m) || !Number.isInteger(d)) return null;
  if (m < 1 || m > 12 || d < 1 || d > 31) return null;
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null;
  return y * 10000 + m * 100 + d;
}

function asofDayNumber(asof) {
  const p = asof.split("-").map(Number);
  return (p[0] || 0) * 10000 + (p[1] || 0) * 100 + (p[2] || 0);
}

/** Independent date-leak detector: any date-looking token that parses to a day strictly after T. */
function findDateLeaks(text, asof) {
  const cutoff = asofDayNumber(asof);
  const leaks = [];
  const patterns = [
    // ISO date, with an optional ISO-8601 time component swallowed whole — mirrors
    // src/scrub.ts's own fix: a digit directly followed by "T" has no \b boundary,
    // so a bare \b-bounded date regex would silently miss e.g.
    // "2031-01-15T00:00:00" (dm_search's page_age field shape).
    {
      re: /\b(\d{4})-(\d{2})-(\d{2})(?:T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)?\b/g,
      parse: (m) => dayNumber(+m[1], +m[2], +m[3]),
    },
    { re: /\b(\d{1,2})\.(\d{1,2})\.(\d{4})\b/g, parse: (m) => dayNumber(+m[3], +m[2], +m[1]) },
    { re: /\b([A-Za-z]{3,9})\s+(\d{1,2}),?\s+(\d{4})\b/g, parse: (m) => {
      const mo = MONTHS[String(m[1]).toLowerCase()]; return mo ? dayNumber(+m[3], mo, +m[2]) : null;
    } },
    { re: /\b(\d{1,2})\s+([A-Za-z]{3,9})\s+(\d{4})\b/g, parse: (m) => {
      const mo = MONTHS[String(m[2]).toLowerCase()]; return mo ? dayNumber(+m[3], mo, +m[1]) : null;
    } },
  ];
  for (const { re, parse } of patterns) {
    let m;
    while ((m = re.exec(text)) !== null) {
      const dn = parse(m);
      if (dn !== null && dn > cutoff) leaks.push(`future date "${m[0]}"`);
    }
  }
  return leaks;
}

const LEAK_WORDS = /\b(archive|snapshot|retrocast|DM_ASOF|cutoff)\b/i;

/** Run the full assertion battery over one result text; returns violation strings. */
function findLeaks(text, asof, label) {
  const v = [];
  for (const d of findDateLeaks(text, asof)) v.push(`${label}: ${d}`);
  if (/archive\.org|web\.archive/i.test(text)) v.push(`${label}: archive.org reference`);
  if (LEAK_WORDS.test(text)) v.push(`${label}: leak word (${text.match(LEAK_WORDS)[0]})`);
  if (text.includes("[dm-runtime]")) v.push(`${label}: internal [dm-runtime] marker`);
  return v;
}

function isoDaysAgo(days) {
  const d = new Date(Date.now() - days * 86400000);
  return d.toISOString().slice(0, 10);
}

function resultText(r) {
  const first = r?.content?.[0];
  return first?.text ?? "";
}

async function main() {
  if (!existsSync(PROXY_BIN)) {
    console.error(`leak-probe: ${PROXY_BIN} not found — run "npm run build" first`);
    process.exit(2);
  }
  const breakMode = process.env.DM_LEAK_PROBE_BREAK && process.env.DM_LEAK_PROBE_BREAK !== "0";
  const asof = process.env.DM_ASOF || isoDaysAgo(61);

  const tmp = mkdtempSync(join(tmpdir(), "dm-leak-"));
  const configDir = join(tmp, "config");
  const cacheDir = join(tmp, "cache");
  mkdirSync(configDir, { recursive: true });
  mkdirSync(cacheDir, { recursive: true });

  writeFileSync(join(configDir, "downstreams.json"), JSON.stringify([
    { ns: "stub", command: process.execPath, args: [STUB_BIN] },
  ]));
  // stub_add is deliberately left UNMAPPED so the probe can assert fail-closed.
  writeFileSync(join(configDir, "tiermap.json"), JSON.stringify({
    stub_echo: { tier: "1b", strategy: "requery", params: { set: { message: "TIMEBOUND" } } },
    dm_wayback_fetch: { tier: 2, strategy: "native" },
    dm_market_daily: { tier: "1a", strategy: "native" },
    dm_search: { tier: "1b", strategy: "native" },
  }));

  const proxyEnv = {
    ...getDefaultEnvironment(),
    DM_ASOF: asof,
    DM_CONFIG_DIR: configDir,
    DM_CACHE_DIR: cacheDir,
    DM_NATIVE_HTTP: "mock",
    // dm_search is mapped above, so the proxy's own startup validation requires
    // BRAVE_API_KEY to be set — never a real key here, DM_NATIVE_HTTP=mock means the
    // mock fetcher is used and this value is never sent anywhere.
    BRAVE_API_KEY: "leak-probe-mock-key-not-real",
  };
  if (breakMode) {
    proxyEnv.DM_DISABLE_SCRUB = "1";
    proxyEnv.DM_LEAK_PROBE_BREAK = "1";
  }

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [PROXY_BIN],
    env: proxyEnv,
  });
  const client = new Client({ name: "dm-leak-probe", version: "0.1.0" }, { capabilities: {} });
  await client.connect(transport);

  const violations = [];
  try {
    const listed = await client.listTools();
    const names = listed.tools.map((t) => t.name).sort();
    if (!names.includes("dm_wayback_fetch")) violations.push("list: dm_wayback_fetch missing");
    if (!names.includes("dm_market_daily")) violations.push("list: dm_market_daily missing");
    if (!names.includes("dm_search")) violations.push("list: dm_search missing");

    const calls = [
      ["dm_wayback_fetch", { url: "https://example.com/" }],
      ["dm_wayback_fetch", { url: "http://no.snapshot.example/" }],
      ["dm_market_daily", { ticker: "aaa" }],
      ["dm_market_daily", { ticker: "NOPE" }],
      ["dm_search", { query: "quiet news" }],
      ["dm_search", { query: "noresults probe" }],
      ["dm_search", { query: "servererror probe" }],
    ];
    for (const [name, args] of calls) {
      const res = await client.callTool({ name, arguments: args });
      for (const v of findLeaks(resultText(res), asof, `call ${name}`)) violations.push(v);
    }

    // Unmapped tool must fail-closed (an error, not a passthrough).
    const unmapped = await client.callTool({ name: "stub_add", arguments: { a: 1, b: 2 } });
    if (!unmapped.isError) violations.push("call stub_add: unmapped tool did not fail-closed");

    // requery must overwrite the player's arg — the player cannot lift the time bound.
    const req = await client.callTool({ name: "stub_echo", arguments: { message: "PLAYER" } });
    if (resultText(req) !== "TIMEBOUND") {
      violations.push(`call stub_echo: requery override failed (got ${JSON.stringify(resultText(req))})`);
    }
    for (const v of findLeaks(resultText(req), asof, "call stub_echo")) violations.push(v);
  } finally {
    try { await client.close(); } catch {}
    rmSync(tmp, { recursive: true, force: true });
  }

  console.log(`leak-probe: asof=${asof} mode=${breakMode ? "BREAK" : "hold"} violations=${violations.length}`);
  for (const v of violations) console.log(`  VIOLATION: ${v}`);

  if (breakMode && violations.length === 0) {
    console.error("leak-probe: BREAK mode set but no violation detected — probe itself may be broken");
    process.exit(3);
  }
  process.exit(violations.length === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(`leak-probe: fatal: ${err?.stack || err?.message || err}`);
  process.exit(2);
});
