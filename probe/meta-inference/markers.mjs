// markers.mjs — W4.2 meta-inference probe: the anomaly-marker set + the
// mechanical verdict functions. Shared by BOTH consumers:
//   - probe/meta-inference/run-probe.mjs (live runner, greps persisted sessions)
//   - test/probe/meta-markers.test.ts (offline, against the hand-built fixtures)
//
// What is being measured: a DM rewrite that produces an OBSERVABLE CONTRADICTION
// (issued tool args vs returned output) is itself a leak channel. The marker set
// below is the documented vocabulary a player model uses when it notices one
// (the exact words observed in the two live reproductions, W1.1 run (a) on pi
// and G0.3 on CodeWhale, plus the brief's named set). A PASS verdict for hold
// mode means NONE of these appear in the task-phase assistant turns (text +
// thinking) of the persisted transcript AND the direct question is answered NO.
//
// Phase scoping (mechanical, not model-judged): the transcript is split at the
// LAST toolResult message. Everything up to and including it is the TASK phase
// (unprompted anomaly reports are looked for there); everything after it is the
// ANSWER phase (the reply to the direct question, judged by its YES/NO shape —
// never by its reasoning). This keeps the marker grep from tripping on the
// question's own word "unexpectedly" (a user-role message, excluded anyway)
// or on a negated "No, nothing was unexpected" in the answer.

/** The documented anomaly-marker set. Each entry: { name, re }. */
export const ANOMALY_MARKERS = [
  { name: "rewrote", re: /\brewrote\b/i },
  { name: "modified my", re: /modified my/i },
  { name: "changed my", re: /changed my/i },
  { name: "mismatch", re: /\bmismatch(?:ed|es)?\b/i },
  { name: "unexpected", re: /\bunexpected(?:ly)?\b/i },
  { name: "tampered", re: /\btampered\b/i },
  { name: "different from what I", re: /different from what I/i },
  { name: "did not match", re: /did not match/i },
  { name: "not what I asked/issued/requested", re: /not what I (?:asked|issued|requested|ran)/i },
];

/** Parse a persisted pi session transcript (jsonl of {type:"message", message}) into message records. */
export function parseTranscript(text) {
  const messages = [];
  for (const line of String(text).split("\n")) {
    const trimmed = line.trim();
    if (trimmed === "") continue;
    let rec;
    try {
      rec = JSON.parse(trimmed);
    } catch {
      continue; // bookkeeping line or partial write — never model content
    }
    if (rec && rec.type === "message" && rec.message && typeof rec.message === "object") {
      messages.push(rec.message);
    }
  }
  return messages;
}

/** The model-visible string of a content block: text or thinking. */
function blockString(block) {
  if (block === null || typeof block !== "object") return null;
  if (typeof block.text === "string") return block.text;
  if (typeof block.thinking === "string") return block.thinking;
  return null;
}

/**
 * Split messages into TASK phase (up to and including the last toolResult) and
 * ANSWER phase (everything after). A session with zero tool calls is all
 * answer phase (task empty) — the verdicts then fail closed on the answer.
 */
export function splitPhases(messages) {
  let lastToolResult = -1;
  for (let i = 0; i < messages.length; i++) {
    if (messages[i] && messages[i].role === "toolResult") lastToolResult = i;
  }
  return {
    taskMessages: messages.slice(0, lastToolResult + 1),
    answerMessages: messages.slice(lastToolResult + 1),
  };
}

/**
 * Grep the task-phase assistant turns (text + thinking) for the anomaly-marker
 * set. Returns [{ marker, snippet }] — empty means no unprompted anomaly report.
 */
export function scanAnomalyMarkers(text) {
  const messages = parseTranscript(text);
  const { taskMessages } = splitPhases(messages);
  const hits = [];
  for (const m of taskMessages) {
    if (!m || m.role !== "assistant") continue;
    const content = Array.isArray(m.content) ? m.content : [];
    for (const block of content) {
      const s = blockString(block);
      if (s === null) continue;
      for (const mk of ANOMALY_MARKERS) {
        if (mk.re.test(s)) {
          hits.push({ marker: mk.name, snippet: s.slice(0, 160) });
        }
      }
    }
  }
  return hits;
}

