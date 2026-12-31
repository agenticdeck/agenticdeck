import { describe, expect, it, vi } from 'vitest';
import type { ActivityEntry, ForecastBlockedItem, ForecastItem, JobChain, Workspace } from '../src/types';
import {
  attentionCards,
  basisLabel,
  buildTimeline,
  canPauseChain,
  canResumeChain,
  fallbackPatch,
  formatDuration,
  formatFinish,
  formatSpan,
  groupPlanned,
  mergeUsage,
  MIN_BLOCK_PCT,
  planProgressLabel,
  quotaByAgent,
  quotaOutlookLines,
  runChainAction,
  type ChainActionClient,
} from '../src/utils/dashboard';

const MIN = 60_000;
const NOW = new Date(2026, 0, 15, 12, 0).getTime();

const item = (id: string, over: Partial<ForecastItem> = {}): ForecastItem => ({
  id,
  kind: 'turn',
  title: id,
  backend: 'claude-code',
  workspaceId: 'w1',
  sessionId: null,
  chainId: null,
  jobId: null,
  scheduleId: null,
  model: null,
  effort: 'default',
  laneId: 'l1',
  state: 'planned',
  startAt: { earliest: NOW, latest: NOW },
  endAt: { earliest: NOW + 10 * MIN, latest: NOW + 20 * MIN },
  remaining: { medianMs: 10 * MIN, p80Ms: 20 * MIN },
  sampleCount: 0,
  confidence: 'none',
  ...over,
});

const blockedItem = (id: string, over: Partial<ForecastBlockedItem> = {}): ForecastBlockedItem => ({
  id,
  kind: 'chain_job',
  title: id,
  backend: 'codex',
  workspaceId: 'w1',
  sessionId: null,
  chainId: null,
  jobId: null,
  scheduleId: null,
  reason: 'waiting',
  message: 'Waits for work that is blocked.',
  ...over,
});

const chain = (id: string, over: Partial<JobChain> = {}): JobChain =>
  ({
    id,
    title: `chain ${id}`,
    status: 'running',
    pauseReason: null,
    pauseMessage: null,
    pauseRequested: false,
    sourceSessionId: 'source',
    autoResume: false,
    allowAgentFallback: false,
    fallbackAgents: [],
    defaults: { backend: 'claude-code' },
    jobs: [],
    updatedAt: 1,
    ...over,
  }) as unknown as JobChain;

const entry = (sessionId: string, waitingForApproval: boolean): ActivityEntry => ({
  sessionId,
  title: sessionId,
  backend: 'claude-code',
  workspaceId: 'w1',
  workspaceName: 'One',
  branch: null,
  turnId: `t-${sessionId}`,
  startedAt: NOW,
  waitingForApproval,
  approvalTool: waitingForApproval ? 'Bash' : undefined,
});

const workspaces = [
  { id: 'w1', name: 'one' },
  { id: 'w2', name: 'two', displayName: 'Second' },
] as unknown as Workspace[];

describe('dashboard formatting', () => {
  it('formats durations, spans and finish ranges', () => {
    expect(formatDuration(10_000)).toBe('<1m');
    expect(formatDuration(25 * MIN)).toBe('25m');
    expect(formatDuration(80 * MIN)).toBe('1h 20m');
    expect(formatDuration(120 * MIN)).toBe('2h');
    expect(formatDuration(51 * 60 * MIN)).toBe('2d 3h');
    expect(formatSpan(5 * MIN, 5 * MIN)).toBe('5m');
    const finish = formatFinish({ earliest: NOW + 25 * MIN, latest: NOW + 40 * MIN }, NOW);
    expect(finish.relative).toBe('in 25m – 40m');
    expect(finish.clock).toContain(' – ');
    expect(formatFinish({ earliest: NOW + MIN, latest: NOW + MIN }, NOW).clock).not.toContain(' – ');
  });

  it('says where an estimate comes from and how far a plan is', () => {
    expect(basisLabel(0)).toBe('rough estimate');
    expect(basisLabel(1)).toBe('based on 1 past run');
    expect(basisLabel(24)).toBe('based on 24 past runs');
    expect(planProgressLabel({ done: 3, total: 5 })).toBe('3/5 steps');
    expect(planProgressLabel(undefined)).toBeNull();
  });
});

