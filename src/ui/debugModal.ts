/** Hybrid context debug modal: shows exactly what context was sent to the API. */

import { App, Modal } from "obsidian";
import type { ContextDebugInfo, ContextNoteInfo } from "../context/contextTypes";
import type { StreamProbe } from "../api/apiTypes";

interface InfoPart {
  text: string;
  muted?: boolean;
  code?: boolean;
  bold?: boolean;
  color?: string;
}

interface NoteBadge {
  text: string;
  fg: string;
  bg: string;
}

const NOTE_BADGES: Record<ContextNoteInfo["source"], NoteBadge> = {
  "topology-degree-1-incoming": {
    text: "N₁ (in)",
    fg: "#8ab4f8",
    bg: "rgba(138, 180, 248, 0.15)",
  },
  "topology-degree-1-outgoing": {
    text: "N₁ (out)",
    fg: "#81c995",
    bg: "rgba(129, 201, 149, 0.15)",
  },
  "topology-degree-2-promoted": {
    text: "N₂→promoted",
    fg: "#f28b82",
    bg: "rgba(242, 139, 130, 0.15)",
  },
  "topology-degree-2-metadata": {
    text: "N₂ (metadata)",
    fg: "#c58af9",
    bg: "rgba(197, 138, 249, 0.15)",
  },
  "semantic-full": {
    text: "Sₖ (full)",
    fg: "#fca311",
    bg: "rgba(252, 163, 17, 0.2)",
  },
  "semantic-chunk": {
    text: "Sₖ (chunk)",
    fg: "#fca311",
    bg: "rgba(252, 163, 17, 0.1)",
  },
  buffer: {
    text: "N_B (buf)",
    fg: "#4fc3f7",
    bg: "rgba(79, 195, 247, 0.15)",
  },
};

function appendInfoParts(cell: HTMLElement, parts: InfoPart[]): void {
  for (const part of parts) {
    let el: HTMLElement;
    if (part.code) el = cell.createEl("code", { text: part.text });
    else if (part.bold) el = cell.createEl("b", { text: part.text });
    else el = cell.createSpan({ text: part.text });
    if (part.muted) el.style.color = "var(--text-muted)";
    if (part.color) el.style.color = part.color;
  }
}

function addInfoCell(parent: HTMLElement, parts: InfoPart[]): HTMLElement {
  const cell = parent.createEl("div");
  appendInfoParts(cell, parts);
  return cell;
}

function noteScoreText(note: ContextNoteInfo): string {
  if (note.similarityScore !== undefined) {
    return note.similarityScore.toFixed(3);
  }
  if (note.sharedEdgeCount !== undefined) return String(note.sharedEdgeCount);
  return "—";
}

export function summarizeContext(info: ContextDebugInfo) {
  return {
    approxTokens: Math.round(info.payloadChars / 4),
    d1InCount: info.contextNotes.filter(
      (n) => n.source === "topology-degree-1-incoming"
    ).length,
    d1OutCount: info.contextNotes.filter(
      (n) => n.source === "topology-degree-1-outgoing"
    ).length,
    d2Count: info.contextNotes.filter(
      (n) =>
        n.source === "topology-degree-2-promoted" ||
        n.source === "topology-degree-2-metadata"
    ).length,
    semCount: info.contextNotes.filter((n) => n.source.startsWith("semantic"))
      .length,
    bufCount: info.contextNotes.filter((n) => n.source === "buffer").length,
  };
}

export class ContextDebugModal extends Modal {
  private info: ContextDebugInfo;
  constructor(app: App, info: ContextDebugInfo) {
    super(app);
    this.info = info;
  }

  onOpen() {
    const { contentEl, info } = this;
    contentEl.empty();
    const header = contentEl.createEl("h3", {
      text: "DeepSeek — Hybrid Context Debug",
    });
    header.style.fontWeight = "normal";

    this.renderSummaryGrid(contentEl, info);
    this.renderSectionBar(contentEl, info);
    if (info.harness) this.renderHarnessStats(contentEl, info.harness);
    if (info.research) {
      this.renderProbeBox(
        contentEl,
        "Research response (phase 1)",
        info.research
      );
    }
    if (info.response) {
      this.renderProbeBox(
        contentEl,
        info.mode === "normal"
          ? "Completion response"
          : "Completion response (phase 2)",
        info.response
      );
    }
    this.renderSettings(contentEl, info.settings);
    this.renderNoteTable(contentEl, info.contextNotes);
  }

