/** Shared types for the semantic index, persistence and benchmarking. */

export type SemanticState =
  | "disabled"
  | "unavailable"
  | "indexing"
  | "partial"
  | "ready";

import type { EmbeddingDevice } from "../sharedTypes";
import type { ChunkRecord } from "../embedding/vectorStore";

export interface SearchByPathOptions {
  path: string;
  topK: number;
  mode?: "full" | "chunk";
  timeoutMs?: number;
}

export interface SearchTextOptions {
  query: string;
  topK: number;
  timeoutMs?: number;
}

export interface SemanticPathHit {
  path: string;
  score: number;
  chunk?: string;
}

export interface SemanticTextHit {
  path: string;
  score: number;
  snippet?: string;
}

export interface SemanticIndexOptions {
  pluginId: string;
  /** Vault-relative plugin directory (Obsidian's `manifest.dir`). */
  pluginDir: string;
  model: () => string;
  device: () => EmbeddingDevice;
  onStatus?: (status: string) => void;
}

export interface FileMeta {
  mtime: number;
  size: number;
}

export interface PersistedMeta {
  version: number;
  model: string;
  dim: number;
  /** Chunker revision; mismatch forces a rebuild even if the model is the same. */
  chunkerVersion: number;
  files: { path: string; mtime: number; size: number }[];
  records: readonly ChunkRecord[];
}

export interface EmbeddingBenchmarkResult {
  model: string;
  device: string;
  dtype: string;
  dim: number;
  queryMs: number;
  chunkMs: number;
  chunksPerSec: number;
  error?: string;
}
