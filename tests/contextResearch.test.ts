import { afterEach, describe, expect, it, vi } from "vitest";
import { ContextTools } from "../src/context/contextTools";
import { runAgenticResearch } from "../src/context/contextResearch";
import { DEFAULT_SETTINGS, type DeepSeekSettings } from "../src/settings/settingsConfig";
import type { ContextSections } from "../src/context/contextTypes";

function emptySections(): ContextSections {
  return {
    degree1Incoming: [],
    degree1Outgoing: [],
    degree2Promoted: [],
    degree2Metadata: [],
    semanticBridges: [],
    bufferContextString: "",
  };
}

function settings(overrides?: Partial<DeepSeekSettings>): DeepSeekSettings {
  return {
    ...DEFAULT_SETTINGS,
    enableSemanticContext: false,
    ...(overrides ?? {}),
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function sseResponse(lines: unknown[]) {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const line of lines) {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(line)}\n\n`));
      }
      controller.close();
    },
  });
  return { ok: true, status: 200, body: { getReader: () => stream.getReader() } };
}

describe("runAgenticResearch", () => {
  it("executes tool calls and returns the final research plan", async () => {
    const responses = [
      sseResponse([
        {
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: "call_1",
                    type: "function",
                    function: {
                      name: "list_linked_files",
                      arguments: "{\"path\":\"A.md\",\"degree\":1,\"direction\":\"both\"}",
                    },
                  },
                ],
              },
            },
          ],
        },
      ]),
      sseResponse([
        {
          choices: [
            {
              delta: { content: "<research_plan><intent>finish</intent></research_plan>" },
              finish_reason: "stop",
            },
          ],
        },
      ]),
    ];
    const fetchMock = vi.fn(async () => responses.shift());
    vi.stubGlobal("fetch", fetchMock);
    const listLinkedFiles = vi.fn(async () => JSON.stringify({ total: 0 }));
    const tools = { listLinkedFiles } as unknown as ContextTools;
    const statuses: string[] = [];
    const outcome = await runAgenticResearch(
      {
        settings: settings({ apiKey: "key", debugRawStream: false }),
        tools,
        signal: new AbortController().signal,
        setStatus: (text) => statuses.push(text),
      },
      {
        body: "body",
        researchTail: "tail",
        basename: "A",
        sections: emptySections(),
        model: "deepseek-v4-pro",
        maxTokens: 100,
        reasoningEffort: "high",
        tools: [],
        protocolAddendum: "",
        maxRounds: 3,
      }
    );
    expect(outcome.findings).toContain("<research_plan>");
    expect(outcome.lastProbe).not.toBeNull();
    expect(listLinkedFiles).toHaveBeenCalledWith("A.md", 1, "both");
    expect(statuses[0]).toContain("researching (1/3)");

    const secondRequest = JSON.parse(
      String((fetchMock.mock.calls[1] as unknown as [string, RequestInit])[1].body)
    ) as { messages: { role: string; content: string }[] };
    expect(secondRequest.messages.some((m) => m.role === "tool")).toBe(true);
  });

  it("returns null when no findings are produced and reports tool errors", async () => {
    const responses = [
      sseResponse([
        {
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: "call_bad",
                    type: "function",
                    function: { name: "unknown_tool", arguments: "not-json" },
                  },
                ],
              },
            },
          ],
        },
      ]),
      sseResponse([
        { choices: [{ delta: {}, finish_reason: "stop" }] },
      ]),
    ];
    const fetchMock = vi.fn(async () => responses.shift());
    vi.stubGlobal("fetch", fetchMock);
    const tools = { listLinkedFiles: vi.fn() } as unknown as ContextTools;
    const outcome = await runAgenticResearch(
      {
        settings: settings({ apiKey: "key" }),
        tools,
        signal: new AbortController().signal,
        setStatus: () => undefined,
      },
      {
        body: "body",
        researchTail: "tail",
        basename: "A",
        sections: emptySections(),
        model: "deepseek-v4-pro",
        maxTokens: 100,
        reasoningEffort: undefined,
        tools: [],
        protocolAddendum: "",
        maxRounds: 2,
      }
    );
    expect(outcome.findings).toBeNull();
    const request = JSON.parse(
      String((fetchMock.mock.calls[1] as unknown as [string, RequestInit])[1].body)
    ) as { messages: { role: string; content: string }[] };
    const toolMessage = request.messages.find((m) => m.role === "tool");
    expect(toolMessage?.content).toContain("Failed to execute unknown_tool");
  });

  it("validates tool argument types and bounds", async () => {
    const responses = [
      sseResponse([
        {
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: "call_degree",
                    type: "function",
                    function: {
                      name: "list_linked_files",
                      arguments: "{\"path\":\"A.md\",\"degree\":9,\"direction\":\"both\"}",
                    },
                  },
                ],
              },
            },
          ],
        },
      ]),
      sseResponse([{ choices: [{ delta: {}, finish_reason: "stop" }] }]),
    ];
    const fetchMock = vi.fn(async () => responses.shift());
    vi.stubGlobal("fetch", fetchMock);
    const tools = { listLinkedFiles: vi.fn() } as unknown as ContextTools;
    await runAgenticResearch(
      {
        settings: settings({ apiKey: "key" }),
        tools,
        signal: new AbortController().signal,
        setStatus: () => undefined,
      },
      {
        body: "body",
        researchTail: "tail",
        basename: "A",
        sections: emptySections(),
        model: "deepseek-v4-pro",
        maxTokens: 100,
        reasoningEffort: undefined,
        tools: [],
        protocolAddendum: "",
        maxRounds: 2,
      }
    );
    const request = JSON.parse(
      String((fetchMock.mock.calls[1] as unknown as [string, RequestInit])[1].body)
    ) as { messages: { role: string; content: string }[] };
    const toolMessage = request.messages.find((m) => m.role === "tool");
    expect(toolMessage?.content).toContain("degree must be one of: 1, 2, 3");
    expect(tools.listLinkedFiles).not.toHaveBeenCalled();
  });
});
