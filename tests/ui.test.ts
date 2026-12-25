import { afterEach, describe, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { MockElement, Setting } from "./mocks/obsidian";
import { injectStyles } from "../src/ui/pluginStyles";
import {
  GhostSession,
  GhostWidget,
  buildKeymap,
  effectClearGhost,
  effectSetGhost,
  ghostDecorationField,
  ghostStateField,
} from "../src/ui/ghostText";
import { DiagnosticModal } from "../src/ui/diagnosticModal";
import {
  ContextDebugModal,
  summarizeContext,
} from "../src/ui/debugModal";
import {
  EmbeddingBenchmarkModal,
  EmbeddingBenchmarkPickerModal,
} from "../src/ui/benchmarkModals";
import type { ContextDebugInfo } from "../src/context/contextTypes";

function collectText(el: MockElement): string[] {
  const out: string[] = [];
  if (el.textContent) out.push(el.textContent);
  for (const child of el.children) out.push(...collectText(child));
  return out;
}

function findByText(el: MockElement, needle: string): MockElement | null {
  if (el.textContent.includes(needle)) return el;
  for (const child of el.children) {
    const found = findByText(child, needle);
    if (found) return found;
  }
  return null;
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  Setting.instances = [];
});

describe("injectStyles", () => {
  it("adds one style element and skips duplicate injection", () => {
    const head = new MockElement("head");
    const doc = {
      getElementById: (id: string) =>
        head.children.find((child) => child.id === id) ?? null,
      createElement: (tag: string) => new MockElement(tag),
      head,
    };
    vi.stubGlobal("document", doc);
    injectStyles();
    injectStyles();
    expect(head.children).toHaveLength(1);
    expect(head.children[0].id).toBe("dsc-styles");
    expect(head.children[0].textContent).toContain(".dsc-ghost-text");
  });
});

describe("ghostText", () => {
  it("renders ghost widgets without HTML injection", () => {
    const doc = { createElement: (tag: string) => new MockElement(tag) };
    vi.stubGlobal("document", doc);
    const widget = new GhostWidget("<b>hi</b>");
    const dom = widget.toDOM();
    expect(dom.tagName).toBe("span");
    expect(dom.className).toBe("dsc-ghost-text");
    expect(dom.textContent).toBe("<b>hi</b>");
    expect(widget.ignoreEvent()).toBe(true);
  });

  it("updates ghost state and decorations through state effects", () => {
    let state = EditorState.create({
      doc: "hello",
      extensions: [ghostStateField, ghostDecorationField],
    });
    expect(state.field(ghostStateField)).toBeNull();

    state = state.update({
      effects: effectSetGhost.of({ text: " world", anchorPos: 5 }),
    }).state;
    expect(state.field(ghostStateField)).toEqual({ text: " world", anchorPos: 5 });
    expect(state.field(ghostDecorationField).size).toBe(1);

    state = state.update({ effects: effectClearGhost.of() }).state;
    expect(state.field(ghostStateField)).toBeNull();
    expect(state.field(ghostDecorationField).size).toBe(0);
  });

  it("tracks sentence acceptance state in GhostSession", () => {
    const session = new GhostSession();
    expect(session.hasNext()).toBe(false);
    session.setSentences(["One. ", "Two."]);
    expect(session.hasNext()).toBe(true);
    const first = session.takeNext();
    expect(first).toEqual({
      sentence: "One. ",
      remaining: "Two.",
      remainingCount: 1,
    });
    const second = session.takeNext();
    expect(second?.remaining).toBe("");
    expect(session.takeNext()).toBeNull();
    session.clear();
    expect(session.hasNext()).toBe(false);
  });

  it("builds a keymap extension for the host", () => {
    const host = {
      busy: false,
      acceptNextSentence: vi.fn(),
      abortStream: vi.fn(),
      clearGhost: vi.fn(),
    };
    const extension = buildKeymap(host);
    expect(extension).toBeTruthy();
    expect(typeof extension).toBe("object");
  });
});

