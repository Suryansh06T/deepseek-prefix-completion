/** Context debug/summary and section payload types shared across context modules. */

import type { StreamProbe } from "../api/apiTypes";
import type { CompletionMode } from "../sharedTypes";
import type { HarnessStats } from "../harness/harnessTypes";

export const LINK_DIRECTIONS = ["incoming", "outgoing", "both"] as const;
export type LinkDirection = (typeof LINK_DIRECTIONS)[number];
export const LINK_DEGREES = [1, 2, 3] as const;

export interface Degree1Note {
  title: string;
  content: string;
  truncated: boolean;
}

export interface Degree2Metadata {
  title: string;
  content_status: string;
  in_links: string[];
  out_links: string[];
}

export interface SemanticBridge {
  type: "full" | "chunk";
  title: string;
  score: number;
  content: string;
  truncated?: boolean;
}

/** Typed context sections; serialized once during prompt assembly. */
export interface ContextSections {
  degree1Incoming: Degree1Note[];
  degree1Outgoing: Degree1Note[];
  degree2Promoted: Degree1Note[];
  degree2Metadata: Degree2Metadata[];
  semanticBridges: SemanticBridge[];
  bufferContextString: string;
}

export interface ContextBuildMode {
  thinking: boolean;
  lean: boolean;
  noteCharCap?: number;
  outgoingCap?: number;
}

export interface ContextNoteInfo {
  path: string;
  basename: string;
  source:
    | "topology-degree-1-incoming"
    | "topology-degree-1-outgoing"
    | "topology-degree-2-promoted"
    | "topology-degree-2-metadata"
    | "semantic-full"
    | "semantic-chunk"
    | "buffer";
  sharedEdgeCount?: number;
  similarityScore?: number;
  charsTaken: number;
  totalChars: number;
  snippet: string;
  truncated: boolean;
  edgeMetadataIncluded: boolean;
}

export interface ContextDebugInfo {
  timestamp: string;
  mode: CompletionMode;
  currentFile: string;
  docTotal: number;
  bodyChars: number;
  tailChars: number;
  trailingSpaceChars: number;
  payloadChars: number;
  sectionChars: {
    degree1Incoming: number;
    degree1Outgoing: number;
    degree2Promoted: number;
    degree2Metadata: number;
    semanticBridges: number;
    buffer: number;
  };
  contextNotes: ContextNoteInfo[];
  semanticStatus: string;
  semanticSearchMs: number;
  settings: { key: string; value: string }[];
  /** Stream-shape diagnostics for the phase-2 completion request. */
  response?: StreamProbe;
  /** Stream-shape diagnostics for the phase-1 research request (agentic modes only). */
  research?: StreamProbe;
  harness?: HarnessStats & {
    budgetLimit: number;
    budgetRemaining: number;
  };
}

export interface HybridContextResult extends ContextSections {
  debugNotes: ContextNoteInfo[];
  semanticStatus: string;
  semanticSearchMs: number;
  includedPaths: Set<string>;
}
