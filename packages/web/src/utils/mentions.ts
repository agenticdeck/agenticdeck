/**
 * `@` mentions in the composer: finds the `@query` being typed at the caret and inserts the
 * picked entry. The daemon resolves the mentions when the prompt is sent (core `mentions.ts`).
 */

export type MentionKind = 'file' | 'folder' | 'diff' | 'process';

export interface MentionEntry {
  value: string;
  kind: MentionKind;
  detail?: string;
}

/** The `@query` that ends at the caret, or null when the caret isn't inside one. */
export function activeMentionQuery(text: string, caret: number): { start: number; query: string } | null {
  const before = text.slice(0, caret);
  const match = /(^|[\s(])@([^\s@`"'<>]*)$/.exec(before);
  if (!match) return null;
  const start = before.length - match[2].length - 1;
  return { start, query: match[2] };
}

/** Replaces the `@query` at `start..caret` with `@value` (plus a space, except after a folder). */
export function applyMention(
  text: string,
  start: number,
  caret: number,
  value: string
): { text: string; caret: number } {
  const suffix = value.endsWith('/') ? '' : ' ';
  const after = text.slice(caret).replace(/^[^\s]*/, '');
  const inserted = `@${value}${suffix}`;
  const next = `${text.slice(0, start)}${inserted}${suffix && after.startsWith(' ') ? after.slice(1) : after}`;
  return { text: next, caret: start + inserted.length };
}

export const MENTION_KIND_LABEL: Record<MentionKind, string> = {
  file: 'file',
  folder: 'folder',
  diff: 'git',
  process: 'logs',
};
