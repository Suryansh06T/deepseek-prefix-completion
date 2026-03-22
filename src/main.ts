import { App, Plugin, PluginSettingTab, Setting, requestUrl, MarkdownView, TFile, Notice } from 'obsidian';
import { StateField, StateEffect, Transaction, Prec } from "@codemirror/state";
import { EditorView, keymap, Decoration, WidgetType, ViewPlugin, ViewUpdate } from "@codemirror/view";

// --- SETTINGS INTERFACE ---
interface DeepSeekSettings {
    apiKey: string;
    maxContextFiles: number;
    linkDegree: number;
}

const DEFAULT_SETTINGS: DeepSeekSettings = {
    apiKey: '',
    maxContextFiles: 30,
    linkDegree: 1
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

    // --- CONTEXT EXTRACTION (BFS Traversal) ---
    async getLinkedNotesContext(activeFile: TFile, degree: number, maxFiles: number): Promise<string> {
        const contextFiles = new Set<TFile>();
        const visitedPaths = new Set<string>();
        // Queue stores the file and its current depth/degree from the active file
        const queue: {file: TFile, currentDepth: number}[] = [{file: activeFile, currentDepth: 0}];
        
        visitedPaths.add(activeFile.path);

        while (queue.length > 0 && contextFiles.size < maxFiles) {
            const { file, currentDepth } = queue.shift()!;

            // Add to context if it's not the active file itself
            if (currentDepth > 0) {
                contextFiles.add(file);
            }

            // If we haven't reached the max degree, find neighbors
            if (currentDepth < degree) {
                const cache = this.app.metadataCache.getFileCache(file);

                // 1. Outgoing Links
                if (cache?.links) {
                    for (const link of cache.links) {
                        const destFile = this.app.metadataCache.getFirstLinkpathDest(link.link, file.path);
                        if (destFile && destFile instanceof TFile && !visitedPaths.has(destFile.path)) {
                            visitedPaths.add(destFile.path);
                            queue.push({ file: destFile, currentDepth: currentDepth + 1 });
                        }
                    }
                }

                // 2. Incoming Links (Backlinks)
                const resolved = this.app.metadataCache.resolvedLinks;
                for (const [sourcePath, destinations] of Object.entries(resolved)) {
                    if (destinations[file.path] && !visitedPaths.has(sourcePath)) {
                        const srcFile = this.app.vault.getAbstractFileByPath(sourcePath);
                        if (srcFile && srcFile instanceof TFile) {
                            visitedPaths.add(sourcePath);
                            queue.push({ file: srcFile, currentDepth: currentDepth + 1 });
                        }
                    }
                }
            }
        }

        // Read contents
        let contextString = "";
        for (const file of contextFiles) {
            if (file.extension !== 'md') continue;
            const content = await this.app.vault.cachedRead(file);
            contextString += `\n\n--- Note Title: ${file.basename} ---\n${content}`;
        }

        return contextString;
    }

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
                    new Notice("DeepSeek: Missing API Key!");
                    return;
                }

                this.setStatusBar('DeepSeek: Fetching...');
                
                // Increment version for this specific request
                const currentRequestVersion = ++this.requestVersion;

                // @ts-ignore - Accessing the underlying CodeMirror instance
                const cmView = view.editor.cm as EditorView;
                const pos = cmView.state.selection.main.head;

                // --- NEW: FETCH LINKED CONTEXT ---
                const mdView = this.app.workspace.getActiveViewOfType(MarkdownView);
                const activeFile = mdView?.file;
                let linkedContext = "";
                
                if (activeFile) {
                    linkedContext = await this.getLinkedNotesContext(
                        activeFile, 
                        this.settings.linkDegree, 
                        this.settings.maxContextFiles
                    );
                }

                // --- PREFIX EXTRACTION (Using CodeMirror native state instead of Obsidian's getValue to ensure exact offset matching) ---
                const SAFE_CHAR_LIMIT = 24000;
                const fromOffset = Math.max(0, pos - SAFE_CHAR_LIMIT);
                const prefix = cmView.state.sliceDoc(fromOffset, pos);

                // Construct system prompt with academic persona and linked notes
                let systemPrompt = `You are a rigorous academic assistant helping the user write mathematical notes in Obsidian. 
Continue the text naturally, matching the user's style. Use rigorous mathematical definitions, theorems, and LaTeX formatting ($...$ and $$...$$).`;
                
                if (linkedContext.trim().length > 0) {
                    systemPrompt += `\n\nHere is the background context from the user's linked atomic notes:\n${linkedContext}`;
                }

                try {
                    const response = await requestUrl({
                        url: 'https://api.deepseek.com/beta/chat/completions',
                        method: 'POST',
                        headers: {
                            'Content-Type': 'application/json',
                            'Authorization': `Bearer ${this.settings.apiKey.trim()}`
                        },
                        body: JSON.stringify({
                            model: "deepseek-chat",
                            messages: [
                                { role: "system", content: systemPrompt },
                                { role: "user", content: "I am writing an academic note in Obsidian. Please directly continue the text strictly from where the assistant leaves off. DO NOT output conversational filler, introductory remarks, or 'Here is the continuation'." },
                                { role: "assistant", content: prefix, prefix: true }
                            ],
                            max_tokens: 256,
                            temperature: 0.1,
                            stop: ["\n\n\n"] 
                        })
                    });

                    // If a new request was triggered while this one was fetching, discard this result.
                    if (this.requestVersion !== currentRequestVersion) return;

                    let completionText = response.json.choices[0].message.content;

                    if (completionText) {
                        // --- OVERLAP REDUCTION (Prevents repeated lines) ---
                        // We use the exact CodeMirror state to get the immediate prefix for flawless matching
                        const immediatePrefix = cmView.state.sliceDoc(Math.max(0, pos - 256), pos);
                        const maxOverlap = Math.min(immediatePrefix.length, completionText.length, 256);
                        
                        for (let i = maxOverlap; i > 0; i--) {
                            const endOfPrefix = immediatePrefix.slice(-i);
                            if (completionText.startsWith(endOfPrefix)) {
                                completionText = completionText.slice(i);
                                break;
                            }
                        }

                        // Check if there's actual text remaining after overlap reduction
                        if (completionText.length > 0) {
                            cmView.dispatch({
                                effects: setFimText.of({ text: completionText, pos: pos })
                            });
                        } else {
                            this.setStatusBar('DeepSeek: Ready');
                            new Notice("DeepSeek: Model returned text, but it completely overlapped with your existing text and was ignored.");
                        }
                    } else {
                        this.setStatusBar('DeepSeek: Ready');
                        new Notice("DeepSeek: Model generated an empty completion.");
                    }
                } catch (error) {
                    if (this.requestVersion === currentRequestVersion) {
                        console.error("DeepSeek Chat Prefix API Error:", error);
                        this.setStatusBar('DeepSeek: API Error');
                        new Notice(`DeepSeek API Error: Check developer console (Ctrl+Shift+I).`);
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
            .setDesc('Enter your DeepSeek API key (must be enabled for Beta Chat Prefix)')
            .addText(text => text
                .setPlaceholder('sk-...')
                .setValue(this.plugin.settings.apiKey)
                .onChange(async (value) => {
                    this.plugin.settings.apiKey = value;
                    await this.plugin.saveSettings();
                }));

        new Setting(containerEl)
            .setName('Max Context Files')
            .setDesc('Maximum number of linked notes to include as context. Higher means smarter completions but consumes more tokens and takes longer.')
            .addSlider(slider => slider
                .setLimits(1, 100, 1)
                .setValue(this.plugin.settings.maxContextFiles)
                .setDynamicTooltip()
                .onChange(async (value) => {
                    this.plugin.settings.maxContextFiles = value;
                    await this.plugin.saveSettings();
                }));

        new Setting(containerEl)
            .setName('Link Degree (Depth)')
            .setDesc('How far to traverse links. 1 = direct links only. 2 = links of links.')
            .addSlider(slider => slider
                .setLimits(1, 5, 1)
                .setValue(this.plugin.settings.linkDegree)
                .setDynamicTooltip()
                .onChange(async (value) => {
                    this.plugin.settings.linkDegree = value;
                    await this.plugin.saveSettings();
                }));
    }
}
