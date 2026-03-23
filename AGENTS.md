# DeepSeek Prefix Completion Plugin — Developer Handover

## Project Overview

**Plugin ID**: `deepseek-prefix-completion`

**Purpose**: A ghost-text writing assistant that uses DeepSeek's Chat Prefix Completion (Beta) to continue writing in-place, enriched with context from linked notes in the user's Obsidian vault.

**Current Version**: 1.0.0

**Min App Version**: 1.4.0

### Key Features

- **Prefix Completion**: Uses DeepSeek's `/beta/chat/completions` endpoint with `prefix: true` to force the model to continue from the exact cursor position
- **Link Graph Context**: Automatically gathers context from wiki-linked notes (both outgoing and incoming) up to configurable degrees of separation
- **Ghost Text UI**: Shows completion as grey, italic ghost text that can be accepted sentence-by-sentence
- **Tab to Accept**: Press Tab to accept one sentence at a time, maintaining user control
- **Document Analysis**: Analyzes document structure (headings, frontmatter, list styles, wikilink density, etc.) to tailor the system prompt
- **Context Debug Modal**: Detailed diagnostic view showing exactly what context was sent to the API
- **Comprehensive Settings**: Fine-tune token limits, character budgets, link degrees, and temperature

---

## Architecture & Code Organization

### File Structure

```
deepseek-prefix-completion/
├── src/
│   └── main.ts          # All plugin code (currently monolithic—see refactoring notes)
├── main.js              # Built output (generated)
├── manifest.json        # Plugin metadata
├── styles.css           # Plugin styles (minimal)
├── esbuild.config.mjs   # Build configuration
├── tsconfig.json        # TypeScript configuration
├── package.json         # Dependencies and scripts
└── versions.json        # Version → minAppVersion mapping
```

### Main Components (in `src/main.ts`)

1. **Plugin Class** (`DeepSeekCompletionPlugin`)
   - Main entry point, extends `Plugin`
   - Manages lifecycle, settings, and command registration
   - Coordinates the completion workflow

2. **Settings** (`DeepSeekSettings` interface + `DEFAULT_SETTINGS`)
   - API key storage (local, vault-specific)
   - `linkDegree`: 1–4 hops for context gathering
   - `maxTokens`: Completion length limit (default 300)
   - `prefixTailChars`: Size of prefix sent to model (default 400)
   - `maxBodyChars`: Document body context size (default 3000)
   - `maxCharsDepth1` / `maxCharsDepth2Plus`: Per-note character budgets
   - `maxFilesDepth1` / `maxFilesDepth2Plus`: Per-degree file limits
   - `temperature`: Sampling temperature (0–1)

3. **Ghost Text System** (CodeMirror 6 integration)
   - `ghostStateField`: State field holding the ghost text payload
   - `ghostDecorationField`: Renders the ghost text widget
   - `GhostWidget`: Custom widget type for displaying ghost text
   - `effectSetGhost` / `effectClearGhost`: State effects for updates
   - `buildKeymap()`: Tab (accept sentence) and Escape (dismiss) handlers using `Prec.highest`

4. **Completion Workflow**
   - `triggerCompletion()`: Main async flow
     1. Build linked-note context (`buildLinkedContext`)
     2. Split document into body + prefix tail (strips trailing whitespace)
     3. Analyze document structure (`analyzeDocument`)
     4. Build messages (`buildMessages`) with system prompt, user context, and assistant prefix
     5. Call DeepSeek API (`callDeepSeekPrefixCompletion`)
     6. Handle empty responses (show diagnostic modal)
     7. Strip any echoed prefix from the completion
     8. Split completion into sentences (`splitSentences`)
     9. Show ghost text via state effect
   - `acceptNextSentence()`: Insert one sentence and update remaining ghost text
   - `clearGhost()`: Dismiss ghost text

