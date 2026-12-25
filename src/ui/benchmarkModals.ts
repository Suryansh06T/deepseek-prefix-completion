/** Embedding benchmark picker and results modals. */

import { App, Modal } from "obsidian";
import { getModelSpec } from "../embedding/embeddingModels";
import type { EmbeddingBenchmarkResult } from "../semantic/semanticTypes";

export class EmbeddingBenchmarkPickerModal extends Modal {
  private models: string[];
  private onRun: (ids: string[]) => void;
  private selected = new Set<string>();

  constructor(
    app: App,
    models: string[],
    currentModel: string,
    onRun: (ids: string[]) => void
  ) {
    super(app);
    this.models = models;
    this.onRun = onRun;
    // Small/cached models first; the user opts into multi-hundred-MB ones.
    this.selected.add(currentModel);
    this.selected.add("Xenova/bge-small-en-v1.5");
  }

  onOpen() {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl("h3", { text: "Benchmark embedding models" });
    contentEl.createEl("p", {
      text: "Models are downloaded from Hugging Face the first time they run. Select which ones to measure — each one is timed on the current vault sample.",
      cls: "setting-item-description",
    });

    for (const model of this.models) {
      const spec = getModelSpec(model);
      const row = contentEl.createEl("label");
      row.style.cssText =
        "display:flex; align-items:center; gap:8px; padding:4px 0; font-size:13px; cursor:pointer;";
      const box = row.createEl("input", { type: "checkbox" });
      box.checked = this.selected.has(model);
      box.onchange = () => {
        if (box.checked) this.selected.add(model);
        else this.selected.delete(model);
      };
      row.createEl("span", {
        text: `${spec.label}${spec.sizeMB ? ` — ~${spec.sizeMB} MB download` : ""}`,
      });
    }

    const footer = contentEl.createEl("div");
    footer.style.cssText = "display:flex; justify-content:flex-end; gap:8px; margin-top:16px;";
    const cancel = footer.createEl("button", { text: "Cancel" });
    cancel.onclick = () => this.close();

    const run = footer.createEl("button", { text: "Run selected", cls: "mod-cta" });
    run.onclick = () => {
      const ids = this.models.filter((m) => this.selected.has(m));
      this.close();
      if (ids.length > 0) this.onRun(ids);
    };
  }

  onClose() {
    this.contentEl.empty();
  }
}

export class EmbeddingBenchmarkModal extends Modal {
  private results: EmbeddingBenchmarkResult[];
  private currentModel: string;

  constructor(app: App, results: EmbeddingBenchmarkResult[], currentModel: string) {
    super(app);
    this.results = results;
    this.currentModel = currentModel;
  }

  onOpen() {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl("h3", { text: "DeepSeek — Embedding Benchmark" });
    contentEl.createEl("p", {
      text: `Measured inside Obsidian on this machine. Current setting: ${this.currentModel}`,
      cls: "setting-item-description",
    });

    const table = contentEl.createEl("table");
    table.style.cssText = "width:100%; border-collapse:collapse; margin-top:10px;";
    const head = table.createEl("tr");
    ["Model", "Backend", "Dim", "Query", "Chunk", "Chunks/s"].forEach((h) => {
      const th = head.createEl("th", { text: h });
      th.style.cssText =
        "text-align:left; padding:6px; border-bottom:1px solid var(--background-modifier-border); font-size:11px; color:var(--text-muted); font-weight:normal;";
    });

    for (const r of this.results) {
      const row = table.createEl("tr");
      const spec = getModelSpec(r.model);
      const cells = [
        spec.label || r.model,
        r.error ? `failed: ${r.error}` : `${r.device} ${r.dtype}`,
        r.dim ? String(r.dim) : "-",
        r.queryMs ? `${r.queryMs.toFixed(0)} ms` : "-",
        r.chunkMs ? `${r.chunkMs.toFixed(0)} ms` : "-",
        r.chunksPerSec ? r.chunksPerSec.toFixed(2) : "-",
      ];
      for (const value of cells) {
        const td = row.createEl("td", { text: value });
        td.style.cssText =
          "padding:6px; border-bottom:1px solid var(--background-modifier-border); font-size:12px; font-family:var(--font-monospace);";
      }
    }

    contentEl.createEl("p", {
      text: "Query ≈ cost of one sidebar/completion lookup. Chunk ≈ per-chunk indexing cost. Changing the model in settings rebuilds the whole index.",
      cls: "setting-item-description",
    });
  }

  onClose() {
    this.contentEl.empty();
  }
}
