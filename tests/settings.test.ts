import { beforeEach, describe, expect, it, vi } from "vitest";
import { MockElement, Setting } from "./mocks/obsidian";
import {
  DEFAULT_SETTINGS,
  buildDebugSettings,
  normalizeSettings,
  type DeepSeekSettings,
} from "../src/settings/settingsConfig";
import type { SettingsHost } from "../src/settings/settingsHost";
import { errorMessage } from "../src/sharedTypes";
import { DeepSeekSettingTab } from "../src/settings/settingsTab";
import {
  renderApiSection,
  renderThinkingSection,
} from "../src/settings/settingsSectionsBasic";
import {
  renderContextSection,
  renderHarnessSection,
  renderSemanticSection,
  renderSidebarSection,
} from "../src/settings/settingsSectionsAdvanced";
import {
  addBenchmarkButtonSetting,
  addDropdownSetting,
  addSliderSetting,
  addTextSetting,
  addToggleSetting,
} from "../src/settings/settingsControls";

function makeHost(overrides?: Partial<DeepSeekSettings>) {
  const overridesArg = overrides ?? {};
  const saveSettings = vi.fn(async () => undefined);
  const runEmbeddingBenchmark = vi.fn(async () => undefined);
  const semantic = { reindex: vi.fn() };
  const syncSemanticActivation = vi.fn();
  const setStatus = vi.fn();
  const host = {
    app: {},
    settings: { ...DEFAULT_SETTINGS, ...overridesArg },
    semantic,
    saveSettings,
    runEmbeddingBenchmark,
    syncSemanticActivation,
    setStatus,
  } as unknown as SettingsHost;
  return {
    host,
    saveSettings,
    semantic,
    runEmbeddingBenchmark,
    syncSemanticActivation,
    setStatus,
  };
}

describe("settings", () => {
  it("extracts messages from unknown errors", () => {
    expect(errorMessage(new Error("boom"))).toBe("boom");
    expect(errorMessage("plain")).toBe("plain");
  });
  it("provides sensible defaults including semantic and harness modes", () => {
    expect(DEFAULT_SETTINGS.embeddingModel).toContain("bge-large");
    expect(DEFAULT_SETTINGS.temperature).toBeLessThanOrEqual(1);
    expect(DEFAULT_SETTINGS.enableSemanticContext).toBe(true);
    expect(DEFAULT_SETTINGS.harnessResearchCharBudget).toBeGreaterThan(0);
  });

  it("normalizes persisted data, dropping unknown keys and migrating legacy names", () => {
    const normalized = normalizeSettings({
      apiKey: "sk-1",
      maxTokens: 999,
      enableSmartConnections: false,
      thinkingReasoningEffort: "max",
      unknownKey: "drop me",
      temperature: Number.NaN,
      embeddingDevice: "invalid",
      harnessMaxTokens: 4000,
    });
    expect(normalized.apiKey).toBe("sk-1");
    expect(normalized.completionMaxTokens).toBe(999);
    expect(normalized.enableSemanticContext).toBe(false);
    expect(normalized.agenticReasoningEffort).toBe("max");
    expect(normalized.harnessMaxTokens).toBe(4000);
    expect(normalized.temperature).toBe(DEFAULT_SETTINGS.temperature);
    expect(normalized.embeddingDevice).toBe(DEFAULT_SETTINGS.embeddingDevice);
    expect(Object.keys(normalized)).toEqual(Object.keys(DEFAULT_SETTINGS));
    expect(normalizeSettings(undefined)).toEqual(DEFAULT_SETTINGS);
  });

  it("snapshots settings without leaking secrets", () => {
    const snapshot = buildDebugSettings({
      ...DEFAULT_SETTINGS,
      apiKey: "sk-secret",
      systemPrompt: "x".repeat(200),
    });
    const keys = snapshot.map((entry) => entry.key);
    expect(keys).not.toContain("apiKey");
    expect(keys).not.toContain("deepseekApiKey");
    const system = snapshot.find((entry) => entry.key === "systemPrompt");
    expect(system?.value.endsWith("…")).toBe(true);
    expect(system?.value.length).toBeLessThanOrEqual(81);
  });
});

