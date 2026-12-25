/** Agentic tool executors: linked-file listing, file reads, link graph. */

import { App, TFile } from "obsidian";
import type { LinkDirection } from "./contextTypes";
import { HarnessReader } from "../harness/harnessReader";
import type { HarnessReadResult } from "../harness/harnessTypes";
import { resolveIncomingFiles, resolveOutgoingFiles } from "./linkGraph";

export interface ContextToolSettings {
  maxCharsPerFullNote: number;
  thinkingMaxCharsPerFullNote: number;
  harnessResearchCharBudget: number;
}

export interface ToolError {
  error: string;
}

export interface LinkedFilesResult {
  source?: string;
  total?: number;
  message?: string;
  degrees?: {
    degree: number;
    direction: LinkDirection;
    count: number;
    files: { path: string; basename: string }[];
  }[];
}

export interface LinkGraphNode {
  path: string;
  basename: string;
  depth: number;
  in_degree: number;
  out_degree: number;
}

export interface LinkGraphResult {
  source: string;
  source_in_degree: number;
  source_out_degree: number;
  degree: number;
  nodes: LinkGraphNode[];
  total_nodes: number;
}

export interface ContextToolDeps {
  app: App;
  settings: ContextToolSettings;
  thinking?: boolean;
}

export class ContextTools {
  private reader: HarnessReader;
  private readBudgetUsed = 0;

  constructor(private deps: ContextToolDeps) {
    const cap = deps.thinking
      ? deps.settings.thinkingMaxCharsPerFullNote
      : deps.settings.maxCharsPerFullNote;
    this.reader = new HarnessReader(deps.app, {
      previewChars: cap,
      maxChars: cap,
      budgetRemaining: () =>
        Math.max(0, deps.settings.harnessResearchCharBudget - this.readBudgetUsed),
      addBudgetUsed: (delta) => {
        this.readBudgetUsed += delta;
      },
      recordRead: () => undefined,
    });
  }

  private collectLinkedLayers(
    file: TFile,
    degree: number,
    direction: LinkDirection
  ): { path: string; basename: string; depth: number }[] {
    const visited = new Set<string>([file.path]);
    const results: { path: string; basename: string; depth: number }[] = [];
    let currentLayer = [file];
    for (let d = 1; d <= degree; d++) {
      const nextLayer: TFile[] = [];
      for (const current of currentLayer) {
        const neighbors: TFile[] = [];
        if (direction === "outgoing" || direction === "both") {
          for (const dest of resolveOutgoingFiles(this.deps.app, current)) {
            if (!visited.has(dest.path)) {
              visited.add(dest.path);
              neighbors.push(dest);
            }
          }
        }
        if (direction === "incoming" || direction === "both") {
          for (const src of resolveIncomingFiles(this.deps.app, current)) {
            if (!visited.has(src.path)) {
              visited.add(src.path);
              neighbors.push(src);
            }
          }
        }
        for (const neighbor of neighbors) {
          results.push({
            path: neighbor.path,
            basename: neighbor.basename,
            depth: d,
          });
          nextLayer.push(neighbor);
        }
      }
      currentLayer = nextLayer;
    }
    return results;
  }

  private incomingCounts(): Map<string, number> {
    const counts = new Map<string, number>();
    const resolved = this.deps.app.metadataCache.resolvedLinks;
    for (const targets of Object.values(resolved)) {
      for (const targetPath of Object.keys(targets)) {
        counts.set(targetPath, (counts.get(targetPath) ?? 0) + 1);
      }
    }
    return counts;
  }

  async listLinkedFiles(
    path: string,
    degree: number,
    direction: LinkDirection
  ): Promise<LinkedFilesResult | ToolError> {
    const file = this.deps.app.vault.getAbstractFileByPath(path);
    if (!(file instanceof TFile)) {
      return { error: `File not found: ${path}` };
    }

    const results = this.collectLinkedLayers(file, degree, direction);
    if (results.length === 0) {
      return {
        message: `No linked files found at degree ${degree} (${direction}) for "${file.basename}".`,
      };
    }

    const byDepth: Record<number, { path: string; basename: string }[]> = {};
    for (const result of results) {
      if (!byDepth[result.depth]) byDepth[result.depth] = [];
      byDepth[result.depth].push({
        path: result.path,
        basename: result.basename,
      });
    }

    return {
      source: file.basename,
      total: results.length,
      degrees: Object.entries(byDepth)
        .sort(([a], [b]) => Number(a) - Number(b))
        .map(([depth, files]) => ({
          degree: Number(depth),
          direction,
          count: files.length,
          files,
        })),
    };
  }

  async readFile(
    path: string,
    offset = 0,
    chars?: number
  ): Promise<HarnessReadResult | ToolError> {
    return this.reader.readFile(path, offset, chars);
  }

  async getLinkGraph(
    path: string,
    degree: number
  ): Promise<LinkGraphResult | ToolError> {
    const file = this.deps.app.vault.getAbstractFileByPath(path);
    if (!(file instanceof TFile)) {
      return { error: `File not found: ${path}` };
    }

    const layers = this.collectLinkedLayers(file, degree, "both");
    const incoming = this.incomingCounts();
    const nodes = layers.map((entry) => {
      const nodeFile = this.deps.app.vault.getAbstractFileByPath(entry.path);
      const outDegree =
        nodeFile instanceof TFile
          ? resolveOutgoingFiles(this.deps.app, nodeFile).length
          : 0;
      return {
        path: entry.path,
        basename: entry.basename,
        depth: entry.depth,
        in_degree: incoming.get(entry.path) ?? 0,
        out_degree: outDegree,
      };
    });

    return {
      source: file.basename,
      source_in_degree: resolveIncomingFiles(this.deps.app, file).length,
      source_out_degree: resolveOutgoingFiles(this.deps.app, file).length,
      degree,
      nodes,
      total_nodes: nodes.length,
    };
  }
}
