import { describe, expect, it } from 'vitest';
import { activityStartedAt, liveViewFromState, silentMinutes } from '../src/utils/live-state';

describe('live state restore', () => {
  it('clears everything for a chat that is not running (no stale "Loading model")', () => {
    for (const live of [null, undefined, { running: false }]) {
      const view = liveViewFromState(live, 5000);
      expect(view).toMatchObject({ running: false, loadingModel: null, activeTools: [], streamingText: '', turnStartedAt: 5000 });
    }
  });

  it('keeps the real start times of the turn and the model load', () => {
    const view = liveViewFromState(
      {
        running: true,
        serverNow: 100_000,
        startedAt: 40_000,
        phase: 'loading_model',
        loadingModel: { modelId: 'm', modelName: 'Model', reason: 'not_loaded', startedAt: 41_000 },
      },
      100_000
    );
    expect(view).toMatchObject({ running: true, phase: 'thinking', turnStartedAt: 40_000 });
    expect(view.loadingModel).toEqual({ name: 'Model', reason: 'not_loaded', startedAt: 41_000 });
    expect(activityStartedAt(view)).toBe(41_000);
  });

  it('shifts daemon times onto this window\'s clock (phone remote)', () => {
    // This clock runs 7 s ahead of the daemon's
    const view = liveViewFromState(
      {
        running: true,
        serverNow: 100_000,
        startedAt: 90_000,
        phase: 'tool',
        activeTools: [{ toolCall: { id: 't', name: 'read_file', arguments: {} }, startedAt: 95_000 }],
      },
      107_000
    );
    expect(view.turnStartedAt).toBe(97_000);
    expect(view.activeTools[0].startedAt).toBe(102_000);
    expect(view.phase).toBe('tool');
    expect(activityStartedAt(view)).toBe(97_000);
  });

  it('restores the streamed text, reasoning and token count', () => {
    const view = liveViewFromState(
      { running: true, startedAt: 1, phase: 'responding', streamingText: 'Hello', streamingThinking: 'hmm', outputTokens: 12 },
      10
    );
    expect(view).toMatchObject({ phase: 'responding', streamingText: 'Hello', streamingThinking: 'hmm', outputTokens: 12 });
  });
});

describe('silence notice', () => {
  const min = 60_000;
  const turn = { now: 100 * min, lastOutputAt: 100 * min, keepWaitingAt: 0, toolRunning: false, loadingModel: false };

  it('appears after 3 minutes without output, and after 10 while a tool runs', () => {
    expect(silentMinutes({ ...turn, lastOutputAt: 97 * min + 1 })).toBeNull();
    expect(silentMinutes({ ...turn, lastOutputAt: 97 * min })).toBe(3);
    expect(silentMinutes({ ...turn, lastOutputAt: 95 * min, toolRunning: true })).toBeNull();
    expect(silentMinutes({ ...turn, lastOutputAt: 90 * min, toolRunning: true })).toBe(10);
  });

  it('stays away while a model loads, and for another period after Keep waiting', () => {
    expect(silentMinutes({ ...turn, lastOutputAt: 0, loadingModel: true })).toBeNull();
    expect(silentMinutes({ ...turn, lastOutputAt: 90 * min, keepWaitingAt: 98 * min })).toBeNull();
    expect(silentMinutes({ ...turn, lastOutputAt: 90 * min, keepWaitingAt: 97 * min })).toBe(10);
  });

  it('survives a chat switch: the daemon sends when the agent last said something', () => {
    const live = { running: true, serverNow: 50 * min, startedAt: 40 * min, lastOutputAt: 45 * min };
    expect(liveViewFromState(live, 60 * min).lastOutputAt).toBe(55 * min);
  });
});
