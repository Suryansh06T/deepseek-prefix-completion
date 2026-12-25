import { describe, expect, it, vi } from "vitest";
import { TFile } from "./mocks/obsidian";
import { HarnessEngine } from "../src/harness/harnessEngine";
import { HarnessIndex } from "../src/harness/harnessIndex";
import { HarnessReader } from "../src/harness/harnessReader";
import { runSearch } from "../src/harness/harnessSearchRunner";
import { runSemanticSearch } from "../src/harness/harnessSemantic";
import { safeCachedRead } from "../src/safeRead";
import {
  freshnessBonus,
  makeSearchHit,
  matchTitleEntry,
  tokenizeText,
} from "../src/harness/harnessSearch";
import type { HarnessReadStat, SemanticSearcher } from "../src/harness/harnessTypes";

function makeApp(
  files: { file: TFile; content: string; cache?: Record<string, unknown> }[]
) {
  const byPath = new Map<string, TFile>();
  const contentByPath = new Map<string, string>();
  const cacheByPath = new Map<string, Record<string, unknown>>();
  for (const entry of files) {
    byPath.set(entry.file.path, entry.file);
    contentByPath.set(entry.file.path, entry.content);
    cacheByPath.set(entry.file.path, entry.cache ?? {});
    entry.file.stat.size = entry.content.length;
  }
  const vault = {
    getMarkdownFiles: () => files.map((entry) => entry.file),
    getAbstractFileByPath: (path: string) => byPath.get(path) ?? null,
    cachedRead: vi.fn(async (file: TFile) => contentByPath.get(file.path) ?? ""),
  };
  const metadataCache = {
    getFileCache: (file: TFile) => cacheByPath.get(file.path) ?? {},
  };
  return { vault, metadataCache };
}

