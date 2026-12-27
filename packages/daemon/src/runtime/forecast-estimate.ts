import type { ForecastConfidence, ForecastDuration, SessionBackend, ThinkingMode } from '@local-code/core';
import type { RunSample } from './run-samples.js';

/** Pure duration estimates for the forecast, from past run samples. */

/** Samples a level needs before it is trusted over the next, broader one. */
export const MIN_SAMPLES = 3;
/** Only the newest samples of a level count, so the estimate follows the current way of working. */
export const RECENT_SAMPLES = 50;
const MIN_DURATION_MS = 1_000;
const MAX_DURATION_MS = 24 * 60 * 60_000;
/** Least time a running turn is shown to have left. */
export const MIN_REMAINING_MS = 60_000;

export const DEFAULT_DURATIONS: Record<SessionBackend, ForecastDuration> = {
  lmstudio: { medianMs: 8 * 60_000, p80Ms: 20 * 60_000 },
  'claude-code': { medianMs: 5 * 60_000, p80Ms: 12 * 60_000 },
  antigravity: { medianMs: 5 * 60_000, p80Ms: 12 * 60_000 },
  codex: { medianMs: 5 * 60_000, p80Ms: 12 * 60_000 },
};

export interface EstimateTarget {
  backend: SessionBackend;
  model: string | null;
  thinkingMode: ThinkingMode;
}

export interface DurationEstimate extends ForecastDuration {
  sampleCount: number;
  /** Which samples it comes from: backend+model+effort, backend+model, backend, or none. */
  level: 'exact' | 'model' | 'backend' | 'default';
  confidence: ForecastConfidence;
}

/** Working time of a sample, or null when it says nothing about how long a run takes. */
export function sampleDuration(s: RunSample): number | null {
  if (s.outcome !== 'completed') return null;
  const ms = s.endedAt - s.startedAt - s.waitedMs;
  return ms >= MIN_DURATION_MS && ms <= MAX_DURATION_MS ? ms : null;
}

/** Linear-interpolated percentile (`p` 0..1) of sorted values. */
export function percentile(sorted: number[], p: number): number {
  const at = (sorted.length - 1) * p;
  const low = Math.floor(at);
  const high = Math.ceil(at);
  return sorted[low]! + (sorted[high]! - sorted[low]!) * (at - low);
}

function confidenceOf(level: DurationEstimate['level'], count: number): ForecastConfidence {
  if (level === 'default') return 'none';
  if (level === 'backend') return count >= 10 ? 'medium' : 'low';
  return count >= 10 ? 'high' : count >= 5 ? 'medium' : 'low';
}

/** `samples` newest first (as `listRunSamples` returns them). */
export function estimateDuration(samples: RunSample[], target: EstimateTarget): DurationEstimate {
  const model = target.model ?? '';
  const usable = samples.filter((s) => s.backend === target.backend && sampleDuration(s) !== null);
  const levels = [
    ['exact', usable.filter((s) => s.model === model && s.thinkingMode === target.thinkingMode)],
    ['model', usable.filter((s) => s.model === model)],
    ['backend', usable],
  ] as const;
  for (const [level, matching] of levels) {
    if (matching.length < MIN_SAMPLES) continue;
    const durations = matching
      .slice(0, RECENT_SAMPLES)
      .map((s) => sampleDuration(s)!)
      .sort((a, b) => a - b);
    return {
      medianMs: Math.round(percentile(durations, 0.5)),
      p80Ms: Math.round(percentile(durations, 0.8)),
      sampleCount: durations.length,
      level,
      confidence: confidenceOf(level, durations.length),
    };
  }
  return { ...DEFAULT_DURATIONS[target.backend], sampleCount: 0, level: 'default', confidence: 'none' };
}

/** What a run that has worked for `elapsedMs` still has to do. Never zero, also past its estimate. */
export function remainingDuration(estimate: ForecastDuration, elapsedMs: number): ForecastDuration {
  const floor = Math.max(MIN_REMAINING_MS, Math.round(elapsedMs * 0.1));
  const pastMedian = elapsedMs >= estimate.medianMs;
  // Past the median it is one of the slower runs: aim between now and P80
  const medianMs = Math.max(floor, pastMedian ? Math.round((estimate.p80Ms - elapsedMs) / 2) : estimate.medianMs - elapsedMs);
  const p80Ms = Math.max(medianMs, estimate.p80Ms - elapsedMs, pastMedian ? floor * 2 : 0);
  return { medianMs, p80Ms };
}
