/**
 * Vault event bridge for SemanticIndex: tracks create/modify/delete/rename
 * events, debounces them, and updates the vector store incrementally.
 */

import { App, EventRef, TFile } from "obsidian";
import type { FileMeta } from "./semanticTypes";
import type { VectorStore } from "../embedding/vectorStore";
import { errorMessage } from "../sharedTypes";

export interface VaultSyncDeps {
  app: App;
  store: VectorStore;
  fileMeta: Map<string, FileMeta>;
  isActive: () => boolean;
  init: () => Promise<void>;
  indexFile: (file: TFile) => Promise<void>;
  schedulePersist: () => void;
  onStatus?: (status: string) => void;
}

export class VaultSync {
  private eventRefs: EventRef[] = [];
  private eventsRegistered = false;
  private pending = new Set<string>();
  private failures = new Map<string, number>();
  private flushTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(private deps: VaultSyncDeps) {}

  register(): void {
    if (this.eventsRegistered) return;
    this.eventsRegistered = true;
    const { app } = this.deps;
    this.eventRefs.push(
      app.vault.on("modify", (f) => this.onChanged(f, false))
    );
    this.eventRefs.push(
      app.vault.on("create", (f) => this.onChanged(f, false))
    );
    this.eventRefs.push(
      app.vault.on("delete", (f) => this.onChanged(f, true))
    );
    this.eventRefs.push(
      app.vault.on("rename", (f, oldPath) => this.onRenamed(f, oldPath))
    );
  }

  dispose(): void {
    for (const ref of this.eventRefs) {
      try {
        this.deps.app.vault.offref(ref);
      } catch {
        /* ignore */
      }
    }
    this.eventRefs = [];
    if (this.flushTimer !== null) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
  }

  private onChanged(file: unknown, deleted: boolean): void {
    if (!this.deps.isActive()) return;
    if (!(file instanceof TFile) || file.extension !== "md") return;

    if (deleted) {
      this.deps.store.removeFile(file.path);
      this.deps.fileMeta.delete(file.path);
      this.deps.schedulePersist();
      return;
    }
    this.scheduleChange(file.path);
  }

  private onRenamed(file: unknown, oldPath: string): void {
    if (!this.deps.isActive()) return;
    if (!(file instanceof TFile) || file.extension !== "md") return;
    this.deps.store.removeFile(oldPath);
    this.deps.fileMeta.delete(oldPath);
    this.scheduleChange(file.path);
  }

  private scheduleChange(path: string): void {
    this.pending.add(path);
    if (this.flushTimer !== null) clearTimeout(this.flushTimer);
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      void this.flushPending();
    }, 1500);
  }

  private async flushPending(): Promise<void> {
    if (!this.deps.isActive()) return;
    const paths = Array.from(this.pending);
    if (paths.length === 0) return;

    try {
      await this.deps.init();
    } catch (err) {
      this.reportFailure(err);
      this.scheduleRetry();
      return;
    }

    let processedAny = false;
    for (const path of paths) {
      if (!this.pending.has(path)) continue;
      this.pending.delete(path);
      try {
        const file = this.deps.app.vault.getAbstractFileByPath(path);
        if (file instanceof TFile && file.extension === "md") {
          await this.deps.indexFile(file);
        } else {
          this.deps.store.removeFile(path);
          this.deps.fileMeta.delete(path);
        }
        this.failures.delete(path);
        processedAny = true;
      } catch (err) {
        const attempts = (this.failures.get(path) ?? 0) + 1;
        if (attempts < 3) {
          this.failures.set(path, attempts);
          this.pending.add(path);
        } else {
          this.failures.delete(path);
        }
        this.reportFailure(err);
      }
    }
    if (processedAny) this.deps.schedulePersist();
    if (this.pending.size > 0) this.scheduleRetry();
  }

  private reportFailure(err: unknown): void {
    console.warn("Incremental semantic reindex failed", err);
    this.deps.onStatus?.(
      `incremental reindex failed: ${
        errorMessage(err)
      }`
    );
  }

  private scheduleRetry(): void {
    if (this.flushTimer !== null) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      void this.flushPending();
    }, 5000);
  }
}
