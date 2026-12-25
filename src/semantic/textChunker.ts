/**
 * Paragraph-aware text chunker.
 *
 *   - splits on blank lines and packs paragraphs up to CHUNK_SIZE chars
 *   - oversized paragraphs are split across chunks instead of truncated
 *   - adjacent chunks share CHUNK_OVERLAP characters
 *   - split points prefer newlines, sentence enders, clauses, whitespace, then
 *     a hard character cut
 *   - the first chunk of a note is prefixed with "Title: <basename>"
 *
 * Guarantee: every non-whitespace character of the source appears in at least
 * one chunk. `CHUNKER_VERSION` is persisted with the vector index so changing
 * this file forces a rebuild rather than mixing old and new chunk texts.
 */

export const CHUNK_SIZE = 1000;
export const CHUNK_OVERLAP = 200;
/** Bump whenever chunk boundaries or text normalisation change. */
export const CHUNKER_VERSION = 2;

export interface ChunkOptions {
  size?: number;
  overlap?: number;
}

/**
 * Find the best place to break `window` (the last `size` chars of a long
 * paragraph). Returns a cut index that keeps the delimiter on the left side,
 * or -1 when no boundary exists in the back portion of the window.
 */
function findBreak(window: string, minBreak: number): number {
  // Ordered by preference: structural, then sentence, then clause, then word.
  const delimiters = ["\n", ". ", "? ", "! ", "; ", ": ", ", ", " "];
  for (const delimiter of delimiters) {
    const index = window.lastIndexOf(delimiter);
    if (index >= minBreak) return index + delimiter.length;
  }
  return -1;
}

/** Split one oversized paragraph into consecutive, lossless windows. */
function splitParagraph(paragraph: string, size: number): string[] {
  const pieces: string[] = [];
  let start = 0;
  while (start < paragraph.length) {
    let end = Math.min(start + size, paragraph.length);
    if (end < paragraph.length) {
      const window = paragraph.slice(start, end);
      const cut = findBreak(window, Math.floor(size * 0.6));
      if (cut > 0) end = start + cut;
    }
    if (end <= start) end = Math.min(start + size, paragraph.length);
    pieces.push(paragraph.slice(start, end));
    start = end;
  }
  return pieces;
}

/** Pack paragraphs to <= size chars without ever dropping text. */
function packParagraphs(text: string, size: number): string[] {
  const paragraphs = text.split(/\n{2,}/);
  const chunks: string[] = [];
  let current = "";

  const flush = (): void => {
    if (current.trim()) chunks.push(current);
    current = "";
  };

  for (let paragraph of paragraphs) {
    if (!paragraph.trim()) continue;

    // A single paragraph larger than the target cannot be packed: fill the
    // current chunk with as much of its head as fits (so a short heading does
    // not become a chunk of its own), then split the remainder.
    if (paragraph.length >= size) {
      if (current) {
        const room = size - current.length - 2;
        if (room > 40) {
          let cut = room;
          const window = paragraph.slice(0, room);
          const boundary = findBreak(window, Math.floor(room * 0.5));
          if (boundary > 0) cut = boundary;
          current = `${current}\n\n${paragraph.slice(0, cut)}`;
          paragraph = paragraph.slice(cut).trimStart();
        }
      }
      flush();
      for (const piece of splitParagraph(paragraph, size)) {
        if (piece.trim()) chunks.push(piece);
      }
      continue;
    }

    if (current && current.length + 2 + paragraph.length > size) flush();
    current = current ? `${current}\n\n${paragraph}` : paragraph;
  }

  flush();
  return chunks;
}

/**
 * Take the tail of `previous` for overlap. Drops a leading partial word when
 * the tail starts mid-token so chunks do not begin with word fragments.
 */
function overlapTail(previous: string, overlap: number): string {
  if (overlap <= 0 || !previous) return "";
  if (previous.length <= overlap) return previous;
  const tail = previous.slice(previous.length - overlap);
  const partialWord = tail.match(/^\S*\s+/);
  if (partialWord && partialWord[0].length < tail.length) {
    return tail.slice(partialWord[0].length);
  }
  return tail;
}

export function chunkText(
  text: string,
  options?: ChunkOptions
): string[] {
  if (!text || !text.trim()) return [];

  const size = options?.size ?? CHUNK_SIZE;
  const overlap = options?.overlap ?? CHUNK_OVERLAP;
  const base = packParagraphs(text, size);

  const chunks: string[] = [];
  for (let i = 0; i < base.length; i++) {
    const previous = i > 0 ? overlapTail(base[i - 1], overlap) : "";
    chunks.push(previous ? `${previous}\n${base[i]}` : base[i]);
  }
  return chunks;
}

/** Chunks for a note, with the title prepended to the first chunk. */
export function prepareChunks(
  basename: string,
  content: string,
  options?: ChunkOptions
): string[] {
  const chunks = chunkText(content, options);
  if (chunks.length === 0) {
    return [`Title: ${basename}`];
  }
  chunks[0] = `Title: ${basename}\n\n${chunks[0]}`;
  return chunks;
}
