import { describe, expect, it } from 'vitest';
import type { AgentEvent } from '@local-code/core';
import { flashOnAgentEvents, type AlertWindow } from '../src/taskbar-alert';

function setup(state: { focused?: boolean; destroyed?: boolean; noWindow?: boolean } = {}) {
  const flashes: boolean[] = [];
  let emit: (e: AgentEvent) => void = () => {};
  const win: AlertWindow = {
    isDestroyed: () => state.destroyed ?? false,
    isFocused: () => state.focused ?? false,
    flashFrame: (f) => void flashes.push(f),
  };
  flashOnAgentEvents(
    { subscribe: (l) => ((emit = l), () => {}) },
    () => (state.noWindow ? null : win)
  );
  return { flashes, emit: (e: object) => emit({ sessionId: 's', turnId: 't', ...e } as AgentEvent) };
}

describe('Taskbar alert', () => {
  it('flashes when a turn finishes, fails, waits for approval or overlaps another chat', () => {
    for (const e of [
      { type: 'turn_complete', status: 'completed' },
      { type: 'turn_complete', status: 'max_steps' },
      { type: 'turn_error', error: 'x' },
      { type: 'tool_approval_required' },
      { type: 'turn_file_conflict', path: 'a.txt', folder: '/r', otherSessionId: 'o', otherTurnId: 'ot' },
    ]) {
      const t = setup();
      t.emit(e);
      expect(t.flashes, JSON.stringify(e)).toEqual([true]);
    }
  });

  it('stays quiet for progress events and turns the user stopped', () => {
    const t = setup();
    t.emit({ type: 'turn_start' });
    t.emit({ type: 'thinking_delta', delta: 'x' });
    t.emit({ type: 'turn_complete', status: 'aborted' });
    expect(t.flashes).toEqual([]);
  });

  it('does nothing while the window is focused, closed or missing', () => {
    for (const state of [{ focused: true }, { destroyed: true }, { noWindow: true }]) {
      const t = setup(state);
      t.emit({ type: 'turn_complete', status: 'completed' });
      expect(t.flashes).toEqual([]);
    }
  });

  it('flashes for tool approvals even when the window is already focused, and clears once resolved', () => {
    const t = setup({ focused: true });
    t.emit({ sessionId: 'a', type: 'tool_approval_required', request: { approvalId: 'apr_1' } });
    t.emit({ sessionId: 'b', type: 'tool_approval_required', request: { approvalId: 'apr_2' } });
    expect(t.flashes).toEqual([true, true]);

    // Resolving one leaves the other pending: don't stop flashing yet
    t.emit({ sessionId: 'a', type: 'tool_approval_resolved', approvalId: 'apr_1' });
    expect(t.flashes).toEqual([true, true]);

    // Resolving the last pending approval clears the focused flash
    t.emit({ sessionId: 'b', type: 'tool_approval_resolved', approvalId: 'apr_2' });
    expect(t.flashes).toEqual([true, true, false]);
  });

  it('clears a focused approval flash when the waiting turn is stopped, and ignores destroyed/missing windows', () => {
    const t = setup({ focused: true });
    t.emit({ sessionId: 'a', type: 'tool_approval_required', request: { approvalId: 'apr_1' } });
    t.emit({ sessionId: 'a', type: 'turn_complete', status: 'aborted' });
    expect(t.flashes).toEqual([true, false]);

    for (const state of [{ destroyed: true }, { noWindow: true }]) {
      const closed = setup(state);
      closed.emit({ type: 'tool_approval_required', request: { approvalId: 'apr_x' } });
      expect(closed.flashes).toEqual([]);
    }
  });
});

describe('Taskbar alert with job chains', () => {
  function chainSetup(jobChats: string[] = ['job']) {
    const flashes: boolean[] = [];
    let emit: (e: AgentEvent) => void = () => {};
    let emitChain: (e: { chain: { id: string; status: string; pauseReason?: string | null } }) => void = () => {};
    const win: AlertWindow = { isDestroyed: () => false, isFocused: () => false, flashFrame: (f) => void flashes.push(f) };
    flashOnAgentEvents(
      {
        subscribe: (l) => ((emit = l), () => {}),
        chains: {
          subscribe: (l) => ((emitChain = l), () => {}),
          isRunningJobChat: (id) => jobChats.includes(id),
        },
      },
      () => win
    );
    return {
      flashes,
      emit: (e: object) => emit({ sessionId: 'job', turnId: 't', ...e } as AgentEvent),
      chain: (status: string, pauseReason: string | null = null) => emitChain({ chain: { id: 'c', status, pauseReason } }),
    };
  }

  it("doesn't flash when a job's turn ends, but still does for approvals and other chats", () => {
    const t = chainSetup();
    t.emit({ type: 'turn_complete', status: 'completed' });
    t.emit({ type: 'turn_error', error: 'x' });
    expect(t.flashes).toEqual([]);
    t.emit({ type: 'tool_approval_required' });
    t.emit({ sessionId: 'other', type: 'turn_complete', status: 'completed' });
    expect(t.flashes).toEqual([true, true]);
  });

  it('flashes once when the chain finishes or pauses on its own', () => {
    for (const reason of ['error', 'blocked', 'usage_limit', 'missing_marker', 'push_conflict', 'step_limit']) {
      const t = chainSetup();
      t.chain('running');
      t.chain('paused', reason);
      t.chain('paused', reason);
      expect(t.flashes, reason).toEqual([true]);
    }
    const t = chainSetup();
    t.chain('running');
    t.chain('running');
    expect(t.flashes).toEqual([]);
    t.chain('done');
    expect(t.flashes).toEqual([true]);
  });

  it('stays quiet when the user paused, stopped or cancelled the chain, or for a first-seen status', () => {
    for (const [status, reason] of [['paused', 'user'], ['paused', 'stopped'], ['cancelled', null]] as const) {
      const t = chainSetup();
      t.chain('running');
      t.chain(status, reason);
      expect(t.flashes, `${status} ${reason}`).toEqual([]);
    }
    const t = chainSetup();
    t.chain('paused', 'error');
    expect(t.flashes).toEqual([]);
  });
});

it('ignores a deleted job chain', () => {
  let onChain: (event: { chainId?: string }) => void = () => {};
  const off = flashOnAgentEvents(
    {
      subscribe: () => () => {},
      chains: {
        subscribe: (listener) => {
          onChain = listener;
          return () => {};
        },
        isRunningJobChat: () => false,
      },
    },
    () => null
  );
  expect(() => onChain({ chainId: 'chain_1' })).not.toThrow();
  off();
});
