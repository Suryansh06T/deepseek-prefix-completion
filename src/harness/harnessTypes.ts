/** Public and internal types for the HarnessEngine retrieval layer. */

import type {
  SearchTextOptions,
  SemanticState,
  SemanticTextHit,
} from "../semantic/semanticTypes";

export const SEARCH_MODES = [
  "auto",
  "title",
  "content",
  "tag",
  "semantic",
] as const;
export type SearchMode = (typeof SEARCH_MODES)[number];

export interface SearchHit {
  path: string;
  basename: string;
  aliases: string[];
  score: number;
  matchType:
    | "exact-title"
    | "title-prefix"
    | "alias"
    | "tag"
    | "title-contains"
    | "content"
    | "semantic";
  tags: string[];
  size: number;
  snippet: string;
  mtime: number;
}

export interface HarnessReadResult {
  path: string;
  basename: string;
  offset: number;
  chars: number;
  total_chars: number;
  truncated: boolean;
  next_offset: number;
  headings: string[];
  content: string;
  budget_used: number;
  budget_remaining: number;
}

export interface HarnessSearchStat {
  query: string;
  mode: string;
  hits: number;
  tookMs: number;
  semantic: boolean;
}

export interface HarnessReadStat {
  path: string;
  offset: number;
  chars: number;
  total: number;
}

export interface HarnessStats {
  searches: HarnessSearchStat[];
  reads: HarnessReadStat[];
  budgetUsed: number;
  toolRounds: number;
  toolCalls: number;
  semanticStatus: string;
  indexStatus: string;
}

export interface SemanticHit {
  path: string;
  basename: string;
  score: number;
  snippet?: string;
}

export interface SemanticResult {
  ok: boolean;
  status: string;
  results: SemanticHit[];
}

export interface TitleEntry {
  path: string;
  basename: string;
  aliases: string[];
  tags: string[];
  mtime: number;
  size: number;
}

/** Minimal surface of the in-process semantic index used by the harness. */
export interface SemanticSearcher {
  searchText(options: SearchTextOptions): Promise<SemanticTextHit[]>;
  state(): SemanticState;
}

export interface HarnessEngineOptions {
  budgetLimit: number;
  previewChars: number;
  semantic?: SemanticSearcher | null;
  enableSemantic: boolean;
  onStatus?: (text: string) => void;
}
