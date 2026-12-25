import { afterEach, describe, expect, it, vi } from "vitest";
import { TFile } from "./mocks/obsidian";
import { SemanticIndex } from "../src/semantic/semanticIndex";
import {
  loadPersistedIndex,
  savePersistedIndex,
} from "../src/semantic/semanticStorage";
import { indexSingleFile, runFullIndex, type IndexerDeps } from "../src/semantic/semanticIndexer";
import { collectBenchmarkSamples } from "../src/semantic/semanticBenchmark";
import { VaultSync } from "../src/semantic/semanticVaultSync";
import { VectorStore } from "../src/embedding/vectorStore";
import { getModelSpec } from "../src/embedding/embeddingModels";
import type { FileMeta } from "../src/semantic/semanticTypes";

class MemoryAdapter {
  files = new Map<string, string | ArrayBuffer>();
  async exists(path: string): Promise<boolean> {
    return this.files.has(path);
  }
  async read(path: string): Promise<string> {
    const value = this.files.get(path);
    return typeof value === "string" ? value : "";
  }
  async readBinary(path: string): Promise<ArrayBuffer> {
    const value = this.files.get(path);
    return value instanceof ArrayBuffer ? value : new ArrayBuffer(0);
  }
  async write(path: string, data: string): Promise<void> {
    this.files.set(path, data);
  }
  async writeBinary(path: string, data: ArrayBuffer): Promise<void> {
    this.files.set(path, data);
  }
  async mkdir(): Promise<void> {
    /* folders are virtual in the memory adapter */
  }
  async remove(path: string): Promise<void> {
    this.files.delete(path);
  }
  async rename(oldPath: string, newPath: string): Promise<void> {
    const value = this.files.get(oldPath);
    if (value === undefined) throw new Error(`missing ${oldPath}`);
    this.files.delete(oldPath);
    this.files.set(newPath, value);
  }
}

