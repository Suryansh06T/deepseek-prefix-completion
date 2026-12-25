# DeepSeek Prefix Completion — Obsidian Plugin

A ghost-text writing assistant that uses **DeepSeek's Chat Prefix Completion (Beta)**
to continue your writing in place, enriched with context from your linked notes.

Everything runs inside Obsidian. Semantic search is computed locally with
Transformers.js (WebGPU, with a WASM fallback); no external service or
persistent background process is required.

---

## How it works

1. Press **Alt + Space** anywhere in a markdown note.
2. The plugin reads up to N degrees of linked notes (both outgoing and incoming)
   and the current document up to the cursor.
3. It sends that as a *prefix message* to DeepSeek's `/beta/chat/completions`
   endpoint — the model is forced to continue from exactly where you left off.
4. The completion appears as **grey ghost text** after your cursor.
5. Press **Tab** to accept one sentence at a time, or **Escape** to dismiss.

Two extra modes run a research phase before generating:

- **Alt + Shift + Space** — *thinking* mode (agentic tools: linked files, reads, graph).
- **Alt + Shift + H** — *harness* mode (whole-vault search, paged reads, budget).

---

## Installation

### From source

```bash
# 1. Clone into your vault's plugin directory:
cd <vault>/.obsidian/plugins
git clone https://github.com/Suryansh06T/deepseek-prefix-completion.git deepseek-prefix-completion
cd deepseek-prefix-completion

# 2. Install dependencies
npm install

# 3. Build
npm run build
# → produces main.js in the same directory

# 4. Enable the plugin in Obsidian → Settings → Community plugins
```

### Development scripts

```bash
npm run dev        # rebuild main.js on every change
npm run build      # production build
npm test           # run the unit test suite (vitest)
npm run typecheck  # TypeScript strict checks
npm run lint       # ESLint with Obsidian plugin rules
```

### Files needed in the plugin folder

```
main.js          (built output)
manifest.json
styles.css       (optional)
```

---

## Local semantic search

The Semantic Connections sidebar and the semantic-context phase run in-process:

- **Runtime:** Transformers.js v3 (`@huggingface/transformers@3.8.1`) inside a
  Web Worker. The editor stays responsive while indexing.
- **Model:** `bge-large-en-v1.5` (1024d) by default. `bge-small`, `bge-base`,
  `all-MiniLM-L6-v2`, `embeddinggemma-300m`, `bge-m3` and
  `Qwen3-Embedding-0.6B` are also selectable.
- **GPU (WebGPU):** when a real adapter is available, inference requests the
  high-performance adapter and prefers fp16 weights (falling back to q4f16,
  then fp32, then WASM q8). Obsidian must be launched with WebGPU enabled; this
  repo's setup stores the flags in `~/.config/obsidian/user-flags.conf`:
  ```
  --enable-unsafe-webgpu
  --enable-features=Vulkan,WebGPU
  ```
  If no adapter is found, or the WebGPU session cannot start, the engine falls
  back to single-threaded WASM automatically.
- **Chunking:** paragraphs are packed to ~1,000 characters; a paragraph larger
  than that is split across chunks (preferring newlines, then sentence breaks)
  instead of being truncated, and adjacent chunks share 200 characters of
  overlap. Every character of a note is embedded. The chunker revision is
  stored in the index, so changing it triggers a rebuild.
- **Performance:** ~2,600 notes / ~4,700 chunks after the lossless chunker. The
  default bge-large model is estimated at ~500 ms per query and ~11 minutes for
  a full GPU index — run **Benchmark embedding models** from the command palette
  to measure the real numbers on your machine. The WASM fallback is much slower
  but still runs in the background.
- **First download:** model weights come from Hugging Face and are cached
  afterwards. bge-large is ~640 MB (fp16); `bge-small` is ~64 MB and
  `bge-base` ~208 MB if you want a faster first run.
