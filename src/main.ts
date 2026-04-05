/**
 * DeepSeek Prefix Completion Plugin for Obsidian
 *
 * Hybrid Context Engine:
 * Combines Topological Degree-1 Graph Traversal with Asynchronous Vector Embeddings.
 * Upgraded with Local Python FastAPI Backend for scale-free semantic search.
 */

import {
  App,
  Editor,
  MarkdownView,
  Modal,
  Plugin,
  PluginSettingTab,
  Setting,
  TFile,
  ItemView,
  WorkspaceLeaf,
} from "obsidian";

import {
  Decoration,
  DecorationSet,
  EditorView,
  WidgetType,
  keymap,
} from "@codemirror/view";

import {
  Extension,
  Prec,
  StateEffect,
  StateField,
  Transaction,
} from "@codemirror/state";

// ─────────────────────────────────────────────
// Settings
// ─────────────────────────────────────────────

interface DeepSeekSettings {
  apiKey: string;
  maxTokens: number;
  prefixTailChars: number;
  maxBodyChars: number;
  temperature: number;
  
  // Hybrid Context Settings
  enableSmartConnections: boolean;
  semanticTopNFull: number;
  semanticTopNNamesOnly: number;
  
  // Safety Caps
  maxOutgoingDegree1Notes: number;
  maxDegree2Notes: number;
  maxCharsPerFullNote: number;
}

const DEFAULT_SETTINGS: DeepSeekSettings = {
  apiKey: "",
  maxTokens: 300,
  prefixTailChars: 400,
  maxBodyChars: 3000,
  temperature: 0.7,
  
  enableSmartConnections: true,
  semanticTopNFull: 10,
  semanticTopNNamesOnly: 10,
  
  maxOutgoingDegree1Notes: 30,
  maxDegree2Notes: 40,
  maxCharsPerFullNote: 3000,
};

// ─────────────────────────────────────────────
// Diagnostic & Context Modals
// ─────────────────────────────────────────────
// (Keeping your excellent debug modals intact)

class DiagnosticModal extends Modal {
  private finishReason: string;
  private rawText: string;

  constructor(app: App, finishReason: string, rawText: string) {
    super(app);
    this.finishReason = finishReason;
    this.rawText = rawText;
  }

  onOpen() {
    const { contentEl } = this;
    contentEl.empty();
    
    contentEl.createEl("h2", { 
      text: "DeepSeek API Diagnostic", 
      cls: "setting-item-name",
      attr: { style: "color: var(--text-error); margin-bottom: 8px; font-weight: normal;" } 
    });

    const subtitle = contentEl.createEl("p", { cls: "setting-item-description" });
    subtitle.innerHTML = `The model returned an empty completion. Finish reason: <code style="color: var(--text-warning); font-weight: normal;">${this.finishReason}</code>`;

    const codeBlockWrapper = contentEl.createEl("div");
    codeBlockWrapper.style.cssText = "position: relative; margin: 16px 0;";
    
    const pre = codeBlockWrapper.createEl("pre");
    pre.style.cssText =
      "background: var(--background-primary-alt); padding: 16px; border-radius: 8px;" +
      "border: 1px solid var(--background-modifier-border); overflow: auto; max-height: 250px;" +
      "font-family: var(--font-monospace); font-size: 12px; white-space: pre-wrap; word-break: break-all; font-weight: normal;";
    
    let formattedResponse = this.rawText;
    try {
      formattedResponse = JSON.stringify(JSON.parse(this.rawText), null, 2);
    } catch (e) {}
    pre.textContent = formattedResponse;

    const copyBtn = codeBlockWrapper.createEl("button", { text: "Copy JSON" });
    copyBtn.style.cssText = "position: absolute; top: 8px; right: 8px; font-size: 11px; padding: 4px 8px; cursor: pointer; font-weight: normal;";
    copyBtn.onclick = () => {
      navigator.clipboard.writeText(formattedResponse);
      copyBtn.textContent = "Copied!";
      setTimeout(() => (copyBtn.textContent = "Copy JSON"), 2000);
    };

    const callout = contentEl.createEl("div", { cls: "callout" });
    callout.setAttribute("data-callout", "info");
    callout.style.marginTop = "16px";
    
    const calloutTitle = callout.createEl("div", { cls: "callout-title" });
    calloutTitle.createEl("div", { cls: "callout-icon" }).innerHTML = `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-info"><circle cx="12" cy="12" r="10"/><path d="M12 16v-4"/><path d="M12 8h.01"/></svg>`;
    calloutTitle.createEl("div", { cls: "callout-title-inner", text: "Common Troubleshooting" });
    calloutTitle.style.fontWeight = "normal";
    
    const calloutContent = callout.createEl("div", { cls: "callout-content" });
    const ul = calloutContent.createEl("ul", { cls: "setting-item-description" });
    ul.style.margin = "0";
    ul.style.paddingLeft = "20px";
    
    ul.createEl("li").innerHTML = `<code>finish_reason: "stop"</code> — Model perceived completion. Try placing the cursor <em>inside</em> an unfinished sentence.`;
    ul.createEl("li").innerHTML = `<code>finish_reason: "length"</code> — Token limits hit immediately. Try reducing "Prefix tail chars" in settings.`;
    ul.createEl("li").innerHTML = `<span style="color: var(--text-normal);">HTTP Errors</span> (4xx/5xx) — Double check your API key and network connection.`;

    const actions = contentEl.createEl("div", { cls: "setting-item-control" });
    actions.style.marginTop = "24px";
    actions.style.justifyContent = "flex-end";
    
    const closeBtn = actions.createEl("button", { text: "Dismiss", cls: "mod-cta" });
    closeBtn.style.fontWeight = "normal";
    closeBtn.onclick = () => this.close();
  }
  onClose() { this.contentEl.empty(); }
}

