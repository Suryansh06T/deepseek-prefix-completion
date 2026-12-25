/**
 * EmbeddingEngine — in-process sentence embeddings for Obsidian.
 *
 * Runs Transformers.js (ONNX Runtime Web) inside a dedicated Web Worker so
 * WASM/WebGPU inference never blocks the editor/UI thread. There is no
 * external service or persistent GPU process.
 *
 * Design notes:
 * - Single worker keeps memory bounded (two model instances were unstable).
 * - WebGPU requests the high-performance adapter (dGPU on hybrid laptops) and
 *   uses fp16 weights; fp32 is kept only for the small models where it is
 *   cheap. WASM falls back to q8. Each device has an ordered dtype chain so a
 *   model that fails to compile on one precision still loads.
 * - Pooling and query/doc prefixes are per model (see embeddingModels.ts).
 * - The library is loaded lazily from a pinned jsDelivr ESM build; the model
 *   is downloaded once from Hugging Face and cached afterwards.
 */

import {
  getModelSpec,
  type EmbeddingLane,
  type EmbeddingModelSpec,
} from "./embeddingModels";
import type { EmbeddingDevice } from "../sharedTypes";
import { EMBEDDING_WORKER_SOURCE } from "./embeddingWorkerSource";
import { errorMessage } from "../sharedTypes";

export class EmbeddingDisposedError extends Error {
  constructor() {
    super("embedding worker disposed");
    this.name = "EmbeddingDisposedError";
  }
}

export interface EmbeddingEngineOptions {
  model: string;
  device: EmbeddingDevice;
  onStatus?: (status: string) => void;
}

interface WorkerMessage {
  type?: string;
  status?: string;
  id?: number;
  ok?: boolean;
  error?: string;
  device?: "webgpu" | "wasm";
  dtype?: string;
  vectors?: Array<Float32Array | number[]>;
}

interface PendingRequest {
  resolve: (message: WorkerMessage) => void;
  reject: (error: unknown) => void;
}

export class EmbeddingEngine {
  private worker: Worker | null = null;
  private blobUrl: string | null = null;
  private nextId = 1;
  private pending = new Map<number, PendingRequest>();
  private ready: Promise<void> | null = null;
  private resolvedDevice: "webgpu" | "wasm" | null = null;
  private resolvedDtype: string | null = null;
  private failed = false;
  private forceWasm = false;
  /** Serialises inference: the worker holds one ONNX session, which cannot
   * safely run overlapping calls (indexing vs. sidebar/warmup queries). */
  private embedQueue: Promise<void> = Promise.resolve();

  private model: string;
  private device: EmbeddingDevice;
  private onStatus?: (status: string) => void;

  constructor(opts: EmbeddingEngineOptions) {
    this.model = opts.model;
    this.device = opts.device;
    this.onStatus = opts.onStatus;
  }

  get currentModel(): string {
    return this.model;
  }

  get activeDevice(): "webgpu" | "wasm" | null {
    return this.resolvedDevice;
  }

  get activeDtype(): string | null {
    return this.resolvedDtype;
  }

  setModel(model: string): void {
    if (model === this.model) return;
    this.model = model;
    this.dispose();
  }

  setDevice(device: EmbeddingDevice): void {
    if (device === this.device) return;
    this.device = device;
    this.dispose();
  }

  private resetWorker(): void {
    if (this.worker) this.worker.terminate();
    this.worker = null;
    if (this.blobUrl) {
      URL.revokeObjectURL(this.blobUrl);
      this.blobUrl = null;
    }
    for (const p of this.pending.values()) {
      p.reject(new EmbeddingDisposedError());
    }
    this.pending.clear();
    this.ready = null;
    this.resolvedDevice = null;
    this.resolvedDtype = null;
    this.failed = false;
    this.embedQueue = Promise.resolve();
  }

  dispose(): void {
    this.forceWasm = false;
    this.resetWorker();
  }

  private ensureWorker(): Worker {
    if (this.worker) return this.worker;
    if (typeof Worker === "undefined") {
      throw new Error("Web Workers are unavailable in this environment");
    }
    const blob = new Blob([EMBEDDING_WORKER_SOURCE], {
      type: "text/javascript",
    });
    const url = URL.createObjectURL(blob);
    const worker = new Worker(url, { type: "module" });
    this.failed = false;
    this.blobUrl = url;
    worker.onmessage = (event: MessageEvent) =>
      this.handleMessage(event.data);
    worker.onerror = (event: ErrorEvent) => {
      const rawError: unknown = event.error;
      const message =
        (rawError instanceof Error && rawError.message) ||
        (typeof rawError === "string" ? rawError : "") ||
        event.message ||
        "embedding worker crashed";
      console.warn("Embedding worker error:", message, event);
      this.onStatus?.(`worker crashed: ${message}`);
      const error = new Error(message);
      this.failed = true;
      this.failAll(error);
      // Drop the dead worker so a later retry can recreate it.
      worker.terminate();
      if (this.worker === worker) this.worker = null;
      this.ready = null;
      this.resolvedDevice = null;
      this.resolvedDtype = null;
    };
    this.worker = worker;
    return worker;
  }

  private handleMessage(msg: unknown): void {
    if (typeof msg !== "object" || msg === null) return;
    const message = msg as WorkerMessage;
    if (message.type === "status") {
      this.onStatus?.(String(message.status ?? ""));
      return;
    }
    if (typeof message.id !== "number") return;
    const entry = this.pending.get(message.id);
    if (!entry) return;
    this.pending.delete(message.id);
    if (message.ok) entry.resolve(message);
    else
      entry.reject(
        new Error(String(message.error || "embedding worker error"))
      );
  }

