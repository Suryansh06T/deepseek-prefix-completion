/** Completion mode policy: model, token limits, context caps and tool profile. */

import type { ToolSpec } from "../api/apiTypes";
import {
  HARNESS_TOOLS,
  LINKED_NOTE_TOOLS,
  RETRIEVAL_PROTOCOL,
} from "../api/toolSpecs";
import type { CompletionMode, ReasoningEffort } from "../sharedTypes";
import type { DeepSeekSettings } from "../settings/settingsConfig";

export interface ModeConfig {
  thinking: boolean;
  harness: boolean;
  leanContext: boolean;
  agentic: boolean;
  agenticEnabled: boolean;
  model: string;
  maxTokens: number;
  reasoningEffort: ReasoningEffort | undefined;
  statusTag: string;
  roundCap: number;
  noteCharCap: number;
  outgoingCap: number;
  tools: ToolSpec[];
  protocolAddendum: string;
}

function modeValue<T>(
  mode: CompletionMode,
  normal: T,
  thinking: T,
  harness: T
): T {
  if (mode === "harness") return harness;
  if (mode === "thinking") return thinking;
  return normal;
}

export function resolveModeConfig(
  settings: DeepSeekSettings,
  mode: CompletionMode
): ModeConfig {
  const thinking = mode === "thinking";
  const harness = mode === "harness";
  const agentic = harness || thinking;
  return {
    thinking,
    harness,
    leanContext: harness,
    agentic,
    agenticEnabled: agentic && settings.enableAgenticTools,
    model: modeValue(
      mode,
      settings.completionModel,
      settings.thinkingModel,
      settings.harnessModel
    ),
    maxTokens: modeValue(
      mode,
      settings.completionMaxTokens,
      settings.thinkingMaxTokens,
      settings.harnessMaxTokens
    ),
    reasoningEffort: agentic ? settings.agenticReasoningEffort : undefined,
    statusTag: modeValue(mode, "", " (thinking)", " (harness)"),
    roundCap: modeValue(
      mode,
      settings.maxToolRounds,
      settings.maxToolRounds,
      settings.harnessMaxToolRounds
    ),
    noteCharCap: thinking
      ? settings.thinkingMaxCharsPerFullNote
      : settings.maxCharsPerFullNote,
    outgoingCap: thinking
      ? settings.thinkingMaxOutgoingDegree1Notes
      : settings.maxOutgoingDegree1Notes,
    tools: harness ? HARNESS_TOOLS : LINKED_NOTE_TOOLS,
    protocolAddendum: harness ? RETRIEVAL_PROTOCOL : "",
  };
}
