/** Ranked vault search orchestration for HarnessEngine. */

import { App, TFile } from "obsidian";
import type { HarnessIndex } from "./harnessIndex";
import type { SearchHit, SearchMode, SemanticHit } from "./harnessTypes";
import { safeCachedRead } from "../safeRead";
import {
  makeSearchHit,
  matchTitleEntry,
  tokenizeText,
} from "./harnessSearch";

export interface SearchRunnerDeps {
  app: App;
  index: HarnessIndex;
  includedPaths: Set<string>;
  enableSemantic: boolean;
  semanticSearch: (
    query: string,
    limit: number
  ) => Promise<{ ok: boolean; results: SemanticHit[] }>;
  chargeSnippet: (text: string) => string;
}

export interface SearchRunOutcome {
  hits: SearchHit[];
  tookMs: number;
  semanticUsed: boolean;
}

export async function runSearch(
  deps: SearchRunnerDeps,
  query: string,
  mode: SearchMode,
  limit: number
): Promise<SearchRunOutcome> {
  const t0 = performance.now();
  const q = query.trim().toLowerCase();
  if (!q) return { hits: [], tookMs: 0, semanticUsed: false };
  const entries = deps.index.entries();
  const qTag = q.replace(/^#/, "");
  const qWords = tokenizeText(q);
  let semanticUsed = false;

  const scored = new Map<string, SearchHit>();
  const add = (hit: SearchHit) => {
    const prev = scored.get(hit.path);
    if (!prev || hit.score > prev.score) scored.set(hit.path, hit);
  };

  if (mode === "auto" || mode === "title" || mode === "tag") {
    for (const entry of entries) {
      if (deps.includedPaths.has(entry.path)) continue;
      const match = matchTitleEntry(entry, q, qTag, mode);
      if (match) add(makeSearchHit(entry, match.score, match.matchType));
    }
  }

  if ((mode === "auto" || mode === "content") && qWords.length > 0) {
    const contentIndex = await deps.index.ensureContentIndex();
    const candidates = new Map<string, number>();
    for (const word of qWords) {
      const set = contentIndex?.get(word);
      if (!set) continue;
      for (const path of set) {
        if (deps.includedPaths.has(path)) continue;
        candidates.set(path, (candidates.get(path) ?? 0) + 1);
      }
    }
    for (const [path, hits] of candidates) {
      const entry = deps.index.entry(path);
      if (!entry) continue;
      const contentScore = 35 + Math.min(20, hits * 4);
      add(makeSearchHit(entry, contentScore, "content"));
    }
  }

  if ((mode === "auto" || mode === "semantic") && deps.enableSemantic) {
    const sem = await deps.semanticSearch(q, limit);
    semanticUsed = sem.ok;
    if (sem.ok) {
      for (const result of sem.results) {
        if (deps.includedPaths.has(result.path)) continue;
        const entry = deps.index.entry(result.path);
        if (!entry) continue;
        const score = 40 + Math.round(result.score * 60);
        const snippet = deps.chargeSnippet(result.snippet ?? "");
        add(makeSearchHit(entry, score, "semantic", snippet));
      }
    }
  }

  const hits = [...scored.values()]
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);

  for (const hit of hits) {
    if (hit.snippet) continue;
    const file = deps.app.vault.getAbstractFileByPath(hit.path);
    if (file instanceof TFile) {
      const text = await safeCachedRead(deps.app, file, "search snippet");
      if (text !== null) {
        const clean = text.slice(0, 300).replace(/\s+/g, " ").trim();
        hit.snippet = deps.chargeSnippet(clean);
      }
    }
  }

  return { hits, tookMs: performance.now() - t0, semanticUsed };
}
