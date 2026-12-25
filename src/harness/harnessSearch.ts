/** Pure search-matching and scoring helpers for HarnessEngine. */

import type { SearchHit, SearchMode, TitleEntry } from "./harnessTypes";

const MS_PER_DAY = 86_400_000;

export interface TitleMatch {
  score: number;
  matchType: SearchHit["matchType"];
}

export function tokenizeText(text: string): string[] {
  return text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
}

export function freshnessBonus(mtime: number): number {
  const ageDays = (Date.now() - mtime) / MS_PER_DAY;
  if (ageDays < 30) return 3;
  if (ageDays < 180) return 1;
  return 0;
}

export function matchTitleEntry(
  entry: TitleEntry,
  q: string,
  qTag: string,
  mode: SearchMode
): TitleMatch | null {
  if (mode === "tag") {
    return entry.tags.some((tag) => tag.toLowerCase() === qTag)
      ? { score: 75, matchType: "tag" }
      : null;
  }
  const bn = entry.basename.toLowerCase();
  if (bn === q || bn === qTag) return { score: 100, matchType: "exact-title" };
  if (bn.startsWith(q) || bn.startsWith(qTag)) {
    return { score: 80, matchType: "title-prefix" };
  }
  if (entry.aliases.some((alias) => alias.toLowerCase().includes(q))) {
    return { score: 70, matchType: "alias" };
  }
  if (mode === "auto" && entry.tags.some((tag) => tag.toLowerCase() === qTag)) {
    return { score: 75, matchType: "tag" };
  }
  if (bn.includes(q) || bn.includes(qTag)) {
    return { score: 60, matchType: "title-contains" };
  }
  return null;
}

export function makeSearchHit(
  entry: TitleEntry,
  score: number,
  matchType: SearchHit["matchType"],
  snippet = ""
): SearchHit {
  return {
    path: entry.path,
    basename: entry.basename,
    aliases: entry.aliases,
    score: score + freshnessBonus(entry.mtime),
    matchType,
    tags: entry.tags,
    size: entry.size,
    snippet,
    mtime: entry.mtime,
  };
}
