import { describe, expect, it, vi } from "vitest";
import { MockElement, TFile } from "./mocks/obsidian";
import {
  runCompletion,
  splitDocumentForCompletion,
  stripEchoedPrefix,
  type CompletionHost,
} from "../src/completion/completionWorkflow";
import DeepSeekCompletionPlugin from "../src/main";
import { resolveModeConfig } from "../src/completion/completionMode";
import {
  buildDebugSnapshot,
  prepareContextSections,
} from "../src/completion/completionDebug";
import { DEFAULT_SETTINGS } from "../src/settings/settingsConfig";

describe("splitDocumentForCompletion", () => {
  it("separates body, tail and trailing whitespace", () => {
    const split = splitDocumentForCompletion("Intro. Tail text.   \n\n", 10);
    expect(split.strippedDoc).toBe("Intro. Tail text.");
    expect(split.trailingSpace).toBe("   \n\n");
    expect(split.prefixTailRaw).toBe("Tail text.");
    expect(split.prefixTailTrimmed).toBe("Tail text");
    expect(split.body).toBe("Intro.    \n\n");
  });

  it("handles short documents and strips trailing punctuation from tail", () => {
    const split = splitDocumentForCompletion("Hi!", 400);
    expect(split.prefixTailRaw).toBe("Hi!");
    expect(split.prefixTailTrimmed).toBe("Hi");
    expect(split.body).toBe("");
  });
});

describe("stripEchoedPrefix", () => {
  it("removes the full echoed tail and escaped backslashes", () => {
    expect(stripEchoedPrefix("Tail. continuation", "Tail.")).toBe(
      " continuation"
    );
    expect(stripEchoedPrefix("\\\\alpha", "tail")).toBe("\\alpha");
  });

  it("removes word suffixes of at least twenty characters", () => {
    const tail = "alpha beta gamma delta epsilon zeta";
    expect(stripEchoedPrefix("beta gamma delta epsilon zeta and more", tail)).toBe(
      "and more"
    );
    expect(stripEchoedPrefix("no echo", tail)).toBe("no echo");
  });
});

