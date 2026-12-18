// Searching the text Apple Vision read on screen (ocr.json). Shared by the MCP server and the viewer, so both match
// the same frames. No Node imports: the viewer bundles this file.
import type { OcrFrame } from "./types.ts";

/**
 * Lowercase without diacritics, so "można zapisać" finds the "mozna zapisac" macOS 15's text recognizer reads (it has
 * no Polish model) and the other way round. Ł, Ø and Đ have no decomposition, so they are mapped by hand. Vision
 * misreads some letters outright (ł as "t", ź as "é"); no folding recovers those. The search index (search-index.ts)
 * and the viewer's highlight fold with this too, so all three agree on what matches.
 */
export function fold(text: string): string {
  return (
    text
      .normalize("NFD")
      .replace(/\p{M}+/gu, "")
      .replace(/[łŁ]/g, "l")
      .replace(/[øØ]/g, "o")
      .replace(/[đĐ]/g, "d")
      .toLowerCase()
      // Σ lowers to ς at a word's end only when the whole text is lowered at once: one form, so a letter folds alike alone.
      .replace(/ς/g, "σ")
  );
}

/**
 * `text` folded, with the offset in `text` of the character each folded character came from (plus `text.length` at
 * the end): folding can change the length (Hangul decomposes, marks go), so positions found in the folded text map
 * back through this.
 */
export function foldWithOffsets(text: string): { folded: string; from: number[] } {
  let folded = "";
  const from: number[] = [];
  let offset = 0;
  for (const ch of text) {
    const f = fold(ch);
    folded += f;
    for (let i = 0; i < f.length; i++) from.push(offset);
    offset += ch.length;
  }
  from.push(text.length);
  return { folded, from };
}

const flat = (text: string) => fold(text).replace(/\s+/g, " ").trim();

export interface ScreenMatch {
  ms: number;
  /** The line of screen text that matched. */
  line: string;
}

/** Every keyframe whose screen text contains `needle` (folded), with its first matching line; in time order. */
export function matchScreenText(frames: readonly OcrFrame[], needle: string): ScreenMatch[] {
  const q = flat(needle);
  if (!q) return [];
  const out: ScreenMatch[] = [];
  for (const f of frames) {
    // Lines joined: Vision often splits one line of text into blocks ("Error:" | "connect ECONNREFUSED").
    if (!flat(f.text).includes(q)) continue;
    // A phrase can wrap across two lines; then the frame matches but no single line does, so show the first one.
    const line = f.text.split("\n").find((l) => fold(l).includes(q)) ?? f.text.split("\n")[0] ?? "";
    out.push({ ms: f.ms, line });
  }
  return out;
}
