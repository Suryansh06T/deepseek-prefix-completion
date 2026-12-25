/**
 * Plugin settings: defaults, shared type, normalization, and secret-free debug snapshots.
 */

import type { EmbeddingDevice } from "../sharedTypes";
import { EMBEDDING_MODELS } from "../embedding/embeddingModels";
import type { ReasoningEffort } from "../sharedTypes";


export interface DeepSeekSettings {
  apiKey: string;
  completionMaxTokens: number;
  prefixTailChars: number;
  temperature: number;
  systemPrompt: string;
  noteSystemContext: string;
  bufferDirectory: string;

  // Hybrid Context Settings
  enableSemanticContext: boolean;
  semanticTopNFull: number;
  semanticTopNChunks: number;

  // Safety Caps
  maxOutgoingDegree1Notes: number;
  maxDegree2Notes: number;
  maxCharsPerFullNote: number;

  // UI Settings
  sidebarResultsLimit: number;
  showSimilarityScore: boolean;

  // Semantic embeddings (local, in-process)
  embeddingModel: string;
  embeddingDevice: EmbeddingDevice;

  // Debug
  /** Log raw SSE delta shapes for the first chunks of each request (never logs the API key). */
  debugRawStream: boolean;

  // Model selection
  completionModel: string;

  // Thinking Mode
  thinkingModel: string;
  thinkingMaxTokens: number;
  agenticReasoningEffort: ReasoningEffort;
  enableAgenticTools: boolean;
  maxToolRounds: number;
  thinkingMaxCharsPerFullNote: number;
  thinkingMaxOutgoingDegree1Notes: number;

  // Harness Mode
  harnessModel: string;
  harnessMaxTokens: number;
  harnessResearchCharBudget: number;
  harnessSearchTopK: number;
  harnessReadPreviewChars: number;
  harnessEnableSemantic: boolean;
  harnessMaxToolRounds: number;
}