describe("main plugin", () => {
  it("loads default settings and exposes completion setters", async () => {
    const app = {
      workspace: { detachLeavesOfType: vi.fn(), ensureSideLeaf: vi.fn() },
      vault: { configDir: ".obsidian" },
    };
    const plugin = new DeepSeekCompletionPlugin(app as never, {
      id: "deepseek-prefix-completion",
    } as never);
    await plugin.loadSettings();
    expect(plugin.settings.apiKey).toBe("");
    expect(plugin.settings.completionMaxTokens).toBe(DEFAULT_SETTINGS.completionMaxTokens);
    plugin.setSentences(["One. ", "Two."]);
    plugin.setBusy(true);
    expect(plugin.busy).toBe(true);
  });

  it("ignores completion triggers while busy", async () => {
    const app = { vault: { configDir: ".obsidian" } };
    const plugin = new DeepSeekCompletionPlugin(app as never, {
      id: "deepseek-prefix-completion",
    } as never);
    plugin.busy = true;
    plugin.settings = { ...DEFAULT_SETTINGS };
    await expect(
      plugin.triggerCompletion({} as never, { file: null } as never, "normal")
    ).resolves.toBeUndefined();
  });

  it("formats status text and clears timers", () => {
    vi.useFakeTimers();
    const plugin = new DeepSeekCompletionPlugin({} as never, {
      id: "deepseek-prefix-completion",
    } as never);
    const statusEl = new MockElement("div");
    (plugin as unknown as { statusBarEl: MockElement }).statusBarEl = statusEl;
    plugin.setStatus("working");
    expect(statusEl.textContent).toBe("DeepSeek: working");
    plugin.setStatus("temporary", 1000);
    vi.advanceTimersByTime(1000);
    expect(statusEl.textContent).toBe("");
    plugin.setStatus("keep");
    plugin.clearStatus();
    expect(statusEl.textContent).toBe("");
    vi.useRealTimers();
  });

  it("returns early from runCompletion without an API key", async () => {
    const setStatus = vi.fn();
    const host = {
      app: {},
      settings: { ...DEFAULT_SETTINGS, apiKey: "" },
      semantic: {},
      setStatus,
      clearGhost: vi.fn(),
      setBusy: vi.fn(),
      setAbortController: vi.fn(),
      setLastContextDebug: vi.fn(),
      setSentences: vi.fn(),
      showGhost: vi.fn(),
      showEmptyResponseDialog: vi.fn(),
    } as unknown as CompletionHost;
    const view = { file: new TFile("a.md"), getBufferContext: undefined } as never;
    await runCompletion(host, {} as never, view, "normal");
    expect(setStatus).toHaveBeenCalledWith("Missing API Key", 5000);
    expect(host.setBusy).not.toHaveBeenCalled();
  });

  it("streams a completion and installs ghost text end to end", async () => {
    const settings = {
      ...DEFAULT_SETTINGS,
      apiKey: "key",
      systemPrompt: "SYS",
      noteSystemContext: "",
      bufferDirectory: "",
      enableSemanticContext: false,
      debugRawStream: false,
    };
    const current = new TFile("Notes/A.md", { size: 9 });
    const app = {
      vault: {
        getAbstractFileByPath: (path: string) =>
          path === "Notes/A.md" ? current : null,
        getMarkdownFiles: () => [current],
        cachedRead: async () => "Doc text.",
      },
      metadataCache: {
        resolvedLinks: {},
        getFileCache: () => ({}),
        getFirstLinkpathDest: () => null,
      },
    };
    const cmView = {
      state: { selection: { main: { head: 9 } } },
      dispatch: vi.fn(),
    };
    const editor = {
      cm: cmView,
      getCursor: () => ({ line: 0, ch: 9 }),
      getRange: () => "Doc text.",
    };
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          encoder.encode(
            `data: ${JSON.stringify({
              choices: [{ delta: { content: " continued." }, finish_reason: "stop" }],
            })}\n\n`
          )
        );
        controller.close();
      },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: true,
        status: 200,
        body: { getReader: () => stream.getReader() },
      }))
    );
    const host = {
      app,
      settings,
      semantic: {},
      setStatus: vi.fn(),
      clearGhost: vi.fn(),
      setBusy: vi.fn(),
      setAbortController: vi.fn(),
      setLastContextDebug: vi.fn(),
      setSentences: vi.fn(),
      showGhost: vi.fn(),
      showEmptyResponseDialog: vi.fn(),
    } as unknown as CompletionHost;
    await runCompletion(host, editor as never, { file: current } as never, "normal");
    expect(host.setSentences).toHaveBeenCalledWith([" continued."]);
    expect(host.showGhost).toHaveBeenCalled();
    expect(host.setBusy).toHaveBeenNthCalledWith(1, true);
    expect(host.setBusy).toHaveBeenLastCalledWith(false);
    expect(host.setAbortController).toHaveBeenLastCalledWith(null);
    const debugInfo = vi.mocked(host.setLastContextDebug).mock.calls[0][0];
    expect(debugInfo.mode).toBe("normal");
    expect(debugInfo.semanticStatus).toBe("disabled");
    expect(debugInfo.response?.finishReason).toBe("stop");
    vi.unstubAllGlobals();
  });
});



  function sseCompletion(content: string, finishReason = "stop") {
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          encoder.encode(
            `data: ${JSON.stringify({
              choices: [{ delta: { content }, finish_reason: finishReason }],
              usage: { prompt_tokens: 2, completion_tokens: 1 },
            })}\n\n`
          )
        );
        controller.close();
      },
    });
    return {
      ok: true,
      status: 200,
      body: { getReader: () => stream.getReader() },
    };
  }

  function makeRunHost(settingsOverrides: Record<string, unknown>) {
    const current = new TFile("Notes/A.md", { size: 9 });
    const app = {
      vault: {
        getAbstractFileByPath: (path: string) =>
          path === "Notes/A.md" ? current : null,
        getMarkdownFiles: () => [current],
        cachedRead: async () => "Doc text.",
        on: vi.fn(() => ({})),
        offref: vi.fn(),
      },
      metadataCache: {
        resolvedLinks: {},
        getFileCache: () => ({}),
        getFirstLinkpathDest: () => null,
      },
    };
    const settings = {
      ...DEFAULT_SETTINGS,
      apiKey: "key",
      systemPrompt: "SYS",
      noteSystemContext: "",
      bufferDirectory: "",
      enableSemanticContext: false,
      debugRawStream: false,
      ...settingsOverrides,
    };
    const cmView = {
      state: { selection: { main: { head: 9 } } },
      dispatch: vi.fn(),
    };
    const editor = {
      cm: cmView,
      getCursor: () => ({ line: 0, ch: 9 }),
      getRange: () => "Doc text.",
    };
    const host = {
      app,
      settings,
      semantic: {},
      setStatus: vi.fn(),
      clearGhost: vi.fn(),
      setBusy: vi.fn(),
      setAbortController: vi.fn(),
      setLastContextDebug: vi.fn(),
      setSentences: vi.fn(),
      showGhost: vi.fn(),
      showEmptyResponseDialog: vi.fn(),
    } as unknown as CompletionHost;
    return { host, editor, view: { file: current } };
  }

  it("shows the diagnostic dialog for an empty completion", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => sseCompletion("")));
    const { host, editor, view } = makeRunHost({});
    await runCompletion(host, editor as never, view as never, "normal");
    expect(host.showEmptyResponseDialog).toHaveBeenCalledWith(
      "stop",
      expect.stringContaining("Tokens:")
    );
    expect(host.setSentences).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it("runs the thinking research phase before completion", async () => {
    const responses = [sseCompletion("<research_plan>plan</research_plan>"), sseCompletion(" answer.")];
    const fetchMock = vi.fn(async () => responses.shift());
    vi.stubGlobal("fetch", fetchMock);
    const { host, editor, view } = makeRunHost({
      enableAgenticTools: true,
      thinkingModel: "deepseek-v4-pro",
    });
    await runCompletion(host, editor as never, view as never, "thinking");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(host.setSentences).toHaveBeenCalledWith([" answer."]);
    const debug = vi.mocked(host.setLastContextDebug).mock.calls[0][0];
    expect(debug.research).toBeTruthy();
    expect(debug.mode).toBe("thinking");
    vi.unstubAllGlobals();
  });

  it("surfaces stream errors via status and clears busy state", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("network down");
      })
    );
    const { host, editor, view } = makeRunHost({});
    await runCompletion(host, editor as never, view as never, "normal");
    expect(host.setStatus).toHaveBeenCalledWith("error: network down", 8000);
    expect(host.setBusy).toHaveBeenLastCalledWith(false);
    vi.unstubAllGlobals();
  });

