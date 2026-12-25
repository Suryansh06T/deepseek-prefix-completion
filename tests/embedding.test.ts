import { afterEach, describe, expect, it, vi } from "vitest";
import {
  EMBEDDING_MODELS,
  ORT_WASM_BASE,
  TRANSFORMERS_URL,
  getModelSpec,
} from "../src/embedding/embeddingModels";
import { EMBEDDING_WORKER_SOURCE } from "../src/embedding/embeddingWorkerSource";
import { EmbeddingEngine } from "../src/embedding/embeddingEngine";
import {
  selectAttempts,
  validateEmbedding,
  watchdog,
} from "../src/embedding/embeddingWorkerLogic";

interface PostedMessage {
  id?: number;
  type?: string;
  model?: string;
  device?: string;
  texts?: string[];
}

class FakeWorker {
  static instances: FakeWorker[] = [];
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: ((event: { message?: string }) => void) | null = null;
  posted: PostedMessage[] = [];
  terminated = false;
  responseMode = "ok";
  dim = 384;

  constructor() {
    FakeWorker.instances.push(this);
  }

  postMessage(message: PostedMessage): void {
    this.posted.push(message);
    queueMicrotask(() => {
      if (this.responseMode === "error") {
        this.onmessage?.({
          data: { id: message.id, ok: false, error: "worker failure" },
        });
        return;
      }
      if (message.type === "init") {
        this.dim = getModelSpec(message.model ?? "").dim;
        this.onmessage?.({
          data: { id: message.id, ok: true, device: "wasm", dtype: "q8" },
        });
      } else if (message.type === "embed") {
        const vectors = (message.texts ?? []).map(() => {
          const vector = new Float32Array(this.dim);
          vector[0] = 1;
          return vector;
        });
        this.onmessage?.({
          data: { id: message.id, ok: true, vectors },
        });
      }
    });
  }

  terminate(): void {
    this.terminated = true;
  }
}

afterEach(() => {
  vi.unstubAllGlobals();
  FakeWorker.instances = [];
});

describe("embeddingModels", () => {
  it("lists models and resolves specs with fallback", () => {
    expect(EMBEDDING_MODELS.length).toBeGreaterThanOrEqual(5);
    const spec = getModelSpec("Xenova/bge-large-en-v1.5");
    expect(spec.dim).toBe(1024);
    expect(spec.pooling).toBe("cls");
    const unknown = getModelSpec("custom/model");
    expect(unknown.id).toBe("Xenova/bge-small-en-v1.5");
    expect(unknown.revision).toMatch(/^[0-9a-f]{40}$/);
    expect(unknown.dim).toBe(384);
    expect(TRANSFORMERS_URL).toContain("transformers");
    expect(ORT_WASM_BASE).toContain("onnxruntime-web@1.22.0-dev.20250409-89f8206ba4");
    for (const model of EMBEDDING_MODELS) {
      expect(model.revision).toMatch(/^[0-9a-f]{40}$/);
    }
  });
});

describe("embeddingWorkerSource", () => {
  it("interpolates pinned runtime URLs into the worker source", () => {
    expect(EMBEDDING_WORKER_SOURCE).not.toContain("__TF_URL__");
    expect(EMBEDDING_WORKER_SOURCE).not.toContain("__ORT_BASE__");
    expect(EMBEDDING_WORKER_SOURCE).toContain(TRANSFORMERS_URL);
    expect(EMBEDDING_WORKER_SOURCE).toContain(ORT_WASM_BASE);
    expect(EMBEDDING_WORKER_SOURCE).toContain("self.onmessage");
  });
});

