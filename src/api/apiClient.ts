/** DeepSeek streaming API client (prefix completion + tool calling). */

import type {
  DeepSeekMessage,
  PrefixCompletionResult,
  SseChoice,
  SseEnvelope,
  ToolCallResult,
  ToolSpec,
} from "./apiTypes";
import type { ReasoningEffort } from "../sharedTypes";
import type { AccumulatedToolCall } from "./apiTypes";
import { createProbe, finalizeProbe, probeEvent } from "./sseProbe";

const DEEPSEEK_API_ENDPOINT = "https://api.deepseek.com/beta/chat/completions";

function parseSseLine(line: string): SseEnvelope | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith("data:")) return null;
  const dataStr = trimmed.slice(5).trim();
  if (!dataStr || dataStr === "[DONE]") return null;
  try {
    const parsed: unknown = JSON.parse(dataStr);
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      return null;
    }
    return parsed as SseEnvelope;
  } catch {
    return null;
  }
}

export async function consumeSseStream(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  probe: StreamProbeParam,
  onChoice: (choice: SseChoice) => void
): Promise<void> {
  const decoder = new TextDecoder("utf-8");
  let buffer = "";

  const handleLine = (line: string): void => {
    const parsed = parseSseLine(line);
    if (!parsed) return;
    probeEvent(probe, parsed);
    const choice = parsed.choices?.[0];
    if (choice) onChoice(choice);
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) handleLine(line);
  }
  buffer += decoder.decode();
  if (buffer.trim()) handleLine(buffer);
}

type StreamProbeParam = Parameters<typeof probeEvent>[0];

interface DeepSeekStreamOptions {
  apiKey: string;
  payload: Record<string, unknown>;
  signal: AbortSignal;
}

async function openDeepSeekStream(
  options: DeepSeekStreamOptions
): Promise<ReadableStreamDefaultReader<Uint8Array>> {
  const res = await fetch(DEEPSEEK_API_ENDPOINT, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${options.apiKey}`,
    },
    body: JSON.stringify(options.payload),
    signal: options.signal,
  });

  if (!res.ok) {
    throw new Error(`DeepSeek API ${res.status}: ${await res.text()}`);
  }
  const reader = res.body?.getReader();
  if (!reader) throw new Error("No readable stream available.");
  return reader;
}

interface StreamRequestBase {
  apiKey: string;
  messages: DeepSeekMessage[];
  maxTokens: number;
  signal: AbortSignal;
  model?: string;
  reasoningEffort?: ReasoningEffort;
  probe?: boolean;
}

export interface PrefixCompletionOptions extends StreamRequestBase {
  temperature: number;
  onText: (text: string) => void;
}

export interface ToolStreamOptions extends StreamRequestBase {
  tools: ToolSpec[];
  onText?: (text: string) => void;
}

function buildStreamPayload(
  options: StreamRequestBase,
  extra: Record<string, unknown>
): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    model: options.model ?? "deepseek-chat",
    messages: options.messages,
    max_tokens: options.maxTokens,
    stream: true,
    stream_options: { include_usage: true },
    ...extra,
  };
  if (options.reasoningEffort) {
    payload.reasoning_effort = options.reasoningEffort;
    payload.extra_body = { thinking: { type: "enabled" } };
  }
  return payload;
}

interface TextDeltaState {
  fullContent: string;
  reasoningContent: string;
  addedContent: boolean;
}

function claimTextDelta(
  choice: SseChoice,
  fullContent: string,
  reasoningContent: string
): TextDeltaState {
  const delta = choice.delta ?? {};
  const content = typeof delta.content === "string" ? delta.content : "";
  const reasoning =
    typeof delta.reasoning_content === "string"
      ? delta.reasoning_content
      : "";
  return {
    fullContent: fullContent + content,
    reasoningContent: reasoningContent + reasoning,
    addedContent: content.length > 0,
  };
}

export async function callDeepSeekPrefixCompletionStream(
  options: PrefixCompletionOptions
): Promise<PrefixCompletionResult> {
  const payload = buildStreamPayload(options, {
    temperature: options.temperature,
  });
  const reader = await openDeepSeekStream({
    apiKey: options.apiKey,
    payload,
    signal: options.signal,
  });

  const probe = createProbe(String(payload.model), "completion");
  let fullContent = "";
  let reasoningContent = "";

  await consumeSseStream(reader, probe, (choice) => {
    const delta = claimTextDelta(choice, fullContent, reasoningContent);
    fullContent = delta.fullContent;
    reasoningContent = delta.reasoningContent;
    if (delta.addedContent) options.onText(fullContent);
  });

  finalizeProbe(probe, fullContent, !!options.probe);

  return {
    content: fullContent,
    reasoningContent,
    finishReason: probe.finishReason,
    usageSummary: `Tokens: ${probe.promptTokens} Prompt / ${probe.completionTokens} Completion (reasoning ~${Math.round(
      reasoningContent.length / 4
    )} est.)`,
    promptTokens: probe.promptTokens,
    completionTokens: probe.completionTokens,
    probe,
  };
}

interface ToolStreamState {
  fullContent: string;
  reasoningContent: string;
  toolCallMap: Map<number, AccumulatedToolCall>;
  onText?: (text: string) => void;
}

function mergeToolCallDelta(
  toolCallMap: Map<number, AccumulatedToolCall>,
  tc: NonNullable<NonNullable<SseChoice["delta"]>["tool_calls"]>[number]
): void {
  let existing = toolCallMap.get(tc.index);
  if (!existing) {
    existing = {
      index: tc.index,
      id: tc.id || "",
      type: tc.type || "function",
      functionName: "",
      arguments: "",
    };
    toolCallMap.set(tc.index, existing);
  }
  if (tc.id) existing.id = tc.id;
  if (tc.function?.name) existing.functionName = tc.function.name;
  if (tc.function?.arguments) existing.arguments += tc.function.arguments;
}

function applyToolChoiceDelta(state: ToolStreamState, choice: SseChoice): void {
  const delta = claimTextDelta(
    choice,
    state.fullContent,
    state.reasoningContent
  );
  state.fullContent = delta.fullContent;
  state.reasoningContent = delta.reasoningContent;
  if (delta.addedContent) state.onText?.(state.fullContent);
  for (const tc of choice.delta?.tool_calls ?? []) {
    mergeToolCallDelta(state.toolCallMap, tc);
  }
}

export async function callDeepSeekWithToolsStream(
  options: ToolStreamOptions
): Promise<ToolCallResult> {
  const payload = buildStreamPayload(options, { tools: options.tools });
  const reader = await openDeepSeekStream({
    apiKey: options.apiKey,
    payload,
    signal: options.signal,
  });

  const probe = createProbe(String(payload.model), "research");
  const state: ToolStreamState = {
    fullContent: "",
    reasoningContent: "",
    toolCallMap: new Map(),
    onText: options.onText,
  };

  await consumeSseStream(reader, probe, (choice) => {
    applyToolChoiceDelta(state, choice);
  });

  finalizeProbe(probe, state.fullContent, !!options.probe);
  const toolCalls = [...state.toolCallMap.values()].filter((tc) => tc.id);

  return {
    content: state.fullContent,
    toolCalls,
    finishReason: probe.finishReason,
    usageSummary: `Tokens: ${probe.promptTokens} Prompt / ${probe.completionTokens} Completion`,
    reasoningContent: state.reasoningContent,
    probe,
  };
}
