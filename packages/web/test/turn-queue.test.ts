import { describe, expect, it } from 'vitest';
import {
  MAX_NOTICES_PER_CHAT,
  addNotices,
  conflictNotice,
  dismissNotice,
  heldBackNotices,
  otherWorkInRepo,
  queuedBySession,
  type TurnNotice,
} from '../src/utils/turn-queue';
import type { AgentEvent, QueuedTurn } from '../src/types';

describe('turn queue helpers', () => {
  it('sees other running chats and unfinished chains anywhere in the repo', () => {
    const repos = [
      { id: 'w1', repoFullName: 'me/app' },
      { id: 'w2', repoFullName: 'Me/App' },
      { id: 'w3', repoFullName: null },
    ];
    const chats = [
      { id: 'a', workspaceId: 'w2', running: true },
      { id: 'b', workspaceId: 'w1', running: false },
    ];
    const chain = { workspaceId: 'w1', status: 'running' as const };
    expect(otherWorkInRepo(chats, repos, [], { sessionId: 'b', workspaceId: 'w1' })).toBe(true); // other checkout
    expect(otherWorkInRepo(chats, repos, [], { sessionId: 'a', workspaceId: 'w2' })).toBe(false); // itself
    expect(otherWorkInRepo(chats, repos, [], { sessionId: null, workspaceId: 'w3' })).toBe(false); // another repo
    expect(otherWorkInRepo([], repos, [chain], { sessionId: 'b', workspaceId: 'w2' })).toBe(true);
    expect(otherWorkInRepo([], repos, [{ ...chain, status: 'done' }], { sessionId: 'b', workspaceId: 'w1' })).toBe(false);
  });

  it('groups queued messages by chat, oldest first', () => {
    const q = (id: string, sessionId: string, createdAt: number): QueuedTurn => ({ id, sessionId, prompt: id, createdAt });
    const map = queuedBySession([q('2', 's1', 20), q('3', 's2', 5), q('1', 's1', 10)]);
    expect(map.get('s1')!.map((x) => x.id)).toEqual(['1', '2']);
    expect(map.get('s2')!.map((x) => x.id)).toEqual(['3']);
    expect(map.has('s3')).toBe(false);
  });

  it('describes an overlap and held-back files with the other chat name', () => {
    const sessions = [{ id: 'o', title: 'Refactor' }];
    const conflict = conflictNotice(
      { type: 'turn_file_conflict', sessionId: 's', turnId: 't', path: 'src/a.ts', folder: '/r', otherSessionId: 'o', otherTurnId: 'ot' },
      sessions
    );
    expect(conflict).toMatchObject({ kind: 'conflict', id: 'conflict:t:ot:src/a.ts' });
    expect(conflict.text).toContain('src/a.ts');
    expect(conflict.text).toContain('"Refactor"');

    const sync: Extract<AgentEvent, { type: 'git_sync' }> = {
      type: 'git_sync', sessionId: 's', turnId: 't', phase: 'push', status: 'pushed', branch: 'work', message: 'ok',
      heldBack: ['a.ts', 'b.ts'],
      heldBackBy: [{ path: 'a.ts', otherSessionId: 'o', otherTitle: 'Old name' }, { path: 'b.ts', otherSessionId: 'gone', otherTitle: 'Deleted chat' }],
    };
    const held = heldBackNotices(sync, sessions);
    expect(held).toHaveLength(2);
    expect(held[0]!.text).toMatch(/^a\.ts .*"Refactor"/); // current title wins
    expect(held[1]!.text).toContain('"Deleted chat"'); // falls back to the title sent by the daemon
    expect(heldBackNotices({ ...sync, heldBack: undefined }, sessions)).toEqual([]);
    expect(heldBackNotices({ ...sync, heldBackBy: undefined }, sessions)[0]!.text).toContain('another chat');
  });

  it('adds notices without duplicates, caps them, and dismisses one or all', () => {
    const n = (id: string): TurnNotice => ({ id, kind: 'conflict', text: id, at: 0 });
    let state = addNotices({}, 's', [n('a'), n('b')]);
    const same = addNotices(state, 's', [n('a')]);
    expect(same).toBe(state);
    state = addNotices(state, 's', Array.from({ length: MAX_NOTICES_PER_CHAT }, (_, i) => n(`x${i}`)));
    expect(state.s).toHaveLength(MAX_NOTICES_PER_CHAT);
    expect(state.s![0]!.id).toBe('x0');
    state = dismissNotice(state, 's', 'x0');
    expect(state.s!.some((x) => x.id === 'x0')).toBe(false);
    expect(dismissNotice(state, 's')).toEqual({});
    expect(dismissNotice({}, 'nope')).toEqual({});
  });
});
