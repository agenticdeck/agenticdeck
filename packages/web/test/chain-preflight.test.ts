import { describe, expect, it } from 'vitest';
import type { Forecast, ForecastItem, ForecastLimit, ForecastQuotaWindow, SessionBackend } from '../src/types';
import { formatClock } from '../src/utils/dashboard';
import type { JobDraft } from '../src/utils/job-chains';
import { previewChainInputFrom, summarizeChainPreflight } from '../src/utils/chain-preflight';
import { OUTSIDE_USAGE_NOTE } from '../src/utils/quota-forecast';

const MIN = 60_000;
const HOUR = 60 * MIN;
const NOW = new Date(2026, 0, 5, 12, 0).getTime();

const draft = (number: number, over: Partial<JobDraft> = {}): JobDraft => ({
  key: `draft_${number - 1}`,
  selected: true,
  number,
  title: `Job ${number}`,
  prompt: `Do job ${number}`,
  afterNote: null,
  after: [],
  proposedModel: null,
  proposedEffort: null,
  backend: 'claude-code',
  modelId: null,
  claudeModel: 'opus',
  antigravityModel: null,
  codexModel: null,
  thinkingMode: 'default',
  approvalMode: 'auto-all',
  enabledMcpServers: [],
  ...over,
});

const item = (
  chainId: string,
  jobId: string,
  startMin: number,
  endMin: number,
  over: Partial<ForecastItem> = {}
): ForecastItem => ({
  id: `job:${chainId}:${jobId}`,
  kind: 'chain_job',
  title: jobId,
  state: 'planned',
  workspaceId: 'ws1',
  sessionId: null,
  chainId,
  jobId,
  scheduleId: null,
  laneId: '/repo',
  backend: 'claude-code',
  model: 'opus',
  startAt: { earliest: NOW + startMin * MIN, latest: NOW + startMin * MIN },
  endAt: { earliest: NOW + endMin * MIN, latest: NOW + endMin * MIN },
  remaining: { medianMs: (endMin - startMin) * MIN, p80Ms: (endMin - startMin) * MIN },
  sampleCount: 8,
  confidence: 'medium',
  ...over,
});

const windowOf = (backend: SessionBackend, over: Partial<ForecastQuotaWindow> = {}): ForecastQuotaWindow => ({
  backend,
  group: backend === 'claude-code' ? 'Claude' : backend === 'antigravity' ? 'Gemini' : 'Codex',
  label: '5-hour limit',
  usedPercent: 30,
  resetsAt: new Date(NOW + 3 * HOUR).toISOString(),
  projected: { median: 55, p80: 65 },
  risk: 'safe',
  samples: 8,
  neededSamples: 5,
  confidence: 'medium',
  stale: false,
  assumedReset: false,
  ...over,
});

const limitOf = (chainId: string, jobId: string, over: Partial<ForecastLimit> = {}): ForecastLimit => ({
  backend: 'claude-code',
  group: 'Claude',
  label: '5-hour limit',
  workId: `job:${chainId}:${jobId}`,
  kind: 'chain_job',
  title: 'Build',
  chainId,
  chainTitle: 'Feature',
  jobNumber: 2,
  sessionId: null,
  at: { earliest: NOW + 15 * MIN, latest: NOW + 15 * MIN },
  likely: true,
  action: 'blocked',
  toBackend: null,
  resumeAt: null,
  assumedReset: false,
  confidence: 'medium',
  ...over,
});

const baseForecast = (over: Partial<Forecast> = {}): Forecast => ({
  generatedAt: NOW,
  finish: null,
  confidence: 'medium',
  items: [],
  lanes: [],
  blocked: [],
  agents: [],
  quota: { windows: [], limits: [] },
  ...over,
});

