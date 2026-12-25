/** Runtime stub of the Obsidian API assembled from focused mock modules. */

export { MockElement } from "./mockDom";
export {
  MarkdownView,
  Modal,
  TFile,
  TFolder,
  Plugin,
  PluginSettingTab,
  ItemView,
} from "./obsidianApi";
export type {
  App,
  WorkspaceLeaf,
  Editor,
  MarkdownFileInfo,
} from "./obsidianApi";
export { Setting, normalizePath } from "./obsidianSetting";
