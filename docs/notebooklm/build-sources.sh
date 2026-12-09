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

There are TWO interception backends, and the point of the hook arc (W0-W6, 14.08.2026)
is that they are interchangeable: the MCP proxy (`proxy.ts:dispatch`) and the pi hook
adapter (`adapters/pi/`). Both key the shared-world cache identically and with no
backend identifier, which is why the same call at the same T serves byte-equal content
from either one.

Read `plan.ts` first — it is the transport-agnostic planning core both backends share.
Then `proxy.ts` for the MCP path, then `adapters/pi/` for the hook path. Everything
else either feeds them configuration, gives them a clock, gives them a cache, or gives
them native tools that can honour a time bound when a downstream cannot.

## 1. Entrypoint and configuration
HDR
emit src/index.ts ts "$SRC"
emit src/config.ts ts "$SRC"
printf '\n## 2. The shared planning core — transport-agnostic tier dispatch\n' >> "$SRC"
emit src/plan.ts ts "$SRC"
printf '\n## 3. Backend A — the MCP proxy (interception, tier dispatch, requery binding)\n' >> "$SRC"
emit src/proxy.ts ts "$SRC"
printf '\n## 4. Backend B — the pi hook adapter\n\nThe W3-W5 build. `extension.ts` is the entry pi loads; `request.ts` intercepts at\n`tool_call`, `result.ts` scrubs and caches at `tool_result`, `payload.ts` closes the\nambient-date channel at `before_provider_request` (this is what retired P11.2 on pi),\n`git.ts` serves the frozen git surface, and `clock.ts`/`timestamps.ts` rewrite the two\nclock oracles to T rather than denying them (denial was itself a detectable tell).\n' >> "$SRC"
emit src/adapters/pi/extension.ts ts "$SRC"
emit src/adapters/pi/request.ts ts "$SRC"
emit src/adapters/pi/result.ts ts "$SRC"
emit src/adapters/pi/payload.ts ts "$SRC"
emit src/adapters/pi/git.ts ts "$SRC"
emit src/adapters/pi/clock.ts ts "$SRC"
emit src/adapters/pi/timestamps.ts ts "$SRC"
emit src/adapters/pi/channels.ts ts "$SRC"
emit src/adapters/pi/authentic.ts ts "$SRC"
emit src/adapters/pi/state.ts ts "$SRC"
printf '\n## 5. The clock, canonicalisation, and the shared-world cache\n\nThe cache key is `(exposedName, args, T)` and carries NO backend identifier. That\nomission is what makes cross-backend world equivalence measurable (W6).\n' >> "$SRC"
emit src/asof.ts ts "$SRC"
emit src/canonical.ts ts "$SRC"
emit src/cache.ts ts "$SRC"
printf '\n## 6. Leak scrubbing\n' >> "$SRC"
emit src/scrub.ts ts "$SRC"
printf '\n## 7. Native time-bounded tools\n' >> "$SRC"
emit src/native/types.ts ts "$SRC"
emit src/native/index.ts ts "$SRC"
emit src/native/http.ts ts "$SRC"
emit src/native/search.ts ts "$SRC"
emit src/native/wayback.ts ts "$SRC"
emit src/native/market.ts ts "$SRC"
printf '\n## 8. The git surface — freezing a workspace at T\n' >> "$SRC"
emit src/native/git/materialize.ts ts "$SRC"
printf '\n## 9. Logging\n' >> "$SRC"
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
emit test/native/wayback-blank.test.ts ts "$TST"
emit test/native/git-materialize.test.ts ts "$TST"
printf '\n## 3. Leak scrubbing under test\n' >> "$TST"
emit test/scrub.test.ts ts "$TST"
printf '\n## 4. The pi hook adapter under test\n\nThe W3-W5 suite. Same guarantees as the proxy, proven against the other backend.\n' >> "$TST"
emit test/adapters/pi-extension.test.ts ts "$TST"
emit test/adapters/pi-request.test.ts ts "$TST"
emit test/adapters/pi-result.test.ts ts "$TST"
emit test/adapters/pi-payload.test.ts ts "$TST"
emit test/adapters/pi-git.test.ts ts "$TST"
emit test/adapters/pi-clock.test.ts ts "$TST"
emit test/adapters/pi-timestamps.test.ts ts "$TST"
emit test/adapters/pi-channels.test.ts ts "$TST"
printf '\n## 5. Idempotency and the probe suites\n\nIdempotency is the fourth classification question (W2): idempotent / non_idem_local /\nnon_idem_egress, with cache participation derived from it. The probe tests are the\nmechanical half of the live gates.\n' >> "$TST"
emit test/idempotency.test.ts ts "$TST"
emit test/probe/cross-backend.test.ts ts "$TST"
emit test/probe/meta-markers.test.ts ts "$TST"
emit test/probe/git-markers.test.ts ts "$TST"
printf '\n## 6. The experiment layer — runner, scorer, cross-arm comparison\n' >> "$TST"
emit test/retrocast-runner.test.ts ts "$TST"
emit test/retrocast-scorer.test.ts ts "$TST"
emit test/compare-runs.test.ts ts "$TST"
printf '\n## 7. Configuration contracts\n\nThe tiermap and downstream declarations that drive all of the above.\n' >> "$TST"
emit config/tiermap.json json "$TST"
emit config/downstreams.json json "$TST"
emit config/pilot-tiermap.json json "$TST"
emit config/pilot-downstreams.json json "$TST"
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

