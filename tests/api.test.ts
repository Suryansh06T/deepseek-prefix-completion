import { afterEach, describe, expect, it, vi } from "vitest";
import {
  consumeSseStream,
  callDeepSeekPrefixCompletionStream,
  callDeepSeekWithToolsStream,
} from "../src/api/apiClient";
import {
  createProbe,
  finalizeProbe,
  probeEvent,
  pushUnique,
} from "../src/api/sseProbe";
import { splitSentences } from "../src/completion/sentenceSplitter";
import {
  HARNESS_TOOLS,
  LINKED_NOTE_TOOLS,
  RETRIEVAL_PROTOCOL,
} from "../src/api/toolSpecs";

function sseStream(lines: string[]): ReadableStreamDefaultReader<Uint8Array> {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const line of lines) {
        controller.enqueue(encoder.encode(line));
      }
      controller.close();
    },
  });
  return stream.getReader();
}

function sseLine(payload: unknown): string {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("splitSentences", () => {
  it("splits on sentence endings and preserves trailing text", () => {
    expect(splitSentences("Hello world. How are you? Fine!")).toEqual([
      "Hello world. ",
      "How are you? ",
      "Fine!",
    ]);
    expect(splitSentences("line one\nline two")).toEqual([
      "line one\n",
      "line two",
    ]);
    expect(splitSentences("")).toEqual([]);
  });
});

describe("probe", () => {
  it("tracks usage, reasoning fields, and delta samples", () => {
    const probe = createProbe("deepseek-chat", "completion");
    probeEvent(probe, {
      choices: [
        {
          delta: { content: "Hello", reasoning_content: "plan" },
          finish_reason: "stop",
        },
      ],
      usage: {
        prompt_tokens: 10,
        completion_tokens: 5,
        completion_tokens_details: { reasoning_tokens: 2 },
      },
    });
    expect(probe.sseEvents).toBe(1);
    expect(probe.contentChars).toBe(5);
    expect(probe.reasoningChars).toBe(4);
    expect(probe.reasoningFields).toEqual(["reasoning_content"]);
    expect(probe.promptTokens).toBe(10);
    expect(probe.reasoningTokens).toBe(2);
    expect(probe.finishReason).toBe("stop");
    expect(probe.samples.map((s) => s.field)).toContain("content");
    expect(probe.deltaKeys).toContain("reasoning_content");
  });

  it("detects thinking markers only in non-verbose finalization", () => {
    const verboseSpy = vi.spyOn(console, "debug").mockImplementation(() => {});
    const probe = createProbe("model", "research");
    finalizeProbe(probe, "<thinking>secret</thinking>", false);
    expect(probe.markerHits).toContain("<thinking");
    expect(probe.markerHits).toContain("</thinking");
    expect(probe.contentHead).toContain("<thinking>");
    expect(verboseSpy).not.toHaveBeenCalled();

    finalizeProbe(probe, "Let me think about this", true);
    expect(probe.markerHits.length).toBeGreaterThan(0);
    expect(verboseSpy).toHaveBeenCalled();
    const list: string[] = [];
    pushUnique(list, "a");
    pushUnique(list, "a");
    pushUnique(list, "b");
    expect(list).toEqual(["a", "b"]);
  });
});

describe("consumeSseStream", () => {
  it("processes a trailing event without a final newline", async () => {
    const probe = createProbe("model", "completion");
    const choices: unknown[] = [];
    const reader = sseStream([
      "data: {\"choices\":[{\"delta\":{\"content\":\"tail\"}}]}",
    ]);
    await consumeSseStream(reader, probe, (choice) => choices.push(choice));
    expect(choices).toHaveLength(1);
    expect(probe.sseEvents).toBe(1);
  });

  it("parses complete events and ignores malformed data", async () => {
    const probe = createProbe("model", "completion");
    const choices: unknown[] = [];
    const reader = sseStream([
      "data: {\"choices\":[{\"delta\":{\"content\":\"A\"}}]}\n",
      "\ndata: not-json\n\n",
      "data: [DONE]\n\n",
      "data: {\"choices\":[{\"delta\":{\"content\":\"B\"}}]}\n\n",
    ]);
    await consumeSseStream(reader, probe, (choice) => choices.push(choice));
    expect(probe.sseEvents).toBe(2);
    expect(choices).toHaveLength(2);
  });
});

describe("DeepSeek streaming client", () => {
  it("streams prefix completion content and reasoning", async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      text: async () => "",
      body: {
        getReader: () =>
          sseStream([
            sseLine({ choices: [{ delta: { content: "Hello" } }] }),
            sseLine({ choices: [{ delta: { content: " world" } }] }),
            sseLine({
              choices: [{ delta: {}, finish_reason: "stop" }],
              usage: { prompt_tokens: 3, completion_tokens: 2 },
            }),
            "data: [DONE]\n\n",
          ]),
      },
    }));
    vi.stubGlobal("fetch", fetchMock);
    const chunks: string[] = [];
    const result = await callDeepSeekPrefixCompletionStream({
      apiKey: "sk-test",
      messages: [{ role: "user", content: "hi" }],
      maxTokens: 100,
      temperature: 0.2,
      signal: new AbortController().signal,
      onText: (text) => chunks.push(text),
      model: "deepseek-chat",
      probe: false,
    });
    expect(result.content).toBe("Hello world");
    expect(chunks).toEqual(["Hello", "Hello world"]);
    expect(result.finishReason).toBe("stop");
    expect(result.promptTokens).toBe(3);
    expect(result.completionTokens).toBe(2);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect(url).toContain("api.deepseek.com");
    expect(String((init.headers as Record<string, string>).Authorization)).toBe(
      "Bearer sk-test"
    );
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    expect(body.stream).toBe(true);
    expect(body.max_tokens).toBe(100);
  });

  it("throws on API errors and missing streams", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: false,
        status: 401,
        text: async () => "unauthorized",
      }))
    );
    await expect(
      callDeepSeekPrefixCompletionStream({
        apiKey: "bad",
        messages: [],
        maxTokens: 10,
        temperature: 0.1,
        signal: new AbortController().signal,
        onText: () => {},
      })
    ).rejects.toThrow("DeepSeek API 401: unauthorized");

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: true, status: 200, body: null }))
    );
    await expect(
      callDeepSeekPrefixCompletionStream({
        apiKey: "key",
        messages: [],
        maxTokens: 10,
        temperature: 0.1,
        signal: new AbortController().signal,
        onText: () => {},
      })
    ).rejects.toThrow("No readable stream available");
  });

  it("accumulates streamed tool call fragments", async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      body: {
        getReader: () =>
          sseStream([
            sseLine({
              choices: [
                {
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        id: "call_1",
                        type: "function",
                        function: { name: "read_file", arguments: "{\"path\":" },
                      },
                    ],
                  },
                },
              ],
            }),
            sseLine({
              choices: [
                {
                  delta: {
                    tool_calls: [
                      { index: 0, function: { arguments: "\"a.md\"}" } },
                    ],
                  },
                },
              ],
              usage: { prompt_tokens: 5, completion_tokens: 7 },
            }),
          ]),
      },
    }));
    vi.stubGlobal("fetch", fetchMock);
    const result = await callDeepSeekWithToolsStream({
      apiKey: "key",
      messages: [{ role: "user", content: "x" }],
      tools: LINKED_NOTE_TOOLS,
      maxTokens: 200,
      signal: new AbortController().signal,
      model: "deepseek-v4-pro",
      reasoningEffort: "high",
    });
    expect(result.toolCalls).toHaveLength(1);
    expect(result.toolCalls[0].functionName).toBe("read_file");
    expect(result.toolCalls[0].arguments).toBe("{\"path\":\"a.md\"}");
    const init = fetchMock.mock.calls[0][1] as RequestInit;
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    expect(body.model).toBe("deepseek-v4-pro");
    expect(body.reasoning_effort).toBe("high");
    expect(Array.isArray(body.tools)).toBe(true);
  });
});

describe("tool definitions", () => {
  it("exposes linked-note and harness tool sets", () => {
    expect(LINKED_NOTE_TOOLS.map((tool) => tool.function.name)).toEqual([
      "list_linked_files",
      "read_file",
      "get_link_graph",
    ]);
    const harnessNames = HARNESS_TOOLS.map((tool) => tool.function.name);
    expect(harnessNames).toContain("search_notes");
    expect(harnessNames).toContain("semantic_search");
    expect(harnessNames.filter((name) => name === "read_file")).toHaveLength(1);
    expect(RETRIEVAL_PROTOCOL).toContain("SEARCH FIRST");
  });
});
