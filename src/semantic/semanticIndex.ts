/**
 * SemanticIndex — in-process embedding index owned by the plugin.
 *
 * Responsibilities:
 *   - own the EmbeddingEngine + VectorStore
 *   - load/save the vector index (plugin data folder)
 *   - keep the index in sync with vault create/modify/delete/rename events
 *   - expose path and text semantic-search queries
 *
 * Embeddings run on demand and the pipeline is disposed when the plugin unloads.
 */

import { App, TFile, normalizePath } from "obsidian";
import { EmbeddingEngine } from "../embedding/embeddingEngine";
import { VectorStore } from "../embedding/vectorStore";
import { prepareChunks } from "./textChunker";
import { loadPersistedIndex, savePersistedIndex, type LoadedIndexState } from "./semanticStorage";
import { collectBenchmarkSamples, runBenchmarkModels } from "./semanticBenchmark";
import { indexSingleFile, runFullIndex, type IndexerDeps } from "./semanticIndexer";
import { VaultSync } from "./semanticVaultSync";
import { safeCachedRead } from "../safeRead";
import type {
  EmbeddingBenchmarkResult,
  FileMeta,
  SearchByPathOptions,
  SearchTextOptions,
  SemanticIndexOptions,
  SemanticPathHit,
  SemanticState,
  SemanticTextHit,
} from "./semanticTypes";
import { errorMessage } from "../sharedTypes";


/** Query vectors are deterministic, so caching them is free accuracy-wise. */
const QUERY_CACHE_LIMIT = 256;


function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        reject(new Error(`semantic query timed out after ${ms}ms`));
      }
    }, ms);
    p.then(
      (value) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(value);
        }
      },
      (err) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      }
    );
  });
}

export class SemanticIndex {
  private app: App;
  private opts: SemanticIndexOptions;
  private store = new VectorStore();
  private engine: EmbeddingEngine | null = null;
  private fileMeta = new Map<string, FileMeta>();

  private initPromise: Promise<void> | null = null;
  private indexPromise: Promise<void> | null = null;
  private persistPromise: Promise<boolean> | null = null;
  private persistTimer: ReturnType<typeof setTimeout> | null = null;

  private loaded = false;
  private ready = false;
  private fatal = false;
  private disposed = false;
  private enabled = true;
  private generation = 0;
  private benchmarking = false;

  private warmTimer: ReturnType<typeof setTimeout> | null = null;
  private vaultSync: VaultSync;

  /** LRU of query text → vector (Map preserves insertion order). */
  private queryCache = new Map<string, Float32Array>();

  constructor(app: App, opts: SemanticIndexOptions) {
    this.app = app;
    this.opts = opts;
    this.vaultSync = new VaultSync({
      app,
      store: this.store,
      fileMeta: this.fileMeta,
      isActive: () => this.enabled && !this.disposed,
      init: () => this.init(),
      indexFile: (file) => this.indexFile(file),
      schedulePersist: () => this.schedulePersist(),
      onStatus: opts.onStatus,
    });
  }

  /** Explicitly attach vault lifecycle listeners (called by the plugin). */
  attach(): void {
    this.vaultSync.register();
  }

