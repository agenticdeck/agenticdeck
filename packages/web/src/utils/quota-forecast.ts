/** Pure wording and layout of the predicted quota use (Activity and Dashboard tabs). */
import type { Forecast, ForecastLimit, ForecastQuotaWindow, ForecastRisk, JobChain, SessionBackend, UsageWindow } from '../types';
import { formatClock, formatFinish } from './dashboard';
import { AGENT_LABELS } from './job-chains';

export const OUTSIDE_USAGE_NOTE = 'Usage outside AgenticDeck can change the result.';

export const RISK_LABELS: Record<ForecastRisk, string> = {
  safe: 'safe',
  tight: 'tight',
  likely: 'likely to hit the limit',
  unknown: 'not enough data',
};

export const RISK_LEVELS: Record<ForecastRisk, 'ok' | 'warn' | 'danger' | 'unknown'> = {
  safe: 'ok',
  tight: 'warn',
  likely: 'danger',
  unknown: 'unknown',
};

export function quotaWindowOf(
  windows: ForecastQuotaWindow[],
  backend: SessionBackend,
  w: Pick<UsageWindow, 'group' | 'label'>
): ForecastQuotaWindow | null {
  return windows.find((q) => q.backend === backend && q.group === w.group && q.label === w.label) ?? null;
}

/** Widths (%) of the projected bar segments after the used part: median, then up to P80. */
export function projectionSegments(q: ForecastQuotaWindow | null, usedPercent: number) {
  if (!q?.projected) return null;
  const median = Math.max(0, Math.min(100, q.projected.median) - usedPercent);
  const p80 = Math.max(0, Math.min(100, q.projected.p80) - usedPercent - median);
  return median + p80 > 0 ? { median, p80 } : null;
}

/** "With planned work: 62–75% · tight · medium confidence", or how far it is from predicting. */
export function projectionLabel(q: ForecastQuotaWindow): string {
  const parts: string[] = [];
  if (!q.projected) {
    if (q.risk === 'likely') parts.push(RISK_LABELS.likely);
    parts.push(`learning (${q.samples}/${q.neededSamples})`);
  } else {
    const { median, p80 } = q.projected;
    parts.push(`With planned work: ${median === p80 ? `${median}%` : `${median}–${p80}%`}`);
    parts.push(RISK_LABELS[q.risk]);
    parts.push(`${q.confidence} confidence`);
  }
  if (q.stale) parts.push('usage data is old');
  if (q.assumedReset) parts.push('assumes a new window starts at the next use');
  return parts.join(' · ');
}

/** "Claude 5-hour limit", "Antigravity Gemini models weekly limit". */
export function limitName(l: Pick<ForecastLimit, 'backend' | 'group' | 'label'>): string {
  const agent = AGENT_LABELS[l.backend];
  const group = agent.startsWith(l.group) ? l.group : l.group ? `${agent} ${l.group}` : agent;
  return `${group} ${l.label.toLowerCase()}`.trim();
}

/** "Claude 5-hour limit likely during Job 3 (~12:10); moves to Antigravity." */
export function limitSentence(l: ForecastLimit, now = Date.now()): string {
  const where = l.jobNumber ? `Job ${l.jobNumber}` : `“${l.title}”`;
  const chance = l.likely ? 'likely' : 'possible';
  const when =
    l.at.earliest - now < 60_000
      ? `${limitName(l)} is already reached for ${where}`
      : `${limitName(l)} ${chance} during ${where} (~${formatClock(l.at.earliest, now)})`;
  const then = {
    moves: `moves to ${l.toBackend ? AGENT_LABELS[l.toBackend] : 'another agent'}`,
    waits: l.resumeAt ? `waits for the reset (~${formatClock(l.resumeAt, now)})` : 'waits for the reset',
    blocked: l.chainId ? 'the chain stops there' : 'it would be blocked',
    skipped: 'the scheduled run is skipped',
  }[l.action];
  return `${when}; ${then}.`;
}

/** One warning per chain (or lone piece of work) and window: the first likely one, else the first. */
export function limitWarnings(limits: ForecastLimit[]): ForecastLimit[] {
  const out = new Map<string, ForecastLimit>();
  for (const l of limits) {
    const key = [l.chainId ?? l.workId, l.backend, l.group, l.label].join('\u0000');
    const known = out.get(key);
    if (!known || (l.likely && !known.likely)) out.set(key, l);
  }
  return [...out.values()].sort((a, b) => a.at.earliest - b.at.earliest);
}

/** When the warned work now finishes, waits and agent moves included. */
export function adjustedFinish(forecast: Forecast, l: ForecastLimit, now = Date.now()): string | null {
  const own = (i: { id: string; chainId: string | null }) => (l.chainId ? i.chainId === l.chainId : i.id === l.workId);
  if (forecast.blocked.some(own)) return 'Does not finish on its own.';
  const ends = forecast.items.filter(own).map((i) => i.endAt);
  if (ends.length === 0) return null;
  const range = { earliest: Math.max(...ends.map((e) => e.earliest)), latest: Math.max(...ends.map((e) => e.latest)) };
  const { relative, clock } = formatFinish(range, now);
  return `${l.chainId ? 'Chain finishes' : 'Finishes'} ${clock} (${relative}).`;
}

/** The chain's toggles that would help with this warning. */
export function warningActions(chain: JobChain | null, l: ForecastLimit): Array<'fallback' | 'autoResume'> {
  if (!chain || chain.status === 'done' || chain.status === 'cancelled' || l.action === 'skipped') return [];
  return [
    ...(chain.allowAgentFallback ? [] : (['fallback'] as const)),
    ...(chain.autoResume ? [] : (['autoResume'] as const)),
  ];
}

/** The worst predicted risk of an agent's windows, when it needs a word. */
export function agentRisk(windows: ForecastQuotaWindow[], backend: SessionBackend): 'tight' | 'likely' | null {
  const own = windows.filter((w) => w.backend === backend);
  if (own.some((w) => w.risk === 'likely')) return 'likely';
  return own.some((w) => w.risk === 'tight') ? 'tight' : null;
}
