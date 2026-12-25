/** Preview-first, budgeted markdown file reader for HarnessEngine. */

import { App, TFile } from "obsidian";
import type { HarnessReadResult, HarnessReadStat } from "./harnessTypes";
import { errorMessage } from "../sharedTypes";

const BUDGET_EXHAUSTED = "research budget exhausted";

export interface HarnessReaderOptions {
  previewChars: number;
  maxChars?: number;
  budgetRemaining: () => number;
  addBudgetUsed: (delta: number) => void;
  recordRead: (stat: HarnessReadStat) => void;
}

export class HarnessReader {
  private readCache = new Map<string, string>();
  private coveredRanges = new Map<string, Array<[number, number]>>();

  constructor(private app: App, private opts: HarnessReaderOptions) {}

  reset(): void {
    this.readCache.clear();
    this.coveredRanges.clear();
  }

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

    let full: string;
    try {
      full = await this.readFull(file);
    } catch (err) {
      const message = errorMessage(err);
      return { error: `Failed to read ${path}: ${message}` };
    }

    const start = Math.min(Math.max(0, offset), full.length);
    const requested = Math.max(
      0,
      Math.min(
        chars ?? this.opts.previewChars,
        this.opts.maxChars ?? Number.MAX_SAFE_INTEGER
      )
    );
    const desiredEnd = Math.min(full.length, start + requested);

    return this.finishRead(file, full, start, desiredEnd);
  }

  private coveredBefore(path: string, start: number, end: number): number {
    const ranges = this.coveredRanges.get(path) ?? [];
    let covered = 0;
    for (const [from, to] of ranges) {
      const overlapStart = Math.max(start, from);
      const overlapEnd = Math.min(end, to);
      if (overlapEnd > overlapStart) covered += overlapEnd - overlapStart;
    }
    return covered;
  }

  private markCovered(path: string, start: number, end: number): void {
    const ranges = this.coveredRanges.get(path) ?? [];
    ranges.push([start, end]);
    ranges.sort((a, b) => a[0] - b[0]);
    const merged: Array<[number, number]> = [];
    for (const range of ranges) {
      const last = merged[merged.length - 1];
      if (last && range[0] <= last[1]) {
        last[1] = Math.max(last[1], range[1]);
      } else {
        merged.push([range[0], range[1]]);
      }
    }
    this.coveredRanges.set(path, merged);
  }

  private finishRead(
    file: TFile,
    full: string,
    start: number,
    desiredEnd: number
  ): HarnessReadResult | { error: string } {
    const requestedLength = Math.max(0, desiredEnd - start);
    const alreadyCovered = this.coveredBefore(
      file.path,
      start,
      start + requestedLength
    );
    const newChars = Math.max(0, requestedLength - alreadyCovered);
    const remaining = this.opts.budgetRemaining();
    if (newChars > remaining) {
      if (remaining <= 0) return { error: BUDGET_EXHAUSTED };
      const allowedLength = alreadyCovered + remaining;
      if (allowedLength <= 0) return { error: BUDGET_EXHAUSTED };
      return this.finalizeRead(file, full, start, start + allowedLength);
    }
    return this.finalizeRead(file, full, start, desiredEnd);
  }

  private finalizeRead(
    file: TFile,
    full: string,
    start: number,
    end: number
  ): HarnessReadResult {
    const slice = full.slice(start, end);
    const actualEnd = start + slice.length;
    if (slice.length > 0) {
      const newlyCovered =
        slice.length - this.coveredBefore(file.path, start, actualEnd);
      if (newlyCovered > 0) this.opts.addBudgetUsed(newlyCovered);
      this.markCovered(file.path, start, actualEnd);
    }
    this.opts.recordRead({
      path: file.path,
      offset: start,
      chars: slice.length,
      total: full.length,
    });
    return {
      path: file.path,
      basename: file.basename,
      offset: start,
      chars: slice.length,
      total_chars: full.length,
      truncated: actualEnd < full.length,
      next_offset: actualEnd,
      headings: extractHeadings(full),
      content: slice,
      budget_used: this.totalBudgetUsed(),
      budget_remaining: this.opts.budgetRemaining(),
    };
  }

  private totalBudgetUsed(): number {
    let used = 0;
    for (const ranges of this.coveredRanges.values()) {
      for (const [from, to] of ranges) used += to - from;
    }
    return used;
  }

  private async readFull(file: TFile): Promise<string> {
    const cached = this.readCache.get(file.path);
    if (cached !== undefined) return cached;
    const text = await this.app.vault.cachedRead(file);
    this.readCache.set(file.path, text);
    return text;
  }
}

function extractHeadings(text: string): string[] {
  const headings: string[] = [];
  for (const match of text.matchAll(/^#{1,6}\s+(.+)$/gm)) {
    headings.push(match[1]);
    if (headings.length >= 15) break;
  }
  return headings;
}
