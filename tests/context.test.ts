import { afterEach, describe, expect, it, vi } from "vitest";
import { TFolder, TFile } from "./mocks/obsidian";
import {
  extractTopologicalEdges,
  resolveIncomingFiles,
  resolveOutgoingFiles,
} from "../src/context/linkGraph";
import { HybridContextBuilder } from "../src/context/hybridContext";
import { ContextTools } from "../src/context/contextTools";
import { DEFAULT_SETTINGS, type DeepSeekSettings } from "../src/settings/settingsConfig";
import type { SemanticIndex } from "../src/semantic/semanticIndex";

interface FileSpec {
  path: string;
  content?: string;
  mtime?: number;
  aliases?: string[];
  links?: string[];
  embeds?: string[];
  frontmatterLinks?: string[];
}

function resolveLink(link: string, files: Map<string, FileSpec>): string | null {
  for (const [path] of files) {
    const basename = path.split("/").pop()?.replace(/\.md$/, "");
    if (path === link || basename === link || path === `${link}.md`) {
      return path;
    }
  }
  return null;
}

function buildResolvedLinks(specs: FileSpec[]) {
  const files = new Map(specs.map((spec) => [spec.path, spec]));
  const resolvedLinks: Record<string, Record<string, number>> = {};
  for (const spec of specs) {
    const targets: Record<string, number> = {};
    for (const link of [
      ...(spec.links ?? []),
      ...(spec.embeds ?? []),
      ...(spec.frontmatterLinks ?? []),
    ]) {
      const target = resolveLink(link, files);
      if (target) targets[target] = 1;
    }
    resolvedLinks[spec.path] = targets;
  }
  return resolvedLinks;
}

function buildCaches(specs: FileSpec[]) {
  const caches = new Map<string, Record<string, unknown>>();
  for (const spec of specs) {
    caches.set(spec.path, {
      links: (spec.links ?? []).map((link) => ({ link })),
      embeds: (spec.embeds ?? []).map((link) => ({ link })),
      frontmatterLinks: (spec.frontmatterLinks ?? []).map((link) => ({ link })),
      frontmatter: spec.aliases ? { aliases: spec.aliases } : {},
    });
  }
  return caches;
}

function makeTFiles(specs: FileSpec[]): Map<string, TFile> {
  const tFiles = new Map<string, TFile>();
  for (const spec of specs) {
    const contentLength = (spec.content ?? "").length;
    tFiles.set(
      spec.path,
      new TFile(spec.path, { mtime: spec.mtime, size: contentLength })
    );
  }
  return tFiles;
}

function makeVault(
  specs: FileSpec[],
  files: Map<string, FileSpec>,
  tFiles: Map<string, TFile>,
  folders: Map<string, TFolder>
) {
  return {
    configDir: ".obsidian",
    getMarkdownFiles: () =>
      specs
        .filter((spec) => spec.path.endsWith(".md"))
        .map((spec) => tFiles.get(spec.path) ?? new TFile(spec.path)),
    getAbstractFileByPath: (path: string) =>
      tFiles.get(path) ?? folders.get(path) ?? null,
    cachedRead: vi.fn(async (file: TFile) => files.get(file.path)?.content ?? ""),
  };
}

function makeMetadataCache(
  files: Map<string, FileSpec>,
  tFiles: Map<string, TFile>
) {
  const specs = Array.from(files.values());
  const caches = buildCaches(specs);
  return {
    resolvedLinks: buildResolvedLinks(specs),
    getFileCache: (file: TFile) => caches.get(file.path) ?? {},
    getFirstLinkpathDest: (link: string) => {
      const target = resolveLink(link, files);
      return target ? tFiles.get(target) ?? null : null;
    },
  };
}

function makeContextApp(specs: FileSpec[]) {
  const files = new Map(specs.map((spec) => [spec.path, spec]));
  const tFiles = makeTFiles(specs);
  const folders = new Map<string, TFolder>();
  const vault = makeVault(specs, files, tFiles, folders);
  const metadataCache = makeMetadataCache(files, tFiles);
  return { app: { vault, metadataCache }, vault, metadataCache, tFiles, folders };
}

