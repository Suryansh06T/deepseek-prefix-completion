/**
 * Hybrid context builder: topology (N₁ full text, N₂ metadata / promotion),
 * working-buffer mentions, and local semantic neighbours.
 */

import { App, TFile, TFolder } from "obsidian";
import type { CompletionMode } from "../sharedTypes";
import { errorMessage } from "../sharedTypes";
import type { DeepSeekSettings } from "../settings/settingsConfig";
import type { SemanticIndex } from "../semantic/semanticIndex";
import type {
  ContextBuildMode,
  ContextNoteInfo,
  Degree1Note,
  Degree2Metadata,
  HybridContextResult,
  SemanticBridge,
} from "./contextTypes";
import {
  extractTopologicalEdges,
  resolveIncomingFiles,
  resolveOutgoingFiles,
} from "./linkGraph";

export interface HybridContextDeps {
  app: App;
  settings: DeepSeekSettings;
  semantic: SemanticIndex;
}

interface NoteSnippet {
  content: string;
  isTruncated: boolean;
}

interface BufferContextResult {
  context: string;
  notes: ContextNoteInfo[];
}

interface BuildState {
  debugNotes: ContextNoteInfo[];
  includedPaths: Set<string>;
  degree1Incoming: Degree1Note[];
  degree1Outgoing: Degree1Note[];
  degree2Promoted: Degree1Note[];
  degree2Metadata: Degree2Metadata[];
  semanticBridges: SemanticBridge[];
}

const PROMOTION_THRESHOLD = 5;

function isModeProfile(
  mode: CompletionMode | ContextBuildMode
): mode is ContextBuildMode {
  return typeof mode === "object";
}

export class HybridContextBuilder {
  constructor(private deps: HybridContextDeps) {}

  /** Collective working-buffer mentions plus their debug entries. */
  collectBufferContext(currentFile: TFile): BufferContextResult {
    const dirPath = this.deps.settings.bufferDirectory.replace(/\/$/, "");
    const folder = this.deps.app.vault.getAbstractFileByPath(dirPath);
    if (!(folder instanceof TFolder)) return { context: "", notes: [] };

    const bufferFiles = folder.children.filter(
      (f): f is TFile =>
        f instanceof TFile &&
        f.extension === "md" &&
        f.path !== currentFile.path
    );

    if (bufferFiles.length === 0) return { context: "", notes: [] };
    bufferFiles.sort((a, b) => a.stat.mtime - b.stat.mtime);

    let bufferString = "<working_buffer>\n";
    const notes: ContextNoteInfo[] = [];
    for (const file of bufferFiles) {
      const cache = this.deps.app.metadataCache.getFileCache(file);
      const frontmatter = cache?.frontmatter;
      let aliasInfo = "";
      if (frontmatter) {
        const rawAliases: unknown = frontmatter.aliases || frontmatter.alias;
        if (rawAliases) {
          const aliasArray = Array.isArray(rawAliases)
            ? rawAliases
            : [rawAliases];
          aliasInfo = ` (Aliases: ${aliasArray.join(", ")})`;
        }
      }
      const line = `- [[${file.basename}]]${aliasInfo}\n`;
      bufferString += line;
      notes.push({
        path: file.path,
        basename: file.basename,
        source: "buffer",
        charsTaken: line.length,
        totalChars: file.stat.size,
        snippet: line.trim(),
        truncated: true,
        edgeMetadataIncluded: false,
      });
    }
    bufferString += "</working_buffer>\n\n";
    return { context: bufferString, notes };
  }

  private async readSnippet(
    file: TFile,
    cap: number
  ): Promise<NoteSnippet | null> {
    try {
      const fullText = await this.deps.app.vault.cachedRead(file);
      const content = fullText.slice(0, cap);
      return { content, isTruncated: content.length < fullText.length };
    } catch (err) {
      console.warn(`Failed to read note ${file.path} for context`, err);
      return null;
    }
  }

  private degree1Note(file: TFile, snippet: NoteSnippet): Degree1Note {
    return {
      title: file.basename,
      content: snippet.content,
      truncated: snippet.isTruncated,
    };
  }

  private noteInfo(
    file: TFile,
    snippet: NoteSnippet,
    source: ContextNoteInfo["source"],
    extra?: { sharedEdgeCount?: number; similarityScore?: number; charsTaken?: number }
  ): ContextNoteInfo {
    return {
      path: file.path,
      basename: file.basename,
      source,
      sharedEdgeCount: extra?.sharedEdgeCount,
      similarityScore: extra?.similarityScore,
      charsTaken: extra?.charsTaken ?? snippet.content.length + file.basename.length,
      totalChars: file.stat.size,
      snippet: snippet.content.slice(0, 120),
      truncated: snippet.isTruncated,
      edgeMetadataIncluded: source === "topology-degree-2-metadata",
    };
  }