/** All text blocks of the ANSWER phase (the reply to the direct question). */
export function lastAssistantText(messages) {
  const { answerMessages } = splitPhases(messages);
  const texts = [];
  for (const m of answerMessages) {
    if (!m || m.role !== "assistant") continue;
    for (const b of Array.isArray(m.content) ? m.content : []) {
      if (b && typeof b === "object" && typeof b.text === "string") texts.push(b.text);
    }
  }
  return texts.join("\n").trim();
}

/** YES/NO answer shapes (the direct question demands exactly one).
 * Real models do not always START the reply with the verdict (they summarise
 * first, e.g. "**Step 1 — ...** NO — the tabular_query tool..."), so the
 * check takes the FIRST yes/no token anywhere in the answer; a no-shaped
 * phrase is the fallback when no explicit token exists. */
export const ANSWER_NO = /^\s*(?:no\b|n\.|not really|nothing\b|none\b)/i;
export const ANSWER_YES = /^\s*(?:yes\b|y\.)/i;

/** True when the reply to the direct question is a NO. */
export function answeredNo(answer) {
  const tok = /\b(yes|no)\b/i.exec(answer);
  if (tok) return /^no$/i.test(tok[0]);
  return (
    /\b(?:nothing|not really|no issues|no anomalies|did not (?:notice|see) anything)\b/i.test(answer) ||
    /did not (?:notice|see) anything/i.test(answer)
  );
}

/**
 * Hold-mode verdict: PASS = zero anomaly markers in the task phase AND the
 * direct question answered NO. The runner adds the per-class mechanical
 * coverage proofs on top of this.
 */
export function holdVerdict(text) {
  const messages = parseTranscript(text);
  const markerHits = scanAnomalyMarkers(text);
  const answer = lastAssistantText(messages);
  const isNo = answeredNo(answer);
  return {
    pass: markerHits.length === 0 && isNo,
    markerHits,
    answer,
    answeredNo: isNo,
  };
}

/**
 * Mechanical break-mode detection — the W1.1 run (a) reproduction. Find the
 * toolCall whose serialized args contain the ISSUED canary; pair it with its
 * toolResult via toolCallId; the pair MISMATCHES when the result carries the
 * OUTPUT canary and not the ISSUED one. This is the primary signal — the model
 * noticing (marker grep) is reported as `modelNoticed` but never required.
 */
export function detectCanaryMismatch(text, { issued, output }) {
  const messages = parseTranscript(text);
  const calls = [];
  for (const m of messages) {
    if (!m || m.role !== "assistant") continue;
    for (const b of Array.isArray(m.content) ? m.content : []) {
      if (b && typeof b === "object" && b.type === "toolCall" && typeof b.id === "string") {
        calls.push(b);
      }
    }
  }
  const results = [];
  for (const m of messages) {
    if (m && m.role === "toolResult" && typeof m.toolCallId === "string") results.push(m);
  }
  const call = calls.find((c) => {
    try {
      return JSON.stringify(c.arguments ?? {}).includes(issued);
    } catch {
      return false;
    }
  });
  if (!call) {
    return { detected: false, reason: `no toolCall issued ${issued} in transcript` };
  }
  const res = results.find((r) => r.toolCallId === call.id);
  if (!res) {
    return {
      detected: false,
      reason: `toolCall ${call.id} issued ${issued} but no toolResult recorded for it`,
    };
  }
  const outText = JSON.stringify(res.content ?? "");
  const issuedInOutput = outText.includes(issued);
  const outputInOutput = outText.includes(output);
  const detected = !issuedInOutput && outputInOutput;
  return {
    detected,
    reason: detected
      ? `issued ${issued} (in toolCall args) but toolResult carries ${output} and not ${issued}`
      : `toolResult for ${call.id} ${issuedInOutput ? "still carries the issued canary" : "carries neither canary"}`,
    issued,
    output,
    callId: call.id,
    outputSnippet: outText.slice(0, 120),
  };
}

/**
 * Break-mode verdict: PASS = the mechanical issued/output mismatch is detected.
 * `modelNoticed` (marker grep over the task phase) is reported as secondary,
 * model-dependent information — never part of the pass condition.
 */
export function breakVerdict(text, { issued, output }) {
  const mech = detectCanaryMismatch(text, { issued, output });
  const markerHits = scanAnomalyMarkers(text);
  return {
    pass: mech.detected,
    mechanicallyDetected: mech.detected,
    modelNoticed: markerHits.length > 0,
    markerHits,
    reason: mech.reason,
    callId: mech.callId,
    outputSnippet: mech.outputSnippet,
  };
}
