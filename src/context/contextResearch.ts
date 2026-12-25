/** Phase-1 agentic research: tool-calling loop that gathers vault context. */

import { callDeepSeekWithToolsStream } from "../api/apiClient";
import type {
  AccumulatedToolCall,
  DeepSeekMessage,
  StreamProbe,
  ToolSpec,
} from "../api/apiTypes";
import type { HarnessEngine } from "../harness/harnessEngine";
import { SEARCH_MODES, type SearchMode } from "../harness/harnessTypes";
import type { ReasoningEffort } from "../sharedTypes";
import type { ContextTools } from "./contextTools";
import { LINK_DIRECTIONS, LINK_DEGREES, type ContextSections, type LinkDirection } from "./contextTypes";
import { buildResearchMessages } from "./promptBuilder";
import { errorMessage } from "../sharedTypes";

export interface ResearchParams {
  body: string;
  researchTail: string;
  basename: string;
  sections: ContextSections;
  model: string;
  maxTokens: number;
  reasoningEffort: ReasoningEffort | undefined;
  tools: ToolSpec[];
  protocolAddendum: string;
  harnessEngine?: HarnessEngine;
  maxRounds: number;
}

export interface ResearchSettings {
  apiKey: string;
  debugRawStream: boolean;
  harnessSearchTopK: number;
  systemPrompt: string;
  noteSystemContext: string;
}

export interface ResearchDeps {
  settings: ResearchSettings;
  tools: ContextTools;
  signal: AbortSignal;
  setStatus(text: string): void;
}

export interface ResearchOutcome {
  findings: string | null;
  lastProbe: StreamProbe | null;
}

type ToolArgs = Record<string, unknown>;

function parseToolArgs(raw: string): ToolArgs {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("tool arguments must be valid JSON");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("tool arguments must be a JSON object");
  }
  return parsed as ToolArgs;
}

function requireString(args: ToolArgs, key: string): string {
  const value = args[key];
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`${key} must be a non-empty string`);
  }
  return value;
}

function requireDegree(args: ToolArgs): number {
  const value = args.degree;
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    !(LINK_DEGREES as readonly number[]).includes(value)
  ) {
    throw new Error(
      `degree must be one of: ${LINK_DEGREES.join(", ")}`
    );
  }
  return value;
}

function optionalDirection(args: ToolArgs): LinkDirection {
  const value = args.direction;
  if (value === undefined) return "both";
  if (
    typeof value === "string" &&
    (LINK_DIRECTIONS as readonly string[]).includes(value)
  ) {
    return value as LinkDirection;
  }
  throw new Error(`direction must be one of: ${LINK_DIRECTIONS.join(", ")}`);
}

function optionalMode(args: ToolArgs): SearchMode {
  const value = args.mode;
  if (value === undefined) return "auto";
  if (
    typeof value === "string" &&
    (SEARCH_MODES as readonly string[]).includes(value)
  ) {
    return value as SearchMode;
  }
  throw new Error(`mode must be one of: ${SEARCH_MODES.join(", ")}`);
}

function optionalInt(
  args: ToolArgs,
  key: string,
  fallback: number,
  min: number,
  max: number
): number {
  const value = args[key];
  if (value === undefined) return fallback;
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < min ||
    value > max
  ) {
    throw new Error(`${key} must be an integer between ${min} and ${max}`);
  }
  return value;
}

function listLinkedFromArgs(
  deps: ResearchDeps,
  args: ToolArgs
): Promise<unknown> {
  return deps.tools.listLinkedFiles(
    requireString(args, "path"),
    requireDegree(args),
    optionalDirection(args)
  );
}

function readFromArgs(
  deps: ResearchDeps,
  harnessEngine: HarnessEngine | undefined,
  args: ToolArgs
): Promise<unknown> {
  const path = requireString(args, "path");
  const offset = optionalInt(args, "offset", 0, 0, 1_000_000);
  const chars =
    args.chars === undefined
      ? undefined
      : optionalInt(args, "chars", 1, 1, 100_000);
  if (!harnessEngine) {
    return deps.tools.readFile(path, offset, chars);
  }
  return harnessEngine.readFile(path, offset, chars);
}

function getGraphFromArgs(
  deps: ResearchDeps,
  args: ToolArgs
): Promise<unknown> {
  return deps.tools.getLinkGraph(
    requireString(args, "path"),
    requireDegree(args)
  );
}

