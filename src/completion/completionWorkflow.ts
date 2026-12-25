/** Completion workflow: context gathering, research, streaming, ghost text. */

import type { App, Editor, MarkdownView } from "obsidian";
import type { CompletionMode, ReasoningEffort } from "../sharedTypes";
import type { EditorView } from "@codemirror/view";
import { callDeepSeekPrefixCompletionStream } from "../api/apiClient";
import { splitSentences } from "./sentenceSplitter";
import type { ContextDebugInfo, ContextSections, ContextNoteInfo } from "../context/contextTypes";
import type { DeepSeekMessage, StreamProbe } from "../api/apiTypes";
import { HybridContextBuilder } from "../context/hybridContext";
import { runAgenticResearch } from "../context/contextResearch";
import { ContextTools } from "../context/contextTools";
import { HarnessEngine } from "../harness/harnessEngine";
import { buildPrompt } from "../context/promptBuilder";
import { resolveModeConfig, type ModeConfig } from "./completionMode";
import type { SemanticIndex } from "../semantic/semanticIndex";
import type { DeepSeekSettings } from "../settings/settingsConfig";
import {
  buildDebugSnapshot,
  prepareContextSections,
} from "./completionDebug";
import { errorMessage } from "../sharedTypes";
interface EditorWithCm extends Editor {
  cm?: EditorView;
}

export interface CompletionHost {
  app: App;
  settings: DeepSeekSettings;
  semantic: SemanticIndex;
  setStatus(text: string, autoClearMs?: number): void;
  clearGhost(view: EditorView): void;
  setBusy(busy: boolean): void;
  setAbortController(controller: AbortController | null): void;
  setLastContextDebug(info: ContextDebugInfo): void;
  setSentences(sentences: string[]): void;
  showGhost(view: EditorView, text: string, anchorPos: number): void;
  showEmptyResponseDialog(finishReason: string, usageSummary: string): void;
}

export interface DocumentSplit {
  strippedDoc: string;
  trailingSpace: string;
  prefixTailRaw: string;
  prefixTailTrimmed: string;
  body: string;
}

/** Split the document at the cursor into body, prefix tail and whitespace. */

export function splitDocumentForCompletion(
  fullDoc: string,
  prefixTailChars: number
): DocumentSplit {
  const strippedDoc = fullDoc.trimEnd();
  const trailingSpace = fullDoc.slice(strippedDoc.length);
  const prefixTailRaw = strippedDoc.slice(-prefixTailChars);
  const prefixTailTrimmed = prefixTailRaw.replace(/[.!?\u2026\s]+$/, "");
  // Send the entire document up to the tail. No sliding window.
  const body =
    strippedDoc.slice(0, strippedDoc.length - prefixTailRaw.length) +
    trailingSpace;
  return {
    strippedDoc,
    trailingSpace,
    prefixTailRaw,
    prefixTailTrimmed,
    body,
  };
}

function createHarnessEngine(
  host: CompletionHost,
  settings: DeepSeekSettings,
  enabled: boolean,
  includedPaths: Set<string>
): HarnessEngine | null {
  if (!enabled) return null;
  const engine = new HarnessEngine(host.app, {
    budgetLimit: settings.harnessResearchCharBudget,
    previewChars: settings.harnessReadPreviewChars,
    semantic: host.semantic,
    enableSemantic: settings.harnessEnableSemantic,
    onStatus: (text) => {
      if (text) host.setStatus(text);
    },
  });
  engine.startRun({ includedPaths });
  return engine;
}

interface ResearchPhaseResult {
  findings?: string;
  probe?: StreamProbe;
}

interface ResearchPhaseInput {
  settings: DeepSeekSettings;
  config: ModeConfig;
  body: string;
  researchTail: string;
  basename: string;
  sections: ContextSections;
  signal: AbortSignal;
  harnessEngine: HarnessEngine | null;
  host: CompletionHost;
}

