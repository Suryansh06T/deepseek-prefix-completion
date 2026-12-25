/**
 * DeepSeek Prefix Completion Plugin for Obsidian
 *
 * Hybrid Context Engine:
 * Restores Native Obsidian N1/N2 Topological Traversal for Maximum Style Context.
 * Runs dense vector math in-process via Transformers.js (WebGPU, WASM fallback).
 * Optimized for Prefix Caching via strict deterministic payloads.
 *
 * v2 — Degree-2 Promotion:
 * When total degree-1 neighbours < D1_THRESHOLD (5), the topologically closest
 * degree-2 nodes (ranked by shared-edge count with N₁) are promoted to full
 * text context instead of remaining as structural skeletons.
 */

import { MarkdownView, Plugin } from "obsidian";
import type { Editor, MarkdownFileInfo, Modifier } from "obsidian";
import type { EditorView } from "@codemirror/view";
import {
  runCompletion,
  type CompletionHost,
} from "./completion/completionWorkflow";
import type { ContextDebugInfo } from "./context/contextTypes";
import { EMBEDDING_MODELS } from "./embedding/embeddingModels";
import { SemanticIndex } from "./semantic/semanticIndex";
import {
  normalizeSettings,
  type DeepSeekSettings,
} from "./settings/settingsConfig";
import type { CompletionMode } from "./sharedTypes";
import { DeepSeekSettingTab } from "./settings/settingsTab";
import { injectStyles } from "./ui/pluginStyles";
import {
  EmbeddingBenchmarkModal,
  EmbeddingBenchmarkPickerModal,
} from "./ui/benchmarkModals";
import { ContextDebugModal } from "./ui/debugModal";
import { DiagnosticModal } from "./ui/diagnosticModal";
import {
  GhostSession,
  buildKeymap,
  effectClearGhost,
  effectSetGhost,
  ghostDecorationField,
  ghostStateField,
} from "./ui/ghostText";
import {
  VIEW_TYPE_SEMANTIC_CONNECTIONS,
  SemanticConnectionsView,
} from "./ui/semanticView";
import { errorMessage } from "./sharedTypes";

