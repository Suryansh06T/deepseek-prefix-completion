/**
 * Persistence helpers for SemanticIndex: load/save the metadata JSON and
 * flattened vector buffer from the plugin's semantic/ folder.
 */

import type { App } from "obsidian";
import { getModelSpec } from "../embedding/embeddingModels";
import { CHUNKER_VERSION } from "./textChunker";
import type { VectorStore } from "../embedding/vectorStore";
import type { FileMeta, PersistedMeta } from "./semanticTypes";
import { errorMessage } from "../sharedTypes";

const PERSIST_VERSION = 3;

export interface LoadedIndexState {
  fileMeta: Map<string, FileMeta>;
  ready: boolean;
}

export interface SemanticStorageOptions {
  app: App;
  dir: string;
  model: string;
  store: VectorStore;
  onStatus?: (status: string) => void;
}

export interface SavePersistedIndexOptions extends SemanticStorageOptions {
  fileMeta: Map<string, FileMeta>;
}

function parseStoredMeta(json: string): PersistedMeta {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch (err) {
    throw new Error(
      `Persisted semantic index metadata is not valid JSON: ${errorMessage(err)}`
    );
  }
  if (typeof parsed !== "object" || parsed === null) {
    throw new Error("Persisted semantic index metadata must be an object");
  }
  return parsed as PersistedMeta;
}

function isCompatibleMeta(meta: PersistedMeta, model: string): boolean {
  if (meta.version !== PERSIST_VERSION) return false;
  if (meta.model !== model) return false;
  if (meta.dim !== getModelSpec(model).dim || meta.dim <= 0) return false;
  if (meta.chunkerVersion !== CHUNKER_VERSION) return false;
  if (!Array.isArray(meta.records) || !Array.isArray(meta.files)) return false;
  return (
    meta.records.every(isValidRecord) && meta.files.every(isValidFileEntry)
  );
}

function isValidFileEntry(value: unknown): value is PersistedMeta["files"][number] {
  if (typeof value !== "object" || value === null) return false;
  const entry = value as Record<string, unknown>;
  return (
    typeof entry.path === "string" &&
    typeof entry.mtime === "number" &&
    typeof entry.size === "number"
  );
}

function isValidRecord(value: unknown): value is PersistedMeta["records"][number] {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.path === "string" &&
    typeof record.basename === "string" &&
    typeof record.text === "string"
  );
}

export async function loadPersistedIndex(
  options: SemanticStorageOptions
): Promise<LoadedIndexState | null> {
  const { app, dir, model, store, onStatus } = options;
  const adapter = app.vault.adapter;
  const metaPath = `${dir}/index.json`;
  const binPath = `${dir}/vectors.bin`;
  if (!(await adapter.exists(metaPath)) || !(await adapter.exists(binPath))) {
    return null;
  }
  const meta = parseStoredMeta(await adapter.read(metaPath));
  if (!isCompatibleMeta(meta, model)) return null;
  const binary = await adapter.readBinary(binPath);
  const flat = new Float32Array(binary);
  if (flat.length < meta.records.length * meta.dim) {
    throw new Error(
      `persisted vector buffer is truncated (${flat.length} floats for ${meta.records.length} records)`
    );
  }
  store.load(meta.records, flat, meta.dim);
  const fileMeta = new Map(
    meta.files.map((f) => [f.path, { mtime: f.mtime, size: f.size }])
  );
  const ready = store.size > 0;
  if (ready) {
    onStatus?.(`semantic index loaded (${store.size} chunks)`);
  }
  return { fileMeta, ready };
}

async function replaceAtomically(
  adapter: App["vault"]["adapter"],
  tmpPath: string,
  finalPath: string
): Promise<void> {
  try {
    await adapter.rename(tmpPath, finalPath);
  } catch (err) {
    if (await adapter.exists(finalPath)) await adapter.remove(finalPath);
    try {
      await adapter.rename(tmpPath, finalPath);
    } catch (retryErr) {
      throw retryErr instanceof Error ? retryErr : err;
    }
  }
}

export async function savePersistedIndex(
  options: SavePersistedIndexOptions
): Promise<boolean> {
  const { app, dir, model, store, fileMeta, onStatus } = options;
  const adapter = app.vault.adapter;
  try {
    if (!(await adapter.exists(dir))) await adapter.mkdir(dir);
    const meta: PersistedMeta = {
      version: PERSIST_VERSION,
      model,
      dim: store.dim,
      chunkerVersion: CHUNKER_VERSION,
      files: Array.from(fileMeta.entries()).map(([path, m]) => ({
        path,
        mtime: m.mtime,
        size: m.size,
      })),
      records: store.records,
    };
    const flat = store.flatten();
    const buffer = flat.buffer.slice(
      flat.byteOffset,
      flat.byteOffset + flat.byteLength
    );
    // Write vectors first, then replace the metadata last so a crash cannot
    // leave metadata pointing at a partially written vector file.
    const vectorsTmp = `${dir}/vectors.bin.tmp`;
    await adapter.writeBinary(vectorsTmp, buffer);
    await replaceAtomically(adapter, vectorsTmp, `${dir}/vectors.bin`);
    const indexTmp = `${dir}/index.json.tmp`;
    await adapter.write(indexTmp, JSON.stringify(meta));
    await replaceAtomically(adapter, indexTmp, `${dir}/index.json`);
    return true;
  } catch (err) {
    console.warn("Failed to persist semantic index", err);
    onStatus?.(
      `failed to persist index: ${
        errorMessage(err)
      }`
    );
    return false;
  }
}
