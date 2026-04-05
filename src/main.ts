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

  // UI & Network Customization
  sidebarResultsLimit: number;
  showSimilarityScore: boolean;
  backendPort: number;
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

  sidebarResultsLimit: 15,
  showSimilarityScore: true,
  backendPort: 8000,
};

// ─────────────────────────────────────────────
// Diagnostic & Context Modals
// ─────────────────────────────────────────────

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
  source: string;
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
    
    const header = contentEl.createEl("h3", { text: "DeepSeek — Hybrid Context Debug" });
    header.style.fontWeight = "normal";
    
    const approxTokens = Math.round(info.payloadChars / 4);
    const semCount = info.contextNotes.filter(n => n.source === "semantic").length;

    const infoGrid = contentEl.createEl("div");
    infoGrid.style.cssText = "display: grid; grid-template-columns: 1fr 1fr; gap: 12px; margin-bottom: 20px; font-size: 13px; font-weight: normal;";
    
    infoGrid.createEl("div").innerHTML = `<span style="color:var(--text-muted)">File:</span> ${info.currentFile}`;
    infoGrid.createEl("div").innerHTML = `<span style="color:var(--text-muted)">API Status:</span> ${info.scStatus} <span style="color:var(--color-purple); font-family:var(--font-monospace)">(${info.workerTimeMs.toFixed(1)}ms)</span>`;
    infoGrid.createEl("div").innerHTML = `<span style="color:var(--text-muted)">Payload Size:</span> ${info.payloadChars} chars <span style="color:var(--text-muted)">(~${approxTokens} tokens)</span>`;
    infoGrid.createEl("div").innerHTML = `<span style="color:var(--text-muted)">Semantic Matches:</span> ${semCount}`;

    if (info.contextNotes.length === 0) {
      contentEl.createEl("p", { text: "No context notes found.", cls: "setting-item-description" });
      return;
    }

    const noteTable = contentEl.createEl("table");
    noteTable.style.cssText = "width:100%; border-collapse:collapse; margin-top:10px;";
    
    const hrow = noteTable.createEl("tr");
    ["Note", "Reason Included", "Footprint / File Size", "Edges", "P(v)"].forEach(h => {
      const th = hrow.createEl("th", { text: h });
      th.style.cssText = "text-align:left; padding:8px 6px; border-bottom:1px solid var(--background-modifier-border); font-size:11px; color:var(--text-muted); font-weight:normal;";
    });

    for (const n of info.contextNotes) {
      const row = noteTable.createEl("tr");
      
      let reasonText = "";
      let badgeColor = "";
      let badgeBg = "";
      
      if (n.source === "semantic") { 
        reasonText = n.truncated && n.snippet.length === 0 ? "Embedding (Title)" : "Embedding (Exact Chunk)"; 
        badgeColor = "#fca311"; badgeBg = "rgba(252, 163, 17, 0.15)"; 
      } else {
        reasonText = n.source;
        badgeColor = "#8ab4f8"; badgeBg = "rgba(138, 180, 248, 0.15)"; 
      }

      const fractionText = `${n.charsTaken} / ${n.totalChars} ${n.truncated ? "(Trunc)" : "(Full)"}`;
      const cells = [
        n.basename, reasonText, fractionText,
        n.edgeMetadataIncluded ? "Yes" : "No",
        n.proximityScore ? n.proximityScore.toFixed(3) : "—"
      ];

      cells.forEach((text, i) => {
        const td = row.createEl("td");
        td.style.cssText = "padding:6px; font-size:12px; border-bottom:1px solid var(--background-modifier-border-hover); font-weight: normal;";
        
        if (i === 1) { 
          const badge = td.createEl("span", { text });
          badge.style.cssText = `color: ${badgeColor}; background: ${badgeBg}; padding: 4px 8px; border-radius: 4px; font-size: 11px; font-weight: normal;`;
        } else if (i === 2 || i === 4) { 
          td.style.fontFamily = "var(--font-monospace)"; td.style.color = "var(--text-muted)"; td.textContent = text;
        } else {
          td.textContent = text;
        }
      });
    }
    contentEl.appendChild(noteTable);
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
// DeepSeek API (SSE Streaming Engine)
// ─────────────────────────────────────────────

interface DeepSeekMessage { role: "user" | "assistant" | "system"; content: string; prefix?: boolean; }