describe("DiagnosticModal", () => {
  it("shows finish reason and formatted JSON response safely", () => {
    const modal = new DiagnosticModal({} as never, "length", "{\"a\":1}");
    modal.onOpen();
    const texts = collectText(modal.contentEl);
    expect(texts.some((text) => text.includes("The model returned an empty completion"))).toBe(true);
    const code = modalDescendants(modal.contentEl).find(
      (child) => child.tagName === "code"
    );
    expect(code?.textContent).toBe("length");
    expect(texts.some((text) => text.includes("\"a\": 1"))).toBe(true);
    const closeButton = findByText(modal.contentEl, "Dismiss");
    expect(closeButton?.tagName).toBe("button");
    closeButton?.onclick?.();
    expect(modal.contentEl.children).toHaveLength(0);
  });

  it("keeps non-JSON raw text", () => {
    const modal = new DiagnosticModal({} as never, "stop", "plain raw");
    modal.onOpen();
    expect(collectText(modal.contentEl)).toContain("plain raw");
  });
});

function makeDebugInfo(): ContextDebugInfo {
  return {
    timestamp: "now",
    mode: "harness",
    currentFile: "notes/A.md",
    docTotal: 100,
    bodyChars: 60,
    tailChars: 30,
    trailingSpaceChars: 10,
    payloadChars: 400,
    sectionChars: {
      degree1Incoming: 100,
      degree1Outgoing: 50,
      degree2Promoted: 0,
      degree2Metadata: 25,
      semanticBridges: 75,
      buffer: 10,
    },
    contextNotes: [
      {
        path: "a.md",
        basename: "a",
        source: "topology-degree-1-incoming",
        charsTaken: 10,
        totalChars: 20,
        snippet: "a",
        truncated: true,
        edgeMetadataIncluded: false,
      },
      {
        path: "b.md",
        basename: "b",
        source: "topology-degree-1-outgoing",
        charsTaken: 10,
        totalChars: 10,
        snippet: "b",
        truncated: false,
        edgeMetadataIncluded: false,
      },
      {
        path: "c.md",
        basename: "c",
        source: "topology-degree-2-promoted",
        sharedEdgeCount: 2,
        charsTaken: 10,
        totalChars: 10,
        snippet: "c",
        truncated: false,
        edgeMetadataIncluded: false,
      },
      {
        path: "d.md",
        basename: "d",
        source: "semantic-full",
        similarityScore: 0.75,
        charsTaken: 10,
        totalChars: 10,
        snippet: "d",
        truncated: false,
        edgeMetadataIncluded: false,
      },
      {
        path: "e.md",
        basename: "e",
        source: "semantic-chunk",
        charsTaken: 5,
        totalChars: 10,
        snippet: "e",
        truncated: true,
        edgeMetadataIncluded: false,
      },
      {
        path: "f.md",
        basename: "f",
        source: "buffer",
        charsTaken: 5,
        totalChars: 5,
        snippet: "f",
        truncated: true,
        edgeMetadataIncluded: false,
      },
    ],
    semanticStatus: "wasm q8",
    semanticSearchMs: 12.34,
    settings: [{ key: "completionMaxTokens", value: "300" }],
    response: {
      model: "deepseek-chat",
      phase: "completion",
      sseEvents: 2,
      envelopeKeys: ["choices"],
      choiceKeys: ["delta"],
      deltaKeys: ["content"],
      reasoningFields: [],
      reasoningChars: 0,
      contentChars: 10,
      reasoningTokens: 0,
      promptTokens: 3,
      completionTokens: 2,
      finishReason: "stop",
      markerHits: [],
      samples: [{ field: "content", head: "hi", total: 2 }],
      contentHead: "hi there",
      contentTail: "",
    },
    research: {
      model: "deepseek-v4-pro",
      phase: "research",
      sseEvents: 1,
      envelopeKeys: [],
      choiceKeys: [],
      deltaKeys: [],
      reasoningFields: ["reasoning_content"],
      reasoningChars: 4,
      contentChars: 0,
      reasoningTokens: 0,
      promptTokens: 1,
      completionTokens: 1,
      finishReason: "length",
      markerHits: ["<thinking"],
      samples: [],
      contentHead: "",
      contentTail: "",
    },
    harness: {
      budgetLimit: 100,
      budgetUsed: 25,
      budgetRemaining: 75,
      toolRounds: 2,
      toolCalls: 3,
      semanticStatus: "wasm q8",
      indexStatus: "ready",
      searches: [{ query: "q", mode: "auto", hits: 2, tookMs: 5, semantic: true }],
      reads: [{ path: "a.md", offset: 0, chars: 10, total: 20 }],
    },
  };
}

