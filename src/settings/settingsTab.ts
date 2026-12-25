/** Plugin settings tab, composed from focused section renderers. */

import { App, PluginSettingTab, Setting } from "obsidian";
import type { SettingsHost } from "./settingsHost";
import {
  renderApiSection,
  renderThinkingSection,
} from "./settingsSectionsBasic";
import {
  renderContextSection,
  renderHarnessSection,
  renderSemanticSection,
  renderSidebarSection,
} from "./settingsSectionsAdvanced";

export class DeepSeekSettingTab extends PluginSettingTab {
  plugin: SettingsHost;

  constructor(app: App, plugin: SettingsHost) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();
    new Setting(containerEl).setName("DeepSeek Completion").setHeading();

    renderApiSection(containerEl, this.plugin);
    renderThinkingSection(containerEl, this.plugin);
    renderHarnessSection(containerEl, this.plugin);
    renderContextSection(containerEl, this.plugin);
    renderSemanticSection(containerEl, this.plugin);
    renderSidebarSection(containerEl, this.plugin);
  }
}