async function callDeepSeekPrefixCompletionStream(
  apiKey: string, 
  messages: DeepSeekMessage[], 
  maxTokens: number, 
  temperature: number,
  onChunk: (text: string) => void
) {
  const payload = { 
    model: "deepseek-chat", 
    messages, 
    max_tokens: maxTokens, 
    temperature,
    stream: true,
    stream_options: { include_usage: true } 
  };

  const res = await fetch("https://api.deepseek.com/beta/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify(payload),
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`DeepSeek API ${res.status}: ${errText}`);
  }

  const reader = res.body?.getReader();
  const decoder = new TextDecoder("utf-8");
  
  if (!reader) throw new Error("No readable stream available.");

  let fullContent = "";
  let buffer = "";
  let finishReason = "unknown";
  let promptTokens = 0;
  let completionTokens = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop() || ""; 

    for (const line of lines) {
      if (line.trim().startsWith("data: ")) {
        const dataStr = line.trim().slice(6);
        if (dataStr === "[DONE]") continue;
        
        try {
          const parsed = JSON.parse(dataStr);
          
          if (parsed.choices && parsed.choices[0]) {
            const delta = parsed.choices[0].delta?.content || "";
            if (delta) {
              fullContent += delta;
              onChunk(fullContent);
            }
            if (parsed.choices[0].finish_reason) {
              finishReason = parsed.choices[0].finish_reason;
            }
          }
          
          if (parsed.usage) {
            promptTokens = parsed.usage.prompt_tokens;
            completionTokens = parsed.usage.completion_tokens;
          }
        } catch (e) {
          // Ignore partial JSON
        }
      }
    }
  }

  return {
    content: fullContent,
    finishReason: finishReason,
    rawResponse: `[Streamed Response] Tokens: ${promptTokens} Prompt / ${completionTokens} Completion`,
    promptTokens,
    completionTokens,
  };
}

function splitSentences(text: string): string[] {
  const results: string[] = [];
  const re = /[^.!?…\n]*(?:[.!?…]+|\n)[ \t]*/g;
  let last = 0;
  for (const m of text.matchAll(re)) {
    results.push(m[0]);
    last = (m.index ?? 0) + m[0].length;
  }
  if (last < text.length) results.push(text.slice(last));
  return results.filter((s) => s.length > 0);
}

// ─────────────────────────────────────────────
// Passive UI: Semantic Sidebar View
// ─────────────────────────────────────────────

export const VIEW_TYPE_SEMANTIC_SEARCH = "semantic-search-view";

class SemanticSearchView extends ItemView {
  plugin: DeepSeekCompletionPlugin;
  private retryInterval: ReturnType<typeof setInterval> | null = null;
  private currentFile: TFile | null = null;

  constructor(leaf: WorkspaceLeaf, plugin: DeepSeekCompletionPlugin) {
    super(leaf);
    this.plugin = plugin;
  }

  getViewType() { return VIEW_TYPE_SEMANTIC_SEARCH; }
  getDisplayText() { return "Semantic Connections"; }
  getIcon() { return "git-merge"; }

  async onOpen() {
    this.registerEvent(
      this.app.workspace.on("file-open", (file) => {
        this.currentFile = file;
        this.updateView();
      })
    );
    this.currentFile = this.app.workspace.getActiveFile();
    this.updateView();
  }

  clearRetryLoop() {
    if (this.retryInterval) {
      clearInterval(this.retryInterval);
      this.retryInterval = null;
    }
  }

  async updateView() {
    this.clearRetryLoop();
    
    const container = this.containerEl.children[1] as HTMLElement;
    container.empty();
    container.createEl("h4", { text: "Semantic Connections", cls: "sc-header" });

    if (!this.currentFile || this.currentFile.extension !== "md") {
      container.createEl("p", { text: "Open an atomic note to view neighbors.", cls: "sc-muted" });
      return;
    }

    const listContainer = container.createEl("div", { cls: "sc-list" });
    listContainer.createEl("div", { 
        text: `Computing orthogonal projections for $v_{${this.currentFile.basename}}$...`, 
        cls: "sc-muted sc-loading" 
    });

    await this.fetchAndRender(listContainer);
  }

