# DeepSeek Prefix Completion Plugin — Developer Notes

## Overview

Obsidian plugin providing ghost-text prefix completion through DeepSeek's
`/beta/chat/completions` endpoint with `prefix: true`. Context is assembled
from the current note, linked notes (degree-1 full text, degree-2 metadata or
promotion), a working-buffer folder, and a local semantic index.

All semantics and embeddings run in-process inside Obsidian. The only network
calls are DeepSeek completion requests and one-time downloads of the pinned
Transformers.js bundle and Hugging Face embedding model.

## Commands

```bash
npm install
npm run dev    # esbuild watch mode
npm run build  # production build -> main.js
npm test       # vitest unit/integration suite
npx tsc --noEmit
```

## Module layout

```
src/
├── main.ts                       # Plugin entry, lifecycle, commands, host methods
├── sharedTypes.ts                # CompletionMode, ReasoningEffort, EmbeddingDevice
├── api/
│   ├── apiClient.ts              # Streaming fetch client (prefix + tools)
│   ├── apiTypes.ts               # Request/response and probe types
│   ├── sseProbe.ts               # Stream-shape diagnostics
│   └── toolSpecs.ts              # Tool definitions + retrieval protocol
├── completion/
│   ├── completionWorkflow.ts     # Context -> research -> stream -> ghost text
│   ├── completionDebug.ts        # Context measurements + debug snapshot
│   └── sentenceSplitter.ts       # Tab-acceptance sentence splitting
├── context/
│   ├── contextTypes.ts           # Typed ContextSections + debug types
│   ├── hybridContext.ts          # Topology, buffer and semantic context builder
│   ├── linkGraph.ts              # Obsidian link resolution helpers
│   ├── promptBuilder.ts          # Pure prompt/message builders
│   ├── contextResearch.ts        # Agentic tool-calling research loop
│   └── contextTools.ts           # Tool executors returning JSON
├── embedding/
│   ├── embeddingEngine.ts        # Web Worker lifecycle + embedding requests
│   ├── embeddingModels.ts        # Model catalogue and pinned CDN URLs
│   ├── embeddingWorkerSource.ts  # Plain-JS worker source (string lines)
│   └── vectorStore.ts            # Exact cosine vector index
├── harness/
│   ├── harnessEngine.ts          # Harness orchestration facade
│   ├── harnessIndex.ts           # Title/content indexes
│   ├── harnessReader.ts          # Budgeted paged file reader
│   ├── harnessSearch.ts          # Pure search matching/scoring helpers
│   ├── harnessSearchRunner.ts    # Ranked search orchestration
│   ├── harnessSemantic.ts        # Semantic lookup adapter
│   └── harnessTypes.ts           # Harness types
├── semantic/
│   ├── semanticIndex.ts          # Embedding index lifecycle + queries
│   ├── semanticIndexer.ts        # Full/incremental indexing routines
│   ├── semanticStorage.ts        # Atomic index persistence + validation
│   ├── semanticVaultSync.ts      # Debounced vault event sync
│   ├── semanticBenchmark.ts      # Model benchmark helpers
│   ├── semanticTypes.ts          # Semantic types
│   └── textChunker.ts            # Lossless paragraph chunker
├── settings/
│   ├── settingsConfig.ts         # DeepSeekSettings, defaults, normalization, debug snapshot
│   ├── settingsHost.ts           # Host interface for settings UI
│   ├── settingsControls.ts       # Typed Setting-tab control helpers
│   ├── settingsTab.ts            # PluginSettingTab composition
│   └── settingsSections*.ts      # Declarative settings sections
└── ui/
    ├── ghostText.ts              # CodeMirror 6 ghost widget/state/keymap
    ├── semanticView.ts           # Semantic Connections sidebar
    ├── debugModal.ts             # Context debug modal
    ├── diagnosticModal.ts        # Empty-response diagnostic modal
    ├── benchmarkModals.ts        # Embedding benchmark pickers/results
    └── pluginStyles.ts           # Injected CSS
```

Tests live in `tests/*.test.ts` with minimal Obsidian mocks in
`tests/mocks/`. Vitest aliases `obsidian` to those mocks.

## Runtime flow

1. `main.ts` loads normalized settings and wires commands, sidebar, ghost keymap
   and the semantic index (`attach()` registers vault listeners, then
   `syncSemanticActivation()` applies the enable policy).
2. `runCompletion` resolves mode config, splits the document
   (`splitDocumentForCompletion`), builds a typed `ContextSections` object with
   `HybridContextBuilder`, optionally runs phase-1 agentic research
   (`runAgenticResearch` returns `{ findings, lastProbe }`), streams the prefix
   completion, strips any echoed tail, and installs ghost text.
3. Tab accepts one sentence; Escape aborts streaming or clears ghost text.
4. Semantic index persistence uses temp-file writes + rename and validates
   vector-buffer length on load. Vault changes are debounced and retried on
   failure.

## Settings notes

- `normalizeSettings(raw)` copies only keys present in `DEFAULT_SETTINGS`,
  validates value types/enums, drops unknown keys, and migrates legacy names
  (`maxTokens` -> `completionMaxTokens`, `enableSmartConnections` ->
  `enableSemanticContext`, `thinkingReasoningEffort` ->
  `agenticReasoningEffort`).
- `buildDebugSettings` uses an explicit `SETTING_DEBUG_METADATA` allowlist;
  only entries without `secret: true` appear in debug snapshots.
- Adding a setting requires updating `DeepSeekSettings`, `DEFAULT_SETTINGS`,
  `SETTING_DEBUG_METADATA`, and the relevant settings section.

## API / context contracts

- Model-facing JSON uses snake_case (`is_truncated`, `total_chars`,
  `next_offset`, `budget_used`, `budget_remaining`).
- Tool arguments are validated centrally in `contextResearch.ts` before
  execution (degree 1–3, closed direction/search-mode enums, bounded ints).
- Harness reads enforce the research character budget and return structured
  `{ error }` objects for missing/non-markdown/unreadable/budget-exhausted reads.
- Context debug and semantic status use `semanticStatus` / `semanticSearchMs`.

## Privacy

- Vault text and linked notes are sent only to the DeepSeek API when the user
  triggers a completion.
- Embeddings are computed locally; vault text is never sent to an embedding
  provider. The API key is stored in plugin `data.json` and masked in the
  settings UI.