export default class DeepSeekCompletionPlugin
  extends Plugin
  implements CompletionHost
{
  settings!: DeepSeekSettings;
  semantic!: SemanticIndex;
  /** Ring buffer of recent semantic status lines (for live diagnostics). */
  semanticLog: string[] = [];
  private ghost = new GhostSession();
  busy = false;
  private lastContextDebug: ContextDebugInfo | null = null;
  private statusBarEl!: HTMLElement;
  private statusClearTimer: ReturnType<typeof setTimeout> | null = null;
  private benchmarking = false;
  private abortController: AbortController | null = null;

  async onload() {
    await this.loadSettings();
    this.statusBarEl = this.addStatusBarItem();
    this.statusBarEl.addClass("dsc-status");

    // In-process semantic index (local embeddings, no external service).
    this.semantic = new SemanticIndex(this.app, {
      pluginId: this.manifest.id,
      pluginDir:
        this.manifest.dir ??
        `${this.app.vault.configDir}/plugins/${this.manifest.id}`,
      model: () => this.settings.embeddingModel,
      device: () => this.settings.embeddingDevice,
      onStatus: (status) => {
        this.setStatus(status);
        if (status) {
          const line = `${new Date().toLocaleTimeString()} ${status}`;
          this.semanticLog.push(line);
          if (this.semanticLog.length > 200) this.semanticLog.shift();
        }
      },
    });
    this.semantic.attach();
    this.syncSemanticActivation(false);
    this.app.workspace.onLayoutReady(() => {
      void this.semantic.startBackgroundIndex();
      this.semantic.warmup();
    });

    this.registerEditorExtension([
      ghostStateField,
      ghostDecorationField,
      buildKeymap(this),
    ]);
    this.registerView(
      VIEW_TYPE_SEMANTIC_CONNECTIONS,
      (leaf) => new SemanticConnectionsView(leaf, this)
    );
    this.addRibbonIcon("git-merge", "Open Semantic Connections", () => {
      void this.activateView();
    });

    this.addCommand({
      id: "deepseek-open-semantic-connections",
      name: "Open Semantic Connections sidebar",
      callback: () => {
        void this.activateView();
      },
    });

    this.registerEditorModeCommand(
      "deepseek-trigger-completion",
      "Trigger DeepSeek prefix completion",
      ["Alt"],
      " ",
      "normal"
    );
    this.registerEditorModeCommand(
      "deepseek-trigger-thinking-completion",
      "Trigger DeepSeek thinking completion",
      ["Alt", "Shift"],
      " ",
      "thinking"
    );
    this.registerEditorModeCommand(
      "deepseek-trigger-harness-completion",
      "Trigger DeepSeek harness completion (agentic retrieval)",
      ["Alt", "Shift"],
      "h",
      "harness"
    );

    this.addCommand({
      id: "deepseek-show-context-debug",
      name: "Show last context debug info",
      callback: () => {
        if (!this.lastContextDebug) {
          this.setStatus("no completion run yet", 4000);
          return;
        }
        new ContextDebugModal(this.app, this.lastContextDebug).open();
      },
    });

    this.addCommand({
      id: "deepseek-benchmark-embeddings",
      name: "Benchmark embedding models",
      callback: () => {
        void this.runEmbeddingBenchmark();
      },
    });

    this.addSettingTab(new DeepSeekSettingTab(this.app, this));
    injectStyles();
  }

  onunload() {
    document.getElementById("dsc-styles")?.remove();
    if (this.statusClearTimer !== null) clearTimeout(this.statusClearTimer);
    this.semantic?.dispose();
  }

  async activateView() {
    await this.app.workspace.ensureSideLeaf(VIEW_TYPE_SEMANTIC_CONNECTIONS, "right", {
      active: true,
      reveal: true,
    });
  }

  /** Measure candidate embedding models on this machine (real WebGPU/WASM). */
  async runEmbeddingBenchmark(ids?: string[]): Promise<void> {
    if (this.benchmarking) return;
    const models = ids?.filter((id) =>
      EMBEDDING_MODELS.some((m) => m.id === id)
    );
    if (!models || models.length === 0) {
      new EmbeddingBenchmarkPickerModal(
        this.app,
        EMBEDDING_MODELS.map((m) => m.id),
        this.settings.embeddingModel,
        (selected) => {
          void this.runEmbeddingBenchmark(selected);
        }
      ).open();
      return;
    }
    this.benchmarking = true;
    this.setStatus("benchmarking embedding models…");
    try {
      const results = await this.semantic.benchmarkModels(models, (status) =>
        this.setStatus(status)
      );
      new EmbeddingBenchmarkModal(
        this.app,
        results,
        this.settings.embeddingModel
      ).open();
      this.setStatus("benchmark finished", 5000);
    } catch (err) {
      const message = errorMessage(err);
      this.setStatus(`benchmark failed: ${message}`, 8000);
    } finally {
      this.benchmarking = false;
    }
  }

  setStatus(text: string, autoClearMs = 0): void {
    if (this.statusClearTimer !== null) clearTimeout(this.statusClearTimer);
    this.statusBarEl.setText(text ? `DeepSeek: ${text}` : "");
    if (text && autoClearMs > 0) {
      this.statusClearTimer = setTimeout(() => {
        this.statusBarEl.setText("");
        this.statusClearTimer = null;
      }, autoClearMs);
    }
  }

  clearStatus(): void {
    this.setStatus("");
  }

  abortStream(): void {
    if (!this.abortController) return;
    this.abortController.abort();
    this.setStatus("Stream aborted.", 3000);
  }

  acceptNextSentence(view: EditorView): void {
    if (this.busy) {
      this.setStatus("Model is streaming...", 2000);
      return;
    }
    const next = this.ghost.takeNext();
    if (!next) {
      this.clearGhost(view);
      return;
    }

    const pos = view.state.selection.main.head;
    const { sentence, remaining, remainingCount } = next;

    view.dispatch(
      view.state.update({
        changes: { from: pos, insert: sentence },
        selection: { anchor: pos + sentence.length },
        effects: remaining
          ? effectSetGhost.of({
              text: remaining,
              anchorPos: pos + sentence.length,
            })
          : effectClearGhost.of(),
        scrollIntoView: true,
      })
    );

    if (remaining) {
      this.setStatus(`${remainingCount} left — Tab / Esc`);
    } else {
      this.ghost.clear();
      this.setStatus("Done", 3000);
    }
  }

  clearGhost(view: EditorView): void {
    view.dispatch({ effects: effectClearGhost.of() });
    this.ghost.clear();
    this.clearStatus();
  }

  // ── CompletionHost setters ───────────────────────────────────

  setBusy(busy: boolean): void {
    this.busy = busy;
  }

  setAbortController(controller: AbortController | null): void {
    this.abortController = controller;
  }

  setLastContextDebug(info: ContextDebugInfo): void {
    this.lastContextDebug = info;
  }

  setSentences(sentences: string[]): void {
    this.ghost.setSentences(sentences);
  }

  showGhost(view: EditorView, text: string, anchorPos: number): void {
    view.dispatch({
      effects: effectSetGhost.of({ text, anchorPos }),
    });
  }

  showEmptyResponseDialog(finishReason: string, usageSummary: string): void {
    new DiagnosticModal(this.app, finishReason, usageSummary).open();
  }

  // ── Core Engine ───────────────────────────────────────────────

  private registerEditorModeCommand(
    id: string,
    name: string,
    modifiers: Modifier[],
    key: string,
    mode: CompletionMode
  ): void {
    this.addCommand({
      id,
      name,
      hotkeys: [{ modifiers, key }],
      editorCallback: (editor: Editor, ctx: MarkdownView | MarkdownFileInfo) => {
        if (!(ctx instanceof MarkdownView)) return;
        void this.triggerCompletion(editor, ctx, mode);
      },
    });
  }

  async triggerCompletion(
    editor: Editor,
    view: MarkdownView,
    mode: CompletionMode = "normal"
  ): Promise<void> {
    if (this.busy) return;
    await runCompletion(this, editor, view, mode);
  }

  // ── Persistence ───────────────────────────────────────────────

  /** Single owner of the semantic enablement/startup policy. */
  syncSemanticActivation(startIndex = true): void {
    this.semantic.setEnabled(
      this.settings.enableSemanticContext || this.settings.harnessEnableSemantic
    );
    if (startIndex) void this.semantic.startBackgroundIndex();
  }

  async loadSettings() {
    this.settings = normalizeSettings(await this.loadData());
  }

  async saveSettings() {
    await this.saveData(this.settings);
  }
}
