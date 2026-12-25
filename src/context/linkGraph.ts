/** Obsidian link-graph helpers shared by context building and agent tools. */

import { App, TFile } from "obsidian";

function getLinkReferences(app: App, file: TFile): string[] {
  const cache = app.metadataCache.getFileCache(file);
  return [
    ...(cache?.links ?? []),
    ...(cache?.embeds ?? []),
    ...(cache?.frontmatterLinks ?? []),
  ].map((ref) => ref.link);
}

/** Markdown files directly linked from `file` (deduplicated, stable order). */
export function resolveOutgoingFiles(app: App, file: TFile): TFile[] {
  const seen = new Set<string>();
  const result: TFile[] = [];
  for (const link of getLinkReferences(app, file)) {
    const dest = app.metadataCache.getFirstLinkpathDest(link, file.path);
    if (
      dest instanceof TFile &&
      dest.extension === "md" &&
      !seen.has(dest.path)
    ) {
      seen.add(dest.path);
      result.push(dest);
    }
  }
  return result;
}

/** Markdown files that link to `file` (deduplicated, resolvedLinks order). */
export function resolveIncomingFiles(app: App, file: TFile): TFile[] {
  const seen = new Set<string>();
  const result: TFile[] = [];
  const resolved = app.metadataCache.resolvedLinks;
  for (const [srcPath, targets] of Object.entries(resolved)) {
    if (!targets[file.path] || seen.has(srcPath)) continue;
    const srcFile = app.vault.getAbstractFileByPath(srcPath);
    if (srcFile instanceof TFile && srcFile.extension === "md") {
      seen.add(srcPath);
      result.push(srcFile);
    }
  }
  return result;
}

/** Incoming/outgoing basename lists for a note's degree-2 metadata skeleton. */
export function extractTopologicalEdges(
  app: App,
  file: TFile
): { in_links: string[]; out_links: string[] } {
  const inLinks = new Set(resolveIncomingFiles(app, file).map((f) => f.basename));
  const outLinks = new Set(
    resolveOutgoingFiles(app, file).map((f) => f.basename)
  );
  return { in_links: Array.from(inLinks), out_links: Array.from(outLinks) };
}
