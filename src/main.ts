/** * DeepSeek Prefix Completion Plugin for Obsidian 
 * * Hybrid Context Engine: 
 * Restores Native Obsidian N1/N2 Topological Traversal for Maximum Style Context.
 * Offloads dense Vector Math to local Python FastAPI Daemon.
 * Optimized for Prefix Caching via strict deterministic payloads.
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
  TFolder,
  ItemView,
  WorkspaceLeaf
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
  temperature: number; 
  systemPrompt: string;
  bufferDirectory: string;
  
  // Hybrid Context Settings 
  enableSmartConnections: boolean; 
  semanticTopNFull: number; 
  semanticTopNChunks: number; 
  
  // Safety Caps 
  maxOutgoingDegree1Notes: number; 
  maxDegree2Notes: number; 
  maxCharsPerFullNote: number;

  // UI Settings
  sidebarResultsLimit: number;
  showSimilarityScore: boolean;
  backendPort: number;
} 

const DEFAULT_SETTINGS: DeepSeekSettings = { 
  apiKey: "", 
  maxTokens: 300, 
  prefixTailChars: 400, 
  temperature: 0.1, 
  systemPrompt: "You are an expert writing assistant in Obsidian. Continue the note exactly from the end. NEVER repeat existing text. Use the provided JSON knowledge graph to weave in concepts and [[wikilinks]] seamlessly. Match the academic, rigorous style. Always use `$$` for block equations and `$` for inline math.",
  bufferDirectory: "07 - Buffer/",
  
  enableSmartConnections: true, 
  semanticTopNFull: 5, 
  semanticTopNChunks: 5, 
  
  maxOutgoingDegree1Notes: 30, 
  maxDegree2Notes: 40, 
  maxCharsPerFullNote: 3000, 

  sidebarResultsLimit: 15,
  showSimilarityScore: true,
  backendPort: 8000,
}; 

// ───────────────────────────────────────────── 
// Diagnostic Modal 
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
    contentEl.createEl("h2", { text: "DeepSeek API Diagnostic", cls: "setting-item-name", attr: { style: "color: var(--text-error); margin-bottom: 8px; font-weight: normal;" } }); 
    const subtitle = contentEl.createEl("p", { cls: "setting-item-description" }); 
    subtitle.innerHTML = `The model returned an empty completion. Finish reason: <code style="color: var(--text-warning); font-weight: normal;">${this.finishReason}</code>`; 

    const codeBlockWrapper = contentEl.createEl("div"); 
    codeBlockWrapper.style.cssText = "position: relative; margin: 16px 0;"; 
    const pre = codeBlockWrapper.createEl("pre"); 
    pre.style.cssText = "background: var(--background-primary-alt); padding: 16px; border-radius: 8px; border: 1px solid var(--background-modifier-border); overflow: auto; max-height: 250px; font-family: var(--font-monospace); font-size: 12px; white-space: pre-wrap; word-break: break-all; font-weight: normal;"; 
    
    let formattedResponse = this.rawText; 
    try { formattedResponse = JSON.stringify(JSON.parse(this.rawText), null, 2); } catch (e) {} 
    pre.textContent = formattedResponse; 

    const actions = contentEl.createEl("div", { cls: "setting-item-control" }); 
    actions.style.marginTop = "24px"; 
    actions.style.justifyContent = "flex-end"; 
    const closeBtn = actions.createEl("button", { text: "Dismiss", cls: "mod-cta" }); 
    closeBtn.style.fontWeight = "normal"; 
    closeBtn.onclick = () => this.close(); 
  } 
  onClose() { this.contentEl.empty(); } 
} 

// ───────────────────────────────────────────── 
// Context Debug Info 
// ───────────────────────────────────────────── 

interface ContextNoteInfo { 
  path: string; 
  basename: string; 
  source: "topology-degree-1-incoming" | "topology-degree-1-outgoing" | "topology-degree-2" | "semantic-full" | "semantic-chunk" | "buffer"; 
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
  constructor(app: App, info: ContextDebugInfo) { super(app); this.info = info; } 

  onOpen() { 
    const { contentEl, info } = this; 
    contentEl.empty(); 
    const header = contentEl.createEl("h3", { text: "DeepSeek — Hybrid Context Debug" }); 
    header.style.fontWeight = "normal"; 
    
    const approxTokens = Math.round(info.payloadChars / 4); 
    const d1InCount = info.contextNotes.filter(n => n.source === "topology-degree-1-incoming").length; 
    const d1OutCount = info.contextNotes.filter(n => n.source === "topology-degree-1-outgoing").length; 
    const d2Count = info.contextNotes.filter(n => n.source === "topology-degree-2").length; 
    const semCount = info.contextNotes.filter(n => n.source.startsWith("semantic")).length; 
    const bufCount = info.contextNotes.filter(n => n.source === "buffer").length;

    const infoGrid = contentEl.createEl("div"); 
    infoGrid.style.cssText = "display: grid; grid-template-columns: 1fr 1fr; gap: 12px; margin-bottom: 20px; font-size: 13px; font-weight: normal;"; 
    infoGrid.createEl("div").innerHTML = `<span style="color:var(--text-muted)">File:</span> ${info.currentFile}`; 
    infoGrid.createEl("div").innerHTML = `<span style="color:var(--text-muted)">Vector Math:</span> ${info.scStatus} <span style="color:var(--color-purple); font-family:var(--font-monospace)">(${info.workerTimeMs.toFixed(1)}ms)</span>`; 
    infoGrid.createEl("div").innerHTML = `<span style="color:var(--text-muted)">Payload Size:</span> ${info.payloadChars} chars <span style="color:var(--text-muted)">(~${approxTokens} tokens)</span>`; 
    infoGrid.createEl("div").innerHTML = `<span style="color:var(--text-muted)">Nodes:</span> ${d1InCount} in, ${d1OutCount} out, ${d2Count} meta, ${semCount} sem, ${bufCount} buf`; 

    const noteTable = contentEl.createEl("table"); 
    noteTable.style.cssText = "width:100%; border-collapse:collapse; margin-top:10px;"; 
    const hrow = noteTable.createEl("tr"); 
    ["Note", "Source", "Footprint", "P(v)"].forEach(h => { 
      const th = hrow.createEl("th", { text: h }); 
      th.style.cssText = "text-align:left; padding:8px 6px; border-bottom:1px solid var(--background-modifier-border); font-size:11px; color:var(--text-muted); font-weight:normal;"; 
    }); 

    for (const n of info.contextNotes) { 
      const row = noteTable.createEl("tr"); 
      let reasonText = n.source; let badgeColor = "#ffffff"; let badgeBg = "rgba(255,255,255,0.1)"; 
      
      if (n.source === "topology-degree-1-incoming") { reasonText = "N_1 (in)"; badgeColor = "#8ab4f8"; badgeBg = "rgba(138, 180, 248, 0.15)"; } 
      else if (n.source === "topology-degree-1-outgoing") { reasonText = "N_1 (out)"; badgeColor = "#81c995"; badgeBg = "rgba(129, 201, 149, 0.15)"; } 
      else if (n.source === "topology-degree-2") { reasonText = "N_2 (meta)"; badgeColor = "#c58af9"; badgeBg = "rgba(197, 138, 249, 0.15)"; } 
      else if (n.source === "semantic-full") { reasonText = "S_k (full)"; badgeColor = "#fca311"; badgeBg = "rgba(252, 163, 17, 0.2)"; }
      else if (n.source === "semantic-chunk") { reasonText = "S_k (chunk)"; badgeColor = "#fca311"; badgeBg = "rgba(252, 163, 17, 0.1)"; }
      else if (n.source === "buffer") { reasonText = "N_B (buf)"; badgeColor = "#4fc3f7"; badgeBg = "rgba(79, 195, 247, 0.15)"; }

      const fractionText = `${n.charsTaken} / ${n.totalChars} ${n.truncated ? "(Trunc)" : "(Full)"}`; 
      const cells = [ n.basename, reasonText, fractionText, n.proximityScore ? n.proximityScore.toFixed(3) : "—" ]; 

      cells.forEach((text, i) => { 
        const td = row.createEl("td"); 
        td.style.cssText = "padding:6px; font-size:12px; border-bottom:1px solid var(--background-modifier-border-hover); font-weight: normal;"; 
        if (i === 1) { 
          const badge = td.createEl("span", { text }); 
          badge.style.cssText = `color: ${badgeColor}; background: ${badgeBg}; padding: 4px 8px; border-radius: 4px; font-size: 11px;`; 
        } else { td.textContent = text; } 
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
} 

const ghostDecorationField = StateField.define<DecorationSet>({ 
  create: () => Decoration.none, 
  update(_, tr: Transaction): DecorationSet { 
    const state = tr.state.field(ghostStateField); 
    if (!state || !state.text) return Decoration.none; 
    return Decoration.set([ Decoration.widget({ widget: new GhostWidget(state.text), side: 1 }).range(state.anchorPos) ]); 
  }, 
  provide: (f) => EditorView.decorations.from(f), 
}); 

function buildKeymap(plugin: DeepSeekCompletionPlugin): Extension { 
  return Prec.highest( 
    keymap.of([ 
      { key: "Tab", run(view: EditorView): boolean { 
          let ghost: GhostPayload | null = null; 
          try { ghost = view.state.field(ghostStateField); } catch { return false; } 
          if (!ghost || !ghost.text) return false; 
          plugin.acceptNextSentence(view); 
          return true; 
        }, 
      }, 
      { key: "Escape", run(view: EditorView): boolean { 
          if (plugin.busy) { 
             plugin.abortStream(); 
             return true; 
          }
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
  private retryInterval: ReturnType<typeof setInterval> | null = null;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private currentFile: TFile | null = null;

  constructor(leaf: WorkspaceLeaf, plugin: DeepSeekCompletionPlugin) {
    super(leaf);
    this.plugin = plugin;
  }

  getViewType() { return VIEW_TYPE_SEMANTIC_SEARCH; }
  getDisplayText() { return "Semantic Connections"; }
  getIcon() { return "git-merge"; }

  async onOpen() {
    this.registerEvent(this.app.workspace.on("file-open", (file) => {
        this.currentFile = file;
        if (this.debounceTimer) clearTimeout(this.debounceTimer);
        this.debounceTimer = setTimeout(() => this.updateView(), 400); // 400ms debounce saves GPU/Network calls
    }));
    this.currentFile = this.app.workspace.getActiveFile();
    this.updateView();
  }

  clearRetryLoop() {
    if (this.retryInterval) { clearInterval(this.retryInterval); this.retryInterval = null; }
  }

  async updateView() {
    this.clearRetryLoop();
    const container = this.containerEl.children[1] as HTMLElement;
    container.empty();
    container.createEl("h4", { text: "Semantic Connections", cls: "sc-header" });

    if (!this.currentFile || this.currentFile.extension !== "md") {
      container.createEl("p", { text: "Open an atomic note to view neighbors.", cls: "sc-muted" }); return;
    }

    const listContainer = container.createEl("div", { cls: "sc-list" });
    listContainer.createEl("div", { text: `Searching latent space...`, cls: "sc-muted sc-loading" });
    await this.fetchAndRender(listContainer);
  }

  async fetchAndRender(listContainer: HTMLElement) {
    if (!this.currentFile) return;
    try {
      const res = await fetch(`http://127.0.0.1:${this.plugin.settings.backendPort}/search?path=${encodeURIComponent(this.currentFile.path)}&top_k=${this.plugin.settings.sidebarResultsLimit}`);
      if (!res.ok) throw new Error("Backend unavailable");
      const results: any[] = await res.json();
      listContainer.empty();

      if (!Array.isArray(results) || results.length === 0) {
        listContainer.createEl("p", { text: "No geometric neighbors found.", cls: "sc-muted" }); return;
      }

      for (const r of results) {
        const destFile = this.app.vault.getAbstractFileByPath(r.path);
        if (destFile instanceof TFile) {
          const item = listContainer.createEl("div", { cls: "sc-item" });
          const titleRow = item.createEl("div", { cls: "sc-item-title-row" });
          titleRow.createEl("span", { text: destFile.basename, cls: "sc-item-title" });
          if (this.plugin.settings.showSimilarityScore) titleRow.createEl("span", { text: (r.score * 100).toFixed(1) + "%", cls: "sc-item-score" });
          const dirPath = destFile.parent?.path === "/" ? "Root" : destFile.parent?.path;
          item.createEl("div", { text: dirPath, cls: "sc-item-path" });
          item.onclick = () => { this.app.workspace.getLeaf(false).openFile(destFile); };
        }
      }
    } catch (e) { this.renderErrorState(listContainer); }
  }

  renderErrorState(listContainer: HTMLElement) {
    listContainer.empty();
    const errorBox = listContainer.createEl("div", { cls: "sc-error" });
    errorBox.createEl("div", { text: `Cannot reach Python daemon on port ${this.plugin.settings.backendPort}.` });
    this.retryInterval = setInterval(async () => {
      try {
        const ping = await fetch(`http://127.0.0.1:${this.plugin.settings.backendPort}/search?path=${encodeURIComponent(this.currentFile!.path)}&top_k=1`);
        if (ping.ok) { this.clearRetryLoop(); this.updateView(); }
      } catch (e) {}
    }, 5000);
  }
  async onClose() { 
    this.clearRetryLoop(); 
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
  }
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
  signal: AbortSignal,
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
    signal, // AbortController Signal
  }); 

  if (!res.ok) throw new Error(`DeepSeek API ${res.status}: ${await res.text()}`); 

  const reader = res.body?.getReader(); 
  const decoder = new TextDecoder("utf-8");  
  if (!reader) throw new Error("No readable stream available."); 

  let fullContent = ""; let buffer = ""; 
  let finishReason = "unknown"; let promptTokens = 0; let completionTokens = 0; 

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
            if (delta) { fullContent += delta; onChunk(fullContent); } 
            if (parsed.choices[0].finish_reason) finishReason = parsed.choices[0].finish_reason; 
          } 
          if (parsed.usage) { promptTokens = parsed.usage.prompt_tokens; completionTokens = parsed.usage.completion_tokens; } 
        } catch (e) {} 
      } 
    } 
  } 

  return { content: fullContent, finishReason, rawResponse: `Tokens: ${promptTokens} Prompt / ${completionTokens} Completion`, promptTokens, completionTokens }; 
} 

function splitSentences(text: string): string[] { 
  const results: string[] = []; const re = /[^.!?…\n]*(?:[.!?…]+|\n)[ \t]*/g; 
  let last = 0; 
  for (const m of text.matchAll(re)) { results.push(m[0]); last = (m.index ?? 0) + m[0].length; } 
  if (last < text.length) results.push(text.slice(last)); 
  return results.filter((s) => s.length > 0); 
} 

