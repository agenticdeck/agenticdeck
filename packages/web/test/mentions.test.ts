import { describe, expect, it } from 'vitest';
import { activeMentionQuery, applyMention } from '../src/utils/mentions';

describe('activeMentionQuery', () => {
  it('finds the @query ending at the caret', () => {
    expect(activeMentionQuery('@', 1)).toEqual({ start: 0, query: '' });
    expect(activeMentionQuery('look at @src/ap', 15)).toEqual({ start: 8, query: 'src/ap' });
    expect(activeMentionQuery('(@di', 4)).toEqual({ start: 1, query: 'di' });
  });

  it('ignores emails, finished mentions and a caret elsewhere', () => {
    expect(activeMentionQuery('mail a@b.com', 12)).toBeNull();
    expect(activeMentionQuery('@src/app.ts done', 16)).toBeNull();
    expect(activeMentionQuery('@src then', 2)).toEqual({ start: 0, query: 's' });
    expect(activeMentionQuery('no mention', 10)).toBeNull();
  });
});

describe('applyMention', () => {
  it('replaces the typed query (and the rest of the word) and adds a space', () => {
    expect(applyMention('fix @ap', 4, 7, 'src/app.ts')).toEqual({ text: 'fix @src/app.ts ', caret: 16 });
    expect(applyMention('fix @apXX now', 4, 7, 'src/app.ts')).toEqual({ text: 'fix @src/app.ts now', caret: 16 });
  });

  it('keeps the picker open after a folder (no trailing space)', () => {
    expect(applyMention('@sr', 0, 3, 'src/')).toEqual({ text: '@src/', caret: 5 });
  });
});
