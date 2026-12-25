/** Settings tab sections: API and thinking-mode controls. */

import type { SettingsHost } from "./settingsHost";
import {
  addDropdownSetting,
  addSliderSetting,
  addTextSetting,
  addToggleSetting,
} from "./settingsControls";

export function renderApiSection(
  containerEl: HTMLElement,
  host: SettingsHost
): void {
  containerEl.createEl("h3", { text: "API" });

  addTextSetting(containerEl, host, {
    name: "API Key",
    desc: "Your DeepSeek API key.",
    key: "apiKey",
    placeholder: "sk-...",
    trim: true,
    secret: true,
  });

  addDropdownSetting(containerEl, host, {
    name: "Model",
    desc: "DeepSeek model used for prefix completions.",
    key: "completionModel",
    options: [
      { value: "deepseek-chat", label: "deepseek-chat" },
      { value: "deepseek-v4-flash", label: "deepseek-v4-flash" },
      { value: "deepseek-v4-pro", label: "deepseek-v4-pro" },
    ],
  });

  addToggleSetting(containerEl, host, {
    name: "Log raw stream deltas (debug)",
    desc:
      "Prints the shape of the first streaming chunks to the developer console: " +
      "delta field names, short previews, finish reason, and token accounting. " +
      "The API key is never logged. A summary also appears in " +
      "Show last context debug info.",
    key: "debugRawStream",
  });

  addSliderSetting(containerEl, host, {
    name: "Max tokens",
    desc: "Maximum tokens per completion.",
    key: "completionMaxTokens",
    min: 50,
    max: 2000,
    step: 50,
  });

  addSliderSetting(containerEl, host, {
    name: "Temperature",
    desc: "0.0 = deterministic, 1.0 = creative.",
    key: "temperature",
    min: 0,
    max: 1,
    step: 0.05,
  });

  addSliderSetting(containerEl, host, {
    name: "Prefix tail length (chars)",
    desc:
      "How many characters from the end of the document are used as the completion prefix.",
    key: "prefixTailChars",
    min: 100,
    max: 2000,
    step: 50,
  });

  addTextSetting(containerEl, host, {
    name: "System prompt",
    desc: "Instruction sent as the system message on every request.",
    key: "systemPrompt",
    multiline: true,
  });

  addTextSetting(containerEl, host, {
    name: "Note system context",
    desc:
      "Your note-taking philosophy/architecture. Appended to the system message on every request. Leave empty to disable.",
    key: "noteSystemContext",
    placeholder: "Paste your Decoupled Knowledge System architecture here…",
    multiline: true,
  });
}

export function renderThinkingSection(
  containerEl: HTMLElement,
  host: SettingsHost
): void {
  containerEl.createEl("h3", { text: "Thinking Mode" });

  addDropdownSetting(containerEl, host, {
    name: "Model",
    desc: "DeepSeek model used for thinking completions.",
    key: "thinkingModel",
    options: [
      { value: "deepseek-v4-flash", label: "deepseek-v4-flash" },
      { value: "deepseek-v4-pro", label: "deepseek-v4-pro" },
    ],
  });

  addSliderSetting(containerEl, host, {
    name: "Max tokens",
    desc: "Maximum tokens per thinking completion.",
    key: "thinkingMaxTokens",
    min: 100,
    max: 4000,
    step: 100,
  });

  addDropdownSetting(containerEl, host, {
    name: "Reasoning effort",
    desc: "'high' for careful reasoning, 'max' for exhaustive reasoning.",
    key: "agenticReasoningEffort",
    options: [
      { value: "high", label: "high" },
      { value: "max", label: "max" },
    ],
  });

  addToggleSetting(containerEl, host, {
    name: "Enable agentic tools",
    desc:
      "Let the model request additional context via tool calls (list files, read notes, explore links) before generating the completion.",
    key: "enableAgenticTools",
  });

  addSliderSetting(containerEl, host, {
    name: "Max tool rounds",
    desc:
      "How many rounds of tool-calling the model may perform before generating the completion.",
    key: "maxToolRounds",
    min: 1,
    max: 10,
    step: 1,
  });

  addSliderSetting(containerEl, host, {
    name: "Thinking max chars per note",
    desc:
      "Character cap per note in thinking mode (higher = more context for research).",
    key: "thinkingMaxCharsPerFullNote",
    min: 500,
    max: 20000,
    step: 500,
  });

  addSliderSetting(containerEl, host, {
    name: "Thinking max outgoing N₁ notes",
    desc: "Cap on outgoing degree-1 notes included in thinking mode.",
    key: "thinkingMaxOutgoingDegree1Notes",
    min: 1,
    max: 100,
    step: 1,
  });
}