  // ── Lifecycle ────────────────────────────────────────────────

  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
  }

  private resetEngineState(): void {
    this.generation++;
    this.indexPromise = null;
    this.store.clear();
    this.fileMeta.clear();
    this.queryCache.clear();
    this.ready = false;
    this.fatal = false;
    if (this.engine) {
      this.engine.dispose();
      this.engine = null;
    }
  }

  /** Force a full rebuild (used when the embedding model/device changes). */
  reindex(): Promise<void> {
    if (this.benchmarking) return Promise.resolve();
    this.resetEngineState();
    return this.startBackgroundIndex();
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  dispose(): void {
    this.disposed = true;
    this.vaultSync.dispose();
    if (this.persistTimer !== null) {
      clearTimeout(this.persistTimer);
      this.persistTimer = null;
    }
    if (this.warmTimer !== null) {
      clearTimeout(this.warmTimer);
      this.warmTimer = null;
    }
    this.engine?.dispose();
    this.engine = null;
    this.queryCache.clear();
  }

  // ── Settings / engine sync ───────────────────────────────────

  private ensureEngine(): EmbeddingEngine {
    const model = this.opts.model();
    const device = this.opts.device();
    if (!this.engine) {
      this.engine = new EmbeddingEngine({
        model,
        device,
        onStatus: (s) => this.opts.onStatus?.(s),
      });
    } else {
      if (this.engine.currentModel !== model) {
        this.engine.setModel(model);
        // Vectors from a different model are not comparable → rebuild.
        this.store.clear();
        this.fileMeta.clear();
        this.queryCache.clear();
        this.ready = false;
      }
      this.engine.setDevice(device);
    }
    return this.engine;
  }

  private dir(): string {
    const base =
      this.opts.pluginDir ||
      `${this.app.vault.configDir}/plugins/${this.opts.pluginId}`;
    return normalizePath(`${base}/semantic`);
  }

  // ── Load / persist ───────────────────────────────────────────

  async init(): Promise<void> {
    if (this.loaded) return;
    if (this.initPromise) return this.initPromise;
    this.initPromise = this.doInit();
    try {
      await this.initPromise;
      this.loaded = true;
    } finally {
      this.initPromise = null;
    }
  }

  private async doInit(): Promise<void> {
    const engine = this.ensureEngine();
    let loaded: LoadedIndexState | null;
    try {
      loaded = await loadPersistedIndex({
        app: this.app,
        dir: this.dir(),
        model: engine.currentModel,
        store: this.store,
        onStatus: this.opts.onStatus,
      });
    } catch (err) {
      const message = errorMessage(err);
      console.warn("Failed to load persisted semantic index", err);
      this.opts.onStatus?.(`failed to load persisted index: ${message}`);
      throw err;
    }
    if (!loaded) return;
    this.fileMeta.clear();
    for (const [path, meta] of loaded.fileMeta) {
      this.fileMeta.set(path, meta);
    }
    this.ready = loaded.ready;
  }

  private async persist(): Promise<boolean> {
    if (this.fatal || this.disposed || this.store.size === 0) return true;

    const run = () =>
      savePersistedIndex({
        app: this.app,
        dir: this.dir(),
        model: this.ensureEngine().currentModel,
        store: this.store,
        fileMeta: this.fileMeta,
        onStatus: this.opts.onStatus,
      });

    // Serialise concurrent saves (indexing + vault events).
    const chained: Promise<boolean> = (
      this.persistPromise ?? Promise.resolve(true)
    ).then(run, run);
    this.persistPromise = chained;
    return chained;
  }

  /** Coalesce incremental saves; vectors.bin can be tens of MB with 1024d. */
  private schedulePersist(delayMs = 20000): void {
    if (this.persistTimer !== null) clearTimeout(this.persistTimer);
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null;
      void this.persist();
    }, delayMs);
  }

  /**
   * Load the model into memory after startup so the first sidebar lookup or
   * completion does not pay the 638 MB load/compile cost.
   */
  warmup(delayMs = 5000): void {
    if (this.warmTimer !== null) return;
    this.warmTimer = setTimeout(() => {
      this.warmTimer = null;
      if (!this.enabled || this.disposed || this.store.size === 0) return;
      // Indexing already keeps the engine warm; do not queue contention.
      if (this.indexPromise || this.benchmarking) return;
      void this.ensureEngine()
        .embedOne("warmup")
        .catch(() => {
          /* the real query will surface the error */
        });
    }, delayMs);
  }

  // ── Indexing ─────────────────────────────────────────────────

  startBackgroundIndex(): Promise<void> {
    if (!this.enabled || this.fatal || this.disposed || this.benchmarking) {
      return Promise.resolve();
    }
    if (this.indexPromise) return this.indexPromise;
    const gen = this.generation;
    this.indexPromise = this.runIndex(gen)
      .catch((err) => {
        if (gen !== this.generation) return;
        this.fatal = true;
        const msg = errorMessage(err);
        console.warn("Semantic indexing failed", err);
        this.opts.onStatus?.(`semantic index unavailable: ${msg}`);
      })
      .finally(() => {
        if (gen === this.generation) this.indexPromise = null;
      });
    return this.indexPromise;
  }

  private indexerDeps(gen: number): IndexerDeps {
    return {
      app: this.app,
      store: this.store,
      fileMeta: this.fileMeta,
      embed: (texts, lane) => this.ensureEngine().embed(texts, lane),
      persist: () => this.persist(),
      markReady: () => {
        this.ready = true;
      },
      onStatus: this.opts.onStatus,
      shouldStop: () => this.disposed || !this.enabled || gen !== this.generation,
    };
  }

  private async runIndex(gen: number): Promise<void> {
    await this.init();
    if (this.disposed) return;
    await runFullIndex(this.indexerDeps(gen));
  }

  private async indexFile(file: TFile): Promise<void> {
    await indexSingleFile(this.indexerDeps(this.generation), file);
  }

  // ── Queries ──────────────────────────────────────────────────

  private async prepareSearch(): Promise<boolean> {
    if (this.benchmarking) return false;
    await this.init();
    if (!this.store.size) {
      void this.startBackgroundIndex();
      return false;
    }
    return true;
  }

  /**
   * Embed a query string, reusing the vector when the same text was embedded
   * recently. The completion path issues the same query twice (full-note and
   * chunk bridge) and the sidebar re-runs it on every file-open, so this saves
   * two of every three query inferences.
   */
  private async embedQuery(text: string): Promise<Float32Array> {
    const cached = this.queryCache.get(text);
    if (cached) {
      // Refresh LRU position.
      this.queryCache.delete(text);
      this.queryCache.set(text, cached);
      return cached;
    }
    const vector = await this.ensureEngine().embedOne(text);
    this.queryCache.set(text, vector);
    while (this.queryCache.size > QUERY_CACHE_LIMIT) {
      const [oldest] = Array.from(this.queryCache.keys());
      if (oldest === undefined) break;
      this.queryCache.delete(oldest);
    }
    return vector;
  }

  async searchByPath(
    options: SearchByPathOptions
  ): Promise<SemanticPathHit[]> {
    const { path, topK, mode = "full", timeoutMs } = options;
    if (topK <= 0) return [];
    const work = this.doSearchByPath(path, topK, mode);
    return timeoutMs ? withTimeout(work, timeoutMs) : work;
  }

  private async doSearchByPath(
    path: string,
    topK: number,
    mode: "full" | "chunk"
  ): Promise<SemanticPathHit[]> {
    if (!(await this.prepareSearch())) return [];

    const file = this.app.vault.getAbstractFileByPath(path);
    const fallbackName = path.split("/").pop()?.replace(/\.md$/i, "") ?? path;
    const basename = file instanceof TFile ? file.basename : fallbackName;

    let queryText = `Title: ${basename}`;
    if (file instanceof TFile) {
      const content = await safeCachedRead(
        this.app,
        file,
        "semantic query text"
      );
      if (content !== null) {
        const chunks = prepareChunks(basename, content);
        queryText = chunks[0] ?? queryText;
      }
    }

    const query = await this.embedQuery(queryText);
    const hits = this.store.searchDedup(query, topK, path);

    if (mode === "chunk") {
      return hits.map((h) => ({ path: h.path, score: h.score, chunk: h.snippet }));
    }
    return hits.map((h) => ({ path: h.path, score: h.score }));
  }

  async searchText(
    options: SearchTextOptions
  ): Promise<SemanticTextHit[]> {
    const { query, topK, timeoutMs } = options;
    if (!query.trim() || topK <= 0) return [];
    const work = this.doSearchText(query, topK);
    return timeoutMs ? withTimeout(work, timeoutMs) : work;
  }

  private async doSearchText(
    query: string,
    topK: number
  ): Promise<SemanticTextHit[]> {
    if (!(await this.prepareSearch())) return [];
    const vector = await this.embedQuery(query);
    return this.store
      .searchDedup(vector, topK)
      .map((h) => ({
        path: h.path,
        score: h.score,
        snippet: h.snippet.slice(0, 300).replace(/\s+/g, " ").trim(),
      }));
  }

  // ── Benchmarking ─────────────────────────────────────────────

  /**
   * Load each candidate model in turn and time real inference on this machine.
   * Runs inside Obsidian so WebGPU is measured for real (Node has no adapter).
   * The live engine is disposed first to keep memory bounded on low-RAM
   * machines; the index is restarted afterwards.
   */
  async benchmarkModels(
    models: string[],
    onStatus?: (status: string) => void
  ): Promise<EmbeddingBenchmarkResult[]> {
    const samples = await collectBenchmarkSamples(this.app, this.store);
    if (this.benchmarking) return [];
    this.benchmarking = true;
    this.resetEngineState();

    try {
      const results = await runBenchmarkModels(
        models,
        this.opts.device(),
        samples,
        onStatus
      );
      onStatus?.("benchmark finished");
      return results;
    } finally {
      this.benchmarking = false;
      this.engine = null;
      this.queryCache.clear();
      if (this.enabled && !this.disposed) {
        void this.startBackgroundIndex();
      }
    }
  }

  // ── Diagnostics ──────────────────────────────────────────────

  state(): SemanticState {
    if (!this.enabled) return "disabled";
    if (this.fatal) return "unavailable";
    if (this.indexPromise || this.benchmarking) return "indexing";
    if (!this.ready) return "partial";
    return "ready";
  }

  statusString(): string {
    const state = this.state();
    if (state === "disabled" || state === "unavailable") return state;
    if (state === "indexing") return "indexing";
    if (state === "partial") return this.store.size ? "partial" : "warming up";
    const device = this.engine?.activeDevice;
    const dtype = this.engine?.activeDtype;
    return device ? `${device}${dtype ? ` ${dtype}` : ""}` : "ok";
  }

  /** True once the index covers the vault (or was loaded from disk). */
  isReady(): boolean {
    return this.ready && this.store.size > 0;
  }

  chunkCount(): number {
    return this.store.size;
  }
}
