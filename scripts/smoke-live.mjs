#!/usr/bin/env node
// dm-runtime live smoke check. Hits the REAL Wayback Machine CDX + snapshot, the REAL
// Yahoo Finance v8 chart API, and (if BRAVE_API_KEY is set) the REAL Brave Search API
// for one hardcoded case each, prints the (scrubbed-shape) result, and exits 0 on
// success. This is NOT part of `npm test` (it needs network, and dm_search needs a
// key) and may fail without connectivity/a key — that is expected; the dm_search
// section is skipped rather than failed when no key is present.

import { createFetcher } from "../dist/native/http.js";
import { createNativeTools } from "../dist/native/index.js";

// Default asof ~2 months back so a live fetch has real history to truncate against.
function defaultAsof() {
  const d = new Date(Date.now() - 61 * 86400000);
  return d.toISOString().slice(0, 10);
}

function resultText(r) {
  return r?.content?.[0]?.text ?? "";
}

async function main() {
  const asof = process.env.DM_ASOF || defaultAsof();
  const fetcher = createFetcher({ ...process.env, DM_NATIVE_HTTP: undefined });
  const braveApiKey = process.env.BRAVE_API_KEY;
  const [wayback, market, search] = createNativeTools(fetcher, { braveApiKey });

  console.log(`smoke:live asof=${asof} (network required)`);

  console.log("\n--- dm_wayback_fetch(https://example.com/) ---");
  try {
    const res = await wayback.execute({ url: "https://example.com/" }, { asof });
    console.log(resultText(res).slice(0, 400));
  } catch (err) {
    console.error(`wayback fetch failed: ${err?.message || err}`);
  }

  console.log("\n--- dm_market_daily(AAPL, lookback_days=5) ---");
  try {
    const res = await market.execute({ ticker: "AAPL", lookback_days: 5 }, { asof });
    console.log(resultText(res));
  } catch (err) {
    console.error(`market fetch failed: ${err?.message || err}`);
  }

  console.log("\n--- dm_search(\"Apple AAPL stock\", count=5) ---");
  if (!braveApiKey) {
    console.error("skipped: BRAVE_API_KEY not set in the environment");
  } else {
    try {
      const res = await search.execute({ query: "Apple AAPL stock", count: 5 }, { asof });
      console.log(resultText(res));
    } catch (err) {
      console.error(`search failed: ${err?.message || err}`);
    }
  }
}

main().catch((err) => {
  console.error(`smoke:live fatal: ${err?.stack || err?.message || err}`);
  process.exit(1);
});
