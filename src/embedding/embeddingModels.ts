/**
 * Embedding model catalogue and pinned runtime URLs.
 *
 * Model specs describe vector dimensions, pooling strategy and preferred
 * ONNX precision fallbacks per execution device.
 */

/** "query" applies the model's query prefix; "index" applies the doc prefix. */
export type EmbeddingLane = "query" | "index";
export type Pooling = "mean" | "cls" | "last_token";

export const TRANSFORMERS_URL = "https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.8.1/+esm";

// ONNX Runtime Web build used by the pinned Transformers.js release.
export const ORT_WASM_BASE = "https://cdn.jsdelivr.net/npm/onnxruntime-web@1.22.0-dev.20250409-89f8206ba4/dist/";

export interface EmbeddingModelSpec {
  id: string;
  /** Human label for the settings dropdown. */
  label: string;
  dim: number;
  pooling: Pooling;
  /** Ordered ONNX precision fallbacks per device. */
  dtypes: { webgpu: string[]; wasm: string[] };
  /** Prepended to query text only (instruction-tuned models). */
  queryPrefix?: string;
  /** Prepended to indexed/document text only. */
  docPrefix?: string;
  /** Short quality/speed hint for the UI. */
  hint?: string;
  /** Approximate download size of the primary dtype, in MB. */
  sizeMB?: number;
  /** Upper bound on texts sent to the pipeline in one call. */
  maxBatch?: number;
  /** Pinned Hugging Face model revision (commit SHA). */
  revision?: string;
}

/**
 * Curated catalogue. Only models with a Transformers.js-compatible ONNX export
 * are listed. Order is fastest → most capable.
 */
export const EMBEDDING_MODELS: EmbeddingModelSpec[] = [
  {
    id: "Xenova/all-MiniLM-L6-v2",
    revision: "751bff37182d3f1213fa05d7196b954e230abad9",
    label: "all-MiniLM-L6-v2 — 384d, fastest",
    dim: 384,
    pooling: "mean",
    dtypes: { webgpu: ["fp16", "q4f16", "fp32"], wasm: ["q8"] },
    sizeMB: 43,
    hint: "smallest, lowest quality",
  },
  {
    id: "Xenova/bge-small-en-v1.5",
    revision: "ea104dacec62c0de699686887e3f920caeb4f3e3",
    label: "bge-small — 384d, fast (old default)",
    dim: 384,
    pooling: "cls",
    dtypes: { webgpu: ["fp16", "q4f16", "fp32"], wasm: ["q8"] },
    sizeMB: 64,
    hint: "~55 ms/query",
  },
  {
    id: "Xenova/bge-base-en-v1.5",
    revision: "4d6cd88e18e51a5e020c2c305726d76ada9c03cf",
    label: "bge-base — 768d, balanced",
    dim: 768,
    pooling: "cls",
    dtypes: { webgpu: ["fp16", "q4f16", "fp32"], wasm: ["q8"] },
    sizeMB: 208,
    hint: "~180 ms/query",
  },
  {
    id: "Xenova/bge-large-en-v1.5",
    revision: "dfeef6070b90658e1b391a6940efdb0925c1de6f",
    label: "bge-large — 1024d, best default",
    dim: 1024,
    pooling: "cls",
    dtypes: { webgpu: ["fp16", "q4f16", "fp32"], wasm: ["q8"] },
    sizeMB: 638,
    hint: "~500 ms/query, ~11 min full index",
  },
  {
    id: "onnx-community/embeddinggemma-300m-ONNX",
    revision: "5090578d9565bb06545b4552f76e6bc2c93e4a66",
    label: "embeddinggemma-300m — 768d, multilingual",
    dim: 768,
    pooling: "mean",
    dtypes: { webgpu: ["q4f16", "fp16"], wasm: ["q8"] },
    sizeMB: 167,
    queryPrefix: "task: search result | query: ",
    docPrefix: "title: none | text: ",
    hint: "2k token context",
  },
  {
    id: "Xenova/bge-m3",
    revision: "4de13258303883538bd53b696b452bf8099f0858",
    label: "bge-m3 — 1024d, multilingual, 8k ctx",
    dim: 1024,
    pooling: "cls",
    dtypes: { webgpu: ["fp16", "q4f16"], wasm: ["q8"] },
    sizeMB: 1081,
    hint: "~900 ms/query",
  },
  {
    id: "onnx-community/Qwen3-Embedding-0.6B-ONNX",
    revision: "c25a394dd583836952667c12f008335071b3f43d",
    label: "Qwen3-Embedding-0.6B — 1024d, most capable",
    dim: 1024,
    pooling: "last_token",
    // Prefer fp16 on GPUs with shader-f16; WASM q8 is the portable fallback.
    dtypes: { webgpu: ["fp16", "q4f16"], wasm: ["q8"] },
    sizeMB: 541,
    maxBatch: 1,
    queryPrefix:
      "Instruct: Given a note, retrieve related notes from the same vault\nQuery: ",
    hint: "slowest; decoder model",
  },
];

const FALLBACK_SPEC: EmbeddingModelSpec = {
  id: "Xenova/bge-small-en-v1.5",
  label: "bge-small — 384d, fast (old default)",
  revision: "ea104dacec62c0de699686887e3f920caeb4f3e3",
  dim: 384,
  pooling: "cls",
  dtypes: { webgpu: ["fp16", "fp32"], wasm: ["q8"] },
};

export function getModelSpec(model: string): EmbeddingModelSpec {
  return EMBEDDING_MODELS.find((m) => m.id === model) ?? FALLBACK_SPEC;
}
