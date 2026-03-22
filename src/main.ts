import { App, Plugin, PluginSettingTab, Setting, requestUrl, MarkdownView } from 'obsidian';
import { StateField, StateEffect, Transaction, Prec } from "@codemirror/state";
import { EditorView, keymap, Decoration, WidgetType, ViewPlugin, ViewUpdate } from "@codemirror/view";

// --- SETTINGS INTERFACE ---
interface DeepSeekSettings {
    apiKey: string;
}

const DEFAULT_SETTINGS: DeepSeekSettings = {
    apiKey: ''
}

// --- CODEMIRROR 6 STATE & EFFECTS ---
export const setFimText = StateEffect.define<{text: string, pos: number} | null>();

const fimState = StateField.define<{text: string, pos: number} | null>({
    create() { return null; },
    update(value, tr) {
        for (const effect of tr.effects) {
            if (effect.is(setFimText)) return effect.value;
        }
        
        if (tr.docChanged) {
            const isOurInsert = tr.annotation(Transaction.userEvent) === "fim-insert";
            if (!isOurInsert) return null;
        }
        
        if (tr.selection && value) {
            if (tr.selection.main.head !== value.pos) return null;
        }
        return value;
    },
    provide: f => EditorView.decorations.from(f, v => {
        if (!v || !v.text) return Decoration.none;
        const widget = new GhostTextWidget(v.text);
        return Decoration.set([Decoration.widget({ widget, side: 1 }).range(v.pos)]);
    })
});

// --- GHOST TEXT RENDERER ---
class GhostTextWidget extends WidgetType {
    constructor(readonly text: string) { super(); }
    toDOM() {
        const span = document.createElement("span");
        span.textContent = this.text;
        span.style.color = "var(--text-faint)"; 
        span.style.pointerEvents = "none";
        span.style.fontStyle = "italic";
        // CRITICAL: Allows multi-line completions (e.g. block math or code) to render properly
        span.style.whiteSpace = "pre"; 
        return span;
    }
}

// --- WORD PARSER (Math-Safe) ---
// Safely gets the next word/token without breaking LaTeX commands or decimals
function getNextChunk(text: string): { chunk: string, remainder: string } {
    // Matches up to the next whitespace boundary
    const match = text.match(/^(\s*\S+\s*)/);
    if (match && match[1]) {
        const chunk = match[1];
        const remainder = text.slice(chunk.length);
        return { chunk, remainder };
    }
    return { chunk: text, remainder: "" };
}

// --- KEYMAP INTERCEPTOR ---
const fimKeymap = Prec.highest(keymap.of([
    {
        key: "Tab", // Accept FULL completion
        run: (view) => {
            const state = view.state.field(fimState, false);
            if (!state || !state.text) return false;

            view.dispatch({
                changes: { from: state.pos, insert: state.text },
                selection: { anchor: state.pos + state.text.length },
                annotations: Transaction.userEvent.of("fim-insert"),
                effects: setFimText.of(null)
            });
            return true;
        }
    }, 
    {
        key: "Mod-ArrowRight", // Ctrl+Right (or Cmd+Right) to accept word-by-word
        run: (view) => {
            const state = view.state.field(fimState, false);
            if (!state || !state.text) return false;

            const { chunk, remainder } = getNextChunk(state.text);

            view.dispatch({
                changes: { from: state.pos, insert: chunk },
                selection: { anchor: state.pos + chunk.length },
                annotations: Transaction.userEvent.of("fim-insert"),
                effects: setFimText.of(remainder ? { text: remainder, pos: state.pos + chunk.length } : null)
            });
            return true; 
        }
    },
    {
        key: "Escape", // Dismiss completion
        run: (view) => {
            const state = view.state.field(fimState, false);
            if (!state || !state.text) return false;
            view.dispatch({ effects: setFimText.of(null) });
            return true;
        }
    }
]));

// --- STATUS BAR SYNC EXTENSION ---
function statusBarSyncExtension(plugin: DeepSeekFIMPlugin) {
    return ViewPlugin.fromClass(class {
        update(update: ViewUpdate) {
            const state = update.state.field(fimState, false);
            if (state && state.text) {
                plugin.setStatusBar('DeepSeek: FIM Active');
            } else if (plugin.statusBarText.getText() === 'DeepSeek: FIM Active') {
                plugin.setStatusBar('DeepSeek: Ready');
            }
        }
    });
}

// --- MAIN PLUGIN CLASS ---
export default class DeepSeekFIMPlugin extends Plugin {
    settings: DeepSeekSettings;
    statusBarText: HTMLElement;
    private requestVersion = 0; // Tracks API requests to prevent stale overwrites