describe("ContextDebugModal", () => {
  it("summarises context counts and renders all sections without innerHTML", () => {
    const info = makeDebugInfo();
    expect(summarizeContext(info)).toEqual({
      approxTokens: 100,
      d1InCount: 1,
      d1OutCount: 1,
      d2Count: 1,
      semCount: 2,
      bufCount: 1,
    });
    const modal = new ContextDebugModal({} as never, info);
    modal.onOpen();
    const texts = collectText(modal.contentEl);
    const joined = texts.join(" ");
    expect(joined).toContain("Mode:");
    expect(joined).toContain("notes/A.md");
    expect(joined).toContain("Harness (agentic retrieval)");
    expect(joined).toContain("Budget:");
    expect(joined).toContain("Search");
    expect(joined).toContain("Research response");
    expect(joined).toContain("reasoning marker found in content");
    for (const child of modal.contentEl.children) {
      expect("innerHTML" in child).toBe(false);
    }
    expect(modal.contentEl.children.length).toBeGreaterThan(0);
  });
});

describe("Embedding modals", () => {
  it("lets the user pick models and runs the selection", () => {
    const onRun = vi.fn();
    const picker = new EmbeddingBenchmarkPickerModal(
      {} as never,
      ["Xenova/all-MiniLM-L6-v2", "Xenova/bge-small-en-v1.5", "Xenova/bge-m3"],
      "Xenova/all-MiniLM-L6-v2",
      onRun
    );
    picker.onOpen();
    const inputs = modalDescendants(picker.contentEl).filter(
      (el) => el.tagName === "input"
    );
    expect(inputs).toHaveLength(3);
    expect(inputs[0].checked).toBe(true);
    const runButton = findByText(picker.contentEl, "Run selected");
    expect(runButton?.tagName).toBe("button");
    runButton?.onclick?.();
    expect(onRun).toHaveBeenCalledWith([
      "Xenova/all-MiniLM-L6-v2",
      "Xenova/bge-small-en-v1.5",
    ]);
  });

  it("renders benchmark results including failures", () => {
    const modal = new EmbeddingBenchmarkModal(
      {} as never,
      [
        {
          model: "Xenova/bge-small-en-v1.5",
          device: "wasm",
          dtype: "q8",
          dim: 384,
          queryMs: 12,
          chunkMs: 4,
          chunksPerSec: 250,
        },
        {
          model: "Xenova/bge-m3",
          device: "-",
          dtype: "-",
          dim: 0,
          queryMs: 0,
          chunkMs: 0,
          chunksPerSec: 0,
          error: "download failed",
        },
      ],
      "Xenova/bge-small-en-v1.5"
    );
    modal.onOpen();
    const joined = collectText(modal.contentEl).join(" ");
    expect(joined).toContain("Xenova/bge-small-en-v1.5");
    expect(joined).toContain("failed: download failed");
    expect(modal.contentEl.children.some((child) => child.tagName === "table")).toBe(true);
  });
});

function modalDescendants(el: MockElement): MockElement[] {
  return [el, ...el.children.flatMap((child) => modalDescendants(child))];
}
