import type { AgentEvent, LLMTimings, TurnUsage } from '../types/index.js';

/**
 * Collects a turn's token counts and reports them once, as a `turn_usage` event sent just
 * before the turn's final `turn_complete` / `turn_error`. Every backend wraps its `onEvent`
 * with this, so usage is reported however the turn ends (done, stopped, failed).
 */
export class TurnUsageTracker {
  private input = 0;
  private output = 0;
  private cached = 0;
  /** Highest live output count seen; used only when the agent reported no output total. */
  private streamed = 0;
  private cost: number | undefined;
  private estimated = false;
  private reported = false;
  /** Summed over the turn's model calls, so speeds are weighted by time. */
  private timed: Required<LLMTimings> = {
    promptTokens: 0,
    promptMs: 0,
    predictedTokens: 0,
    predictedMs: 0,
    draftTokens: 0,
    draftAcceptedTokens: 0,
  };

  /** Adds one model call's (or one CLI result's) counts. */
  add(part: {
    inputTokens?: number;
    outputTokens?: number;
    cachedInputTokens?: number;
    costUsd?: number;
    estimated?: boolean;
    timings?: LLMTimings;
  }): void {
    for (const key of Object.keys(this.timed) as (keyof LLMTimings)[]) {
      this.timed[key] += finite(part.timings?.[key]);
    }
    this.input += finite(part.inputTokens);
    this.output += finite(part.outputTokens);
    this.cached += finite(part.cachedInputTokens);
    if (typeof part.costUsd === 'number' && Number.isFinite(part.costUsd)) {
      this.cost = (this.cost ?? 0) + part.costUsd;
    }
    if (part.estimated) this.estimated = true;
  }

  /** Records a live (running total) output count, the fallback for turns without a reported total. */
  noteStreamedOutput(n: number): void {
    if (Number.isFinite(n) && n > this.streamed) this.streamed = n;
  }

  snapshot(): TurnUsage | null {
    const output = this.output > 0 ? this.output : this.streamed;
    if (this.input === 0 && output === 0 && this.cost === undefined) return null;
    const usage: TurnUsage = { inputTokens: this.input, outputTokens: output };
    if (this.cached > 0) usage.cachedInputTokens = this.cached;
    if (this.cost !== undefined) usage.costUsd = this.cost;
    if (this.estimated) usage.estimated = true;
    const t = this.timed;
    if (t.promptMs > 0) usage.promptTokensPerSecond = (t.promptTokens / t.promptMs) * 1000;
    if (t.predictedMs > 0) usage.outputTokensPerSecond = (t.predictedTokens / t.predictedMs) * 1000;
    if (t.draftTokens > 0) usage.draftAcceptance = t.draftAcceptedTokens / t.draftTokens;
    return usage;
  }

  /** Wraps `onEvent` so a `turn_usage` event goes out before the turn's first final event. */
  wrap(onEvent: (event: AgentEvent) => void): (event: AgentEvent) => void {
    return (event) => {
      // Live output counts cover turns that end before the agent's own totals (stopped turns, `agy`)
      if (event.type === 'stream_progress' && typeof event.outputTokens === 'number') {
        this.noteStreamedOutput(event.outputTokens);
      }
      if (!this.reported && (event.type === 'turn_complete' || event.type === 'turn_error')) {
        this.reported = true;
        const usage = this.snapshot();
        if (usage) onEvent({ type: 'turn_usage', sessionId: event.sessionId, turnId: event.turnId, usage });
      }
      onEvent(event);
    };
  }
}

function finite(n: number | undefined): number {
  return typeof n === 'number' && Number.isFinite(n) && n > 0 ? n : 0;
}

/** Reads token counts and cost from a Claude Code stream-json `result` event. */
export function usageFromClaudeResult(evt: Record<string, unknown>): {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  costUsd?: number;
} | null {
  const u = (evt.usage ?? null) as Record<string, unknown> | null;
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  const cost = typeof evt.total_cost_usd === 'number' ? evt.total_cost_usd : undefined;
  if (!u && cost === undefined) return null;
  const cacheRead = num(u?.cache_read_input_tokens);
  const cacheWrite = num(u?.cache_creation_input_tokens);
  return {
    inputTokens: num(u?.input_tokens) + cacheRead + cacheWrite,
    outputTokens: num(u?.output_tokens),
    cachedInputTokens: cacheRead,
    costUsd: cost,
  };
}
