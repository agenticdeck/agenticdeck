import { describe, expect, it } from 'vitest';
import { MAX_QUEUED_PROMPT_LENGTH, QUEUED_MESSAGE_SEPARATOR, mergeQueuedBatch, queuedBatch, type QueuedTurn } from '../src/runtime/turn-queue.js';

let n = 0;
const q = (sessionId: string, prompt: string, extra: Partial<QueuedTurn> = {}): QueuedTurn => ({ id: `q${++n}`, sessionId, prompt, createdAt: n, ...extra });

describe('queuedBatch (messages queued for one chat go in one turn)', () => {
  it('takes every later message of the same chat, in order, and skips other chats', () => {
    const a1 = q('a', 'one');
    const b1 = q('b', 'other chat');
    const a2 = q('a', 'two', { attachments: [{ id: 'x' } as never] });
    const a3 = q('a', 'three');
    const batch = queuedBatch([a1, b1, a2, a3], a1);
    expect(batch.map((i) => i.id)).toEqual([a1.id, a2.id, a3.id]);
    expect(mergeQueuedBatch(batch)).toEqual({ prompt: ['one', 'two', 'three'].join(QUEUED_MESSAGE_SEPARATOR), attachments: [{ id: 'x' }] });
  });

  it('sends /commands alone and stops at a message for another model', () => {
    const cmd = q('a', '/compact');
    expect(queuedBatch([cmd, q('a', 'more')], cmd)).toEqual([cmd]);
    const a1 = q('a', 'one');
    const a2 = q('a', '/review');
    expect(queuedBatch([a1, a2, q('a', 'after')], a1)).toEqual([a1]);
    const m1 = q('a', 'one', { modelId: 'x' });
    expect(queuedBatch([m1, q('a', 'two', { modelId: 'y' })], m1)).toEqual([m1]);
  });

  it('stops before the joined text gets too long', () => {
    const a1 = q('a', 'x'.repeat(MAX_QUEUED_PROMPT_LENGTH - 10));
    expect(queuedBatch([a1, q('a', 'y'.repeat(20))], a1)).toEqual([a1]);
  });
});