  async fetchAndRender(listContainer: HTMLElement) {
    if (!this.currentFile) return;

    try {
      const res = await fetch(`http://127.0.0.1:${this.plugin.settings.backendPort}/search?path=${encodeURIComponent(this.currentFile.path)}&top_k=${this.plugin.settings.sidebarResultsLimit}`);
      if (!res.ok) throw new Error("Backend unavailable");
      
      const results: { path: string, score: number }[] = await res.json();
      listContainer.empty();

      if (results.length === 0) {
        listContainer.createEl("p", { text: "No geometric neighbors found in the embedding space.", cls: "sc-muted" });
        return;
      }

      for (const r of results) {
        const destFile = this.app.vault.getAbstractFileByPath(r.path);
        if (destFile instanceof TFile) {
          const item = listContainer.createEl("div", { cls: "sc-item" });
          
          const titleRow = item.createEl("div", { cls: "sc-item-title-row" });
          titleRow.createEl("span", { text: destFile.basename, cls: "sc-item-title" });
          
          if (this.plugin.settings.showSimilarityScore) {
              const perc = (r.score * 100).toFixed(1) + "%";
              titleRow.createEl("span", { text: perc, cls: "sc-item-score" });
          }
          
          const dirPath = destFile.parent?.path === "/" ? "Root" : destFile.parent?.path;
          item.createEl("div", { text: dirPath, cls: "sc-item-path" });
          
          item.onclick = () => {
            this.app.workspace.getLeaf(false).openFile(destFile);
          };
        }
      }
    } catch (e) {
      this.renderErrorState(listContainer);
    }
  }

  renderErrorState(listContainer: HTMLElement) {
    listContainer.empty();
    
    const errorBox = listContainer.createEl("div", { cls: "sc-error" });
    errorBox.createEl("div", { text: `Cannot reach Python daemon on port ${this.plugin.settings.backendPort}.` });
    
    const retryBtn = errorBox.createEl("button", { text: "↻ Retry Now", cls: "mod-cta" });
    retryBtn.style.marginTop = "8px";
    retryBtn.onclick = () => {
      listContainer.empty();
      listContainer.createEl("div", { text: "Retrying connection...", cls: "sc-muted" });
      this.fetchAndRender(listContainer);
    };

    // Auto-recovery polling: Check every 5 seconds
    this.retryInterval = setInterval(async () => {
      try {
        const ping = await fetch(`http://127.0.0.1:${this.plugin.settings.backendPort}/search?path=${encodeURIComponent(this.currentFile!.path)}&top_k=1`);
        if (ping.ok) {
          this.clearRetryLoop();
          this.updateView(); 
        }
      } catch (e) {
        // Remain silent, keep polling
      }
    }, 5000);
  }

  async onClose() {
    this.clearRetryLoop();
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
    
    this.registerView(VIEW_TYPE_SEMANTIC_SEARCH, (leaf) => new SemanticSearchView(leaf, this));

    this.addRibbonIcon("git-merge", "Open Semantic Connections", () => {
      this.activateView();
    });
    
    this.addCommand({
      id: "deepseek-trigger-completion",
      name: "Trigger DeepSeek prefix completion",
      hotkeys: [{ modifiers: ["Alt"], key: " " }],
      editorCallback: (editor: Editor, view: MarkdownView) => {
        this.triggerCompletion(editor, view);
      },
    });
    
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
      leaf = leaves[0];
    } else {
      leaf = workspace.getRightLeaf(false);
      if (leaf) {
          await leaf.setViewState({ type: VIEW_TYPE_SEMANTIC_SEARCH, active: true });
      }
    }
    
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

  acceptNextSentence(view: EditorView): void {
    if (this.busy) {
      this.setStatus("Model is streaming... please wait.", 2000);
      return;
    }

    if (this.sentenceIdx >= this.sentences.length) {
      this.clearGhost(view);
      return;
    }
    const sentence  = this.sentences[this.sentenceIdx++];
    const pos       = view.state.selection.main.head;
    const remaining = this.sentences.slice(this.sentenceIdx).join("");

    view.dispatch(
      view.state.update({
        changes:   { from: pos, insert: sentence },
        selection: { anchor: pos + sentence.length },
        effects: remaining
          ? effectSetGhost.of({ text: remaining, anchorPos: pos + sentence.length })
          : effectClearGhost.of(),
        scrollIntoView: true,
      })
    );

    if (remaining) this.setStatus(`${this.sentences.length - this.sentenceIdx} left — Tab / Esc`);
    else { this.resetGhostState(); this.setStatus("Done", 3000); }
  }

  clearGhost(view: EditorView): void {
    view.dispatch({ effects: effectClearGhost.of() });
    this.resetGhostState();
    this.clearStatus();
  }