async function runResearchPhase(
  input: ResearchPhaseInput
): Promise<ResearchPhaseResult> {
  const { host, config } = input;
  const outcome = await runAgenticResearch(
    {
      settings: input.settings,
      tools: new ContextTools({
        app: host.app,
        settings: input.settings,
        thinking: config.thinking,
      }),
      signal: input.signal,
      setStatus: (text) => host.setStatus(text),
    },
    {
      body: input.body,
      researchTail: input.researchTail,
      basename: input.basename,
      sections: input.sections,
      model: config.model,
      maxTokens: config.maxTokens,
      reasoningEffort: config.reasoningEffort,
      tools: config.tools,
      protocolAddendum: config.protocolAddendum,
      harnessEngine: input.harnessEngine ?? undefined,
      maxRounds: config.roundCap,
    }
  );
  return {
    findings: outcome.findings ?? undefined,
    probe: outcome.lastProbe ?? undefined,
  };
}

function warnIfCompletionChoked(
  host: CompletionHost,
  modeConfig: ModeConfig,
  completion: string,
  result: { completionTokens: number },
  maxTokens: number
): void {
  if (
    !modeConfig.agentic ||
    result.completionTokens <= 0 ||
    completion.trim().length >= 100
  ) {
    return;
  }
  const pct = Math.round((result.completionTokens / maxTokens) * 100);
  if (pct <= 70) return;
  const modeLabel = modeConfig.harness ? "harness" : "thinking";
  host.setStatus(
    `${modeLabel} choked: ${pct}% budget used (${result.completionTokens}/${maxTokens}) — raise maxTokens`,
    12000
  );
}

interface StreamCompletionInput {
  host: CompletionHost;
  settings: DeepSeekSettings;
  cmView: EditorView;
  tail: string;
  anchorPos: number;
  messages: DeepSeekMessage[];
  maxTokens: number;
  model: string;
  reasoningEffort: ReasoningEffort | undefined;
  signal: AbortSignal;
}

function streamCompletion(input: StreamCompletionInput) {
  return callDeepSeekPrefixCompletionStream({
    apiKey: input.settings.apiKey,
    messages: input.messages,
    maxTokens: input.maxTokens,
    temperature: input.settings.temperature,
    signal: input.signal,
    onText: (liveText: string) => {
      const cleanText = stripEchoedPrefix(liveText, input.tail);
      if (cleanText) {
        input.host.showGhost(input.cmView, cleanText, input.anchorPos);
      }
    },
    model: input.model,
    ...(input.reasoningEffort
      ? { reasoningEffort: input.reasoningEffort }
      : {}),
    probe: input.settings.debugRawStream,
  });
}