  private renderSummaryGrid(
    contentEl: HTMLElement,
    info: ContextDebugInfo
  ): void {
    const { approxTokens, d1InCount, d1OutCount, d2Count, semCount, bufCount } =
      summarizeContext(info);
    const grid = contentEl.createEl("div", { cls: "dsc-debug-grid" });
    addInfoCell(grid, [
      { text: "Mode: ", muted: true },
      { text: info.mode, code: true },
    ]);
    addInfoCell(grid, [
      { text: "File: ", muted: true },
      { text: info.currentFile },
    ]);
    addInfoCell(grid, [
      { text: "Vector Math: ", muted: true },
      { text: info.semanticStatus },
      { text: " " },
      {
        text: `(${info.semanticSearchMs.toFixed(1)}ms)`,
        color: "var(--color-purple)",
      },
    ]);
    addInfoCell(grid, [
      { text: "Payload Size: ", muted: true },
      { text: `${info.payloadChars} chars` },
      { text: " " },
      { text: `(~${approxTokens} tokens)`, muted: true },
    ]);
    addInfoCell(grid, [
      { text: "Doc split: ", muted: true },
      {
        text: `${info.bodyChars} body + ${info.tailChars} tail + ${info.trailingSpaceChars} ws`,
      },
    ]);
    addInfoCell(grid, [
      { text: "Nodes: ", muted: true },
      {
        text: `${d1InCount} in, ${d1OutCount} out, ${d2Count} N₂, ${semCount} sem, ${bufCount} buf`,
      },
    ]);
  }

  private renderSectionBar(
    contentEl: HTMLElement,
    info: ContextDebugInfo
  ): void {
    const sec = info.sectionChars;
    const barRow = contentEl.createEl("div", { cls: "dsc-debug-section-bar" });
    const total = Math.max(
      1,
      sec.degree1Incoming +
        sec.degree1Outgoing +
        sec.degree2Promoted +
        sec.degree2Metadata +
        sec.semanticBridges +
        sec.buffer
    );
    const parts: [string, string, number][] = [
      ["N₁in", "#8ab4f8", sec.degree1Incoming],
      ["N₁out", "#81c995", sec.degree1Outgoing],
      ["N₂prom", "#e87164", sec.degree2Promoted],
      ["N₂", "#f28b82", sec.degree2Metadata],
      ["Sem", "#fca311", sec.semanticBridges],
      ["Buf", "#4fc3f7", sec.buffer],
    ];
    const bar = barRow.createEl("div", { cls: "dsc-debug-bar" });
    for (const [label, color, chars] of parts) {
      const seg = bar.createEl("div");
      seg.style.background = color;
      seg.style.width = `${(chars / total) * 100}%`;
      seg.title = `${label}: ${chars}`;
    }
    barRow.createEl("span").textContent = parts
      .map(([label, , chars]) => `${label} ${chars}`)
      .join(" · ");
  }

  private renderHarnessStats(
    contentEl: HTMLElement,
    harness: NonNullable<ContextDebugInfo["harness"]>
  ): void {
    const box = contentEl.createEl("div", { cls: "dsc-debug-box" });
    const head = box.createEl("div", { cls: "dsc-debug-box-head" });
    head.style.color = "var(--color-cyan)";
    head.textContent = "Harness (agentic retrieval)";

    const grid = box.createEl("div", { cls: "dsc-debug-harness-grid" });
    const pct =
      harness.budgetLimit > 0
        ? Math.round((harness.budgetUsed / harness.budgetLimit) * 100)
        : 0;
    addInfoCell(grid, [
      { text: "Budget: ", muted: true },
      { text: `${harness.budgetUsed} / ${harness.budgetLimit} (` },
      { text: `${pct}%`, bold: true },
      { text: `, ${harness.budgetRemaining} left)` },
    ]);
    addInfoCell(grid, [
      { text: "Rounds: ", muted: true },
      { text: `${harness.toolRounds} · ` },
      { text: "Calls: ", muted: true },
      { text: String(harness.toolCalls) },
    ]);
    addInfoCell(grid, [
      { text: "Semantic: ", muted: true },
      { text: `${harness.semanticStatus} · ` },
      { text: "Index: ", muted: true },
      { text: harness.indexStatus },
    ]);

    if (harness.searches.length > 0) {
      const heading = box.createEl("div", { cls: "dsc-debug-subhead" });
      heading.textContent = "Searches";
      for (const s of harness.searches) {
        const row = box.createEl("div", { cls: "dsc-debug-mono-row" });
        row.textContent = `↳ "${s.query}" [${s.mode}]${
          s.semantic ? " +sem" : ""
        } → ${s.hits} hits (${s.tookMs.toFixed(0)}ms)`;
      }
    }
    if (harness.reads.length > 0) {
      const heading = box.createEl("div", { cls: "dsc-debug-subhead" });
      heading.textContent = "Reads";
      for (const r of harness.reads) {
        const row = box.createEl("div", { cls: "dsc-debug-mono-row" });
        row.textContent = `↳ ${r.path} @${r.offset}+${r.chars} (of ${r.total})`;
      }
    }
  }

