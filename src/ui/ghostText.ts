/** CodeMirror 6 ghost-text state, widget and keymap integration. */

import {
  Decoration,
  DecorationSet,
  EditorView,
  WidgetType,
  keymap,
} from "@codemirror/view";
import {
  Extension,
  Prec,
  StateEffect,
  StateField,
  Transaction,
} from "@codemirror/state";

export interface GhostKeymapHost {
  busy: boolean;
  acceptNextSentence(view: EditorView): void;
  abortStream(): void;
  clearGhost(view: EditorView): void;
}

export interface GhostPayload {
  text: string;
  anchorPos: number;
}
export const effectSetGhost = StateEffect.define<GhostPayload>();
export const effectClearGhost = StateEffect.define<void>();

export const ghostStateField = StateField.define<GhostPayload | null>({
  create: () => null,
  update(value, tr: Transaction): GhostPayload | null {
    for (const effect of tr.effects) {
      if (effect.is(effectSetGhost)) return effect.value;
      if (effect.is(effectClearGhost)) return null;
    }
    if (tr.docChanged) return null;
    if (value !== null) {
      const newHead = tr.state.selection.main.head;
      if (newHead !== value.anchorPos) return null;
    }
    return value;
  },
});

export class GhostWidget extends WidgetType {
  constructor(readonly text: string) {
    super();
  }
  toDOM(): HTMLElement {
    const el = document.createElement("span");
    el.className = "dsc-ghost-text";
    el.textContent = this.text;
    return el;
  }
  ignoreEvent(): boolean {
    return true;
  }
}

export const ghostDecorationField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(_, tr: Transaction): DecorationSet {
    const state = tr.state.field(ghostStateField);
    if (!state || !state.text) return Decoration.none;
    return Decoration.set([
      Decoration.widget({
        widget: new GhostWidget(state.text),
        side: 1,
      }).range(state.anchorPos),
    ]);
  },
  provide: (f) => EditorView.decorations.from(f),
});

export interface GhostKeyBinding {
  key: string;
  run(view: EditorView): boolean;
}

export function createGhostKeyBindings(
  plugin: GhostKeymapHost
): GhostKeyBinding[] {
  return [
    {
      key: "Tab",
      run(view: EditorView): boolean {
        let ghost: GhostPayload | null = null;
        try {
          ghost = view.state.field(ghostStateField);
        } catch {
          return false;
        }
        if (!ghost || !ghost.text) return false;
        plugin.acceptNextSentence(view);
        return true;
      },
    },
    {
      key: "Escape",
      run(view: EditorView): boolean {
        if (plugin.busy) {
          plugin.abortStream();
          return true;
        }
        let ghost: GhostPayload | null = null;
        try {
          ghost = view.state.field(ghostStateField);
        } catch {
          return false;
        }
        if (!ghost) return false;
        plugin.clearGhost(view);
        return true;
      },
    },
  ];
}

export function buildKeymap(plugin: GhostKeymapHost): Extension {
  return Prec.highest(keymap.of(createGhostKeyBindings(plugin)));
}

/** Owns sentence-by-sentence acceptance state for the active ghost text. */
export class GhostSession {
  private sentences: string[] = [];
  private index = 0;

  setSentences(sentences: string[]): void {
    this.sentences = sentences;
    this.index = 0;
  }

  clear(): void {
    this.sentences = [];
    this.index = 0;
  }

  hasNext(): boolean {
    return this.index < this.sentences.length;
  }

  takeNext(): { sentence: string; remaining: string; remainingCount: number } | null {
    if (!this.hasNext()) return null;
    const sentence = this.sentences[this.index++];
    const remaining = this.sentences.slice(this.index).join("");
    return {
      sentence,
      remaining,
      remainingCount: this.sentences.length - this.index,
    };
  }
}
