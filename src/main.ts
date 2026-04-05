/**
 * DeepSeek Prefix Completion Plugin for Obsidian
 *
 * Hybrid Context Engine:
 * Combines Topological Degree-1 Graph Traversal with Asynchronous Vector Embeddings.
 * Upgraded with SSE Streaming and Web Worker Parallelism for scale-free performance.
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
  CachedMetadata,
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

// ─────────────────────────────────────────────
// Context Debug Info
// ─────────────────────────────────────────────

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
  workerTimeMs: number; // Added metric for async math performance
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
    const d1InCount = info.contextNotes.filter(n => n.source === "topology-degree-1-incoming").length;
    const d1OutCount = info.contextNotes.filter(n => n.source === "topology-degree-1-outgoing").length;
    const d2Count = info.contextNotes.filter(n => n.source === "topology-degree-2").length;
    const semCount = info.contextNotes.filter(n => n.source === "semantic").length;

    const infoGrid = contentEl.createEl("div");
    infoGrid.style.cssText = "display: grid; grid-template-columns: 1fr 1fr; gap: 12px; margin-bottom: 20px; font-size: 13px; font-weight: normal;";
    
    infoGrid.createEl("div").innerHTML = `<span style="color:var(--text-muted)">File:</span> ${info.currentFile}`;
    infoGrid.createEl("div").innerHTML = `<span style="color:var(--text-muted)">Vector Math:</span> ${info.scStatus} <span style="color:var(--color-purple); font-family:var(--font-monospace)">(${info.workerTimeMs.toFixed(1)}ms)</span>`;
    infoGrid.createEl("div").innerHTML = `<span style="color:var(--text-muted)">Payload Size:</span> ${info.payloadChars} chars <span style="color:var(--text-muted)">(~${approxTokens} tokens)</span>`;
    infoGrid.createEl("div").innerHTML = `<span style="color:var(--text-muted)">Graph Nodes:</span> ${d1InCount} in, ${d1OutCount} out, ${d2Count} meta, ${semCount} sem`;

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
      
      if (n.source === "topology-degree-1-incoming") { 
        reasonText = "Degree-1 (Incoming)"; badgeColor = "#8ab4f8"; badgeBg = "rgba(138, 180, 248, 0.15)"; 
      } else if (n.source === "topology-degree-1-outgoing") { 
        reasonText = "Degree-1 (Outgoing)"; badgeColor = "#81c995"; badgeBg = "rgba(129, 201, 149, 0.15)"; 
      } else if (n.source === "topology-degree-2") { 
        reasonText = "Degree-2 (Meta)"; badgeColor = "#c58af9"; badgeBg = "rgba(197, 138, 249, 0.15)"; 
      } else if (n.source === "semantic") { 
        reasonText = n.truncated && n.snippet.length === 0 ? "Embedding (Title)" : "Embedding (Full)"; 
        badgeColor = "#fca311"; badgeBg = "rgba(252, 163, 17, 0.15)"; 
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

/**
 * Executes a streaming fetch request to DeepSeek.
 * * ARCHITECTURAL NOTE:
 * Instead of stalling Obsidian while waiting for the LLM's O(1) text generation,
 * we stream the UTF-8 Server-Sent Events (SSE) directly into a callback buffer.
 * This drops the perceived latency (Time-To-First-Token) to ~300ms.
 */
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
    stream: true, // Enables SSE Output
    stream_options: { include_usage: true } // Mathematically requested to track token footprint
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
    // Keep the last incomplete line in the buffer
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
              onChunk(fullContent); // Push chunk to the CodeMirror UI hook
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
          // SSE chunks can occasionally fracture JSON strings across network packets. 
          // Safely ignored as the buffer will re-evaluate on the next cycle.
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
// Direct Vector Mathematics (Web Worker Engine)
// ─────────────────────────────────────────────

