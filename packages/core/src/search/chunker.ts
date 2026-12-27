import { findSymbols } from '../context/repo-map.js';

/** A piece of a file that gets one embedding. Lines are 1-based and inclusive. */
export interface CodeChunk {
  startLine: number;
  endLine: number;
  text: string;
}

export const CHUNK_MAX_LINES = 60;
/** Keeps a chunk inside the embedding model's input (long lines, minified code). */
export const CHUNK_MAX_CHARS = 4000;
/** Shorter pieces are joined with the next one. */
const CHUNK_MIN_LINES = 5;

/** Comments, decorators and attributes above a symbol belong to its chunk. */
const LEADING = /^\s*(\/\/|\/\*|\*|#|@|\[)/;

/**
 * Splits a file at the repo map's symbols; long pieces (and files without symbols) become
 * windows of `CHUNK_MAX_LINES` lines.
 */
export function chunkFile(relPath: string, content: string): CodeChunk[] {
  const lines = content.split(/\r?\n/);
  if (lines.at(-1) === '') lines.pop();
  if (lines.length === 0) return [];

  const starts = [0];
  for (const symbol of findSymbols(relPath, content)) {
    let start = symbol.line - 1;
    const floor = starts[starts.length - 1];
    while (start - 1 > floor && LEADING.test(lines[start - 1])) start--;
    if (start - floor >= CHUNK_MIN_LINES) starts.push(start);
  }

  const chunks: CodeChunk[] = [];
  starts.forEach((start, n) => {
    const end = n + 1 < starts.length ? starts[n + 1] : lines.length;
    for (let from = start; from < end; from += CHUNK_MAX_LINES) {
      const to = Math.min(end, from + CHUNK_MAX_LINES);
      const text = lines.slice(from, to).join('\n').slice(0, CHUNK_MAX_CHARS);
      if (text.trim()) chunks.push({ startLine: from + 1, endLine: to, text });
    }
  });
  return chunks;
}