describe("EmbeddingEngine", () => {
  it("exposes model and device state and resets on model change", () => {
    const engine = new EmbeddingEngine({
      model: "Xenova/all-MiniLM-L6-v2",
      device: "auto",
    });
    expect(engine.currentModel).toBe("Xenova/all-MiniLM-L6-v2");
    expect(engine.activeDevice).toBeNull();
    expect(engine.activeDtype).toBeNull();
    engine.setModel("Xenova/bge-small-en-v1.5");
    expect(engine.currentModel).toBe("Xenova/bge-small-en-v1.5");
    engine.setDevice("wasm");
    expect(engine.activeDevice).toBeNull();
    engine.dispose();
  });

  it("returns no vectors for an empty batch", async () => {
    const engine = new EmbeddingEngine({
      model: "Xenova/bge-small-en-v1.5",
      device: "wasm",
    });
    await expect(engine.embed([])).resolves.toEqual([]);
    expect(FakeWorker.instances).toHaveLength(0);
  });

  it("initialises the worker once and embeds prefixed inputs", async () => {
    vi.stubGlobal("Worker", FakeWorker);
    const statuses: string[] = [];
    const engine = new EmbeddingEngine({
      model: "onnx-community/embeddinggemma-300m-ONNX",
      device: "wasm",
      onStatus: (status) => statuses.push(status),
    });
    const result = await engine.embed(["hello"], "query");
    expect(result).toHaveLength(1);
    expect(result[0]).toHaveLength(768);
    expect(engine.activeDevice).toBe("wasm");
    expect(engine.activeDtype).toBe("q8");
    const worker = FakeWorker.instances[0];
    const initMessage = worker.posted.find((m) => m.type === "init");
    expect(initMessage?.model).toBe("onnx-community/embeddinggemma-300m-ONNX");
    const embedMessage = worker.posted.find((m) => m.type === "embed");
    expect(embedMessage?.texts?.[0]).toContain("task: search result");
    expect(statuses).toEqual([]);

    const single = await engine.embedOne("again");
    expect(single).toHaveLength(768);
    expect(FakeWorker.instances).toHaveLength(1);
    engine.dispose();
    expect(worker.terminated).toBe(true);
  });

  it("rejects when the worker reports an error", async () => {
    vi.stubGlobal("Worker", FakeWorker);
    const engine = new EmbeddingEngine({
      model: "Xenova/bge-small-en-v1.5",
      device: "wasm",
    });
    await engine.embed(["warm"]);
    FakeWorker.instances[0].responseMode = "error";
    await expect(engine.embedOne("fail")).rejects.toThrow("worker failure");
    engine.dispose();
  });
});

describe("embeddingWorkerLogic", () => {
  it("selects ordered backend attempts and filters fp16 when unsupported", () => {
    expect(selectAttempts("wasm", true, true)).toEqual([
      { dev: "wasm", dtype: "q8" },
    ]);
    expect(selectAttempts("webgpu", true, true)).toEqual([
      { dev: "webgpu", dtype: "fp16" },
    ]);
    expect(selectAttempts("auto", true, true, { webgpu: ["fp16"], wasm: ["q8"] })).toEqual([
      { dev: "webgpu", dtype: "fp16" },
      { dev: "wasm", dtype: "q8" },
    ]);
    expect(selectAttempts("auto", true, false, { webgpu: ["fp16", "q4f16", "fp32"], wasm: ["q8"] })).toEqual([
      { dev: "webgpu", dtype: "fp32" },
      { dev: "wasm", dtype: "q8" },
    ]);
    expect(selectAttempts("auto", false, false)).toEqual([
      { dev: "wasm", dtype: "q8" },
    ]);
  });

  it("rejects stalled work and resets on activity", async () => {
    vi.useFakeTimers();
    let resolveWork: (value: string) => void = () => undefined;
    const work = new Promise<string>((resolve) => {
      resolveWork = resolve;
    });
    const guarded = watchdog(work, 50, "stalled");
    await vi.advanceTimersByTimeAsync(40);
    guarded.activity();
    await vi.advanceTimersByTimeAsync(40);
    resolveWork("ok");
    await expect(guarded.promise).resolves.toBe("ok");

    const never = new Promise<string>(() => undefined);
    const failed = watchdog(never, 10, "stalled");
    const assertion = expect(failed.promise).rejects.toThrow("stalled");
    await vi.advanceTimersByTimeAsync(20);
    await assertion;
    vi.useRealTimers();
  });

  it("validates embedding vectors", () => {
    expect(() => validateEmbedding([])).toThrow("empty embedding");
    expect(() => validateEmbedding(null)).toThrow("empty embedding");
    expect(() => validateEmbedding([1, Number.NaN])).toThrow(
      "non-finite embeddings"
    );
    expect(() => validateEmbedding([0.1, 0.2])).not.toThrow();
  });
});