## SUPERSEDED-STATUS NOTICE (14.08.2026) — read before any P9/P10/P11 claim

The hook arc (W0-W6) shipped and overtook parts of this roadmap on the pi lane. When
these documents conflict with that outcome, the hook arc wins:

- **P9 (git surface) is DISSOLVED.** W5 built the git surface on hooks instead: a
  materializer freezes a workspace at T, and the adapter routes the player's `git`
  calls by idempotency (reads to a shadow clone under an unliftable `--before=T`,
  workspace writes real and T-dated, egress denied). The proposed `dm_git_*` MCP trio
  and PATH shims described below were NOT built. Read P9 as design rationale only.
- **P11.2 (mitm egress rewrite for pi) is RETIRED.** W3.3 closed the ambient-date
  channel at pi's `before_provider_request` payload layer — no mitm, no certificate.
  The egress design below stands only for archetypes WITHOUT payload reach, which
  today means the Claude Code lane; and since CodeWhale leads the A-lane and its
  ambient block is client-side closable, the egress floor has no confirmed customer.
- **P10's shell/native-tool gap closed on pi** in the same wave, at `tool_call`.

The live status is in `docs/CHRONICLE.md` and `docs/plans/hook-arc-delivery.md`.

HDR
cat docs/plans/README.md >> "$PLN"
printf '\n\n---\n\n# P9 — git surface (SUPERSEDED by W5; design rationale only)\n\n' >> "$PLN"
cat docs/plans/p9-git-surface.md >> "$PLN"
printf '\n\n---\n\n# P10 — CLI surface (native-tool gap closed on pi at W3)\n\n' >> "$PLN"
cat docs/plans/p10-cli-surface.md >> "$PLN"
printf '\n\n---\n\n# P11 — egress interception (P11.2 RETIRED on pi; stands for no-payload-reach archetypes)\n\n' >> "$PLN"
cat docs/plans/p11-egress-interception.md >> "$PLN"
printf '\n\n---\n\n# The generalization plan (G0-G9) — the current master plan\n\n' >> "$PLN"
cat docs/plans/generalization-g0-g9.md >> "$PLN"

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
  # NOTE (14.08.2026): delete-by-title matches the EXACT stored title, and NotebookLM
  # stores these with the .md suffix even though we passed --title without it. The old
  # code deleted "dm-runtime-src-tour", the stored title was "dm-runtime-src-tour.md",
  # nothing matched, and `2>/dev/null || true` swallowed the miss — so every --upload
  # run silently ADDED a duplicate instead of replacing. Delete both spellings, and let
  # the outcome print.
  for f in "$SRC" "$TST" "$PLN"; do
    base="$(basename "$f")"          # with .md — this is what gets stored
    stem="$(basename "$f" .md)"      # without — the historical spelling
    for t in "$base" "$stem"; do
      "$NLM" source delete-by-title "$t" -n "$NB" -y || true
    done
    "$NLM" source add "$f" -n "$NB" --type file --title "$base"
  done
  echo "--- post-upload source count (expect no duplicate titles) ---"
  "$NLM" source list -n "$NB" | grep -E "dm-runtime-(src|test|forw)" || true
fi

if [[ "${1:-}" == "--generate" || "${2:-}" == "--generate" ]]; then
  "$NLM" generate audio \
    --prompt-file "$REPO/docs/notebooklm/audio-prompt-technical.txt" \
    -n "$NB" --format deep-dive --length long --retry 3 --no-wait --json
fi
