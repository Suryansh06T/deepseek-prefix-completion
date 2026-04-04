/**
 * DeepSeek Prefix Completion Plugin for Obsidian
 *
 * Hybrid Context Engine:
 * Combines Topological Degree-1 Graph Traversal (weighted by cursor proximity)
 * with Local Vector Embeddings (via Smart Connections) to build the optimal prompt.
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
  mocLinkThreshold: number;
  enableSmartConnections: boolean;
  semanticTopNFull: number;
  semanticTopNNamesOnly: number;
}

const DEFAULT_SETTINGS: DeepSeekSettings = {
  apiKey: "",
  maxTokens: 300,
  prefixTailChars: 400,
  maxBodyChars: 3000,
  temperature: 0.7,
  
  mocLinkThreshold: 30,
  enableSmartConnections: true,
  semanticTopNFull: 10,
  semanticTopNNamesOnly: 10,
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
    
    // Header
    contentEl.createEl("h2", { 
      text: "DeepSeek API Diagnostic", 
      cls: "setting-item-name",
      attr: { style: "color: var(--text-error); margin-bottom: 8px;" } 
    });

    const subtitle = contentEl.createEl("p", { cls: "setting-item-description" });
    subtitle.innerHTML = `The model returned an empty completion. Finish reason: <code style="color: var(--text-warning); font-weight: bold;">${this.finishReason}</code>`;

    // Code block for raw response
    const codeBlockWrapper = contentEl.createEl("div");
    codeBlockWrapper.style.cssText = "position: relative; margin: 16px 0;";
    
    const pre = codeBlockWrapper.createEl("pre");
    pre.style.cssText =
      "background: var(--background-primary-alt); padding: 16px; border-radius: 8px;" +
      "border: 1px solid var(--background-modifier-border); overflow: auto; max-height: 250px;" +
      "font-family: var(--font-monospace); font-size: 12px; white-space: pre-wrap; word-break: break-all;";
    
    // Attempt to pretty-print the JSON for readability
    let formattedResponse = this.rawText;
    try {
      formattedResponse = JSON.stringify(JSON.parse(this.rawText), null, 2);
    } catch (e) {
      // Keep as raw text if not valid JSON
    }
    pre.textContent = formattedResponse;

    // Copy Button
    const copyBtn = codeBlockWrapper.createEl("button", { text: "Copy JSON" });
    copyBtn.style.cssText = "position: absolute; top: 8px; right: 8px; font-size: 11px; padding: 4px 8px; cursor: pointer;";
    copyBtn.onclick = () => {
      navigator.clipboard.writeText(formattedResponse);
      copyBtn.textContent = "Copied!";
      setTimeout(() => (copyBtn.textContent = "Copy JSON"), 2000);
    };

    // Obsidian-style Callout for Hints
    const callout = contentEl.createEl("div", { cls: "callout" });
    callout.setAttribute("data-callout", "info");
    callout.style.marginTop = "16px";
    
    const calloutTitle = callout.createEl("div", { cls: "callout-title" });
    calloutTitle.createEl("div", { cls: "callout-icon" }).innerHTML = `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-info"><circle cx="12" cy="12" r="10"/><path d="M12 16v-4"/><path d="M12 8h.01"/></svg>`;
    calloutTitle.createEl("div", { cls: "callout-title-inner", text: "Common Troubleshooting" });
    
    const calloutContent = callout.createEl("div", { cls: "callout-content" });
    const ul = calloutContent.createEl("ul", { cls: "setting-item-description" });
    ul.style.margin = "0";
    ul.style.paddingLeft = "20px";
    
    ul.createEl("li").innerHTML = `<code>finish_reason: "stop"</code> — Model perceived completion. Try placing the cursor <em>inside</em> an unfinished sentence rather than at a blank line.`;
    ul.createEl("li").innerHTML = `<code>finish_reason: "length"</code> — Token limits hit immediately. Try reducing "Prefix tail chars" in settings.`;
    ul.createEl("li").innerHTML = `<strong>HTTP Errors</strong> (4xx/5xx) — Double check your API key and network connection.`;

    // Footer Actions
    const actions = contentEl.createEl("div", { cls: "setting-item-control" });
    actions.style.marginTop = "24px";
    actions.style.justifyContent = "flex-end";
    
    const closeBtn = actions.createEl("button", { text: "Dismiss", cls: "mod-cta" });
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
  source: "topology-degree-1" | "topology-degree-2" | "semantic";
  proximityScore?: number; // For outgoing links
  isMoC: boolean;
  charsTaken: number;
  totalChars: number;
  snippet: string;
  truncated: boolean;
}

interface ContextDebugInfo {
  timestamp: string;
  currentFile: string;
  docTotal: number;
  tailChars: number;
  contextNotes: ContextNoteInfo[];
  scStatus: string;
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
    contentEl.createEl("h3", { text: "DeepSeek — Hybrid Context Debug" });
    contentEl.createEl("p", {
      text: `File: ${info.currentFile} | Smart Connections: ${info.scStatus}`,
      cls: "setting-item-description",
    });

    if (info.contextNotes.length === 0) {
      contentEl.createEl("p", { text: "No context notes found.", cls: "setting-item-description" });
      return;
    }

    const noteTable = contentEl.createEl("table");
    noteTable.style.cssText = "width:100%;border-collapse:collapse;margin-top:10px;";
    
    const hrow = noteTable.createEl("tr");
    ["Note", "Reason Included", "Is MoC", "Sent / Total", "P(v)"].forEach(h => {
      const th = hrow.createEl("th", { text: h });
      th.style.cssText = "text-align:left;padding:4px;border-bottom:1px solid var(--background-modifier-border);font-size:11px;color:var(--text-muted);";
    });

    for (const n of info.contextNotes) {
      const row = noteTable.createEl("tr");
      
      let reasonText = "";
      if (n.source === "topology-degree-1") reasonText = "Degree-1 Link";
      else if (n.source === "topology-degree-2") reasonText = "Degree-2 Link (Title Only)";
      else if (n.source === "semantic") reasonText = n.charsTaken > 0 ? "Embedding (Full)" : "Embedding (Title Only)";
      else reasonText = n.source;

      const isFull = n.charsTaken === n.totalChars && n.totalChars > 0;
      const cells = [
        n.basename,
        reasonText,
        n.isMoC ? "Yes" : "No",
        n.charsTaken > 0 || n.totalChars > 0 ? `${n.charsTaken} / ${n.totalChars} ${isFull ? " (Full)" : " (Trunc)"}` : "0 / 0 (Title)",
        n.proximityScore ? n.proximityScore.toFixed(3) : "—"
      ];

      cells.forEach(text => {
        const td = row.createEl("td", { text });
        td.style.cssText = "padding:4px;font-size:12px;border-bottom:1px solid var(--background-modifier-border-hover);";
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
// DeepSeek API
// ─────────────────────────────────────────────

interface DeepSeekMessage { role: "user" | "assistant" | "system"; content: string; prefix?: boolean; }
async function callDeepSeekPrefixCompletion(
  apiKey: string, messages: DeepSeekMessage[], maxTokens: number, temperature: number
) {
  const payload = { model: "deepseek-chat", messages, max_tokens: maxTokens, temperature };
  const res = await fetch("https://api.deepseek.com/beta/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify(payload),
  });
  const rawText = await res.text();
  if (!res.ok) throw new Error(`DeepSeek API ${res.status}: ${rawText}`);
  const json = JSON.parse(rawText);
  if (json.error) throw new Error(json.error.message);
  return {
    content: json.choices?.[0]?.message?.content ?? "",
    finishReason: json.choices?.[0]?.finish_reason ?? "unknown",
    rawResponse: rawText,
    promptTokens: json.usage?.prompt_tokens ?? 0,
    completionTokens: json.usage?.completion_tokens ?? 0,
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
    this.setStatus("fetching hybrid context…");

    try {
      const currentFile = view.file;
      if (!currentFile) throw new Error("No active file.");

      const cursor = editor.getCursor();
      const fullDoc = editor.getRange({ line: 0, ch: 0 }, cursor);
      const strippedDoc = fullDoc.trimEnd();
      const trailingSpace = fullDoc.slice(strippedDoc.length);

      const rawTail = strippedDoc.slice(-this.settings.prefixTailChars);
      const tail = rawTail.replace(/[.!?\u2026\s]+$/, "");
      const body = strippedDoc.slice(0, strippedDoc.length - rawTail.length).slice(-this.settings.maxBodyChars) + trailingSpace;

      // ── Build Context ──
      const { contextJson, debugNotes, scStatus } = await this.buildHybridContext(currentFile, cursor.line);

      this.lastContextDebug = {
        timestamp: new Date().toLocaleTimeString(),
        currentFile: currentFile.path,
        docTotal: fullDoc.length,
        tailChars: tail.length,
        contextNotes: debugNotes,
        scStatus
      };

      const messages = this.buildPrompt(body, tail, contextJson);

      const result = await callDeepSeekPrefixCompletion(
        this.settings.apiKey, messages, this.settings.maxTokens, this.settings.temperature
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

      if (!completion.trim()) {
        this.setStatus("echoed prefix only", 6000);
        return;
      }

      this.sentences = splitSentences(completion);
      this.sentenceIdx = 0;
      cmView.dispatch({ effects: effectSetGhost.of({ text: completion, anchorPos: cmView.state.selection.main.head }) });
      this.setStatus(`${this.sentences.length} sentences ready — Tab / Esc`);

    } catch (err: any) {
      this.setStatus(`error: ${err.message}`, 8000);
      console.error("[DeepSeek]", err);
    } finally {
      this.busy = false;
    }
  }

  // ── Context Builders ────────────────────────────────────────

  private isMoC(file: TFile, cache: CachedMetadata | null): boolean {
    const fm = cache?.frontmatter;
    if (fm?.type === "toc") return true;
    if (fm?.tags && (fm.tags.includes("toc") || fm.tags.includes("#toc"))) return true;
    const linkCount = (cache?.links?.length || 0) + (cache?.embeds?.length || 0);
    return linkCount >= this.settings.mocLinkThreshold;
  }

  private async fetchSemanticNotes(content: string): Promise<TFile[]> {
    if (!this.settings.enableSmartConnections) return [];
    try {
      const sc = (this.app as any).plugins.plugins["smart-connections"];
      if (!sc || !sc.api || typeof sc.api.search !== "function") return [];
      
      const results = await sc.api.search(content);
      // Map results to TFiles (Smart Connections typically returns object with path)
      const files: TFile[] = [];
      for (const res of results) {
        if (res?.item?.path || res?.path) {
          const path = res.item?.path || res.path;
          const file = this.app.vault.getAbstractFileByPath(path);
          if (file instanceof TFile && file.extension === "md") files.push(file);
        }
      }
      return files;
    } catch (e) {
      console.warn("[DeepSeek] Smart Connections API error:", e);
      return [];
    }
  }

  private async buildHybridContext(startFile: TFile, cursorLine: number) {
    const debugNotes: ContextNoteInfo[] = [];
    const contextEntries: any[] = [];
    const includedPaths = new Set<string>([startFile.path]);

    const startCache = this.app.metadataCache.getFileCache(startFile);

    // 1. Topology Phase (N_1)
    const outgoing: { file: TFile, line: number }[] = [];
    for (const link of [...(startCache?.links ?? []), ...(startCache?.embeds ?? [])]) {
      const dest = this.app.metadataCache.getFirstLinkpathDest(link.link, startFile.path);
      if (dest && dest.extension === "md" && !includedPaths.has(dest.path)) {
        outgoing.push({ file: dest, line: link.position.start.line });
        includedPaths.add(dest.path);
      }
    }

    // Sort Outgoing by Proximity P(v)
    const scoredOutgoing = outgoing.map(o => ({
      ...o, proximityScore: 1 / (Math.abs(o.line - cursorLine) + 1)
    })).sort((a, b) => b.proximityScore - a.proximityScore);

    const n2Paths = new Set<string>();

    for (const n of scoredOutgoing) {
      const cache = this.app.metadataCache.getFileCache(n.file);
      const isMoc = this.isMoC(n.file, cache);
      const fullText = await this.app.vault.cachedRead(n.file);
      
      // If MoC, strictly truncate. If Atomic (!isMoc), take entirely.
      const snippet = isMoc ? fullText.slice(0, 300) : fullText;
      
      debugNotes.push({
        path: n.file.path, basename: n.file.basename, source: "topology-degree-1",
        proximityScore: n.proximityScore, isMoC: isMoc,
        charsTaken: snippet.length, totalChars: fullText.length,
        snippet, truncated: isMoc
      });
      contextEntries.push({ title: n.file.basename, role: "primary-source", is_moc: isMoc, content: snippet });

      // Gather N_2 candidates
      for (const link of [...(cache?.links ?? []), ...(cache?.embeds ?? [])]) {
         const dest = this.app.metadataCache.getFirstLinkpathDest(link.link, n.file.path);
         if (dest && dest.extension === "md" && !includedPaths.has(dest.path)) {
            n2Paths.add(dest.path);
         }
      }
    }

    // 2. Topology Phase (N_2) - Titles Only
    for (const p of n2Paths) {
       if (includedPaths.has(p)) continue;
       const file = this.app.vault.getAbstractFileByPath(p);
       if (file instanceof TFile && file.extension === "md") {
          includedPaths.add(p);
          debugNotes.push({
            path: file.path, basename: file.basename, source: "topology-degree-2",
            isMoC: false, charsTaken: 0, totalChars: 0,
            snippet: "", truncated: true
          });
          contextEntries.push({ title: file.basename, role: "secondary-source-title", is_moc: false, content: "" });
       }
    }

    // 3. Semantic Phase (S_k)
    let scStatus = "Disabled";
    if (this.settings.enableSmartConnections) {
      scStatus = "Querying...";
      const startContent = await this.app.vault.cachedRead(startFile);
      const semanticFiles = await this.fetchSemanticNotes(startContent);
      
      if (semanticFiles.length === 0) {
        scStatus = "Unavailable/No Results";
        this.setStatus("Smart Connections unavailable, using topology only", 5000);
      } else {
        scStatus = "Success";
        let semFullCount = 0;
        let semNamesCount = 0;

        for (const file of semanticFiles) {
          if (includedPaths.has(file.path)) continue;
          
          const cache = this.app.metadataCache.getFileCache(file);
          if (this.isMoC(file, cache)) continue; // Strictly filter out MoCs from Semantic results
          
          includedPaths.add(file.path);

          let snippet = "";
          let charsTaken = 0;
          let totalChars = 0;
          let truncated = false;
          
          if (semFullCount < this.settings.semanticTopNFull) {
            const fullText = await this.app.vault.cachedRead(file);
            snippet = fullText;
            charsTaken = fullText.length;
            totalChars = fullText.length;
            semFullCount++;
          } else if (semNamesCount < this.settings.semanticTopNNamesOnly) {
            snippet = ""; // Only passing the title via the JSON structure
            truncated = true;
            semNamesCount++;
          } else {
            break; // Capacity reached
          }

          debugNotes.push({
            path: file.path, basename: file.basename, source: "semantic",
            isMoC: false, charsTaken, totalChars,
            snippet, truncated
          });
          contextEntries.push({ 
            title: file.basename, 
            role: charsTaken > 0 ? "semantic-reinforcement" : "semantic-title-only", 
            is_moc: false, 
            content: snippet 
          });
        }
      }
    }

    return {
      contextJson: JSON.stringify({ _meta: { instruction: "Utilize these vault notes to mirror the author's knowledge graph." }, notes: contextEntries }, null, 2),
      debugNotes, scStatus
    };
  }

  private buildPrompt(body: string, tail: string, contextJson: string): DeepSeekMessage[] {
    const sys = "You are an expert writing assistant in Obsidian. Continue the note exactly from the end. NEVER repeat existing text. Use the provided JSON knowledge graph to weave in concepts and [[wikilinks]] seamlessly. Match the academic, rigorous style.";
    let user = "";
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
      .setName("MoC Link Threshold")
      .setDesc("Notes with more links than this are treated as Maps of Content and heavily truncated.")
      .addText(t => t.setValue(String(this.plugin.settings.mocLinkThreshold)).onChange(async v => { this.plugin.settings.mocLinkThreshold = Number(v); await this.plugin.saveSettings(); }));

    new Setting(containerEl)
      .setName("Enable Smart Connections")
      .setDesc("Use local vector embeddings to find semantically similar notes.")
      .addToggle(t => t.setValue(this.plugin.settings.enableSmartConnections).onChange(async v => { this.plugin.settings.enableSmartConnections = v; await this.plugin.saveSettings(); }));

    new Setting(containerEl)
      .setName("Semantic Notes (Full Context)")
      .setDesc("Number of top semantic notes to include ENTIRELY.")
      .addText(t => t.setValue(String(this.plugin.settings.semanticTopNFull)).onChange(async v => { this.plugin.settings.semanticTopNFull = Number(v); await this.plugin.saveSettings(); }));

    new Setting(containerEl)
      .setName("Semantic Notes (Names Only)")
      .setDesc("Number of subsequent semantic notes to include by title only.")
      .addText(t => t.setValue(String(this.plugin.settings.semanticTopNNamesOnly)).onChange(async v => { this.plugin.settings.semanticTopNNamesOnly = Number(v); await this.plugin.saveSettings(); }));
  }
}
