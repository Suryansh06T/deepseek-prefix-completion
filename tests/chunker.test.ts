import { describe, expect, it } from "vitest";
import {
  CHUNKER_VERSION,
  CHUNK_OVERLAP,
  CHUNK_SIZE,
  chunkText,
  prepareChunks,
} from "../src/semantic/textChunker";

describe("chunkText", () => {
  it("returns no chunks for empty or whitespace-only text", () => {
    expect(chunkText("")).toEqual([]);
    expect(chunkText("   \n\n  ")).toEqual([]);
  });

  it("keeps a short note in a single chunk", () => {
    expect(chunkText("A short note.")).toEqual(["A short note."]);
  });

  it("packs paragraphs without dropping text", () => {
    const text = ["First paragraph.", "Second paragraph.", "Third paragraph."].join(
      "\n\n"
    );
    const chunks = chunkText(text, { size: 40, overlap: 0 });
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.join("\n")).toContain("First paragraph.");
    expect(chunks.join("\n")).toContain("Third paragraph.");
  });

  it("splits oversized paragraphs losslessly and adds overlap", () => {
    const sentence = "This is a sentence used to test chunk boundaries. ";
    const long = sentence.repeat(40);
    const chunks = chunkText(long, { size: 120, overlap: 30 });
    expect(chunks.length).toBeGreaterThan(2);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(120 + 30 + 1);
    }
    const joined = chunks.join("\n");
    expect(joined).toContain("chunk boundaries.");
    expect(CHUNKER_VERSION).toBeGreaterThan(0);
  });

  it("uses the default chunk and overlap sizes", () => {
    const text = "word ".repeat(500);
    const chunks = chunkText(text);
    expect(chunks.length).toBeGreaterThan(1);
    expect(CHUNK_SIZE).toBeGreaterThan(CHUNK_OVERLAP);
  });
});

describe("prepareChunks", () => {
  it("prefixes the first chunk with the note title", () => {
    const chunks = prepareChunks("My Note", "Body text.");
    expect(chunks[0]).toBe("Title: My Note\n\nBody text.");
  });

  it("still emits a title chunk for an empty note", () => {
    expect(prepareChunks("Empty", "")).toEqual(["Title: Empty"]);
  });
});