describe('previewChainInputFrom', () => {
  it('omits prompt text and approval modes so unrelated edits do not churn preview payloads', () => {
    const base = {
      sourceSessionId: 's1',
      drafts: [draft(1, { prompt: 'first text', approvalMode: 'ask' }), draft(2, { after: [1] })],
      allowParallel: true,
      maxParallel: 3,
      autoResume: false,
      allowAgentFallback: false,
      fallbackAgents: [{ backend: 'antigravity' as const, model: null }],
      startAfter: [],
    };
    const a = previewChainInputFrom(base);
    const b = previewChainInputFrom({
      ...base,
      drafts: [draft(1, { prompt: 'completely edited prompt text', approvalMode: 'auto-all' }), draft(2, { after: [1] })],
    });
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));

    const withFallback = previewChainInputFrom({ ...base, allowAgentFallback: true });
    expect(withFallback.fallbackAgents).toEqual([{ backend: 'antigravity', model: null }]);
    expect(JSON.stringify(withFallback)).not.toBe(JSON.stringify(a));

    const differentModel = previewChainInputFrom({
      ...base,
      drafts: [draft(1, { claudeModel: 'sonnet' }), draft(2, { after: [1] })],
    });
    expect(JSON.stringify(differentModel)).not.toBe(JSON.stringify(a));
  });
});

