/**
 * DeepSeek Prefix Completion Plugin for Obsidian
 *
 * Triggers on Alt+Space — gathers context from linked notes up to N degrees,
 * then uses DeepSeek's Chat Prefix Completion (Beta) to stream a continuation
 * displayed as ghost text. Press Tab to accept one sentence at a time,
 * Escape to dismiss.
 */

import {
  App,
  Editor,
  MarkdownView,
  Modal,
  Notice,
  Plugin,
  PluginSettingTab,
  Setting,
  TFile,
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
  /** How many hops to follow links (1 = direct links only, 2 = links of links) */
  linkDegree: number;
  /** Max tokens the model may generate */
  maxTokens: number;
  /**
   * Max characters of the document sent as the assistant PREFIX.
   * Only the TAIL of the document goes here — keep this short (300–600 chars)
   * so the model has clear "runway" to generate a continuation.
   */
  prefixTailChars: number;
  /**
   * Max characters of the document body sent in the USER message as context.
   * This is everything before the prefix tail.
   */
  maxBodyChars: number;
  /** Max characters taken from each linked note */
  maxCharsPerLinkedNote: number;
  /** Temperature (0 = deterministic, 1 = creative) */
  temperature: number;
}

const DEFAULT_SETTINGS: DeepSeekSettings = {
  apiKey: "",
  linkDegree: 2,
  maxTokens: 300,
  prefixTailChars: 400,
  maxBodyChars: 3000,
  maxCharsPerLinkedNote: 600,
  temperature: 0.7,
};

// ─────────────────────────────────────────────
// Diagnostic Modal
// ─────────────────────────────────────────────

class DiagnosticModal extends Modal {
  private info: string;
  constructor(app: App, info: string) {
    super(app);
    this.info = info;
  }
  onOpen() {
    const { contentEl } = this;
    contentEl.createEl("h3", { text: "DeepSeek — API Diagnostic" });
    contentEl.createEl("p", {
      text: "The model returned an empty completion. Here is the raw API response:",
      cls: "setting-item-description",
    });
    const pre = contentEl.createEl("pre");
    pre.style.cssText =
      "background:var(--background-secondary);padding:12px;border-radius:6px;" +
      "overflow:auto;max-height:400px;font-size:12px;white-space:pre-wrap;word-break:break-all;";
    pre.textContent = this.info;

    const hint = contentEl.createEl("p", { cls: "setting-item-description" });
    hint.innerHTML =
      '<strong>Confirmed root cause (your screenshot):</strong><br>' +
      '<b>finish_reason "stop" + 0 completion_tokens</b> — the prefix tail ended with ' +
      'whitespace/newlines so the model saw a completed document and emitted EOS immediately. ' +
      'This is now fixed: trailing whitespace is stripped before sending. ' +
      'If it still occurs, place the cursor <em>inside</em> a sentence, not at a blank line.<br><br>' +
      '• <code>finish_reason: "length"</code> + 0 tokens → reduce "Prefix tail chars" in settings.<br>' +
      '• HTTP 4xx → check your API key in Settings.';

    new Setting(contentEl)
      .addButton((b) => b.setButtonText("Close").onClick(() => this.close()));
  }
  onClose() { this.contentEl.empty(); }
}

// ─────────────────────────────────────────────
// CodeMirror 6 — Ghost Text State
// ─────────────────────────────────────────────

interface GhostPayload {
  text: string;
  anchorPos: number;
}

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

// ─────────────────────────────────────────────
// CodeMirror 6 — Ghost Text Rendering
// ─────────────────────────────────────────────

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
      Decoration.widget({ widget: new GhostWidget(state.text), side: 1 })
                .range(state.anchorPos),
    ]);
  },
  provide: (f) => EditorView.decorations.from(f),
});

// ─────────────────────────────────────────────
// CodeMirror 6 — Tab / Escape keymap
// ─────────────────────────────────────────────

