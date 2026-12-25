/** Tool definitions and retrieval protocol for agentic research modes. */

import type { ToolSpec } from "./apiTypes";
import { LINK_DEGREES, LINK_DIRECTIONS } from "../context/contextTypes";
import { SEARCH_MODES } from "../harness/harnessTypes";

const READ_FILE_TOOL: ToolSpec = {
  type: "function",
  function: {
    name: "read_file",
    description:
      "Read a vault markdown file. Supports optional offset/chars paging. Response uses snake_case fields (chars, total_chars, truncated, next_offset, content); harness mode also reports headings and enforces the research char budget.",
    parameters: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Vault path of the file to read.",
        },
        offset: {
          type: "integer",
          description: "Character offset to start reading from (default 0).",
        },
        chars: {
          type: "integer",
          description:
            "Number of characters to read (default is the preview chunk size).",
        },
      },
      required: ["path"],
      additionalProperties: false,
    },
  },
};

export const LINKED_NOTE_TOOLS: ToolSpec[] = [
  {
    type: "function",
    function: {
      name: "list_linked_files",
      description:
        "List markdown files linked from or to a vault note. Returns filenames with their paths.",
      parameters: {
        type: "object",
        properties: {
          path: {
            type: "string",
            description: "Vault path of the note (e.g. 'folder/note.md').",
          },
          degree: {
            type: "integer",
            enum: [...LINK_DEGREES],
            description:
              "Link distance: 1 = directly linked, 2 = linked from linked notes, 3 = three hops.",
          },
          direction: {
            type: "string",
            enum: [...LINK_DIRECTIONS],
            description: "Which link direction to follow.",
          },
        },
        required: ["path", "degree", "direction"],
        additionalProperties: false,
      },
    },
  },
  READ_FILE_TOOL,
  {
    type: "function",
    function: {
      name: "get_link_graph",
      description:
        "Get the incoming/outgoing link metadata (degree, link counts) for a note at a given traversal depth. Lighter than reading full files.",
      parameters: {
        type: "object",
        properties: {
          path: {
            type: "string",
            description: "Vault path of the note.",
          },
          degree: {
            type: "integer",
            enum: [...LINK_DEGREES],
            description: "Depth of link traversal.",
          },
        },
        required: ["path", "degree"],
        additionalProperties: false,
      },
    },
  },
];

export const RETRIEVAL_PROTOCOL = `

## Vault Retrieval Protocol
You have access to whole-vault retrieval tools. Follow this protocol to gather the best context efficiently:
1. SEARCH FIRST — never guess note paths. Use search_notes (and semantic_search when useful) to find candidate notes.
2. PREVIEW BEFORE READING — read_file returns headings + a first chunk of content by default. Only page deeper (offset) if the preview is relevant.
3. RESPECT THE BUDGET — every read_file call reports budget_used / budget_remaining. Stop reading once you have enough; do not exhaust the budget on peripheral notes.
4. PREFER DENSE NOTES — prefer short, on-topic notes over long tangential ones.
5. DEDUP — notes already shown in <degree_1_*> / <semantic_bridges> context are excluded from search results automatically. Do not request them again.`;

export const HARNESS_TOOLS: ToolSpec[] = [
  ...LINKED_NOTE_TOOLS,
  {
    type: "function",
    function: {
      name: "search_notes",
      description:
        "Search the whole vault for notes matching a query. Ranked by relevance (title, alias, tag, content, and local semantic similarity). Returns candidates with scores and snippets so you can pick which to read. Excludes notes already provided in the context.",
      parameters: {
        type: "object",
        properties: {
          query: {
            type: "string",
            description: "Free-text search query (also works with #tag).",
          },
          mode: {
            type: "string",
            enum: [...SEARCH_MODES],
            description:
              "auto fuses title/alias/tag/content/semantic. title restricts to note titles+aliases, content to full-text, tag to tags, semantic to vector similarity.",
          },
          limit: {
            type: "integer",
            description: "Max candidates to return (default 10).",
          },
        },
        required: ["query"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "semantic_search",
      description:
        "Vector-similarity search over the whole vault for a query string (uses the local in-process embedding index).",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "Query text to embed." },
          top_k: {
            type: "integer",
            description: "Number of results (default 5).",
          },
        },
        required: ["query"],
        additionalProperties: false,
      },
    },
  },
];
