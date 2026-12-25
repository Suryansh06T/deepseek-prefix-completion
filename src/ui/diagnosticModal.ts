/** Diagnostic modal shown when DeepSeek returns an empty completion. */

import { App, Modal } from "obsidian";

export class DiagnosticModal extends Modal {
  private finishReason: string;
  private rawText: string;

  constructor(app: App, finishReason: string, rawText: string) {
    super(app);
    this.finishReason = finishReason;
    this.rawText = rawText;
  }

  onOpen() {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl("h2", {
      text: "DeepSeek API Diagnostic",
      cls: "setting-item-name",
      attr: {
        style:
          "color: var(--text-error); margin-bottom: 8px; font-weight: normal;",
      },
    });
    const subtitle = contentEl.createEl("p", { cls: "setting-item-description" });
    subtitle.appendText("The model returned an empty completion. Finish reason: ");
    const reasonCode = subtitle.createEl("code", { text: this.finishReason });
    reasonCode.style.color = "var(--text-warning)";
    reasonCode.style.fontWeight = "normal";

    const codeBlockWrapper = contentEl.createEl("div");
    codeBlockWrapper.style.cssText = "position: relative; margin: 16px 0;";
    const pre = codeBlockWrapper.createEl("pre");
    pre.style.cssText =
      "background: var(--background-primary-alt); padding: 16px; border-radius: 8px; border: 1px solid var(--background-modifier-border); overflow: auto; max-height: 250px; font-family: var(--font-monospace); font-size: 12px; white-space: pre-wrap; word-break: break-all; font-weight: normal;";

    let formattedResponse = this.rawText;
    try {
      formattedResponse = JSON.stringify(JSON.parse(this.rawText), null, 2);
    } catch {
      /* keep raw response text when it is not JSON */
    }
    pre.textContent = formattedResponse;

    const actions = contentEl.createEl("div", { cls: "setting-item-control" });
    actions.style.marginTop = "24px";
    actions.style.justifyContent = "flex-end";
    const closeBtn = actions.createEl("button", {
      text: "Dismiss",
      cls: "mod-cta",
    });
    closeBtn.style.fontWeight = "normal";
    closeBtn.onclick = () => this.close();
  }

  onClose() {
    this.contentEl.empty();
  }
}
