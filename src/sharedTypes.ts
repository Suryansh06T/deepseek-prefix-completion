/** Canonical literal unions shared across plugin modules. */

export type CompletionMode = "normal" | "thinking" | "harness";
export type ReasoningEffort = "high" | "max";
export type EmbeddingDevice = "auto" | "webgpu" | "wasm";

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
