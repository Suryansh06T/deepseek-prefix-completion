/**
 * DeepSeek Prefix Completion Plugin for Obsidian
 *
 * Hybrid Context Engine:
 * Restores Native Obsidian N1/N2 Topological Traversal for Maximum Style Context.
 * Offloads dense Vector Math to local Python FastAPI Daemon.
 * Optimized for Prefix Caching via strict deterministic payloads.
 *
 * v2 — Degree-2 Promotion:
 * When total degree-1 neighbours < D1_THRESHOLD (5), the topologically closest
 * degree-2 nodes (ranked by shared-edge count with N₁) are promoted to full
 * text context instead of remaining as structural skeletons.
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

import { HarnessEngine } from "./harness";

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

  // Model selection
  completionModel: string;

  // Thinking Mode
  thinkingModel: string;
  thinkingMaxTokens: number;
  thinkingReasoningEffort: "high" | "max";
  enableAgenticTools: boolean;
  maxToolRounds: number;
  thinkingMaxCharsPerFullNote: number;
  thinkingMaxOutgoingDegree1Notes: number;

  // Harness Mode
  harnessModel: string;
  harnessMaxTokens: number;
  harnessResearchCharBudget: number;
  harnessSearchTopK: number;
  harnessReadPreviewChars: number;
  harnessEnableSemantic: boolean;
  harnessMaxToolRounds: number;
}

const DEFAULT_SETTINGS: DeepSeekSettings = {
  apiKey: "",
  maxTokens: 300,
  prefixTailChars: 400,
  temperature: 0.1,
  systemPrompt:
    "You are an expert writing assistant in Obsidian. Continue the note exactly from the end. NEVER repeat existing text. Use the provided JSON knowledge graph to weave in concepts and [[wikilinks]] seamlessly. Match the academic, rigorous style. Always use `$$` for block equations and `$` for inline math.",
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

  completionModel: "deepseek-chat",
  thinkingModel: "deepseek-v4-flash",
  thinkingMaxTokens: 400,
  thinkingReasoningEffort: "high",
  enableAgenticTools: true,
  maxToolRounds: 5,
  thinkingMaxCharsPerFullNote: 8000,
  thinkingMaxOutgoingDegree1Notes: 50,

  harnessModel: "deepseek-v4-flash",
  harnessMaxTokens: 3000,
  harnessResearchCharBudget: 40000,
  harnessSearchTopK: 10,
  harnessReadPreviewChars: 2500,
  harnessEnableSemantic: true,
  harnessMaxToolRounds: 10,
};

// ─────────────────────────────────────────────
// Tool Definitions (Agentic Thinking Mode)
// ─────────────────────────────────────────────

interface AccumulatedToolCall {
  index: number;
  id: string;
  type: string;
  functionName: string;
  arguments: string;
}

const LINKED_NOTE_TOOLS = [
  {
    type: "function",
    function: {
      name: "list_linked_files",
      description:
        "List markdown files linked from or to a vault note. Returns filenames with their paths.",
      parameters: {
        type: "object",
        properties: {
          path: {
            type: "string",
            description:
              "Vault path of the note (e.g. 'folder/note.md').",
          },
          degree: {
            type: "integer",
            enum: [1, 2, 3],
            description:
              "Link distance: 1 = directly linked, 2 = linked from linked notes, 3 = three hops.",
          },
          direction: {
            type: "string",
            enum: ["incoming", "outgoing", "both"],
            description:
              "Which link direction to follow.",
          },
        },
        required: ["path", "degree", "direction"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "read_file",
      description:
        "Read the content of a vault markdown file. Content is capped at 3000 characters.",
      parameters: {
        type: "object",
        properties: {
          path: {
            type: "string",
            description: "Vault path of the file to read.",
          },
        },
        required: ["path"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "get_link_graph",
      description:
        "Get the incoming/outgoing link metadata (degree, link counts) for a note at a given traversal depth. Lighter than reading full files.",
      parameters: {
        type: "object",
        properties: {
          path: {
            type: "string",
            description: "Vault path of the note.",
          },
          degree: {
            type: "integer",
            enum: [1, 2, 3],
            description: "Depth of link traversal.",
          },
        },
        required: ["path", "degree"],
        additionalProperties: false,
      },
    },
  },
];

// read_file tool gains paging params for harness mode.
const HARNESS_READ_FILE_TOOL = {
  type: "function",
  function: {
    name: "read_file",
    description:
      "Read a vault markdown file. Preview-first: by default returns headings + the first chunk of content. Page deeper with offset for long notes. Response includes total_chars, next_offset, budget usage, and remaining research budget.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Vault path of the file to read." },
        offset: {
          type: "integer",
          description: "Character offset to start reading from (default 0).",
        },
        chars: {
          type: "integer",
          description:
            "Number of characters to read (default is the preview chunk size).",
        },
      },
      required: ["path"],
      additionalProperties: false,
    },
  },
};

// Retrieval protocol injected into the harness research system prompt.
const RETRIEVAL_PROTOCOL = `\n\n## Vault Retrieval Protocol
You have access to whole-vault retrieval tools. Follow this protocol to gather the best context efficiently:
1. SEARCH FIRST — never guess note paths. Use search_notes (and semantic_search when useful) to find candidate notes.
2. PREVIEW BEFORE READING — read_file returns headings + a first chunk by default. Only page deeper (offset) if the preview is relevant.
3. RESPECT THE BUDGET — every read_file call reports budgetUsed / budgetRemaining. Stop reading once you have enough; do not exhaust the budget on peripheral notes.
4. PREFER DENSE NOTES — prefer short, on-topic notes over long tangential ones.
5. DEDUP — notes already shown in <degree_1_*> / <semantic_bridges> context are excluded from search results automatically. Do not request them again.`;

// Harness tools: on-demand vault retrieval (search/rank/preview/paged read).
// read_file is swapped for the paged variant; list/get_link_graph are kept.
const HARNESS_TOOLS = [
  HARNESS_READ_FILE_TOOL,
  ...LINKED_NOTE_TOOLS.filter(
    (t: any) => t.function.name !== "read_file"
  ),
  {
    type: "function",
    function: {
      name: "search_notes",
      description:
        "Search the whole vault for notes matching a query. Ranked by relevance (title, alias, tag, content, and semantic similarity when the vector daemon is online). Returns candidates with scores and snippets so you can pick which to read. Excludes notes already provided in the context.",
      parameters: {
        type: "object",
        properties: {
          query: {
            type: "string",
            description: "Free-text search query (also works with #tag).",
          },
          mode: {
            type: "string",
            enum: ["auto", "title", "content", "tag", "semantic"],
            description:
              "auto fuses title/alias/tag/content/semantic. title restricts to note titles+aliases, content to full-text, tag to tags, semantic to vector similarity.",
          },
          limit: {
            type: "integer",
            description: "Max candidates to return (default 10).",
          },
        },
        required: ["query"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "semantic_search",
      description:
        "Vector-similarity search over the whole vault for a query string (requires the local Python daemon's /search_text endpoint).",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "Query text to embed." },
          top_k: {
            type: "integer",
            description: "Number of results (default 5).",
          },
        },
        required: ["query"],
        additionalProperties: false,
      },
    },
  },
];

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
      attr: {
        style:
          "color: var(--text-error); margin-bottom: 8px; font-weight: normal;",
      },
    });
    const subtitle = contentEl.createEl("p", { cls: "setting-item-description" });
    subtitle.innerHTML = `The model returned an empty completion. Finish reason: <code style="color: var(--text-warning); font-weight: normal;">${this.finishReason}</code>`;

    const codeBlockWrapper = contentEl.createEl("div");
    codeBlockWrapper.style.cssText = "position: relative; margin: 16px 0;";
    const pre = codeBlockWrapper.createEl("pre");
    pre.style.cssText =
      "background: var(--background-primary-alt); padding: 16px; border-radius: 8px; border: 1px solid var(--background-modifier-border); overflow: auto; max-height: 250px; font-family: var(--font-monospace); font-size: 12px; white-space: pre-wrap; word-break: break-all; font-weight: normal;";

    let formattedResponse = this.rawText;
    try {
      formattedResponse = JSON.stringify(JSON.parse(this.rawText), null, 2);
    } catch (e) {}
    pre.textContent = formattedResponse;

    const actions = contentEl.createEl("div", { cls: "setting-item-control" });
    actions.style.marginTop = "24px";
    actions.style.justifyContent = "flex-end";
    const closeBtn = actions.createEl("button", {
      text: "Dismiss",
      cls: "mod-cta",
    });
    closeBtn.style.fontWeight = "normal";
    closeBtn.onclick = () => this.close();
  }

  onClose() {
    this.contentEl.empty();
  }
}

// ─────────────────────────────────────────────
// Context Debug Info
// ─────────────────────────────────────────────

interface ContextNoteInfo {
  path: string;
  basename: string;
  source:
    | "topology-degree-1-incoming"
    | "topology-degree-1-outgoing"
    | "topology-degree-2"
    | "semantic-full"
    | "semantic-chunk"
    | "buffer";
  proximityScore?: number;
  charsTaken: number;
  totalChars: number;
  snippet: string;
  truncated: boolean;
  edgeMetadataIncluded: boolean;
}

interface ContextDebugInfo {
  timestamp: string;
  mode: "normal" | "thinking" | "harness";
  currentFile: string;
  docTotal: number;
  bodyChars: number;
  tailChars: number;
  trailingSpaceChars: number;
  payloadChars: number;
  sectionChars: {
    degree1Incoming: number;
    degree1Outgoing: number;
    degree2Metadata: number;
    semanticBridges: number;
    buffer: number;
  };
  contextNotes: ContextNoteInfo[];
  scStatus: string;
  workerTimeMs: number;
  settings: { key: string; value: string }[];
  harness?: {
    budgetLimit: number;
    budgetUsed: number;
    budgetRemaining: number;
    toolRounds: number;
    toolCalls: number;
    semanticStatus: string;
    indexStatus: string;
    searches: { query: string; mode: string; hits: number; tookMs: number; semantic: boolean }[];
    reads: { path: string; offset: number; chars: number; total: number }[];
  };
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
    const header = contentEl.createEl("h3", {
      text: "DeepSeek — Hybrid Context Debug",
    });
    header.style.fontWeight = "normal";

    const approxTokens = Math.round(info.payloadChars / 4);
    const d1InCount = info.contextNotes.filter(
      (n) => n.source === "topology-degree-1-incoming"
    ).length;
    const d1OutCount = info.contextNotes.filter(
      (n) => n.source === "topology-degree-1-outgoing"
    ).length;
    const d2Count = info.contextNotes.filter(
      (n) => n.source === "topology-degree-2"
    ).length;
    const semCount = info.contextNotes.filter((n) =>
      n.source.startsWith("semantic")
    ).length;
    const bufCount = info.contextNotes.filter(
      (n) => n.source === "buffer"
    ).length;

    const infoGrid = contentEl.createEl("div");
    infoGrid.style.cssText =
      "display: grid; grid-template-columns: 1fr 1fr; gap: 12px; margin-bottom: 16px; font-size: 13px; font-weight: normal;";
    infoGrid.createEl("div").innerHTML = `<span style="color:var(--text-muted)">Mode:</span> <code>${info.mode}</code>`;
    infoGrid.createEl("div").innerHTML = `<span style="color:var(--text-muted)">File:</span> ${info.currentFile}`;
    infoGrid.createEl("div").innerHTML = `<span style="color:var(--text-muted)">Vector Math:</span> ${info.scStatus} <span style="color:var(--color-purple); font-family:var(--font-monospace)">(${info.workerTimeMs.toFixed(1)}ms)</span>`;
    infoGrid.createEl("div").innerHTML = `<span style="color:var(--text-muted)">Payload Size:</span> ${info.payloadChars} chars <span style="color:var(--text-muted)">(~${approxTokens} tokens)</span>`;
    infoGrid.createEl("div").innerHTML = `<span style="color:var(--text-muted)">Doc split:</span> ${info.bodyChars} body + ${info.tailChars} tail + ${info.trailingSpaceChars} ws`;
    infoGrid.createEl("div").innerHTML = `<span style="color:var(--text-muted)">Nodes:</span> ${d1InCount} in, ${d1OutCount} out, ${d2Count} N₂, ${semCount} sem, ${bufCount} buf`;

    // ── Section char breakdown ─────────────────────────────
    const sec = info.sectionChars;
    const sectionBar = contentEl.createEl("div");
    sectionBar.style.cssText =
      "display:flex; align-items:center; gap:12px; font-size:11px; color:var(--text-muted); margin-bottom:18px; font-family:var(--font-monospace); font-weight: normal;";
    const total = Math.max(
      1,
      sec.degree1Incoming + sec.degree1Outgoing + sec.degree2Metadata + sec.semanticBridges + sec.buffer
    );
    const parts: [string, string, number][] = [
      ["N₁in", "#8ab4f8", sec.degree1Incoming],
      ["N₁out", "#81c995", sec.degree1Outgoing],
      ["N₂", "#f28b82", sec.degree2Metadata],
      ["Sem", "#fca311", sec.semanticBridges],
      ["Buf", "#4fc3f7", sec.buffer],
    ];
    const bar = sectionBar.createEl("div");
    bar.style.cssText = "flex:1; display:flex; height:8px; border-radius:4px; overflow:hidden; background:var(--background-modifier-border);";
    for (const [label, color, chars] of parts) {
      const seg = bar.createEl("div");
      seg.style.cssText = `background:${color}; width:${(chars / total) * 100}%;`;
      seg.title = `${label}: ${chars}`;
    }
    sectionBar.createEl("span").textContent = parts
      .map(([l, , c]) => `${l} ${c}`)
      .join(" · ");

    // ── Harness stats (when present) ───────────────────────
    if (info.harness) {
      const h = info.harness;
      const harBox = contentEl.createEl("div");
      harBox.style.cssText =
        "border:1px solid var(--background-modifier-border); border-radius:8px; padding:12px 14px; margin-bottom:16px; background:var(--background-primary-alt);";
      const harHead = harBox.createEl("div");
      harHead.style.cssText = "font-size:12px; font-weight:600; margin-bottom:8px; color:var(--color-cyan);";
      harHead.textContent = "Harness (agentic retrieval)";

      const harGrid = harBox.createEl("div");
      harGrid.style.cssText =
        "display:grid; grid-template-columns: 1fr 1fr 1fr; gap:8px 16px; font-size:12px; margin-bottom:10px; font-weight: normal;";
      const pct = h.budgetLimit > 0 ? Math.round((h.budgetUsed / h.budgetLimit) * 100) : 0;
      harGrid.createEl("div").innerHTML = `<span style="color:var(--text-muted)">Budget:</span> ${h.budgetUsed} / ${h.budgetLimit} (<b>${pct}%</b>, ${h.budgetRemaining} left)`;
      harGrid.createEl("div").innerHTML = `<span style="color:var(--text-muted)">Rounds:</span> ${h.toolRounds} · <span style="color:var(--text-muted)">Calls:</span> ${h.toolCalls}`;
      harGrid.createEl("div").innerHTML = `<span style="color:var(--text-muted)">Semantic:</span> ${h.semanticStatus} · <span style="color:var(--text-muted)">Index:</span> ${h.indexStatus}`;

      if (h.searches.length > 0) {
        const sHead = harBox.createEl("div");
        sHead.style.cssText = "font-size:11px; color:var(--text-muted); margin:6px 0 4px;";
        sHead.textContent = "Searches";
        for (const s of h.searches) {
          const row = harBox.createEl("div");
          row.style.cssText = "font-size:12px; font-family:var(--font-monospace); padding:1px 0; font-weight: normal;";
          row.textContent = `↳ "${s.query}" [${s.mode}]${s.semantic ? " +sem" : ""} → ${s.hits} hits (${s.tookMs.toFixed(0)}ms)`;
        }
      }
      if (h.reads.length > 0) {
        const rHead = harBox.createEl("div");
        rHead.style.cssText = "font-size:11px; color:var(--text-muted); margin:6px 0 4px;";
        rHead.textContent = "Reads";
        for (const r of h.reads) {
          const row = harBox.createEl("div");
          row.style.cssText = "font-size:12px; font-family:var(--font-monospace); padding:1px 0; font-weight: normal;";
          row.textContent = `↳ ${r.path} @${r.offset}+${r.chars} (of ${r.total})`;
        }
      }
    }

    // ── Benign settings / parameters ───────────────────────
    const settingsHead = contentEl.createEl("div");
    settingsHead.style.cssText = "font-size:12px; font-weight:600; margin:4px 0 8px; color:var(--text-normal);";
    settingsHead.textContent = "Parameters";
    const settingsGrid = contentEl.createEl("div");
    settingsGrid.style.cssText =
      "display:grid; grid-template-columns: 1fr 1fr; gap:3px 18px; font-size:12px; margin-bottom:20px; font-weight: normal;";
    for (const s of info.settings) {
      const row = settingsGrid.createEl("div");
      row.style.cssText = "display:flex; justify-content:space-between; gap:8px; border-bottom:1px dashed var(--background-modifier-border); padding:2px 0;";
      row.createEl("span", { text: s.key, cls: "setting-item-description" });
      row.createEl("span", {
        text: s.value,
        cls: "setting-item-description",
        attr: { style: "font-family:var(--font-monospace); color:var(--text-muted); text-align:right;" },
      });
    }

    const noteTable = contentEl.createEl("table");
    noteTable.style.cssText =
      "width:100%; border-collapse:collapse; margin-top:10px;";
    const hrow = noteTable.createEl("tr");
    ["Note", "Source", "Footprint", "P(v)"].forEach((h) => {
      const th = hrow.createEl("th", { text: h });
      th.style.cssText =
        "text-align:left; padding:8px 6px; border-bottom:1px solid var(--background-modifier-border); font-size:11px; color:var(--text-muted); font-weight:normal;";
    });

    for (const n of info.contextNotes) {
      const row = noteTable.createEl("tr");
      let reasonText: string = n.source;
      let badgeColor = "#ffffff";
      let badgeBg = "rgba(255,255,255,0.1)";

      if (n.source === "topology-degree-1-incoming") {
        reasonText = "N₁ (in)";
        badgeColor = "#8ab4f8";
        badgeBg = "rgba(138, 180, 248, 0.15)";
      } else if (n.source === "topology-degree-1-outgoing") {
        reasonText = "N₁ (out)";
        badgeColor = "#81c995";
        badgeBg = "rgba(129, 201, 149, 0.15)";
      } else if (n.source === "topology-degree-2") {
        // Promoted N₂ nodes get a distinct visual treatment
        reasonText = "N₂→promoted";
        badgeColor = "#f28b82";
        badgeBg = "rgba(242, 139, 130, 0.15)";
      } else if (n.source === "semantic-full") {
        reasonText = "Sₖ (full)";
        badgeColor = "#fca311";
        badgeBg = "rgba(252, 163, 17, 0.2)";
      } else if (n.source === "semantic-chunk") {
        reasonText = "Sₖ (chunk)";
        badgeColor = "#fca311";
        badgeBg = "rgba(252, 163, 17, 0.1)";
      } else if (n.source === "buffer") {
        reasonText = "N_B (buf)";
        badgeColor = "#4fc3f7";
        badgeBg = "rgba(79, 195, 247, 0.15)";
      }

      const fractionText = `${n.charsTaken} / ${n.totalChars} ${
        n.truncated ? "(Trunc)" : "(Full)"
      }`;
      const cells = [
        n.basename,
        reasonText,
        fractionText,
        n.proximityScore !== undefined ? n.proximityScore.toFixed(3) : "—",
      ];

      cells.forEach((text, i) => {
        const td = row.createEl("td");
        td.style.cssText =
          "padding:6px; font-size:12px; border-bottom:1px solid var(--background-modifier-border-hover); font-weight: normal;";
        if (i === 1) {
          const badge = td.createEl("span", { text });
          badge.style.cssText = `color: ${badgeColor}; background: ${badgeBg}; padding: 4px 8px; border-radius: 4px; font-size: 11px;`;
        } else {
          td.textContent = text;
        }
      });
    }
    contentEl.appendChild(noteTable);
  }

  onClose() {
    this.contentEl.empty();
  }
}

// ─────────────────────────────────────────────
// CodeMirror 6 — Ghost Text State
// ─────────────────────────────────────────────

interface GhostPayload {
  text: string;
  anchorPos: number;
}
const effectSetGhost = StateEffect.define<GhostPayload>();
const effectClearGhost = StateEffect.define<void>();

const ghostStateField = StateField.define<GhostPayload | null>({
  create: () => null,
  update(value, tr: Transaction): GhostPayload | null {
    for (const effect of tr.effects) {
      if (effect.is(effectSetGhost)) return effect.value;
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
  constructor(readonly text: string) {
    super();
  }
  toDOM(): HTMLElement {
    const el = document.createElement("span");
    el.className = "dsc-ghost-text";
    el.textContent = this.text;
    return el;
  }
  ignoreEvent(): boolean {
    return true;
  }
}

const ghostDecorationField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(_, tr: Transaction): DecorationSet {
    const state = tr.state.field(ghostStateField);
    if (!state || !state.text) return Decoration.none;
    return Decoration.set([
      Decoration.widget({
        widget: new GhostWidget(state.text),
        side: 1,
      }).range(state.anchorPos),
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
          try {
            ghost = view.state.field(ghostStateField);
          } catch {
            return false;
          }
          if (!ghost || !ghost.text) return false;
          plugin.acceptNextSentence(view);
          return true;
        },
      },
      {
        key: "Escape",
        run(view: EditorView): boolean {
          if (plugin.busy) {
            plugin.abortStream();
            return true;
          }
          let ghost: GhostPayload | null = null;
          try {
            ghost = view.state.field(ghostStateField);
          } catch {
            return false;
          }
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

  getViewType() {
    return VIEW_TYPE_SEMANTIC_SEARCH;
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
        this.debounceTimer = setTimeout(() => this.updateView(), 400);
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
    const container = this.contentEl;
    container.empty();
    container.createEl("h4", { text: "Semantic Connections", cls: "sc-header" });

    if (!this.currentFile || this.currentFile.extension !== "md") {
      container.createEl("p", {
        text: "Open an atomic note to view neighbors.",
        cls: "sc-muted",
      });
      return;
    }

    const listContainer = container.createEl("div", { cls: "sc-list" });
    listContainer.createEl("div", {
      text: `Searching latent space...`,
      cls: "sc-muted sc-loading",
    });
    await this.fetchAndRender(listContainer);
  }

  async fetchAndRender(listContainer: HTMLElement) {
    if (!this.currentFile) return;
    try {
      const res = await fetchWithTimeout(
        `http://127.0.0.1:${this.plugin.settings.backendPort}/search?path=${encodeURIComponent(
          this.currentFile.path
        )}&top_k=${this.plugin.settings.sidebarResultsLimit}`
      );
      if (!res.ok) throw new Error("Backend unavailable");
      const results: any[] = await res.json();
      listContainer.empty();

      if (!Array.isArray(results) || results.length === 0) {
        listContainer.createEl("p", {
          text: "No geometric neighbors found.",
          cls: "sc-muted",
        });
        return;
      }

      for (const r of results) {
        const destFile = this.app.vault.getAbstractFileByPath(r.path);
        if (destFile instanceof TFile) {
          const item = listContainer.createEl("div", { cls: "sc-item" });
          const titleRow = item.createEl("div", { cls: "sc-item-title-row" });
          titleRow.createEl("span", {
            text: destFile.basename,
            cls: "sc-item-title",
          });
          if (this.plugin.settings.showSimilarityScore)
            titleRow.createEl("span", {
              text: (r.score * 100).toFixed(1) + "%",
              cls: "sc-item-score",
            });
          const dirPath =
            destFile.parent?.path === "/" ? "Root" : destFile.parent?.path;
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
    errorBox.createEl("div", {
      text: `Cannot reach Python daemon on port ${this.plugin.settings.backendPort}.`,
    });
    this.retryInterval = setInterval(async () => {
      try {
        const ping = await fetch(
          `http://127.0.0.1:${
            this.plugin.settings.backendPort
          }/search?path=${encodeURIComponent(this.currentFile!.path)}&top_k=1`
        );
        if (ping.ok) {
          this.clearRetryLoop();
          this.updateView();
        }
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

interface DeepSeekMessage {
  role: "user" | "assistant" | "system" | "tool";
  content: string;
  prefix?: boolean;
  tool_calls?: any[];
  reasoning_content?: string;
  tool_call_id?: string;
}

async function callDeepSeekPrefixCompletionStream(
  apiKey: string,
  messages: DeepSeekMessage[],
  maxTokens: number,
  temperature: number,
  signal: AbortSignal,
  onChunk: (text: string) => void,
  options?: {
    model?: string;
    reasoningEffort?: "high" | "max";
  }
) {
  const payload: Record<string, any> = {
    model: options?.model ?? "deepseek-chat",
    messages,
    max_tokens: maxTokens,
    temperature,
    stream: true,
    stream_options: { include_usage: true },
  };
  if (options?.reasoningEffort) {
    payload.reasoning_effort = options.reasoningEffort;
    payload.extra_body = { thinking: { type: "enabled" } };
  }

  const res = await fetch("https://api.deepseek.com/beta/chat/completions", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify(payload),
    signal,
  });

  if (!res.ok) throw new Error(`DeepSeek API ${res.status}: ${await res.text()}`);

  const reader = res.body?.getReader();
  const decoder = new TextDecoder("utf-8");
  if (!reader) throw new Error("No readable stream available.");

  let fullContent = "";
  let reasoningContent = "";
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
            const delta = parsed.choices[0].delta || {};
            if (delta.content) {
              fullContent += delta.content;
              onChunk(fullContent);
            }
            if (delta.reasoning_content) {
              reasoningContent += delta.reasoning_content;
            }
            if (parsed.choices[0].finish_reason)
              finishReason = parsed.choices[0].finish_reason;
          }
          if (parsed.usage) {
            promptTokens = parsed.usage.prompt_tokens;
            completionTokens = parsed.usage.completion_tokens;
          }
        } catch (e) {}
      }
    }
  }

  return {
    content: fullContent,
    reasoningContent,
    finishReason,
    rawResponse: `Tokens: ${promptTokens} Prompt / ${completionTokens} Completion (reasoning ~${Math.round(reasoningContent.length / 4)} est.)`,
    promptTokens,
    completionTokens,
  };
}

// ── Streaming Engine with Tool Call support ─────────────────────

interface ToolCallResult {
  content: string;
  toolCalls: AccumulatedToolCall[];
  finishReason: string;
  rawResponse: string;
  reasoningContent: string;
}

async function callDeepSeekWithToolsStream(
  apiKey: string,
  messages: DeepSeekMessage[],
  tools: any[],
  maxTokens: number,
  signal: AbortSignal,
  onChunk?: (text: string) => void,
  options?: {
    model?: string;
    reasoningEffort?: "high" | "max";
  }
): Promise<ToolCallResult> {
  const payload: Record<string, any> = {
    model: options?.model ?? "deepseek-chat",
    messages,
    max_tokens: maxTokens,
    tools,
    stream: true,
    stream_options: { include_usage: true },
  };
  if (options?.reasoningEffort) {
    payload.reasoning_effort = options.reasoningEffort;
    payload.extra_body = { thinking: { type: "enabled" } };
  }

  const res = await fetch("https://api.deepseek.com/beta/chat/completions", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify(payload),
    signal,
  });

  if (!res.ok) throw new Error(`DeepSeek API ${res.status}: ${await res.text()}`);

  const reader = res.body?.getReader();
  const decoder = new TextDecoder("utf-8");
  if (!reader) throw new Error("No readable stream available.");

  let fullContent = "";
  let reasoningContent = "";
  let buffer = "";
  let finishReason = "unknown";
  let promptTokens = 0;
  let completionTokens = 0;
  const toolCallMap = new Map<number, AccumulatedToolCall>();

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
            const delta = parsed.choices[0].delta || {};
            if (delta.content) {
              fullContent += delta.content;
              if (onChunk) onChunk(fullContent);
            }
            if (delta.reasoning_content) {
              reasoningContent += delta.reasoning_content;
            }
            if (delta.tool_calls) {
              for (const tc of delta.tool_calls) {
                let existing = toolCallMap.get(tc.index);
                if (!existing) {
                  existing = {
                    index: tc.index,
                    id: tc.id || "",
                    type: tc.type || "function",
                    functionName: "",
                    arguments: "",
                  };
                  toolCallMap.set(tc.index, existing);
                }
                if (tc.id) existing.id = tc.id;
                if (tc.function?.name) existing.functionName = tc.function.name;
                if (tc.function?.arguments) existing.arguments += tc.function.arguments;
              }
            }
            if (parsed.choices[0].finish_reason)
              finishReason = parsed.choices[0].finish_reason;
          }
          if (parsed.usage) {
            promptTokens = parsed.usage.prompt_tokens;
            completionTokens = parsed.usage.completion_tokens;
          }
        } catch (e) {}
      }
    }
  }

  const toolCalls = [...toolCallMap.values()].filter((tc) => tc.id);

  return {
    content: fullContent,
    toolCalls,
    finishReason,
    rawResponse: `Tokens: ${promptTokens} Prompt / ${completionTokens} Completion`,
    reasoningContent,
  };
}

async function fetchWithTimeout(url: string, timeoutMs = 4000): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: controller.signal });
    return res;
  } finally {
    clearTimeout(timer);
  }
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
  private sentences: string[] = [];
  private sentenceIdx = 0;
  busy = false;
  private lastContextDebug: ContextDebugInfo | null = null;
  private statusBarEl!: HTMLElement;
  private statusClearTimer: ReturnType<typeof setTimeout> | null = null;
  private abortController: AbortController | null = null;

  async onload() {
    await this.loadSettings();
    this.statusBarEl = this.addStatusBarItem();
    this.statusBarEl.addClass("dsc-status");

    this.registerEditorExtension([
      ghostStateField,
      ghostDecorationField,
      buildKeymap(this),
    ]);
    this.registerView(
      VIEW_TYPE_SEMANTIC_SEARCH,
      (leaf) => new SemanticSearchView(leaf, this)
    );
    this.addRibbonIcon("git-merge", "Open Semantic Connections", () => {
      this.activateView();
    });

    this.addCommand({
      id: "deepseek-open-semantic-connections",
      name: "Open Semantic Connections sidebar",
      callback: () => {
        this.activateView();
      },
    });

    this.addCommand({
      id: "deepseek-trigger-completion",
      name: "Trigger DeepSeek prefix completion",
      hotkeys: [{ modifiers: ["Alt"], key: " " }],
      editorCallback: (editor: Editor, view: MarkdownView) => {
        this.triggerCompletion(editor, view, "normal");
      },
    });

    this.addCommand({
      id: "deepseek-trigger-thinking-completion",
      name: "Trigger DeepSeek thinking completion",
      hotkeys: [{ modifiers: ["Alt", "Shift"], key: " " }],
      editorCallback: (editor: Editor, view: MarkdownView) => {
        this.triggerCompletion(editor, view, "thinking");
      },
    });

    this.addCommand({
      id: "deepseek-trigger-harness-completion",
      name: "Trigger DeepSeek harness completion (agentic retrieval)",
      hotkeys: [{ modifiers: ["Alt", "Shift"], key: "h" }],
      editorCallback: (editor: Editor, view: MarkdownView) => {
        this.triggerCompletion(editor, view, "harness");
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
    this.app.workspace.detachLeavesOfType(VIEW_TYPE_SEMANTIC_SEARCH);
  }

  async activateView() {
    await this.app.workspace.ensureSideLeaf(VIEW_TYPE_SEMANTIC_SEARCH, "right", {
      active: true,
      reveal: true,
    });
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
    if (this.abortController) {
      this.abortController.abort();
      this.abortController = null;
      this.busy = false;
      this.setStatus("Stream aborted.", 3000);
    }
  }

  acceptNextSentence(view: EditorView): void {
    if (this.busy) {
      this.setStatus("Model is streaming...", 2000);
      return;
    }
    if (this.sentenceIdx >= this.sentences.length) {
      this.clearGhost(view);
      return;
    }

    const sentence = this.sentences[this.sentenceIdx++];
    const pos = view.state.selection.main.head;
    const remaining = this.sentences.slice(this.sentenceIdx).join("");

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

    if (remaining)
      this.setStatus(`${this.sentences.length - this.sentenceIdx} left — Tab / Esc`);
    else {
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
    this.sentences = [];
    this.sentenceIdx = 0;
  }

  // ── Context Builders ──────────────────────────────────────────

  private getBufferContext(
    currentFile: TFile,
    debugNotes: ContextNoteInfo[]
  ): string {
    const dirPath = this.settings.bufferDirectory.replace(/\/$/, "");
    const folder = this.app.vault.getAbstractFileByPath(dirPath);
    if (!(folder instanceof TFolder)) return "";

    const bufferFiles = folder.children.filter(
      (f): f is TFile =>
        f instanceof TFile &&
        f.extension === "md" &&
        f.path !== currentFile.path
    );

    if (bufferFiles.length === 0) return "";

    // Ascending sort (oldest → newest) preserves KV cache hits at the start
    bufferFiles.sort((a, b) => a.stat.mtime - b.stat.mtime);

    let bufferString = "<working_buffer>\n";
    for (const file of bufferFiles) {
      const cache = this.app.metadataCache.getFileCache(file);
      const frontmatter = cache?.frontmatter;

      let aliasInfo = "";
      if (frontmatter) {
        const rawAliases = frontmatter.aliases || frontmatter.alias;
        if (rawAliases) {
          const aliasArray = Array.isArray(rawAliases)
            ? rawAliases
            : [rawAliases];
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
        edgeMetadataIncluded: false,
      });
    }
    bufferString += "</working_buffer>\n\n";
    return bufferString;
  }

  // ── Core Engine ───────────────────────────────────────────────

  async triggerCompletion(editor: Editor, view: MarkdownView, mode: "normal" | "thinking" | "harness" = "normal"): Promise<void> {
    if (this.busy) return;
    if (!this.settings.apiKey) {
      this.setStatus("Missing API Key", 5000);
      return;
    }

    const thinking = mode === "thinking";
    const harness = mode === "harness";
    const agentic = harness || thinking;
    const model = harness
      ? this.settings.harnessModel
      : thinking
      ? this.settings.thinkingModel
      : this.settings.completionModel;
    const maxTokens = harness
      ? this.settings.harnessMaxTokens
      : thinking
      ? this.settings.thinkingMaxTokens
      : this.settings.maxTokens;
    const reasoningEffort = agentic
      ? this.settings.thinkingReasoningEffort
      : undefined;
    const statusTag = harness ? " (harness)" : thinking ? " (thinking)" : "";
    const roundCap = harness
      ? this.settings.harnessMaxToolRounds
      : this.settings.maxToolRounds;

    const cmView = (editor as any).cm as EditorView;
    if (!cmView) return;

    this.clearGhost(cmView);
    this.busy = true;
    this.abortController = new AbortController();
    this.setStatus(`gathering hybrid context${statusTag}…`);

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
      const researchTail = rawTail;

      // OPTIMIZATION: Send the entire document up to the tail. No sliding window.
      const body =
        strippedDoc.slice(0, strippedDoc.length - rawTail.length) +
        trailingSpace;

      // Build Context (harness uses the higher thinking caps)
      const {
        degree1IncomingJson,
        degree1OutgoingJson,
        degree2MetadataJson,
        semanticBridgesJson,
        debugNotes,
        scStatus,
        workerTimeMs,
        includedPaths,
      } = await this.buildHybridContext(currentFile, agentic, harness);

      // Synchronous Buffer Context (skipped in lean harness mode)
      const bufferContextString = harness
        ? ""
        : this.getBufferContext(currentFile, debugNotes);

      const totalPayloadChars =
        degree1IncomingJson.length +
        degree1OutgoingJson.length +
        degree2MetadataJson.length +
        semanticBridgesJson.length +
        bufferContextString.length;

      // Harness engine (search / budget / paged reads / dedup)
      let harnessEngine: HarnessEngine | null = null;
      if (harness) {
        harnessEngine = new HarnessEngine(this.app, {
          budgetLimit: this.settings.harnessResearchCharBudget,
          previewChars: this.settings.harnessReadPreviewChars,
          backendPort: this.settings.backendPort,
          enableSemantic: this.settings.harnessEnableSemantic,
          onStatus: (t) => {
            if (t) this.setStatus(t);
          },
        });
        harnessEngine.reset(
          this.settings.harnessResearchCharBudget,
          includedPaths
        );
      }

      this.setStatus(`streaming from deepseek${statusTag}...`);

      let completion: string;

      // Phase 1: Agentic research (no prefix, with tools)
      let researchFindings: string | null | undefined;
      if (agentic && this.settings.enableAgenticTools) {
        const tools = harness ? HARNESS_TOOLS : LINKED_NOTE_TOOLS;
        const protocolAddendum = harness ? RETRIEVAL_PROTOCOL : "";
        researchFindings = await this.runAgenticResearch(
          body,
          researchTail,
          currentFile.basename,
          degree1IncomingJson,
          degree1OutgoingJson,
          degree2MetadataJson,
          semanticBridgesJson,
          bufferContextString,
          model,
          maxTokens,
          reasoningEffort,
          tools,
          protocolAddendum,
          harnessEngine ?? undefined,
          roundCap
        );
      }

      // Phase 2: Standard prefix completion (with research injected)
      this.setStatus(`generating completion${statusTag}...`);

      const messages = this.buildPrompt(
        body,
        tail,
        degree1IncomingJson,
        degree1OutgoingJson,
        degree2MetadataJson,
        semanticBridgesJson,
        currentFile.basename,
        bufferContextString,
        researchFindings ?? undefined
      );

      const result = await callDeepSeekPrefixCompletionStream(
        this.settings.apiKey,
        messages,
        maxTokens,
        this.settings.temperature,
        this.abortController.signal,
        (liveText: string) => {
          const cleanText = this.stripEchoedPrefix(liveText, tail);
          if (cleanText)
            cmView.dispatch({
              effects: effectSetGhost.of({ text: cleanText, anchorPos }),
            });
        },
        { model, ...(reasoningEffort ? { reasoningEffort } : {}) }
      );

      completion = result.content;
      if (
        agentic &&
        result.completionTokens > 0 &&
        completion.trim().length < 100
      ) {
        const pct = Math.round((result.completionTokens / maxTokens) * 100);
        if (pct > 70) {
          this.setStatus(
            `${harness ? "harness" : "thinking"} choked: ${pct}% budget used (${result.completionTokens}/${maxTokens}) — raise maxTokens`,
            12000
          );
        }
      }

      // Capture final debug info (includes harness stats + benign parameters)
      this.lastContextDebug = {
        timestamp: new Date().toLocaleTimeString(),
        mode,
        currentFile: currentFile.path,
        docTotal: fullDoc.length,
        bodyChars: body.length,
        tailChars: tail.length,
        trailingSpaceChars: trailingSpace.length,
        payloadChars: totalPayloadChars,
        sectionChars: {
          degree1Incoming: degree1IncomingJson.length,
          degree1Outgoing: degree1OutgoingJson.length,
          degree2Metadata: degree2MetadataJson.length,
          semanticBridges: semanticBridgesJson.length,
          buffer: bufferContextString.length,
        },
        contextNotes: debugNotes,
        scStatus,
        workerTimeMs,
        settings: this.buildDebugSettings(),
        harness: harnessEngine
          ? {
              budgetLimit: this.settings.harnessResearchCharBudget,
              budgetUsed: harnessEngine.stats.budgetUsed,
              budgetRemaining: harnessEngine.budgetRemaining(),
              toolRounds: harnessEngine.stats.toolRounds,
              toolCalls: harnessEngine.stats.toolCalls,
              semanticStatus: harnessEngine.stats.semanticStatus,
              indexStatus: harnessEngine.stats.indexStatus,
              searches: harnessEngine.stats.searches,
              reads: harnessEngine.stats.reads,
            }
          : undefined,
      };

      if (!completion.trim()) {
        this.setStatus("empty response — see diagnostic", 6000);
        new DiagnosticModal(
          this.app,
          "stop",
          "No content generated."
        ).open();
        return;
      }

      completion = this.stripEchoedPrefix(completion, tail);

      this.sentences = splitSentences(completion);
      this.sentenceIdx = 0;
      cmView.dispatch({
        effects: effectSetGhost.of({ text: completion, anchorPos }),
      });
      this.setStatus(`${this.sentences.length} sentences ready${statusTag} — Tab / Esc`);
    } catch (err: any) {
      if (err.name === "AbortError") {
        console.log("[DeepSeek] Stream aborted by user.");
      } else {
        this.setStatus(`error: ${err.message}`, 8000);
        console.error("[DeepSeek]", err);
      }
    } finally {
      this.busy = false;
      this.abortController = null;
    }
  }

  // Strip any prefix the model echoed back (full tail, then word suffixes)
  private stripEchoedPrefix(text: string, tail: string): string {
    let cleanText = text.replace(/\\\\(?=[a-zA-Z_\[\]{}])/g, "\\");
    if (tail && cleanText.startsWith(tail)) {
      return cleanText.slice(tail.length);
    }
    const words = tail.split(/\s+/);
    for (
      let i = words.length - 1;
      i >= 0 && words.slice(i).join(" ").length >= 20;
      i--
    ) {
      const suffix = words.slice(i).join(" ");
      if (cleanText.startsWith(suffix)) {
        return cleanText.slice(suffix.length).trimStart();
      }
    }
    return cleanText;
  }

  // Benign settings snapshot for the debug modal (secrets excluded)
  private buildDebugSettings(): { key: string; value: string }[] {
    const SKIP = new Set(["apiKey", "deepseekApiKey", "googleApiKeys"]);
    const s = this.settings as unknown as Record<string, unknown>;
    const out: { key: string; value: string }[] = [];
    for (const k of Object.keys(s).sort()) {
      if (SKIP.has(k)) continue;
      const v = s[k];
      if (v === undefined || v === null || v === "") continue;
      let str: string;
      if (typeof v === "boolean") str = v ? "true" : "false";
      else if (typeof v === "object") str = JSON.stringify(v);
      else str = String(v);
      if (str.length > 80) str = str.slice(0, 80) + "…";
      out.push({ key: k, value: str });
    }
    return out;
  }

  private extractTopologicalEdges(
    file: TFile
  ): { in_links: string[]; out_links: string[] } {
    const outLinks = new Set<string>();
    const inLinks = new Set<string>();

    const cache = this.app.metadataCache.getFileCache(file);
    const links = [
      ...(cache?.links ?? []),
      ...(cache?.embeds ?? []),
      ...((cache as any)?.frontmatterLinks ?? []),
    ];

    for (const link of links) {
      const linkPath = (link as any).link || (link as any).original;
      const dest = this.app.metadataCache.getFirstLinkpathDest(
        linkPath,
        file.path
      );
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

  private async buildHybridContext(startFile: TFile, thinking = false, lean = false): Promise<{
    degree1IncomingJson: string;
    degree1OutgoingJson: string;
    degree2MetadataJson: string;
    semanticBridgesJson: string;
    debugNotes: ContextNoteInfo[];
    scStatus: string;
    workerTimeMs: number;
    includedPaths: Set<string>;
  }> {
    const debugNotes: ContextNoteInfo[] = [];
    const includedPaths = new Set<string>([startFile.path]);

    const degree1Incoming: {
      title: string;
      content: string;
      is_truncated: boolean;
    }[] = [];
    const degree1Outgoing: {
      title: string;
      content: string;
      is_truncated: boolean;
    }[] = [];
    const degree2Metadata: {
      title: string;
      content_status: string;
      in_links: string[];
      out_links: string[];
    }[] = [];
    const semanticBridges: any[] = [];

    const noteCharCap = thinking ? this.settings.thinkingMaxCharsPerFullNote : this.settings.maxCharsPerFullNote;
    const outgoingCap = thinking ? this.settings.thinkingMaxOutgoingDegree1Notes : this.settings.maxOutgoingDegree1Notes;

    const n1Files_Incoming: TFile[] = [];
    const n1Files_Outgoing: TFile[] = [];
    const resolvedLinks = this.app.metadataCache.resolvedLinks;

    // ─────────────────────────────────────────────
    // 1a. Topology Phase (N₁) — INCOMING (All)
    // ─────────────────────────────────────────────
    const incomingN1: TFile[] = [];
    for (const [srcPath, targets] of Object.entries(resolvedLinks)) {
      if (targets[startFile.path]) {
        const f = this.app.vault.getAbstractFileByPath(srcPath);
        if (
          f instanceof TFile &&
          f.extension === "md" &&
          !includedPaths.has(f.path)
        ) {
          incomingN1.push(f);
          includedPaths.add(f.path);
        }
      }
    }

    for (const n of incomingN1) {
      const fullText = await this.app.vault.cachedRead(n);
      const snippet = fullText.slice(0, noteCharCap);
      const isTruncated = snippet.length < fullText.length;

      debugNotes.push({
        path: n.path,
        basename: n.basename,
        source: "topology-degree-1-incoming",
        charsTaken: snippet.length + n.basename.length,
        totalChars: n.stat.size,
        snippet,
        truncated: isTruncated,
        edgeMetadataIncluded: false,
      });
      degree1Incoming.push({
        title: n.basename,
        content: snippet,
        is_truncated: isTruncated,
      });
      n1Files_Incoming.push(n);
    }

    // ─────────────────────────────────────────────
    // 1b. Topology Phase (N₁) — OUTGOING (Alphabetical & Capped)
    // ─────────────────────────────────────────────
    const startCache = this.app.metadataCache.getFileCache(startFile);
    const outgoingN1: TFile[] = [];

    for (const link of [
      ...(startCache?.links ?? []),
      ...(startCache?.embeds ?? []),
    ]) {
      const dest = this.app.metadataCache.getFirstLinkpathDest(
        link.link,
        startFile.path
      );
      if (
        dest &&
        dest.extension === "md" &&
        !includedPaths.has(dest.path)
      ) {
        outgoingN1.push(dest);
        includedPaths.add(dest.path);
      }
    }

    for (const fLink of (startCache as any).frontmatterLinks ?? []) {
      const dest = this.app.metadataCache.getFirstLinkpathDest(
        fLink.link,
        startFile.path
      );
      if (
        dest instanceof TFile &&
        dest.extension === "md" &&
        !includedPaths.has(dest.path)
      ) {
        outgoingN1.push(dest);
        includedPaths.add(dest.path);
      }
    }

    // Sort alphabetically for determinism, then cap
    outgoingN1.sort((a, b) => a.basename.localeCompare(b.basename));
    const cappedOutgoing = outgoingN1.slice(
      0,
      outgoingCap
    );

    for (const n of cappedOutgoing) {
      const fullText = await this.app.vault.cachedRead(n);
      const snippet = fullText.slice(0, noteCharCap);
      const isTruncated = snippet.length < fullText.length;

      debugNotes.push({
        path: n.path,
        basename: n.basename,
        source: "topology-degree-1-outgoing",
        charsTaken: snippet.length + n.basename.length,
        totalChars: n.stat.size,
        snippet,
        truncated: isTruncated,
        edgeMetadataIncluded: false,
      });
      degree1Outgoing.push({
        title: n.basename,
        content: snippet,
        is_truncated: isTruncated,
      });
      n1Files_Outgoing.push(n);
    }

    // Lean mode (harness): stop after N₁ in/out — everything deeper is
    // retrieved on demand by the agent (search/read tools). This keeps the
    // static payload small ("best answer at least cost").
    if (lean) {
      return {
        degree1IncomingJson: JSON.stringify(degree1Incoming),
        degree1OutgoingJson: JSON.stringify(degree1Outgoing),
        degree2MetadataJson: "[]",
        semanticBridgesJson: "[]",
        debugNotes,
        scStatus: "lean (on-demand)",
        workerTimeMs: 0,
        includedPaths,
      };
    }

    // ─────────────────────────────────────────────────────────────
    // 1.5 — Degree-2 Promotion
    //
    // When the vault graph is sparse around the current note
    // (total N₁ < D1_THRESHOLD), the LLM receives almost no style
    // context. We fix this by:
    //   1. Collecting every N₂ candidate (neighbor-of-neighbor not
    //      already in N₁ or the current file).
    //   2. Scoring each candidate by how many N₁ nodes it shares an
    //      edge with (co-citation / bridge count).
    //   3. Promoting the top (D1_THRESHOLD − d1Count) candidates to
    //      full text, exactly like a genuine N₁ node.
    //
    // The promoted nodes are appended to degree_1_outgoing_full so
    // the LLM instruction ("emulate the prose style in degree_1")
    // applies to them automatically.
    // ─────────────────────────────────────────────────────────────

    const D1_THRESHOLD = 5;
    const d1TotalCount =
      n1Files_Incoming.length + n1Files_Outgoing.length;

    if (d1TotalCount < D1_THRESHOLD) {
      const slotsToFill = D1_THRESHOLD - d1TotalCount;

      // Map: candidate file path → number of shared edges with any N₁ node
      const proximityScore = new Map<string, number>();
      const allN1Files = [...n1Files_Incoming, ...n1Files_Outgoing];

      for (const n1File of allN1Files) {
        // Outgoing edges of this N₁ node → potential N₂ candidates
        const n1Cache = this.app.metadataCache.getFileCache(n1File);
        const outEdges = [
          ...(n1Cache?.links ?? []),
          ...(n1Cache?.embeds ?? []),
          ...((n1Cache as any).frontmatterLinks ?? []),
        ];

        for (const link of outEdges) {
          const dest = this.app.metadataCache.getFirstLinkpathDest(
            (link as any).link || (link as any).original,
            n1File.path
          );
          if (
            dest instanceof TFile &&
            dest.extension === "md" &&
            !includedPaths.has(dest.path)
          ) {
            proximityScore.set(
              dest.path,
              (proximityScore.get(dest.path) ?? 0) + 1
            );
          }
        }

        // Incoming edges into this N₁ node → potential N₂ candidates
        for (const [srcPath, targets] of Object.entries(resolvedLinks)) {
          if (targets[n1File.path]) {
            const f = this.app.vault.getAbstractFileByPath(srcPath);
            if (
              f instanceof TFile &&
              f.extension === "md" &&
              !includedPaths.has(f.path)
            ) {
              proximityScore.set(
                f.path,
                (proximityScore.get(f.path) ?? 0) + 1
              );
            }
          }
        }
      }

      // Sort by shared-edge count descending, take the top `slotsToFill`
      const promotedPaths = [...proximityScore.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, slotsToFill)
        .map(([path]) => path);

      for (const path of promotedPaths) {
        const f = this.app.vault.getAbstractFileByPath(path);
        if (!(f instanceof TFile)) continue;

        const fullText = await this.app.vault.cachedRead(f);
        const snippet = fullText.slice(0, noteCharCap);
        const isTruncated = snippet.length < fullText.length;
        const score = proximityScore.get(path) ?? 0;

        // Slot into degree_1_outgoing so the style instruction applies
        degree1Outgoing.push({
          title: f.basename,
          content: snippet,
          is_truncated: isTruncated,
        });

        debugNotes.push({
          path: f.path,
          basename: f.basename,
          source: "topology-degree-2",    // shown as "N₂→promoted" in debug modal
          proximityScore: score,
          charsTaken: snippet.length,
          totalChars: f.stat.size,
          snippet: snippet.slice(0, 120),
          truncated: isTruncated,
          edgeMetadataIncluded: false,
        });

        // Mark included so the N₂ metadata loop skips it
        includedPaths.add(path);
      }
    }

    // ─────────────────────────────────────────────
    // 2. Topology Phase (N₂) — Metadata Only
    //    (Skips any file already promoted above)
    // ─────────────────────────────────────────────
    const allN1 = [...n1Files_Incoming, ...n1Files_Outgoing];
    const degree2Candidates = new Set<TFile>();

    for (const n1File of allN1) {
      const n1Cache = this.app.metadataCache.getFileCache(n1File);
      for (const link of [
        ...(n1Cache?.links ?? []),
        ...(n1Cache?.embeds ?? []),
        ...((n1Cache as any).frontmatterLinks ?? []),
      ]) {
        const dest = this.app.metadataCache.getFirstLinkpathDest(
          (link as any).link || (link as any).original,
          n1File.path
        );
        if (
          dest instanceof TFile &&
          dest.extension === "md" &&
          !includedPaths.has(dest.path)
        ) {
          degree2Candidates.add(dest);
        }
      }

      for (const [srcPath, targets] of Object.entries(resolvedLinks)) {
        if (targets[n1File.path]) {
          const f = this.app.vault.getAbstractFileByPath(srcPath);
          if (
            f instanceof TFile &&
            f.extension === "md" &&
            !includedPaths.has(f.path)
          ) {
            degree2Candidates.add(f);
          }
        }
      }
    }

    let d2Count = 0;
    for (const f of degree2Candidates) {
      if (d2Count >= this.settings.maxDegree2Notes) break;
      const edges = this.extractTopologicalEdges(f);

      debugNotes.push({
        path: f.path,
        basename: f.basename,
        source: "topology-degree-2",
        charsTaken: f.basename.length + 50,
        totalChars: f.stat.size,
        snippet: `[metadata only] in:${edges.in_links.length} out:${edges.out_links.length}`,
        truncated: true,
        edgeMetadataIncluded: true,
      });
      degree2Metadata.push({
        title: f.basename,
        content_status: "metadata_only",
        in_links: edges.in_links,
        out_links: edges.out_links,
      });
      includedPaths.add(f.path);
      d2Count++;
    }

    // ─────────────────────────────────────────────
    // 3. Semantic Phase (Sₖ) — Python FastAPI Daemon
    // ─────────────────────────────────────────────
    let scStatus = "disabled";
    let workerTimeMs = 0;

    if (this.settings.enableSmartConnections) {
      const t0 = performance.now();
      try {
        // Full-note semantic hits
        const fullRes = await fetchWithTimeout(
          `http://127.0.0.1:${this.plugin_backendPort()}/search?path=${encodeURIComponent(
            startFile.path
          )}&top_k=${this.settings.semanticTopNFull}&mode=full`
        );
        if (fullRes.ok) {
          const fullResults: { path: string; score: number }[] =
            await fullRes.json();
          for (const r of fullResults) {
            if (includedPaths.has(r.path)) continue;
            const f = this.app.vault.getAbstractFileByPath(r.path);
            if (!(f instanceof TFile)) continue;
            const fullText = await this.app.vault.cachedRead(f);
            const snippet = fullText.slice(0, noteCharCap);
            semanticBridges.push({
              type: "full",
              title: f.basename,
              score: r.score,
              content: snippet,
              is_truncated: snippet.length < fullText.length,
            });
            debugNotes.push({
              path: f.path,
              basename: f.basename,
              source: "semantic-full",
              proximityScore: r.score,
              charsTaken: snippet.length,
              totalChars: f.stat.size,
              snippet: snippet.slice(0, 120),
              truncated: snippet.length < fullText.length,
              edgeMetadataIncluded: false,
            });
            includedPaths.add(r.path);
          }
        }

        // Chunk-level semantic hits
        const chunkRes = await fetchWithTimeout(
          `http://127.0.0.1:${this.plugin_backendPort()}/search?path=${encodeURIComponent(
            startFile.path
          )}&top_k=${this.settings.semanticTopNChunks}&mode=chunk`
        );
        if (chunkRes.ok) {
          const chunkResults: {
            path: string;
            score: number;
            chunk: string;
          }[] = await chunkRes.json();
          for (const r of chunkResults) {
            if (includedPaths.has(r.path)) continue;
            const f = this.app.vault.getAbstractFileByPath(r.path);
            if (!(f instanceof TFile)) continue;
            semanticBridges.push({
              type: "chunk",
              title: f.basename,
              score: r.score,
              content: r.chunk,
            });
            debugNotes.push({
              path: f.path,
              basename: f.basename,
              source: "semantic-chunk",
              proximityScore: r.score,
              charsTaken: r.chunk.length,
              totalChars: f.stat.size,
              snippet: r.chunk.slice(0, 120),
              truncated: true,
              edgeMetadataIncluded: false,
            });
            includedPaths.add(r.path);
          }
        }

        scStatus = "ok";
      } catch (e) {
        scStatus = "daemon unavailable";
      }
      workerTimeMs = performance.now() - t0;
    }

    return {
      degree1IncomingJson: JSON.stringify(degree1Incoming),
      degree1OutgoingJson: JSON.stringify(degree1Outgoing),
      degree2MetadataJson: JSON.stringify(degree2Metadata),
      semanticBridgesJson: JSON.stringify(semanticBridges),
      debugNotes,
      scStatus,
      workerTimeMs,
      includedPaths,
    };
  }

  // Small helper to avoid referencing `this.plugin` inside the class itself
  private plugin_backendPort(): number {
    return this.settings.backendPort;
  }

  // ── Agentic Tool Executors ────────────────────────────────────

  private async executeListLinkedFiles(
    path: string,
    degree: number,
    direction: string
  ): Promise<string> {
    const file =
      this.app.vault.getAbstractFileByPath(path);
    if (!(file instanceof TFile)) {
      return JSON.stringify({ error: `File not found: ${path}` });
    }

    const visited = new Set<string>([file.path]);
    const results: { path: string; basename: string; depth: number }[] = [];

    // BFS up to degree
    let currentLayer = [file];
    for (let d = 1; d <= degree; d++) {
      const nextLayer: TFile[] = [];
      for (const f of currentLayer) {
        const cache = this.app.metadataCache.getFileCache(f);
        const resolved = this.app.metadataCache.resolvedLinks;

        const outgoing: TFile[] = [];
        const incoming: TFile[] = [];

        if (direction === "outgoing" || direction === "both") {
          for (const link of [
            ...(cache?.links ?? []),
            ...(cache?.embeds ?? []),
          ]) {
            const dest = this.app.metadataCache.getFirstLinkpathDest(
              link.link,
              f.path
            );
            if (
              dest instanceof TFile &&
              dest.extension === "md" &&
              !visited.has(dest.path)
            ) {
              outgoing.push(dest);
              visited.add(dest.path);
            }
          }
        }

        if (direction === "incoming" || direction === "both") {
          for (const [srcPath, targets] of Object.entries(resolved)) {
            if (targets[f.path]) {
              const srcFile =
                this.app.vault.getAbstractFileByPath(srcPath);
              if (
                srcFile instanceof TFile &&
                srcFile.extension === "md" &&
                !visited.has(srcFile.path)
              ) {
                incoming.push(srcFile);
                visited.add(srcFile.path);
              }
            }
          }
        }

        for (const n of [...outgoing, ...incoming]) {
          results.push({ path: n.path, basename: n.basename, depth: d });
          nextLayer.push(n);
        }
      }
      currentLayer = nextLayer;
    }

    if (results.length === 0) {
      return JSON.stringify({
        message: `No linked files found at degree ${degree} (${direction}) for "${file.basename}".`,
      });
    }

    // Group by depth
    const byDepth: Record<number, { path: string; basename: string }[]> = {};
    for (const r of results) {
      if (!byDepth[r.depth]) byDepth[r.depth] = [];
      byDepth[r.depth].push({ path: r.path, basename: r.basename });
    }

    return JSON.stringify({
      source: file.basename,
      total: results.length,
      degrees: Object.entries(byDepth)
        .sort(([a], [b]) => Number(a) - Number(b))
        .map(([depth, files]) => ({
          degree: Number(depth),
          direction,
          count: files.length,
          files,
        })),
    });
  }

  private async executeReadFile(path: string): Promise<string> {
    const file = this.app.vault.getAbstractFileByPath(path);
    if (!(file instanceof TFile)) {
      return JSON.stringify({ error: `File not found: ${path}` });
    }
    if (file.extension !== "md") {
      return JSON.stringify({ error: `Not a markdown file: ${path}` });
    }
    const fullText = await this.app.vault.cachedRead(file);
    const maxChars = Math.max(this.settings.maxCharsPerFullNote, this.settings.thinkingMaxCharsPerFullNote);
    const snippet = fullText.slice(0, maxChars);
    const truncated = snippet.length < fullText.length;

    return JSON.stringify({
      path: file.path,
      basename: file.basename,
      char_count: snippet.length,
      truncated,
      content: snippet,
    });
  }

  private async executeGetLinkGraph(
    path: string,
    degree: number
  ): Promise<string> {
    const file = this.app.vault.getAbstractFileByPath(path);
    if (!(file instanceof TFile)) {
      return JSON.stringify({ error: `File not found: ${path}` });
    }

    const visited = new Set<string>([file.path]);
    const resolved = this.app.metadataCache.resolvedLinks;
    const nodes: {
      path: string;
      basename: string;
      depth: number;
      in_degree: number;
      out_degree: number;
    }[] = [];

    let currentLayer = [file];
    for (let d = 1; d <= degree; d++) {
      const nextLayer: TFile[] = [];
      for (const f of currentLayer) {
        const cache = this.app.metadataCache.getFileCache(f);
        const outLinks = [
          ...(cache?.links ?? []),
          ...(cache?.embeds ?? []),
        ];
        let outCount = 0;
        let inCount = 0;

        for (const link of outLinks) {
          const dest = this.app.metadataCache.getFirstLinkpathDest(
            link.link,
            f.path
          );
          if (dest instanceof TFile && dest.extension === "md") {
            outCount++;
            if (!visited.has(dest.path)) {
              visited.add(dest.path);
              nextLayer.push(dest);
            }
          }
        }

        for (const [srcPath, targets] of Object.entries(resolved)) {
          if (targets[f.path]) {
            inCount++;
            const srcFile =
              this.app.vault.getAbstractFileByPath(srcPath);
            if (
              srcFile instanceof TFile &&
              srcFile.extension === "md" &&
              !visited.has(srcFile.path)
            ) {
              visited.add(srcFile.path);
              nextLayer.push(srcFile);
            }
          }
        }

        nodes.push({
          path: f.path,
          basename: f.basename,
          depth: d,
          in_degree: inCount,
          out_degree: outCount,
        });
      }
      currentLayer = nextLayer;
    }

    // Also add the root file's own edge count
    const rootCache = this.app.metadataCache.getFileCache(file);
    const rootOutLinks = [
      ...(rootCache?.links ?? []),
      ...(rootCache?.embeds ?? []),
    ];
    let rootInCount = 0;
    for (const [srcPath, targets] of Object.entries(resolved)) {
      if (targets[file.path]) rootInCount++;
    }

    return JSON.stringify({
      source: file.basename,
      source_in_degree: rootInCount,
      source_out_degree: rootOutLinks.length,
      degree,
      nodes,
      total_nodes: nodes.length,
    });
  }

  // ── Agentic Research Phase ────────────────────────────────────

  private async runAgenticResearch(
    body: string,
    researchTail: string,
    basename: string,
    degree1IncomingJson: string,
    degree1OutgoingJson: string,
    degree2MetadataJson: string,
    semanticBridgesJson: string,
    bufferContextString: string,
    model: string,
    maxTokens: number,
    reasoningEffort: "high" | "max" | undefined,
    tools: any[],
    protocolAddendum: string,
    harnessEngine?: HarnessEngine,
    maxRounds: number = this.settings.maxToolRounds
  ): Promise<string | null> {
    const researchMessages: DeepSeekMessage[] = [
      {
        role: "system",
        content:
          this.settings.systemPrompt +
          protocolAddendum +
          "\n\nYou have access to tools that can read linked notes and explore the vault graph. " +
          "The user was writing immediately before the cursor:\n<current_tail>" +
          researchTail +
          "</current_tail>\n\n" +
          "Determine what the completion requires (definition, theorem, proof step, or calculation). " +
          "Gather context via tools and solve any mathematical sub-problems.\n\n" +
          "When finished, output your plan as:\n" +
          "<research_plan>\n" +
          "  <intent>what is being completed</intent>\n" +
          "  <computation>pre-solved symbolic or numerical results</computation>\n" +
          "  <structure>outline of the completion block</structure>\n" +
          "</research_plan>",
      },
      {
        role: "user",
        content:
          this.buildContextBlock(
            bufferContextString,
            degree1IncomingJson,
            degree1OutgoingJson,
            degree2MetadataJson,
            semanticBridgesJson,
            `The note you are researching is titled: "${basename}"`,
            body
          ) +
          `\n\nUse the available tools to research linked notes and gather additional context. ` +
          `When finished, output your plan in <research_plan> format.`,
      },
    ];

    let allFindings = "";

    for (let round = 0; round < maxRounds; round++) {
      if (harnessEngine) harnessEngine.stats.toolRounds = round + 1;
      this.setStatus(`researching (${round + 1}/${maxRounds})…`);

      const result = await callDeepSeekWithToolsStream(
        this.settings.apiKey,
        researchMessages,
        tools,
        maxTokens,
        this.abortController!.signal,
        undefined,
        { model, ...(reasoningEffort ? { reasoningEffort } : {}) }
      );

      if (result.toolCalls.length === 0 && result.content) {
        allFindings = result.content;
      }

      if (result.toolCalls.length === 0) break;
      if (harnessEngine) harnessEngine.stats.toolCalls += result.toolCalls.length;

      const assistantMsg: DeepSeekMessage = {
        role: "assistant",
        content: result.content || "",
        tool_calls: result.toolCalls.map((tc) => ({
          id: tc.id,
          type: tc.type,
          function: { name: tc.functionName, arguments: tc.arguments },
        })),
        reasoning_content: result.reasoningContent || undefined,
      };
      researchMessages.push(assistantMsg);

      // Execute all tool calls in this round in parallel.
      const outcomes = await Promise.all(
        result.toolCalls.map(async (tc) => {
          let toolResult: string;
          try {
            const args = JSON.parse(tc.arguments);
            switch (tc.functionName) {
              case "list_linked_files":
                toolResult = await this.executeListLinkedFiles(
                  args.path,
                  args.degree,
                  args.direction
                );
                break;
              case "read_file":
                if (harnessEngine) {
                  const r = await harnessEngine.readFile(
                    args.path,
                    args.offset ?? 0,
                    args.chars
                  );
                  toolResult = JSON.stringify(r);
                } else {
                  toolResult = await this.executeReadFile(args.path);
                }
                break;
              case "get_link_graph":
                toolResult = await this.executeGetLinkGraph(
                  args.path,
                  args.degree
                );
                break;
              case "search_notes":
                if (!harnessEngine) {
                  toolResult = JSON.stringify({
                    error: "search_notes is only available in harness mode",
                  });
                  break;
                }
                toolResult = JSON.stringify(
                  await harnessEngine.searchNotes(
                    args.query,
                    args.mode ?? "auto",
                    args.limit ?? this.settings.harnessSearchTopK
                  )
                );
                break;
              case "semantic_search":
                if (!harnessEngine) {
                  toolResult = JSON.stringify({
                    error: "semantic_search is only available in harness mode",
                  });
                  break;
                }
                toolResult = JSON.stringify(
                  await harnessEngine.semanticSearch(
                    args.query,
                    args.top_k ?? 5
                  )
                );
                break;
              default:
                toolResult = JSON.stringify({
                  error: `Unknown tool: ${tc.functionName}`,
                });
            }
          } catch (e) {
            toolResult = JSON.stringify({
              error: `Failed to execute ${tc.functionName}: ${(e as Error).message}`,
            });
          }
          return { tc, toolResult };
        })
      );

      for (const { tc, toolResult } of outcomes) {
        researchMessages.push({
          role: "tool",
          tool_call_id: tc.id,
          content: toolResult,
        });
      }
    }

    return allFindings.trim() || null;
  }

  // ── Prompt Builder ────────────────────────────────────────────

  // Shared user-message context assembler. Emits buffer + <context_guide> +
  // only the non-empty context sections, then research findings / title / body.
  // In lean (harness) mode the dropped sections are "[]" and vanish here.
  private buildContextBlock(
    bufferContextString: string,
    degree1IncomingJson: string,
    degree1OutgoingJson: string,
    degree2MetadataJson: string,
    semanticBridgesJson: string,
    titleLine: string,
    body: string,
    researchFindings?: string
  ): string {
    const hasContent = (json: string): boolean => {
      if (!json || !json.trim()) return false;
      try {
        const parsed = JSON.parse(json);
        return Array.isArray(parsed) ? parsed.length > 0 : true;
      } catch {
        return json.trim().length > 0;
      }
    };

    const guide: string[] = [];
    let out = bufferContextString;

    if (hasContent(degree1IncomingJson)) {
      guide.push(
        "degree_1_incoming: full note content of backlinks — highest priority, emulate their prose style and structure."
      );
    }
    if (hasContent(degree1OutgoingJson)) {
      guide.push(
        "degree_1_outgoing: full note content of outlinks — highest priority, emulate their prose style and structure."
      );
    }
    if (hasContent(degree2MetadataJson)) {
      guide.push(
        "degree_2_metadata: edge skeletons (in/out link counts only) — structural awareness, not style."
      );
    }
    if (hasContent(semanticBridgesJson)) {
      guide.push(
        "semantic_bridges: vector-similar notes — use for conceptual depth and ideas, not for tone."
      );
    }

    if (guide.length > 0) {
      out += `<context_guide>\n${guide.join("\n")}\n</context_guide>\n\n`;
    }
    if (hasContent(degree1IncomingJson)) {
      out += `<degree_1_incoming>\n${degree1IncomingJson}\n</degree_1_incoming>\n\n`;
    }
    if (hasContent(degree1OutgoingJson)) {
      out += `<degree_1_outgoing>\n${degree1OutgoingJson}\n</degree_1_outgoing>\n\n`;
    }
    if (hasContent(degree2MetadataJson)) {
      out += `<degree_2_metadata>\n${degree2MetadataJson}\n</degree_2_metadata>\n\n`;
    }
    if (hasContent(semanticBridgesJson)) {
      out += `<semantic_bridges>\n${semanticBridgesJson}\n</semantic_bridges>\n\n`;
    }
    if (researchFindings) {
      out += `<research_findings>\n${researchFindings}\n</research_findings>\n\n`;
    }
    out += `${titleLine}\n\n<note_body>\n${body}</note_body>`;
    return out;
  }

  private buildPrompt(
    body: string,
    tail: string,
    degree1IncomingJson: string,
    degree1OutgoingJson: string,
    degree2MetadataJson: string,
    semanticBridgesJson: string,
    basename: string,
    bufferContextString: string,
    researchFindings?: string
  ): DeepSeekMessage[] {
    const systemContent = researchFindings
      ? this.settings.systemPrompt +
        "\n\nThe <research_findings> block contains a pre-computed research plan. " +
        "Use <computation> values directly and follow the <structure> outline. " +
        "Do not re-solve or re-plan — focus on fluent, style-matched writing."
      : this.settings.systemPrompt;

    return [
      {
        role: "system",
        content: systemContent,
      },
      {
        role: "user",
        content: this.buildContextBlock(
          bufferContextString,
          degree1IncomingJson,
          degree1OutgoingJson,
          degree2MetadataJson,
          semanticBridgesJson,
          `The note you are continuing is titled: "${basename}"`,
          body,
          researchFindings
        ),
      },
      {
        role: "assistant",
        content: tail,
        prefix: true,
      },
    ];
  }

  // ── Persistence ───────────────────────────────────────────────

  async loadSettings() {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
  }

  async saveSettings() {
    await this.saveData(this.settings);
  }

  // ── Styles ────────────────────────────────────────────────────

  private injectStyles() {
    if (document.getElementById("dsc-styles")) return;
    const style = document.createElement("style");
    style.id = "dsc-styles";
    style.textContent = `
      .dsc-ghost-text {
        color: var(--text-faint);
        font-style: italic;
        pointer-events: none;
        user-select: none;
      }
      .dsc-status {
        font-size: 11px;
        color: var(--text-muted);
      }

      /* Semantic Sidebar */
      .sc-header {
        font-size: 13px;
        font-weight: 600;
        color: var(--text-normal);
        margin: 12px 16px 8px;
        padding-bottom: 6px;
        border-bottom: 1px solid var(--background-modifier-border);
      }
      .sc-list {
        padding: 4px 0;
      }
      .sc-item {
        padding: 8px 16px;
        cursor: pointer;
        border-radius: 4px;
        margin: 2px 8px;
        transition: background 80ms ease;
      }
      .sc-item:hover {
        background: var(--background-modifier-hover);
      }
      .sc-item-title-row {
        display: flex;
        justify-content: space-between;
        align-items: center;
        gap: 8px;
      }
      .sc-item-title {
        font-size: 13px;
        color: var(--text-normal);
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      .sc-item-score {
        font-size: 11px;
        color: var(--color-green);
        font-family: var(--font-monospace);
        flex-shrink: 0;
      }
      .sc-item-path {
        font-size: 11px;
        color: var(--text-faint);
        margin-top: 2px;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      .sc-muted {
        font-size: 12px;
        color: var(--text-muted);
        padding: 16px;
        text-align: center;
      }
      .sc-loading {
        font-style: italic;
      }
      .sc-error {
        font-size: 12px;
        color: var(--text-error);
        padding: 12px 16px;
        background: rgba(var(--color-red-rgb), 0.08);
        border-radius: 6px;
        margin: 8px;
      }
    `;
    document.head.appendChild(style);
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

    containerEl.createEl("h2", { text: "DeepSeek Completion" });

    // ── API ──────────────────────────────────────────────────────
    containerEl.createEl("h3", { text: "API" });

    new Setting(containerEl)
      .setName("API Key")
      .setDesc("Your DeepSeek API key.")
      .addText((t) =>
        t
          .setPlaceholder("sk-...")
          .setValue(this.plugin.settings.apiKey)
          .onChange(async (v) => {
            this.plugin.settings.apiKey = v.trim();
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Model")
      .setDesc("DeepSeek model used for prefix completions.")
      .addDropdown((d) =>
        d
          .addOption("deepseek-chat", "deepseek-chat")
          .addOption("deepseek-v4-flash", "deepseek-v4-flash")
          .addOption("deepseek-v4-pro", "deepseek-v4-pro")
          .setValue(this.plugin.settings.completionModel)
          .onChange(async (v) => {
            this.plugin.settings.completionModel = v;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Max tokens")
      .setDesc("Maximum tokens per completion.")
      .addSlider((s) =>
        s
          .setLimits(50, 2000, 50)
          .setValue(this.plugin.settings.maxTokens)
          .setDynamicTooltip()
          .onChange(async (v) => {
            this.plugin.settings.maxTokens = v;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Temperature")
      .setDesc("0.0 = deterministic, 1.0 = creative.")
      .addSlider((s) =>
        s
          .setLimits(0, 1, 0.05)
          .setValue(this.plugin.settings.temperature)
          .setDynamicTooltip()
          .onChange(async (v) => {
            this.plugin.settings.temperature = v;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Prefix tail length (chars)")
      .setDesc(
        "How many characters from the end of the document are used as the completion prefix."
      )
      .addSlider((s) =>
        s
          .setLimits(100, 2000, 50)
          .setValue(this.plugin.settings.prefixTailChars)
          .setDynamicTooltip()
          .onChange(async (v) => {
            this.plugin.settings.prefixTailChars = v;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("System prompt")
      .setDesc("Instruction sent as the system message on every request.")
      .addTextArea((t) =>
        t
          .setValue(this.plugin.settings.systemPrompt)
          .onChange(async (v) => {
            this.plugin.settings.systemPrompt = v;
            await this.plugin.saveSettings();
          })
      );

    // ── Thinking Mode ────────────────────────────────────────────
    containerEl.createEl("h3", { text: "Thinking Mode" });

    new Setting(containerEl)
      .setName("Model")
      .setDesc("DeepSeek model used for thinking completions.")
      .addDropdown((d) =>
        d
          .addOption("deepseek-v4-flash", "deepseek-v4-flash")
          .addOption("deepseek-v4-pro", "deepseek-v4-pro")
          .setValue(this.plugin.settings.thinkingModel)
          .onChange(async (v) => {
            this.plugin.settings.thinkingModel = v;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Max tokens")
      .setDesc("Maximum tokens per thinking completion.")
      .addSlider((s) =>
        s
          .setLimits(100, 4000, 100)
          .setValue(this.plugin.settings.thinkingMaxTokens)
          .setDynamicTooltip()
          .onChange(async (v) => {
            this.plugin.settings.thinkingMaxTokens = v;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Reasoning effort")
      .setDesc("'high' for careful reasoning, 'max' for exhaustive reasoning.")
      .addDropdown((d) =>
        d
          .addOption("high", "high")
          .addOption("max", "max")
          .setValue(this.plugin.settings.thinkingReasoningEffort)
          .onChange(async (v) => {
            this.plugin.settings.thinkingReasoningEffort = v as "high" | "max";
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Enable agentic tools")
      .setDesc(
        "Let the model request additional context via tool calls (list files, read notes, explore links) before generating the completion."
      )
      .addToggle((t) =>
        t
          .setValue(this.plugin.settings.enableAgenticTools)
          .onChange(async (v) => {
            this.plugin.settings.enableAgenticTools = v;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Max tool rounds")
      .setDesc(
        "How many rounds of tool-calling the model may perform before generating the completion."
      )
      .addSlider((s) =>
        s
          .setLimits(1, 10, 1)
          .setValue(this.plugin.settings.maxToolRounds)
          .setDynamicTooltip()
          .onChange(async (v) => {
            this.plugin.settings.maxToolRounds = v;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Thinking max chars per note")
      .setDesc(
        "Character cap per note in thinking mode (higher = more context for research)."
      )
      .addSlider((s) =>
        s
          .setLimits(500, 20000, 500)
          .setValue(this.plugin.settings.thinkingMaxCharsPerFullNote)
          .setDynamicTooltip()
          .onChange(async (v) => {
            this.plugin.settings.thinkingMaxCharsPerFullNote = v;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Thinking max outgoing N₁ notes")
      .setDesc("Cap on outgoing degree-1 notes included in thinking mode.")
      .addSlider((s) =>
        s
          .setLimits(1, 100, 1)
          .setValue(this.plugin.settings.thinkingMaxOutgoingDegree1Notes)
          .setDynamicTooltip()
          .onChange(async (v) => {
            this.plugin.settings.thinkingMaxOutgoingDegree1Notes = v;
            await this.plugin.saveSettings();
          })
      );

    // ── Harness Mode ─────────────────────────────────────────────
    containerEl.createEl("h3", { text: "Harness Mode (agentic retrieval)" });

    new Setting(containerEl)
      .setName("Model")
      .setDesc("Model used for harness research + completion (Alt+Shift+H).")
      .addDropdown((d) =>
        d
          .addOption("deepseek-v4-flash", "deepseek-v4-flash")
          .addOption("deepseek-v4-pro", "deepseek-v4-pro")
          .setValue(this.plugin.settings.harnessModel)
          .onChange(async (v) => {
            this.plugin.settings.harnessModel = v;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Max tokens")
      .setDesc("Maximum tokens per harness completion.")
      .addSlider((s) =>
        s
          .setLimits(100, 4000, 100)
          .setValue(this.plugin.settings.harnessMaxTokens)
          .setDynamicTooltip()
          .onChange(async (v) => {
            this.plugin.settings.harnessMaxTokens = v;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Research char budget")
      .setDesc("Total character budget for all tool reads during the research phase. When exhausted, the model is told to stop reading.")
      .addSlider((s) =>
        s
          .setLimits(5000, 200000, 5000)
          .setValue(this.plugin.settings.harnessResearchCharBudget)
          .setDynamicTooltip()
          .onChange(async (v) => {
            this.plugin.settings.harnessResearchCharBudget = v;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Search top-k")
      .setDesc("Default candidate count returned by search_notes.")
      .addSlider((s) =>
        s
          .setLimits(3, 30, 1)
          .setValue(this.plugin.settings.harnessSearchTopK)
          .setDynamicTooltip()
          .onChange(async (v) => {
            this.plugin.settings.harnessSearchTopK = v;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Read preview chars")
      .setDesc("Default chunk size returned by read_file before paging deeper.")
      .addSlider((s) =>
        s
          .setLimits(500, 20000, 500)
          .setValue(this.plugin.settings.harnessReadPreviewChars)
          .setDynamicTooltip()
          .onChange(async (v) => {
            this.plugin.settings.harnessReadPreviewChars = v;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Enable semantic search")
      .setDesc("Blend daemon /search_text vector results into search_notes (falls back to fuzzy/fulltext when offline).")
      .addToggle((t) =>
        t
          .setValue(this.plugin.settings.harnessEnableSemantic)
          .onChange(async (v) => {
            this.plugin.settings.harnessEnableSemantic = v;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Max tool rounds")
      .setDesc("How many rounds of tool-calling the harness may perform during research.")
      .addSlider((s) =>
        s
          .setLimits(1, 15, 1)
          .setValue(this.plugin.settings.harnessMaxToolRounds)
          .setDynamicTooltip()
          .onChange(async (v) => {
            this.plugin.settings.harnessMaxToolRounds = v;
            await this.plugin.saveSettings();
          })
      );

    // ── Context ──────────────────────────────────────────────────
    containerEl.createEl("h3", { text: "Context Engine" });

    new Setting(containerEl)
      .setName("Buffer directory")
      .setDesc("Path to the working-buffer folder (e.g. '07 - Buffer/').")
      .addText((t) =>
        t
          .setValue(this.plugin.settings.bufferDirectory)
          .onChange(async (v) => {
            this.plugin.settings.bufferDirectory = v;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Max chars per full note")
      .setDesc("Character cap applied to each N₁ / promoted N₂ note.")
      .addSlider((s) =>
        s
          .setLimits(500, 10000, 500)
          .setValue(this.plugin.settings.maxCharsPerFullNote)
          .setDynamicTooltip()
          .onChange(async (v) => {
            this.plugin.settings.maxCharsPerFullNote = v;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Max outgoing N₁ notes")
      .setDesc("Cap on outgoing degree-1 neighbours included as full text.")
      .addSlider((s) =>
        s
          .setLimits(1, 100, 1)
          .setValue(this.plugin.settings.maxOutgoingDegree1Notes)
          .setDynamicTooltip()
          .onChange(async (v) => {
            this.plugin.settings.maxOutgoingDegree1Notes = v;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Max N₂ metadata notes")
      .setDesc("Cap on degree-2 neighbours included as metadata skeletons.")
      .addSlider((s) =>
        s
          .setLimits(0, 200, 5)
          .setValue(this.plugin.settings.maxDegree2Notes)
          .setDynamicTooltip()
          .onChange(async (v) => {
            this.plugin.settings.maxDegree2Notes = v;
            await this.plugin.saveSettings();
          })
      );

    // ── Semantic ─────────────────────────────────────────────────
    containerEl.createEl("h3", { text: "Semantic Search (Python Daemon)" });

    new Setting(containerEl)
      .setName("Enable semantic context")
      .setDesc("Query the local FastAPI daemon for vector-similar notes.")
      .addToggle((t) =>
        t
          .setValue(this.plugin.settings.enableSmartConnections)
          .onChange(async (v) => {
            this.plugin.settings.enableSmartConnections = v;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Backend port")
      .setDesc("Port the Python daemon listens on.")
      .addText((t) =>
        t
          .setValue(String(this.plugin.settings.backendPort))
          .onChange(async (v) => {
            const port = parseInt(v);
            if (!isNaN(port)) {
              this.plugin.settings.backendPort = port;
              await this.plugin.saveSettings();
            }
          })
      );

    new Setting(containerEl)
      .setName("Semantic full-note top-k")
      .addSlider((s) =>
        s
          .setLimits(0, 20, 1)
          .setValue(this.plugin.settings.semanticTopNFull)
          .setDynamicTooltip()
          .onChange(async (v) => {
            this.plugin.settings.semanticTopNFull = v;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Semantic chunk top-k")
      .addSlider((s) =>
        s
          .setLimits(0, 20, 1)
          .setValue(this.plugin.settings.semanticTopNChunks)
          .setDynamicTooltip()
          .onChange(async (v) => {
            this.plugin.settings.semanticTopNChunks = v;
            await this.plugin.saveSettings();
          })
      );

    // ── Sidebar ──────────────────────────────────────────────────
    containerEl.createEl("h3", { text: "Semantic Sidebar" });

    new Setting(containerEl)
      .setName("Results limit")
      .setDesc("Maximum results shown in the Semantic Connections sidebar.")
      .addSlider((s) =>
        s
          .setLimits(5, 50, 5)
          .setValue(this.plugin.settings.sidebarResultsLimit)
          .setDynamicTooltip()
          .onChange(async (v) => {
            this.plugin.settings.sidebarResultsLimit = v;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Show similarity score")
      .addToggle((t) =>
        t
          .setValue(this.plugin.settings.showSimilarityScore)
          .onChange(async (v) => {
            this.plugin.settings.showSimilarityScore = v;
            await this.plugin.saveSettings();
          })
      );
  }
}