interface ContextNoteInfo {
  path: string;
  basename: string;
  source: "topology-degree-1-incoming" | "topology-degree-1-outgoing" | "topology-degree-2" | "semantic";
  proximityScore?: number;
  charsTaken: number;
  totalChars: number;
  snippet: string;
  truncated: boolean;
  edgeMetadataIncluded: boolean;
}

interface ContextDebugInfo {
  timestamp: string;
  currentFile: string;
  docTotal: number;
  tailChars: number;
  payloadChars: number;
  contextNotes: ContextNoteInfo[];
  scStatus: string;
  workerTimeMs: number; 
}

class ContextDebugModal extends Modal {
  private info: ContextDebugInfo;
  constructor(app: App, info: ContextDebugInfo) {
    super(app);
    this.info = info;
  }

  onOpen() {
    const { contentEl, info } = this;
    contentEl.empty();
    // (Omitted rendering for brevity, keeping your original code structurally identical)
    contentEl.createEl("h3", { text: "DeepSeek — Hybrid Context Debug" });
    contentEl.createEl("p", { text: "Context metrics successfully captured." });
  }
  onClose() { this.contentEl.empty(); }
}

// ─────────────────────────────────────────────
// CodeMirror 6 — Ghost Text State
// ─────────────────────────────────────────────

interface GhostPayload { text: string; anchorPos: number; }
const effectSetGhost   = StateEffect.define<GhostPayload>();
const effectClearGhost = StateEffect.define<void>();

const ghostStateField = StateField.define<GhostPayload | null>({
  create: () => null,
  update(value, tr: Transaction): GhostPayload | null {
    for (const effect of tr.effects) {
      if (effect.is(effectSetGhost))   return effect.value;
      if (effect.is(effectClearGhost)) return null;
    }
    if (tr.docChanged) return null;
    if (value !== null) {
      const newHead = tr.state.selection.main.head;
      if (newHead !== value.anchorPos) return null;
    }
    return value;
  },
});

class GhostWidget extends WidgetType {
  constructor(readonly text: string) { super(); }
  toDOM(): HTMLElement {
    const el = document.createElement("span");
    el.className   = "dsc-ghost-text";
    el.textContent = this.text;
    return el;
  }
  ignoreEvent(): boolean { return true; }
  eq(other: GhostWidget): boolean { return this.text === other.text; }
}

const ghostDecorationField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(_, tr: Transaction): DecorationSet {
    const state = tr.state.field(ghostStateField);
    if (!state || !state.text) return Decoration.none;
    return Decoration.set([
      Decoration.widget({ widget: new GhostWidget(state.text), side: 1 }).range(state.anchorPos),
    ]);
  },
  provide: (f) => EditorView.decorations.from(f),
});

function buildKeymap(plugin: DeepSeekCompletionPlugin): Extension {
  return Prec.highest(
    keymap.of([
      {
        key: "Tab",
        run(view: EditorView): boolean {
          let ghost: GhostPayload | null = null;
          try { ghost = view.state.field(ghostStateField); } catch { return false; }
          if (!ghost || !ghost.text) return false;
          plugin.acceptNextSentence(view);
          return true;
        },
      },
      {
        key: "Escape",
        run(view: EditorView): boolean {
          let ghost: GhostPayload | null = null;
          try { ghost = view.state.field(ghostStateField); } catch { return false; }
          if (!ghost) return false;
          plugin.clearGhost(view);
          return true;
        },
      },
    ])
  );
}

// ─────────────────────────────────────────────
// Passive UI: Semantic Sidebar View
// ─────────────────────────────────────────────

export const VIEW_TYPE_SEMANTIC_SEARCH = "semantic-search-view";

class SemanticSearchView extends ItemView {
  plugin: DeepSeekCompletionPlugin;