    async onload() {
        await this.loadSettings();

        this.statusBarText = this.addStatusBarItem();
        this.setStatusBar('DeepSeek: Ready');

        this.registerEditorExtension([fimState, fimKeymap, statusBarSyncExtension(this)]);
        this.addSettingTab(new DeepSeekSettingTab(this.app, this));

        this.addCommand({
            id: 'trigger-deepseek-fim',
            name: 'Trigger DeepSeek FIM (Ghost Text)',
            editorCallback: async (editor, view) => {
                if (!this.settings.apiKey) {
                    this.setStatusBar('DeepSeek: Missing API Key!');
                    return;
                }

                this.setStatusBar('DeepSeek: Fetching...');
                
                // Increment version for this specific request
                const currentRequestVersion = ++this.requestVersion;

                const doc = editor.getValue();
                
                // @ts-ignore
                const cmView = view.editor.cm as EditorView;
                const pos = cmView.state.selection.main.head;

                // --- PREFIX TRUNCATION & CONTEXT PRESERVATION ---
                // FIM has a 4K token limit (~16,000 chars). 
                const SAFE_CHAR_LIMIT = 4000;
                let prefix = "";
                
                // Safely grab view file metadata
                const mdView = this.app.workspace.getActiveViewOfType(MarkdownView);
                const fileName = mdView?.file?.basename || "Untitled";
                const yamlMatch = doc.match(/^---\n[\s\S]*?\n---\n/);
                const yaml = yamlMatch ? yamlMatch[0] : "";

                if (pos <= SAFE_CHAR_LIMIT) {
                    // If we are well within limits, just send the document up to the cursor.
                    prefix = doc.slice(0, pos);
                    // Lightly inject the file name if there's no yaml to give context
                    if (!yaml) {
                        prefix = `<!-- File: ${fileName} -->\n` + prefix;
                    }
                } else {
                    // If the document is huge, preserve the YAML and Title at the top,
                    // add a text break, and then attach the immediate context preceding the cursor.
                    const topContext = yaml ? yaml : `<!-- File: ${fileName} -->\n`;
                    const remainingLimit = Math.max(0, SAFE_CHAR_LIMIT - topContext.length - 10);
                    const immediatePrefix = doc.slice(0, pos).slice(-remainingLimit);
                    prefix = topContext + "\n...\n" + immediatePrefix;
                }

                const suffix = doc.slice(pos).slice(0, SAFE_CHAR_LIMIT);

                try {
                    const response = await requestUrl({
                        url: 'https://api.deepseek.com/beta/completions',
                        method: 'POST',
                        headers: {
                            'Content-Type': 'application/json',
                            'Authorization': `Bearer ${this.settings.apiKey}`
                        },
                        body: JSON.stringify({
                            model: "deepseek-chat",
                            prompt: prefix,
                            suffix: suffix,
                            max_tokens: 128,
                            temperature: 0.2
                        })
                    });

                    // If a new request was triggered while this one was fetching, discard this result.
                    if (this.requestVersion !== currentRequestVersion) return;

                    let completionText = response.json.choices[0].text;

                    if (completionText) {
                        // --- OVERLAP REDUCTION (Prevents repeated lines) ---
                        // FIM models sometimes repeat the text immediately preceding the cursor.
                        // We check the end of our prefix against the start of the completion to splice it out.
                        const immediatePrefix = doc.slice(0, pos);
                        const maxOverlap = Math.min(immediatePrefix.length, completionText.length, 256);
                        
                        for (let i = maxOverlap; i > 0; i--) {
                            const endOfPrefix = immediatePrefix.slice(-i);
                            if (completionText.startsWith(endOfPrefix)) {
                                completionText = completionText.slice(i);
                                break;
                            }
                        }

                        // Only render if there's actual text remaining
                        if (completionText.trim().length > 0) {
                            cmView.dispatch({
                                effects: setFimText.of({ text: completionText, pos: pos })
                            });
                        } else {
                            this.setStatusBar('DeepSeek: Ready');
                        }
                    } else {
                        this.setStatusBar('DeepSeek: Ready');
                    }
                } catch (error) {
                    if (this.requestVersion === currentRequestVersion) {
                        console.error("DeepSeek FIM API Error:", error);
                        this.setStatusBar('DeepSeek: API Error');
                        setTimeout(() => this.setStatusBar('DeepSeek: Ready'), 3000);
                    }
                }
            }
        });
    }

    setStatusBar(text: string) {
        if (this.statusBarText) {
            this.statusBarText.setText(text);
        }
    }

    async loadSettings() {
        this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
    }

    async saveSettings() {
        await this.saveData(this.settings);
    }
}

class DeepSeekSettingTab extends PluginSettingTab {
    plugin: DeepSeekFIMPlugin;

    constructor(app: App, plugin: DeepSeekFIMPlugin) {
        super(app, plugin);
        this.plugin = plugin;
    }

    display(): void {
        const {containerEl} = this;
        containerEl.empty();

        new Setting(containerEl)
            .setName('DeepSeek API Key')
            .setDesc('Enter your DeepSeek API key (must be enabled for Beta FIM)')
            .addText(text => text
                .setPlaceholder('sk-...')
                .setValue(this.plugin.settings.apiKey)
                .onChange(async (value) => {
                    this.plugin.settings.apiKey = value;
                    await this.plugin.saveSettings();
                }));
    }
}
