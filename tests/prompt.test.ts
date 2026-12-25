import { describe, expect, it } from "vitest";
import {
  buildContextBlock,
  buildPrompt,
  buildResearchMessages,
} from "../src/context/promptBuilder";
import type { ContextSections } from "../src/context/contextTypes";
import { DEFAULT_SETTINGS } from "../src/settings/settingsConfig";

const settings = {
  ...DEFAULT_SETTINGS,
  systemPrompt: "SYSTEM",
  noteSystemContext: "NOTE CONTEXT",
};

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

describe("buildContextBlock", () => {
  it("emits only non-empty sections and includes research findings", () => {
    const sections: ContextSections = {
      degree1Incoming: [{ title: "in", content: "body", truncated: false }],
      degree1Outgoing: [],
      degree2Promoted: [],
      degree2Metadata: [],
      semanticBridges: [
        { type: "full", title: "sem", score: 0.5, content: "related" },
      ],
      bufferContextString: "<working_buffer>b</working_buffer>",
    };
    const block = buildContextBlock(sections, "Title line", "Body text", "Findings");
    expect(block).toContain("<working_buffer>");
    expect(block).toContain("<degree_1_incoming>");
    expect(block).toContain("\"title\":\"in\"");
    expect(block).not.toContain("<degree_1_outgoing>");
    expect(block).not.toContain("<degree_2_metadata>");
    expect(block).toContain("<semantic_bridges>");
    expect(block).toContain("<research_findings>");
    expect(block).toContain("<note_body>");
    expect(block).toContain("Findings");
    expect(block).toContain("<context_guide>");
    expect(block.indexOf("<working_buffer>")).toBeLessThan(
      block.indexOf("<note_body>")
    );
  });

  it("omits the context guide when all sections are empty", () => {
    const block = buildContextBlock(emptySections(), "Title", "Body");
    expect(block).not.toContain("<context_guide>");
    expect(block).toContain("<note_body>\nBody</note_body>");
  });
});

describe("buildPrompt", () => {
  it("builds system, user and prefixed assistant messages", () => {
    const messages = buildPrompt({
      settings,
      sections: emptySections(),
      body: "Body",
      tail: "Tail",
      basename: "Note",
    });
    expect(messages).toHaveLength(3);
    expect(messages[0].role).toBe("system");
    expect(messages[0].content).toContain("SYSTEM");
    expect(messages[0].content).toContain("NOTE CONTEXT");
    expect(messages[1].role).toBe("user");
    expect(messages[1].content).toContain(
      "The note you are continuing is titled: \"Note\""
    );
    expect(messages[2]).toEqual({ role: "assistant", content: "Tail", prefix: true });
  });

  it("adds research instructions when findings are supplied", () => {
    const messages = buildPrompt({
      settings,
      sections: emptySections(),
      body: "Body",
      tail: "Tail",
      basename: "Note",
      researchFindings: "Plan",
    });
    expect(messages[0].content).toContain("pre-computed research plan");
    expect(messages[1].content).toContain("<research_findings>");
  });
});

describe("buildResearchMessages", () => {
  it("includes tool instructions and the cursor tail", () => {
    const messages = buildResearchMessages({
      settings,
      sections: emptySections(),
      basename: "Note",
      researchTail: "tail text",
      protocolAddendum: "\nPROTOCOL",
      body: "Body",
    });
    expect(messages).toHaveLength(2);
    expect(messages[0].content).toContain("SYSTEM");
    expect(messages[0].content).toContain("PROTOCOL");
    expect(messages[0].content).toContain("<current_tail>tail text</current_tail>");
    expect(messages[1].content).toContain("research_plan");
    expect(messages[1].content).toContain(
      "The note you are researching is titled: \"Note\""
    );
  });
});
