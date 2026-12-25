/**
 * Harness Engine — on-demand retrieval layer for the DeepSeek plugin.
 *
 * Provides:
 *   - Title / alias / tag index over the whole vault (built once per session)
 *   - Lazily-built content inverted index for full-text search
 *   - Fused ranked search (title, alias, tag, content, local semantic search)
 *   - Preview-first paged file reads with a hard per-run budget + read cache
 */

import { App } from "obsidian";
import type {
  HarnessEngineOptions,
  HarnessStats,
  SearchHit,
  SearchMode,
  SemanticResult,
  SemanticSearcher,
} from "./harnessTypes";
import { HarnessIndex } from "./harnessIndex";
import { HarnessReader } from "./harnessReader";
import { runSemanticSearch, type SemanticLookup } from "./harnessSemantic";
import { runSearch } from "./harnessSearchRunner";

export class HarnessEngine {
  private app: App;
  private budgetLimit: number;
  private semantic: SemanticSearcher | null;
  private enableSemantic: boolean;
  onStatus: (text: string) => void;

  private includedPaths = new Set<string>();
  private index: HarnessIndex;
  private reader: HarnessReader;

  stats: HarnessStats = this.freshStats();

  constructor(app: App, opts: HarnessEngineOptions) {
    this.app = app;
    this.budgetLimit = opts.budgetLimit;
    this.semantic = opts.semantic ?? null;
    this.enableSemantic = opts.enableSemantic;
    this.onStatus = opts.onStatus ?? (() => {});
    this.index = new HarnessIndex(
      app,
      (text) => this.onStatus(text),
      (status) => {
        this.stats.indexStatus = status;
      }
    );
    this.reader = new HarnessReader(app, {
      previewChars: opts.previewChars,
      budgetRemaining: () => this.budgetRemaining(),
      addBudgetUsed: (delta) => {
        this.stats.budgetUsed += delta;
      },
      recordRead: (stat) => {
        this.stats.reads.push(stat);
      },
    });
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

  startRun(options: { includedPaths: Set<string> }): void {
    this.includedPaths = options.includedPaths;
    this.reader.reset();
    this.stats = this.freshStats();
  }

  beginRound(round: number): void {
    this.stats.toolRounds = round;
  }

  recordToolCalls(count: number): void {
    this.stats.toolCalls += count;
  }

  budgetRemaining(): number {
    return Math.max(0, this.budgetLimit - this.stats.budgetUsed);
  }

  recordSnippet(text: string): string {
    const remaining = this.budgetRemaining();
    if (remaining <= 0 || !text) return "";
    const clipped = text.slice(0, Math.min(300, remaining));
    this.stats.budgetUsed += clipped.length;
    return clipped;
  }

  async searchNotes(
    query: string,
    mode: SearchMode = "auto",
    limit = 10
  ): Promise<SearchHit[]> {
    const outcome = await runSearch(
      {
        app: this.app,
        index: this.index,
        includedPaths: this.includedPaths,
        enableSemantic: this.enableSemantic,
        semanticSearch: (q, topK) => this.semanticSearchRaw(q, topK),
        chargeSnippet: (text) => this.recordSnippet(text),
      },
      query,
      mode,
      limit
    );
    this.stats.searches.push({
      query,
      mode,
      hits: outcome.hits.length,
      tookMs: outcome.tookMs,
      semantic: outcome.semanticUsed,
    });
    return outcome.hits;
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
  ): Promise<{ ok: boolean; results: SemanticLookup["results"] }> {
    const lookup = await runSemanticSearch(
      this.semantic,
      this.app,
      query,
      topK
    );
    this.stats.semanticStatus = lookup.status;
    return { ok: lookup.ok, results: lookup.results };
  }

  readFile(path: string, offset = 0, chars?: number) {
    return this.reader.readFile(path, offset, chars);
  }
}