export async function runCompletion(
  host: CompletionHost,
  editor: Editor,
  view: MarkdownView,
  mode: CompletionMode = "normal"
): Promise<void> {
  const settings: DeepSeekSettings = Object.freeze({ ...host.settings });
  if (!settings.apiKey) {
    host.setStatus("Missing API Key", 5000);
    return;
  }

  const modeConfig = resolveModeConfig(settings, mode);
  const { harness, model, maxTokens, reasoningEffort, statusTag } = modeConfig;

  const cmView = (editor as EditorWithCm).cm;
  if (!cmView) return;

  const contextBuilder = new HybridContextBuilder({
    app: host.app,
    settings,
    semantic: host.semantic,
  });

  host.clearGhost(cmView);
  host.setBusy(true);
  const abortController = new AbortController();
  host.setAbortController(abortController);
  host.setStatus(`gathering hybrid context${statusTag}…`);

  try {
    const currentFile = view.file;
    if (!currentFile) throw new Error("No active file.");

    const cursor = editor.getCursor();
    const anchorPos = cmView.state.selection.main.head;
    const fullDoc = editor.getRange({ line: 0, ch: 0 }, cursor);
    const {
      trailingSpace,
      prefixTailRaw,
      prefixTailTrimmed,
      body,
    } = splitDocumentForCompletion(fullDoc, settings.prefixTailChars);
    const researchTail = prefixTailRaw;
    const tail = prefixTailTrimmed;

    // Build Context (harness uses the higher thinking caps)
    const contextResult = await contextBuilder.build(currentFile, {
      thinking: modeConfig.thinking,
      lean: modeConfig.leanContext,
      noteCharCap: modeConfig.noteCharCap,
      outgoingCap: modeConfig.outgoingCap,
    });
    if (abortController.signal.aborted) {
      host.setStatus("Stream aborted.", 3000);
      return;
    }
    const measurements = prepareContextSections(contextResult);
    const { sections } = measurements;
    const harnessEngine = createHarnessEngine(
      host,
      settings,
      harness,
      measurements.includedPaths
    );

    host.setStatus(`streaming from deepseek${statusTag}...`);

    let completion: string;

    // Phase 1: Agentic research (no prefix, with tools)
    let researchFindings: string | undefined;
    let researchProbe: StreamProbe | undefined;
    if (modeConfig.agenticEnabled) {
      const research = await runResearchPhase({
        settings,
        config: modeConfig,
        body,
        researchTail,
        basename: currentFile.basename,
        sections,
        signal: abortController.signal,
        harnessEngine,
        host,
      });
      researchFindings = research.findings;
      researchProbe = research.probe;
    }

    // Phase 2: Standard prefix completion (with research injected)
    host.setStatus(`generating completion${statusTag}...`);

    const messages = buildPrompt({
      settings,
      sections,
      body,
      tail,
      basename: currentFile.basename,
      researchFindings: researchFindings ?? undefined,
    });

    const result = await streamCompletion({
      host,
      settings,
      cmView,
      tail,
      anchorPos,
      messages,
      maxTokens,
      model,
      reasoningEffort,
      signal: abortController.signal,
    });

    completion = result.content;
    warnIfCompletionChoked(host, modeConfig, completion, result, maxTokens);

    // Capture final debug info (includes harness stats + benign parameters)
    host.setLastContextDebug(
      buildDebugSnapshot(settings, {
        mode,
        currentFile: currentFile.path,
        docTotal: fullDoc.length,
        bodyChars: body.length,
        tailChars: tail.length,
        trailingSpaceChars: trailingSpace.length,
        measurements,
        response: result.probe,
        research: researchProbe,
        harnessEngine,
      })
    );

    completion = stripEchoedPrefix(completion, tail);
    if (!completion.trim()) {
      host.setStatus("empty response — see diagnostic", 6000);
      host.showEmptyResponseDialog(result.finishReason, result.usageSummary);
      return;
    }

    const sentences = splitSentences(completion);
    host.setSentences(sentences);
    host.showGhost(cmView, completion, anchorPos);
    host.setStatus(`${sentences.length} sentences ready${statusTag} — Tab / Esc`);
  } catch (err: unknown) {
    if (err instanceof Error && err.name === "AbortError") {
      // User-initiated abort: no error status needed.
    } else {
      const message = errorMessage(err);
      host.setStatus(`error: ${message}`, 8000);
      console.warn("DeepSeek completion failed", err);
    }
  } finally {
    host.setBusy(false);
    host.setAbortController(null);
  }
}

/** Strip any prefix the model echoed back (full tail, then word suffixes). */

export function stripEchoedPrefix(text: string, tail: string): string {
  let cleanText = text.replace(/\\\\(?=[a-zA-Z_[\]{}])/g, "\\");
  if (tail && cleanText.startsWith(tail)) {
    return cleanText.slice(tail.length);
  }
  const words = tail.split(/\s+/);
  for (let i = 0; i < words.length; i++) {
    const suffix = words.slice(i).join(" ");
    if (suffix.length < 20) break;
    if (cleanText.startsWith(suffix)) {
      return cleanText.slice(suffix.length).trimStart();
    }
  }
  return cleanText;
}