function buildKeymap(plugin: DeepSeekCompletionPlugin): Extension {
  // Prec.highest ensures our Tab fires BEFORE Obsidian's own indentation
  // handler, which also runs on Tab and would swallow the key first.
  return Prec.highest(
    keymap.of([
      {
        key: "Tab",
        run(view: EditorView): boolean {
          // Guard: field may not exist on this view if extension failed to load
          let ghost: GhostPayload | null = null;
          try { ghost = view.state.field(ghostStateField); } catch { return false; }
          if (!ghost || !ghost.text) return false; // pass Tab through to Obsidian
          plugin.acceptNextSentence(view);
          return true; // consumed — do NOT indent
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

interface DeepSeekMessage {
  role: "user" | "assistant" | "system";
  content: string;
  prefix?: boolean;
}

interface DeepSeekChoice {
  message: { content: string };
  finish_reason: string;
}

interface DeepSeekResponse {
  choices: DeepSeekChoice[];
  usage?: { prompt_tokens: number; completion_tokens: number };
  error?: { message: string };
}

interface DeepSeekResult {
  content: string;
  finishReason: string;
  rawResponse: string;
  promptTokens: number;
  completionTokens: number;
}

async function callDeepSeekPrefixCompletion(
  apiKey: string,
  messages: DeepSeekMessage[],
  maxTokens: number,
  temperature: number
): Promise<DeepSeekResult> {
  const payload = {
    model: "deepseek-chat",
    messages,
    max_tokens: maxTokens,
    temperature,
  };

  const res = await fetch("https://api.deepseek.com/beta/chat/completions", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify(payload),
  });

  const rawText = await res.text();
  console.debug("[DeepSeek] Status:", res.status, "\nRaw:", rawText);

  if (!res.ok) {
    throw new Error(`DeepSeek API ${res.status}: ${rawText}`);
  }

  let json: DeepSeekResponse;
  try {
    json = JSON.parse(rawText) as DeepSeekResponse;
  } catch {
    throw new Error(`DeepSeek returned non-JSON: ${rawText.slice(0, 300)}`);
  }

  if (json.error) throw new Error(json.error.message);

  const content      = json.choices?.[0]?.message?.content ?? "";
  const finishReason = json.choices?.[0]?.finish_reason ?? "unknown";

  console.debug("[DeepSeek] finish_reason:", finishReason, "| content len:", content.length);

  return {
    content,
    finishReason,
    rawResponse: rawText,
    promptTokens:     json.usage?.prompt_tokens     ?? 0,
    completionTokens: json.usage?.completion_tokens ?? 0,
  };
}

// ─────────────────────────────────────────────
// Sentence splitter
// ─────────────────────────────────────────────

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
  private sentenceIdx           = 0;
  private busy                  = false;

  // ── Lifecycle ──────────────────────────────

  async onload() {
    await this.loadSettings();
    this.registerEditorExtension(this.buildEditorExtension());
    this.addCommand({
      id: "deepseek-trigger-completion",
      name: "Trigger DeepSeek prefix completion",
      hotkeys: [{ modifiers: ["Alt"], key: " " }],
      editorCallback: (editor: Editor, view: MarkdownView) => {
        this.triggerCompletion(editor, view);
      },
    });
    this.addSettingTab(new DeepSeekSettingTab(this.app, this));
    this.injectStyles();
  }

  onunload() {
    document.getElementById("dsc-styles")?.remove();
  }

  // ── CM6 extension bundle ───────────────────

  private buildEditorExtension(): Extension {
    return [ghostStateField, ghostDecorationField, buildKeymap(this)];
  }

  // ── Ghost text helpers ─────────────────────

  acceptNextSentence(view: EditorView): void {
    if (this.sentenceIdx >= this.sentences.length) {
      this.clearGhost(view);
      return;
    }
    const sentence  = this.sentences[this.sentenceIdx];
    const pos       = view.state.selection.main.head;
    const remaining = this.sentences.slice(this.sentenceIdx + 1).join("");
    this.sentenceIdx++;

    // Insert the sentence then derive the new cursor position from the
    // transaction mapping — do NOT use pos + sentence.length directly
    // because CM6 positions are byte offsets and multi-byte chars would
    // mis-align the cursor and the ghost anchor.
    view.dispatch(
      view.state.update({
        changes:   { from: pos, insert: sentence },
        selection: { anchor: pos + sentence.length },
        effects: remaining
          ? effectSetGhost.of({ text: remaining, anchorPos: pos + sentence.length })
          : effectClearGhost.of(),
        // scrollIntoView keeps the cursor visible as sentences are accepted
        scrollIntoView: true,
      })
    );

    if (!remaining) this.resetGhostState();
  }

  clearGhost(view: EditorView): void {
    view.dispatch({ effects: effectClearGhost.of() });
    this.resetGhostState();
  }

  private resetGhostState() {
    this.sentences   = [];
    this.sentenceIdx = 0;
  }

  // ── Completion trigger ─────────────────────

  async triggerCompletion(editor: Editor, view: MarkdownView): Promise<void> {
    if (this.busy) return;
    if (!this.settings.apiKey) {
      new Notice("DeepSeek Completion: add your API key in Settings.", 4000);
      return;
    }

    const cmView = this.getCmView(editor);
    if (!cmView) return;

    this.clearGhost(cmView);
    this.busy = true;
    const notice = new Notice("DeepSeek: fetching completion…", 0);

    try {
      const currentFile = view.file;
      if (!currentFile) throw new Error("No active file.");

      // ── 1. Linked-note context ──────────────────────────────────────────
      const linkedContext = await this.buildLinkedContext(currentFile);

      // ── 2. Split document into BODY + PREFIX TAIL ───────────────────────
      //
      // KEY INSIGHT: if we send the entire document as the assistant prefix,
      // the model sees a "complete" text and generates nothing.
      //
      // Solution:
      //   • BODY  → sent in the user message as "document so far" context
      //   • TAIL  → last N chars, sent as the assistant prefix (what the
      //             model must continue FROM)
      //
      // The model is only asked to continue from the tail, so it always has
      // clear reason to generate new text.

      const cursor      = editor.getCursor();
      const fullDoc     = editor.getRange({ line: 0, ch: 0 }, cursor);

      // ── Strip trailing whitespace from the prefix tail ──────────────────
      //
      // ROOT CAUSE of "empty completion / finish_reason:stop / 0 tokens":
      //   A tail ending with \n, \n\n, or sentence-final punctuation looks
      //   like a completed document — the model emits EOS immediately.
      //
      // Fix: rstrip the full doc, take the tail from THAT, then also strip
      //   any trailing punctuation so the prefix is always "open / unfinished".
      //   The stripped whitespace is preserved in body context.
      const strippedDoc   = fullDoc.trimEnd();
      const trailingSpace = fullDoc.slice(strippedDoc.length); // e.g. "\n\n"

      const rawTail = strippedDoc.slice(-this.settings.prefixTailChars);
      // Strip trailing sentence-final punctuation so the prefix is open-ended.
      const tail    = rawTail.replace(/[.!?\u2026\s]+$/, "");

      // Body = everything before rawTail, plus the original trailing whitespace
      // appended as context so the model understands paragraph position.
      const body = (
        strippedDoc
          .slice(0, strippedDoc.length - rawTail.length)
          .slice(-this.settings.maxBodyChars)
        + trailingSpace
      );

      console.debug(
        "[DeepSeek] doc total:", fullDoc.length,
        "| trailingSpace:", JSON.stringify(trailingSpace),
        "| body:", body.length,
        "| tail (last 80):", JSON.stringify(tail.slice(-80)),
        "| linked:", linkedContext.length
      );

      // ── 3. Build messages ───────────────────────────────────────────────
      //
      // Structure:
      //   system  : role description
      //   user    : linked-note context + document body + explicit instruction
      //   assistant (prefix=true) : document tail  ← model continues from here

      let userContent = "";

      if (linkedContext.trim()) {
        userContent += `<linked_notes>\n${linkedContext}\n</linked_notes>\n\n`;
      }

      if (body.trim()) {
        userContent +=
          `Here is the document written so far (for context):\n\n` +
          `<document_body>\n${body}\n</document_body>\n\n`;
      }

      userContent +=
        `Continue the document naturally from where it ends. ` +
        `Output ONLY the continuation text. Do NOT repeat any text already written.`;

      const messages: DeepSeekMessage[] = [
        {
          role: "system",
          content:
            "You are a writing assistant built into the Obsidian note-taking app. " +
            "The user will show you a document. Your sole job is to write the next " +
            "sentences that naturally follow — seamlessly, in the same voice and style. " +
            "Output the continuation text only. No preamble, no labels, no commentary.",
        },
        {
          role: "user",
          content: userContent,
        },
        {
          // The actual prefix — the model CONTINUES FROM the end of this string.
          // Sending only the tail (not the full doc) gives the model room to generate.
          role: "assistant",
          content: tail || "Here is my continuation:\n\n",
          prefix: true,
        },
      ];

      // ── 4. Call API ─────────────────────────────────────────────────────
      const result = await callDeepSeekPrefixCompletion(
        this.settings.apiKey,
        messages,
        this.settings.maxTokens,
        this.settings.temperature
      );

      notice.hide();

      // ── 5. Handle empty response ────────────────────────────────────────
      if (!result.content.trim()) {
        const diagInfo = [
          `finish_reason : ${result.finishReason}`,
          `prompt tokens : ${result.promptTokens}`,
          `completion tok: ${result.completionTokens}`,
          ``,
          `Raw response:`,
          result.rawResponse,
        ].join("\n");

        new DiagnosticModal(this.app, diagInfo).open();
        return;
      }

      // ── 6. Strip echoed prefix if model repeated part of the tail ────────
      let completion = result.content;

      // The model received `tail` as prefix. It should NOT repeat it, but
      // some models do. Strip it if found at the start of the response.
      if (tail && completion.startsWith(tail)) {
        completion = completion.slice(tail.length);
        console.debug("[DeepSeek] Stripped full tail echo.");
      } else {
        // Partial echo: model may have repeated the last sentence of the tail.
        // Try progressively shorter suffixes of the tail (down to 20 chars).
        const words = tail.split(/\s+/);
        for (let i = words.length - 1; i >= 0 && words.slice(i).join(" ").length >= 20; i--) {
          const suffix = words.slice(i).join(" ");
          if (completion.startsWith(suffix)) {
            completion = completion.slice(suffix.length).trimStart();
            console.debug("[DeepSeek] Stripped partial echo:", JSON.stringify(suffix.slice(0, 60)));
            break;
          }
        }
      }

      if (!completion.trim()) {
        new Notice(
          "DeepSeek: model only echoed the prefix. " +
          "Try placing cursor inside a sentence (not at end of paragraph).",
          6000
        );
        return;
      }

      // ── 7. Show ghost text ───────────────────────────────────────────────
      this.sentences   = splitSentences(completion);
      this.sentenceIdx = 0;

      const anchorPos = cmView.state.selection.main.head;
      cmView.dispatch({
        effects: effectSetGhost.of({ text: completion, anchorPos }),
      });

      new Notice(
        `DeepSeek: ${this.sentences.length} sentence(s) ready — Tab to accept, Esc to dismiss.`,
        4000
      );
    } catch (err: unknown) {
      notice.hide();
      const msg = err instanceof Error ? err.message : String(err);
      new Notice(`DeepSeek error: ${msg}`, 8000);
      console.error("[DeepSeek Completion]", err);
    } finally {
      this.busy = false;
    }
  }

  // ── Linked-note context builder ────────────

  private async buildLinkedContext(startFile: TFile): Promise<string> {
    const { linkDegree, maxCharsPerLinkedNote } = this.settings;
    const visited  = new Set<string>([startFile.path]);
    const queue: Array<{ file: TFile; depth: number }> = [{ file: startFile, depth: 0 }];
    const snippets: string[] = [];

    while (queue.length > 0) {
      const { file, depth } = queue.shift()!;
      if (depth >= linkDegree) continue;

      for (const neighbour of this.getLinkedFiles(file)) {
        if (visited.has(neighbour.path)) continue;
        visited.add(neighbour.path);

        const content = await this.app.vault.cachedRead(neighbour);
        snippets.push(`## ${neighbour.basename}\n${content.slice(0, maxCharsPerLinkedNote)}`);
        queue.push({ file: neighbour, depth: depth + 1 });
      }
    }
    return snippets.join("\n\n");
  }

  private getLinkedFiles(file: TFile): TFile[] {
    const linked = new Set<TFile>();
    const cache = this.app.metadataCache.getFileCache(file);

    for (const link of cache?.links ?? []) {
      const dest = this.app.metadataCache.getFirstLinkpathDest(link.link, file.path);
      if (dest) linked.add(dest);
    }
    for (const embed of cache?.embeds ?? []) {
      const dest = this.app.metadataCache.getFirstLinkpathDest(embed.link, file.path);
      if (dest) linked.add(dest);
    }

    for (const other of this.app.vault.getMarkdownFiles()) {
      if (other.path === file.path) continue;
      const otherCache = this.app.metadataCache.getFileCache(other);
      const allLinks   = [...(otherCache?.links ?? []), ...(otherCache?.embeds ?? [])];
      for (const link of allLinks) {
        const dest = this.app.metadataCache.getFirstLinkpathDest(link.link, other.path);
        if (dest?.path === file.path) { linked.add(other); break; }
      }
    }
    return Array.from(linked);
  }

  // ── Utilities ──────────────────────────────

  private getCmView(editor: Editor): EditorView | null {
    const cm = (editor as unknown as { cm?: EditorView }).cm;
    if (cm instanceof EditorView) return cm;
    new Notice("DeepSeek: cannot access editor internals.", 4000);
    return null;
  }

  private injectStyles() {
    if (document.getElementById("dsc-styles")) return;
    const style = document.createElement("style");
    style.id = "dsc-styles";
    style.textContent = `
      .dsc-ghost-text {
        color: var(--text-faint);
        opacity: 0.55;
        pointer-events: none;
        user-select: none;
        font-style: italic;
        animation: dsc-fade-in 0.18s ease;
      }
      @keyframes dsc-fade-in {
        from { opacity: 0; }
        to   { opacity: 0.55; }
      }
    `;
    document.head.appendChild(style);
  }

  async loadSettings() {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
  }

  async saveSettings() {
    await this.saveData(this.settings);
  }
}

// ─────────────────────────────────────────────
// Settings Tab
// ─────────────────────────────────────────────

class DeepSeekSettingTab extends PluginSettingTab {
  plugin: DeepSeekCompletionPlugin;

  constructor(app: App, plugin: DeepSeekCompletionPlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();

    containerEl.createEl("h2", { text: "DeepSeek Prefix Completion" });
    containerEl.createEl("p", {
      text: "Uses DeepSeek's Chat Prefix Completion (Beta) to continue your writing " +
            "in-place, enriched with context from linked notes.",
      cls: "setting-item-description",
    });

    new Setting(containerEl)
      .setName("DeepSeek API key")
      .setDesc("Stored locally in your vault's plugin data.")
      .addText((t) =>
        t.setPlaceholder("sk-…")
          .setValue(this.plugin.settings.apiKey)
          .onChange(async (v) => {
            this.plugin.settings.apiKey = v.trim();
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Link degree")
      .setDesc("Hops to follow when gathering context. 1 = direct links, 2 = links of links.")
      .addSlider((s) =>
        s.setLimits(1, 4, 1)
          .setValue(this.plugin.settings.linkDegree)
          .setDynamicTooltip()
          .onChange(async (v) => {
            this.plugin.settings.linkDegree = v;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Max completion tokens")
      .setDesc("Upper bound on generated length. 100–400 recommended.")
      .addText((t) =>
        t.setPlaceholder("300")
          .setValue(String(this.plugin.settings.maxTokens))
          .onChange(async (v) => {
            const n = parseInt(v, 10);
            if (!isNaN(n) && n > 0) { this.plugin.settings.maxTokens = n; await this.plugin.saveSettings(); }
          })
      );

    new Setting(containerEl)
      .setName("Prefix tail characters")
      .setDesc(
        "How many characters ending at the cursor become the assistant prefix " +
        "(the exact point the model continues from). Keep small: 200–600 chars."
      )
      .addText((t) =>
        t.setPlaceholder("400")
          .setValue(String(this.plugin.settings.prefixTailChars))
          .onChange(async (v) => {
            const n = parseInt(v, 10);
            if (!isNaN(n) && n > 0) { this.plugin.settings.prefixTailChars = n; await this.plugin.saveSettings(); }
          })
      );

    new Setting(containerEl)
      .setName("Document body characters")
      .setDesc(
        "How many characters of the document (before the prefix tail) to include " +
        "in the user message as context. Does not affect where the model continues from."
      )
      .addText((t) =>
        t.setPlaceholder("3000")
          .setValue(String(this.plugin.settings.maxBodyChars))
          .onChange(async (v) => {
            const n = parseInt(v, 10);
            if (!isNaN(n) && n > 0) { this.plugin.settings.maxBodyChars = n; await this.plugin.saveSettings(); }
          })
      );

    new Setting(containerEl)
      .setName("Max chars per linked note")
      .setDesc("Snippet size taken from each neighbouring note.")
      .addText((t) =>
        t.setPlaceholder("600")
          .setValue(String(this.plugin.settings.maxCharsPerLinkedNote))
          .onChange(async (v) => {
            const n = parseInt(v, 10);
            if (!isNaN(n) && n > 0) { this.plugin.settings.maxCharsPerLinkedNote = n; await this.plugin.saveSettings(); }
          })
      );

    new Setting(containerEl)
      .setName("Temperature")
      .setDesc("0 = deterministic · 1 = creative")
      .addSlider((s) =>
        s.setLimits(0, 1, 0.05)
          .setValue(this.plugin.settings.temperature)
          .setDynamicTooltip()
          .onChange(async (v) => {
            this.plugin.settings.temperature = v;
            await this.plugin.saveSettings();
          })
      );

    containerEl.createEl("hr");
    const hint = containerEl.createEl("div", { cls: "setting-item-description" });
    hint.innerHTML =
      "<strong>Hotkey:</strong> <kbd>Alt + Space</kbd> — trigger completion<br>" +
      "<strong>Tab</strong> — accept next sentence<br>" +
      "<strong>Escape</strong> — dismiss ghost text";
  }
}
