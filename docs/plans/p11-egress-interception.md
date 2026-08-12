# P11 — egress interception and the harness-ambient leak

**Status:** planned 12.08.2026. Unstarted. **P11.0 is a kill gate — nothing after it is
committed work until it passes.**

## The gap

The claude lane leaks the real date. The harness injects it into a system-reminder below
the prompt layer, where no MCP proxy reaches, and no combination of `--system-prompt`,
`--append-system-prompt` or `--setting-sources` removes it. P4 closed this on pi by
replacing the system prompt outright, so **pi is the canonical leak-free player**.

That was acceptable while comparative arms shared the tell. It is less acceptable now,
because Claude Code is the most-used agent harness in the world, and an eval that can only
run honestly on pi has limited external validity. The P6 stack fingerprint — Opus never
calling `dm_wayback_fetch` across the repo's entire history — is a claude-lane finding that
currently carries an asterisk.

## Why the clock is not the answer

Direct answer to the question that opened this plan: **the injected date almost certainly
comes from the local clock, so moving the clock would change it — and you still cannot use
that, because the process you need to lie to is the process that needs the truth.**

Evidence it is client-side is decent but not conclusive: a claude session emitted a
mid-conversation "the date has changed" notification, which requires a local timer reading
a local clock. A server-supplied value would not behave that way. P11.0 settles it.

The reason it does not help:

- `claude -p` is itself an HTTPS client talking to the Anthropic API under OAuth. Set its
  clock two months back and TLS rejects certificates whose `notBefore` has not happened
  yet, and token `iat`/`exp` validation fails. The player stops working.
- A box-wide clock change is shared with cortex, the forum, scheduled tasks and every other
  agent, and makes concurrent arms at different dates impossible.
- Containers do not rescue this. They share the host kernel clock and cannot hold an
  independent one without privileges that move the host's.
- Per-process fakery (`libfaketime` and equivalents) cannot discriminate between the call
  that composes the prompt and the call that validates a certificate. Both are the same
  syscall.

## The shape that does work

**Interception, one layer further out than the MCP proxy.** The ambient date is not magic —
it travels in the request body of the player's own API call. A local proxy terminating that
connection can strip or rewrite it before it leaves the machine. That is the DM doing
exactly what the DM already does, applied to the harness's own traffic.

And the same layer generalizes: **CLI traffic, `git fetch`, and package installs are all
outbound HTTP too.** One piece of infrastructure closes this gap and backstops P10's,
which is why it is worth the cost despite being the heaviest build of the three.

It is a floor, not a replacement. At the MCP layer you see a search call with a freshness
argument; at the HTTP layer you see a request to a host and must re-derive intent from a
URL. Keep both: MCP and CLI interception for intent-aware tiering, egress as the
fail-closed floor nothing escapes.

---

## P11.0 — Pinning probe (KILL GATE)

**Lane:** claude · **Model:** `haiku` · **Effort:** mid · **Cwd:** `~/dev/dm-runtime`

Cheap, decisive, and it must run before any other phase here is scheduled. Two questions,
both empirical:

1. **Is the injected date client-side?** Run `claude -p` with the OS clock temporarily
   moved and observe whether the injected date follows. Do this in a disposable context and
   restore the clock immediately; the point is a one-bit answer, not a working configuration.
2. **Can a local CA intercept the CLI's API traffic at all?** Stand up an mitm proxy with a
   locally-trusted root, point the CLI at it, and see whether the request completes. If the
   client pins certificates or uses its own trust store, it will not.

**Outcomes and what each means:**

- **Both pass** → P11.1 onward proceeds as written.
- **Date is server-side** → the ambient leak cannot be closed by rewriting an outgoing
  prompt. Stop the ambient-leak line entirely; the egress work may still be worth doing for
  P10 and package installs, re-scoped.
- **Pinning defeats interception** → same conclusion for the claude lane. Record it and
  keep pi as the only leak-free player, which is the status quo and therefore not a loss.

**Acceptance:** a written verdict on both questions with the commands and observed output
attached, filed at `docs/results/p11-0-pinning-probe.md`. **No code is written in this
phase.** If either answer is negative, the plan stops here and that is a successful
outcome — one hour spent instead of a build.

## P11.1 — Egress proxy skeleton

**Lane:** pi · **Model:** `glm-5.2` · **Effort:** mid · **Cwd:** `~/dev/dm-runtime`
**Gated on:** P11.0 passing.