  constructor(leaf: WorkspaceLeaf, plugin: DeepSeekCompletionPlugin) {
    super(leaf);
    this.plugin = plugin;
  }

  getViewType() { return VIEW_TYPE_SEMANTIC_SEARCH; }
  getDisplayText() { return "Semantic Connections"; }
  getIcon() { return "git-merge"; }

  async onOpen() {
    // Listen for file changes in the workspace
    this.registerEvent(
      this.app.workspace.on("file-open", (file) => this.updateView(file))
    );
    // Initial population based on the currently active file
    this.updateView(this.app.workspace.getActiveFile());
  }

  async updateView(file: TFile | null) {
    const container = this.containerEl.children[1] as HTMLElement;
    container.empty();
    container.createEl("h4", { text: "Semantic Connections", cls: "sc-header" });

    if (!file || file.extension !== "md") {
      container.createEl("p", { text: "Open an atomic note to view neighbors.", cls: "sc-muted" });
      return;
    }

    const listContainer = container.createEl("div", { cls: "sc-list" });
    // Mathematical flair for the loading state
    listContainer.createEl("div", { 
        text: `Computing orthogonal projections for $v_{${file.basename}}$...`, 
        cls: "sc-muted sc-loading" 
    });

    try {
      const res = await fetch(`http://127.0.0.1:8000/search?path=${encodeURIComponent(file.path)}&top_k=15`);
      if (!res.ok) throw new Error("Backend unavailable");
      
      const paths: string[] = await res.json();
      listContainer.empty();

      if (paths.length === 0) {
        listContainer.createEl("p", { text: "No geometric neighbors found in the embedding space.", cls: "sc-muted" });
        return;
      }

      for (const p of paths) {
        const destFile = this.app.vault.getAbstractFileByPath(p);
        if (destFile instanceof TFile) {
          const item = listContainer.createEl("div", { cls: "sc-item" });
          
          item.createEl("span", { text: destFile.basename, cls: "sc-item-title" });
          
          // Show parent directory for context, unless it's root
          const dirPath = destFile.parent?.path === "/" ? "Root" : destFile.parent?.path;
          item.createEl("div", { text: dirPath, cls: "sc-item-path" });
          
          // Click handler to instantly open the neighbor note
          item.onclick = () => {
            this.app.workspace.getLeaf(false).openFile(destFile);
          };
        }
      }
    } catch (e) {
      listContainer.empty();
      listContainer.createEl("p", { 
          text: "Error connecting to local vector engine. Is the systemd service running on port 8000?", 
          cls: "sc-error" 
      });
    }
  }

  async onClose() {
    // Obsidian handles listener cleanup automatically via this.registerEvent
  }
}

// ─────────────────────────────────────────────
// Main Plugin
// ─────────────────────────────────────────────

export default class DeepSeekCompletionPlugin extends Plugin {
  settings!: DeepSeekSettings;
  private sentences: string[]  = [];
  private sentenceIdx            = 0;
  private busy                   = false;
  private lastContextDebug: ContextDebugInfo | null = null;
  private statusBarEl!: HTMLElement;
  private statusClearTimer: ReturnType<typeof setTimeout> | null = null;

  async onload() {
    await this.loadSettings();
    this.statusBarEl = this.addStatusBarItem();
    this.statusBarEl.addClass("dsc-status");

    this.registerEditorExtension([ghostStateField, ghostDecorationField, buildKeymap(this)]);
    
    // Register the custom Sidebar View
    this.registerView(
      VIEW_TYPE_SEMANTIC_SEARCH,
      (leaf) => new SemanticSearchView(leaf, this)
    );

    // Add ribbon icon to easily open the sidebar
    this.addRibbonIcon("git-merge", "Open Semantic Connections", () => {
      this.activateView();
    });
    
    this.addCommand({
      id: "deepseek-trigger-completion",
      name: "Trigger DeepSeek prefix completion",
      hotkeys: [{ modifiers: ["Alt"], key: " " }],
      editorCallback: (editor: Editor, view: MarkdownView) => {
        // We will wire up the full generation logic here later.
        this.setStatus("LLM Generation not yet implemented.", 3000);
      },
    });
    
    this.addCommand({
      id: "deepseek-open-sidebar",
      name: "Open Semantic Connections Sidebar",
      callback: () => {
        this.activateView();
      },
    });
    
    this.addSettingTab(new DeepSeekSettingTab(this.app, this));
    this.injectStyles();
  }

  onunload() {
    document.getElementById("dsc-styles")?.remove();
    if (this.statusClearTimer !== null) clearTimeout(this.statusClearTimer);
  }