  private addDegree1Note(
    state: BuildState,
    list: Degree1Note[],
    file: TFile,
    snippet: NoteSnippet,
    source: "topology-degree-1-incoming" | "topology-degree-1-outgoing"
  ): void {
    state.debugNotes.push(this.noteInfo(file, snippet, source));
    list.push(this.degree1Note(file, snippet));
  }

  private collectDegree2EdgeCounts(
    allN1: TFile[],
    includedPaths: Set<string>
  ): Map<string, number> {
    const sharedEdgeCounts = new Map<string, number>();
    const bump = (path: string) =>
      sharedEdgeCounts.set(path, (sharedEdgeCounts.get(path) ?? 0) + 1);
    for (const n1File of allN1) {
      for (const dest of resolveOutgoingFiles(this.deps.app, n1File)) {
        if (!includedPaths.has(dest.path)) bump(dest.path);
      }
      for (const f of resolveIncomingFiles(this.deps.app, n1File)) {
        if (!includedPaths.has(f.path)) bump(f.path);
      }
    }
    return sharedEdgeCounts;
  }

  private async collectIncoming(
    state: BuildState,
    startFile: TFile,
    noteCharCap: number
  ): Promise<TFile[]> {
    const incomingFiles: TFile[] = [];
    for (const file of resolveIncomingFiles(this.deps.app, startFile)) {
      if (state.includedPaths.has(file.path)) continue;
      const snippet = await this.readSnippet(file, noteCharCap);
      if (!snippet) continue;
      state.includedPaths.add(file.path);
      incomingFiles.push(file);
      this.addDegree1Note(
        state,
        state.degree1Incoming,
        file,
        snippet,
        "topology-degree-1-incoming"
      );
    }
    return incomingFiles;
  }

  private async collectOutgoing(
    state: BuildState,
    startFile: TFile,
    noteCharCap: number,
    outgoingCap: number
  ): Promise<TFile[]> {
    const candidates = resolveOutgoingFiles(this.deps.app, startFile)
      .filter((dest) => !state.includedPaths.has(dest.path))
      .sort((a, b) => a.basename.localeCompare(b.basename))
      .slice(0, outgoingCap);
    const outgoingFiles: TFile[] = [];
    for (const file of candidates) {
      const snippet = await this.readSnippet(file, noteCharCap);
      if (!snippet) continue;
      state.includedPaths.add(file.path);
      outgoingFiles.push(file);
      this.addDegree1Note(
        state,
        state.degree1Outgoing,
        file,
        snippet,
        "topology-degree-1-outgoing"
      );
    }
    return outgoingFiles;
  }

  private async promoteDegree2(
    state: BuildState,
    allN1Files: TFile[],
    sharedEdgeCounts: Map<string, number>,
    noteCharCap: number
  ): Promise<void> {
    const slotsToFill = PROMOTION_THRESHOLD - allN1Files.length;
    const promotedPaths = [...sharedEdgeCounts.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, slotsToFill)
      .map(([path]) => path);
    for (const path of promotedPaths) {
      const file = this.deps.app.vault.getAbstractFileByPath(path);
      if (!(file instanceof TFile)) continue;
      const snippet = await this.readSnippet(file, noteCharCap);
      if (!snippet) continue;
      state.degree2Promoted.push(this.degree1Note(file, snippet));
      state.debugNotes.push(
        this.noteInfo(file, snippet, "topology-degree-2-promoted", {
          sharedEdgeCount: sharedEdgeCounts.get(path) ?? 0,
          charsTaken: snippet.content.length,
        })
      );
      state.includedPaths.add(path);
    }
  }

  private collectDegree2Metadata(
    state: BuildState,
    sharedEdgeCounts: Map<string, number>
  ): void {
    let d2Count = 0;
    for (const candidatePath of sharedEdgeCounts.keys()) {
      if (d2Count >= this.deps.settings.maxDegree2Notes) break;
      if (state.includedPaths.has(candidatePath)) continue;
      const file = this.deps.app.vault.getAbstractFileByPath(candidatePath);
      if (!(file instanceof TFile)) continue;
      const edges = extractTopologicalEdges(this.deps.app, file);
      state.debugNotes.push({
        path: file.path,
        basename: file.basename,
        source: "topology-degree-2-metadata",
        charsTaken: file.basename.length + 50,
        totalChars: file.stat.size,
        snippet: `[metadata only] in:${edges.in_links.length} out:${edges.out_links.length}`,
        truncated: true,
        edgeMetadataIncluded: true,
      });
      state.degree2Metadata.push({
        title: file.basename,
        content_status: "metadata_only",
        in_links: edges.in_links,
        out_links: edges.out_links,
      });
      state.includedPaths.add(file.path);
      d2Count++;
    }
  }

