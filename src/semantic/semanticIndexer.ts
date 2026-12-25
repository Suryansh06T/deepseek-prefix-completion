/**
 * Vault indexing routines for SemanticIndex. Kept separate from the index
 * lifecycle/query surface so each concern stays small and independently
 * testable.
 */

import type { App, TFile } from "obsidian";
import { prepareChunks } from "./textChunker";
import type { EmbeddingLane } from "../embedding/embeddingModels";
import type { FileMeta } from "./semanticTypes";
import type { VectorStore } from "../embedding/vectorStore";
import { safeCachedRead } from "../safeRead";

export interface IndexerDeps {
  app: App;
  store: VectorStore;
  fileMeta: Map<string, FileMeta>;
  embed: (texts: string[], lane: EmbeddingLane) => Promise<Float32Array[]>;
  persist: () => Promise<boolean>;
  markReady: () => void;
  onStatus?: (status: string) => void;
  shouldStop: () => boolean;
}

/** Embed any chunks of a single note whose text is new or changed. */
export async function indexSingleFile(
  deps: IndexerDeps,
  file: TFile
): Promise<void> {
  const content = await deps.app.vault.cachedRead(file);
  const chunks = prepareChunks(file.basename, content);

  // Reuse vectors for chunks whose text did not change. Editing one
  // paragraph should not re-embed the whole note.
  const previous = new Map<string, Float32Array>();
  for (const entry of deps.store.entriesForPath(file.path)) {
    previous.set(entry.record.text, entry.vector);
  }

  const vectors: (Float32Array | null)[] = chunks.map(
    (chunk) => previous.get(chunk) ?? null
  );
  const missing: { index: number; text: string }[] = [];
  for (let i = 0; i < chunks.length; i++) {
    if (!vectors[i]) missing.push({ index: i, text: chunks[i] });
  }
  if (missing.length > 0) {
    const fresh = await deps.embed(
      missing.map((m) => m.text),
      "index"
    );
    for (let i = 0; i < missing.length; i++) {
      vectors[missing[i].index] = fresh[i] ?? null;
    }
  }

  const keptTexts: string[] = [];
  const keptVectors: Float32Array[] = [];
  for (let i = 0; i < chunks.length; i++) {
    const vector = vectors[i];
    if (!vector) continue;
    keptTexts.push(chunks[i]);
    keptVectors.push(vector);
  }
  deps.store.upsertFile(file.path, file.basename, keptTexts, keptVectors);
  deps.fileMeta.set(file.path, {
    mtime: file.stat.mtime,
    size: file.stat.size,
  });
}

interface PendingFile {
  file: TFile;
  chunks: string[];
}

interface PendingBatch {
  files: PendingFile[];
  texts: string[];
}

async function flushPendingBatch(
  deps: IndexerDeps,
  batch: PendingBatch
): Promise<PendingBatch> {
  if (batch.files.length === 0) return batch;
  const vectors = await deps.embed(batch.texts, "index");
  let offset = 0;
  for (const item of batch.files) {
    const count = item.chunks.length;
    deps.store.upsertFile(
      item.file.path,
      item.file.basename,
      item.chunks,
      vectors.slice(offset, offset + count)
    );
    deps.fileMeta.set(item.file.path, {
      mtime: item.file.stat.mtime,
      size: item.file.stat.size,
    });
    offset += count;
  }
  return { files: [], texts: [] };
}

function pruneDeletedFiles(deps: IndexerDeps): boolean {
  const live = new Set(
    deps.app.vault.getMarkdownFiles().map((file) => file.path)
  );
  let dirty = false;
  for (const path of Array.from(deps.fileMeta.keys())) {
    if (!live.has(path)) {
      deps.store.removeFile(path);
      deps.fileMeta.delete(path);
      dirty = true;
    }
  }
  return dirty;
}

function fileChanged(
  deps: IndexerDeps,
  file: TFile
): boolean {
  const meta = deps.fileMeta.get(file.path);
  return !meta || meta.mtime !== file.stat.mtime || meta.size !== file.stat.size;
}

async function queueFileForIndex(
  deps: IndexerDeps,
  file: TFile,
  batch: PendingBatch
): Promise<boolean> {
  if (!fileChanged(deps, file)) return false;
  const content = await safeCachedRead(deps.app, file, "indexing");
  if (content === null) return false;
  const chunks = prepareChunks(file.basename, content);
  batch.files.push({ file, chunks });
  batch.texts.push(...chunks);
  return true;
}

function indexStatusText(deps: IndexerDeps, saved: boolean): string {
  const suffix = saved ? "" : " — persistence failed";
  const label = saved ? "ready" : "built";
  return `semantic index ${label} (${deps.store.size} chunks)${suffix}`;
}

/** Incrementally build/refresh the full vault index, checkpointing progress. */
export async function runFullIndex(deps: IndexerDeps): Promise<void> {
  const files = deps.app.vault.getMarkdownFiles();
  let pending: PendingBatch = { files: [], texts: [] };
  let dirty = false;
  let lastPersist = Date.now();

  for (let i = 0; i < files.length; i++) {
    if (deps.shouldStop()) return;
    if (await queueFileForIndex(deps, files[i], pending)) dirty = true;

    if (pending.texts.length >= 8) {
      pending = await flushPendingBatch(deps, pending);
      deps.onStatus?.(`indexing vault (${i + 1}/${files.length})…`);
    }
    // Large models make vectors.bin tens of MB; do not rewrite it every few
    // files, but checkpoint periodically so an interrupted rebuild resumes
    // instead of starting from scratch on the next launch.
    if (dirty && Date.now() - lastPersist > 60_000) {
      pending = await flushPendingBatch(deps, pending);
      deps.onStatus?.(`indexing vault (${i + 1}/${files.length})…`);
      await deps.persist();
      lastPersist = Date.now();
    }
    await new Promise((resolve) => setTimeout(resolve, 0));
  }

  pending = await flushPendingBatch(deps, pending);
  if (deps.shouldStop()) return;
  if (pruneDeletedFiles(deps)) dirty = true;

  if (deps.store.size === 0) {
    throw new Error("embedding index is empty after scanning the vault");
  }
  deps.markReady();
  const saved = !dirty || (await deps.persist());
  deps.onStatus?.(indexStatusText(deps, saved));
}
