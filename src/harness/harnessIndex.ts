/** Vault title and content indexes owned by HarnessEngine. */

import { App, TFile } from "obsidian";
import type { TitleEntry } from "./harnessTypes";
import { tokenizeText } from "./harnessSearch";
import { safeCachedRead } from "../safeRead";

export class HarnessIndex {
  private titleEntries: TitleEntry[] | null = null;
  private titleByPath = new Map<string, TitleEntry>();
  private contentIndex: Map<string, Set<string>> | null = null;
  private contentBuildPromise: Promise<void> | null = null;

  constructor(
    private app: App,
    private onStatus: (text: string) => void,
    private onIndexStatus: (status: string) => void
  ) {}

  ensureTitleIndex(): void {
    if (this.titleEntries) return;
    this.onStatus("building vault title index…");
    const files = this.app.vault.getMarkdownFiles();
    this.titleEntries = files.map((file) => this.buildTitleEntry(file));
    this.titleByPath = new Map(
      this.titleEntries.map((entry) => [entry.path, entry])
    );
    this.onStatus("");
  }

  entries(): TitleEntry[] {
    this.ensureTitleIndex();
    return this.titleEntries ?? [];
  }

  entry(path: string): TitleEntry | undefined {
    this.ensureTitleIndex();
    return this.titleByPath.get(path);
  }

  private buildTitleEntry(file: TFile): TitleEntry {
    const cache = this.app.metadataCache.getFileCache(file);
    const fm = cache?.frontmatter;

    let aliases: string[] = [];
    const rawAliases: unknown = fm?.aliases ?? fm?.alias;
    if (Array.isArray(rawAliases)) aliases = rawAliases.map(String);
    else if (typeof rawAliases === "string") aliases = [rawAliases];

    let tags: string[] = [];
    const rawTags: unknown = fm?.tags ?? fm?.tag;
    if (Array.isArray(rawTags)) tags = rawTags.map(String);
    else if (typeof rawTags === "string") tags = [rawTags];
    if (cache?.tags) {
      for (const tag of cache.tags) {
        const normalized = tag.tag.replace(/^#/, "");
        if (!tags.includes(normalized)) tags.push(normalized);
      }
    }

    return {
      path: file.path,
      basename: file.basename,
      aliases,
      tags,
      mtime: file.stat.mtime,
      size: file.stat.size,
    };
  }

  async ensureContentIndex(): Promise<Map<string, Set<string>> | null> {
    if (this.contentIndex) return this.contentIndex;
    if (!this.contentBuildPromise) {
      this.contentBuildPromise = this.buildContentIndex().catch((err) => {
        this.contentBuildPromise = null;
        throw err;
      });
    }
    await this.contentBuildPromise;
    return this.contentIndex;
  }

  private async buildContentIndex(): Promise<void> {
    this.onIndexStatus("building");
    const files = this.app.vault.getMarkdownFiles();
    const index = new Map<string, Set<string>>();
    this.onStatus(`indexing vault for content search (0/${files.length})…`);
    for (let i = 0; i < files.length; i++) {
      const file = files[i];
      const text = await safeCachedRead(this.app, file, "content index");
      if (text === null) continue;
      for (const token of tokenizeText(text)) {
        let set = index.get(token);
        if (!set) {
          set = new Set();
          index.set(token, set);
        }
        set.add(file.path);
      }
      if (i % 250 === 249 || i === files.length - 1) {
        this.onStatus(
          `indexing vault for content search (${i + 1}/${files.length})…`
        );
      }
    }
    this.contentIndex = index;
    this.onIndexStatus("ready");
    this.onStatus("");
  }
}
