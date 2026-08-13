#!/usr/bin/env bash
# Rebuild the three code-bearing NotebookLM sources for the dm-runtime-chronicle
# dossier, and regenerate the technical audio overview from them.
#
# Why this exists: the dossier's original 19 sources were all prose (CHRONICLE,
# DESIGN, REVIEW, results, phase briefs) and held no implementation. A podcast
# generated from those can only be a story about the build. These three sources
# put the actual code in front of the model.
#
# NotebookLM will not ingest bare .ts uploads usefully, so each file is fenced
# inside markdown under an orienting header. The headers are load-bearing: they
# are what the generator reads to decide reading order and emphasis.
#
# Usage:  bash docs/notebooklm/build-sources.sh [--upload] [--generate]
#   (no flags)   build the three .md files into ./build/notebooklm/
#   --upload     also add/replace them in the notebook
#   --generate   also kick off the technical audio overview
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$REPO"
OUTDIR="$REPO/build/notebooklm"
mkdir -p "$OUTDIR"

NB=71329018-0782-4eb4-8d2f-1c2d6a50d2e5
NLM="C:/Users/yepis/dev/notebooklm-py/.venv/Scripts/notebooklm.exe"

emit() { # $1=file $2=lang $3=outfile
  printf '\n### `%s`\n\n```%s\n' "$1" "$2" >> "$3"
  cat "$1" >> "$3"
  printf '\n```\n' >> "$3"
}

# ---------------------------------------------------------------- 1. src tour
SRC="$OUTDIR/dm-runtime-src-tour.md"
cat > "$SRC" <<'HDR'
# dm-runtime — implementation source tour

Complete TypeScript source of the dm-runtime retrocasting proxy, in reading order.
This is the actual shipped code behind the design documents: the MCP-in-the-middle
"DM" that freezes a player agent's view of the internet at a date T so its
predictions can be scored against resolved history.

Read `proxy.ts` as the heart of the system. Everything else either feeds it
configuration, gives it a clock, gives it a cache, or gives it native tools that
can honour a time bound when a downstream MCP server cannot.

## 1. Entrypoint and configuration
HDR
emit src/index.ts ts "$SRC"
emit src/config.ts ts "$SRC"
printf '\n## 2. The proxy core — interception, tier dispatch, requery binding\n' >> "$SRC"
emit src/proxy.ts ts "$SRC"
printf '\n## 3. The clock, canonicalisation, and the shared-world cache\n' >> "$SRC"
emit src/asof.ts ts "$SRC"
emit src/canonical.ts ts "$SRC"
emit src/cache.ts ts "$SRC"
printf '\n## 4. Leak scrubbing\n' >> "$SRC"
emit src/scrub.ts ts "$SRC"
printf '\n## 5. Native time-bounded tools\n' >> "$SRC"
emit src/native/types.ts ts "$SRC"
emit src/native/index.ts ts "$SRC"
emit src/native/http.ts ts "$SRC"
emit src/native/search.ts ts "$SRC"
emit src/native/wayback.ts ts "$SRC"
emit src/native/market.ts ts "$SRC"
printf '\n## 6. Logging\n' >> "$SRC"
emit src/log.ts ts "$SRC"

# -------------------------------------------------- 2. tests and contracts
TST="$OUTDIR/dm-runtime-tests-and-contracts.md"
cat > "$TST" <<'HDR'
# dm-runtime — test surface and configuration contracts

Two things that together define what dm-runtime actually guarantees.

First, the offline test suite: every test here runs with no network access and no
API keys, against a stub MCP server. That constraint is deliberate — a retrocasting
harness whose own tests need the live internet cannot prove it is sealing the live
internet off. These tests are the executable specification of the proxy's behaviour.

Second, the configuration files: the tiermap and downstream declarations are the
data structures that decide, per tool, whether a call is passed through, rewritten
with a time bound, served from a native replacement, or denied outright. The tier
vocabulary in these files is the runtime's core abstraction.

## 1. The proxy under test
HDR
emit test/proxy.test.ts ts "$TST"
emit test/fixtures/stub-server.ts ts "$TST"
printf '\n## 2. Native tools, HTTP, and search under test\n' >> "$TST"
emit test/native.test.ts ts "$TST"
emit test/http.test.ts ts "$TST"
emit test/search.test.ts ts "$TST"
printf '\n## 3. Leak scrubbing under test\n' >> "$TST"
emit test/scrub.test.ts ts "$TST"
printf '\n## 4. The experiment layer — runner, scorer, cross-arm comparison\n' >> "$TST"
emit test/retrocast-runner.test.ts ts "$TST"
emit test/retrocast-scorer.test.ts ts "$TST"
emit test/compare-runs.test.ts ts "$TST"
printf '\n## 5. Configuration contracts\n\nThe tiermap and downstream declarations that drive all of the above.\n' >> "$TST"
emit config/tiermap.json json "$TST"
emit config/downstreams.json json "$TST"
emit config/pilot-tiermap.json json "$TST"
emit config/retrocast.example.json json "$TST"
emit config/retrocast-pi.example.json json "$TST"
printf '\n## 6. Configuration reference\n\n' >> "$TST"
cat config/README.md >> "$TST"

# ------------------------------------------------------- 3. forward plans
PLN="$OUTDIR/dm-runtime-forward-plans.md"
cat > "$PLN" <<'HDR'
# dm-runtime — the unbuilt roadmap

Design documents for phases that are specified but not yet implemented. Each one
extends the sealed world outward from MCP tool calls to a channel the current
proxy cannot reach: the git surface, the CLI surface, and raw network egress.

These are the open engineering problems, not shipped work. Treat every claim here
as a proposal under evaluation.

HDR
cat docs/plans/README.md >> "$PLN"
printf '\n\n---\n\n# P9 — git surface\n\n' >> "$PLN"
cat docs/plans/p9-git-surface.md >> "$PLN"
printf '\n\n---\n\n# P10 — CLI surface\n\n' >> "$PLN"
cat docs/plans/p10-cli-surface.md >> "$PLN"
printf '\n\n---\n\n# P11 — egress interception\n\n' >> "$PLN"
cat docs/plans/p11-egress-interception.md >> "$PLN"

wc -l "$SRC" "$TST" "$PLN"

# Guard: never push a real credential into the shared NotebookLM account.
# The known-safe hits are deliberate test fixtures (test-fake-brave-key,
# test-brave-key-not-real, sk-super-secret — the scrub test's redaction target).
echo "--- credential scan ---"
if grep -nEi 'sk-[A-Za-z0-9]{16,}|BSA[A-Za-z0-9_-]{20,}|ghp_[A-Za-z0-9]{20,}|AIza[A-Za-z0-9_-]{20,}' \
     "$SRC" "$TST" "$PLN" | grep -v 'sk-super-secret'; then
  echo "!! unrecognised credential-shaped string above — review before uploading" >&2
  exit 1
fi
echo "clean (known test fixtures only)"

if [[ "${1:-}" == "--upload" || "${2:-}" == "--upload" ]]; then
  for f in "$SRC" "$TST" "$PLN"; do
    title="$(basename "$f" .md)"
    "$NLM" source delete-by-title "$title" -n "$NB" -y 2>/dev/null || true
    "$NLM" source add "$f" -n "$NB" --type file --title "$title"
  done
fi

if [[ "${1:-}" == "--generate" || "${2:-}" == "--generate" ]]; then
  "$NLM" generate audio \
    --prompt-file "$REPO/docs/notebooklm/audio-prompt-technical.txt" \
    -n "$NB" --format deep-dive --length long --retry 3 --no-wait --json
fi
