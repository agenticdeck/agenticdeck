import type { SubagentRun, ToolCall, TurnLiveState } from '../types';

export type LivePhase = 'thinking' | 'responding' | 'tool';

export interface ModelLoadingView {
  name: string;
  reason: 'not_loaded' | 'switching';
  /** When the load began, on this window's clock. */
  startedAt: number;
}

/** What the live activity bar and streaming area show for the open chat. */
export interface LiveView {
  running: boolean;
  turnStartedAt: number;
  /** Last sign of life from the agent. */
  lastOutputAt: number;
  phase: LivePhase;
  loadingModel: ModelLoadingView | null;
  activeTools: Array<{ toolCall: ToolCall; startedAt: number; subagent?: SubagentRun }>;
  streamingText: string;
  streamingThinking: string;
  outputTokens: number;
}

/**
 * Turns the daemon's snapshot of a chat's turn into the UI's live state, keeping the real
 * start times (shifted onto this window's clock) so counters keep counting after a chat switch.
 * A chat that isn't running gets a cleared view (no stale "Loading model").
 */
export function liveViewFromState(live: TurnLiveState | null | undefined, now = Date.now()): LiveView {
  if (!live?.running) {
    return {
      running: false,
      turnStartedAt: now,
      lastOutputAt: now,
      phase: 'thinking',
      loadingModel: null,
      activeTools: [],
      streamingText: '',
      streamingThinking: '',
      outputTokens: 0,
    };
  }
  const skew = typeof live.serverNow === 'number' ? now - live.serverNow : 0;
  const local = (t: number | undefined) => Math.min(now, (t ?? now) + skew);
  return {
    running: true,
    turnStartedAt: local(live.startedAt),
    lastOutputAt: local(live.lastOutputAt),
    phase: live.phase === 'loading_model' || !live.phase ? 'thinking' : live.phase,
    loadingModel: live.loadingModel
      ? { name: live.loadingModel.modelName, reason: live.loadingModel.reason, startedAt: local(live.loadingModel.startedAt) }
      : null,
    activeTools: (live.activeTools ?? []).map((t) => ({ ...t, startedAt: local(t.startedAt) })),
    streamingText: live.streamingText ?? '',
    streamingThinking: live.streamingThinking ?? '',
    outputTokens: live.outputTokens ?? 0,
  };
}

/** The activity bar counts from the model load while one runs, otherwise from the start of the turn. */
export function activityStartedAt(view: Pick<LiveView, 'turnStartedAt' | 'loadingModel'>): number {
  return view.loadingModel?.startedAt ?? view.turnStartedAt;
}

/** Silence before the "No output for N min" notice; tools such as builds and tests get longer. */
export const SILENCE_NOTICE_MS = 3 * 60_000;
export const SILENCE_NOTICE_TOOL_MS = 10 * 60_000;

/**
 * Minutes without output to show in the notice, or null while nothing looks wrong. "Keep waiting"
 * (`keepWaitingAt`) hides it for another full period. Loading a model has its own progress line.
 */
export function silentMinutes(turn: {
  now: number;
  lastOutputAt: number;
  keepWaitingAt: number;
  toolRunning: boolean;
  loadingModel: boolean;
}): number | null {
  if (turn.loadingModel) return null;
  const limit = turn.toolRunning ? SILENCE_NOTICE_TOOL_MS : SILENCE_NOTICE_MS;
  if (turn.now - Math.max(turn.lastOutputAt, turn.keepWaitingAt) < limit) return null;
  return Math.floor((turn.now - turn.lastOutputAt) / 60_000);
}
