/** Context measurement and debug-snapshot assembly for completion runs. */

import type {
  ContextDebugInfo,
  ContextNoteInfo,
  ContextSections,
} from "../context/contextTypes";
import type { StreamProbe } from "../api/apiTypes";
import type { HybridContextBuilder } from "../context/hybridContext";
import type { CompletionMode } from "../sharedTypes";
import type { DeepSeekSettings } from "../settings/settingsConfig";
import { buildDebugSettings } from "../settings/settingsConfig";
import type { HarnessEngine } from "../harness/harnessEngine";

export interface ContextMeasurements {
  sections: ContextSections;
  debugNotes: ContextNoteInfo[];
  semanticStatus: string;
  semanticSearchMs: number;
  includedPaths: Set<string>;
  sectionSizes: ContextDebugInfo["sectionChars"];
  totalPayloadChars: number;
}

export function prepareContextSections(
  result: Awaited<ReturnType<HybridContextBuilder["build"]>>
): ContextMeasurements {
  const sections: ContextSections = {
    degree1Incoming: result.degree1Incoming,
    degree1Outgoing: result.degree1Outgoing,
    degree2Promoted: result.degree2Promoted,
    degree2Metadata: result.degree2Metadata,
    semanticBridges: result.semanticBridges,
    bufferContextString: result.bufferContextString,
  };
  const sectionSizes = {
    degree1Incoming: JSON.stringify(sections.degree1Incoming).length,
    degree1Outgoing: JSON.stringify(sections.degree1Outgoing).length,
    degree2Promoted: JSON.stringify(sections.degree2Promoted).length,
    degree2Metadata: JSON.stringify(sections.degree2Metadata).length,
    semanticBridges: JSON.stringify(sections.semanticBridges).length,
    buffer: sections.bufferContextString.length,
  };
  return {
    sections,
    debugNotes: result.debugNotes,
    semanticStatus: result.semanticStatus,
    semanticSearchMs: result.semanticSearchMs,
    includedPaths: result.includedPaths,
    sectionSizes,
    totalPayloadChars:
      sectionSizes.degree1Incoming +
      sectionSizes.degree1Outgoing +
      sectionSizes.degree2Promoted +
      sectionSizes.degree2Metadata +
      sectionSizes.semanticBridges +
      sectionSizes.buffer,
  };
}

export interface DebugSnapshotInput {
  mode: CompletionMode;
  currentFile: string;
  docTotal: number;
  bodyChars: number;
  tailChars: number;
  trailingSpaceChars: number;
  measurements: ContextMeasurements;
  response: StreamProbe;
  research?: StreamProbe;
  harnessEngine: HarnessEngine | null;
}

export function buildDebugSnapshot(
  settings: DeepSeekSettings,
  input: DebugSnapshotInput
): ContextDebugInfo {
  const harnessEngine = input.harnessEngine;
  return {
    timestamp: new Date().toLocaleTimeString(),
    mode: input.mode,
    currentFile: input.currentFile,
    docTotal: input.docTotal,
    bodyChars: input.bodyChars,
    tailChars: input.tailChars,
    trailingSpaceChars: input.trailingSpaceChars,
    payloadChars: input.measurements.totalPayloadChars,
    sectionChars: input.measurements.sectionSizes,
    contextNotes: input.measurements.debugNotes,
    semanticStatus: input.measurements.semanticStatus,
    semanticSearchMs: input.measurements.semanticSearchMs,
    settings: buildDebugSettings(settings),
    response: input.response,
    research: input.research,
    harness: harnessEngine
      ? {
          budgetLimit: settings.harnessResearchCharBudget,
          budgetRemaining: harnessEngine.budgetRemaining(),
          ...harnessEngine.stats,
        }
      : undefined,
  };
}