  private failAll(error: Error): void {
    for (const p of this.pending.values()) p.reject(error);
    this.pending.clear();
  }

  private request(
    payload: Record<string, unknown>,
    timeoutMs = 0
  ): Promise<WorkerMessage> {
    const worker = this.ensureWorker();
    const id = this.nextId++;
    return new Promise<WorkerMessage>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | null = null;
      const entry: PendingRequest = {
        resolve: (message: WorkerMessage) => {
          if (timer !== null) clearTimeout(timer);
          resolve(message);
        },
        reject: (error: unknown) => {
          if (timer !== null) clearTimeout(timer);
          reject(error instanceof Error ? error : new Error(String(error)));
        },
      };
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          if (!this.pending.delete(id)) return;
          reject(
            new Error(`embedding request timed out after ${timeoutMs}ms`)
          );
        }, timeoutMs);
      }
      this.pending.set(id, entry);
      try {
        worker.postMessage({ ...payload, id });
      } catch (err) {
        this.pending.delete(id);
        if (timer !== null) clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private async ensureReady(): Promise<void> {
    if (this.ready) return this.ready;
    if (this.failed) throw new Error("embedding worker previously crashed");
    const readyPromise = (async () => {
      const spec = getModelSpec(this.model);
      const result = await this.request({
        type: "init",
        model: this.model,
        device: this.forceWasm ? "wasm" : this.device,
        dtypes: spec.dtypes,
        pooling: spec.pooling,
        revision: spec.revision,
      });
      if (
        (result.device !== "webgpu" && result.device !== "wasm") ||
        typeof result.dtype !== "string"
      ) {
        throw new Error("Invalid init response from embedding worker");
      }
      this.resolvedDevice = result.device;
      this.resolvedDtype = result.dtype;
    })();
    this.ready = readyPromise;
    try {
      await readyPromise;
    } catch (err) {
      if (this.ready === readyPromise) this.ready = null;
      throw err;
    }
  }

  /**
   * Embed a batch of texts. Inference runs in the worker, never on the UI
   * thread. Query traffic gets the model's instruction prefix; index traffic
   * gets the document prefix (most models use none).
   */
  async embed(
    texts: string[],
    lane: EmbeddingLane = "query",
    onProgress?: (done: number, total: number) => void
  ): Promise<Float32Array[]> {
    if (texts.length === 0) return [];
    await this.ensureReady();

    const spec = getModelSpec(this.model);
    const prefix = lane === "query" ? spec.queryPrefix : spec.docPrefix;
    const inputs = prefix ? texts.map((t) => prefix + t) : texts;

    try {
      return await this.runEmbedBatches(spec, inputs, texts.length, onProgress);
    } catch (err) {
      const message = errorMessage(err);
      const canFallback =
        this.device === "auto" &&
        !this.forceWasm &&
        this.resolvedDevice === "webgpu" &&
        !(err instanceof EmbeddingDisposedError);
      if (!canFallback) throw err;
      // Some WebGPU adapters load a session but produce NaN or crash during
      // real (longer/batched) inference. Drop to WASM once and retry.
      this.onStatus?.(
        `WebGPU inference failed (${message}); falling back to WASM`
      );
      this.forceWasm = true;
      this.resetWorker();
      await this.ensureReady();
      return await this.runEmbedBatches(spec, inputs, texts.length, onProgress);
    }
  }

  private async runEmbedBatches(
    spec: EmbeddingModelSpec,
    inputs: string[],
    total: number,
    onProgress?: (done: number, total: number) => void
  ): Promise<Float32Array[]> {
    // Batched inference on WebGPU can produce NaN on some drivers; process
    // single inputs there and keep batching for the WASM backend.
    const batchSize = Math.max(
      1,
      this.resolvedDevice === "webgpu" ? 1 : spec.maxBatch ?? inputs.length
    );
    const timeoutMs = this.resolvedDevice === "webgpu" ? 60_000 : 300_000;
    const vectors: Float32Array[] = [];

    for (let start = 0; start < inputs.length; start += batchSize) {
      const batch = inputs.slice(start, start + batchSize);
      const run = this.embedQueue.then(() =>
        this.request(
          {
            type: "embed",
            texts: batch,
            pooling: spec.pooling,
          },
          timeoutMs
        )
      );
      // Keep the chain alive even when a request rejects.
      this.embedQueue = run.then(
        () => undefined,
        () => undefined
      );
      const result = await run;
      const rawVectors = result.vectors;
      if (!Array.isArray(rawVectors)) {
        throw new Error("Invalid embed response from embedding worker");
      }
      const batchVectors = rawVectors.map((v) => {
        if (v instanceof Float32Array) return v;
        if (Array.isArray(v)) return Float32Array.from(v);
        throw new Error("Invalid vector payload from embedding worker");
      });
      if (batchVectors.length !== batch.length) {
        throw new Error(
          `embedding worker returned ${batchVectors.length} vectors for ${batch.length} inputs`
        );
      }
      for (const v of batchVectors) {
        if (!v || v.length !== spec.dim) {
          throw new Error(
            `embedding dimension mismatch: expected ${spec.dim}, got ${v?.length ?? 0}`
          );
        }
        for (let i = 0; i < v.length; i++) {
          if (!Number.isFinite(v[i])) {
            throw new Error("embedding worker produced non-finite values");
          }
        }
      }
      vectors.push(...batchVectors);
      onProgress?.(vectors.length, total);
    }
    return vectors;
  }

  async embedOne(text: string): Promise<Float32Array> {
    const [vec] = await this.embed([text], "query");
    return vec;
  }
}
