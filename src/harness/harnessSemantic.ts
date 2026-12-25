/** Semantic-search adapter used by HarnessEngine. */

import { App, TFile } from "obsidian";
import type { SemanticHit, SemanticSearcher } from "./harnessTypes";
import { errorMessage } from "../sharedTypes";

export interface SemanticLookup {
  ok: boolean;
  results: SemanticHit[];
  status: string;
}

export async function runSemanticSearch(
  searcher: SemanticSearcher | null,
  app: App,
  query: string,
  topK: number
): Promise<SemanticLookup> {
  if (!searcher) {
    return { ok: false, results: [], status: "disabled" };
  }
  try {
    const raw = await searcher.searchText({ query, topK, timeoutMs: 4000 });
    const status = searcher.state();
    if (status === "unavailable" || status === "disabled") {
      return { ok: false, results: [], status };
    }
    const results: SemanticHit[] = [];
    for (const result of raw) {
      const file = app.vault.getAbstractFileByPath(result.path);
      results.push({
        path: result.path,
        basename:
          file instanceof TFile
            ? file.basename
            : result.path.split("/").pop() ?? result.path,
        score: result.score,
        snippet: result.snippet,
      });
    }
    return { ok: true, results, status };
  } catch (err) {
    const message = errorMessage(err);
    console.warn("Harness semantic search failed", err);
    return { ok: false, results: [], status: `unavailable: ${message}` };
  }
}