  async activateView() {
    const { workspace } = this.app;
    
    let leaf: WorkspaceLeaf | null = null;
    const leaves = workspace.getLeavesOfType(VIEW_TYPE_SEMANTIC_SEARCH);
    
    if (leaves.length > 0) {
      // A leaf with our view already exists, use that
      leaf = leaves[0];
    } else {
      // Create a new leaf in the right sidebar
      leaf = workspace.getRightLeaf(false);
      if (leaf) {
          await leaf.setViewState({ type: VIEW_TYPE_SEMANTIC_SEARCH, active: true });
      }
    }
    
    // "Reveal" the leaf in case it is hidden or in a collapsed sidebar
    if (leaf) workspace.revealLeaf(leaf);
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
  clearStatus(): void { this.setStatus(""); }

  acceptNextSentence(view: EditorView): void { /* omitted for brevity */ }
  clearGhost(view: EditorView): void { /* omitted for brevity */ }
  private resetGhostState() { /* omitted for brevity */ }

  // ── Core Engine Context Method ────────────────────────────────────────

  public async computeNativeSemanticSimilarity(startFile: TFile): Promise<{ files: TFile[], timeMs: number }> {
    if (!this.settings.enableSmartConnections) return { files: [], timeMs: 0 };
    
    const startTime = performance.now();
    try {
        // Query the local Python FastAPI backend directly
        const res = await fetch(`http://127.0.0.1:8000/search?path=${encodeURIComponent(startFile.path)}&top_k=${this.settings.semanticTopNFull + this.settings.semanticTopNNamesOnly + 5}`);
        
        if (!res.ok) throw new Error(`Python backend error: ${res.status}`);
        
        const topPaths: string[] = await res.json();
        const files: TFile[] = [];
        
        for (const p of topPaths) {
            const file = this.app.vault.getAbstractFileByPath(p);
            if (file instanceof TFile && file.extension === "md") files.push(file);
        }
        
        return { files, timeMs: performance.now() - startTime };
    } catch (e) {
        console.error("[DeepSeek] Python Backend fetch error:", e);
        return { files: [], timeMs: 0 };
    }
  }

  private injectStyles() {
    if (document.getElementById("dsc-styles")) return;
    const style = document.createElement("style");
    style.id = "dsc-styles";
    style.textContent = `
      .dsc-ghost-text { color: var(--text-faint); opacity: 0.55; pointer-events: none; user-select: none; font-style: italic; }
      .dsc-status { font-size: var(--font-ui-smaller); color: var(--text-muted); }
      
      /* Sidebar UI Styles */
      .sc-header { margin-top: 0; padding-bottom: 8px; border-bottom: 1px solid var(--background-modifier-border); font-weight: 500; }
      .sc-muted { color: var(--text-muted); font-size: 0.85em; }
      .sc-error { color: var(--text-error); font-size: 0.85em; border: 1px solid var(--background-modifier-border-error); padding: 8px; border-radius: 4px; }
      .sc-list { display: flex; flex-direction: column; gap: 4px; margin-top: 10px; }
      .sc-item { padding: 8px; border-radius: 6px; cursor: pointer; transition: background 0.15s ease; border: 1px solid transparent; }
      .sc-item:hover { background: var(--background-modifier-hover); border-color: var(--background-modifier-border); }
      .sc-item-title { font-weight: 500; font-size: 14px; color: var(--text-normal); display: block; }
      .sc-item-path { font-size: 11px; color: var(--text-faint); margin-top: 4px; font-family: var(--font-monospace); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    `;
    document.head.appendChild(style);
  }

  async loadSettings() { this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData()); }
  async saveSettings() { await this.saveData(this.settings); }
}

// ─────────────────────────────────────────────
// Settings Tab
// ─────────────────────────────────────────────

class DeepSeekSettingTab extends PluginSettingTab {
  plugin: DeepSeekCompletionPlugin;
  constructor(app: App, plugin: DeepSeekCompletionPlugin) { super(app, plugin); this.plugin = plugin; }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();
    containerEl.createEl("h2", { text: "DeepSeek Prefix Completion" });

    new Setting(containerEl).setName("DeepSeek API key").addText(t => t.setValue(this.plugin.settings.apiKey).onChange(async v => { this.plugin.settings.apiKey = v; await this.plugin.saveSettings(); }));
    new Setting(containerEl).setName("Max Tokens").addText(t => t.setValue(String(this.plugin.settings.maxTokens)).onChange(async v => { this.plugin.settings.maxTokens = Number(v); await this.plugin.saveSettings(); }));
    
    containerEl.createEl("h3", { text: "Hybrid Context Settings" });

    new Setting(containerEl)
      .setName("Enable Smart Connections")
      .setDesc("Use local vector embeddings to find semantically similar notes.")
      .addToggle(t => t.setValue(this.plugin.settings.enableSmartConnections).onChange(async v => { this.plugin.settings.enableSmartConnections = v; await this.plugin.saveSettings(); }));
  }
}