describe("settings controls", () => {
  beforeEach(() => {
    Setting.instances = [];
  });

  it("persists slider changes", async () => {
    const { host, saveSettings } = makeHost();
    addSliderSetting(new MockElement() as unknown as HTMLElement, host, {
      name: "Max tokens",
      key: "completionMaxTokens",
      min: 50,
      max: 2000,
      step: 50,
    });
    const control = Setting.instances[0].controls[0];
    await control.onChangeCb?.(500);
    expect(host.settings.completionMaxTokens).toBe(500);
    expect(saveSettings).toHaveBeenCalledTimes(1);
  });

  it("trims text settings when requested and keeps multiline values", async () => {
    const { host } = makeHost();
    addTextSetting(new MockElement() as unknown as HTMLElement, host, {
      name: "API key",
      key: "apiKey",
      trim: true,
    });
    addTextSetting(new MockElement() as unknown as HTMLElement, host, {
      name: "System prompt",
      key: "systemPrompt",
      multiline: true,
    });
    await Setting.instances[0].controls[0].onChangeCb?.("  sk-123  ");
    await Setting.instances[1].controls[0].onChangeCb?.(" prompt ");
    expect(host.settings.apiKey).toBe("sk-123");
    expect(host.settings.systemPrompt).toBe(" prompt ");
  });

  it("refreshes semantic indexing after enabling semantic search", async () => {
    const { host, syncSemanticActivation, saveSettings } = makeHost({
      harnessEnableSemantic: true,
      enableSemanticContext: false,
    });
    addToggleSetting(new MockElement() as unknown as HTMLElement, host, {
      name: "Enable semantic search",
      key: "harnessEnableSemantic",
      after: "semantic",
    });
    await Setting.instances[0].controls[0].onChangeCb?.(false);
    expect(saveSettings).toHaveBeenCalledTimes(1);
    expect(syncSemanticActivation).toHaveBeenCalledTimes(1);
  });

  it("masks secret text inputs", () => {
    const { host } = makeHost();
    addTextSetting(new MockElement() as unknown as HTMLElement, host, {
      name: "API Key",
      key: "apiKey",
      secret: true,
    });
    expect(Setting.instances[0].controls[0].inputEl.type).toBe("password");
  });

  it("reverts the setting and reports failure when saving fails", async () => {
    const { host, saveSettings, setStatus } = makeHost();
    saveSettings.mockRejectedValueOnce(new Error("disk full"));
    addSliderSetting(new MockElement() as unknown as HTMLElement, host, {
      name: "Max tokens",
      key: "completionMaxTokens",
      min: 50,
      max: 2000,
      step: 50,
    });
    const previous = host.settings.completionMaxTokens;
    await Setting.instances[0].controls[0].onChangeCb?.(500);
    expect(host.settings.completionMaxTokens).toBe(previous);
    expect(setStatus).toHaveBeenCalledWith("failed to save settings: disk full", 5000);
  });

  it("reindexes when the embedding model changes", async () => {
    const { host, semantic } = makeHost();
    addDropdownSetting(new MockElement() as unknown as HTMLElement, host, {
      name: "Embedding model",
      key: "embeddingModel",
      options: [{ value: "model-b", label: "Model B" }],
      after: "reindex",
    });
    await Setting.instances[0].controls[0].onChangeCb?.("model-b");
    expect(host.settings.embeddingModel).toBe("model-b");
    expect(semantic.reindex).toHaveBeenCalledTimes(1);
  });

  it("wires the benchmark button to the host", () => {
    const { host, runEmbeddingBenchmark } = makeHost();
    addBenchmarkButtonSetting(new MockElement() as unknown as HTMLElement, host, {
      name: "Benchmark embedding models",
      desc: "Timing",
      buttonText: "Run benchmark",
    });
    Setting.instances[0].controls[0].onChangeCb?.();
    expect(runEmbeddingBenchmark).toHaveBeenCalledTimes(1);
  });
});

describe("settings tab sections", () => {
  beforeEach(() => {
    Setting.instances = [];
  });

  it("renders all sections with the expected number of settings", () => {
    const { host } = makeHost();
    const container = new MockElement() as unknown as HTMLElement;
    renderApiSection(container, host);
    renderThinkingSection(container, host);
    renderHarnessSection(container, host);
    renderContextSection(container, host);
    renderSemanticSection(container, host);
    renderSidebarSection(container, host);
    const names = Setting.instances.map((setting) => setting.name);
    expect(names).toEqual(
      expect.arrayContaining([
        "API Key",
        "Model",
        "Reasoning effort",
        "Research char budget",
        "Buffer directory",
        "Embedding model",
        "Results limit",
        "Show similarity score",
      ])
    );
    expect(Setting.instances.length).toBeGreaterThanOrEqual(25);
  });

  it("clears and rebuilds the settings tab container on display", () => {
    const { host } = makeHost();
    const tab = new DeepSeekSettingTab({} as never, host);
    tab.containerEl.createEl("span", { text: "stale" });
    tab.display();
    expect(Setting.instances.length).toBeGreaterThanOrEqual(25);
    expect(
      Setting.instances.some(
        (setting) => setting.isHeading && setting.name === "DeepSeek Completion"
      )
    ).toBe(true);
    expect(tab.containerEl.textContent).toBe("");
  });
});
