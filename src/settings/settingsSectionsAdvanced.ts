/** Settings tab sections: harness, context engine, semantic search, sidebar. */

import { EMBEDDING_MODELS } from "../embedding/embeddingModels";
import type { SettingsHost } from "./settingsHost";
import {
  addBenchmarkButtonSetting,
  addDropdownSetting,
  addSliderSetting,
  addTextSetting,
  addToggleSetting,
} from "./settingsControls";

export function renderHarnessSection(
  containerEl: HTMLElement,
  host: SettingsHost
): void {
  containerEl.createEl("h3", { text: "Harness Mode (agentic retrieval)" });

  addDropdownSetting(containerEl, host, {
    name: "Model",
    desc: "Model used for harness research + completion (Alt+Shift+H).",
    key: "harnessModel",
    options: [
      { value: "deepseek-v4-flash", label: "deepseek-v4-flash" },
      { value: "deepseek-v4-pro", label: "deepseek-v4-pro" },
    ],
  });

  addSliderSetting(containerEl, host, {
    name: "Max tokens",
    desc: "Maximum tokens per harness completion.",
    key: "harnessMaxTokens",
    min: 100,
    max: 4000,
    step: 100,
  });

  addSliderSetting(containerEl, host, {
    name: "Research char budget",
    desc:
      "Total character budget for all tool reads during the research phase. Reads are refused once the budget is exhausted.",
    key: "harnessResearchCharBudget",
    min: 5000,
    max: 200000,
    step: 5000,
  });

  addSliderSetting(containerEl, host, {
    name: "Search top-k",
    desc: "Default candidate count returned by search_notes.",
    key: "harnessSearchTopK",
    min: 3,
    max: 30,
    step: 1,
  });

  addSliderSetting(containerEl, host, {
    name: "Read preview chars",
    desc: "Default chunk size returned by read_file before paging deeper.",
    key: "harnessReadPreviewChars",
    min: 500,
    max: 20000,
    step: 500,
  });

  addToggleSetting(containerEl, host, {
    name: "Enable semantic search",
    desc:
      "Blend local vector results into search_notes (falls back to fuzzy/fulltext when unavailable).",
    key: "harnessEnableSemantic",
    after: "semantic",
  });

  addSliderSetting(containerEl, host, {
    name: "Max tool rounds",
    desc:
      "How many rounds of tool-calling the harness may perform during research.",
    key: "harnessMaxToolRounds",
    min: 1,
    max: 15,
    step: 1,
  });
}

export function renderContextSection(
  containerEl: HTMLElement,
  host: SettingsHost
): void {
  containerEl.createEl("h3", { text: "Context Engine" });

  addTextSetting(containerEl, host, {
    name: "Buffer directory",
    desc: "Path to the working-buffer folder (e.g. '07 - Buffer/').",
    key: "bufferDirectory",
  });

  addSliderSetting(containerEl, host, {
    name: "Max chars per full note",
    desc: "Character cap applied to each N₁ / promoted N₂ note.",
    key: "maxCharsPerFullNote",
    min: 500,
    max: 10000,
    step: 500,
  });

  addSliderSetting(containerEl, host, {
    name: "Max outgoing N₁ notes",
    desc: "Cap on outgoing degree-1 neighbours included as full text.",
    key: "maxOutgoingDegree1Notes",
    min: 1,
    max: 100,
    step: 1,
  });

  addSliderSetting(containerEl, host, {
    name: "Max N₂ metadata notes",
    desc: "Cap on degree-2 neighbours included as metadata skeletons.",
    key: "maxDegree2Notes",
    min: 0,
    max: 200,
    step: 5,
  });
}

export function renderSemanticSection(
  containerEl: HTMLElement,
  host: SettingsHost
): void {
  containerEl.createEl("h3", {
    text: "Semantic Connections (local embeddings)",
  });

  addToggleSetting(containerEl, host, {
    name: "Enable semantic context",
    desc: "Compute vector-similar notes locally inside Obsidian.",
    key: "enableSemanticContext",
    after: "semantic",
  });

  addDropdownSetting(containerEl, host, {
    name: "Embedding model",
    desc:
      "Local sentence-embedding model. Larger models are more accurate but use more memory/VRAM. Changing this rebuilds the index.",
    key: "embeddingModel",
    options: EMBEDDING_MODELS.map((model) => ({
      value: model.id,
      label: model.label,
    })),
    after: "reindex",
  });

  addBenchmarkButtonSetting(containerEl, host, {
    name: "Benchmark embedding models",
    desc:
      "Loads each candidate model and times real queries/chunks on this machine. Downloads models on first run; takes several minutes.",
    buttonText: "Run benchmark",
  });

  addDropdownSetting(containerEl, host, {
    name: "Embedding device",
    desc:
      "Auto prefers the high-performance WebGPU adapter (fp16) and falls back to fp32, then WASM q8. Changing this rebuilds the index.",
    key: "embeddingDevice",
    options: [
      { value: "auto", label: "Auto" },
      { value: "webgpu", label: "WebGPU (GPU)" },
      { value: "wasm", label: "WASM (CPU)" },
    ],
    after: "reindex",
  });

  addSliderSetting(containerEl, host, {
    name: "Semantic full-note top-k",
    key: "semanticTopNFull",
    min: 0,
    max: 20,
    step: 1,
  });

  addSliderSetting(containerEl, host, {
    name: "Semantic chunk top-k",
    key: "semanticTopNChunks",
    min: 0,
    max: 20,
    step: 1,
  });
}

export function renderSidebarSection(
  containerEl: HTMLElement,
  host: SettingsHost
): void {
  containerEl.createEl("h3", { text: "Semantic Sidebar" });

  addSliderSetting(containerEl, host, {
    name: "Results limit",
    desc: "Maximum results shown in the Semantic Connections sidebar.",
    key: "sidebarResultsLimit",
    min: 5,
    max: 50,
    step: 5,
  });

  addToggleSetting(containerEl, host, {
    name: "Show similarity score",
    key: "showSimilarityScore",
  });
}
