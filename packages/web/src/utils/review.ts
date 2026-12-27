import type { ReviewLoop, ReviewLoopEnd } from '../types';

export interface ReviewDiffLine {
  text: string;
  kind: '' | 'add' | 'del' | 'hunk' | 'meta';
  /** The line a finding points at (new-side numbering). */
  target: boolean;
}

/** One file's part of a unified diff, with the finding's line marked. Empty when the file isn't in it. */
export function findingDiff(diff: string, file: string, line: number | null): ReviewDiffLine[] {
  const section = diff
    .split(/^(?=diff --git )/m)
    .find((part) => part.startsWith('diff --git ') && part.split('\n', 1)[0].trimEnd().endsWith(` b/${file}`));
  if (!section) return [];
  let next = 0;
  let inHunk = false;
  return section
    .replace(/\r?\n$/, '')
    .split(/\r?\n/)
    .map((text): ReviewDiffLine => {
      if (text.startsWith('@@')) {
        next = Number(/\+(\d+)/.exec(text)?.[1] ?? 0);
        inHunk = true;
        return { text, kind: 'hunk', target: false };
      }
      if (!inHunk) return { text, kind: 'meta', target: false };
      if (text.startsWith('-')) return { text, kind: 'del', target: false };
      if (text.startsWith('\\')) return { text, kind: 'meta', target: false };
      const number = next++;
      return { text, kind: text.startsWith('+') ? 'add' : '', target: number === line };
    });
}

const LOOP_END_TEXT: Record<ReviewLoopEnd, string> = {
  clean: 'no critical or major findings are left',
  max_rounds: 'the last round still has critical or major findings',
  repeated: 'the same findings came back after the fix',
  no_changes: 'the fix changed nothing',
  invalid_findings: "the review's findings could not be read, so this is not a pass",
  usage_limit: 'the agent reached its usage limit',
  error: 'something went wrong',
  stopped: 'it was stopped',
  interrupted: 'AgenticDeck was closed or restarted',
};

/** One line about a "Fix and re-review" loop: what it does now, or how it ended. */
export function reviewLoopText(loop: ReviewLoop): string {
  const round = `round ${loop.round} of ${loop.maxRounds}`;
  if (loop.status !== 'done') return `Fix and re-review: ${round}, ${loop.status}…`;
  return `Fix and re-review ended in ${round}: ${LOOP_END_TEXT[loop.endReason ?? 'error']}.`;
}
