const OPEN_TAG = '<think>';
const CLOSE_TAG = '</think>';

export interface ThinkChunkResult {
  text: string;
  thinking: string;
}

/**
 * Stateful streaming splitter that separates inline `<think>...</think>` blocks
 * from normal assistant text even when tags are split across SSE token chunks.
 */
export class ThinkStreamParser {
  private inThink = false;
  private buffer = '';

  push(chunk: string): ThinkChunkResult {
    if (!chunk) return { text: '', thinking: '' };
    this.buffer += chunk;

    let text = '';
    let thinking = '';

    while (this.buffer.length > 0) {
      if (!this.inThink) {
        const idx = this.buffer.indexOf(OPEN_TAG);
        if (idx !== -1) {
          text += this.buffer.slice(0, idx);
          this.buffer = this.buffer.slice(idx + OPEN_TAG.length);
          this.inThink = true;
          continue;
        }
        const safeLen = this.safePrefixLength(this.buffer, OPEN_TAG);
        if (safeLen > 0) {
          text += this.buffer.slice(0, safeLen);
          this.buffer = this.buffer.slice(safeLen);
        }
        break;
      } else {
        const idx = this.buffer.indexOf(CLOSE_TAG);
        if (idx !== -1) {
          thinking += this.buffer.slice(0, idx);
          this.buffer = this.buffer.slice(idx + CLOSE_TAG.length);
          this.inThink = false;
          continue;
        }
        const safeLen = this.safePrefixLength(this.buffer, CLOSE_TAG);
        if (safeLen > 0) {
          thinking += this.buffer.slice(0, safeLen);
          this.buffer = this.buffer.slice(safeLen);
        }
        break;
      }
    }

    return { text, thinking };
  }

  flush(): ThinkChunkResult {
    if (!this.buffer) return { text: '', thinking: '' };
    const remaining = this.buffer;
    this.buffer = '';
    return this.inThink
      ? { text: '', thinking: remaining }
      : { text: remaining, thinking: '' };
  }

  private safePrefixLength(input: string, tag: string): number {
    const maxCheck = Math.min(input.length, tag.length - 1);
    for (let suffixLen = maxCheck; suffixLen > 0; suffixLen--) {
      if (input.endsWith(tag.slice(0, suffixLen))) {
        return input.length - suffixLen;
      }
    }
    return input.length;
  }
}

/**
 * Strips `<think>...</think>` blocks from historical assistant content so prior
 * reasoning traces don't consume context window budget on 32B local models.
 */
export function stripThinkingBlocks(content: string): string {
  return content
    .replace(/<think>[\s\S]*?<\/think>\s*/gi, '')
    .trim();
}
