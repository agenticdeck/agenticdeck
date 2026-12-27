import type { ForecastPercent, ForecastRisk, SessionBackend, UsageWindow } from '@local-code/core';
import { RECENT_SAMPLES, percentile } from './forecast-estimate.js';
import type { RunSample } from './run-samples.js';

/**
 * Pure quota side of the forecast: what one run costs in each plan window, and the windows as the
 * scheduler walks through time.
 */

/** Usable past runs of an agent and model before its use of a window is predicted. */
export const MIN_QUOTA_SAMPLES = 5;
/** Usage numbers older than this may miss use from elsewhere. */
export const USAGE_STALE_MS = 15 * 60_000;
/** Floating point slack around 100%. */
const EPSILON = 1e-6;
const HOUR = 60 * 60_000;

export interface PlanCost {
  /** Percentage points one run adds to the window. */
  median: number;
  p80: number;
  /** Usable samples behind it; below `MIN_QUOTA_SAMPLES` the costs are 0. */
  samples: number;
}

/** Window key → cost, for every window the agent and model use. */
export type PlanCosts = Record<string, PlanCost>;

export const windowKey = (w: { group: string; label: string }) => `${w.group}\u0000${w.label}`;

/** How long a window lasts, read from its label; null when unknown. */
export function windowLengthMs(label: string): number | null {
  if (/week/i.test(label)) return 7 * 24 * HOUR;
  if (/five[\s-]?hour/i.test(label)) return 5 * HOUR;
  const m = /(\d+)[\s-]?(minute|hour|day)/i.exec(label);
  if (m) return Number(m[1]) * { minute: 60_000, hour: HOUR, day: 24 * HOUR }[m[2]!.toLowerCase() as 'minute' | 'hour' | 'day'];
  if (/daily/i.test(label)) return 24 * HOUR;
  if (/month/i.test(label)) return 30 * 24 * HOUR;
  return null;
}

/**
 * Median and P80 percentage points one run of `backend` + `model` adds to each of `windows`, from
 * completed runs with a usable quota delta. Window groups the model never moved (another model
 * family's quota) are left out.
 */
export function estimateQuotaCosts(
  samples: RunSample[],
  backend: SessionBackend,
  model: string | null,
  windows: UsageWindow[]
): PlanCosts {
  const own = samples.filter((s) => s.backend === backend && s.model === (model ?? '') && s.outcome === 'completed');
  const deltas = new Map<string, number[]>();
  const consumed = new Set<string>();
  /** `samples` newest first: only the newest of each window count. */
  for (const s of own) {
    for (const q of s.quota) {
      if (q.unusable !== null || q.before === null || q.after === null) continue;
      const list = deltas.get(windowKey(q)) ?? [];
      if (list.length >= RECENT_SAMPLES) continue;
      const delta = Math.max(0, q.after - q.before);
      if (delta > 0) consumed.add(q.group);
      list.push(delta);
      deltas.set(windowKey(q), list);
    }
  }

  const costs: PlanCosts = {};
  for (const w of windows) {
    if (consumed.size > 0 && !consumed.has(w.group)) continue;
    const list = (deltas.get(windowKey(w)) ?? []).sort((a, b) => a - b);
    const learned = list.length >= MIN_QUOTA_SAMPLES;
    costs[windowKey(w)] = {
      median: learned ? percentile(list, 0.5) : 0,
      p80: learned ? percentile(list, 0.8) : 0,
      samples: list.length,
    };
  }
  return costs;
}

export function riskOf(median: number, p80: number): ForecastRisk {
  if (median >= 100 - EPSILON) return 'likely';
  return p80 >= 80 - EPSILON ? 'tight' : 'safe';
}

interface WindowState {
  backend: SessionBackend;
  key: string;
  window: UsageWindow;
  used: number;
  resetsAt: number | null;
  status: string | undefined;
  lengthMs: number | null;
  /** A new window starts at the next use. */
  openOnUse: boolean;
  /** Its reset time was made up. */
  assumed: boolean;
  /** A reset happened during the walk: `current` is frozen. */
  wasReset: boolean;
  current: number;
  peak: number;
  /** Fewest samples among the work that used it; null when none did. */
  samples: number | null;
}

export interface PlanWindowResult {
  backend: SessionBackend;
  key: string;
  window: UsageWindow;
  /** % at the end of the current window instance. */
  current: ForecastPercent['median'];
  /** Highest % any instance reaches. */
  peak: number;
  samples: number;
  assumedReset: boolean;
}

export interface FullWindow {
  group: string;
  label: string;
  resetsAt: number | null;
}

