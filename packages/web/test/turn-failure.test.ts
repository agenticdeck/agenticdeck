import { describe, expect, it } from 'vitest';
import type { StoredMessage, TurnFailure } from '../src/types';
import { failuresByMessage, turnFailureFacts, turnFailureTitle } from '../src/utils/turn-failure';

const msg = (id: string, turnId: string, role: StoredMessage['role']): StoredMessage => ({
  id,
  turnId,
  role,
  sessionId: 's',
  content: 'x',
  createdAt: 0,
});
const failure = (turnId: string, details?: TurnFailure['details']): TurnFailure => ({
  sessionId: 's',
  turnId,
  error: 'boom',
  details,
  createdAt: 0,
});

describe('failed turns in the chat', () => {
  it('are shown under the prompt, or under the partial reply', () => {
    const messages = [msg('p1', 't1', 'user'), msg('p2', 't2', 'user'), msg('r2', 't2', 'assistant'), msg('p3', 't3', 'user')];
    const shown = failuresByMessage(messages, [failure('t1'), failure('t2'), failure('deleted')]);
    expect([...shown].map(([id, f]) => [id, f.turnId])).toEqual([['p1', 't1'], ['r2', 't2']]);
  });

  it('describe what is known about the cause', () => {
    expect(turnFailureTitle(failure('t', { reason: 'interrupted' }), false)).toBe('This turn was cut off');
    expect(turnFailureTitle(failure('t'), false)).toBe('This turn failed');
    expect(turnFailureTitle(failure('t', { reason: 'exit_code' }), true)).toBe('Usage limit reached');
    expect(turnFailureFacts(failure('t', { reason: 'exit_code', exitCode: 1 }))).toEqual(['Exit code: 1']);
    expect(turnFailureFacts(failure('t', { reason: 'exit_code', exitCode: null, signal: 'SIGKILL' }))).toEqual(['Ended by signal: SIGKILL']);
    expect(turnFailureFacts(failure('t', { reason: 'spawn' }))).toEqual([]);
  });
});