5. **Link Graph Traversal**
   - `getOutgoingFiles()`: Files linked from current note (wiki-links + embeds)
   - `getIncomingFiles()`: Files that link to current note (backlinks)
   - `buildLinkedContext()`: BFS up to `linkDegree`, respecting per-depth file/char caps
   - `formatLinkedContext()`: Organizes notes into sections (depth-1 outgoing/incoming, depth-2+ grouped by via)

6. **Document Analysis** (`analyzeDocument`)
   - Detects: frontmatter (tags, keys), headings, list style, callouts, code blocks, blockquotes, wikilinks
   - Computes: wikilink density, avg words/paragraph, estimated register (formal/casual/technical/mixed)
   - Infers: note type hint (daily/meeting/literature/MOC/project/permanent/general)
   - Used to tailor the system prompt to the document's style and purpose

7. **Prompt Builder** (`buildMessages`)
   - System prompt: 8 core rules (output only continuation, match voice, respect structure, use linked notes, etc.)
   - User message: document fingerprint (analysis results), link graph summary, document body
   - Assistant message: the prefix tail with `prefix: true`
   - Note-type-specific guidance injected based on `docAnalysis.noteTypeHint`

8. **Modals**
   - `DiagnosticModal`: Shows raw API response when completion is empty (helps debug finish_reason issues)
   - `ContextDebugModal`: Detailed table of context sent (document split, linked notes table with truncation/exclusion flags)

9. **Status Bar**
   - Persistent status bar item showing state (fetching, sentence count, errors)
   - Auto-clears transient messages after timeout

---

## Technical Stack

- **Language**: TypeScript (strict null checks, ES2018 target)
- **Build**: esbuild (bundles all deps except `obsidian` and CodeMirror packages)
- **Editor Integration**: CodeMirror 6 (`@codemirror/state`, `@codemirror/view`)
- **Obsidian API**: `obsidian` package (latest)
- **Node**: LTS (18+ recommended)
- **Package Manager**: npm

### External Dependencies (runtime, loaded by Obsidian)

- `@codemirror/state` (^6.4.1)
- `@codemirror/view` (^6.26.3)

These are marked as external in esbuild and must be available in the plugin environment. Obsidian ships these, so they're safe to externalize.

### Dev Dependencies (build only)

- `esbuild` (^0.24.0)
- `typescript` (^5.0.0)
- `tslib` (2.6.2)
- `@types/node` (^22.10.2)
- `obsidian` (latest—type definitions only)

---

## Build & Development

### Install Dependencies

```bash
npm install
```

### Development (watch mode)

```bash
npm run dev
```

This starts esbuild in watch mode; `main.js` is rebuilt on every change with inline sourcemaps.

### Production Build

```bash
npm run build
```

Produces minified `main.js` without sourcemaps.

### Version Bumping

```bash
npm version patch|minor|major
```

This triggers the `version` script (`node version-bump.mjs`) which:
- Updates `manifest.json` version to match `package.json`
- Updates `versions.json` with the new version → `minAppVersion` mapping (if not already present)

**Important**: After `npm version`, commit the updated `manifest.json` and `versions.json`.

---

## Testing & Debugging

### Manual Testing in Obsidian

1. Build: `npm run build`
2. Copy artifacts to vault:
   ```
   <vault>/.obsidian/plugins/deepseek-prefix-completion/
   ├── main.js
   ├── manifest.json
   └── styles.css (empty but required if present)
   ```
3. Reload Obsidian (Ctrl+R / Cmd+R)
4. Enable plugin in **Settings → Community plugins**
5. Configure API key in plugin settings
6. Open a markdown note with some text and links
7. Press **Alt+Space** to trigger completion
8. Use **Tab** to accept sentences, **Escape** to dismiss

### Debug Tools

- **Browser Console**: Obsidian's developer tools (Ctrl+Shift+I) show `console.debug` output from the plugin
- **Context Debug Modal**: Command "Show last context debug info" displays the exact context sent in the last request
- **Diagnostic Modal**: Auto-shown when API returns empty completion; includes raw response and `finish_reason`

