/** Stream-shape probe: records where the model places reasoning content. */

import type { SseDelta, SseEnvelope, StreamProbe } from "./apiTypes";

const REASONING_DELTA_FIELDS = [
  "reasoning_content",
  "reasoning",
  "reasoning_details",
  "thinking",
  "analysis",
];

const THINKING_TAGS = [
  "<thinking",
  "</thinking",
  "<thought",
  "<research_plan",
  "</research_plan",
  "<reasoning",
  "</reasoning",
  "<analysis",
  "</analysis",
];

const THINKING_PHRASES = [
  "Let me think",
  "Okay, so",
  "Okay, the user",
  "The user wants",
  "We need to",
  "I need to",
  "Let me analyze",
  "Let me check",
];

export function createProbe(
  model: string,
  phase: "completion" | "research"
): StreamProbe {
  return {
    model,
    phase,
    sseEvents: 0,
    envelopeKeys: [],
    choiceKeys: [],
    deltaKeys: [],
    reasoningFields: [],
    reasoningChars: 0,
    contentChars: 0,
    reasoningTokens: 0,
    promptTokens: 0,
    completionTokens: 0,
    finishReason: "unknown",
    markerHits: [],
    samples: [],
    contentHead: "",
    contentTail: "",
  };
}

export function pushUnique(list: string[], value: string): void {
  if (!list.includes(value)) list.push(value);
}

function recordUsage(probe: StreamProbe, parsed: SseEnvelope): void {
  const usage = parsed.usage;
  if (!usage) return;
  if (typeof usage.prompt_tokens === "number") {
    probe.promptTokens = usage.prompt_tokens;
  }
  if (typeof usage.completion_tokens === "number") {
    probe.completionTokens = usage.completion_tokens;
  }
  const details = usage.completion_tokens_details;
  if (details && typeof details.reasoning_tokens === "number") {
    probe.reasoningTokens = details.reasoning_tokens;
  }
}

function recordReasoningFields(probe: StreamProbe, delta: SseDelta): void {
  for (const field of REASONING_DELTA_FIELDS) {
    const value = delta[field];
    if (value === undefined || value === null) continue;
    const text = typeof value === "string" ? value : JSON.stringify(value);
    if (!text) continue;
    probe.reasoningChars += text.length;
    pushUnique(probe.reasoningFields, field);
  }
  if (typeof delta.content === "string") {
    probe.contentChars += delta.content.length;
  }
}

function recordDeltaSamples(probe: StreamProbe, delta: SseDelta): void {
  if (probe.sseEvents > 6 || probe.samples.length >= 12) return;
  for (const [key, value] of Object.entries(delta)) {
    if (key === "role" || value === undefined || value === null) continue;
    if (probe.samples.length >= 12) break;
    const text = typeof value === "string" ? value : JSON.stringify(value);
    if (!text) continue;
    probe.samples.push({ field: key, head: text.slice(0, 120), total: text.length });
  }
}

/** Record the shape of one parsed SSE event. Keeps the first few delta samples only. */
export function probeEvent(probe: StreamProbe, parsed: SseEnvelope): void {
  probe.sseEvents++;
  for (const key of Object.keys(parsed)) pushUnique(probe.envelopeKeys, key);
  recordUsage(probe, parsed);

  const choice = parsed.choices?.[0];
  if (!choice) return;

  for (const key of Object.keys(choice)) pushUnique(probe.choiceKeys, key);
  if (choice.finish_reason) probe.finishReason = choice.finish_reason;

  const delta = choice.delta ?? {};
  for (const key of Object.keys(delta)) pushUnique(probe.deltaKeys, key);
  recordReasoningFields(probe, delta);
  recordDeltaSamples(probe, delta);
}

export function finalizeProbe(
  probe: StreamProbe,
  fullContent: string,
  verbose: boolean
): void {
  probe.contentChars = fullContent.length;
  probe.contentHead = fullContent.slice(0, 400);
  probe.contentTail = fullContent.length > 400 ? fullContent.slice(-200) : "";

  const lowered = fullContent.toLowerCase();
  for (const tag of THINKING_TAGS) {
    if (lowered.includes(tag)) pushUnique(probe.markerHits, tag);
  }
  const opening = lowered.slice(0, 1200);
  for (const phrase of THINKING_PHRASES) {
    if (opening.includes(phrase.toLowerCase())) pushUnique(probe.markerHits, phrase);
  }

  if (!verbose) return;

  const sampleText = probe.samples
    .map(
      (s) =>
        `    ${s.field} (${s.total} chars): ${JSON.stringify(s.head)}${
          s.total > 120 ? "…" : ""
        }`
    )
    .join("\n");
  console.debug(
    `Stream probe ${probe.phase} model=${probe.model} events=${probe.sseEvents}\n` +
      `  envelope=${probe.envelopeKeys.join(",") || "none"}\n` +
      `  choice=${probe.choiceKeys.join(",") || "none"}\n` +
      `  delta=${probe.deltaKeys.join(",") || "none"}\n` +
      `  reasoningFields=${probe.reasoningFields.join(",") || "none"} ` +
      `(${probe.reasoningChars} chars) / content=${probe.contentChars} chars\n` +
      `  tokens: prompt=${probe.promptTokens} completion=${probe.completionTokens} reasoning=${probe.reasoningTokens}\n` +
      `  finish_reason=${probe.finishReason}\n` +
      `  markerHits=${probe.markerHits.join(",") || "none"}\n` +
      (sampleText ? `  first deltas:\n${sampleText}` : "  first deltas: none")
  );
  if (probe.contentHead) {
    console.debug(
      "Stream probe content head:",
      JSON.stringify(probe.contentHead)
    );
  }
}