function searchFromArgs(
  deps: ResearchDeps,
  harnessEngine: HarnessEngine | undefined,
  args: ToolArgs
): unknown {
  if (!harnessEngine) {
    return { error: "search_notes is only available in harness mode" };
  }
  const mode = optionalMode(args);
  const limit = optionalInt(
    args,
    "limit",
    deps.settings.harnessSearchTopK,
    1,
    100
  );
  return harnessEngine.searchNotes(requireString(args, "query"), mode, limit);
}

function semanticFromArgs(
  harnessEngine: HarnessEngine | undefined,
  args: ToolArgs
): unknown {
  if (!harnessEngine) {
    return { error: "semantic_search is only available in harness mode" };
  }
  const topK = optionalInt(args, "top_k", 5, 1, 100);
  return harnessEngine.semanticSearch(requireString(args, "query"), topK);
}

async function dispatchTool(
  deps: ResearchDeps,
  harnessEngine: HarnessEngine | undefined,
  tc: AccumulatedToolCall,
  args: ToolArgs
): Promise<unknown> {
  switch (tc.functionName) {
    case "list_linked_files":
      return listLinkedFromArgs(deps, args);
    case "read_file":
      return readFromArgs(deps, harnessEngine, args);
    case "get_link_graph":
      return getGraphFromArgs(deps, args);
    case "search_notes":
      return searchFromArgs(deps, harnessEngine, args);
    case "semantic_search":
      return semanticFromArgs(harnessEngine, args);
    default:
      return { error: `Unknown tool: ${tc.functionName}` };
  }
}

async function executeToolCall(
  deps: ResearchDeps,
  harnessEngine: HarnessEngine | undefined,
  tc: AccumulatedToolCall
): Promise<string> {
  try {
    const args = parseToolArgs(tc.arguments);
    const result = await dispatchTool(deps, harnessEngine, tc, args);
    return JSON.stringify(result);
  } catch (e) {
    const message = errorMessage(e);
    return JSON.stringify({
      error: `Failed to execute ${tc.functionName}: ${message}`,
    });
  }
}

export async function runAgenticResearch(
  deps: ResearchDeps,
  params: ResearchParams
): Promise<ResearchOutcome> {
  const researchMessages: DeepSeekMessage[] = buildResearchMessages({
    settings: deps.settings,
    basename: params.basename,
    researchTail: params.researchTail,
    protocolAddendum: params.protocolAddendum,
    body: params.body,
    sections: params.sections,
  });

  let allFindings = "";
  let lastProbe: StreamProbe | null = null;
  const harnessEngine = params.harnessEngine;

  for (let round = 0; round < params.maxRounds; round++) {
    harnessEngine?.beginRound(round + 1);
    deps.setStatus(`researching (${round + 1}/${params.maxRounds})…`);

    const result = await callDeepSeekWithToolsStream({
      apiKey: deps.settings.apiKey,
      messages: researchMessages,
      tools: params.tools,
      maxTokens: params.maxTokens,
      signal: deps.signal,
      model: params.model,
      ...(params.reasoningEffort
        ? { reasoningEffort: params.reasoningEffort }
        : {}),
      probe: deps.settings.debugRawStream,
    });

    if (result.probe) lastProbe = result.probe;

    if (result.toolCalls.length === 0 && result.content) {
      allFindings = result.content;
    }

    if (result.toolCalls.length === 0) break;
    harnessEngine?.recordToolCalls(result.toolCalls.length);

    const assistantMsg: DeepSeekMessage = {
      role: "assistant",
      content: result.content || "",
      tool_calls: result.toolCalls.map((tc) => ({
        id: tc.id,
        type: tc.type,
        function: { name: tc.functionName, arguments: tc.arguments },
      })),
      reasoning_content: result.reasoningContent || undefined,
    };
    researchMessages.push(assistantMsg);

    const outcomes = await Promise.all(
      result.toolCalls.map(async (tc) => ({
        tc,
        toolResult: await executeToolCall(deps, harnessEngine, tc),
      }))
    );

    for (const { tc, toolResult } of outcomes) {
      researchMessages.push({
        role: "tool",
        tool_call_id: tc.id,
        content: toolResult,
      });
    }
  }

  return { findings: allFindings.trim() || null, lastProbe };
}