### Common Debug Scenarios

| Symptom | Likely Cause | Fix |
|---------|--------------|-----|
| Empty completion, `finish_reason: "stop"`, 0 tokens | Prefix tail ended with whitespace/newlines → model saw completed doc | Plugin strips trailing whitespace; ensure cursor is inside a sentence, not at a blank line |
| `finish_reason: "length"` with 0 tokens | Prefix tail too long, model emits EOS immediately | Reduce "Prefix tail characters" setting |
| HTTP 4xx | Invalid or missing API key | Check settings, ensure key is entered correctly |
| No ghost text appears | Tab handler not firing (CodeMirror extension issue) | Check console for errors; verify `buildEditorExtension()` includes keymap with `Prec.highest` |

---

## Settings & Configuration

All settings are persisted via `this.saveData()` / `this.loadData()` in the vault's plugin data file (`<vault>/.obsidian/plugins/deepseek-prefix-completion/data.json`).

### Settings Tab

Organized into sections:
1. **API**: DeepSeek API key (required)
2. **Completion**: max tokens, temperature, prefix tail chars, document body chars
3. **Linked-note context**: link degree, max chars/files per depth

Hotkey reference displayed at bottom (Alt+Space, Tab, Escape).

---

## Code Quality & Conventions

### Current State

The plugin is **currently a single file** (`src/main.ts`, ~1500 lines). While functional, it violates the recommended separation of concerns. A refactor is advised:

**Recommended structure**:
```
src/
├── main.ts                 # Plugin lifecycle, command registration
├── settings.ts             # Settings interface, defaults
├── api/
│   ├── deepseek.ts         # API call, message types
│   └── prompt.ts           # buildMessages(), document analysis
├── context/
│   ├── linkedNotes.ts      # Link graph traversal, formatting
│   └── documentAnalysis.ts # DocumentAnalyzer class/function
├── ui/
│   ├── ghostText.ts        # CM6 state fields, widget, keymap
│   ├── modals.ts           # DiagnosticModal, ContextDebugModal
│   └── statusBar.ts        # Status bar helper
└── utils/
    ├── sentences.ts        # splitSentences()
    └── types.ts            # Shared interfaces (LinkedNoteInfo, ContextDebugInfo, etc.)
```

### Coding Style

- TypeScript with `strictNullChecks: true`
- Prefer `async/await` with try/catch
- Use Obsidian's `register*` helpers for cleanup (currently done via `registerEditorExtension`, `addCommand`, etc.)
- Status bar updates should be debounced/cleared appropriately (already implemented with `statusClearTimer`)
- Avoid blocking operations on the main thread (API is async; file reads use `cachedRead`)

---

## Release Process

1. Update version in `package.json` (or use `npm version`)
2. Run `npm run build` and verify `main.js` is generated
3. Verify `manifest.json` has correct version, id, minAppVersion
4. Update `versions.json` if needed (automated by `npm version`)
5. Test the built plugin manually in a clean Obsidian vault
6. Create GitHub release with tag exactly matching `manifest.json` version (no `v` prefix)
7. Attach `main.js`, `manifest.json`, `styles.css` (if present) as separate assets
8. Submit plugin to Obsidian community plugin registry (if initial release or version bump)

### Required Manifest Fields

```json
{
  "id": "deepseek-prefix-completion",  // never change after release
  "name": "DeepSeek Prefix Completion",
  "version": "x.y.z",
  "minAppVersion": "1.4.0",
  "description": "Ghost-text writing assistant powered by DeepSeek's prefix-completion API, with context from your linked notes.",
  "author": "Your Name",
  "authorUrl": "",
  "isDesktopOnly": false
}
```

---

## Security & Privacy Considerations