export const DEFAULT_SETTINGS: DeepSeekSettings = {
  apiKey: "",
  completionMaxTokens: 300,
  prefixTailChars: 400,
  temperature: 0.1,
  systemPrompt:
    "You are an expert writing assistant in Obsidian. Continue the note exactly from the end. NEVER repeat existing text. Use the provided JSON knowledge graph to weave in concepts and [[wikilinks]] seamlessly. Match the academic, rigorous style. Always use `$$` for block equations and `$` for inline math.",
  noteSystemContext: `# Note-Taking Architecture & System Context: Decoupled Knowledge System

## Core Philosophy
Epistemological status (Axiom, Theorem, Corollary, Definition) is not an intrinsic property of a mathematical or physical statement; it is relative to a theoretical framework.

All knowledge is organized into three distinct, decoupled archetypes:
1. **Proposition Notes:** Atomic statements, objects, or identities stripped of framework-specific rank.
2. **Derivation Notes:** Step-by-step logical transformations mapping premises to conclusions.
3. **Framework Notes:** Context boundaries (TOCs) that assign roles (Postulate vs. Consequence) to propositions.

---

## 1. Note Archetypes & Schema Specifications

### Archetype A: Proposition Note
* **Purpose:** Defines a physical/mathematical entity, identity, or relation objectively.
* **Rule:** Never label a proposition note as an "Axiom" or "Theorem" in frontmatter or headers.
* **Linking:** Use native Obsidian wikilinks (\`[[Concept]]\`) within prose for conceptual dependencies.

\`\`\`markdown
---
class: proposition
tags: [domain, topic]
---
# <Title>

## Definition / Statement
<Precise, mathematical objective or physical statement.>
$$<LaTeX Formula>$$

where $<variable>$ is the [[prerequisite_concept]].

\`\`\`

---

### Archetype B: Derivation Note

* **Purpose:** Houses rigorous mathematical steps connecting one or more propositions to a result.
* **Rule:** Must declare machine-readable inputs and outputs in the YAML frontmatter.

\`\`\`markdown
---
class: derivation
premise: [ [[premise_1]], [[premise_2]] ]
conclusion: [ [[derived_proposition]] ]
---
# Derivation: <Result Name> from <Premise Names>

## Proof / Derivation Steps
1. <Step 1 and explicit inline justification math>
2. <Step 2 invoking theorem via wikilink: [[divergence identity]]>
$$<Intermediate Display Equation>$$
3. <Final conclusion leading step to>
$$<Final Equation Result> \\quad \\blacksquare$$

\`\`\`

---

### Archetype C: Framework Note

* **Purpose:** Defines the scope of a course, theory, or textbook. Assigns operational roles to propositions.
* **Structure:** Must categorize propositions into three structural pillars:
1. **Ontology (Definitions):** Core mathematical/physical objects, fields, and variables.
2. **Postulates (Axioms):** Assumptions accepted without proof within this specific framework.
3. **Consequences (Theorems/Methods):** Derived equations, properties, and computation algorithms.

\`\`\`markdown
---
class: framework
subject: <Course Name or Theory>
---
# <Framework Title>

## 1. Ontology (Definitions & Objects)
* [[object_1]]
* [[object_2]]

## 2. Postulates (Axioms & Assumptions)
* [[foundational_law_1]]
* [[limiting_assumption_2]]

## 3. Consequences (Theorems & Derived Results)
* [[derived_law_1]] (Derived via [[d - derived_law_1 from foundational_law_1]])
* [[computational_method_2]] (Derived via [[d - computational_method_2]])

\`\`\`

---

## 2. Operational Rules for Note Generation & Refactoring

1. **Separation of Definition vs. Calculation:**
* A mathematical object's *definition* belongs in **Ontology** (e.g., \`adjugate matrix\` defined as the transpose of the cofactor matrix).
* How to *calculate* or *use* that object belongs in **Consequences** (e.g., \`adjugate calculation algorithm\`, \`adjugate-inverse relationship\`) and requires a corresponding \`class: derivation\` note.

2. **Decoupled Relativism:**
* If a statement is derived in Theory A but assumed in Theory B, keep the Proposition note unchanged. Update only the respective Framework notes.

3. **Link & Formatting Standards:**
* Use native Obsidian direct linking (\`[[Note Name]]\`).
* Enclose display math in \`$$\` without spaces between delimiters and formula (e.g., \`$$\\nabla \\cdot \\mathbf{B} = 0$$\`).
* Enclose inline math in \`$\` without spaces (e.g., \`$\\rho(\\mathbf{r}, t)$\`).`,
  bufferDirectory: "07 - Buffer/",

  enableSemanticContext: true,
  semanticTopNFull: 5,
  semanticTopNChunks: 5,

  maxOutgoingDegree1Notes: 30,
  maxDegree2Notes: 40,
  maxCharsPerFullNote: 3000,

  sidebarResultsLimit: 15,
  showSimilarityScore: true,
  embeddingModel: "Xenova/bge-large-en-v1.5",
  embeddingDevice: "auto",

  completionModel: "deepseek-chat",

  debugRawStream: false,
  thinkingModel: "deepseek-v4-flash",
  thinkingMaxTokens: 400,
  agenticReasoningEffort: "high",
  enableAgenticTools: true,
  maxToolRounds: 5,
  thinkingMaxCharsPerFullNote: 8000,
  thinkingMaxOutgoingDegree1Notes: 50,

  harnessModel: "deepseek-v4-flash",
  harnessMaxTokens: 3000,
  harnessResearchCharBudget: 40000,
  harnessSearchTopK: 10,
  harnessReadPreviewChars: 2500,
  harnessEnableSemantic: true,
  harnessMaxToolRounds: 10,
};

const SECRET_SETTING_KEYS: ReadonlySet<keyof DeepSeekSettings> = new Set([
  "apiKey",
]);

const MODEL_OPTIONS: Partial<
  Record<keyof DeepSeekSettings, readonly string[]>
> = {
  completionModel: ["deepseek-chat", "deepseek-v4-flash", "deepseek-v4-pro"],
  thinkingModel: ["deepseek-v4-flash", "deepseek-v4-pro"],
  harnessModel: ["deepseek-v4-flash", "deepseek-v4-pro"],
};

const SETTING_NUMBER_RANGES: Partial<
  Record<keyof DeepSeekSettings, { min: number; max: number }>