describe("completionDebug", () => {
  it("measures context sections and builds a debug snapshot", () => {
    const measurements = prepareContextSections({
      degree1Incoming: [{ title: "A", content: "x", truncated: false }],
      degree1Outgoing: [],
      degree2Promoted: [],
      degree2Metadata: [],
      semanticBridges: [],
      bufferContextString: "",
      debugNotes: [],
      semanticStatus: "disabled",
      semanticSearchMs: 0,
      includedPaths: new Set(),
    } as never);
    expect(measurements.sections.degree1Incoming).toHaveLength(1);
    expect(measurements.sectionSizes.degree1Incoming).toBeGreaterThan(0);
    const snapshot = buildDebugSnapshot(DEFAULT_SETTINGS, {
      mode: "normal",
      currentFile: "A.md",
      docTotal: 10,
      bodyChars: 5,
      tailChars: 5,
      trailingSpaceChars: 0,
      measurements,
      response: {
        model: "m",
        phase: "completion",
        sseEvents: 0,
        envelopeKeys: [],
        choiceKeys: [],
        deltaKeys: [],
        reasoningFields: [],
        reasoningChars: 0,
        contentChars: 0,
        reasoningTokens: 0,
        promptTokens: 0,
        completionTokens: 0,
        finishReason: "stop",
        markerHits: [],
        samples: [],
        contentHead: "",
        contentTail: "",
      },
      harnessEngine: null,
    });
    expect(snapshot.mode).toBe("normal");
    expect(snapshot.semanticStatus).toBe("disabled");
    expect(snapshot.payloadChars).toBe(measurements.totalPayloadChars);
  });
});

describe("completionMode", () => {
  it("resolves model, caps, tools and lean context per mode", () => {
    const settings = { ...DEFAULT_SETTINGS, enableAgenticTools: true };
    const normal = resolveModeConfig(settings, "normal");
    expect(normal.model).toBe(settings.completionModel);
    expect(normal.leanContext).toBe(false);
    expect(normal.tools.map((tool) => tool.function.name)).toEqual([
      "list_linked_files",
      "read_file",
      "get_link_graph",
    ]);
    const thinking = resolveModeConfig(settings, "thinking");
    expect(thinking.agenticEnabled).toBe(true);
    expect(thinking.noteCharCap).toBe(settings.thinkingMaxCharsPerFullNote);
    const harness = resolveModeConfig(settings, "harness");
    expect(harness.leanContext).toBe(true);
    expect(harness.protocolAddendum).toContain("Vault Retrieval Protocol");
    expect(harness.tools.map((tool) => tool.function.name)).toContain(
      "search_notes"
    );
  });
});
