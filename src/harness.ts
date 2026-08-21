/**
 * Harness Engine — on-demand retrieval layer for the DeepSeek plugin.
 *
 * Provides:
 *   - Title / alias / tag index over the whole vault (built once per session)
 *   - Lazily-built content inverted index for full-text search
 *   - Fused ranked search (title, alias, tag, content, semantic-from-daemon)
 *   - Preview-first paged file reads with per-run budget + read cache
 *
 * The "harness capability" mirrors agentic CLI harnesses (opencode, Claude
 * Code): the model searches, ranks, previews, and pages — never blind-reads.
 */

import { App, TFile } from "obsidian";

// ─────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────

export interface SearchHit {
  path: string;
  basename: string;
  aliases: string[];
  score: number;
  matchType:
    | "exact-title"
    | "title-prefix"
    | "alias"
    | "tag"
    | "title-contains"
    | "content"
    | "semantic";
  tags: string[];
  size: number;
  snippet: string;
  mtime: number;
}

export interface HarnessReadResult {
  path: string;
  basename: string;
  offset: number;
  chars: number;
  totalChars: number;
  truncated: boolean;
  nextOffset: number;
  headings: string[];
  content: string;
  budgetUsed: number;
  budgetRemaining: number;
}

export interface HarnessSearchStat {
  query: string;
  mode: string;
  hits: number;
  tookMs: number;
  semantic: boolean;
}

export interface HarnessReadStat {
  path: string;
  offset: number;
  chars: number;
  total: number;
}

export interface HarnessStats {
  searches: HarnessSearchStat[];
  reads: HarnessReadStat[];
  budgetUsed: number;
  toolRounds: number;
  toolCalls: number;
  semanticStatus: string;
  indexStatus: string;
}

export interface SemanticHit {
  path: string;
  basename: string;
  score: number;
  snippet?: string;
}

export interface SemanticResult {
  ok: boolean;
  status: string;
  results: SemanticHit[];
}

// ─────────────────────────────────────────────
// Engine
// ─────────────────────────────────────────────

interface TitleEntry {
  path: string;
  basename: string;
  aliases: string[];
  tags: string[];
  mtime: number;
  size: number;
}

export interface HarnessEngineOptions {
  budgetLimit: number;
  previewChars: number;
  backendPort: number;
  enableSemantic: boolean;
  onStatus?: (text: string) => void;
}

export class HarnessEngine {
  private app: App;
  private budgetLimit: number;
  private previewChars: number;
  private backendPort: number;
  private enableSemantic: boolean;
  onStatus: (text: string) => void;

  private titleEntries: TitleEntry[] | null = null;
  private contentIndex: Map<string, Set<string>> | null = null;
  private contentReady = false;
  private contentBuilding = false;
  private contentBuildPromise: Promise<void> | null = null;

  private readCache = new Map<string, string>();
  private budgetByPath = new Map<string, number>();
  private includedPaths = new Set<string>();

  stats: HarnessStats = this.freshStats();

  constructor(app: App, opts: HarnessEngineOptions) {
    this.app = app;
    this.budgetLimit = opts.budgetLimit;
    this.previewChars = opts.previewChars;
    this.backendPort = opts.backendPort;
    this.enableSemantic = opts.enableSemantic;
    this.onStatus = opts.onStatus ?? (() => {});
  }

  private freshStats(): HarnessStats {
    return {
      searches: [],
      reads: [],
      budgetUsed: 0,
      toolRounds: 0,
      toolCalls: 0,
      semanticStatus: "idle",
      indexStatus: "unbuilt",
    };
  }

  reset(budgetLimit: number, includedPaths: Set<string>): void {
    this.budgetLimit = budgetLimit;
    this.includedPaths = includedPaths;
    this.readCache.clear();
    this.budgetByPath.clear();
    this.stats = this.freshStats();
  }

  budgetRemaining(): number {
    return Math.max(0, this.budgetLimit - this.stats.budgetUsed);
  }

  // ── Indexing ─────────────────────────────────

