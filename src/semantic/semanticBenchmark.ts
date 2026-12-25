/**
 * Embedding benchmark helpers. Runs candidate models in isolation and times
 * real query/chunk inference, collecting a small representative vault sample.
 */

import type { App } from "obsidian";
import { EmbeddingEngine } from "../embedding/embeddingEngine";
import { getModelSpec } from "../embedding/embeddingModels";
import type { EmbeddingDevice } from "../sharedTypes";
import { prepareChunks } from "./textChunker";
import type { VectorStore } from "../embedding/vectorStore";
import type { EmbeddingBenchmarkResult } from "./semanticTypes";
import { errorMessage } from "../sharedTypes";

export interface BenchmarkSamples {
  queries: string[];
  chunks: string[];
}

export async function collectBenchmarkSamples(
  app: App,
  store: VectorStore
): Promise<BenchmarkSamples> {
  let chunks = store.records
    .map((r) => r.text)
    .filter((t) => t && t.length > 120)
    .slice(0, 24);

  if (chunks.length < 8) {
    const files = app.vault.getMarkdownFiles().slice(0, 12);
    for (const file of files) {
      try {
        const content = await app.vault.cachedRead(file);
        chunks.push(...prepareChunks(file.basename, content).slice(0, 2));
      } catch {
        /* skip unreadable file */
      }
    }
  }

  if (chunks.length === 0) {
    chunks = [
      "The Fourier transform decomposes a square-integrable function into frequencies. Plancherel's theorem makes the transform an isometry on L2, and Parseval's identity follows as a corollary.",
    ];
  }

  const queries = chunks
    .slice(0, Math.min(8, chunks.length))
    .map((t) => t.slice(0, 600));
  return { queries, chunks };
}

export async function runBenchmarkModels(
  models: string[],
  device: EmbeddingDevice,
  samples: BenchmarkSamples,
  onStatus?: (status: string) => void
): Promise<EmbeddingBenchmarkResult[]> {
  const results: EmbeddingBenchmarkResult[] = [];

  for (const model of models) {
    onStatus?.(`benchmarking ${model}…`);
    const engine = new EmbeddingEngine({
      model,
      device,
      onStatus,
    });
    try {
      // Warmup compiles kernels and downloads the model if needed.
      await engine.embed([samples.queries[0]], "query");
      const qStart = performance.now();
      for (const query of samples.queries) {
        await engine.embedOne(query);
      }
      const queryMs = (performance.now() - qStart) / samples.queries.length;

      const cStart = performance.now();
      await engine.embed(samples.chunks, "index");
      const chunkMs = (performance.now() - cStart) / samples.chunks.length;

      results.push({
        model,
        device: engine.activeDevice ?? "unknown",
        dtype: engine.activeDtype ?? "?",
        dim: getModelSpec(model).dim,
        queryMs,
        chunkMs,
        chunksPerSec: chunkMs > 0 ? 1000 / chunkMs : 0,
      });
    } catch (err) {
      results.push({
        model,
        device: "-",
        dtype: "-",
        dim: 0,
        queryMs: 0,
        chunkMs: 0,
        chunksPerSec: 0,
        error: errorMessage(err),
      });
    } finally {
      engine.dispose();
    }
    // Let the UI breathe between models.
    await new Promise((resolve) => setTimeout(resolve, 50));
  }

  return results;
}