function makeApp(files: TFile[] = [], contents = new Map<string, string>()) {
  const adapter = new MemoryAdapter();
  const byPath = new Map(files.map((file) => [file.path, file]));
  const listeners = new Map<string, ((...args: unknown[]) => void)[]>();
  const vault = {
    adapter,
    configDir: ".obsidian",
    getMarkdownFiles: () => files,
    getAbstractFileByPath: (path: string) => byPath.get(path) ?? null,
    cachedRead: vi.fn(async (file: TFile) => contents.get(file.path) ?? ""),
    on: vi.fn((event: string, cb: (...args: unknown[]) => void) => {
      const list = listeners.get(event) ?? [];
      list.push(cb);
      listeners.set(event, list);
      return { event, cb };
    }),
    offref: vi.fn(),
  };
  const app = { vault, workspace: {} };
  return { app, adapter, vault, listeners, byPath, contents };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

class SearchWorker {
  static instances: SearchWorker[] = [];
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: ((event: { message?: string }) => void) | null = null;
  posted: { id?: number; type?: string; model?: string; texts?: string[] }[] = [];
  dim = 384;
  terminated = false;

  constructor() {
    SearchWorker.instances.push(this);
  }

  postMessage(message: { id?: number; type?: string; model?: string; texts?: string[] }): void {
    this.posted.push(message);
    if (message.type === "init") {
      this.dim = getModelSpec(message.model ?? "").dim;
      queueMicrotask(() => {
        this.onmessage?.({
          data: { id: message.id, ok: true, device: "wasm", dtype: "q8" },
        });
      });
      return;
    }
    if (message.type === "embed") {
      const respond = () => {
        if (this.terminated) return;
        const vectors = (message.texts ?? []).map(() => {
          const vector = new Float32Array(this.dim);
          vector[0] = 1;
          return vector;
        });
        this.onmessage?.({
          data: { id: message.id, ok: true, vectors },
        });
      };
      const slow = (message.texts ?? []).some((text) => text.includes("slow"));
      if (slow) setTimeout(respond, 100);
      else queueMicrotask(respond);
    }
  }

  terminate(): void {
    this.terminated = true;
  }
}

describe("semanticStorage", () => {
  it("round-trips records, metadata and vectors", async () => {
    const { app, adapter } = makeApp();
    const store = new VectorStore();
    const vector = new Float32Array(384);
    vector[0] = 1;
    store.upsertFile("a.md", "a", ["hello"], [vector]);
    const fileMeta: Map<string, FileMeta> = new Map([
      ["a.md", { mtime: 1, size: 5 }],
    ]);
    await savePersistedIndex({app: app as never, dir: "plugins/test/semantic", model: "Xenova/bge-small-en-v1.5", store: store, fileMeta: fileMeta});
    expect(adapter.files.has("plugins/test/semantic/index.json")).toBe(true);
    expect(adapter.files.has("plugins/test/semantic/vectors.bin")).toBe(true);

    const loadedStore = new VectorStore();
    const statuses: string[] = [];
    const loaded = await loadPersistedIndex({app: app as never, dir: "plugins/test/semantic", model: "Xenova/bge-small-en-v1.5", store: loadedStore, onStatus: (status) => statuses.push(status)});
    expect(loaded?.ready).toBe(true);
    expect(loaded?.fileMeta.get("a.md")).toEqual({ mtime: 1, size: 5 });
    expect(loadedStore.size).toBe(1);
    expect(loadedStore.vectors[0][0]).toBe(1);
    expect(loadedStore.vectors[0]).toHaveLength(384);
    expect(statuses[0]).toContain("semantic index loaded");
  });

  it("returns null when the index is missing or incompatible", async () => {
    const { app, adapter } = makeApp();
    const store = new VectorStore();
    const missing = await loadPersistedIndex({app: app as never, dir: "missing", model: "Xenova/bge-small-en-v1.5", store: store});
    expect(missing).toBeNull();

    adapter.files.set(
      "dir/index.json",
      JSON.stringify({ version: 999, files: [], records: [] })
    );
    adapter.files.set("dir/vectors.bin", new ArrayBuffer(0));
    const incompatible = await loadPersistedIndex({app: app as never, dir: "dir", model: "Xenova/bge-small-en-v1.5", store: store});
    expect(incompatible).toBeNull();

    const storeWithRecord = new VectorStore();
    storeWithRecord.upsertFile("a.md", "a", ["x"], [new Float32Array(384).fill(0.1)]);
    const fileMeta: Map<string, FileMeta> = new Map([
      ["a.md", { mtime: 1, size: 1 }],
    ]);
    await savePersistedIndex({app: app as never, dir: "dir", model: "Xenova/bge-small-en-v1.5", store: storeWithRecord, fileMeta: fileMeta});
    adapter.files.set("dir/vectors.bin", new ArrayBuffer(0));
    await expect(
      loadPersistedIndex({app: app as never, dir: "dir", model: "Xenova/bge-small-en-v1.5", store: new VectorStore()})
    ).rejects.toThrow("truncated");

    adapter.files.set("dir/index.json", "{not-json");
    await expect(
      loadPersistedIndex({app: app as never, dir: "dir", model: "Xenova/bge-small-en-v1.5", store: store})
    ).rejects.toThrow();
  });
});

describe("semanticIndexer", () => {
  it("indexes vault files and persists checkpoints", async () => {
    const fileA = new TFile("a.md", { mtime: 1, size: 10 });
    const fileB = new TFile("b.md", { mtime: 2, size: 10 });
    const { app } = makeApp(
      [fileA, fileB],
      new Map([
        ["a.md", "Alpha note content"],
        ["b.md", "Beta note content"],
      ])
    );
    const store = new VectorStore();
    const fileMeta = new Map<string, FileMeta>();
    const embed = vi.fn(async (texts: string[]) =>
      texts.map(() => Float32Array.from([1, 0]))
    );
    const persist = vi.fn(async () => true);
    const statuses: string[] = [];
    let ready = false;
    const deps: IndexerDeps = {
      app: app as never,
      store,
      fileMeta,
      embed,
      persist,
      markReady: () => {
        ready = true;
      },
      onStatus: (status) => statuses.push(status),
      shouldStop: () => false,
    };
    await runFullIndex(deps);
    expect(ready).toBe(true);
    expect(store.size).toBe(2);
    expect(fileMeta.get("a.md")).toEqual({ mtime: 1, size: 10 });
    expect(persist).toHaveBeenCalledTimes(1);
    expect(statuses.some((status) => status.includes("semantic index ready"))).toBe(true);

    embed.mockClear();
    persist.mockClear();
    await runFullIndex(deps);
    expect(embed).not.toHaveBeenCalled();
    expect(persist).not.toHaveBeenCalled();
  });

  it("reuses unchanged chunk vectors for a single file", async () => {
    const file = new TFile("a.md", { mtime: 5, size: 20 });
    const { app } = makeApp([file], new Map([["a.md", "First note.\n\nSecond note."]]));
    const store = new VectorStore();
    store.upsertFile("a.md", "a", ["Title: a\n\nFirst note."], [Float32Array.from([1, 0])]);
    const fileMeta = new Map<string, FileMeta>();
    const embed = vi.fn(async (texts: string[]) =>
      texts.map(() => Float32Array.from([0, 1]))
    );
    const deps: IndexerDeps = {
      app: app as never,
      store,
      fileMeta,
      embed,
      persist: async () => true,
      markReady: () => undefined,
      shouldStop: () => false,
    };
    await indexSingleFile(deps, file);
    expect(fileMeta.get("a.md")).toEqual({ mtime: 5, size: 20 });
    expect(embed).toHaveBeenCalled();
  });
});

describe("semanticBenchmark", () => {
  it("collects stored chunks and falls back to synthetic samples", async () => {
    const store = new VectorStore();
    const longText = "x".repeat(200);
    store.upsertFile("a.md", "a", [longText], [Float32Array.from([1, 0])]);
    const { app } = makeApp();
    const samples = await collectBenchmarkSamples(app as never, store);
    expect(samples.chunks[0]).toBe(longText);
    expect(samples.queries.length).toBeGreaterThan(0);

    const emptySamples = await collectBenchmarkSamples(
      app as never,
      new VectorStore()
    );
    expect(emptySamples.chunks[0]).toContain("Fourier transform");
    expect(emptySamples.queries.length).toBeGreaterThan(0);
  });
});

describe("semanticVaultSync", () => {
  it("debounces changes, handles delete/rename and reports errors", async () => {
    vi.useFakeTimers();
    const file = new TFile("a.md", { mtime: 1, size: 5 });
    const { app, vault, listeners } = makeApp([file], new Map([["a.md", "hello"]]));
    const store = new VectorStore();
    store.upsertFile("a.md", "a", ["hello"], [Float32Array.from([1, 0])]);
    store.upsertFile("b.md", "b", ["old"], [Float32Array.from([0, 1])]);
    const fileMeta = new Map<string, FileMeta>([
      ["a.md", { mtime: 1, size: 5 }],
      ["b.md", { mtime: 1, size: 3 }],
    ]);
    const indexFile = vi.fn(async () => undefined);
    const schedulePersist = vi.fn();
    let active = true;
    const statuses: string[] = [];
    const sync = new VaultSync({
      app: app as never,
      store,
      fileMeta,
      isActive: () => active,
      init: async () => undefined,
      indexFile,
      schedulePersist,
      onStatus: (status) => statuses.push(status),
    });
    sync.register();
    sync.register();
    const registeredEvents = (
      vault.on as unknown as { mock: { calls: [string, unknown][] } }
    ).mock.calls.map(([event]) => event);
    expect(registeredEvents).toEqual([
      "modify",
      "create",
      "delete",
      "rename",
    ]);

    const modify = listeners.get("modify")?.[0];
    modify?.(file);
    await vi.advanceTimersByTimeAsync(1500);
    expect(indexFile).toHaveBeenCalledWith(file);
    expect(schedulePersist).toHaveBeenCalled();

    const del = listeners.get("delete")?.[0];
    del?.(file);
    expect(store.hasFile("a.md")).toBe(false);
    expect(fileMeta.has("a.md")).toBe(false);

    const rename = listeners.get("rename")?.[0];
    rename?.(file, "b.md");
    expect(store.hasFile("b.md")).toBe(false);
    expect(fileMeta.has("b.md")).toBe(false);

    indexFile.mockRejectedValueOnce(new Error("boom"));
    modify?.(file);
    await vi.advanceTimersByTimeAsync(1500);
    expect(statuses.some((status) => status.includes("boom"))).toBe(true);

    active = false;
    modify?.(file);
    await vi.advanceTimersByTimeAsync(1500);
    sync.dispose();
    expect(vault.offref).toHaveBeenCalledTimes(4);
  });
});

describe("SemanticIndex", () => {
  it("loads persisted state, exposes diagnostics and disables cleanly", async () => {
    const file = new TFile("a.md", { mtime: 1, size: 5 });
    const { app, adapter } = makeApp([file], new Map([["a.md", "hello"]]));
    const store = new VectorStore();
    store.upsertFile("a.md", "a", ["hello"], [new Float32Array(384).fill(0.1)]);
    const fileMeta = new Map<string, FileMeta>([["a.md", { mtime: 1, size: 5 }]]);
    await savePersistedIndex({app: app as never, dir: ".obsidian/plugins/test/semantic", model: "Xenova/bge-small-en-v1.5", store: store, fileMeta: fileMeta});
    expect(adapter.files.size).toBe(2);

    const statuses: string[] = [];
    const index = new SemanticIndex(app as never, {
      pluginId: "test",
      pluginDir: "",
      model: () => "Xenova/bge-small-en-v1.5",
      device: () => "wasm",
      onStatus: (status) => statuses.push(status),
    });
    await index.init();
    expect(index.chunkCount()).toBe(1);
    expect(index.isReady()).toBe(true);
    expect(index.statusString()).toBe("ok");

    index.setEnabled(false);
    expect(index.isEnabled()).toBe(false);
    expect(index.statusString()).toBe("disabled");
    await expect(index.searchText({ query: " ", topK: 5 })).resolves.toEqual([]);
    index.dispose();
    expect(statuses.some((status) => status.includes("semantic index loaded"))).toBe(true);
  });

  it("runs enabled search, query cache, timeout, reindex, warmup and benchmark", async () => {
    const fileA = new TFile("a.md", { mtime: 1, size: 30 });
    const fileB = new TFile("b.md", { mtime: 1, size: 30 });
    const { app } = makeApp(
      [fileA, fileB],
      new Map([
        ["a.md", "Alpha physics note."],
        ["b.md", "Beta chemistry note."],
      ])
    );
    vi.stubGlobal("Worker", SearchWorker);
    SearchWorker.instances = [];
    const statuses: string[] = [];
    const index = new SemanticIndex(app as never, {
      pluginId: "test",
      pluginDir: "",
      model: () => "Xenova/bge-small-en-v1.5",
      device: () => "wasm",
      onStatus: (status) => statuses.push(status),
    });
    await index.startBackgroundIndex();
    expect(index.chunkCount()).toBe(2);
    expect(index.state()).toBe("ready");

    const embedCount = () =>
      SearchWorker.instances.flatMap((worker) => worker.posted).filter(
        (message) => message.type === "embed"
      ).length;
    const beforeQuery = embedCount();
    const results = await index.searchText({ query: "alpha", topK: 2 });
    expect(results.length).toBeGreaterThan(0);
    expect(results[0].snippet).toContain("Alpha");
    const afterQuery = embedCount();
    expect(afterQuery).toBe(beforeQuery + 1);
    await index.searchText({ query: "alpha", topK: 2 });
    expect(embedCount()).toBe(afterQuery);

    const chunks = await index.searchByPath({
      path: "a.md",
      topK: 2,
      mode: "chunk",
    });
    expect(chunks.map((hit) => hit.path)).not.toContain("a.md");
    expect(chunks[0].chunk).toBeTruthy();
    const full = await index.searchByPath({ path: "a.md", topK: 2, mode: "full" });
    expect(full.every((hit) => hit.chunk === undefined)).toBe(true);

    await expect(
      index.searchText({ query: "slow query", topK: 1, timeoutMs: 5 })
    ).rejects.toThrow("timed out");

    await index.reindex();
    expect(index.chunkCount()).toBe(2);
    index.warmup(0);
    await new Promise((resolve) => setTimeout(resolve, 10));

    const benchmark = await index.benchmarkModels([
      "Xenova/bge-small-en-v1.5",
    ]);
    expect(benchmark).toHaveLength(1);
    expect(benchmark[0].dim).toBe(384);
    expect(benchmark[0].error).toBeUndefined();
    await index.startBackgroundIndex();
    index.dispose();
    expect(statuses.some((status) => status.includes("semantic index ready"))).toBe(true);
  });

  it("starts disabled searches with an empty index", async () => {
    const { app } = makeApp();
    const index = new SemanticIndex(app as never, {
      pluginId: "test",
      pluginDir: "",
      model: () => "Xenova/bge-small-en-v1.5",
      device: () => "wasm",
    });
    index.setEnabled(false);
    const hits = await index.searchByPath({ path: "missing.md", topK: 5 });
    expect(hits).toEqual([]);
    expect(index.isReady()).toBe(false);
    index.dispose();
  });
});