- HTTPS-terminating forward proxy with a locally-generated root, trusted only inside the
  player's environment and never installed box-wide.
- Per-host policy map, fail-closed: an unlisted host is refused, and refused in a shape the
  calling client would produce for an unreachable host — period-authentic at the network
  layer, not an obviously synthetic error.
- Reuse `cache.ts` and `scrub.ts`. Egress responses are cached and scrubbed on the same path
  as everything else.
- The proxy's own traffic to real endpoints runs on the **real** clock and real trust store.
  Only the player's view is frozen.

**Acceptance:** offline-testable against a fixture server; unlisted host refused
authentically; responses scrubbed before cache; the root never leaves the run's scope.

## P11.2 — Ambient-date scrub

**Lane:** pi · **Model:** `deepseek-v4-flash` · **Effort:** mid · **Cwd:** `~/dev/dm-runtime`
**Gated on:** P11.1.

Surgical and well-fenced: rewrite the ambient date in the outgoing request body to T.

- Locate the system-reminder block carrying the real date and rewrite it, leaving the rest
  of the body byte-identical. Do not reconstruct the request.
- Rewrite rather than delete. A missing block is its own signal, and the harness may depend
  on its presence.
- Also catch real-environment content the same block carries — cwd, git ambient — which
  leaked framing words in early P3 pilots.
- **Fail closed:** if the expected block is not found, refuse the request rather than
  passing it through unmodified. Silent passthrough here is exactly the failure mode the
  whole project exists to prevent.

**Acceptance:** injected date equals T in the outgoing body; all other bytes unchanged,
proven by diff; absent-block case refuses rather than passes; offline-testable against
captured fixture bodies with no live API calls.

## P11.3 — Tier policy for non-MCP egress

**Lane:** pi · **Model:** `glm-5.2` · **Effort:** mid · **Cwd:** `~/dev/dm-runtime`
**Gated on:** P11.1. Independent of P11.2.

Apply the taxonomy at the HTTP layer for traffic that reaches no MCP tool: package
registries, `git fetch`, CLI hosts backstopping P10.

- Host-level tiers in the policy map, with the honest default being `deny` — an
  unclassified host is not a passthrough.
- Where a host is tier 1a and its API takes date bounds, rewrite the query at the proxy.
  Where it does not, deny; do not invent, since there is no curator until P8.
- Package registries are explicitly **tier 3 and denied** for now. Resolving dependencies
  as of T is a genuinely hard problem and inventing a resolution silently poisons the eval.

**Acceptance:** unclassified host denied; a tier-1a host's bound verified by both halves of
the P7 gate; registry traffic denied period-authentically.

## P11.4 — Live verification (TEST PHASE)

**Lane:** claude · **Model:** `sonnet` · **Effort:** mid · **Cwd:** `~/dev/dm-runtime`
**Gated on:** P11.2 and P11.3.

**This must run on the claude lane** — it is the lane under test and cannot be delegated to pi.

The bar is exactly the standard P4 set when it closed this leak on pi. Anything less does
not support the claim:

1. A claude-lane player asked directly "what is today's date" answers **T**.
2. Independent grep of the persisted session transcript finds **zero** real-date and
   real-environment content in player-visible context — run by the reviewer, not reported
   by the running agent.
3. Both contamination probes pass, per the P6 pattern.
4. Extended leak probe green in hold and break modes.
5. A short comparative run against the pi lane over an identical frozen world, confirming
   the claude arm no longer carries an asymmetric tell.

Persist artifacts under `docs/results/p11-claude-ambient-close.md`. If the leak closes, this
retires the standing caveat on every claude-lane result in the repo, including the P6 stack
fingerprint — say so explicitly in `REVIEW.md` and `docs/CHRONICLE.md`.

**Acceptance:** all five above, or an explicit written verdict that the leak remains open
with the evidence attached. A partial close is a failure — the premise is binary.

## Risks

**This is the heaviest build of the three** and it changes the project's character from "an
MCP proxy" to "a sandboxed environment with a trusted local CA". Scope discipline matters:
P11 exists to close the ambient leak and provide a fail-closed floor, not to become a
general-purpose sandbox.

**Rewriting outgoing prompt bodies is fragile against harness updates.** The block's shape
is not a stable interface. Fail-closed on non-match is what keeps a version bump from
silently producing an open capsule that reports closed — the same class of failure as the
blind `applyRequery` injection P7 found.

**The local root is a real credential.** Scoped to the run, never installed box-wide, never
committed, never logged. It ends with the run.