  private ensureTitleIndex(): void {
    if (this.titleEntries) return;
    this.onStatus("building vault title index…");
    const files = this.app.vault.getMarkdownFiles();
    this.titleEntries = files.map((f) => {
      const cache = this.app.metadataCache.getFileCache(f);
      const fm = cache?.frontmatter;

      let aliases: string[] = [];
      const rawAliases = fm?.aliases ?? fm?.alias;
      if (Array.isArray(rawAliases)) aliases = rawAliases.map(String);
      else if (typeof rawAliases === "string") aliases = [rawAliases];

      let tags: string[] = [];
      const rawTags = fm?.tags ?? fm?.tag;
      if (Array.isArray(rawTags)) tags = rawTags.map(String);
      else if (typeof rawTags === "string") tags = [rawTags];
      if (cache?.tags) {
        for (const t of cache.tags) {
          const s = t.tag.replace(/^#/, "");
          if (!tags.includes(s)) tags.push(s);
        }
      }

      return {
        path: f.path,
        basename: f.basename,
        aliases,
        tags,
        mtime: f.stat.mtime,
        size: f.stat.size,
      };
    });
    this.onStatus("");
  }

  async ensureContentIndex(): Promise<void> {
    if (this.contentReady) return;
    if (this.contentBuilding && this.contentBuildPromise) {
      await this.contentBuildPromise;
      return;
    }
    this.contentBuilding = true;
    this.contentBuildPromise = this.buildContentIndex();
    await this.contentBuildPromise;
  }

  private async buildContentIndex(): Promise<void> {
    this.stats.indexStatus = "building";
    const files = this.app.vault.getMarkdownFiles();
    this.contentIndex = new Map();
    this.onStatus(`indexing vault for content search (0/${files.length})…`);
    for (let i = 0; i < files.length; i++) {
      const f = files[i];
      try {
        const text = await this.app.vault.cachedRead(f);
        for (const w of this.tokenize(text)) {
          let set = this.contentIndex.get(w);
          if (!set) {
            set = new Set();
            this.contentIndex.set(w, set);
          }
          set.add(f.path);
        }
      } catch (e) {}
      if (i % 250 === 249 || i === files.length - 1) {
        this.onStatus(`indexing vault for content search (${i + 1}/${files.length})…`);
      }
    }
    this.contentReady = true;
    this.contentBuilding = false;
    this.stats.indexStatus = "ready";
    this.onStatus("");
  }

  private tokenize(text: string): string[] {
    return text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  }

  // ── Search ───────────────────────────────────

  async searchNotes(
    query: string,
    mode: "auto" | "title" | "content" | "tag" | "semantic" = "auto",
    limit = 10
  ): Promise<SearchHit[]> {
    const t0 = performance.now();
    this.ensureTitleIndex();
    const q = query.trim().toLowerCase();
    const qTag = q.replace(/^#/, "").toLowerCase();
    const qWords = this.tokenize(q);
    let semanticUsed = false;

    const scored = new Map<string, SearchHit>();
    const add = (hit: SearchHit) => {
      const prev = scored.get(hit.path);
      if (!prev || hit.score > prev.score) scored.set(hit.path, hit);
    };

    // Title / alias / tag pass
    if (mode === "auto" || mode === "title" || mode === "tag") {
      for (const e of this.titleEntries!) {
        if (this.includedPaths.has(e.path)) continue;
        const bn = e.basename.toLowerCase();
        let score = 0;
        let matchType: SearchHit["matchType"] = "title-contains";

        if (bn === q || bn === qTag) {
          score = 100;
          matchType = "exact-title";
        } else if (bn.startsWith(q) || bn.startsWith(qTag)) {
          score = 80;
          matchType = "title-prefix";
        } else if (e.aliases.some((a) => a.toLowerCase().includes(q))) {
          score = 70;
          matchType = "alias";
        } else if (e.tags.some((t) => t.toLowerCase() === qTag)) {
          score = 75;
          matchType = "tag";
        } else if (bn.includes(q) || bn.includes(qTag)) {
          score = 60;
          matchType = "title-contains";
        }

        if (score > 0) {
          add({
            path: e.path,
            basename: e.basename,
            aliases: e.aliases,
            score: score + this.freshnessBonus(e.mtime),
            matchType,
            tags: e.tags,
            size: e.size,
            snippet: "",
            mtime: e.mtime,
          });
        }
      }
    }

    // Content pass (lazy index)
    if (mode === "auto" || mode === "content") {
      if (qWords.length > 0) {
        await this.ensureContentIndex();
        if (this.contentIndex) {
          const candidates = new Map<string, number>();
          for (const w of qWords) {
            const set = this.contentIndex.get(w);
            if (set) {
              for (const p of set) {
                if (this.includedPaths.has(p)) continue;
                candidates.set(p, (candidates.get(p) ?? 0) + 1);
              }
            }
          }
          const entries = this.titleEntries!;
          for (const [p, hits] of candidates) {
            const e = entries.find((te) => te.path === p);
            if (!e) continue;
            const contentScore = 35 + Math.min(20, hits * 4);
            add({
              path: p,
              basename: e.basename,
              aliases: e.aliases,
              score: contentScore + this.freshnessBonus(e.mtime),
              matchType: "content",
              tags: e.tags,
              size: e.size,
              snippet: "",
              mtime: e.mtime,
            });
          }
        }
      }
    }

    // Semantic pass (daemon, blended)
    if (mode === "auto" || mode === "semantic") {
      if (this.enableSemantic) {
        const sem = await this.semanticSearchRaw(q, limit);
        semanticUsed = sem.ok;
        if (sem.ok) {
          for (const r of sem.results) {
            const e = this.titleEntries!.find((te) => te.path === r.path);
            if (!e) continue;
            const score = 40 + Math.round(r.score * 60);
            add({
              path: r.path,
              basename: r.basename,
              aliases: e.aliases,
              score,
              matchType: "semantic",
              tags: e.tags,
              size: e.size,
              snippet: r.snippet ?? "",
              mtime: e.mtime,
            });
          }
        }
      }
    }

    const results = [...scored.values()]
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);

    // Lazy snippets for the top hits (cheap, only reads when needed)
    for (const hit of results) {
      if (hit.snippet) continue;
      const f = this.app.vault.getAbstractFileByPath(hit.path);
      if (f instanceof TFile) {
        try {
          const t = await this.app.vault.cachedRead(f);
          hit.snippet = t.slice(0, 300).replace(/\s+/g, " ").trim();
        } catch (e) {}
      }
    }

    this.stats.searches.push({
      query,
      mode,
      hits: results.length,
      tookMs: performance.now() - t0,
      semantic: semanticUsed,
    });
    return results;
  }

  async semanticSearch(query: string, topK = 5): Promise<SemanticResult> {
    const sem = await this.semanticSearchRaw(query, topK);
    return {
      ok: sem.ok,
      status: sem.ok ? "ok" : this.stats.semanticStatus,
      results: sem.results,
    };
  }

  private async semanticSearchRaw(
    query: string,
    topK: number
  ): Promise<{ ok: boolean; results: SemanticHit[] }> {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 4000);
      const res = await fetch(
        `http://127.0.0.1:${this.backendPort}/search_text?q=${encodeURIComponent(
          query
        )}&top_k=${topK}`,
        { signal: controller.signal }
      );
      clearTimeout(timer);
      if (!res.ok) {
        this.stats.semanticStatus = "daemon-unavailable";
        return { ok: false, results: [] };
      }
      const raw: { path?: string; score?: number; snippet?: string }[] =
        await res.json();
      this.stats.semanticStatus = "ok";
      const results: SemanticHit[] = [];
      for (const r of raw) {
        if (!r.path) continue;
        const f = this.app.vault.getAbstractFileByPath(r.path);
        results.push({
          path: r.path,
          basename: f instanceof TFile ? f.basename : r.path.split("/").pop() ?? r.path,
          score: typeof r.score === "number" ? r.score : 0,
          snippet: r.snippet,
        });
      }
      return { ok: true, results };
    } catch (e) {
      this.stats.semanticStatus = "offline";
      return { ok: false, results: [] };
    }
  }

  // ── Reads ────────────────────────────────────

  async readFile(
    path: string,
    offset = 0,
    chars?: number
  ): Promise<HarnessReadResult | { error: string }> {
    const file = this.app.vault.getAbstractFileByPath(path);
    if (!(file instanceof TFile)) {
      return { error: `File not found: ${path}` };
    }
    if (file.extension !== "md") {
      return { error: `Not a markdown file: ${path}` };
    }

    const full = await this.readFull(file);
    const charsToRead = chars ?? this.previewChars;
    const start = Math.max(0, offset);
    const slice = full.slice(start, start + charsToRead);
    const end = start + slice.length;

    const prev = this.budgetByPath.get(path) ?? 0;
    if (end > prev) {
      this.stats.budgetUsed += end - prev;
      this.budgetByPath.set(path, end);
    }

    this.stats.reads.push({
      path,
      offset: start,
      chars: slice.length,
      total: full.length,
    });

    return {
      path,
      basename: file.basename,
      offset: start,
      chars: slice.length,
      totalChars: full.length,
      truncated: end < full.length,
      nextOffset: end,
      headings: this.extractHeadings(full),
      content: slice,
      budgetUsed: this.stats.budgetUsed,
      budgetRemaining: this.budgetRemaining(),
    };
  }

  private async readFull(file: TFile): Promise<string> {
    const cached = this.readCache.get(file.path);
    if (cached !== undefined) return cached;
    const text = await this.app.vault.cachedRead(file);
    this.readCache.set(file.path, text);
    return text;
  }

  private extractHeadings(text: string): string[] {
    const headings: string[] = [];
    for (const m of text.matchAll(/^#{1,6}\s+(.+)$/gm)) {
      headings.push(m[1]);
      if (headings.length >= 15) break;
    }
    return headings;
  }

  // ── Scoring helpers ──────────────────────────

  private freshnessBonus(mtime: number): number {
    const ageDays = (Date.now() - mtime) / 86400000;
    if (ageDays < 30) return 3;
    if (ageDays < 180) return 1;
    return 0;
  }
}
