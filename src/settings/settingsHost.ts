/** Host surface consumed by the settings tab and its section builders. */

import type { Plugin } from "obsidian";
import type { SemanticIndex } from "../semantic/semanticIndex";
import type { DeepSeekSettings } from "./settingsConfig";

export interface SettingsHost extends Plugin {
  settings: DeepSeekSettings;
  semantic: SemanticIndex;
  saveSettings(): Promise<void>;
  runEmbeddingBenchmark(ids?: string[]): Promise<void>;
  syncSemanticActivation(): void;
  setStatus(text: string, autoClearMs?: number): void;
}
