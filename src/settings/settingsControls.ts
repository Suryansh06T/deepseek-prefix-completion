/** Reusable Settings-tab control builders that keep section files declarative. */

import { Setting } from "obsidian";
import type { DeepSeekSettings } from "./settingsConfig";
import type { SettingsHost } from "./settingsHost";
import { errorMessage } from "../sharedTypes";

type SettingKey = keyof DeepSeekSettings;
type AfterAction = "none" | "semantic" | "reindex";
type KeyOfType<T> = {
  [K in SettingKey]: DeepSeekSettings[K] extends T ? K : never;
}[SettingKey];
type StringKey = KeyOfType<string>;
type NumberKey = KeyOfType<number>;
type BooleanKey = KeyOfType<boolean>;

interface LayoutOptions {
  name: string;
  desc?: string;
}

interface BoundOptions<K extends SettingKey> extends LayoutOptions {
  key: K;
  after?: AfterAction;
}

interface TextOptions extends BoundOptions<StringKey> {
  placeholder?: string;
  trim?: boolean;
  multiline?: boolean;
  secret?: boolean;
}

interface SliderOptions extends BoundOptions<NumberKey> {
  min: number;
  max: number;
  step: number;
}

type ToggleOptions = BoundOptions<BooleanKey>;

interface DropdownOptions<K extends StringKey = StringKey>
  extends BoundOptions<K> {
  options: { value: DeepSeekSettings[K]; label: string }[];
}

const saveQueues = new WeakMap<SettingsHost, Promise<void>>();

async function commitSetting<K extends SettingKey>(
  host: SettingsHost,
  key: K,
  value: DeepSeekSettings[K],
  after: AfterAction = "none"
): Promise<void> {
  const apply = async (): Promise<void> => {
    const previous = host.settings[key];
    host.settings[key] = value;
    try {
      await host.saveSettings();
    } catch (err) {
      if (host.settings[key] === value) host.settings[key] = previous;
      const message = errorMessage(err);
      host.setStatus(`failed to save settings: ${message}`, 5000);
      console.warn(`Failed to save setting ${key}`, err);
      return;
    }
    if (after === "reindex") {
      await host.semantic.reindex();
    } else if (after === "semantic") {
      host.syncSemanticActivation();
    }
  };
  const queued = (saveQueues.get(host) ?? Promise.resolve()).then(apply, apply);
  saveQueues.set(
    host,
    queued.catch(() => undefined)
  );
  await queued;
}

function configureSetting(
  containerEl: HTMLElement,
  layout: LayoutOptions
): Setting {
  const setting = new Setting(containerEl).setName(layout.name);
  if (layout.desc) setting.setDesc(layout.desc);
  return setting;
}

function addTextAreaSetting(
  containerEl: HTMLElement,
  host: SettingsHost,
  opts: TextOptions
): void {
  const current = host.settings[opts.key];
  configureSetting(containerEl, opts).addTextArea((area) =>
    area
      .setValue(current)
      .setPlaceholder(opts.placeholder ?? "")
      .onChange(async (value) => {
        await commitSetting(host, opts.key, value, opts.after);
      })
  );
}

function addSingleLineTextSetting(
  containerEl: HTMLElement,
  host: SettingsHost,
  opts: TextOptions
): void {
  const current = host.settings[opts.key];
  configureSetting(containerEl, opts).addText((text) => {
    if (opts.secret) text.inputEl.type = "password";
    text
      .setValue(current)
      .setPlaceholder(opts.placeholder ?? "")
      .onChange(async (value) => {
        await commitSetting(
          host,
          opts.key,
          opts.trim ? value.trim() : value,
          opts.after
        );
      });
  });
}

export function addTextSetting(
  containerEl: HTMLElement,
  host: SettingsHost,
  opts: TextOptions
): void {
  if (opts.multiline) addTextAreaSetting(containerEl, host, opts);
  else addSingleLineTextSetting(containerEl, host, opts);
}

export function addSliderSetting(
  containerEl: HTMLElement,
  host: SettingsHost,
  opts: SliderOptions
): void {
  const current = host.settings[opts.key];
  configureSetting(containerEl, opts).addSlider((slider) =>
    slider
      .setLimits(opts.min, opts.max, opts.step)
      .setValue(current)
      .setDynamicTooltip()
      .onChange(async (value) => {
        await commitSetting(host, opts.key, value, opts.after);
      })
  );
}

export function addToggleSetting(
  containerEl: HTMLElement,
  host: SettingsHost,
  opts: ToggleOptions
): void {
  const current = host.settings[opts.key];
  configureSetting(containerEl, opts).addToggle((toggle) =>
    toggle.setValue(current).onChange(async (value) => {
      await commitSetting(host, opts.key, value, opts.after);
    })
  );
}

export function addDropdownSetting<K extends StringKey>(
  containerEl: HTMLElement,
  host: SettingsHost,
  opts: DropdownOptions<K>
): void {
  const current = host.settings[opts.key];
  configureSetting(containerEl, opts).addDropdown((dropdown) => {
    for (const option of opts.options) {
      dropdown.addOption(option.value, option.label);
    }
    dropdown.setValue(current).onChange(async (value) => {
      await commitSetting(
        host,
        opts.key,
        value as DeepSeekSettings[K],
        opts.after
      );
    });
  });
}

export function addBenchmarkButtonSetting(
  containerEl: HTMLElement,
  host: SettingsHost,
  opts: LayoutOptions & { buttonText: string }
): void {
  configureSetting(containerEl, opts).addButton((button) =>
    button.setButtonText(opts.buttonText).onClick(() => {
      void host.runEmbeddingBenchmark();
    })
  );
}