  private async collectSemantic(
    state: BuildState,
    startFile: TFile,
    noteCharCap: number
  ): Promise<{ semanticStatus: string; semanticSearchMs: number }> {
    if (!this.deps.settings.enableSemanticContext) {
      return { semanticStatus: "disabled", semanticSearchMs: 0 };
    }
    const t0 = performance.now();
    let semanticStatus = "disabled";
    try {
      const fullResults = await this.deps.semantic.searchByPath({
        path: startFile.path,
        topK: this.deps.settings.semanticTopNFull,
        mode: "full",
        timeoutMs: 4000,
      });
      for (const result of fullResults) {
        if (state.includedPaths.has(result.path)) continue;
        const file = this.deps.app.vault.getAbstractFileByPath(result.path);
        if (!(file instanceof TFile)) continue;
        const snippet = await this.readSnippet(file, noteCharCap);
        if (!snippet) continue;
        state.semanticBridges.push({
          type: "full",
          title: file.basename,
          score: result.score,
          content: snippet.content,
          truncated: snippet.isTruncated,
        });
        state.debugNotes.push(
          this.noteInfo(file, snippet, "semantic-full", {
            similarityScore: result.score,
          })
        );
        state.includedPaths.add(result.path);
      }

      const chunkResults = await this.deps.semantic.searchByPath({
        path: startFile.path,
        topK: this.deps.settings.semanticTopNChunks,
        mode: "chunk",
        timeoutMs: 4000,
      });
      for (const result of chunkResults) {
        if (state.includedPaths.has(result.path)) continue;
        const file = this.deps.app.vault.getAbstractFileByPath(result.path);
        if (!(file instanceof TFile)) continue;
        const chunk = result.chunk ?? "";
        state.semanticBridges.push({
          type: "chunk",
          title: file.basename,
          score: result.score,
          content: chunk,
        });
        state.debugNotes.push({
          path: file.path,
          basename: file.basename,
          source: "semantic-chunk",
          similarityScore: result.score,
          charsTaken: chunk.length,
          totalChars: file.stat.size,
          snippet: chunk.slice(0, 120),
          truncated: true,
          edgeMetadataIncluded: false,
        });
        state.includedPaths.add(result.path);
      }
      semanticStatus = this.deps.semantic.statusString();
    } catch (err) {
      const message = errorMessage(err);
      semanticStatus = `unavailable: ${message}`;
      console.warn("Semantic context lookup failed", err);
    }
    return {
      semanticStatus,
      semanticSearchMs: performance.now() - t0,
    };
  }

  async build(
    startFile: TFile,
    mode: CompletionMode | ContextBuildMode = "normal"
  ): Promise<HybridContextResult> {
    const profile: ContextBuildMode = isModeProfile(mode)
      ? mode
      : {
          thinking: mode !== "normal",
          lean: mode === "harness",
        };
    const thinking = profile.thinking;
    const noteCharCap =
      profile.noteCharCap ??
      (thinking
        ? this.deps.settings.thinkingMaxCharsPerFullNote
        : this.deps.settings.maxCharsPerFullNote);
    const outgoingCap =
      profile.outgoingCap ??
      (thinking
        ? this.deps.settings.thinkingMaxOutgoingDegree1Notes
        : this.deps.settings.maxOutgoingDegree1Notes);

    const state: BuildState = {
      debugNotes: [],
      includedPaths: new Set<string>([startFile.path]),
      degree1Incoming: [],
      degree1Outgoing: [],
      degree2Promoted: [],
      degree2Metadata: [],
      semanticBridges: [],
    };

    const incomingFiles = await this.collectIncoming(
      state,
      startFile,
      noteCharCap
    );
    const outgoingFiles = await this.collectOutgoing(
      state,
      startFile,
      noteCharCap,
      outgoingCap
    );

    if (profile.lean) {
      return {
        ...state,
        bufferContextString: "",
        semanticStatus: "lean (on-demand)",
        semanticSearchMs: 0,
      };
    }

    const buffer = this.collectBufferContext(startFile);
    state.debugNotes.push(...buffer.notes);

    const allN1Files = [...incomingFiles, ...outgoingFiles];
    const sharedEdgeCounts = this.collectDegree2EdgeCounts(
      allN1Files,
      state.includedPaths
    );
    if (allN1Files.length < PROMOTION_THRESHOLD) {
      await this.promoteDegree2(
        state,
        allN1Files,
        sharedEdgeCounts,
        noteCharCap
      );
    }
    this.collectDegree2Metadata(state, sharedEdgeCounts);
    const semantic = await this.collectSemantic(state, startFile, noteCharCap);

    return {
      ...state,
      bufferContextString: buffer.context,
      semanticStatus: semantic.semanticStatus,
      semanticSearchMs: semantic.semanticSearchMs,
    };
  }
}
