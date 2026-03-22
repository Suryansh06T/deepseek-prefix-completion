import { App, Plugin, PluginSettingTab, Setting, requestUrl, MarkdownView } from 'obsidian';
import { StateField, StateEffect, Transaction, Prec } from "@codemirror/state";
import { EditorView, keymap, Decoration, DecorationSet, WidgetType, ViewPlugin, ViewUpdate } from "@codemirror/view";

// --- SETTINGS INTERFACE ---
interface DeepSeekSettings {
	apiKey: string;
}

const DEFAULT_SETTINGS: DeepSeekSettings = {
	apiKey: ''
}

// --- CODEMIRROR 6 STATE & EFFECTS ---
// Defines an effect to push the API response into the editor state
export const setFimText = StateEffect.define<{text: string, pos: number} | null>();

// Manages the ghost text state internally
const fimState = StateField.define<{text: string, pos: number} | null>({
	create() { return null; },
	update(value, tr) {
		// Update state if we receive the fetch result
		for (const effect of tr.effects) {
			if (effect.is(setFimText)) return effect.value;
		}
		
		// Clear ghost text if the user types or deletes something (unless it's our Tab insertion)
		if (tr.docChanged) {
			const isOurInsert = tr.annotation(Transaction.userEvent) === "fim-insert";
			if (!isOurInsert) return null;
		}
		
		// Clear ghost text if the user moves the cursor away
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
		// Uses Obsidian's native muted text color variable
		span.style.color = "var(--text-faint)"; 
		span.style.pointerEvents = "none";
		span.style.fontStyle = "italic";
		return span;
	}
}

// --- SENTENCE PARSER ---
// Safely splits mathematical theorems and standard sentences
function getNextSentence(text: string): { sentence: string, remainder: string } {
	// Matches up to a period, exclamation, or question mark followed by a space/newline.
	// This prevents breaking on decimals like 3.14 in math contexts.
	const match = text.match(/^([\s\S]*?(?:[.!?](?=\s|$)|[\n]))/);
	if (match && match[1]) {
		const sentence = match[1];
		const remainder = text.slice(sentence.length);
		return { sentence, remainder };
	}
	// If no sentence boundary is found, return the whole chunk
	return { sentence: text, remainder: "" };
}

// --- KEYMAP INTERCEPTOR ---
// We wrap this in Prec.highest so it intercepts Tab BEFORE Obsidian's default formatting kicks in.
const fimKeymap = Prec.highest(keymap.of([{
	key: "Tab",
	run: (view) => {
		const state = view.state.field(fimState, false);
		if (!state || !state.text) return false; // Let normal Tab behavior happen

		// Get the next sentence
		const { sentence, remainder } = getNextSentence(state.text);

		// Insert sentence and update the remaining ghost text
		view.dispatch({
			changes: { from: state.pos, insert: sentence },
			selection: { anchor: state.pos + sentence.length },
			annotations: Transaction.userEvent.of("fim-insert"),
			effects: setFimText.of(remainder ? { text: remainder, pos: state.pos + sentence.length } : null)
		});
		return true; // Prevent default Tab behavior
	}
}, {
	key: "Escape",
	run: (view) => {
		const state = view.state.field(fimState, false);
		if (!state || !state.text) return false;
		// Clear the ghost text on Esc
		view.dispatch({ effects: setFimText.of(null) });
		return true;
	}
}]));

// --- STATUS BAR SYNC EXTENSION ---
// This listens to CodeMirror state changes and safely updates the Obsidian UI
function statusBarSyncExtension(plugin: DeepSeekFIMPlugin) {
	return ViewPlugin.fromClass(class {
		update(update: ViewUpdate) {
			const state = update.state.field(fimState, false);
			// Check if we actively have ghost text
			if (state && state.text) {
				plugin.setStatusBar('DeepSeek: FIM Active');
			} else if (plugin.statusBarText.getText() === 'DeepSeek: FIM Active') {
				// Revert to Ready if ghost text was just dismissed
				plugin.setStatusBar('DeepSeek: Ready');
			}
		}
	});
}

// --- MAIN PLUGIN CLASS ---
export default class DeepSeekFIMPlugin extends Plugin {
	settings: DeepSeekSettings;
	statusBarText: HTMLElement;

	async onload() {
		await this.loadSettings();

		// Initialize Status Bar Element
		this.statusBarText = this.addStatusBarItem();
		this.setStatusBar('DeepSeek: Ready');

		// Register the CodeMirror extensions (including our UI sync)
		this.registerEditorExtension([fimState, fimKeymap, statusBarSyncExtension(this)]);

		// Add the settings tab
		this.addSettingTab(new DeepSeekSettingTab(this.app, this));

		// Register the manual trigger command
		this.addCommand({
			id: 'trigger-deepseek-fim',
			name: 'Trigger DeepSeek FIM (Ghost Text)',
			editorCallback: async (editor, view) => {
				if (!this.settings.apiKey) {
					this.setStatusBar('DeepSeek: Missing API Key!');
					return;
				}

				this.setStatusBar('DeepSeek: Fetching...');

				const doc = editor.getValue();
				
				// Convert Obsidian cursor to flat document offset
				// @ts-ignore - Accessing the underlying CodeMirror instance
				const cmView = view.editor.cm as EditorView;
				const pos = cmView.state.selection.main.head;

				const prefix = doc.slice(0, pos);
				const suffix = doc.slice(pos);

				try {
					// Use Obsidian's requestUrl to bypass CORS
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

					const completionText = response.json.choices[0].text;

					if (completionText) {
						cmView.dispatch({
							effects: setFimText.of({ text: completionText, pos: pos })
						});
						// Status bar will automatically update to 'FIM Active' via the ViewPlugin
					} else {
						this.setStatusBar('DeepSeek: Ready');
					}
				} catch (error) {
					console.error("DeepSeek FIM API Error:", error);
					this.setStatusBar('DeepSeek: API Error');
					setTimeout(() => this.setStatusBar('DeepSeek: Ready'), 3000);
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