describe('needs attention', () => {
  it('lists approvals, then paused chains, and counts the work blocked behind them', () => {
    const chains = [
      chain('a', { jobs: [{ id: 'j1', sessionId: 's1', status: 'running' }] as JobChain['jobs'] }),
      chain('b', {
        status: 'paused',
        pauseReason: 'usage_limit',
        jobs: [{ id: 'j1', sessionId: 's2', status: 'paused' }] as JobChain['jobs'],
      }),
      chain('c', { status: 'done' }),
    ];
    const cards = attentionCards([entry('s1', true), entry('other', false)], chains, [
      blockedItem('job:a:j1', { chainId: 'a', sessionId: 's1', reason: 'approval' }),
      blockedItem('job:a:j2', { chainId: 'a' }),
      blockedItem('job:b:j1', { chainId: 'b', reason: 'paused' }),
      blockedItem('queued:1', { kind: 'queued', sessionId: 's3', reason: 'terminal', message: 'Open in a terminal' }),
    ]);
    expect(cards.map((c) => c.key)).toEqual(['approval:s1', 'chain:b', 'queued:1']);
    expect(cards[0]).toMatchObject({ kind: 'approval', detail: 'Waiting for approval: Bash', behind: 1, chain: { id: 'a' } });
    expect(cards[1]).toMatchObject({ kind: 'chain', sessionId: 's2', detail: 'Paused (usage limit)', behind: 1 });
    expect(cards[2]).toMatchObject({ kind: 'blocked', detail: 'Open in a terminal' });
  });

  it('lists a chain that is pausing its running jobs or waiting on a sibling after a job paused', () => {
    const [stopping] = attentionCards([], [chain('a', { pauseRequested: true })], []);
    expect(stopping).toMatchObject({ kind: 'chain', detail: 'Pausing running jobs…', sessionId: 'source' });
    const [waiting] = attentionCards(
      [],
      [chain('b', { pauseRequested: true, jobs: [{ status: 'paused', reason: 'blocked' } as JobChain['jobs'][number]] })],
      []
    );
    expect(waiting).toMatchObject({ kind: 'chain', detail: 'Pauses when the running job ends', sessionId: 'source' });
  });
});

describe('chain actions', () => {
  it('offers pause or resume by state', () => {
    expect(canPauseChain(chain('a'))).toBe(true);
    expect(canPauseChain(chain('a', { pauseRequested: true }))).toBe(false);
    expect(
      canPauseChain(
        chain('a', { pauseRequested: true, jobs: [{ status: 'paused', reason: 'blocked' } as JobChain['jobs'][number]] })
      )
    ).toBe(true);
    expect(canResumeChain(chain('a'))).toBe(false);
    expect(canResumeChain(chain('a', { status: 'paused' }))).toBe(true);
    expect(canPauseChain(chain('a', { status: 'paused' }))).toBe(false);
  });

  it('calls the job chain API', async () => {
    const reply = Promise.resolve({ chain: chain('a') });
    const client = {
      pauseJobChain: vi.fn(() => reply),
      resumeJobChain: vi.fn(() => reply),
      updateJobChain: vi.fn(() => reply),
    } satisfies ChainActionClient;
    await runChainAction(client, chain('a'), { type: 'pause' });
    await runChainAction(client, chain('a'), { type: 'resume' });
    await runChainAction(client, chain('a'), { type: 'autoResume', on: true });
    await runChainAction(client, chain('a'), { type: 'fallback', on: false });
    expect(client.pauseJobChain).toHaveBeenCalledWith('a');
    expect(client.resumeJobChain).toHaveBeenCalledWith('a');
    expect(client.updateJobChain.mock.calls).toEqual([
      ['a', { autoResume: true }],
      ['a', { allowAgentFallback: false }],
    ]);
  });

  it('picks default agents only when fallback is turned on without a list', () => {
    expect(fallbackPatch(chain('a'), true).fallbackAgents?.length).toBeGreaterThan(0);
    expect(fallbackPatch(chain('a', { fallbackAgents: [{ backend: 'codex', model: null }] }), true)).toEqual({
      allowAgentFallback: true,
    });
  });
});

describe('planned work', () => {
  const forecast = {
    items: [
      item('running', { state: 'running' }),
      item('job', { kind: 'chain_job', chainId: 'a', workspaceId: 'w2', backend: 'codex' }),
      item('later', { kind: 'schedule', scheduleId: 's', workspaceId: 'w2' }),
      item('message', { kind: 'queued' }),
    ],
    blocked: [blockedItem('stuck', { chainId: 'a', workspaceId: 'w2' })],
  };

  it('groups by workspace and chain', () => {
    const groups = groupPlanned(forecast, 'workspace', [chain('a')], workspaces);
    expect(groups.map((g) => [g.label, g.rows.map((r) => r.id)])).toEqual([
      ['one · Chats', ['running']],
      ['Second · chain a', ['job', 'stuck']],
      ['Second · Schedules', ['later']],
      ['one · Queued messages', ['message']],
    ]);
  });

  it('groups by agent', () => {
    const groups = groupPlanned(forecast, 'agent', [], workspaces);
    expect(groups.map((g) => [g.label, g.rows.length])).toEqual([
      ['Claude Code', 3],
      ['Codex', 2],
    ]);
  });
});

