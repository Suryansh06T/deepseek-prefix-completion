# DeepSeek Prefix Completion — Obsidian Plugin

A ghost-text writing assistant that uses **DeepSeek's Chat Prefix Completion (Beta)**
to continue your writing in place, enriched with context from your linked notes.

---

## How it works

1. Press **Alt + Space** anywhere in a markdown note.
2. The plugin reads up to N degrees of linked notes (both outgoing and incoming)
   and the current document up to the cursor.
3. It sends that as a *prefix message* to DeepSeek's `/beta/chat/completions`
   endpoint — the model is forced to continue from exactly where you left off.
4. The completion appears as **grey ghost text** after your cursor.
5. Press **Tab** to accept one sentence at a time, or **Escape** to dismiss.

---

## Installation

### From source

```bash
# 1. Clone / copy this folder into your vault:
#    <vault>/.obsidian/plugins/deepseek-prefix-completion/

# 2. Install dependencies
npm install

# 3. Build
npm run build
# → produces main.js in the same directory

# 4. Enable the plugin in Obsidian → Settings → Community plugins
```

### Files needed in the plugin folder

```
main.js          (built output)
manifest.json
```

---

## Configuration (Settings tab)

| Setting | Default | Description |
|---|---|---|
| **API key** | — | Your DeepSeek API key (stored locally) |
| **Link degree** | 2 | How many hops to follow links: 1 = direct neighbours, 2 = neighbours of neighbours |
| **Max completion tokens** | 300 | Upper bound on response length |
| **Max prefix chars** | 4000 | How much of your document (ending at cursor) to send as prefix |
| **Max chars per linked note** | 600 | Snippet size taken from each neighbouring note |
| **Temperature** | 0.7 | Creativity: 0 = deterministic, 1 = varied |

---

## Key bindings

| Key | Action |
|---|---|
| **Alt + Space** | Trigger completion |
| **Tab** | Accept next ghost sentence |
| **Escape** | Dismiss ghost text |

> You can customise the hotkey in **Settings → Hotkeys → DeepSeek Prefix Completion**.

---

## How the prefix completion works

DeepSeek's beta endpoint allows you to set `prefix: true` on the last assistant
message, forcing the model to *continue from that exact string* rather than
responding to it.  This plugin builds the prompt like:

```
system: "You are a writing assistant. Output ONLY the continuation…"
user:   "<linked_notes>…</linked_notes>\n\nContinue the document below."
assistant (prefix=true): "<everything in your document up to the cursor>"
```

The model's reply is therefore a seamless continuation of your writing.

---

## Privacy

- Your text and linked notes are sent to DeepSeek's API.
- The API key is stored in `.obsidian/plugins/deepseek-prefix-completion/data.json`
  inside your vault — never transmitted anywhere else.

---

## Licence

MIT
