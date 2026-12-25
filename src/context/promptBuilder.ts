/** Pure prompt/context message builders for completion and research. */

import type { DeepSeekMessage } from "../api/apiTypes";
import type { ContextSections } from "./contextTypes";

interface ContextSectionSpec {
  tag: string;
  items: unknown[];
  guide: string;
}

function contextSectionSpecs(sections: ContextSections): ContextSectionSpec[] {
  return [
    {
      tag: "degree_1_incoming",
      items: sections.degree1Incoming,
      guide:
        "degree_1_incoming: full note content of backlinks — highest priority, emulate their prose style and structure.",
    },
    {
      tag: "degree_1_outgoing",
      items: sections.degree1Outgoing,
      guide:
        "degree_1_outgoing: full note content of outlinks — highest priority, emulate their prose style and structure.",
    },
    {
      tag: "degree_2_promoted",
      items: sections.degree2Promoted,
      guide:
        "degree_2_promoted: full note content of promoted degree-2 neighbors — emulate their prose style and structure.",
    },
    {
      tag: "degree_2_metadata",
      items: sections.degree2Metadata,
      guide:
        "degree_2_metadata: edge skeletons (in/out link counts only) — structural awareness, not style.",
    },
    {
      tag: "semantic_bridges",
      items: sections.semanticBridges,
      guide:
        "semantic_bridges: vector-similar notes — use for conceptual depth and ideas, not for tone.",
    },
  ];
}

export function buildContextBlock(
  sections: ContextSections,
  titleLine: string,
  body: string,
  researchFindings?: string
): string {
  const specs = contextSectionSpecs(sections);
  const present = specs.filter((spec) => spec.items.length > 0);
  let out = sections.bufferContextString;

  if (present.length > 0) {
    const guideLines = present.map((spec) => spec.guide);
    out += `<context_guide>\n${guideLines.join("\n")}\n</context_guide>\n\n`;
  }
  for (const spec of present) {
    out += `<${spec.tag}>\n${JSON.stringify(spec.items)}\n</${spec.tag}>\n\n`;
  }
  if (researchFindings) {
    out += `<research_findings>\n${researchFindings}\n</research_findings>\n\n`;
  }
  out += `${titleLine}\n\n<note_body>\n${body}</note_body>`;
  return out;
}

export interface PromptSettings {
  systemPrompt: string;
  noteSystemContext: string;
}

export interface PromptInput {
  settings: PromptSettings;
  sections: ContextSections;
  body: string;
  tail: string;
  basename: string;
  researchFindings?: string;
}

export function buildPrompt(input: PromptInput): DeepSeekMessage[] {
  const {
    settings,
    sections,
    body,
    tail,
    basename,
    researchFindings,
  } = input;
  const systemContent = researchFindings
    ? settings.systemPrompt +
      "\n\nThe <research_findings> block contains a pre-computed research plan. " +
      "Use <computation> values directly and follow the <structure> outline. " +
      "Do not re-solve or re-plan — focus on fluent, style-matched writing."
    : settings.systemPrompt;

  const fullSystemContent = settings.noteSystemContext
    ? systemContent + "\n\n# Note System Context\n" + settings.noteSystemContext
    : systemContent;

  return [
    {
      role: "system",
      content: fullSystemContent,
    },
    {
      role: "user",
      content: buildContextBlock(
        sections,
        `The note you are continuing is titled: "${basename}"`,
        body,
        researchFindings
      ),
    },
    {
      role: "assistant",
      content: tail,
      prefix: true,
    },
  ];
}

export interface ResearchPromptInput {
  settings: PromptSettings;
  sections: ContextSections;
  basename: string;
  researchTail: string;
  protocolAddendum: string;
  body: string;
}

export function buildResearchMessages(
  input: ResearchPromptInput
): DeepSeekMessage[] {
  const {
    settings,
    sections,
    basename,
    researchTail,
    protocolAddendum,
    body,
  } = input;
  return [
    {
      role: "system",
      content:
        settings.systemPrompt +
        (settings.noteSystemContext
          ? "\n\n# Note System Context\n" + settings.noteSystemContext
          : "") +
        protocolAddendum +
        "\n\nYou have access to tools that can read linked notes and explore the vault graph. " +
        "The user was writing immediately before the cursor:\n<current_tail>" +
        researchTail +
        "</current_tail>\n\n" +
        "Determine what the completion requires (definition, theorem, proof step, or calculation). " +
        "Gather context via tools and solve any mathematical sub-problems.\n\n" +
        "When finished, output your plan as:\n" +
        "<research_plan>\n" +
        "  <intent>what is being completed</intent>\n" +
        "  <computation>pre-solved symbolic or numerical results</computation>\n" +
        "  <structure>outline of the completion block</structure>\n" +
        "</research_plan>",
    },
    {
      role: "user",
      content:
        buildContextBlock(
          sections,
          `The note you are researching is titled: "${basename}"`,
          body
        ) +
        "\n\nUse the available tools to research linked notes and gather additional context. " +
        "When finished, output your plan in <research_plan> format.",
    },
  ];
}
