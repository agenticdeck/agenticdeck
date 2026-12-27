import { describe, expect, it } from 'vitest';
import {
  MAX_STORED_DRAFT_LENGTH,
  draftKey,
  mergeServerDrafts,
  parseStoredDrafts,
  removeDraftEntry,
  serializeDrafts,
  setDraftEntry,
} from '../src/utils/composer-drafts';

const isEmptyText = (v: string) => v.length === 0;

describe('draftKey', () => {
  it('uses the chat id, or a per-workspace key for a new chat', () => {
    expect(draftKey('s1', 'w1')).toBe('s1');
    expect(draftKey(null, 'w1')).toBe('new:w1');
    expect(draftKey(null, null)).toBe('new:none');
  });
});

describe('setDraftEntry / removeDraftEntry', () => {
  it('keeps drafts separate per key', () => {
    let map: Record<string, string> = {};
    map = setDraftEntry(map, 'a', 'hello', isEmptyText);
    map = setDraftEntry(map, 'b', 'world', isEmptyText);
    expect(map).toEqual({ a: 'hello', b: 'world' });
  });

  it('removes the entry when the value is empty', () => {
    const map = setDraftEntry({ a: 'x', b: 'y' }, 'a', '', isEmptyText);
    expect(map).toEqual({ b: 'y' });
  });

  it('returns the same object when nothing changes', () => {
    const map = { a: 'x' };
    expect(setDraftEntry(map, 'a', 'x', isEmptyText)).toBe(map);
    expect(removeDraftEntry(map, 'missing')).toBe(map);
  });

  it('works for attachment lists', () => {
    const map = setDraftEntry<number[]>({}, 's1', [1, 2], (v) => v.length === 0);
    expect(map).toEqual({ s1: [1, 2] });
    expect(setDraftEntry(map, 's1', [], (v) => v.length === 0)).toEqual({});
  });
});

describe('stored drafts', () => {
  it('round-trips and drops blank drafts', () => {
    const raw = serializeDrafts({ s1: 'draft one', s2: '   ', 'new:w1': 'new chat text' });
    expect(parseStoredDrafts(raw)).toEqual({ s1: 'draft one', 'new:w1': 'new chat text' });
  });

  it('caps very long drafts', () => {
    const raw = serializeDrafts({ s1: 'x'.repeat(MAX_STORED_DRAFT_LENGTH + 10) });
    expect(parseStoredDrafts(raw).s1).toHaveLength(MAX_STORED_DRAFT_LENGTH);
  });

  it('ignores missing or malformed data', () => {
    expect(parseStoredDrafts(null)).toEqual({});
    expect(parseStoredDrafts('not json')).toEqual({});
    expect(parseStoredDrafts('[1,2]')).toEqual({});
    expect(parseStoredDrafts('{"a":1,"b":"ok"}')).toEqual({ b: 'ok' });
  });
});

describe('mergeServerDrafts', () => {
  it('takes the daemon drafts over local ones', () => {
    expect(mergeServerDrafts({ a: 'old', b: 'local only' }, { a: { text: 'new' }, c: { text: 'phone' } }, new Set())).toEqual({
      a: 'new',
      c: 'phone',
    });
  });

  it('keeps unsent local edits, including clears', () => {
    expect(mergeServerDrafts({ a: 'typing' }, { a: { text: 'stale' }, b: { text: 'x' } }, new Set(['a', 'b']))).toEqual({
      a: 'typing',
    });
  });
});