  private resetGhostState() {
    this.sentences   = [];
    this.sentenceIdx = 0;
  }

  // ── Core Engine Context Method ────────────────────────────────────────

  async triggerCompletion(editor: Editor, view: MarkdownView): Promise<void> {
    if (this.busy) return;
    if (!this.settings.apiKey) { this.setStatus("Missing API Key", 5000); return; }

    const cmView = (editor as any).cm as EditorView;
    if (!cmView) return;

    this.clearGhost(cmView);
    this.busy = true;
    this.setStatus("gathering hybrid context…");

    try {
      const currentFile = view.file;
      if (!currentFile) throw new Error("No active file.");

      const cursor = editor.getCursor();
      const anchorPos = cmView.state.selection.main.head;
      const fullDoc = editor.getRange({ line: 0, ch: 0 }, cursor);
      const strippedDoc = fullDoc.trimEnd();
      const trailingSpace = fullDoc.slice(strippedDoc.length);

      const rawTail = strippedDoc.slice(-this.settings.prefixTailChars);
      const tail = rawTail.replace(/[.!?\u2026\s]+$/, "");
      const body = strippedDoc.slice(0, strippedDoc.length - rawTail.length).slice(-this.settings.maxBodyChars) + trailingSpace;

      // ── Build Context ──
      const { contextJson, debugNotes, scStatus, workerTimeMs } = await this.buildHybridContext(currentFile);

      this.lastContextDebug = {
        timestamp: new Date().toLocaleTimeString(),
        currentFile: currentFile.path,
        docTotal: fullDoc.length,
        tailChars: tail.length,
        payloadChars: contextJson.length,
        contextNotes: debugNotes,
        scStatus,
        workerTimeMs
      };

      const messages = this.buildPrompt(body, tail, contextJson, currentFile.basename);
      this.setStatus("streaming from deepseek...");

      // ── Streamed API Execution ──
      const result = await callDeepSeekPrefixCompletionStream(
        this.settings.apiKey, messages, this.settings.maxTokens, this.settings.temperature,
        (liveText: string) => {
          let cleanText = liveText.replace(/\\\\/g, "\\");
          
          if (tail && cleanText.startsWith(tail)) {
            cleanText = cleanText.slice(tail.length);
          } else {
            const words = tail.split(/\s+/);
            for (let i = words.length - 1; i >= 0 && words.slice(i).join(" ").length >= 20; i--) {
              const suffix = words.slice(i).join(" ");
              if (cleanText.startsWith(suffix)) {
                cleanText = cleanText.slice(suffix.length).trimStart();
                break;
              }
            }
          }

          if (cleanText) {
             cmView.dispatch({ effects: effectSetGhost.of({ text: cleanText, anchorPos }) });
          }
        }
      );

      if (!result.content.trim()) {
        this.setStatus("empty response — see diagnostic", 6000);
        new DiagnosticModal(this.app, result.finishReason, result.rawResponse).open();
        return;
      }

      let completion = result.content.replace(/\\\\/g, "\\");
      if (tail && completion.startsWith(tail)) {
        completion = completion.slice(tail.length);
      } else {
        const words = tail.split(/\s+/);
        for (let i = words.length - 1; i >= 0 && words.slice(i).join(" ").length >= 20; i--) {
          const suffix = words.slice(i).join(" ");
          if (completion.startsWith(suffix)) {
            completion = completion.slice(suffix.length).trimStart();
            break;
          }
        }
      }

      this.sentences = splitSentences(completion);
      this.sentenceIdx = 0;
      cmView.dispatch({ effects: effectSetGhost.of({ text: completion, anchorPos }) });
      this.setStatus(`${this.sentences.length} sentences ready — Tab / Esc`);

    } catch (err: any) {
      this.setStatus(`error: ${err.message}`, 8000);
      console.error("[DeepSeek]", err);
    } finally {
      this.busy = false;
    }
  }