function settings(overrides?: Partial<DeepSeekSettings>): DeepSeekSettings {
  return {
    ...DEFAULT_SETTINGS,
    enableSemanticContext: false,
    ...(overrides ?? {}),
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("linkGraph", () => {
  it("resolves outgoing and incoming markdown links", () => {
    const { app, tFiles, folders } = makeContextApp([
      { path: "A.md", links: ["B", "Missing"], embeds: ["Folder/C"], frontmatterLinks: ["D"] },
      { path: "B.md", content: "B" },
      { path: "Folder/C.md", content: "C" },
      { path: "D.md", content: "D" },
      { path: "Image.png" },
    ]);
    folders.set("Folder", new TFolder("Folder"));
    const a = tFiles.get("A.md")!;
    const outgoing = resolveOutgoingFiles(app as never, a).map((file) => file.path);
    expect(outgoing).toEqual(["B.md", "Folder/C.md", "D.md"]);

    const incoming = resolveIncomingFiles(app as never, tFiles.get("B.md")!).map(
      (file) => file.path
    );
    expect(incoming).toEqual(["A.md"]);

    const edges = extractTopologicalEdges(app as never, a);
    expect([...edges.out_links].sort((a, b) => a.localeCompare(b))).toEqual(["B", "C", "D"]);
    expect(edges.in_links).toEqual([]);
  });
});

describe("HybridContextBuilder", () => {
  it("builds working-buffer context sorted oldest to newest with aliases", () => {
    const { app, tFiles, folders } = makeContextApp([
      { path: "Current.md", content: "current" },
      { path: "Buffer/Old.md", content: "old", mtime: 10, aliases: ["Old Alias"] },
      { path: "Buffer/New.md", content: "new", mtime: 20 },
    ]);
    const folder = new TFolder("Buffer");
    folder.children = [tFiles.get("Buffer/New.md")!, tFiles.get("Buffer/Old.md")!];
    folders.set("Buffer", folder);
    const builder = new HybridContextBuilder({
      app: app as never,
      settings: settings({ bufferDirectory: "Buffer/" }),
      semantic: {} as SemanticIndex,
    });
    const { context: buffer, notes } = builder.collectBufferContext(
      tFiles.get("Current.md")!
    );
    expect(buffer).toContain("<working_buffer>");
    expect(buffer.indexOf("Old]]")).toBeLessThan(buffer.indexOf("New]]"));
    expect(buffer).toContain("Aliases: Old Alias");
    expect(notes).toHaveLength(2);

    const missingBuilder = new HybridContextBuilder({
      app: app as never,
      settings: settings({ bufferDirectory: "Nope/" }),
      semantic: {} as SemanticIndex,
    });
    expect(
      missingBuilder.collectBufferContext(tFiles.get("Current.md")!).context
    ).toBe("");
  });

  it("returns lean degree-1 context and caps outgoing notes", async () => {
    const { app, tFiles } = makeContextApp([
      { path: "Start.md", links: ["B", "A"], content: "start" },
      { path: "Incoming.md", links: ["Start"], content: "Incoming full content" },
      { path: "A.md", content: "A content" },
      { path: "B.md", content: "B content" },
    ]);
    const builder = new HybridContextBuilder({
      app: app as never,
      settings: settings({
        maxCharsPerFullNote: 8,
        thinkingMaxCharsPerFullNote: 8,
        maxOutgoingDegree1Notes: 1,
        thinkingMaxOutgoingDegree1Notes: 1,
      }),
      semantic: {} as SemanticIndex,
    });
    const result = await builder.build(tFiles.get("Start.md")!, "harness");
    const incoming = result.degree1Incoming;
    const outgoing = result.degree1Outgoing;
    expect(incoming).toHaveLength(1);
    expect(incoming[0].title).toBe("Incoming");
    expect(incoming[0].content).toBe("Incoming");
    expect(incoming[0].truncated).toBe(true);
    expect(outgoing.map((note) => note.title)).toEqual(["A"]);
    expect(result.degree2Metadata).toEqual([]);
    expect(result.semanticBridges).toEqual([]);
    expect(result.semanticStatus).toBe("lean (on-demand)");
    expect(result.semanticSearchMs).toBe(0);
    expect(result.includedPaths.has("Incoming.md")).toBe(true);
    expect(result.debugNotes.map((note) => note.source)).toContain(
      "topology-degree-1-incoming"
    );
  });

  it("promotes degree-2 nodes when degree-1 is sparse and limits metadata", async () => {
    const { app, tFiles } = makeContextApp([
      { path: "Start.md", links: ["N1"], content: "start" },
      { path: "N1.md", links: ["CandGood", "CandGood2", "MetaOnly"], content: "n1" },
      { path: "Other.md", links: ["CandGood"], content: "other" },
      { path: "CandGood.md", content: "good" },
      { path: "CandGood2.md", content: "good2" },
      { path: "MetaOnly.md", content: "meta" },
    ]);
    const builder = new HybridContextBuilder({
      app: app as never,
      settings: settings({ maxDegree2Notes: 2 }),
      semantic: {} as SemanticIndex,
    });
    const result = await builder.build(tFiles.get("Start.md")!, "normal");
    expect(
      result.degree2Promoted.some((note) => note.title === "CandGood")
    ).toBe(true);
    expect(result.includedPaths.has("CandGood.md")).toBe(true);
    expect(result.semanticStatus).toBe("disabled");
    const meta = result.degree2Metadata;
    expect(meta.length).toBeLessThanOrEqual(2);
  });

  it("adds semantic full and chunk bridges when enabled", async () => {
    const { app, tFiles } = makeContextApp([
      { path: "Start.md", content: "start" },
      { path: "Full.md", content: "Full semantic content" },
      { path: "Chunk.md", content: "Chunk content" },
    ]);
    const searchByPath = vi.fn(async (options: { mode?: string }) =>
      options.mode === "full"
        ? [{ path: "Full.md", score: 0.9 }]
        : [{ path: "Chunk.md", score: 0.7, chunk: "chunk snippet" }]
    );
    const semantic = {
      searchByPath,
      statusString: () => "wasm q8",
    } as unknown as SemanticIndex;
    const builder = new HybridContextBuilder({
      app: app as never,
      settings: settings({
        enableSemanticContext: true,
        semanticTopNFull: 3,
        semanticTopNChunks: 2,
      }),
      semantic,
    });
    const result = await builder.build(tFiles.get("Start.md")!, "normal");
    expect(searchByPath).toHaveBeenCalledTimes(2);
    expect(result.semanticStatus).toBe("wasm q8");
    expect(result.semanticBridges.map((bridge) => bridge.title)).toContain("Full");
    expect(result.semanticBridges.map((bridge) => bridge.content)).toContain(
      "chunk snippet"
    );
    expect(result.debugNotes.map((note) => note.source)).toEqual(
      expect.arrayContaining(["semantic-full", "semantic-chunk"])
    );
  });
});

describe("ContextTools", () => {
  it("lists linked files across degrees and directions", async () => {
    const { app } = makeContextApp([
      { path: "A.md", links: ["B"] },
      { path: "B.md", links: ["C"] },
      { path: "C.md" },
      { path: "Root.md", links: ["A"] },
    ]);
    const tools = new ContextTools({ app: app as never, settings: settings() });
    const outgoing = await tools.listLinkedFiles("A.md", 2, "outgoing");
    expect(outgoing).toMatchObject({ total: 2 });
    if ("degrees" in outgoing && outgoing.degrees) {
      expect(outgoing.degrees.map((entry) => entry.degree)).toEqual([1, 2]);
    }

    const incoming = await tools.listLinkedFiles("A.md", 1, "incoming");
    if ("degrees" in incoming && incoming.degrees) {
      expect(incoming.degrees[0].files[0].basename).toBe("Root");
    }

    const none = await tools.listLinkedFiles("C.md", 1, "outgoing");
    expect(none).toMatchObject({
      message: expect.stringContaining("No linked files found"),
    });
    expect(await tools.listLinkedFiles("Nope.md", 1, "both")).toEqual({
      error: "File not found: Nope.md",
    });
  });

  it("reads markdown files and rejects missing or non-markdown paths", async () => {
    const { app } = makeContextApp([
      { path: "A.md", content: "0123456789" },
      { path: "Image.png", content: "png" },
    ]);
    const tools = new ContextTools({
      app: app as never,
      settings: settings({
        maxCharsPerFullNote: 4,
        thinkingMaxCharsPerFullNote: 6,
      }),
    });
    const result = await tools.readFile("A.md");
    expect(result).toMatchObject({
      content: "0123",
      chars: 4,
      total_chars: 10,
      next_offset: 4,
      truncated: true,
    });
    const paged = await tools.readFile("A.md", 2, 4);
    expect(paged).toMatchObject({ content: "2345", next_offset: 6 });
    const thinkingTools = new ContextTools({
      app: app as never,
      settings: settings({
        maxCharsPerFullNote: 4,
        thinkingMaxCharsPerFullNote: 6,
      }),
      thinking: true,
    });
    const thinkingRead = await thinkingTools.readFile("A.md");
    expect(thinkingRead).toMatchObject({ content: "012345" });
    expect(await tools.readFile("Image.png")).toEqual({
      error: "Not a markdown file: Image.png",
    });
    expect(await tools.readFile("Missing.md")).toEqual({
      error: "File not found: Missing.md",
    });
  });

  it("reports link graph degrees", async () => {
    const { app } = makeContextApp([
      { path: "A.md", links: ["B"] },
      { path: "B.md", links: ["A"] },
    ]);
    const tools = new ContextTools({ app: app as never, settings: settings() });
    const graph = await tools.getLinkGraph("A.md", 1);
    expect(graph).toMatchObject({
      source_in_degree: 1,
      source_out_degree: 1,
      total_nodes: 1,
    });
    if ("nodes" in graph) {
      expect(graph.nodes[0]).toMatchObject({
        basename: "B",
        in_degree: 1,
        out_degree: 1,
      });
    }
    expect(await tools.getLinkGraph("Nope.md", 1)).toEqual({
      error: "File not found: Nope.md",
    });
  });
});
