import { describe, expect, it } from 'vitest';
import type { RunningTurn } from '@local-code/daemon';
import { closeWarningText, createCloseGuard } from '../src/close-warning';

const turn = (backend: RunningTurn['backend'], title = 'Fix menu'): RunningTurn => ({ sessionId: backend, title, backend });
const settle = () => new Promise((r) => setTimeout(r, 0));

function setup(turns: RunningTurn[]) {
  const state = { turns, asked: 0, quits: 0, answer: (_close: boolean) => {}, fail: () => {} };
  const guard = createCloseGuard({
    getRunningTurns: () => state.turns,
    confirm: () => {
      state.asked++;
      return new Promise((resolve, reject) => {
        state.answer = resolve;
        state.fail = () => reject(new Error('no dialog'));
      });
    },
    quit: () => void state.quits++,
  });
  const close = () => {
    let prevented = false;
    const held = guard({ preventDefault: () => (prevented = true) });
    expect(prevented).toBe(held);
    return held;
  };
  return { state, close };
}

describe('Close warning', () => {
  it('closes right away when nothing is running', () => {
    const { state, close } = setup([]);
    expect(close()).toBe(false);
    expect(state.asked).toBe(0);
  });

  it.each(['claude-code', 'antigravity', 'lmstudio'] as const)('asks once while a %s turn runs, then quits if confirmed', async (backend) => {
    const { state, close } = setup([turn(backend)]);
    expect(close()).toBe(true);
    expect(close()).toBe(true);
    expect(state.asked).toBe(1);
    state.answer(true);
    await settle();
    expect(state.quits).toBe(1);
    expect(close()).toBe(false);
  });

  it('stays open when the user keeps working, and asks again next time', async () => {
    const { state, close } = setup([turn('claude-code')]);
    close();
    state.answer(false);
    await settle();
    expect(state.quits).toBe(0);
    expect(close()).toBe(true);
    expect(state.asked).toBe(2);
  });

  it('does not trap the user if the question cannot be shown', async () => {
    const { state, close } = setup([turn('lmstudio')]);
    close();
    state.fail();
    await settle();
    expect(state.quits).toBe(1);
  });

  it('names the chats and agents', () => {
    const one = closeWarningText([turn('antigravity')]);
    expect(one.message).toBe('A chat is still working');
    expect(one.detail).toContain('Fix menu (Antigravity CLI)');
    const many = closeWarningText([...Array(7)].map((_, i) => turn('lmstudio', `c${i}`)));
    expect(many.message).toBe('7 chats are still working');
    expect(many.detail).toContain('and 2 more');
  });
});
