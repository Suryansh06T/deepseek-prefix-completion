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
  /**
   * Max characters taken from each depth-1 linked note.
   * 0 = include the full file.
   */
  maxCharsDepth1: number;
  /**
   * Max characters taken from each depth-2+ linked note.
   * These notes are less directly relevant so a tighter budget is sensible.
   */
  maxCharsDepth2Plus: number;
  /** Max number of files to include at depth 1 (outgoing + incoming combined). */
  maxFilesDepth1: number;
  /** Max number of files to include at depth 2+ (outgoing + incoming combined). */
  maxFilesDepth2Plus: number;
  /** Temperature (0 = deterministic, 1 = creative) */
  temperature: number;
}

const DEFAULT_SETTINGS: DeepSeekSettings = {
  apiKey: "",
  linkDegree: 2,
  maxTokens: 300,
  prefixTailChars: 400,
  maxBodyChars: 3000,
  maxCharsDepth1: 0,
  maxCharsDepth2Plus: 1000,
  maxFilesDepth1: 10,
  maxFilesDepth2Plus: 6,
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
// Context Debug Info
// ─────────────────────────────────────────────

interface LinkedNoteInfo {
  path: string;
  basename: string;
  depth: number;
  /** "outgoing" = the parent note links TO this one; "incoming" = this note links TO the parent */
  direction: "outgoing" | "incoming";
  /**
   * Basename of the note through which this one was reached.
   * null = directly connected to the current (root) file.
   */
  via: string | null;
  charsTaken: number;
  totalChars: number;
  /** The actual content slice sent to the model */
  snippet: string;
  /** True when the snippet was cut short due to the per-degree char budget */
  truncated: boolean;
  /** True when this file was excluded because the per-degree file cap was reached */
  excluded: boolean;
}

interface ContextDebugInfo {
  timestamp: string;
  currentFile: string;
  docTotal: number;
  bodyChars: number;
  tailChars: number;
  tailPreview: string;        // last 120 chars of the tail (what the model continues from)
  trailingSpace: string;      // e.g. "\n\n"
  linkedNotes: LinkedNoteInfo[];
  linkedContextChars: number;
  excludedCount: number;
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
    contentEl.createEl("h3", { text: "DeepSeek — Context Debug" });
    contentEl.createEl("p", {
      text: `Last triggered: ${info.timestamp}  ·  File: ${info.currentFile}`,
      cls: "setting-item-description",
    });

    // ── Document split ──────────────────────────────────────────────────
    contentEl.createEl("h4", { text: "Document split" });
    const splitTable = contentEl.createEl("table");
    splitTable.style.cssText = "width:100%;border-collapse:collapse;margin-bottom:12px;";
    for (const [label, value] of [
      ["Total chars at cursor", String(info.docTotal)],
      ["Body chars (context)", String(info.bodyChars)],
      ["Tail chars (prefix)", String(info.tailChars)],
      ["Trailing whitespace", JSON.stringify(info.trailingSpace)],
    ]) {
      const row = splitTable.createEl("tr");
      const td1 = row.createEl("td", { text: label });
      td1.style.cssText = "padding:3px 10px 3px 0;color:var(--text-muted);white-space:nowrap;";
      const td2 = row.createEl("td", { text: value });
      td2.style.cssText = "padding:3px 0;font-family:var(--font-monospace);";
    }

    contentEl.createEl("p", {
      text: "Tail preview (what the model continues from):",
      cls: "setting-item-description",
    });
    const tailPre = contentEl.createEl("pre");
    tailPre.style.cssText =
      "background:var(--background-secondary);padding:8px 10px;border-radius:5px;" +
      "font-size:11px;white-space:pre-wrap;word-break:break-all;margin-bottom:14px;max-height:120px;overflow:auto;";
    tailPre.textContent = info.tailPreview || "(empty — cursor may be at a blank line)";

    // ── Linked notes ────────────────────────────────────────────────────
    contentEl.createEl("h4", { text: "Linked notes" });

    if (info.linkedNotes.length === 0) {
      contentEl.createEl("p", {
        text: "None found. The current note has no outgoing or incoming wiki-links, or link degree is 0.",
        cls: "setting-item-description",
      });
    } else {
      const included = info.linkedNotes.filter(n => !n.excluded);
      const excluded = info.linkedNotes.filter(n => n.excluded);
      contentEl.createEl("p", {
        text: `${included.length} note(s) included · ${info.linkedContextChars} total chars sent` +
              (excluded.length ? ` · ${excluded.length} excluded (file cap)` : ""),
        cls: "setting-item-description",
      });

      // ── Legend ────────────────────────────────────────────────────────────
      const legend = contentEl.createEl("p");
      legend.style.cssText = "font-size:11px;color:var(--text-muted);margin-bottom:8px;";
      legend.innerHTML =
        "<b>→ outgoing</b>: this note links to the neighbour &nbsp;|&nbsp; " +
        "<b>← incoming</b>: the neighbour links to this note";

      const noteTable = contentEl.createEl("table");
      noteTable.style.cssText = "width:100%;border-collapse:collapse;";

      // Header
      const hrow = noteTable.createEl("tr");
      for (const h of ["Dir", "Note", "Depth", "Via", "Sent", "Total", "Flags"]) {
        const th = hrow.createEl("th", { text: h });
        th.style.cssText =
          "text-align:left;padding:3px 8px 3px 0;border-bottom:1px solid var(--background-modifier-border);" +
          "color:var(--text-muted);font-weight:600;font-size:11px;";
      }

      for (const n of info.linkedNotes) {
        const row = noteTable.createEl("tr");
        const arrow = n.direction === "outgoing" ? "→" : "←";
        const arrowColor = n.direction === "outgoing"
          ? "color:var(--color-green,#4caf50);"
          : "color:var(--color-blue,#2196f3);";
        const flags = [
          n.excluded  ? "excluded" : null,
          n.truncated ? "truncated" : null,
        ].filter(Boolean).join(", ") || "—";
        const flagColor = n.excluded
          ? "color:var(--color-red,#f44336);"
          : n.truncated ? "color:var(--color-yellow,#ff9800);" : "color:var(--text-muted);";
        const cells: [string, string][] = [
          [arrow,            `font-weight:700;font-size:13px;${arrowColor}`],
          [n.basename,       n.excluded ? "color:var(--text-muted);text-decoration:line-through;" : "font-weight:500;"],
          [String(n.depth),  "color:var(--text-muted);text-align:center;"],
          [n.via ?? "—",     "color:var(--text-muted);font-style:italic;"],
          [n.excluded ? "—" : String(n.charsTaken), "font-family:var(--font-monospace);"],
          [String(n.totalChars), "font-family:var(--font-monospace);color:var(--text-muted);"],
          [flags,            `font-size:11px;${flagColor}`],
        ];
        for (const [text, extra] of cells) {
          const td = row.createEl("td", { text });
          td.style.cssText = `padding:3px 8px 3px 0;font-size:12px;${extra}`;
        }
      }
      contentEl.appendChild(noteTable);
    }

    contentEl.createEl("br");
    new Setting(contentEl)
      .addButton((b) => b.setButtonText("Close").setCta().onClick(() => this.close()));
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
// Document structural analysis
// ─────────────────────────────────────────────

interface DocumentAnalysis {
  filename: string;
  folderPath: string;
  hasFrontmatter: boolean;
  frontmatterTags: string[];
  frontmatterKeys: string[];
  headingsAboveCursor: string[];
  currentSectionHeading: string | null;
  currentSectionDepth: number | null;
  dominantListStyle: "bullets" | "numbered" | "mixed" | "none";
  hasCallouts: boolean;
  hasCodeBlocks: boolean;
  hasBlockquotes: boolean;
  hasWikilinks: boolean;
  wikilinkDensity: "sparse" | "moderate" | "heavy";
  avgWordsPerParagraph: number;
  estimatedRegister: "formal" | "casual" | "technical" | "mixed";
  noteTypeHint:
    | "daily note"
    | "meeting note"
    | "literature note"
    | "MOC"
    | "permanent note"
    | "project note"
    | "general";
}

function analyzeDocument(
  fullDoc: string,
  filename: string,
  folderPath: string
): DocumentAnalysis {
  const lines = fullDoc.split("\n");

  // ── Frontmatter ───────────────────────────────────────────────────────────
  let hasFrontmatter  = false;
  let frontmatterTags: string[] = [];
  let frontmatterKeys: string[] = [];
  let fmEnd = 0;

  if (lines[0]?.trim() === "---") {
    const closeIdx = lines.findIndex((l, i) => i > 0 && l.trim() === "---");
    if (closeIdx > 0) {
      hasFrontmatter = true;
      fmEnd          = closeIdx;
      const fmLines  = lines.slice(1, closeIdx);
      for (const fl of fmLines) {
        const m = fl.match(/^(\w[\w-]*)\s*:/);
        if (!m) continue;
        const key = m[1].toLowerCase();
        if (key !== "tags") frontmatterKeys.push(key);
        if (key === "tags") {
          const inlineTags = fl.match(/\[([^\]]+)\]/);
          if (inlineTags) {
            frontmatterTags = inlineTags[1].split(",").map(t => t.trim()).filter(Boolean);
          }
        }
        if (fl.trim().startsWith("- ") && fmLines.some(x => x.match(/^tags\s*:/))) {
          frontmatterTags.push(fl.replace(/^\s*-\s*/, "").trim());
        }
      }
    }
  }

  const contentLines = lines.slice(fmEnd + 1);

  // ── Headings ─────────────────────────────────────────────────────────────
  const headingsAboveCursor: string[] = [];
  let currentSectionHeading: string | null = null;
  let currentSectionDepth:   number | null = null;

  for (const line of contentLines) {
    const hm = line.match(/^(#{1,6})\s+(.+)/);
    if (hm) {
      headingsAboveCursor.push(line.trim());
      currentSectionHeading = hm[2].trim();
      currentSectionDepth   = hm[1].length;
    }
  }

  // ── List style ────────────────────────────────────────────────────────────
  let bulletCount   = 0;
  let numberedCount = 0;
  for (const line of contentLines) {
    if (/^\s*[-*+]\s/.test(line)) bulletCount++;
    if (/^\s*\d+\.\s/.test(line)) numberedCount++;
  }
  const dominantListStyle: DocumentAnalysis["dominantListStyle"] =
    bulletCount === 0 && numberedCount === 0 ? "none"
    : bulletCount > 0  && numberedCount === 0 ? "bullets"
    : bulletCount === 0 && numberedCount > 0  ? "numbered"
    : "mixed";

  // ── Special syntax ────────────────────────────────────────────────────────
  const fullText      = contentLines.join("\n");
  const hasCallouts   = /^>\s*\[!/.test(fullText) || fullText.split("\n").some(l => /^>\s*\[!/.test(l));
  const hasCodeBlocks = /```/.test(fullText);
  const hasBlockquotes = contentLines.some(l => /^>\s+[^\[]/.test(l));
  const wikilinkCount  = (fullText.match(/\[\[[^\]]+\]\]/g) ?? []).length;
  const wordCount      = (fullText.match(/\b\w+\b/g) ?? []).length;
  const hasWikilinks   = wikilinkCount > 0;
  const wlPer1k        = wordCount > 0 ? (wikilinkCount / wordCount) * 1000 : 0;
  const wikilinkDensity: DocumentAnalysis["wikilinkDensity"] =
    wlPer1k < 2 ? "sparse" : wlPer1k < 8 ? "moderate" : "heavy";

  // ── Paragraph length ──────────────────────────────────────────────────────
  const paragraphs = fullText.split(/\n{2,}/).map(p => p.trim()).filter(p => p.length > 30);
  const avgWordsPerParagraph = paragraphs.length > 0
    ? Math.round(
        paragraphs.reduce((s, p) => s + (p.match(/\b\w+\b/g) ?? []).length, 0) / paragraphs.length
      )
    : 0;

  // ── Register ─────────────────────────────────────────────────────────────
  const contractions  = (fullText.match(/\b(I'm|it's|don't|can't|won't|isn't|we're|they're|you're|I've|I'd|I'll)\b/gi) ?? []).length;
  const firstPerson   = (fullText.match(/\bI\b/g) ?? []).length;
  const avgSentWords  = (() => {
    const sents = fullText.split(/[.!?]+/).filter(s => s.trim().length > 10);
    if (!sents.length) return 15;
    return sents.reduce((a, s) => a + (s.match(/\b\w+\b/g) ?? []).length, 0) / sents.length;
  })();

  let estimatedRegister: DocumentAnalysis["estimatedRegister"] = "mixed";
  if (hasCodeBlocks || (headingsAboveCursor.length > 2 && avgSentWords > 16)) {
    estimatedRegister = "technical";
  } else if (contractions > 3 || (firstPerson > 2 && avgSentWords < 14)) {
    estimatedRegister = "casual";
  } else if (avgSentWords > 18 && contractions === 0) {
    estimatedRegister = "formal";
  }

  // ── Note type hint ────────────────────────────────────────────────────────
  const fn = filename.toLowerCase();
  let noteTypeHint: DocumentAnalysis["noteTypeHint"] = "general";
  if (/\d{4}-\d{2}-\d{2}/.test(fn) || /daily|journal|log/i.test(fn)) {
    noteTypeHint = "daily note";
  } else if (/meeting|standup|sync|1-on-1|1on1/i.test(fn)) {
    noteTypeHint = "meeting note";
  } else if (/^(moc|index|map of content|hub)/i.test(fn) || frontmatterKeys.includes("type") || frontmatterTags.some(t => /moc/i.test(t))) {
    noteTypeHint = "MOC";
  } else if (/\blit\b|literature|source|reference|book|paper|article/i.test(fn) || frontmatterTags.some(t => /lit|reference/i.test(t))) {
    noteTypeHint = "literature note";
  } else if (/project|sprint|milestone|roadmap/i.test(fn) || frontmatterTags.some(t => /project/i.test(t))) {
    noteTypeHint = "project note";
  } else if (hasFrontmatter && frontmatterKeys.length > 1) {
    noteTypeHint = "permanent note";
  }

  return {
    filename,
    folderPath,
    hasFrontmatter,
    frontmatterTags,
    frontmatterKeys,
    headingsAboveCursor,
    currentSectionHeading,
    currentSectionDepth,
    dominantListStyle,
    hasCallouts,
    hasCodeBlocks,
    hasBlockquotes,
    hasWikilinks,
    wikilinkDensity,
    avgWordsPerParagraph,
    estimatedRegister,
    noteTypeHint,
  };
}

// ─────────────────────────────────────────────
// Prompt builder
// ─────────────────────────────────────────────

interface BuildMessagesArgs {
  docAnalysis:   DocumentAnalysis;
  linkedContext: string;
  linkedNotes:   LinkedNoteInfo[];
  body:          string;
  tail:          string;
}

function buildMessages({
  docAnalysis,
  linkedContext,
  linkedNotes,
  body,
  tail,
}: BuildMessagesArgs): DeepSeekMessage[] {
  const a = docAnalysis;

  // ── System prompt ─────────────────────────────────────────────────────────
  const systemPrompt = [
    "You are an expert writing assistant embedded inside Obsidian, a personal knowledge management app.",
    "Your task is to continue a note exactly from the point where it ends.",
    "",
    "CORE RULES — follow every one of these without exception:",
    "1. OUTPUT only the raw continuation text. No preamble, no labels, no explanations, no meta-commentary.",
    "2. NEVER repeat text that already appears in the document.",
    "3. MATCH the author's voice, register, rhythm, and sentence length precisely.",
    "4. RESPECT the document's Markdown structure — do not invent new structural patterns.",
    "5. USE the linked notes as a knowledge base — weave in their concepts, facts, or framings where they fit naturally.",
    "6. Keep [[wikilinks]] for concepts that appear in the linked notes or are central to this vault's topic graph.",
    "7. Do not add a heading unless the current position in the document clearly calls for one at the correct depth.",
    "8. Do not introduce topics, references, or opinions that contradict or are alien to the existing text.",
  ].join("\n");

  // ── Document fingerprint ──────────────────────────────────────────────────
  const structureLines: string[] = [];

  structureLines.push(`Note: "${a.filename}"`);
  if (a.folderPath) structureLines.push(`Vault folder: ${a.folderPath}`);
  structureLines.push(`Note type (inferred): ${a.noteTypeHint}`);
  structureLines.push(`Writing register (inferred): ${a.estimatedRegister}`);

  if (a.hasFrontmatter) {
    const fmParts: string[] = ["has YAML frontmatter"];
    if (a.frontmatterTags.length)  fmParts.push(`tags: ${a.frontmatterTags.join(", ")}`);
    if (a.frontmatterKeys.length)  fmParts.push(`other keys: ${a.frontmatterKeys.join(", ")}`);
    structureLines.push(`Frontmatter: ${fmParts.join(" · ")}`);
  }

  if (a.headingsAboveCursor.length) {
    structureLines.push(`Heading hierarchy above cursor:\n${a.headingsAboveCursor.map(h => "  " + h).join("\n")}`);
  }
  if (a.currentSectionHeading) {
    structureLines.push(
      `Cursor is inside section: "${a.currentSectionHeading}" (H${a.currentSectionDepth}) — ` +
      `any continuation should belong to this section unless a new heading is clearly needed`
    );
  }

  structureLines.push(`List style in use: ${a.dominantListStyle}`);
  structureLines.push(`Average words per paragraph: ~${a.avgWordsPerParagraph}`);

  const syntaxFeatures = [
    a.hasCallouts   ? "Obsidian callouts (> [!...])" : null,
    a.hasCodeBlocks ? "fenced code blocks" : null,
    a.hasBlockquotes ? "block-quotes" : null,
  ].filter(Boolean);
  if (syntaxFeatures.length) {
    structureLines.push(`Special syntax already used: ${syntaxFeatures.join(", ")} — match these if appropriate`);
  }

  if (a.hasWikilinks) {
    const wlInstruction: Record<DocumentAnalysis["wikilinkDensity"], string> = {
      sparse:   "wikilinks are used sparingly — add one only if a concept is clearly central",
      moderate: "wikilinks appear regularly — add [[links]] for key concepts from the linked notes where natural",
      heavy:    "this is a heavily linked note — actively use [[wikilinks]] for concepts present in the link graph",
    };
    structureLines.push(`Wikilink density: ${a.wikilinkDensity} — ${wlInstruction[a.wikilinkDensity]}`);
  } else {
    structureLines.push("No wikilinks used yet — do not introduce them unless the note type clearly calls for it");
  }

  // Note-type-specific guidance
  const noteTypeGuidance: Record<DocumentAnalysis["noteTypeHint"], string> = {
    "daily note":
      "This is a daily/journal note. Write in a personal, first-person, reflective tone. " +
      "Entries are typically short, concrete, and time-anchored.",
    "meeting note":
      "This is a meeting note. Use concise bullet points. " +
      "Focus on decisions, action items, and key discussion points. " +
      "Do not introduce opinions not supported by the document.",
    "literature note":
      "This is a literature/reference note. Summarise or expand on the source material. " +
      "Attribute claims correctly. Prefer the author's framing and vocabulary.",
    "MOC":
      "This is a Map of Content / index note. " +
      "Continuation should list, link, or organise related concepts. " +
      "Heavy use of [[wikilinks]] is expected and appropriate here.",
    "permanent note":
      "This is a permanent/evergreen note. Write in a single, coherent, atomic idea style. " +
      "Each paragraph should advance the central claim. Avoid tangents.",
    "project note":
      "This is a project note. Be concrete, action-oriented, and structured. " +
      "Use task lists (- [ ]) if the existing text does so.",
    "general":
      "Write in the same style and register the author has established.",
  };
  structureLines.push(`\nNote-type guidance: ${noteTypeGuidance[a.noteTypeHint]}`);

  // ── Assemble user message ─────────────────────────────────────────────────
  let userContent = "";

  userContent +=
    `<document_fingerprint>\n` +
    structureLines.join("\n") +
    `\n</document_fingerprint>\n\n`;

  // ── Linked-note context (JSON graph) ─────────────────────────────────────
  if (linkedContext.trim()) {
    userContent +=
      `The vault's link graph is provided below as structured JSON.\n\n` +
      `Schema guide:\n` +
      `  _meta                  — graph summary (degree counts, direction legend)\n` +
      `  context_map[]          — every included note, sorted by degree\n` +
      `    .degree              — hops from the root note (1 = direct link, 2 = via intermediary)\n` +
      `    .direction           — "outgoing": the root-note chain links TO this note (primary source);\n` +
      `                           "incoming": this note links back to the root (thematic reinforcement)\n` +
      `    .via                 — title of the intermediate note through which depth-2+ notes were reached\n` +
      `    .relations           — { "ParentNoteTitle": "outgoing"|"incoming" } — explicit graph edge\n` +
      `    .truncated           — true when content was cut to chars_included out of chars_total\n` +
      `    .chars_included      — characters actually provided in .content\n` +
      `    .chars_total         — full size of the note on disk\n` +
      `    .content             — Markdown body of the note (may be truncated)\n` +
      `  excluded_nodes[]       — notes found in the graph but omitted due to the per-degree file cap\n\n` +
      `Weighting guidance for continuation quality:\n` +
      `  • degree 1 + direction "outgoing" → highest relevance; treat these as primary sources;\n` +
      `    weave their concepts, facts, and vocabulary directly into the continuation\n` +
      `  • degree 1 + direction "incoming" → thematic reinforcement; use for tone/framing,\n` +
      `    do not copy their content wholesale\n` +
      `  • degree 2+                       → broader conceptual context; reference sparingly\n` +
      `  • excluded_nodes                  → these exist in the vault but were not provided;\n` +
      `    you may reference their titles as [[wikilinks]] if they are clearly relevant\n\n` +
      `<linked_notes_json>\n${linkedContext}\n</linked_notes_json>\n\n`;
  }

  if (body.trim()) {
    userContent +=
      `Document written so far (everything before the continuation point):\n` +
      `<document_body>\n${body}\n</document_body>\n\n`;
  }

  userContent +=
    `Now continue the document seamlessly from where it ends.\n` +
    `The assistant message below contains the exact text the continuation must follow — ` +
    `do NOT repeat it, begin writing what comes next.`;

  return [
    { role: "system",    content: systemPrompt },
    { role: "user",      content: userContent },
    {
      role:    "assistant",
      content: tail || "",
      prefix:  true,
    },
  ];
}

// ─────────────────────────────────────────────
// Main Plugin
// ─────────────────────────────────────────────

export default class DeepSeekCompletionPlugin extends Plugin {
  settings!: DeepSeekSettings;

  private sentences: string[]  = [];
  private sentenceIdx           = 0;
  private busy                  = false;

  /** Most recent context snapshot — shown by the "Show context debug" command */
  private lastContextDebug: ContextDebugInfo | null = null;

  /** Persistent status bar element — set once in onload, updated throughout */
  private statusBarEl!: HTMLElement;
  /** Timer handle for auto-clearing transient status messages */
  private statusClearTimer: ReturnType<typeof setTimeout> | null = null;

  // ── Lifecycle ──────────────────────────────

  async onload() {
    await this.loadSettings();

    this.statusBarEl = this.addStatusBarItem();
    this.statusBarEl.addClass("dsc-status");

    this.registerEditorExtension(this.buildEditorExtension());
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
          this.setStatus("no completion run yet — trigger one first", 4000);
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

  // ── Status bar helpers ─────────────────────

  private setStatus(text: string, autoClearMs = 0): void {
    if (this.statusClearTimer !== null) {
      clearTimeout(this.statusClearTimer);
      this.statusClearTimer = null;
    }
    this.statusBarEl.setText(text ? `DeepSeek: ${text}` : "");
    if (text && autoClearMs > 0) {
      this.statusClearTimer = setTimeout(() => {
        this.statusBarEl.setText("");
        this.statusClearTimer = null;
      }, autoClearMs);
    }
  }

  private clearStatus(): void {
    this.setStatus("");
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

    if (remaining) {
      const left = this.sentences.length - this.sentenceIdx;
      this.setStatus(`${left} sentence${left === 1 ? "" : "s"} remaining — Tab / Esc`);
    } else {
      this.resetGhostState();
      this.setStatus("Done", 3000);
    }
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

  // ── Completion trigger ─────────────────────

  async triggerCompletion(editor: Editor, view: MarkdownView): Promise<void> {
    if (this.busy) return;
    if (!this.settings.apiKey) {
      this.setStatus("add your API key in Settings", 5000);
      return;
    }

    const cmView = this.getCmView(editor);
    if (!cmView) return;

    this.clearGhost(cmView);
    this.busy = true;
    this.setStatus("fetching…");

    try {
      const currentFile = view.file;
      if (!currentFile) throw new Error("No active file.");

      // ── 1. Linked-note context ──────────────────────────────────────────
      const { context: linkedContext, notes: linkedNotes } = await this.buildLinkedContext(currentFile);

      // ── 2. Split document into BODY + PREFIX TAIL ───────────────────────
      const cursor      = editor.getCursor();
      const fullDoc     = editor.getRange({ line: 0, ch: 0 }, cursor);

      const strippedDoc   = fullDoc.trimEnd();
      const trailingSpace = fullDoc.slice(strippedDoc.length);

      const rawTail = strippedDoc.slice(-this.settings.prefixTailChars);
      const tail    = rawTail.replace(/[.!?\u2026\s]+$/, "");

      const body = (
        strippedDoc
          .slice(0, strippedDoc.length - rawTail.length)
          .slice(-this.settings.maxBodyChars)
        + trailingSpace
      );

      // ── 2b. Structural analysis of the document ─────────────────────────
      const folderPath  = currentFile.parent?.path ?? "";
      const docAnalysis = analyzeDocument(fullDoc, currentFile.basename, folderPath);

      // ── Capture debug snapshot ──────────────────────────────────────────
      this.lastContextDebug = {
        timestamp:          new Date().toLocaleTimeString(),
        currentFile:        currentFile.path,
        docTotal:           fullDoc.length,
        bodyChars:          body.length,
        tailChars:          tail.length,
        tailPreview:        tail.slice(-120),
        trailingSpace,
        linkedNotes,
        linkedContextChars: linkedContext.length,
        excludedCount:      linkedNotes.filter(n => n.excluded).length,
      };

      console.debug(
        "[DeepSeek] doc total:", fullDoc.length,
        "| trailingSpace:", JSON.stringify(trailingSpace),
        "| body:", body.length,
        "| tail (last 80):", JSON.stringify(tail.slice(-80)),
        "| linked notes:", linkedNotes.length,
        "| linked chars:", linkedContext.length
      );

      // ── 3. Build messages ───────────────────────────────────────────────
      const messages = buildMessages({
        docAnalysis,
        linkedContext,
        linkedNotes,
        body,
        tail,
      });

      // ── 4. Call API ─────────────────────────────────────────────────────
      const result = await callDeepSeekPrefixCompletion(
        this.settings.apiKey,
        messages,
        this.settings.maxTokens,
        this.settings.temperature
      );

      // ── 5. Handle empty response ────────────────────────────────────────
      if (!result.content.trim()) {
        this.setStatus("empty response — see diagnostic", 6000);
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

      // ── 6. Strip echoed prefix ──────────────────────────────────────────
      // let completion = result.content;
      // DeepSeek sometimes double-escapes backslashes (e.g. \\mathbf → \mathbf).
      // Normalise before any further processing.
      let completion = result.content.replace(/\\\\/g, "\\");

      if (tail && completion.startsWith(tail)) {
        completion = completion.slice(tail.length);
        console.debug("[DeepSeek] Stripped full tail echo.");
      } else {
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
        this.setStatus("only echoed prefix — place cursor inside a sentence", 6000);
        return;
      }

      // ── 7. Show ghost text ──────────────────────────────────────────────
      this.sentences   = splitSentences(completion);
      this.sentenceIdx = 0;

      const anchorPos = cmView.state.selection.main.head;
      cmView.dispatch({
        effects: effectSetGhost.of({ text: completion, anchorPos }),
      });

      const count = this.sentences.length;
      this.setStatus(`${count} sentence${count === 1 ? "" : "s"} ready — Tab / Esc`);

    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      this.setStatus(`error: ${msg}`, 8000);
      console.error("[DeepSeek Completion]", err);
    } finally {
      this.busy = false;
    }
  }

  // ── Link graph helpers ─────────────────────

  /** Files that `file` explicitly links to (outgoing). Only .md files. */
  private getOutgoingFiles(file: TFile): TFile[] {
    const linked = new Set<TFile>();
    const cache  = this.app.metadataCache.getFileCache(file);
    for (const link of [...(cache?.links ?? []), ...(cache?.embeds ?? [])]) {
      const dest = this.app.metadataCache.getFirstLinkpathDest(link.link, file.path);
      if (dest && dest.extension === "md") linked.add(dest);
    }
    return Array.from(linked);
  }

  /** Files that link TO `file` (incoming / backlinks). Only .md files. */
  private getIncomingFiles(file: TFile): TFile[] {
    const linked = new Set<TFile>();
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

  // ── Linked-note context builder ────────────

  private async buildLinkedContext(
    startFile: TFile
  ): Promise<{ context: string; notes: LinkedNoteInfo[] }> {
    const {
      linkDegree,
      maxCharsDepth1,
      maxCharsDepth2Plus,
      maxFilesDepth1,
      maxFilesDepth2Plus,
    } = this.settings;

    interface QueueItem {
      file:      TFile;
      depth:     number;
      direction: "outgoing" | "incoming";
      via:       string | null;
    }

    const visited  = new Set<string>([startFile.path]);
    const queue:   QueueItem[] = [];
    const notes:   LinkedNoteInfo[] = [];

    const fileCountByDepth = new Map<number, number>();
    const fileCapForDepth  = (d: number) => d === 1 ? maxFilesDepth1 : maxFilesDepth2Plus;
    const charCapForDepth  = (d: number) =>
      d === 1
        ? (maxCharsDepth1 > 0 ? maxCharsDepth1 : Infinity)
        : maxCharsDepth2Plus;

    // Seed depth-1 neighbours directly from the root file.
    for (const f of this.getOutgoingFiles(startFile)) {
      if (!visited.has(f.path))
        queue.push({ file: f, depth: 1, direction: "outgoing", via: null });
    }
    for (const f of this.getIncomingFiles(startFile)) {
      if (!visited.has(f.path))
        queue.push({ file: f, depth: 1, direction: "incoming", via: null });
    }

    while (queue.length > 0) {
      const item = queue.shift()!;
      if (item.depth > linkDegree) continue;
      if (visited.has(item.file.path)) continue;
      visited.add(item.file.path);

      if (item.file.extension !== "md") continue;

      // ── Per-depth file cap ──────────────────────────────────────────────
      const depthCount = fileCountByDepth.get(item.depth) ?? 0;
      const cap        = fileCapForDepth(item.depth);

      if (depthCount >= cap) {
        notes.push({
          path:       item.file.path,
          basename:   item.file.basename,
          depth:      item.depth,
          direction:  item.direction,
          via:        item.via,
          charsTaken: 0,
          totalChars: 0,
          snippet:    "",
          truncated:  false,
          excluded:   true,
        });
        continue;
      }
      fileCountByDepth.set(item.depth, depthCount + 1);

      // ── Per-depth char cap ──────────────────────────────────────────────
      const content    = await this.app.vault.cachedRead(item.file);
      const limit      = charCapForDepth(item.depth);
      const charsTaken = Math.min(content.length, limit);
      const snippet    = content.slice(0, charsTaken);
      const truncated  = charsTaken < content.length;

      notes.push({
        path:       item.file.path,
        basename:   item.file.basename,
        depth:      item.depth,
        direction:  item.direction,
        via:        item.via,
        charsTaken,
        totalChars: content.length,
        snippet,
        truncated,
        excluded:   false,
      });

      // Expand further only if we haven't hit the degree limit.
      if (item.depth < linkDegree) {
        for (const f of this.getOutgoingFiles(item.file)) {
          if (!visited.has(f.path))
            queue.push({ file: f, depth: item.depth + 1, direction: "outgoing", via: item.file.basename });
        }
        for (const f of this.getIncomingFiles(item.file)) {
          if (!visited.has(f.path))
            queue.push({ file: f, depth: item.depth + 1, direction: "incoming", via: item.file.basename });
        }
      }
    }

    const context = this.formatLinkedContext(startFile.basename, notes);
    return { context, notes };
  }

  /**
   * Formats collected linked notes as a structured JSON document that mirrors
   * the shape produced by obsidian_context.py's build_context_document().
   *
   * Fields per entry:
   *   title, vault_path, file_type, degree, is_root,
   *   direction, via, relations, truncated,
   *   chars_included, chars_total, content
   *
   * Top-level keys:
   *   _meta        — graph summary (counts, legend)
   *   context_map  — included notes sorted by degree then title
   *   excluded_nodes (optional) — notes omitted by the per-degree file cap
   */
  private formatLinkedContext(currentBasename: string, notes: LinkedNoteInfo[]): string {
    if (notes.length === 0) return "";

    const active   = notes.filter(n => !n.excluded);
    const excluded = notes.filter(n => n.excluded);

    // ── Per-degree counts ─────────────────────────────────────────────────
    const notesByDegree: Record<string, number> = {};
    for (const n of active) {
      const k = String(n.depth);
      notesByDegree[k] = (notesByDegree[k] ?? 0) + 1;
    }

    // ── context_map entries ───────────────────────────────────────────────
    // Sort: ascending degree, then alphabetically by title for determinism.
    const sorted = [...active].sort(
      (a, b) => a.depth - b.depth || a.basename.localeCompare(b.basename)
    );

    const contextMap = sorted.map(n => {
      /**
       * relations mirrors Python's shape: { "ParentNoteTitle": "outgoing"|"incoming" }
       * depth-1  → parent is the root note itself
       * depth-2+ → parent is the intermediate "via" note
       */
      const relations: Record<string, string> = {};
      const parentTitle = n.depth === 1 ? currentBasename : (n.via ?? currentBasename);
      relations[parentTitle] = n.direction;

      return {
        title:         n.basename,
        vault_path:    n.path,
        file_type:     "md",
        degree:        n.depth,
        is_root:       false,
        direction:     n.direction,
        via:           n.via ?? null,
        relations,
        truncated:     n.truncated,
        chars_included: n.charsTaken,
        chars_total:   n.totalChars,
        content:       n.snippet,
      };
    });

    // ── excluded stubs ────────────────────────────────────────────────────
    const excludedStubs = excluded.map(n => ({
      title:      n.basename,
      vault_path: n.path,
      file_type:  "md",
      degree:     n.depth,
      direction:  n.direction,
      via:        n.via ?? null,
      excluded:   true,
      reason:     "per-degree file cap reached — increase 'Max files' in plugin settings",
    }));

    // ── Assemble final document ───────────────────────────────────────────
    const doc: Record<string, unknown> = {
      _meta: {
        root_note:       currentBasename,
        total_included:  active.length,
        total_excluded:  excluded.length,
        notes_per_degree: notesByDegree,
        direction_legend: {
          outgoing: "the root-note chain links TO this note — treat as a primary source",
          incoming: "this note links back toward the root — use for thematic reinforcement",
        },
        degree_legend:
          "degree 1 = directly linked to root; degree 2 = reached via one intermediate note; etc.",
        weighting:
          "degree 1 outgoing > degree 1 incoming > degree 2 outgoing > degree 2 incoming > deeper",
      },
      context_map: contextMap,
    };

    if (excludedStubs.length > 0) {
      doc["excluded_nodes"] = excludedStubs;
    }

    return JSON.stringify(doc, null, 2);
  }

  // ── Utilities ──────────────────────────────

  private getCmView(editor: Editor): EditorView | null {
    const cm = (editor as unknown as { cm?: EditorView }).cm;
    if (cm instanceof EditorView) return cm;
    this.setStatus("cannot access editor internals", 4000);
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
      .dsc-status {
        font-size: var(--font-ui-smaller);
        color: var(--text-muted);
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
      .setDesc("Hops to follow when gathering context. 1 = direct links only, 2 = links of links.")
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

    containerEl.createEl("h3", { text: "Linked-note context" });

    new Setting(containerEl)
      .setName("Max chars — depth 1 notes")
      .setDesc("Characters included from each directly-linked note. Set to 0 for the full file.")
      .addText((t) =>
        t.setPlaceholder("0 (full file)")
          .setValue(String(this.plugin.settings.maxCharsDepth1))
          .onChange(async (v) => {
            const n = parseInt(v, 10);
            if (!isNaN(n) && n >= 0) { this.plugin.settings.maxCharsDepth1 = n; await this.plugin.saveSettings(); }
          })
      );

    new Setting(containerEl)
      .setName("Max chars — depth 2+ notes")
      .setDesc("Characters included from each note reached via an intermediate hop. Recommended: 500–2000.")
      .addText((t) =>
        t.setPlaceholder("1000")
          .setValue(String(this.plugin.settings.maxCharsDepth2Plus))
          .onChange(async (v) => {
            const n = parseInt(v, 10);
            if (!isNaN(n) && n > 0) { this.plugin.settings.maxCharsDepth2Plus = n; await this.plugin.saveSettings(); }
          })
      );

    new Setting(containerEl)
      .setName("Max files — depth 1")
      .setDesc("Maximum number of directly-linked notes to include in context.")
      .addText((t) =>
        t.setPlaceholder("10")
          .setValue(String(this.plugin.settings.maxFilesDepth1))
          .onChange(async (v) => {
            const n = parseInt(v, 10);
            if (!isNaN(n) && n > 0) { this.plugin.settings.maxFilesDepth1 = n; await this.plugin.saveSettings(); }
          })
      );

    new Setting(containerEl)
      .setName("Max files — depth 2+")
      .setDesc("Maximum number of indirect (depth 2+) notes to include in context.")
      .addText((t) =>
        t.setPlaceholder("6")
          .setValue(String(this.plugin.settings.maxFilesDepth2Plus))
          .onChange(async (v) => {
            const n = parseInt(v, 10);
            if (!isNaN(n) && n > 0) { this.plugin.settings.maxFilesDepth2Plus = n; await this.plugin.saveSettings(); }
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