/** The plan windows of every agent at the scheduler's current time. */
export class QuotaClock {
  private readonly states: WindowState[] = [];

  /** `windows` as of now: already past their reset means `reset: true`. */
  constructor(windows: Partial<Record<SessionBackend, UsageWindow[]>>) {
    for (const [backend, list] of Object.entries(windows) as Array<[SessionBackend, UsageWindow[]]>) {
      for (const w of list) {
        const at = !w.reset && w.resetsAt ? Date.parse(w.resetsAt) : NaN;
        const resetsAt = Number.isNaN(at) ? null : at;
        const used = /reject|exceed/i.test(w.status ?? '') ? 100 : (w.usedPercentExact ?? w.usedPercent);
        this.states.push({
          backend,
          key: windowKey(w),
          window: w,
          used,
          resetsAt,
          status: w.status,
          lengthMs: windowLengthMs(w.label),
          openOnUse: resetsAt === null && (w.reset === true || used <= 0),
          assumed: false,
          wasReset: false,
          current: used,
          peak: used,
          samples: null,
        });
      }
    }
  }

  private used(backend: SessionBackend, costs: PlanCosts | undefined): WindowState[] {
    return costs ? this.states.filter((s) => s.backend === backend && costs[s.key]) : [];
  }

  private open(state: WindowState, now: number): void {
    if (!state.openOnUse || state.lengthMs === null) return;
    state.openOnUse = false;
    state.resetsAt = now + state.lengthMs;
    state.assumed = true;
  }

  /** Work starts using the agent's windows. */
  start(backend: SessionBackend, costs: PlanCosts | undefined, now: number): void {
    for (const state of this.used(backend, costs)) {
      this.open(state, now);
      const { samples } = costs![state.key]!;
      state.samples = Math.min(state.samples ?? samples, samples);
    }
  }

  /** Adds `share` (0..1) of one run's cost. */
  add(backend: SessionBackend, costs: PlanCosts | undefined, pick: (c: PlanCost) => number, share: number): void {
    for (const state of this.used(backend, costs)) {
      state.used += pick(costs![state.key]!) * share;
      const value = Math.min(100, state.used);
      if (!state.wasReset) state.current = Math.max(state.current, value);
      state.peak = Math.max(state.peak, value);
    }
  }

  /** The agent's windows as usage data, for the daemon's own "is it full" rules. */
  view(backend: SessionBackend): UsageWindow[] {
    return this.states
      .filter((s) => s.backend === backend)
      .map((s) => ({
        group: s.window.group,
        label: s.window.label,
        usedPercent: s.used >= 100 - EPSILON ? 100 : s.used,
        resetsAt: s.resetsAt === null ? null : new Date(s.resetsAt).toISOString(),
        ...(s.status ? { status: s.status } : {}),
      }));
  }

  /** The full windows that stop work with these costs. */
  full(backend: SessionBackend, costs: PlanCosts | undefined): FullWindow[] {
    return this.used(backend, costs)
      .filter((s) => s.used >= 100 - EPSILON)
      .map((s) => ({ group: s.window.group, label: s.window.label, resetsAt: s.resetsAt }));
  }

  /** When the first window that isn't full yet fills up at these rates (% per ms, by backend and key). */
  nextFull(rates: Map<string, number>, now: number): number | null {
    let next: number | null = null;
    for (const s of this.states) {
      const rate = rates.get(`${s.backend}\u0000${s.key}`) ?? 0;
      if (rate <= 0 || s.used >= 100 - EPSILON) continue;
      const at = now + Math.max(1, Math.ceil((100 - s.used) / rate));
      next = next === null ? at : Math.min(next, at);
    }
    return next;
  }

  nextReset(now: number): number | null {
    const times = this.states.map((s) => s.resetsAt).filter((t): t is number => t !== null && t > now);
    return times.length ? Math.min(...times) : null;
  }

  /** Empties the windows whose reset time came; `inUse` ones start a new window at once. */
  reset(now: number, inUse: (backend: SessionBackend, key: string) => boolean): void {
    for (const s of this.states) {
      if (s.resetsAt === null || s.resetsAt > now) continue;
      s.used = 0;
      s.resetsAt = null;
      s.status = undefined;
      s.wasReset = true;
      s.openOnUse = true;
      if (inUse(s.backend, s.key)) this.open(s, now);
    }
  }

  /** The windows some work used. */
  results(): PlanWindowResult[] {
    return this.states
      .filter((s) => s.samples !== null)
      .map((s) => ({
        backend: s.backend,
        key: s.key,
        window: s.window,
        current: s.current,
        peak: s.peak,
        samples: s.samples!,
        assumedReset: s.assumed,
      }));
  }
}
