/** Shared resilient note reader that logs failures with path/context. */

import type { App, TFile } from "obsidian";
import { errorMessage } from "./sharedTypes";

export async function safeCachedRead(
  app: App,
  file: TFile,
  context: string
): Promise<string | null> {
  try {
    return await app.vault.cachedRead(file);
  } catch (err) {
    console.warn(`Failed to read ${file.path} (${context})`, errorMessage(err));
    return null;
  }
}