describe('summarizeChainPreflight', () => {
  it('reports stop, wait-for-reset, and fallback switch with finish range', () => {
    const drafts = [draft(1), draft(2)];

    // Fallback off, auto-resume off -> stops
    const stopSummary = summarizeChainPreflight({
      chainId: 'c1',
      drafts,
      now: NOW,
      forecast: baseForecast({
        items: [item('c1', 'draft_0', 0, 10)],
        blocked: [
          {
            id: 'job:c1:draft_1',
            kind: 'chain_job',
            title: 'Job 2',
            workspaceId: 'ws1',
            sessionId: null,
            chainId: 'c1',
            jobId: 'draft_1',
            scheduleId: null,
            reason: 'limit',
            message: 'Claude 5-hour limit.',
          },
        ],
        quota: {
          windows: [windowOf('claude-code', { risk: 'likely', projected: { median: 100, p80: 100 } })],
          limits: [limitOf('c1', 'draft_1', { action: 'blocked' })],
        },
      }),
    });
    expect(stopSummary.finishHeadline).toBe('Does not finish on its own');
    expect(stopSummary.finishTone).toBe('warn');
    expect(stopSummary.hasDurationRange).toBe(false);
    expect(stopSummary.limits[0]!.sentence).toBe(
      `Claude 5-hour limit likely during Job 2 (~${formatClock(NOW + 15 * MIN, NOW)}); the chain stops there.`
    );

    // Auto-resume on -> waits for reset
    const waitSummary = summarizeChainPreflight({
      chainId: 'c1',
      drafts,
      now: NOW,
      forecast: baseForecast({
        items: [item('c1', 'draft_0', 0, 10), item('c1', 'draft_1', 10, 190)],
        quota: {
          windows: [windowOf('claude-code', { risk: 'likely', projected: { median: 100, p80: 100 } })],
          limits: [limitOf('c1', 'draft_1', { action: 'waits', resumeAt: NOW + 3 * HOUR })],
        },
      }),
    });
    expect(waitSummary.hasDurationRange).toBe(true);
    expect(waitSummary.finishHeadline).toContain('in 3h 10m');
    expect(waitSummary.limits[0]!.sentence).toBe(
      `Claude 5-hour limit likely during Job 2 (~${formatClock(NOW + 15 * MIN, NOW)}); waits for the reset (~${formatClock(NOW + 3 * HOUR, NOW)}).`
    );

    // Fallback on -> moves to Antigravity
    const moveSummary = summarizeChainPreflight({
      chainId: 'c1',
      drafts,
      now: NOW,
      forecast: baseForecast({
        items: [
          item('c1', 'draft_0', 0, 10),
          item('c1', 'draft_1', 10, 20, { backend: 'antigravity', movedFrom: 'claude-code' }),
        ],
        quota: {
          windows: [
            windowOf('claude-code', { risk: 'likely', projected: { median: 100, p80: 100 } }),
            windowOf('antigravity'),
          ],
          limits: [limitOf('c1', 'draft_1', { action: 'moves', toBackend: 'antigravity' })],
        },
      }),
    });
    expect(moveSummary.finishHeadline).toContain('in 20m');
    expect(moveSummary.limits[0]!.sentence).toBe(
      `Claude 5-hour limit likely during Job 2 (~${formatClock(NOW + 15 * MIN, NOW)}); moves to Antigravity.`
    );
    expect(moveSummary.caveats).toContain(OUTSIDE_USAGE_NOTE);
  });

  it('notes parallel worktrees when jobs overlap and maps unticked job numbers', () => {
    const drafts = [draft(1, { selected: false }), draft(2), draft(3)];
    const summary = summarizeChainPreflight({
      chainId: 'c1',
      drafts,
      now: NOW,
      forecast: baseForecast({
        items: [
          item('c1', 'draft_1', 0, 10),
          item('c1', 'draft_2', 0, 12, { endAt: { earliest: NOW + 12 * MIN, latest: NOW + 18 * MIN } }),
        ],
        quota: {
          windows: [windowOf('claude-code')],
          limits: [limitOf('c1', 'draft_2', { jobNumber: 2, action: 'moves', toBackend: 'antigravity' })],
        },
      }),
    });
    expect(summary.runsInParallel).toBe(true);
    expect(summary.finishDetail).toContain('parallel worktrees');
    expect(summary.finishHeadline).toContain('in 12m – 18m');
    // draft_2 is Job 3 in the dialog even though only 2 jobs were ticked
    expect(summary.limits[0]!.sentence).toContain('during Job 3');
  });

  it('says there is too little data instead of guessing duration or quota', () => {
    const drafts = [draft(1, { backend: 'claude-code' }), draft(2, { backend: 'codex' })];
    const summary = summarizeChainPreflight({
      chainId: 'c1',
      drafts,
      now: NOW,
      forecast: baseForecast({
        items: [
          item('c1', 'draft_0', 0, 5, { sampleCount: 0, confidence: 'none' }),
          item('c1', 'draft_1', 5, 10, { backend: 'codex', sampleCount: 0, confidence: 'none' }),
        ],
        quota: {
          windows: [windowOf('claude-code', { projected: null, risk: 'unknown', samples: 2, neededSamples: 5, confidence: 'none' })],
          limits: [],
        },
      }),
    });
    expect(summary.hasDurationRange).toBe(false);
    expect(summary.finishHeadline).toBe('Not enough past runs to estimate finish time yet');
    expect(summary.finishTone).toBe('muted');
    expect(summary.quotaSafe).toBe(false);
    expect(summary.quotaNotes.map((n) => n.text)).toEqual([
      'Not enough Claude Code quota samples yet (2/5 past runs) to predict plan limits.',
      'Not enough usage data to predict Codex plan limits yet.',
    ]);
  });

  it('marks safe cloud chains and local-only chains accurately', () => {
    const cloud = summarizeChainPreflight({
      chainId: 'c1',
      drafts: [draft(1)],
      now: NOW,
      forecast: baseForecast({
        items: [item('c1', 'draft_0', 0, 10)],
        quota: { windows: [windowOf('claude-code')], limits: [] },
      }),
    });
    expect(cloud.quotaSafe).toBe(true);
    expect(cloud.hasCloudAgents).toBe(true);
    expect(cloud.caveats).toContain(OUTSIDE_USAGE_NOTE);

    const local = summarizeChainPreflight({
      chainId: 'c1',
      drafts: [draft(1, { backend: 'lmstudio', claudeModel: null, modelId: 'qwen' })],
      now: NOW,
      forecast: baseForecast({
        items: [item('c1', 'draft_0', 0, 8, { backend: 'lmstudio', model: 'qwen' })],
        quota: { windows: [], limits: [] },
      }),
    });
    expect(local.hasCloudAgents).toBe(false);
    expect(local.quotaSafe).toBe(false);
    expect(local.quotaNotes).toEqual([]);
  });
});