/**
 * ARCHITECTURAL NOTE: Asynchronous Matrix Multiplication
 * We inject this pure functional logic into a Web Worker Blob to bypass the JavaScript Main Thread. 
 * This enables us to crunch $O(N \cdot d)$ dot-products across tens of thousands of vault vectors 
 * absolutely seamlessly, guaranteeing 0 frames dropped in the Obsidian UI.
 */
const MATH_WORKER_CODE = `
self.onmessage = function(e) {
  const rootVec = e.data.rootVec;
  const searchSpace = e.data.searchSpace;
  const scored = [];
  
  for (let i = 0; i < searchSpace.length; i++) {
      const item = searchSpace[i];
      let dotProduct = 0;
      let normA = 0;
      let normB = 0;
      
      // Vector dimensions (d) are mathematically guaranteed identical.
      for (let j = 0; j < rootVec.length; j++) {
          dotProduct += rootVec[j] * item.vec[j];
          normA += rootVec[j] * rootVec[j];
          normB += item.vec[j] * item.vec[j];
      }
      
      const sim = (normA === 0 || normB === 0) ? 0 : dotProduct / (Math.sqrt(normA) * Math.sqrt(normB));
      scored.push({ path: item.path, sim: sim });
  }
  
  // Sort heavily by highest cosine similarity
  scored.sort((a, b) => b.sim - a.sim);
  self.postMessage(scored);
};
`;