describe("HarnessEngine", () => {
  it("ranks title, alias and tag matches and excludes included paths", async () => {
    const now = Date.now();
    const files = [
      {
        file: new TFile("notes/Quantum.md", { mtime: now, size: 10 }),
        content: "Quantum mechanics notes about entanglement.",
        cache: {
          frontmatter: { aliases: ["QM"], tags: ["#physics"] },
          tags: [{ tag: "#quantum" }],
        },
      },
      {
        file: new TFile("notes/Classical.md", { mtime: 0, size: 10 }),
        content: "Classical mechanics.",
        cache: { frontmatter: { tags: ["special"] } },
      },
      {
        file: new TFile("notes/Excluded.md", { mtime: now, size: 10 }),
        content: "Quantum but excluded.",
        cache: { frontmatter: {} },
      },
    ];
    const app = makeApp(files);
    const engine = new HarnessEngine(app as never, {
      budgetLimit: 1000,
      previewChars: 50,
      enableSemantic: false,
    });
    engine.startRun({ includedPaths: new Set(["notes/Excluded.md"]) });

    const exact = await engine.searchNotes("quantum", "title", 5);
    expect(exact[0].path).toBe("notes/Quantum.md");
    expect(exact[0].matchType).toBe("exact-title");
    expect(exact.some((hit) => hit.path === "notes/Excluded.md")).toBe(false);

    const byAlias = await engine.searchNotes("qm", "auto", 5);
    expect(byAlias[0].matchType).toBe("alias");

    const byTag = await engine.searchNotes("#special", "tag", 5);
    expect(byTag[0].matchType).toBe("tag");
    expect(byTag[0].path).toBe("notes/Classical.md");

    const contentHits = await engine.searchNotes("entanglement", "content", 5);
    expect(contentHits.map((hit) => hit.path)).toContain("notes/Quantum.md");
    expect(contentHits[0].snippet).toContain("entanglement");
    expect(engine.stats.searches).toHaveLength(4);
    expect(engine.stats.budgetUsed).toBeGreaterThan(0);
  });

  it("pages file reads, tracks budget and extracts headings", async () => {
    const file = new TFile("notes/Long.md", { size: 40 });
    const content = "# Heading\nSome long body text here.\n## Second";
    const nonMdFile = new TFile("notes/image.png", { size: 1 });
    const app = makeApp([
      { file, content },
      { file: nonMdFile, content: "" },
    ]);
    const engine = new HarnessEngine(app as never, {
      budgetLimit: 12,
      previewChars: 20,
      enableSemantic: false,
    });
    engine.startRun({ includedPaths: new Set() });

    const first = await engine.readFile("notes/Long.md");
    expect("error" in first).toBe(false);
    if (!("error" in first)) {
      expect(first.headings).toEqual(["Heading", "Second"]);
      expect(first.truncated).toBe(true);
      expect(first.budget_used).toBe(12);
      expect(first.budget_remaining).toBe(0);
      expect(first.next_offset).toBe(12);
      expect(first.chars).toBe(12);
    }

    const second = await engine.readFile("notes/Long.md", 12, 20);
    expect(second).toEqual({ error: "research budget exhausted" });
    expect(engine.stats.reads).toHaveLength(1);

    const missing = await engine.readFile("notes/Missing.md");
    expect(missing).toEqual({ error: "File not found: notes/Missing.md" });
    const nonMd = await engine.readFile("notes/image.png");
    expect(nonMd).toEqual({ error: "Not a markdown file: notes/image.png" });
  });

  it("rejects duplicate accounting when reading the same offsets again", async () => {
    const file = new TFile("notes/Note.md", { size: 10 });
    const app = makeApp([{ file, content: "short text" }]);
    const engine = new HarnessEngine(app as never, {
      budgetLimit: 100,
      previewChars: 5,
      enableSemantic: false,
    });
    engine.startRun({ includedPaths: new Set() });
    const first = await engine.readFile("notes/Note.md", 0, 5);
    if (!("error" in first)) expect(first.budget_used).toBe(5);
    const repeated = await engine.readFile("notes/Note.md", 0, 5);
    if (!("error" in repeated)) expect(repeated.budget_used).toBe(5);
    const deeper = await engine.readFile("notes/Note.md", 5, 5);
    if (!("error" in deeper)) expect(deeper.budget_used).toBe(10);
  });

  it("blends semantic results and reports semantic failures", async () => {
    const file = new TFile("notes/Related.md", { size: 10 });
    const app = makeApp([{ file, content: "related content" }]);
    const searcher: SemanticSearcher = {
      searchText: vi.fn(async () => [
        { path: "notes/Related.md", score: 0.8, snippet: "semantic snippet" },
        { path: "notes/Ghost.md", score: 0.5 },
      ]),
      state: () => "ready",
    };
    const engine = new HarnessEngine(app as never, {
      budgetLimit: 100,
      previewChars: 50,
      enableSemantic: true,
      semantic: searcher,
    });
    engine.startRun({ includedPaths: new Set() });
    const results = await engine.searchNotes("anything", "semantic", 5);
    expect(results).toHaveLength(1);
    expect(results[0].path).toBe("notes/Related.md");
    expect(results[0].matchType).toBe("semantic");
    expect(results[0].snippet).toBe("semantic snippet");
    expect(engine.stats.searches[0].semantic).toBe(true);
    expect(engine.stats.semanticStatus).toBe("ready");

    const offline = new HarnessEngine(app as never, {
      budgetLimit: 100,
      previewChars: 50,
      enableSemantic: true,
      semantic: {
        searchText: async () => {
          throw new Error("offline");
        },
        state: () => "ready",
      },
    });
    const failed = await offline.semanticSearch("q");
    expect(failed.ok).toBe(false);
    expect(failed.status).toContain("unavailable");

    const disabled = new HarnessEngine(app as never, {
      budgetLimit: 100,
      previewChars: 50,
      enableSemantic: false,
    });
    const disabledResult = await disabled.semanticSearch("q");
    expect(disabledResult.ok).toBe(false);
    expect(disabledResult.status).toBe("disabled");
  });
});