// ───────────────────────────────────────────── 
// Main Plugin 
// ───────────────────────────────────────────── 

export default class DeepSeekCompletionPlugin extends Plugin { 
  settings!: DeepSeekSettings; 
  private sentences: string[]  = []; 
  private sentenceIdx            = 0; 
  busy                           = false; 
  private lastContextDebug: ContextDebugInfo | null = null; 
  private statusBarEl!: HTMLElement; 
  private statusClearTimer: ReturnType<typeof setTimeout> | null = null; 
  private abortController: AbortController | null = null;

  async onload() { 
    await this.loadSettings(); 
    this.statusBarEl = this.addStatusBarItem(); 
    this.statusBarEl.addClass("dsc-status"); 

    this.registerEditorExtension([ghostStateField, ghostDecorationField, buildKeymap(this)]); 
    this.registerView(VIEW_TYPE_SEMANTIC_SEARCH, (leaf) => new SemanticSearchView(leaf, this));
    this.addRibbonIcon("git-merge", "Open Semantic Connections", () => { this.activateView(); });
    
    this.addCommand({ 
      id: "deepseek-trigger-completion", 
      name: "Trigger DeepSeek prefix completion", 
      hotkeys: [{ modifiers: ["Alt"], key: " " }], 
      editorCallback: (editor: Editor, view: MarkdownView) => { this.triggerCompletion(editor, view); }, 
    }); 
    
    this.addCommand({ 
      id: "deepseek-show-context-debug", 
      name: "Show last context debug info", 
      callback: () => { 
        if (!this.lastContextDebug) { this.setStatus("no completion run yet", 4000); return; } 
        new ContextDebugModal(this.app, this.lastContextDebug).open(); 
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
    let leaf: WorkspaceLeaf | null = workspace.getLeavesOfType(VIEW_TYPE_SEMANTIC_SEARCH)[0] || workspace.getRightLeaf(false);
    if (leaf) { await leaf.setViewState({ type: VIEW_TYPE_SEMANTIC_SEARCH, active: true }); workspace.revealLeaf(leaf); }
  }

  setStatus(text: string, autoClearMs = 0): void { 
    if (this.statusClearTimer !== null) clearTimeout(this.statusClearTimer); 
    this.statusBarEl.setText(text ? `DeepSeek: ${text}` : ""); 
    if (text && autoClearMs > 0) { 
      this.statusClearTimer = setTimeout(() => { this.statusBarEl.setText(""); this.statusClearTimer = null; }, autoClearMs); 
    } 
  } 
  clearStatus(): void { this.setStatus(""); } 

  abortStream(): void {
    if (this.abortController) {
      this.abortController.abort();
      this.abortController = null;
      this.busy = false;
      this.setStatus("Stream aborted.", 3000);
    }
  }

  acceptNextSentence(view: EditorView): void { 
    if (this.busy) { this.setStatus("Model is streaming...", 2000); return; } 
    if (this.sentenceIdx >= this.sentences.length) { this.clearGhost(view); return; } 
    
    const sentence  = this.sentences[this.sentenceIdx++]; 
    const pos       = view.state.selection.main.head; 
    const remaining = this.sentences.slice(this.sentenceIdx).join(""); 

    view.dispatch( 
      view.state.update({ 
        changes:   { from: pos, insert: sentence }, 
        selection: { anchor: pos + sentence.length }, 
        effects: remaining ? effectSetGhost.of({ text: remaining, anchorPos: pos + sentence.length }) : effectClearGhost.of(), 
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

  private resetGhostState() { this.sentences = []; this.sentenceIdx = 0; } 

  // ── Context Builders ──────────────────────────────────────── 

  private getBufferContext(currentFile: TFile, debugNotes: ContextNoteInfo[]): string {
    const dirPath = this.settings.bufferDirectory.replace(/\/$/, "");
    const folder = this.app.vault.getAbstractFileByPath(dirPath);
    if (!(folder instanceof TFolder)) return "";

    const bufferFiles = folder.children.filter((f): f is TFile => 
      f instanceof TFile && f.extension === "md" && f.path !== currentFile.path
    );

    if (bufferFiles.length === 0) return "";

    // Ascending sort (oldest to newest) to preserve KV cache hits at the start
    bufferFiles.sort((a, b) => a.stat.mtime - b.stat.mtime);

    let bufferString = "<working_buffer>\n";
    for (const file of bufferFiles) {
      const cache = this.app.metadataCache.getFileCache(file);
      const frontmatter = cache?.frontmatter;
      
      let aliasInfo = "";
      if (frontmatter) {
        const rawAliases = frontmatter.aliases || frontmatter.alias;
        if (rawAliases) {
          const aliasArray = Array.isArray(rawAliases) ? rawAliases : [rawAliases];
          aliasInfo = ` (Aliases: ${aliasArray.join(", ")})`;
        }
      }
      
      const line = `- [[${file.basename}]]${aliasInfo}\n`;
      bufferString += line;
      
      debugNotes.push({
        path: file.path, 
        basename: file.basename, 
        source: "buffer", 
        charsTaken: line.length, 
        totalChars: file.stat.size, 
        snippet: line.trim(), 
        truncated: true, 
        edgeMetadataIncluded: false
      });
    }
    bufferString += "</working_buffer>\n\n";
    return bufferString;
  }

  // ── Core Engine ────────────────────────────────────────────── 

  async triggerCompletion(editor: Editor, view: MarkdownView): Promise<void> { 
    if (this.busy) return; 
    if (!this.settings.apiKey) { this.setStatus("Missing API Key", 5000); return; } 

    const cmView = (editor as any).cm as EditorView; 
    if (!cmView) return; 

    this.clearGhost(cmView); 
    this.busy = true; 
    this.abortController = new AbortController();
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
      
      // OPTIMIZATION 1: Send the entire document up to the tail. No sliding window.
      const body = strippedDoc.slice(0, strippedDoc.length - rawTail.length) + trailingSpace; 

      // ── Build Context ── 
      const { contextJson, debugNotes, scStatus, workerTimeMs } = await this.buildHybridContext(currentFile); 
      
      // Build Synchronous Buffer Context
      const bufferContextString = this.getBufferContext(currentFile, debugNotes);

      this.lastContextDebug = { 
        timestamp: new Date().toLocaleTimeString(), 
        currentFile: currentFile.path, 
        docTotal: fullDoc.length, 
        tailChars: tail.length, 
        payloadChars: contextJson.length + bufferContextString.length, 
        contextNotes: debugNotes, 
        scStatus, 
        workerTimeMs 
      }; 

      const messages = this.buildPrompt(body, tail, contextJson, currentFile.basename, bufferContextString); 
      this.setStatus("streaming from deepseek..."); 

      const result = await callDeepSeekPrefixCompletionStream( 
        this.settings.apiKey, messages, this.settings.maxTokens, this.settings.temperature, 
        this.abortController.signal,
        (liveText: string) => { 
          let cleanText = liveText.replace(/\\\\(?=[a-zA-Z_\[\]{}])/g, "\\"); 
          if (tail && cleanText.startsWith(tail)) { 
            cleanText = cleanText.slice(tail.length); 
          } else { 
            const words = tail.split(/\s+/); 
            for (let i = words.length - 1; i >= 0 && words.slice(i).join(" ").length >= 20; i--) { 
              const suffix = words.slice(i).join(" "); 
              if (cleanText.startsWith(suffix)) { cleanText = cleanText.slice(suffix.length).trimStart(); break; } 
            } 
          } 
          if (cleanText) cmView.dispatch({ effects: effectSetGhost.of({ text: cleanText, anchorPos }) }); 
        } 
      ); 

      if (!result.content.trim()) { 
        this.setStatus("empty response — see diagnostic", 6000); 
        new DiagnosticModal(this.app, result.finishReason, result.rawResponse).open(); 
        return; 
      } 

      let completion = result.content.replace(/\\\\(?=[a-zA-Z_\[\]{}])/g, "\\"); 
      if (tail && completion.startsWith(tail)) { 
        completion = completion.slice(tail.length); 
      } else { 
        const words = tail.split(/\s+/); 
        for (let i = words.length - 1; i >= 0 && words.slice(i).join(" ").length >= 20; i--) { 
          const suffix = words.slice(i).join(" "); 
          if (completion.startsWith(suffix)) { completion = completion.slice(suffix.length).trimStart(); break; } 
        } 
      } 

      this.sentences = splitSentences(completion); 
      this.sentenceIdx = 0; 
      cmView.dispatch({ effects: effectSetGhost.of({ text: completion, anchorPos }) }); 
      this.setStatus(`${this.sentences.length} sentences ready — Tab / Esc`); 

    } catch (err: any) { 
      if (err.name === "AbortError") {
        console.log("[DeepSeek] Stream aborted by user.");
      } else {
        this.setStatus(`error: ${err.message}`, 8000); console.error("[DeepSeek]", err); 
      }
    } finally { 
      this.busy = false; 
      this.abortController = null;
    } 
  } 

  private extractTopologicalEdges(file: TFile): { in_links: string[], out_links: string[] } { 
    const outLinks = new Set<string>(); 
    const inLinks = new Set<string>(); 
    
    const cache = this.app.metadataCache.getFileCache(file); 
    const links = [ ...(cache?.links ?? []), ...(cache?.embeds ?? []), ...(cache?.frontmatterLinks ?? []) ]; 

    for (const link of links) { 
        const linkPath = (link as any).link || (link as any).original; 
        const dest = this.app.metadataCache.getFirstLinkpathDest(linkPath, file.path); 
        if (dest) outLinks.add(dest.basename); 
    } 

    const resolved = this.app.metadataCache.resolvedLinks; 
    for (const [srcPath, targets] of Object.entries(resolved)) { 
        if (targets[file.path]) { 
            const srcFile = this.app.vault.getAbstractFileByPath(srcPath); 
            if (srcFile instanceof TFile) inLinks.add(srcFile.basename); 
        } 
    } 

    return { in_links: Array.from(inLinks), out_links: Array.from(outLinks) }; 
  } 

  private async buildHybridContext(startFile: TFile) { 
    const debugNotes: ContextNoteInfo[] = []; 
    const includedPaths = new Set<string>([startFile.path]); 

    const contextData = { 
      _meta: { 
        current_note: startFile.basename, 
        instruction: "Use the semantic bridges for conceptual ideas, but strictly emulate the structural/prose style seen in the degree_1 full texts.", 
      }, 
      degree_1_incoming_full: [] as { title: string; content: string; is_truncated: boolean }[], 
      degree_1_outgoing_full: [] as { title: string; content: string; is_truncated: boolean }[], 
      degree_2_network_metadata: [] as { title: string; content_status: string; in_links: string[]; out_links: string[] }[], 
      semantic_bridges: [] as any[], 
    }; 

    const n1Files_Incoming: TFile[] = []; 
    const n1Files_Outgoing: TFile[] = [];  
    const resolvedLinks = this.app.metadataCache.resolvedLinks; 

    // ───────────────────────────────────────────── 
    // 1. Topology Phase (N_1) - INCOMING (All) 
    // ───────────────────────────────────────────── 
    const incomingN1: TFile[] = []; 
    for (const [srcPath, targets] of Object.entries(resolvedLinks)) { 
        if (targets[startFile.path]) { 
            const f = this.app.vault.getAbstractFileByPath(srcPath); 
            if (f instanceof TFile && f.extension === "md" && !includedPaths.has(f.path)) { 
                incomingN1.push(f); 
                includedPaths.add(f.path); 
            } 
        } 
    } 

    for (const n of incomingN1) { 
      const fullText = await this.app.vault.cachedRead(n); 
      const snippet = fullText.slice(0, this.settings.maxCharsPerFullNote); 
      const isTruncated = snippet.length < fullText.length; 
      
      debugNotes.push({ 
        path: n.path, basename: n.basename, source: "topology-degree-1-incoming", 
        charsTaken: snippet.length + n.basename.length, totalChars: n.stat.size, 
        snippet, truncated: isTruncated, edgeMetadataIncluded: false 
      }); 
      contextData.degree_1_incoming_full.push({ title: n.basename, content: snippet, is_truncated: isTruncated }); 
      n1Files_Incoming.push(n); 
    } 

    // ───────────────────────────────────────────── 
    // 1. Topology Phase (N_1) - OUTGOING (Alphabetical & Capped) 
    // ───────────────────────────────────────────── 
    const startCache = this.app.metadataCache.getFileCache(startFile); 
    const outgoingN1: TFile[] = []; 
    
    for (const link of [...(startCache?.links ?? []), ...(startCache?.embeds ?? [])]) { 
      const dest = this.app.metadataCache.getFirstLinkpathDest(link.link, startFile.path); 
      if (dest && dest.extension === "md" && !includedPaths.has(dest.path)) { 
        outgoingN1.push(dest); 
        includedPaths.add(dest.path); 
      } 
    } 

    for (const fLink of (startCache as any).frontmatterLinks ?? []) { 
      const dest = this.app.metadataCache.getFirstLinkpathDest(fLink.link, startFile.path); 
      if (dest && dest.extension === "md" && !includedPaths.has(dest.path)) { 
        outgoingN1.push(dest);  
        includedPaths.add(dest.path); 
      } 
    } 

    // OPTIMIZATION 2: Removed cursor proximity scoring. Deterministic alphabetical sort.
    const scoredOutgoing = outgoingN1 
      .sort((a, b) => a.basename.localeCompare(b.basename)) 
      .slice(0, this.settings.maxOutgoingDegree1Notes); 

    for (const n of scoredOutgoing) { 
      const fullText = await this.app.vault.cachedRead(n); 
      const snippet = fullText.slice(0, this.settings.maxCharsPerFullNote); 
      const isTruncated = snippet.length < fullText.length; 
      
      debugNotes.push({ 
        path: n.path, basename: n.basename, source: "topology-degree-1-outgoing", 
        charsTaken: snippet.length + n.basename.length, 
        totalChars: n.stat.size, snippet, truncated: isTruncated, edgeMetadataIncluded: false 
      }); 
      contextData.degree_1_outgoing_full.push({ title: n.basename, content: snippet, is_truncated: isTruncated }); 
      n1Files_Outgoing.push(n); 
    } 

    // ───────────────────────────────────────────── 
    // 2. Topology Phase (N_2) - Graph Metadata Only 
    // ───────────────────────────────────────────── 
    const n2Paths = new Set<string>(); 
    const prioritizedN1Files = [...n1Files_Outgoing, ...n1Files_Incoming]; 

    for (const n1 of prioritizedN1Files) { 
      const cache = this.app.metadataCache.getFileCache(n1); 
      const n1Links = [ ...(cache?.links ?? []), ...(cache?.embeds ?? []), ...(cache?.frontmatterLinks ?? []) ]; 

      for (const link of n1Links) { 
         const linkPath = (link as any).link || (link as any).original; 
         const dest = this.app.metadataCache.getFirstLinkpathDest(linkPath, n1.path); 
         if (dest && dest.extension === "md" && !includedPaths.has(dest.path)) n2Paths.add(dest.path); 
      } 
      for (const [srcPath, targets] of Object.entries(resolvedLinks)) { 
         if (targets[n1.path]) { 
            const srcFile = this.app.vault.getAbstractFileByPath(srcPath); 
            if (srcFile instanceof TFile && srcFile.extension === "md" && !includedPaths.has(srcPath)) n2Paths.add(srcPath); 
         } 
      } 
    } 

    const n2PathsArray = Array.from(n2Paths).slice(0, this.settings.maxDegree2Notes); 
    for (const p of n2PathsArray) { 
       if (includedPaths.has(p)) continue; 
       const file = this.app.vault.getAbstractFileByPath(p); 
       if (file instanceof TFile && file.extension === "md") { 
          includedPaths.add(p); 
          const meta = this.extractTopologicalEdges(file); 
          debugNotes.push({ 
            path: file.path, basename: file.basename, source: "topology-degree-2", 
            charsTaken: JSON.stringify({title: file.basename, ...meta}).length, 
            totalChars: file.stat.size, snippet: "", truncated: true, edgeMetadataIncluded: true 
          }); 

          contextData.degree_2_network_metadata.push({ title: file.basename, content_status: "omitted (metadata only)", ...meta }); 
       } 
    } 

    // ───────────────────────────────────────────── 
    // 3. Semantic Phase (S_k) via Python Daemon
    // ───────────────────────────────────────────── 
    let scStatus = "Disabled"; 
    let workerTimeMs = 0; 

    if (this.settings.enableSmartConnections) { 
      const startTime = performance.now(); 
      try {
        const queryLimit = this.settings.semanticTopNFull + this.settings.semanticTopNChunks + 10;
        const res = await fetch(`http://127.0.0.1:${this.settings.backendPort}/search?path=${encodeURIComponent(startFile.path)}&top_k=${queryLimit}`);
        
        if (res.ok) {
            scStatus = "FastAPI Success";
            const semanticResults: any[] = await res.json();
            
            let semFullCount = 0; 
            let semChunkCount = 0;

            for (const r of semanticResults) {
                if (includedPaths.has(r.path)) continue;
                includedPaths.add(r.path);

                const file = this.app.vault.getAbstractFileByPath(r.path);
                if (!(file instanceof TFile)) continue;

                if (semFullCount < this.settings.semanticTopNFull) {
                    const fullText = await this.app.vault.cachedRead(file);
                    const snippet = fullText.slice(0, this.settings.maxCharsPerFullNote);
                    const isTruncated = snippet.length < fullText.length;
                    
                    // OPTIMIZATION 3: Removed float `r.score` from the prompt payload to prevent cache invalidation
                    contextData.semantic_bridges.push({ title: file.basename, strategy: "semantic_full", exact_chunk: snippet }); 
                    debugNotes.push({ path: file.path, basename: file.basename, source: "semantic-full", proximityScore: r.score, charsTaken: snippet.length, totalChars: file.stat.size, snippet, truncated: isTruncated, edgeMetadataIncluded: false });
                    semFullCount++;
                } 
                else if (semChunkCount < this.settings.semanticTopNChunks) {
                    const content = r.content || "";
                    // OPTIMIZATION 3: Removed float `r.score`
                    contextData.semantic_bridges.push({ title: file.basename, strategy: "semantic_chunk", exact_chunk: content }); 
                    debugNotes.push({ path: file.path, basename: file.basename, source: "semantic-chunk", proximityScore: r.score, charsTaken: content.length, totalChars: file.stat.size || content.length, snippet: content, truncated: true, edgeMetadataIncluded: false });
                    semChunkCount++;
                } else {
                    break;
                }
            }
        } else { scStatus = "FastAPI Error"; }
      } catch (e) { scStatus = "FastAPI Offline"; } 
      workerTimeMs = performance.now() - startTime;
    } 

    // OPTIMIZATION 3: Enforce strict deterministic sorting before JSON stringification
    contextData.degree_1_incoming_full.sort((a, b) => a.title.localeCompare(b.title));
    contextData.degree_1_outgoing_full.sort((a, b) => a.title.localeCompare(b.title));
    contextData.degree_2_network_metadata.sort((a, b) => a.title.localeCompare(b.title));
    contextData.semantic_bridges.sort((a, b) => a.title.localeCompare(b.title));

    const cleanedContextData = Object.fromEntries( Object.entries(contextData).filter(([_, v]) => !Array.isArray(v) || v.length > 0) ); 
    return { contextJson: JSON.stringify(cleanedContextData, null, 2), debugNotes, scStatus, workerTimeMs }; 
  } 

  private buildPrompt(body: string, tail: string, contextJson: string, currentFileTitle: string, bufferContext: string): DeepSeekMessage[] { 
    // OPTIMIZATION 4: Ordered explicitly from Most Static to Most Volatile
    let sys = this.settings.systemPrompt;
    if (bufferContext) sys += `\n\n${bufferContext}`;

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
    
    new Setting(containerEl)
      .setName("Temperature")
      .setDesc("Sampling temperature (e.g., 0.0 to 2.0). Lower is more focused and deterministic.")
      .addText(t => t.setValue(String(this.plugin.settings.temperature)).onChange(async v => {
        const temp = Number(v);
        if (!isNaN(temp)) {
            this.plugin.settings.temperature = temp;
            await this.plugin.saveSettings();
        }
      }));

    containerEl.createEl("h3", { text: "System Prompt Definition" });
    
    new Setting(containerEl)
      .setName("System Prompt")
      .setDesc("Instructions for the DeepSeek model. Use this to enforce strict LaTeX formatting.")
      .addTextArea(t => {
        t.inputEl.rows = 4;
        t.inputEl.cols = 50;
        t.setValue(this.plugin.settings.systemPrompt).onChange(async v => {
          this.plugin.settings.systemPrompt = v;
          await this.plugin.saveSettings();
        });
      });

    new Setting(containerEl)
      .setName("Buffer Directory")
      .setDesc("Directory containing active working notes. These will be automatically injected into the system prompt to guide completions.")
      .addText(t => t.setValue(this.plugin.settings.bufferDirectory).onChange(async v => { 
        this.plugin.settings.bufferDirectory = v; 
        await this.plugin.saveSettings(); 
      }));

    containerEl.createEl("h3", { text: "Hybrid Context Settings" }); 

    new Setting(containerEl) 
      .setName("Enable Smart Connections") 
      .setDesc("Use local Python backend to find semantically similar notes.") 
      .addToggle(t => t.setValue(this.plugin.settings.enableSmartConnections).onChange(async v => { this.plugin.settings.enableSmartConnections = v; await this.plugin.saveSettings(); })); 

    new Setting(containerEl) 
      .setName("Semantic Notes (Full Context)") 
      .setDesc("Number of top semantic notes to include ENTIRELY (acts as Style Anchors).") 
      .addText(t => t.setValue(String(this.plugin.settings.semanticTopNFull)).onChange(async v => { this.plugin.settings.semanticTopNFull = Number(v); await this.plugin.saveSettings(); })); 

    new Setting(containerEl) 
      .setName("Semantic Notes (Exact Chunks)") 
      .setDesc("Number of subsequent semantic notes to include by exact chunk only.") 
      .addText(t => t.setValue(String(this.plugin.settings.semanticTopNChunks)).onChange(async v => { this.plugin.settings.semanticTopNChunks = Number(v); await this.plugin.saveSettings(); })); 

    containerEl.createEl("h3", { text: "Safety Limits (Token Management)" }); 

    new Setting(containerEl) 
      .setName("Max Outgoing Degree-1 Notes") 
      .setDesc("Maximum OUTGOING links to pull into context. (Incoming links are unlimited).") 
      .addText(t => t.setValue(String(this.plugin.settings.maxOutgoingDegree1Notes)).onChange(async v => { this.plugin.settings.maxOutgoingDegree1Notes = Number(v); await this.plugin.saveSettings(); })); 

    new Setting(containerEl) 
      .setName("Max Degree-2 Graph Nodes") 
      .setDesc("Maximum indirect links to inject as graph metadata (Names + Edge Lists).") 
      .addText(t => t.setValue(String(this.plugin.settings.maxDegree2Notes)).onChange(async v => { this.plugin.settings.maxDegree2Notes = Number(v); await this.plugin.saveSettings(); })); 

    new Setting(containerEl) 
      .setName("Failsafe Max Chars per Full Note") 
      .setDesc("Prevents unexpectedly massive atomic notes from hijacking the context window.") 
      .addText(t => t.setValue(String(this.plugin.settings.maxCharsPerFullNote)).onChange(async v => { this.plugin.settings.maxCharsPerFullNote = Number(v); await this.plugin.saveSettings(); })); 

    containerEl.createEl("h3", { text: "UI Customization" });
    
    new Setting(containerEl)
      .setName("Sidebar Max Notes")
      .addText(t => t.setValue(String(this.plugin.settings.sidebarResultsLimit)).onChange(async v => { this.plugin.settings.sidebarResultsLimit = Number(v); await this.plugin.saveSettings(); }));

    new Setting(containerEl)
      .setName("Show Similarity Score")
      .addToggle(t => t.setValue(this.plugin.settings.showSimilarityScore).onChange(async v => { this.plugin.settings.showSimilarityScore = v; await this.plugin.saveSettings(); }));
      
    new Setting(containerEl)
      .setName("Backend Daemon Port")
      .addText(t => t.setValue(String(this.plugin.settings.backendPort)).onChange(async v => { this.plugin.settings.backendPort = Number(v); await this.plugin.saveSettings(); }));
  } 
}