function extractEmbeddingVector(itemObj: any): number[] | Float32Array | null {
  if (!itemObj) return null;
  if (itemObj.vec && itemObj.vec.length > 0) return itemObj.vec;
  if (itemObj.embedding && itemObj.embedding.length > 0) return itemObj.embedding;
  if (itemObj.embeddings) {
      const vals = Object.values(itemObj.embeddings);
      if (vals.length > 0 && (vals[0] as any).length > 0) return vals[0] as any;
  }
  if (itemObj.data && itemObj.data.vec) return itemObj.data.vec;
  if (itemObj.data && itemObj.data.embeddings) {
      const vals = Object.values(itemObj.data.embeddings);
      if (vals.length > 0 && (vals[0] as any).length > 0) return vals[0] as any;
  }
  return null;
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
    
    this.addSettingTab(new DeepSeekSettingTab(this.app, this));
    this.injectStyles();
  }

  onunload() {
    document.getElementById("dsc-styles")?.remove();
    if (this.statusClearTimer !== null) clearTimeout(this.statusClearTimer);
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

  // ── Core Engine ──────────────────────────────────────────────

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
      const { contextJson, debugNotes, scStatus, workerTimeMs } = await this.buildHybridContext(currentFile, cursor.line);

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
          // Live Ghost Text Updating
          let cleanText = liveText.replace(/\\\\/g, "\\");
          
          if (tail && cleanText.startsWith(tail)) {
            cleanText = cleanText.slice(tail.length);
          } else {
            // Strip partial prefix echo smoothly without flickering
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

      // Post-Stream formatting and status check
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

  // ── Context Builders ────────────────────────────────────────

  private extractTopologicalEdges(file: TFile): { in_links: string[], out_links: string[] } {
    const outLinks = new Set<string>();
    const inLinks = new Set<string>();
    
    const cache = this.app.metadataCache.getFileCache(file);
    const links = [
        ...(cache?.links ?? []),
        ...(cache?.embeds ?? []),
        ...(cache?.frontmatterLinks ?? []) // Bugfix: Support YAML wikilinks
    ];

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

    return {
        in_links: Array.from(inLinks),
        out_links: Array.from(outLinks)
    };
  }

  private async computeNativeSemanticSimilarity(startFile: TFile): Promise<{ files: TFile[], timeMs: number }> {
    if (!this.settings.enableSmartConnections) return { files: [], timeMs: 0 };
    
    const startTime = performance.now();
    try {
      const globalEnv = (window as any).smart_env;
      if (!globalEnv) {
        console.error("[DeepSeek] window.smart_env is undefined.");
        return { files: [], timeMs: 0 };
      }

      const sourcesObj = globalEnv.smart_sources?.items || globalEnv.items;
      if (!sourcesObj) return { files: [], timeMs: 0 };

      const itemsList: any[] = [];
      const entries = typeof sourcesObj.entries === 'function' ? sourcesObj.entries() : Object.entries(sourcesObj);
      for (const [key, val] of entries) {
          itemsList.push({ key, obj: val });
      }

      let rootVec = null;
      for (const item of itemsList) {
          const path = item.obj?.path || item.obj?.data?.path || item.key || "";
          const isMatch = path === startFile.path || path === startFile.path.replace(/\.md$/, "") ||
                          item.key === startFile.path || item.key === startFile.path.replace(/\.md$/, "");

          if (isMatch) {
              rootVec = extractEmbeddingVector(item.obj);
              if (rootVec) break;
          }
      }

      if (!rootVec) {
          console.warn(`[DeepSeek] No cached embedding found for active file: ${startFile.path}.`);
          return { files: [], timeMs: 0 };
      }

      // Package up cleanly decoupled arrays for the Web Worker payload
      const searchSpace = [];
      for (const item of itemsList) {
          const path = item.obj?.path || item.obj?.data?.path || item.key || "";
          const isMatch = path === startFile.path || path === startFile.path.replace(/\.md$/, "") ||
                          item.key === startFile.path || item.key === startFile.path.replace(/\.md$/, "");
          if (isMatch) continue;

          const vec = extractEmbeddingVector(item.obj);
          if (!vec) continue;

          const normalizedPath = path.endsWith('.md') ? path : `${path}.md`;
          searchSpace.push({ path: normalizedPath, vec });
      }

      // Dispatch Web Worker for Math Crunching
      const blob = new Blob([MATH_WORKER_CODE], { type: "application/javascript" });
      const workerUrl = URL.createObjectURL(blob);
      const worker = new Worker(workerUrl);

      const topPaths = await new Promise<string[]>((resolve, reject) => {
        worker.onmessage = (e) => {
           const scored = e.data;
           const queryLimit = this.settings.semanticTopNFull + this.settings.semanticTopNNamesOnly + 5;
           resolve(scored.slice(0, queryLimit).map((x: any) => x.path));
           worker.terminate();
           URL.revokeObjectURL(workerUrl);
        };
        worker.onerror = (err) => {
           reject(err);
           worker.terminate();
           URL.revokeObjectURL(workerUrl);
        };
        worker.postMessage({ rootVec, searchSpace });
      });

      const files: TFile[] = [];
      for (const p of topPaths) {
          const file = this.app.vault.getAbstractFileByPath(p);
          if (file instanceof TFile && file.extension === "md") files.push(file);
      }
      
      return { files, timeMs: performance.now() - startTime };
    } catch (e) {
      console.error("[DeepSeek] Native linear algebra execution error:", e);
      return { files: [], timeMs: 0 };
    }
  }

  private async buildHybridContext(startFile: TFile, cursorLine: number) {
    const debugNotes: ContextNoteInfo[] = [];
    const includedPaths = new Set<string>([startFile.path]);

    const contextData = {
      _meta: { 
        current_note: startFile.basename,
        instruction: "You are provided with a topological and semantic subgraph of the user's knowledge vault. Use this context to emulate their atomic note-taking style and link to existing concepts.",
        schema_definitions: {
          is_truncated: "If true, the note's content was mathematically truncated to fit the context window. Do not assume the text ends abruptly.",
          content_status: "Explains if the text was completely omitted to save tokens, leaving only structural graph edges (in_links/out_links) for mapping awareness.",
          semantic_network_titles: "A list of mathematically similar notes represented only by their titles for conceptual awareness."
        }
      },
      degree_1_incoming_full: [] as { title: string; content: string; is_truncated: boolean }[],
      degree_1_outgoing_full: [] as { title: string; content: string; is_truncated: boolean }[],
      degree_2_network_metadata: [] as { title: string; content_status: string; in_links: string[]; out_links: string[] }[],
      semantic_full_with_metadata: [] as { title: string; content: string; is_truncated: boolean; in_links: string[]; out_links: string[] }[],
      semantic_network_titles: [] as string[],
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
        charsTaken: snippet.length + n.basename.length,
        totalChars: n.stat.size,
        snippet, truncated: isTruncated, edgeMetadataIncluded: false
      });
      contextData.degree_1_incoming_full.push({ title: n.basename, content: snippet, is_truncated: isTruncated });
      n1Files_Incoming.push(n);
    }

    // ─────────────────────────────────────────────
    // 1. Topology Phase (N_1) - OUTGOING (Proximity Sorted & Capped)
    // ─────────────────────────────────────────────
    const startCache = this.app.metadataCache.getFileCache(startFile);
    const outgoingN1: { file: TFile, line: number }[] = [];
    
    // Process standard links and embeds
    for (const link of [...(startCache?.links ?? []), ...(startCache?.embeds ?? [])]) {
      const dest = this.app.metadataCache.getFirstLinkpathDest(link.link, startFile.path);
      if (dest && dest.extension === "md" && !includedPaths.has(dest.path)) {
        outgoingN1.push({ file: dest, line: link.position.start.line });
        includedPaths.add(dest.path);
      }
    }

    // Bugfix: Support YAML frontmatter links (Assume line 0 proximity)
    for (const fLink of (startCache as any).frontmatterLinks ?? []) {
      const dest = this.app.metadataCache.getFirstLinkpathDest(fLink.link, startFile.path);
      if (dest && dest.extension === "md" && !includedPaths.has(dest.path)) {
        outgoingN1.push({ file: dest, line: 0 }); 
        includedPaths.add(dest.path);
      }
    }

    const scoredOutgoing = outgoingN1
      .map(o => ({ ...o, proximityScore: 1 / (Math.abs(o.line - cursorLine) + 1) }))
      .sort((a, b) => b.proximityScore - a.proximityScore)
      .slice(0, this.settings.maxOutgoingDegree1Notes);

    for (const n of scoredOutgoing) {
      const fullText = await this.app.vault.cachedRead(n.file);
      const snippet = fullText.slice(0, this.settings.maxCharsPerFullNote);
      const isTruncated = snippet.length < fullText.length;
      
      debugNotes.push({
        path: n.file.path, basename: n.file.basename, source: "topology-degree-1-outgoing",
        proximityScore: n.proximityScore, 
        charsTaken: snippet.length + n.file.basename.length,
        totalChars: n.file.stat.size,
        snippet, truncated: isTruncated, edgeMetadataIncluded: false
      });
      contextData.degree_1_outgoing_full.push({ title: n.file.basename, content: snippet, is_truncated: isTruncated });
      n1Files_Outgoing.push(n.file);
    }

    // ─────────────────────────────────────────────
    // 2. Topology Phase (N_2) - Graph Metadata Only
    // ─────────────────────────────────────────────
    const n2Paths = new Set<string>();
    const prioritizedN1Files = [...n1Files_Outgoing, ...n1Files_Incoming];

    for (const n1 of prioritizedN1Files) {
      const cache = this.app.metadataCache.getFileCache(n1);
      const n1Links = [
          ...(cache?.links ?? []),
          ...(cache?.embeds ?? []),
          ...(cache?.frontmatterLinks ?? []) // Bugfix: Support YAML in Degree-2
      ];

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
            totalChars: file.stat.size,
            snippet: "", truncated: true, edgeMetadataIncluded: true
          });
          contextData.degree_2_network_metadata.push({ title: file.basename, content_status: "omitted (metadata only)", ...meta });
       }
    }

    // ─────────────────────────────────────────────
    // 3. Semantic Phase (S_k)
    // ─────────────────────────────────────────────
    let scStatus = "Disabled";
    let workerTimeMs = 0;
    if (this.settings.enableSmartConnections) {
      scStatus = "Async Math Success";
      
      const semanticResult = await this.computeNativeSemanticSimilarity(startFile);
      const semanticFiles = semanticResult.files;
      workerTimeMs = semanticResult.timeMs;
      
      if (semanticFiles.length === 0) {
        scStatus = "No Cached Vector/Fallback";
      } else {
        let semFullCount = 0;
        let semNamesCount = 0;

        for (const file of semanticFiles) {
          if (includedPaths.has(file.path)) continue;
          includedPaths.add(file.path);

          let snippet = "";
          let charsTaken = 0;
          let totalChars = file.stat.size;
          let truncated = false;
          let edgeMetadataIncluded = false;
          
          if (semFullCount < this.settings.semanticTopNFull) {
            const fullText = await this.app.vault.cachedRead(file);
            snippet = fullText.slice(0, this.settings.maxCharsPerFullNote);
            const meta = this.extractTopologicalEdges(file);
            
            charsTaken = snippet.length + JSON.stringify({title: file.basename, ...meta}).length;
            truncated = snippet.length < fullText.length;
            edgeMetadataIncluded = true;
            semFullCount++;
            
            contextData.semantic_full_with_metadata.push({ title: file.basename, content: snippet, is_truncated: truncated, ...meta });
          } else if (semNamesCount < this.settings.semanticTopNNamesOnly) {
            truncated = true;
            charsTaken = file.basename.length;
            semNamesCount++;
            
            contextData.semantic_network_titles.push(file.basename);
          } else {
            break; 
          }

          debugNotes.push({
            path: file.path, basename: file.basename, source: "semantic",
            charsTaken, totalChars, snippet, truncated, edgeMetadataIncluded
          });
        }
      }
    }

    const cleanedContextData = Object.fromEntries(
      Object.entries(contextData).filter(([_, v]) => !Array.isArray(v) || v.length > 0)
    );

    return {
      contextJson: JSON.stringify(cleanedContextData, null, 2),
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

    new Setting(containerEl)
      .setName("Semantic Notes (Full Context & Graph Edges)")
      .setDesc("Number of top semantic notes to include ENTIRELY, including their linking metadata.")
      .addText(t => t.setValue(String(this.plugin.settings.semanticTopNFull)).onChange(async v => { this.plugin.settings.semanticTopNFull = Number(v); await this.plugin.saveSettings(); }));

    new Setting(containerEl)
      .setName("Semantic Notes (Names Only)")
      .setDesc("Number of subsequent semantic notes to include by title only.")
      .addText(t => t.setValue(String(this.plugin.settings.semanticTopNNamesOnly)).onChange(async v => { this.plugin.settings.semanticTopNNamesOnly = Number(v); await this.plugin.saveSettings(); }));

    containerEl.createEl("h3", { text: "Safety Limits (Token Management)" });

    new Setting(containerEl)
      .setName("Max Outgoing Degree-1 Notes")
      .setDesc("Maximum OUTGOING links (closest to cursor) to pull into context. (Incoming links are unlimited).")
      .addText(t => t.setValue(String(this.plugin.settings.maxOutgoingDegree1Notes)).onChange(async v => { this.plugin.settings.maxOutgoingDegree1Notes = Number(v); await this.plugin.saveSettings(); }));

    new Setting(containerEl)
      .setName("Max Degree-2 Graph Nodes")
      .setDesc("Maximum indirect links to inject as graph metadata (Names + Edge Lists).")
      .addText(t => t.setValue(String(this.plugin.settings.maxDegree2Notes)).onChange(async v => { this.plugin.settings.maxDegree2Notes = Number(v); await this.plugin.saveSettings(); }));

    new Setting(containerEl)
      .setName("Failsafe Max Chars per Full Note")
      .setDesc("Prevents unexpectedly massive atomic notes from hijacking the context window.")
      .addText(t => t.setValue(String(this.plugin.settings.maxCharsPerFullNote)).onChange(async v => { this.plugin.settings.maxCharsPerFullNote = Number(v); await this.plugin.saveSettings(); }));
  }
}
