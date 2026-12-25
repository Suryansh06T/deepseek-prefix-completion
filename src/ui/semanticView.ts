/** Right-sidebar view listing semantically similar notes for the active file. */

import { ItemView, TFile, WorkspaceLeaf } from "obsidian";
import type { SemanticIndex } from "../semantic/semanticIndex";
import type { DeepSeekSettings } from "../settings/settingsConfig";

export interface SemanticViewHost {
  semantic: SemanticIndex;
  settings: DeepSeekSettings;
}

export const VIEW_TYPE_SEMANTIC_CONNECTIONS = "semantic-connections-view";

export class SemanticConnectionsView extends ItemView {
  plugin: SemanticViewHost;
  private retryInterval: ReturnType<typeof setInterval> | null = null;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private currentFile: TFile | null = null;

  constructor(leaf: WorkspaceLeaf, plugin: SemanticViewHost) {
    super(leaf);
    this.plugin = plugin;
  }

  getViewType() {
    return VIEW_TYPE_SEMANTIC_CONNECTIONS;
  }
  getDisplayText() {
    return "Semantic Connections";
  }
  getIcon() {
    return "git-merge";
  }

  async onOpen() {
    this.registerEvent(
      this.app.workspace.on("file-open", (file) => {
        this.currentFile = file;
        if (this.debounceTimer) clearTimeout(this.debounceTimer);
        this.debounceTimer = setTimeout(() => {
          void this.updateView();
        }, 400);
      })
    );
    this.currentFile = this.app.workspace.getActiveFile();
    void this.updateView();
  }

  clearRetryLoop() {
    if (this.retryInterval) {
      clearInterval(this.retryInterval);
      this.retryInterval = null;
    }
  }

  async updateView() {
    this.clearRetryLoop();
    const container = this.contentEl;
    container.empty();
    container.createEl("h4", { text: "Semantic Connections", cls: "semantic-header" });

    if (!this.currentFile || this.currentFile.extension !== "md") {
      container.createEl("p", {
        text: "Open an atomic note to view neighbors.",
        cls: "semantic-muted",
      });
      return;
    }

    const listContainer = container.createEl("div", { cls: "semantic-list" });
    listContainer.createEl("div", {
      text: `Searching latent space...`,
      cls: "semantic-muted semantic-loading",
    });
    await this.fetchAndRender(listContainer);
  }

  async fetchAndRender(listContainer: HTMLElement) {
    if (!this.currentFile) return;
    if (!this.plugin.semantic.isEnabled()) {
      listContainer.empty();
      listContainer.createEl("p", {
        text: "Semantic search is disabled in settings.",
        cls: "semantic-muted",
      });
      return;
    }
    if (!this.plugin.semantic.isReady()) {
      // First launch (or a model change) rebuilds the whole index; keep the
      // sidebar honest instead of reporting "no neighbours" during the build.
      if (this.plugin.semantic.state() === "unavailable") {
        this.renderErrorState(listContainer);
        return;
      }
      listContainer.empty();
      listContainer.createEl("p", {
        text: `Building semantic index — ${this.plugin.semantic.statusString()}…`,
        cls: "semantic-muted semantic-loading",
      });
      this.retryInterval = setInterval(() => {
        if (
          this.plugin.semantic.isReady() ||
          this.plugin.semantic.state() === "unavailable"
        ) {
          this.clearRetryLoop();
          void this.updateView();
        }
      }, 3000);
      return;
    }
    try {
      const results = await this.plugin.semantic.searchByPath({
        path: this.currentFile.path,
        topK: this.plugin.settings.sidebarResultsLimit,
        mode: "full",
      });
      listContainer.empty();

      if (results.length === 0) {
        listContainer.createEl("p", {
          text: "No geometric neighbors found.",
          cls: "semantic-muted",
        });
        return;
      }

      for (const r of results) {
        const destFile = this.app.vault.getAbstractFileByPath(r.path);
        if (destFile instanceof TFile) {
          const item = listContainer.createEl("div", { cls: "semantic-item" });
          const titleRow = item.createEl("div", { cls: "semantic-item-title-row" });
          titleRow.createEl("span", {
            text: destFile.basename,
            cls: "semantic-item-title",
          });
          if (this.plugin.settings.showSimilarityScore)
            titleRow.createEl("span", {
              text: (r.score * 100).toFixed(1) + "%",
              cls: "semantic-item-score",
            });
          const dirPath =
            destFile.parent?.path === "/" ? "Root" : destFile.parent?.path;
          item.createEl("div", { text: dirPath, cls: "semantic-item-path" });
          item.onclick = () => {
            void this.app.workspace.getLeaf(false).openFile(destFile);
          };
        }
      }
    } catch (err) {
      this.renderErrorState(listContainer, err);
    }
  }

  renderErrorState(listContainer: HTMLElement, err?: unknown) {
    this.clearRetryLoop();
    listContainer.empty();
    const errorBox = listContainer.createEl("div", { cls: "semantic-error" });
    const detail = err instanceof Error ? ` ${err.message}` : "";
    errorBox.createEl("div", {
      text: `Semantic index unavailable (embedding model failed to load).${detail}`,
    });
    const retry = errorBox.createEl("button", { text: "Retry indexing" });
    retry.onclick = () => {
      void this.plugin.semantic.reindex();
      void this.updateView();
    };
  }

  async onClose() {
    this.clearRetryLoop();
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
  }
}
