import crypto from 'node:crypto';
import type { ToolCall, ToolExecutionResult, ToolRiskLevel } from '../types/index.js';

/** The identical call (same result) that gets a note; the next one ends the turn. */
export const REPEAT_WARN_COUNT = 3;

export type RepeatVerdict = 'ok' | 'warn' | 'stop';

/** Argument names holding a path, where `./a`, `a/` and `a\b` spellings mean the same thing. */
const PATH_ARGS = new Set(['path', 'cwd', 'directory', 'dir', 'file', 'file_path']);
/** Tools whose diff says whether they changed anything. */
const FILE_EDIT_TOOLS = new Set(['write_file', 'edit_file']);

export function repeatNote(name: string): string {
  return `[Repeated call: "${name}" has now returned this same result ${REPEAT_WARN_COUNT} times for the same arguments. Calling it again will not help. Change your approach: use what you already have, try a different tool or arguments, or reply with what is blocking you. Another identical call ends the turn.]`;
}

export function repeatStopReason(name: string): string {
  return `Stopped: the model kept calling "${name}" with the same arguments and getting the same result (${REPEAT_WARN_COUNT + 1} times), even after being told to change approach. Give it a hint or rephrase the request, then try again.`;
}

function normalize(value: unknown, key = ''): unknown {
  if (Array.isArray(value)) return value.map((v) => normalize(v));
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, v]) => v !== undefined && v !== null)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([k, v]) => [k, normalize(v, k)])
    );
  }
  if (typeof value !== 'string') return value;
  // Only outer spaces of a command: inside file contents or search text every character counts
  if (key === 'command') return value.trim();
  if (!PATH_ARGS.has(key)) return value;
  const unified = value.trim().replace(/\\/g, '/').replace(/^(\.\/)+/, '').replace(/(?<=.)\/+$/, '');
  return unified || '.';
}

function callKey(call: ToolCall): string {
  // Unparsable arguments are all `{}`, so the raw text tells them apart
  const args = call.parseError ? call.rawArguments : normalize(call.arguments ?? {});
  return `${call.name} ${JSON.stringify(args ?? null)}`;
}

function resultHash(result: ToolExecutionResult): string {
  // Truncated output names a new log file every time
  const content = result.content.replace(/ Full output saved to: [^\]\n]*/g, '');
  return crypto
    .createHash('sha1')
    .update(JSON.stringify([Boolean(result.isError), content, result.diff ?? '', result.images ?? []]))
    .digest('hex');
}

/**
 * Finds a model going in circles within one turn: the same tool call returning the same result.
 * A call whose result changed starts over, and so does everything once something may have changed
 * the workspace (a file edit, or a non-read call not seen before), so re-reading a file or re-running
 * tests after an edit is never flagged. One instance per context (the turn, or one subagent).
 */
export class RepeatDetector {
  private readonly counts = new Map<string, { hash: string; count: number; ref: string }>();
  private readonly seen = new Set<string>();

  /** `onChange` tells an outer detector that this context changed something. */
  constructor(private readonly onChange?: () => void) {}

  /** Records a finished call. `ref` identifies the message holding its result (see `forget`). */
  observe(call: ToolCall, risk: ToolRiskLevel | undefined, result: ToolExecutionResult, ref: string): RepeatVerdict {
    const key = callKey(call);
    const hash = resultHash(result);
    const signature = `${key} ${hash}`;
    const changed = FILE_EDIT_TOOLS.has(call.name)
      ? Boolean(result.diff?.includes('\n@@'))
      : risk !== undefined && risk !== 'read' && !this.seen.has(signature);
    this.seen.add(signature);
    if (changed) {
      this.reset();
      this.onChange?.();
    }

    const previous = this.counts.get(key);
    const count = previous?.hash === hash ? previous.count + 1 : 1;
    this.counts.set(key, { hash, count, ref });
    if (count < REPEAT_WARN_COUNT) return 'ok';
    return count === REPEAT_WARN_COUNT ? 'warn' : 'stop';
  }

  /** Compaction removed these results: reading them again is not a repeat. */
  forget(refs: string[]): void {
    const gone = new Set(refs);
    for (const [key, entry] of this.counts) {
      if (gone.has(entry.ref)) this.counts.delete(key);
    }
  }

  reset(): void {
    this.counts.clear();
  }
}
