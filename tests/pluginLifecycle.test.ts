import { afterEach, describe, expect, it, vi } from "vitest";
import { MockElement } from "./mocks/obsidian";
import DeepSeekCompletionPlugin from "../src/main";
import { createGhostKeyBindings, ghostStateField, effectSetGhost } from "../src/ui/ghostText";
import { EditorState } from "@codemirror/state";

function makeFakeDocument() {
  const head = new MockElement("head");
  const styleEl = new MockElement("style");
  styleEl.id = "dsc-styles";
  const doc = {
    getElementById: (id: string) =>
      id === "dsc-styles" && head.children.includes(styleEl) ? styleEl : null,
    createElement: (tag: string) => {
      const el = tag === "style" ? styleEl : new MockElement(tag);
      return el;
    },
    head: { appendChild: (el: MockElement) => head.appendChild(el) },
  };
  return { doc, head, styleEl };
}

function makePlugin() {
  let layoutReady: (() => void) | null = null;
  const app = {
    workspace: {
      onLayoutReady: vi.fn((cb: () => void) => {
        layoutReady = cb;
      }),
      ensureSideLeaf: vi.fn(async () => undefined),
      detachLeavesOfType: vi.fn(),
    },
    vault: {
      configDir: ".obsidian",
      on: vi.fn(() => ({})),
      offref: vi.fn(),
      getMarkdownFiles: () => [],
      adapter: { exists: vi.fn(async () => false) },
    },
  };
  const plugin = new DeepSeekCompletionPlugin(app as never, {
    id: "deepseek-prefix-completion",
    dir: "",
  } as never);
  return { plugin, app, layoutReady: () => layoutReady };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("plugin lifecycle", () => {
  it("registers commands, views, keymap, settings and cleans up on unload", async () => {
    const { doc, head, styleEl } = makeFakeDocument();
    vi.stubGlobal("document", doc);
    const { plugin, app, layoutReady } = makePlugin();
    await plugin.onload();
    expect(plugin.commands.map((cmd) => cmd.id)).toEqual(
      expect.arrayContaining([
        "deepseek-open-semantic-connections",
        "deepseek-trigger-completion",
        "deepseek-trigger-thinking-completion",
        "deepseek-trigger-harness-completion",
        "deepseek-show-context-debug",
        "deepseek-benchmark-embeddings",
      ])
    );
    expect(plugin.registeredViews.has("semantic-connections-view")).toBe(true);
    expect(plugin.editorExtensions).toHaveLength(1);
    expect(plugin.settingTabs).toHaveLength(1);
    expect(plugin.ribbons).toHaveLength(1);
    expect(app.vault.on).toHaveBeenCalledTimes(4);
    expect(layoutReady()).toBeTypeOf("function");
    layoutReady()?.();
    plugin.onunload();
    expect(app.workspace.detachLeavesOfType).not.toHaveBeenCalled();
    expect(app.vault.offref).toHaveBeenCalledTimes(4);
    expect(head.children.includes(styleEl)).toBe(false);
  });

  it("accepts sentences and clears ghost state through plugin methods", async () => {
    const { doc } = makeFakeDocument();
    vi.stubGlobal("document", doc);
    const { plugin } = makePlugin();
    await plugin.loadSettings();
    plugin.setSentences(["One. ", "Two."]);
    (plugin as unknown as { statusBarEl: MockElement }).statusBarEl =
      new MockElement("div");
    const cmView = {
      state: {
        selection: { main: { head: 0 } },
        update: (spec: unknown) => spec,
      },
      dispatch: vi.fn(),
    };
    plugin.acceptNextSentence(cmView as never);
    expect(cmView.dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        changes: { from: 0, insert: "One. " },
      })
    );
    plugin.clearGhost(cmView as never);
    expect(cmView.dispatch).toHaveBeenLastCalledWith(
      expect.objectContaining({ effects: expect.anything() })
    );
  });

  it("routes key bindings for Tab and Escape through the host", () => {
    const acceptNextSentence = vi.fn();
    const abortStream = vi.fn();
    const clearGhost = vi.fn();
    const host = {
      busy: false,
      acceptNextSentence,
      abortStream,
      clearGhost,
    };
    const bindings = createGhostKeyBindings(host);
    let state = EditorState.create({ doc: "x", extensions: [ghostStateField] });
    state = state.update({
      effects: effectSetGhost.of({ text: "more", anchorPos: 1 }),
    }).state;
    const view = { state } as never;
    expect(bindings[0].key).toBe("Tab");
    expect(bindings[0].run(view)).toBe(true);
    expect(acceptNextSentence).toHaveBeenCalledWith(view);

    expect(bindings[1].key).toBe("Escape");
    host.busy = true;
    expect(bindings[1].run(view)).toBe(true);
    expect(abortStream).toHaveBeenCalled();
    host.busy = false;
    expect(bindings[1].run(view)).toBe(true);
    expect(clearGhost).toHaveBeenCalledWith(view);
  });
});
