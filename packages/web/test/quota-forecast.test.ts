import { describe, expect, it } from 'vitest';
import type { Forecast, ForecastLimit, ForecastQuotaWindow, JobChain } from '../src/types';
import { attentionCards, formatClock } from '../src/utils/dashboard';
import {
  adjustedFinish,
  agentRisk,
  limitSentence,
  limitWarnings,
  projectionLabel,
  projectionSegments,
  warningActions,
} from '../src/utils/quota-forecast';

const NOW = new Date(2026, 0, 5, 12, 0).getTime();
const AT = NOW + 10 * 60_000;

const limit = (over: Partial<ForecastLimit> = {}): ForecastLimit => ({
  backend: 'claude-code',
  group: 'Claude',
  label: '5-hour limit',
  workId: 'job:c:j3',
  kind: 'chain_job',
  title: 'Build',
  chainId: 'c',
  chainTitle: 'Feature',
  jobNumber: 3,
  sessionId: null,
  at: { earliest: AT, latest: AT },
  likely: true,
  action: 'moves',
  toBackend: 'antigravity',
  resumeAt: null,
  assumedReset: false,
  confidence: 'medium',
  ...over,
});

const quotaWindow = (over: Partial<ForecastQuotaWindow> = {}): ForecastQuotaWindow => ({
  backend: 'claude-code',
  group: 'Claude',
  label: '5-hour limit',
  usedPercent: 40,
  resetsAt: null,
  projected: { median: 62, p80: 75 },
  risk: 'safe',
  samples: 8,
  neededSamples: 5,
  confidence: 'medium',
  stale: false,
  assumedReset: false,
  ...over,
});

describe('quota wording', () => {
  it('says when the limit is likely and what happens then', () => {
    expect(limitSentence(limit(), NOW)).toBe(
      `Claude 5-hour limit likely during Job 3 (~${formatClock(AT, NOW)}); moves to Antigravity.`
    );
    expect(limitSentence(limit({ likely: false, action: 'blocked', jobNumber: null, chainId: null }), NOW)).toBe(
      `Claude 5-hour limit possible during “Build” (~${formatClock(AT, NOW)}); it would be blocked.`
    );
    expect(limitSentence(limit({ at: { earliest: NOW, latest: NOW }, action: 'skipped' }), NOW)).toBe(
      'Claude 5-hour limit is already reached for Job 3; the scheduled run is skipped.'
    );
  });

  it('shows the projected segment, a range and how sure it is', () => {
    expect(projectionSegments(quotaWindow(), 40)).toEqual({ median: 22, p80: 13 });
    expect(projectionSegments(quotaWindow({ projected: null }), 40)).toBeNull();
    expect(projectionLabel(quotaWindow())).toBe('With planned work: 62–75% · safe · medium confidence');
    expect(projectionLabel(quotaWindow({ projected: null, risk: 'unknown', samples: 2, stale: true }))).toBe(
      'learning (2/5) · usage data is old'
    );
    expect(agentRisk([quotaWindow(), quotaWindow({ risk: 'likely' })], 'claude-code')).toBe('likely');
    expect(agentRisk([quotaWindow()], 'claude-code')).toBeNull();
  });

  it('warns once per chain and window, with the toggles still off', () => {
    const possible = limit({ likely: false, at: { earliest: NOW, latest: NOW }, workId: 'job:c:j2' });
    expect(limitWarnings([possible, limit(), limit({ label: 'Weekly limit' })]).map((l) => [l.label, l.likely])).toEqual([
      ['5-hour limit', true],
      ['Weekly limit', true],
    ]);
    const chain = { id: 'c', status: 'running', allowAgentFallback: false, autoResume: true } as JobChain;
    expect(warningActions(chain, limit())).toEqual(['fallback']);
    expect(warningActions({ ...chain, allowAgentFallback: true, autoResume: false }, limit())).toEqual(['autoResume']);
    expect(warningActions(null, limit())).toEqual([]);
  });

  it('gives the adjusted finish time of the warned chain', () => {
    const end = { earliest: NOW + 3_600_000, latest: NOW + 3_600_000 };
    const forecast = { items: [{ id: 'job:c:j3', chainId: 'c', endAt: end }], blocked: [] } as unknown as Forecast;
    expect(adjustedFinish(forecast, limit(), NOW)).toBe(`Chain finishes ${formatClock(end.earliest, NOW)} (in 1h).`);
    const stuck = { items: [], blocked: [{ id: 'job:c:j3', chainId: 'c' }] } as unknown as Forecast;
    expect(adjustedFinish(stuck, limit(), NOW)).toBe('Does not finish on its own.');
  });

  it('leaves predicted limits out of the attention cards', () => {
    const blocked = [{ id: 'a', reason: 'limit', title: 'A' }] as unknown as Forecast['blocked'];
    expect(attentionCards([], [], blocked)).toEqual([]);
  });
});