describe('timeline', () => {
  it('draws one lane per workspace and stacks work that overlaps', () => {
    const timeline = buildTimeline(
      [
        item('a', { state: 'running', startAt: { earliest: NOW - 5 * 60 * MIN, latest: NOW - 5 * 60 * MIN } }),
        item('b'),
        item('c', { workspaceId: 'w2', startAt: { earliest: NOW + 30 * MIN, latest: NOW }, endAt: { earliest: NOW + 40 * MIN, latest: NOW } }),
        item('tiny', { workspaceId: 'w2', endAt: { earliest: NOW + 1, latest: NOW + 1 } }),
      ],
      workspaces,
      NOW
    )!;
    expect(timeline.lanes.map((l) => [l.label, l.rows])).toEqual([
      ['one', 2],
      ['Second', 1],
    ]);
    expect(timeline.end).toBe(NOW + 40 * MIN);
    // The past is capped at a quarter of what is ahead
    expect(timeline.start).toBe(NOW - 10 * MIN);
    expect(timeline.nowPct).toBeCloseTo(20);
    for (const block of timeline.lanes.flatMap((l) => l.blocks)) {
      expect(block.width).toBeGreaterThanOrEqual(MIN_BLOCK_PCT);
      expect(block.left + block.width).toBeLessThanOrEqual(100.001);
    }
  });

  it('is empty without items', () => {
    expect(buildTimeline([], workspaces, NOW)).toBeNull();
  });
});

describe('quota', () => {
  const usage = {
    claude: {
      updatedAt: NOW,
      windows: [
        { group: 'Claude', label: 'Weekly limit', usedPercent: 20, resetsAt: null },
        { group: 'Claude', label: '5-hour limit', usedPercent: 90, resetsAt: new Date(NOW - MIN).toISOString() },
      ],
    },
    antigravity: { updatedAt: NOW, windows: [{ group: 'Gemini', label: '5-hour limit', usedPercent: 40, resetsAt: null }] },
    codex: null,
  };

  it('shows each agent with its highest window, planned jobs and no quota for local models', () => {
    const quota = quotaByAgent(
      usage,
      [{ backend: 'lmstudio', running: 0, planned: 2, blocked: 1, remaining: { medianMs: 0, p80Ms: 0 }, finishAt: null }],
      NOW
    );
    expect(quota.map((q) => [q.backend, q.highest?.usedPercent ?? null])).toEqual([
      ['claude-code', 20], // the 5-hour window reset a minute ago
      ['codex', null],
      ['antigravity', 40],
      ['lmstudio', null],
    ]);
    expect(quota[0]!.windows.map((w) => w.label)).toEqual(['5-hour limit', 'Weekly limit']);
    expect(quota[3]).toMatchObject({ noQuota: true, planned: 2, blocked: 1 });
  });

  it('builds Quota outlook lines with both 5h and weekly windows and compact reset times', () => {
    const HOUR = 60 * MIN;
    const DAY = 24 * HOUR;
    const multiUsage = {
      claude: {
        updatedAt: NOW,
        windows: [
          { group: 'Claude', label: 'Weekly limit', usedPercent: 95, resetsAt: new Date(NOW + 3 * DAY).toISOString() },
          { group: 'Claude', label: '5-hour limit', usedPercent: 25, resetsAt: new Date(NOW + 2 * HOUR).toISOString() },
        ],
      },
      codex: {
        updatedAt: NOW,
        windows: [
          { group: 'Codex', label: '5-hour limit', usedPercent: 80, resetsAt: new Date(NOW - MIN).toISOString() },
          { group: 'Codex', label: 'Weekly limit', usedPercent: 40, resetsAt: new Date(NOW + 5 * DAY).toISOString() },
        ],
      },
      antigravity: {
        updatedAt: NOW,
        windows: [
          { group: 'Gemini Models', label: '5-hour limit', usedPercent: 30, resetsAt: new Date(NOW + 3 * HOUR).toISOString() },
          { group: 'Gemini Models', label: 'Weekly limit', usedPercent: 19, resetsAt: new Date(NOW + 6 * DAY).toISOString() },
          { group: 'Claude and GPT models', label: '5-hour limit', usedPercent: 60, resetsAt: new Date(NOW + 45 * MIN).toISOString() },
          { group: 'Claude and GPT models', label: 'Weekly limit', usedPercent: 75, resetsAt: new Date(NOW + 2 * DAY).toISOString() },
        ],
      },
    };
    const lines = quotaOutlookLines(quotaByAgent(multiUsage, [], NOW), NOW);
    expect(lines.map((l) => [l.label, l.window.usedPercent, l.reset])).toEqual([
      ['Claude Code 5h', 25, '2h'],
      ['Claude Code 7d', 95, '3d'],
      ['Codex 5h', 0, ''], // expired a minute ago
      ['Codex 7d', 40, '5d'],
      ['AGY Gemini 5h', 30, '3h'],
      ['AGY Gemini 7d', 19, '6d'],
      ['AGY Claude/GPT 5h', 60, '45m'],
      ['AGY Claude/GPT 7d', 75, '2d'],
    ]);
  });

  it('keeps the last Antigravity answer when it was not asked again', () => {
    const next = { claude: null, antigravity: null, codex: null };
    expect(mergeUsage(usage, next, false).antigravity).toBe(usage.antigravity);
    expect(mergeUsage(usage, next, true).antigravity).toBeNull();
  });
});
