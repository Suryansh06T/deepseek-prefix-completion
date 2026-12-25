import { afterEach, describe, expect, it, vi } from "vitest";
import { MockElement, TFile } from "./mocks/obsidian";
import { SemanticConnectionsView, VIEW_TYPE_SEMANTIC_CONNECTIONS } from "../src/ui/semanticView";
import { DEFAULT_SETTINGS } from "../src/settings/settingsConfig";
import type { SemanticIndex } from "../src/semantic/semanticIndex";

function collectText(el: MockElement): string[] {
  const out: string[] = [];
  if (el.textContent) out.push(el.textContent);
  for (const child of el.children) out.push(...collectText(child));
  return out;
}

function modalDescendants(el: MockElement): MockElement[] {
  return [el, ...el.children.flatMap((child) => modalDescendants(child))];
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("SemanticConnectionsView", () => {
  function makeView(
    semantic: Partial<SemanticIndex>,
    app?: Record<string, unknown>
  ) {
    const appArg = app ?? {};
    const leaf = { app: appArg };
    const host = {
      semantic: semantic as SemanticIndex,
      settings: { ...DEFAULT_SETTINGS, showSimilarityScore: true },
    };
    return new SemanticConnectionsView(leaf as never, host);
  }

  it("exposes view metadata and handles missing active files", async () => {
    const view = makeView(
      { isEnabled: () => true, state: () => "indexing" },
      {
        workspace: {
          on: vi.fn(() => ({})),
          getActiveFile: () => null,
        },
      }
    );
    expect(view.getViewType()).toBe(VIEW_TYPE_SEMANTIC_CONNECTIONS);
    expect(view.getDisplayText()).toBe("Semantic Connections");
    expect(view.getIcon()).toBe("git-merge");
    await view.onOpen();
    await view.updateView();
    expect(collectText(view.contentEl).join(" ")).toContain("Open an atomic note");
  });

  it("renders disabled and building states", async () => {
    const current = new TFile("A.md");
    const makeApp = () => ({
      workspace: { on: vi.fn(() => ({})), getActiveFile: () => current },
    });
    const view = makeView(
      {
        isEnabled: () => false,
        isReady: () => false,
        state: () => "disabled",
      },
      makeApp()
    );
    await view.onOpen();
    await view.updateView();
    expect(collectText(view.contentEl).join(" ")).toContain(
      "Semantic search is disabled"
    );

    vi.useFakeTimers();
    const rebuilding = makeView(
      {
        isEnabled: () => true,
        isReady: () => false,
        state: () => "indexing",
        statusString: () => "indexing",
      },
      makeApp()
    );
    await rebuilding.onOpen();
    await rebuilding.updateView();
    expect(collectText(rebuilding.contentEl).join(" ")).toContain(
      "Building semantic index"
    );
    rebuilding.onClose();

    const reindex = vi.fn();
    const failed = makeView(
      {
        isEnabled: () => true,
        isReady: () => false,
        state: () => "unavailable",
        reindex,
        statusString: () => "unavailable",
      },
      makeApp()
    );
    await failed.onOpen();
    await failed.updateView();
    const failedEl = modalDescendants(failed.contentEl).find(
      (child) => child.tagName === "button"
    );
    expect(failedEl?.textContent).toBe("Retry indexing");
    failedEl?.onclick?.();
    expect(reindex).toHaveBeenCalledTimes(1);
    failed.onClose();
  });

  it("renders neighbour results and opens selected notes", async () => {
    const current = new TFile("A.md");
    const neighbor = new TFile("notes/Neighbor.md");
    const openFile = vi.fn();
    const workspace = {
      getActiveFile: () => current,
      getLeaf: () => ({ openFile }),
      on: vi.fn(() => ({})) as unknown,
    };
    const app = {
      workspace,
      vault: {
        getAbstractFileByPath: (path: string) =>
          path === "notes/Neighbor.md" ? neighbor : null,
      },
    };
    const searchByPath = vi.fn(async () => [
      { path: "notes/Neighbor.md", score: 0.912 },
      { path: "missing.md", score: 0.2 },
    ]);
    const view = makeView(
      {
        isEnabled: () => true,
        isReady: () => true,
        state: () => "ready",
        searchByPath: searchByPath as never,
      },
      app
    );
    await view.onOpen();
    await view.updateView();
    const joined = collectText(view.contentEl).join(" ");
    expect(joined).toContain("Neighbor");
    expect(joined).toContain("91.2%");
    const item = modalDescendants(view.contentEl).find(
      (child) => child.className === "semantic-item"
    );
    item?.onclick?.();
    expect(openFile).toHaveBeenCalledWith(neighbor);
  });

  it("shows an error state when the semantic query fails", async () => {
    const current = new TFile("A.md");
    const app = {
      workspace: { on: vi.fn(() => ({})), getActiveFile: () => current },
    };
    vi.useFakeTimers();
    const view = makeView(
      {
        isEnabled: () => true,
        isReady: () => true,
        state: () => "unavailable",
        reindex: vi.fn(),
        searchByPath: vi.fn(async () => {
          throw new Error("model failed");
        }) as never,
        statusString: () => "unavailable",
      },
      app
    );
    await view.onOpen();
    await view.updateView();
    const text = collectText(view.contentEl).join(" ");
    expect(text).toContain("Semantic index unavailable");
    expect(text).toContain("model failed");
    expect(text).toContain("Retry indexing");
    view.onClose();
  });
});