- **Index:** built on first launch and kept in sync through Obsidian vault
  events. It is stored under
  `<config>/plugins/deepseek-prefix-completion/semantic/` and rebuilt automatically
  when the embedding model or chunker version changes.
- **Query cache:** recently embedded queries are cached (LRU), so reopening a
  note or running a completion does not re-embed the same text twice.
- **First run:** the Transformers.js library (pinned jsDelivr build) and the
  model files (Hugging Face) are downloaded once and then cached. Vault text is
  never sent anywhere for embeddings.

---

## Configuration (Settings tab)

| Setting | Default | Description |
|---|---|---|
| **API key** | — | Your DeepSeek API key (stored locally) |
| **Model** | `deepseek-chat` | Completion model |
| **Log raw stream deltas (debug)** | off | Log the first streaming chunks' shape to the console (never the API key) |
| **Completion max tokens** | 300 | Maximum tokens per normal completion |
| **Temperature** | 0.1 | 0 = deterministic, 1 = creative |
| **Prefix tail length** | 400 | Characters from the end of the note used as the prefix |
| **Enable semantic context** | on | Include vector-similar notes in context (Semantic Connections) |
| **Embedding model** | `bge-large-en-v1.5` | bge-small / bge-base / bge-large / MiniLM / Gemma / bge-m3 / Qwen3 |
| **Embedding device** | auto | Auto / WebGPU / WASM (falls back to WASM) |
| **Semantic full-note top-k** | 5 | Full-note semantic bridges |
| **Semantic chunk top-k** | 5 | Chunk-level semantic bridges |
| **Results limit (sidebar)** | 15 | Max rows in Semantic Connections |

Thinking-mode and harness-mode model, token, tool-round, and context-budget
settings are available in the same settings tab under their own sections.

---

## Commands

| Command | Default hotkey |
|---|---|
| Trigger DeepSeek prefix completion | **Alt + Space** |
| Trigger DeepSeek thinking completion | **Alt + Shift + Space** |
| Trigger DeepSeek harness completion | **Alt + Shift + H** |
| Open Semantic Connections sidebar | — |
| Benchmark embedding models | — |
| Show last context debug info | — |

| Key | Action |
|---|---|
| **Tab** | Accept next ghost sentence |
| **Escape** | Abort streaming / dismiss ghost text |

> Hotkeys can be customised in **Settings → Hotkeys → DeepSeek Prefix Completion**.

---

## How the prefix completion works

DeepSeek's beta endpoint allows you to set `prefix: true` on the last assistant
message, forcing the model to *continue from that exact string* rather than
responding to it. This plugin builds the prompt like:

```
system: "You are a writing assistant. Output ONLY the continuation…"
user:   "<context>…</context>\n\nContinue the document below."
assistant (prefix=true): "<everything in your document up to the cursor>"
```

The model's reply is therefore a seamless continuation of your writing.

---

## Diagnosing a reasoning leak

If thinking/plan text shows up in the ghost instead of prose, run
**Show last context debug info** after a completion. The *Completion response*
box reports the stream shape:

- **Delta keys** — which fields the gateway actually streams (`content`,
  `reasoning_content`, `reasoning`, `reasoning_details`, …).
- **Reasoning tokens** — from `usage.completion_tokens_details`. Reasoning
  tokens with no reasoning characters means the thinking arrived inside
  `content`.
- **Marker hits** — thinking tags (`<thinking>`, `<research_plan>`, …) or
  plan-like openers found inside the generated text.

The box turns red when a leak is probable. Enable
**Log raw stream deltas (debug)** for per-chunk field previews in the console.

---

## Privacy

- Your text and linked notes are sent to DeepSeek's API for completion.
- Embeddings are computed locally; note text is not sent to an embedding service.
- The Transformers.js library and embedding model are downloaded once from
  jsDelivr / Hugging Face and cached locally.
- The API key is stored in the plugin's `data.json` inside your vault and is
  never transmitted anywhere except DeepSeek.

---

## Licence

MIT
