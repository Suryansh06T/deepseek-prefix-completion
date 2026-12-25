/** Shared API request/response and stream-probe types. */

export interface AccumulatedToolCall {
  index: number;
  id: string;
  type: string;
  functionName: string;
  arguments: string;
}

export interface ToolCallPayload {
  id: string;
  type: string;
  function: { name: string; arguments: string };
}

export interface DeepSeekMessage {
  role: "user" | "assistant" | "system" | "tool";
  content: string;
  prefix?: boolean;
  tool_calls?: ToolCallPayload[];
  reasoning_content?: string;
  tool_call_id?: string;
}

export interface ToolSpec {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export interface ProbeSample {
  field: string;
  head: string;
  total: number;
}

export interface StreamProbe {
  model: string;
  phase: "completion" | "research";
  sseEvents: number;
  envelopeKeys: string[];
  choiceKeys: string[];
  deltaKeys: string[];
  /** Reasoning-ish delta fields that carried data in this stream. */
  reasoningFields: string[];
  reasoningChars: number;
  contentChars: number;
  reasoningTokens: number;
  promptTokens: number;
  completionTokens: number;
  finishReason: string;
  /** Thinking markers found inside the generated content (leak evidence). */
  markerHits: string[];
  samples: ProbeSample[];
  contentHead: string;
  contentTail: string;
}

export interface PrefixCompletionResult {
  content: string;
  reasoningContent: string;
  finishReason: string;
  usageSummary: string;
  promptTokens: number;
  completionTokens: number;
  probe: StreamProbe;
}

export interface ToolCallResult {
  content: string;
  toolCalls: AccumulatedToolCall[];
  finishReason: string;
  usageSummary: string;
  reasoningContent: string;
  probe: StreamProbe;
}

export interface SseToolCallDelta {
  index: number;
  id?: string;
  type?: string;
  function?: { name?: string; arguments?: string };
}

export interface SseDelta {
  content?: string | null;
  reasoning_content?: string | null;
  tool_calls?: SseToolCallDelta[];
  [key: string]: unknown;
}

export interface SseChoice {
  delta?: SseDelta;
  finish_reason?: string | null;
  [key: string]: unknown;
}

export interface SseEnvelope {
  choices?: SseChoice[];
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    completion_tokens_details?: { reasoning_tokens?: number };
  };
  [key: string]: unknown;
}