  private async buildHybridContext(startFile: TFile) {
    const debugNotes: ContextNoteInfo[] = [];
    let scStatus = "Disabled";
    let workerTimeMs = 0;

    // 1. Fetch Exact Semantic Chunks from Python
    let semanticResults: {path: string, score: number, content: string}[] = [];
    if (this.settings.enableSmartConnections) {
      const startTime = performance.now();
      try {
        const res = await fetch(`http://127.0.0.1:${this.settings.backendPort}/search?path=${encodeURIComponent(startFile.path)}&top_k=${this.settings.semanticTopNFull}`);
        if (res.ok) {
          semanticResults = await res.json();
          scStatus = "FastAPI Success";
        } else {
          scStatus = "FastAPI Error";
        }
      } catch(e) {
        scStatus = "FastAPI Offline";
      }
      workerTimeMs = performance.now() - startTime;
    }

    // 2. Fetch Topological Graph from Python
    let graphTopology = { in_links: [], out_links: [] };
    try {
      const res = await fetch(`http://127.0.0.1:${this.settings.backendPort}/graph/neighbors?path=${encodeURIComponent(startFile.path)}`);
      if (res.ok) graphTopology = await res.json();
    } catch(e) {
      // Offline fallback already handled by semantic phase status
    }

    // 3. Assemble Prioritized Context Payload
    const contextData = {
      _meta: {
        current_note: startFile.basename,
        instruction: "Use the semantic_bridges to understand the latent conceptual context, and respect the explicit_graph_topology to weave in exact citations. Prioritize semantic concepts for narrative flow.",
      },
      explicit_graph_topology: graphTopology,
      semantic_bridges: [] as any[]
    };

    // 4. Populate with exact mathematical matches
    for (const r of semanticResults) {
      const basename = r.path.split('/').pop()?.replace('.md', '') || r.path;
      
      contextData.semantic_bridges.push({
        title: basename,
        similarity_score: r.score,
        exact_chunk: r.content
      });

      debugNotes.push({
        path: r.path, basename: basename, source: "semantic",
        proximityScore: r.score, charsTaken: r.content.length, totalChars: r.content.length,
        snippet: r.content, truncated: true, edgeMetadataIncluded: false
      });
    }

    return {
      contextJson: JSON.stringify(contextData, null, 2),
      debugNotes, scStatus, workerTimeMs
    };
  }

  private buildPrompt(body: string, tail: string, contextJson: string, currentFileTitle: string): DeepSeekMessage[] {
    const sys = "You are an expert writing assistant in Obsidian. Continue the note exactly from the end. NEVER repeat existing text. Use the provided JSON knowledge graph to weave in concepts and [[wikilinks]] seamlessly. Match the academic, rigorous style.";
    let user = `[Current Note: ${currentFileTitle}]\n\n`;
    if (contextJson.length > 20) user += `<vault_context>\n${contextJson}\n</vault_context>\n\n`;
    if (body) user += `<document_body>\n${body}\n</document_body>\n\n`;
    user += `Continue the text exactly where the assistant message ends.`;

    return [
      { role: "system", content: sys },
      { role: "user", content: user },
      { role: "assistant", content: tail || "", prefix: true },
    ];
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
      .sc-item-title-row { display: flex; justify-content: space-between; align-items: baseline; }
      .sc-item-title { font-weight: 500; font-size: 14px; color: var(--text-normal); }
      .sc-item-score { font-size: 11px; color: var(--text-muted); font-family: var(--font-monospace); }
      .sc-item-path { font-size: 11px; color: var(--text-faint); margin-top: 4px; font-family: var(--font-monospace); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      
      /* Sidebar Loading State */
      .sc-loading { animation: sc-pulse 2s infinite; }
      @keyframes sc-pulse { 0% { opacity: 0.5; } 50% { opacity: 1; } 100% { opacity: 0.5; } }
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
      
    containerEl.createEl("h3", { text: "UI Customization" });

    new Setting(containerEl)
      .setName("Sidebar Max Notes")
      .setDesc("Number of semantically similar notes to show in the sidebar.")
      .addText(t => t.setValue(String(this.plugin.settings.sidebarResultsLimit)).onChange(async v => { this.plugin.settings.sidebarResultsLimit = Number(v); await this.plugin.saveSettings(); }));

    new Setting(containerEl)
      .setName("Show Similarity Score")
      .setDesc("Display the exact mathematical projection score in the sidebar UI.")
      .addToggle(t => t.setValue(this.plugin.settings.showSimilarityScore).onChange(async v => { this.plugin.settings.showSimilarityScore = v; await this.plugin.saveSettings(); }));
      
    new Setting(containerEl)
      .setName("Backend Daemon Port")
      .setDesc("Port number where your python FastAPI server is running.")
      .addText(t => t.setValue(String(this.plugin.settings.backendPort)).onChange(async v => { this.plugin.settings.backendPort = Number(v); await this.plugin.saveSettings(); }));
  }
}