- **API Key**: Stored locally in vault's plugin data (`data.json`), never transmitted except to DeepSeek's API
- **Data Sent**: Current document + linked-note content (up to configured character limits) sent to DeepSeek
- **No Telemetry**: Plugin does not collect or transmit usage analytics
- **External Service**: DeepSeek API (https://api.deepseek.com/beta/chat/completions) — users must provide their own API key
- **Disclosure**: README clearly states data is sent to DeepSeek; users must opt-in by entering API key

---

## Troubleshooting

### Plugin doesn't load
- Ensure `main.js` and `manifest.json` are at plugin root in `.obsidian/plugins/deepseek-prefix-completion/`
- Check Obsidian console (Ctrl+Shift+I) for errors
- Verify `minAppVersion` in manifest is ≤ Obsidian version

### Commands not appearing
- Verify `addCommand` runs in `onload()` (it does)
- Check that command IDs are unique (they are)
- Reload Obsidian after building

### Settings not persisting
- All settings changes call `await this.saveData()` (verified)
- Check vault permissions for writing to `.obsidian/plugins/deepseek-prefix-completion/data.json`

### API errors
- Status bar shows error message; also logged to console
- Common: invalid API key, network issues, rate limits
- Diagnostic modal helps debug empty completions

### Ghost text not showing
- Ensure CodeMirror extension is registered (`registerEditorExtension`)
- Check that `ghostStateField` effect is dispatched correctly
- Verify CSS `.dsc-ghost-text` is injected (should be in `<head>`)

---

## Future Improvements / Tech Debt

1. **Refactor monolithic `main.ts`** into separate modules (see recommended structure above)
2. **Consider streaming**: Currently waits for full completion; could stream tokens for better UX
3. **Caching**: Cache linked-note content to avoid re-reading on every trigger (currently uses `cachedRead` which is decent)
4. **Rate limiting**: Add debouncing to prevent rapid-fire API calls
5. **Mobile testing**: Plugin is `isDesktopOnly: false` but CodeMirror 6 integration should be verified on mobile
6. **Unit tests**: None exist; consider adding tests for `analyzeDocument`, `splitSentences`, `buildLinkedContext` logic
7. **Error handling**: Some error paths could be more user-friendly (e.g., network failures)

---

## References

- Obsidian Sample Plugin: https://github.com/obsidianmd/obsidian-sample-plugin
- Obsidian API Docs: https://docs.obsidian.md
- DeepSeek API: https://platform.deepseek.com/docs
- CodeMirror 6: https://codemirror.net/
- Obsidian Developer Policies: https://docs.obsidian.md/Developer+policies
- Plugin Guidelines: https://docs.obsidian.md/Plugins/Releasing/Plugin+guidelines

---

## Contact & Handover

**Original Author**: [Your Name]
**Handover Date**: 2026-03-22

For questions about the implementation, refer to:
- Inline comments in `src/main.ts` (extensive)
- This AGENTS.md document
- The README.md for user-facing documentation

---

## Appendix: Quick Command Reference

| Command ID | Name | Hotkey | Description |
|------------|------|--------|-------------|
| `deepseek-trigger-completion` | Trigger DeepSeek prefix completion | Alt+Space | Starts the completion workflow |
| `deepseek-show-context-debug` | Show last context debug info | — | Opens modal with last request's context |

---

## Appendix: Settings Reference

| Setting | Default | Min | Max | Description |
|---------|---------|-----|-----|-------------|
| `apiKey` | "" | — | — | DeepSeek API key (required) |
| `linkDegree` | 2 | 1 | 4 | Hops to follow links |
| `maxTokens` | 300 | 1 | — | Maximum completion tokens |
| `prefixTailChars` | 400 | 1 | — | Prefix size (chars at cursor) |
| `maxBodyChars` | 3000 | 0 | — | Document body context (chars) |
| `maxCharsDepth1` | 0 | 0 | — | Max chars per depth-1 note (0 = unlimited) |
| `maxCharsDepth2Plus` | 1000 | 1 | — | Max chars per depth-2+ note |
| `maxFilesDepth1` | 10 | 1 | — | Max depth-1 files to include |
| `maxFilesDepth2Plus` | 6 | 1 | — | Max depth-2+ files to include |
| `temperature` | 0.7 | 0 | 1 | Sampling temperature |

---

## Appendix: API Payload Structure

**Endpoint**: `POST https://api.deepseek.com/beta/chat/completions`

**Payload**:
```json
{
  "model": "deepseek-chat",
  "messages": [
    { "role": "system", "content": "..." },
    { "role": "user", "content": "..." },
    { "role": "assistant", "content": "<prefix tail>", "prefix": true }
  ],
  "max_tokens": <maxTokens>,
  "temperature": <temperature>
}
```

**Response**:
```json
{
  "choices": [{ "message": { "content": "..." }, "finish_reason": "stop|length|..." }],
  "usage": { "prompt_tokens": ..., "completion_tokens": ... }
}
```

---

## Appendix: General Obsidian Plugin Guidelines

The following are standard best practices for Obsidian plugin development (also applicable to this project):

### Environment & tooling

- Node.js: use current LTS (Node 18+ recommended)
- Package manager: npm
- Bundler: esbuild (this project uses esbuild)
- Types: `obsidian` type definitions

### Install & Build

```bash
npm install
npm run dev      # watch mode
npm run build    # production
```

### File & folder conventions

- Organize code into multiple files (recommended refactor above)
- Source lives in `src/`. Keep `main.ts` focused on plugin lifecycle.
- Do not commit build artifacts (`node_modules/`, `main.js`).
- Release artifacts: `main.js`, `manifest.json`, `styles.css`.

### Manifest rules

- `id`: never change after release
- `version`: Semantic Versioning
- `minAppVersion`: keep accurate
- Required: `id`, `name`, `version`, `minAppVersion`, `description`, `isDesktopOnly`

### Commands & settings

- Add commands via `this.addCommand(...)`
- Provide a settings tab if plugin has configuration
- Persist settings using `this.loadData()` / `this.saveData()`
- Use stable command IDs

### Versioning & releases

- Bump `manifest.json` version and update `versions.json`
- Create GitHub release with tag matching version (no `v` prefix)
- Attach `manifest.json`, `main.js`, `styles.css` as assets

### Security, privacy, and compliance

- Default to local/offline operation
- No hidden telemetry
- Never execute remote code
- Minimize scope: read/write only what's necessary
- Clearly disclose external services
- Respect user privacy
- Register and clean up all listeners using `register*` helpers

### UX & copy guidelines

- Prefer sentence case
- Use clear, action-oriented imperatives
- Use **bold** for UI labels
- Use arrow notation for navigation (e.g., **Settings → Community plugins**)
- Keep in-app strings short and consistent

### Performance

- Keep startup light; defer heavy work
- Avoid long-running tasks during `onload`
- Batch disk access; avoid excessive vault scans
- Debounce/throttle expensive operations

### Coding conventions

- TypeScript with `"strict": true` preferred
- Keep `main.ts` minimal; delegate to separate modules
- Split large files (>200–300 lines)
- Use clear module boundaries
- Bundle everything into `main.js`
- Prefer `async/await`; handle errors gracefully

### Mobile

- Test on iOS/Android when feasible
- Don't assume desktop-only behavior unless `isDesktopOnly: true`
- Be mindful of memory/storage constraints

### Agent do/don't

**Do**
- Add commands with stable IDs
- Provide defaults and validation in settings
- Write idempotent code paths (no leaks on reload/unload)
- Use `this.register*` helpers for cleanup

**Don't**
- Introduce network calls without documentation
- Ship cloud-service features without clear disclosure and opt-in
- Store or transmit vault contents unless essential and consented

---

*End of handover document.*
