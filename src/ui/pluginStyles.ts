/** Injected plugin CSS (ghost text, status bar, semantic sidebar). */

export const PLUGIN_STYLES = `
    .dsc-ghost-text {
      color: var(--text-faint);
      font-style: italic;
      pointer-events: none;
      user-select: none;
    }
    .dsc-status {
      font-size: 11px;
      color: var(--text-muted);
    }

    /* Semantic Sidebar */
    .semantic-header {
      font-size: 13px;
      font-weight: 600;
      color: var(--text-normal);
      margin: 12px 16px 8px;
      padding-bottom: 6px;
      border-bottom: 1px solid var(--background-modifier-border);
    }
    .semantic-list {
      padding: 4px 0;
    }
    .semantic-item {
      padding: 8px 16px;
      cursor: pointer;
      border-radius: 4px;
      margin: 2px 8px;
      transition: background 80ms ease;
    }
    .semantic-item:hover {
      background: var(--background-modifier-hover);
    }
    .semantic-item-title-row {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 8px;
    }
    .semantic-item-title {
      font-size: 13px;
      color: var(--text-normal);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .semantic-item-score {
      font-size: 11px;
      color: var(--color-green);
      font-family: var(--font-monospace);
      flex-shrink: 0;
    }
    .semantic-item-path {
      font-size: 11px;
      color: var(--text-faint);
      margin-top: 2px;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .semantic-muted {
      font-size: 12px;
      color: var(--text-muted);
      padding: 16px;
      text-align: center;
    }
    .semantic-loading {
      font-style: italic;
    }
    .semantic-error {
      font-size: 12px;
      color: var(--text-error);
      padding: 12px 16px;
      background: rgba(var(--color-red-rgb), 0.08);
      border-radius: 6px;
      margin: 8px;
    }
    .dsc-debug-grid {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 12px;
      margin-bottom: 16px;
      font-size: 13px;
      font-weight: normal;
    }
    .dsc-debug-row {
      display: flex;
      justify-content: space-between;
      gap: 8px;
      border-bottom: 1px dashed var(--background-modifier-border);
      padding: 2px 0;
    }
    .dsc-debug-muted {
      color: var(--text-muted);
    }
    .dsc-debug-section-bar {
      display: flex;
      align-items: center;
      gap: 12px;
      font-size: 11px;
      color: var(--text-muted);
      margin-bottom: 18px;
      font-family: var(--font-monospace);
      font-weight: normal;
    }
    .dsc-debug-bar {
      flex: 1;
      display: flex;
      height: 8px;
      border-radius: 4px;
      overflow: hidden;
      background: var(--background-modifier-border);
    }
    .dsc-debug-box {
      border: 1px solid var(--background-modifier-border);
      border-radius: 8px;
      padding: 12px 14px;
      margin-bottom: 16px;
      background: var(--background-primary-alt);
    }
    .dsc-debug-box-head {
      font-size: 12px;
      font-weight: 600;
      margin-bottom: 8px;
    }
    .dsc-debug-harness-grid {
      display: grid;
      grid-template-columns: 1fr 1fr 1fr;
      gap: 8px 16px;
      font-size: 12px;
      margin-bottom: 10px;
      font-weight: normal;
    }
    .dsc-debug-subhead {
      font-size: 11px;
      color: var(--text-muted);
      margin: 6px 0 4px;
    }
    .dsc-debug-mono-row {
      font-size: 12px;
      font-family: var(--font-monospace);
      padding: 1px 0;
      font-weight: normal;
    }
    .dsc-debug-settings-grid {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 3px 18px;
      font-size: 12px;
      margin-bottom: 20px;
      font-weight: normal;
    }
    .dsc-debug-table {
      width: 100%;
      border-collapse: collapse;
      margin-top: 10px;
    }
    .dsc-debug-th {
      text-align: left;
      padding: 8px 6px;
      border-bottom: 1px solid var(--background-modifier-border);
      font-size: 11px;
      color: var(--text-muted);
      font-weight: normal;
    }
    .dsc-debug-td {
      padding: 6px;
      font-size: 12px;
      border-bottom: 1px solid var(--background-modifier-border-hover);
      font-weight: normal;
    }
    .dsc-debug-badge {
      padding: 4px 8px;
      border-radius: 4px;
      font-size: 11px;
    }
    .dsc-debug-pre {
      margin: 0;
      padding: 8px;
      max-height: 180px;
      overflow: auto;
      white-space: pre-wrap;
      word-break: break-word;
      font-size: 11px;
      font-family: var(--font-monospace);
      background: var(--background-secondary);
      border-radius: 6px;
    }
    .dsc-debug-details {
      margin-top: 8px;
      font-size: 11px;
    }
    .dsc-debug-sample {
      font-family: var(--font-monospace);
      padding: 2px 0;
      color: var(--text-muted);
      word-break: break-all;
    }
  `;

export function injectStyles(): void {
  if (document.getElementById("dsc-styles")) return;
  const style = document.createElement("style");
  style.id = "dsc-styles";
  style.textContent = PLUGIN_STYLES;
  document.head.appendChild(style);
}
