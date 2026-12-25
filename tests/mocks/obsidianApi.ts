/** Minimal runtime stubs for Obsidian API classes. */

import { MockElement } from "./mockDom";

export type App = unknown;

export class MarkdownView {
  file: TFile | null = null;
}

export interface MarkdownFileInfo {
  file?: TFile | null;
}

export class Modal {
  app: unknown;
  contentEl = new MockElement("div");
  constructor(app: unknown) {
    this.app = app;
  }
  open(): void {
    this.onOpen();
  }
  close(): void {
    this.onClose();
  }
  onOpen(): void {
    /* subclass hook */
  }
  onClose(): void {
    /* subclass hook */
  }
}

export class TFile {
  path: string;
  basename: string;
  extension: string;
  stat: { mtime: number; size: number };
  parent: TFolder | null = null;

  constructor(
    path: string,
    opts?: { mtime?: number; size?: number; content?: string }
  ) {
    this.path = path;
    this.basename = path.split("/").pop()?.replace(/\.md$/, "") ?? path;
    this.extension = path.endsWith(".md") ? "md" : (path.split(".").pop() ?? "");
    this.stat = {
      mtime: opts?.mtime ?? 0,
      size: opts?.size ?? 0,
    };
  }
}

export class TFolder {
  path: string;
  children: (TFile | TFolder)[] = [];
  constructor(path = "") {
    this.path = path;
  }
}

export class Plugin {
  app: unknown;
  manifest: { id: string; dir?: string };
  commands: {
    id: string;
    name: string;
    editorCallback?: (editor: unknown, ctx: unknown) => void;
    callback?: () => void;
  }[] = [];
  settingTabs: unknown[] = [];
  registeredViews = new Map<string, (leaf: unknown) => unknown>();
  editorExtensions: unknown[] = [];
  ribbons: { icon: string; title: string }[] = [];
  statusBarItems: MockElement[] = [];

  constructor(app: unknown, manifest: { id: string; dir?: string } = { id: "test" }) {
    this.app = app;
    this.manifest = manifest;
  }
  addStatusBarItem(): MockElement {
    const el = new MockElement("div");
    this.statusBarItems.push(el);
    return el;
  }
  addCommand(command: {
    id: string;
    name: string;
    editorCallback?: (editor: unknown, ctx: unknown) => void;
    callback?: () => void;
  }): void {
    this.commands.push(command);
  }
  addRibbonIcon(icon: string, title: string): void {
    this.ribbons.push({ icon, title });
  }
  registerView(type: string, cb: (leaf: unknown) => unknown): void {
    this.registeredViews.set(type, cb);
  }
  registerEditorExtension(extension: unknown): void {
    this.editorExtensions.push(extension);
  }
  addSettingTab(tab: unknown): void {
    this.settingTabs.push(tab);
  }
  async loadData(): Promise<Record<string, unknown>> {
    return {};
  }
  async saveData(): Promise<void> {
    /* persisted */
  }
  registerEvent(): void {
    /* event */
  }
}

export class PluginSettingTab {
  app: unknown;
  plugin: unknown;
  containerEl = new MockElement("div");
  constructor(app: unknown, plugin: unknown) {
    this.app = app;
    this.plugin = plugin;
  }
  display(): void {
    /* subclass hook */
  }
}

export class ItemView {
  app: unknown;
  contentEl = new MockElement("div");
  constructor(leaf: { app?: unknown }) {
    this.app = leaf.app;
  }
  registerEvent(): void {
    /* event */
  }
}

export type WorkspaceLeaf = { app?: unknown };
export type Editor = unknown;