describe("harness helpers", () => {
  it("tokenizes and matches titles with mode scoping", () => {
    expect(tokenizeText("Alpha-beta 42")).toEqual(["alpha", "beta", "42"]);
    const entry = {
      path: "notes/Quantum.md",
      basename: "Quantum",
      aliases: ["QM"],
      tags: ["physics"],
      mtime: Date.now(),
      size: 10,
    };
    expect(matchTitleEntry(entry, "quantum", "quantum", "title")).toEqual({
      score: 100,
      matchType: "exact-title",
    });
    expect(matchTitleEntry(entry, "qm", "qm", "auto")).toEqual({
      score: 70,
      matchType: "alias",
    });
    expect(matchTitleEntry(entry, "physics", "physics", "tag")).toEqual({
      score: 75,
      matchType: "tag",
    });
    expect(matchTitleEntry(entry, "physics", "physics", "title")).toBeNull();
    expect(freshnessBonus(Date.now())).toBe(3);
    expect(makeSearchHit(entry, 50, "title-prefix").score).toBe(53);
  });

  it("indexes titles/content and reads budgeted pages directly", async () => {
    const file = new TFile("notes/Direct.md", { size: 10 });
    const app = makeApp([
      {
        file,
        content: "# Title\nBody text",
        cache: { frontmatter: { aliases: ["D"] }, tags: [{ tag: "#tag" }] },
      },
    ]);
    const index = new HarnessIndex(
      app as never,
      () => undefined,
      () => undefined
    );
    expect(index.entries()).toHaveLength(1);
    expect(index.entry("notes/Direct.md")?.aliases).toEqual(["D"]);
    const content = await index.ensureContentIndex();
    expect(content?.get("body")?.has("notes/Direct.md")).toBe(true);

    const reads: HarnessReadStat[] = [];
    let used = 0;
    const reader = new HarnessReader(app as never, {
      previewChars: 5,
      budgetRemaining: () => Math.max(0, 10 - used),
      addBudgetUsed: (delta) => {
        used += delta;
      },
      recordRead: (stat) => reads.push(stat),
    });
    const first = await reader.readFile("notes/Direct.md");
    expect("error" in first).toBe(false);
    if (!("error" in first)) {
      expect(first.content).toBe("# Tit");
      expect(first.budget_used).toBe(5);
    }
    expect(reads).toHaveLength(1);
    reader.reset();
  });
});

describe("runSearch", () => {
  it("returns no hits for an empty query", async () => {
    const outcome = await runSearch(
      {
        app: makeApp([]) as never,
        index: new HarnessIndex(
          makeApp([]) as never,
          () => undefined,
          () => undefined
        ),
        includedPaths: new Set(),
        enableSemantic: false,
        semanticSearch: async () => ({ ok: false, results: [] }),
        chargeSnippet: (text) => text,
      },
      "   ",
      "auto",
      5
    );
    expect(outcome.hits).toEqual([]);
    expect(outcome.semanticUsed).toBe(false);
  });
});

describe("runSemanticSearch", () => {
  it("reports disabled status when no searcher is configured", async () => {
    const lookup = await runSemanticSearch(
      null,
      makeApp([]) as never,
      "query",
      3
    );
    expect(lookup).toEqual({ ok: false, results: [], status: "disabled" });
  });
});

describe("safeCachedRead", () => {
  it("returns content or null with logged failure", async () => {
    const file = new TFile("notes/Safe.md", { size: 1 });
    const okApp = makeApp([{ file, content: "text" }]);
    await expect(safeCachedRead(okApp as never, file, "test")).resolves.toBe("text");
    const badApp = {
      vault: {
        cachedRead: async () => {
          throw new Error("read failed");
        },
      },
    };
    await expect(safeCachedRead(badApp as never, file, "test")).resolves.toBeNull();
  });
});