  private renderSettings(
    contentEl: HTMLElement,
    settings: ContextDebugInfo["settings"]
  ): void {
    const head = contentEl.createEl("div", { cls: "dsc-debug-box-head" });
    head.textContent = "Parameters";
    const grid = contentEl.createEl("div", { cls: "dsc-debug-settings-grid" });
    for (const s of settings) {
      const row = grid.createEl("div", { cls: "dsc-debug-row" });
      row.createEl("span", {
        text: s.key,
        cls: "setting-item-description",
      });
      row.createEl("span", {
        text: s.value,
        cls: "setting-item-description dsc-debug-muted",
        attr: { style: "font-family:var(--font-monospace); text-align:right;" },
      });
    }
  }

  private renderNoteTable(
    contentEl: HTMLElement,
    notes: ContextNoteInfo[]
  ): void {
    const table = contentEl.createEl("table", { cls: "dsc-debug-table" });
    const headerRow = table.createEl("tr");
    for (const title of ["Note", "Source", "Footprint", "Score"]) {
      headerRow.createEl("th", { text: title, cls: "dsc-debug-th" });
    }
    for (const note of notes) {
      const row = table.createEl("tr");
      const badge = NOTE_BADGES[note.source];
      const fraction = `${note.charsTaken} / ${note.totalChars} ${
        note.truncated ? "(Trunc)" : "(Full)"
      }`;
      const cells = [note.basename, badge.text, fraction, noteScoreText(note)];
      cells.forEach((text, index) => {
        const td = row.createEl("td", { cls: "dsc-debug-td" });
        if (index === 1) {
          const span = td.createEl("span", {
            text,
            cls: "dsc-debug-badge",
          });
          span.style.color = badge.fg;
          span.style.background = badge.bg;
        } else {
          td.textContent = text;
        }
      });
    }
  }

  private renderProbeBox(
    parent: HTMLElement,
    title: string,
    probe: StreamProbe
  ): void {
    const leak =
      probe.markerHits.length > 0 ||
      (probe.reasoningTokens > 0 && probe.reasoningChars === 0);
    const accent = leak
      ? "var(--text-error)"
      : probe.phase === "research"
      ? "var(--color-purple)"
      : "var(--color-cyan)";

    const box = parent.createEl("div", { cls: "dsc-debug-box" });
    if (leak) box.style.borderColor = "var(--text-error)";

    const head = box.createEl("div", { cls: "dsc-debug-box-head" });
    head.style.color = accent;
    head.textContent =
      title + (leak ? " — reasoning marker found in content" : "");

    const grid = box.createEl("div", { cls: "dsc-debug-grid" });
    const row = (label: string, value: string, color?: string) => {
      const cell = grid.createEl("div");
      const labelEl = cell.createEl("span", { text: `${label}: ` });
      labelEl.style.color = "var(--text-muted)";
      const valueEl = cell.createEl("span", { text: value });
      if (color) valueEl.style.color = color;
    };

    row("Model", probe.model);
    row(
      "Finish",
      probe.finishReason,
      probe.finishReason === "length" ? "var(--text-warning)" : undefined
    );
    row(
      "Tokens",
      `${probe.promptTokens} prompt / ${probe.completionTokens} completion`
    );
    row(
      "Reasoning tokens",
      String(probe.reasoningTokens),
      probe.reasoningTokens > 0 ? "var(--color-green)" : "var(--text-muted)"
    );
    row("Reasoning fields", probe.reasoningFields.join(", ") || "none");
    row(
      "Reasoning chars",
      `${probe.reasoningChars} (est. ${Math.round(
        probe.reasoningChars / 4
      )} tok)`
    );
    row("Content chars", String(probe.contentChars));
    row("Delta keys", probe.deltaKeys.join(", ") || "none");
    row("Choice keys", probe.choiceKeys.join(", ") || "none");
    row(
      "Marker hits",
      probe.markerHits.join(", ") || "none",
      probe.markerHits.length ? "var(--text-error)" : "var(--text-muted)"
    );
    row("SSE events", String(probe.sseEvents));

    const headLabel = box.createEl("div", { cls: "dsc-debug-subhead" });
    headLabel.textContent = "Raw content (first 400 chars)";
    const pre = box.createEl("pre", { cls: "dsc-debug-pre" });
    pre.textContent = probe.contentHead || "(empty)";

    if (probe.samples.length) {
      const details = box.createEl("details", { cls: "dsc-debug-details" });
      const summary = details.createEl("summary", {
        text: "First delta samples",
      });
      summary.style.cursor = "pointer";
      for (const sample of probe.samples) {
        const line = details.createEl("div", {
          cls: "dsc-debug-sample",
        });
        line.textContent = `${sample.field} (${sample.total} chars): ${
          sample.head
        }${sample.total > 120 ? "…" : ""}`;
      }
    }

    if (leak) {
      const hint = box.createEl("div");
      hint.style.cssText =
        "margin-top:8px; font-size:11px; line-height:1.4; color:var(--text-error);";
      hint.textContent =
        "Thinking markers appear inside the generated content, or usage reports reasoning tokens while reasoning_content is empty. " +
        "The parser currently only routes reasoning_content away from ghost text, so anything in content reaches the note.";
    }
  }

  onClose() {
    this.contentEl.empty();
  }
}