> = {
  completionMaxTokens: { min: 50, max: 2000 },
  temperature: { min: 0, max: 1 },
  prefixTailChars: { min: 100, max: 2000 },
  thinkingMaxTokens: { min: 100, max: 4000 },
  maxToolRounds: { min: 1, max: 10 },
  thinkingMaxCharsPerFullNote: { min: 500, max: 20000 },
  thinkingMaxOutgoingDegree1Notes: { min: 1, max: 100 },
  harnessMaxTokens: { min: 100, max: 4000 },
  harnessResearchCharBudget: { min: 5000, max: 200000 },
  harnessSearchTopK: { min: 3, max: 30 },
  harnessReadPreviewChars: { min: 500, max: 20000 },
  harnessMaxToolRounds: { min: 1, max: 15 },
  maxCharsPerFullNote: { min: 500, max: 10000 },
  maxOutgoingDegree1Notes: { min: 1, max: 100 },
  maxDegree2Notes: { min: 0, max: 200 },
  semanticTopNFull: { min: 0, max: 20 },
  semanticTopNChunks: { min: 0, max: 20 },
  sidebarResultsLimit: { min: 5, max: 50 },
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isEmbeddingDevice(value: unknown): value is EmbeddingDevice {
  return value === "auto" || value === "webgpu" || value === "wasm";
}

function isReasoningEffort(value: unknown): value is ReasoningEffort {
  return value === "high" || value === "max";
}

function migrateLegacySettingNames(source: Record<string, unknown>): void {
  if (
    source.enableSemanticContext === undefined &&
    source.enableSmartConnections !== undefined
  ) {
    source.enableSemanticContext = source.enableSmartConnections;
  }
  if (
    source.completionMaxTokens === undefined &&
    source.maxTokens !== undefined
  ) {
    source.completionMaxTokens = source.maxTokens;
  }
  if (
    source.agenticReasoningEffort === undefined &&
    source.thinkingReasoningEffort !== undefined
  ) {
    source.agenticReasoningEffort = source.thinkingReasoningEffort;
  }
}

function coerceSettingValue(
  key: keyof DeepSeekSettings,
  value: unknown,
  fallback: unknown
): unknown {
  if (typeof value !== typeof fallback) return undefined;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return undefined;
    const range = SETTING_NUMBER_RANGES[key];
    return range ? Math.min(range.max, Math.max(range.min, value)) : value;
  }
  if (key === "embeddingDevice") {
    return isEmbeddingDevice(value) ? value : undefined;
  }
  if (key === "agenticReasoningEffort") {
    return isReasoningEffort(value) ? value : undefined;
  }
  const modelOptions = MODEL_OPTIONS[key];
  if (modelOptions) {
    return typeof value === "string" && modelOptions.includes(value)
      ? value
      : undefined;
  }
  if (key === "embeddingModel") {
    return typeof value === "string" &&
      EMBEDDING_MODELS.some((model) => model.id === value)
      ? value
      : undefined;
  }
  return value;
}

/** Merge persisted data over defaults, copying only known and valid keys. */
export function normalizeSettings(raw: unknown): DeepSeekSettings {
  const source: Record<string, unknown> = isRecord(raw) ? { ...raw } : {};
  migrateLegacySettingNames(source);
  const settings: DeepSeekSettings = { ...DEFAULT_SETTINGS };
  for (const key of Object.keys(DEFAULT_SETTINGS) as (keyof DeepSeekSettings)[]) {
    const value = source[key];
    if (value === undefined || value === null) continue;
    const coerced = coerceSettingValue(key, value, DEFAULT_SETTINGS[key]);
    if (coerced === undefined) continue;
    (settings as unknown as Record<string, unknown>)[key] = coerced;
  }
  return settings;
}

/** Benign settings snapshot for the debug modal (structured secrets excluded). */
export function buildDebugSettings(
  settings: DeepSeekSettings
): { key: string; value: string }[] {
  const out: { key: string; value: string }[] = [];
  const keys = Object.keys(DEFAULT_SETTINGS) as (keyof DeepSeekSettings)[];
  for (const key of keys.sort((a, b) => a.localeCompare(b))) {
    if (SECRET_SETTING_KEYS.has(key)) continue;
    const value = settings[key];
    if (value === "") continue;
    let str: string;
    if (typeof value === "boolean") str = value ? "true" : "false";
    else str = String(value);
    if (str.length > 80) str = str.slice(0, 80) + "…";
    out.push({ key, value: str });
  }
  return out;
}
