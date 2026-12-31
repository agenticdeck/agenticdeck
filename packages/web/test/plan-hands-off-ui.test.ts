import { describe, expect, it } from 'vitest';
import type {
  PhaseReportCheck,
  ProjectPlanDetail,
  ProjectPlanPhaseView,
  ProjectPlanRun,
  ProjectPlanRunStage,
  ProjectPlanRunStopReason,
  ProjectPlanUpdateProposal,
} from '../../core/src/plans/views';
import {
  canShowPhaseReport,
  canUndoPhase,
  CONTINUE_MODE_LABELS,
  formatHandsOffStage,
  formatHandsOffStopReason,
  formatQuotaSummary,
  formatReportDuration,
  HANDS_OFF_STAGE_LABELS,
  HANDS_OFF_STOP_LABELS,
  PROPOSAL_STATUS_META,
  proposalSuggestTarget,
  reportCheckCounts,
  visibleProposals,
} from '../src/utils/project-plans';

const makePhase = (over: Partial<ProjectPlanPhaseView> = {}): ProjectPlanPhaseView => ({
  id: 'P1',
  title: 'Foundation',
  line: 1,
  status: { state: 'open' },
  continueMode: 'when-clean',
  goal: 'Build base',
  scope: 'Core',
  checks: [],
  text: '',
  state: 'open',
  chats: [],
  jobList: null,
  chains: [],
  ...over,
});

const makeProposal = (over: Partial<ProjectPlanUpdateProposal> = {}): ProjectPlanUpdateProposal => ({
  id: 'prop-1',
  workspaceId: 'w1',
  slug: 'plan-a',
  afterPhaseId: 'P1',
  runId: null,
  sessionId: null,
  status: 'pending',
  summary: 'Split P2 into two smaller steps.',
  baseRevision: 'abc',
  proposedContent: '# Plan',
  diff: '--- a\n+++ b\n@@ -1 +1 @@\n-old\n+new',
  changedPhaseIds: ['P2'],
  error: null,
  createdAt: 1,
  updatedAt: 1,
  decidedAt: null,
  ...over,
});

const makeRun = (over: Partial<ProjectPlanRun> = {}): ProjectPlanRun => ({
  id: 'run-1',
  workspaceId: 'w1',
  slug: 'plan-a',
  status: 'running',
  stage: 'drafting_jobs',
  currentPhaseId: 'P1',
  currentSessionId: null,
  currentChainId: null,
  currentReviewId: null,
  agent: { backend: 'codex' },
  jobsUsed: 2,
  runningMs: 120_000,
  maxJobs: 40,
  maxRunningMinutes: 240,
  stopReason: null,
  stopMessage: null,
  activeSince: 1000,
  startedAt: 1000,
  updatedAt: 2000,
  finishedAt: null,
  ...over,
});

describe('Phase 18 hands-off plan UI helpers', () => {
  it('defines labels and explanations for all Continue modes', () => {
    expect(CONTINUE_MODE_LABELS.always.label).toBe('Continue: always');
    expect(CONTINUE_MODE_LABELS['when-clean'].label).toBe('Continue: when-clean');
    expect(CONTINUE_MODE_LABELS.wait.label).toBe('Continue: wait');
    for (const mode of ['always', 'when-clean', 'wait'] as const) {
      expect(CONTINUE_MODE_LABELS[mode].description.length).toBeGreaterThan(10);
    }
  });

  it('formats hands-off stages and all stop reasons', () => {
    const stages: ProjectPlanRunStage[] = [
      'drafting_jobs',
      'starting_chain',
      'running_chain',
      'reviewing',
      'proposing_updates',
      'advancing',
    ];
    for (const stage of stages) {
      expect(HANDS_OFF_STAGE_LABELS[stage].length).toBeGreaterThan(3);
    }
    expect(formatHandsOffStage('drafting_jobs', 'P2')).toBe('Drafting jobs · P2');
    expect(formatHandsOffStage('proposing_updates', 'P2')).toBe('Checking plan updates');
    expect(formatHandsOffStage(null, 'P1')).toBe('Running · P1');

    const reasons: ProjectPlanRunStopReason[] = [
      'user',
      'phase_wait',
      'review_not_clean',
      'blocking_needs_you',
      'needs_you_threshold',
      'chain_paused',
      'merge_failed',
      'unapproved_commands',
      'invalid_job_list',
      'limit_jobs',
      'limit_time',
      'plan_errors',
      'plan_update_proposed',
      'error',
    ];
    for (const reason of reasons) {
      expect(HANDS_OFF_STOP_LABELS[reason].length).toBeGreaterThan(5);
      expect(formatHandsOffStopReason(reason).length).toBeGreaterThan(5);
    }
    expect(formatHandsOffStopReason('limit_jobs', '40 of 40 used.')).toContain('40 of 40 used.');
    expect(formatHandsOffStopReason(null, null)).toBe('Hands-off run stopped.');
  });

  it('formats phase report duration accurately', () => {
    expect(formatReportDuration(0)).toBe('0s');
    expect(formatReportDuration(-500)).toBe('0s');
    expect(formatReportDuration(12_400)).toBe('12s');
    expect(formatReportDuration(120_000)).toBe('2m');
    expect(formatReportDuration(155_000)).toBe('2m 35s');
    expect(formatReportDuration(3_600_000)).toBe('1h');
    expect(formatReportDuration(5_400_000)).toBe('1h 30m');
  });

  it('formats quota summary and flags missing or partial samples honestly', () => {
    expect(formatQuotaSummary([])).toMatchObject({ status: 'missing' });

    const complete = formatQuotaSummary([
      { group: 'codex', label: 'Codex 5h', startPercent: 20, endPercent: 35, deltaPercent: 15, resetsAt: null },
    ]);
    expect(complete.status).toBe('complete');
    expect(complete.windows[0]).toMatchObject({
      partial: false,
      text: '20% → 35% (+15%)',
    });

    const partial = formatQuotaSummary([
      { group: 'claude', label: 'Claude 5h', startPercent: 10, endPercent: null, deltaPercent: null, resetsAt: null },
      { group: 'codex', label: 'Codex weekly', startPercent: null, endPercent: null, deltaPercent: null, resetsAt: null },
    ]);
    expect(partial.status).toBe('partial');
    expect(partial.label).toContain('Partial quota data');
    expect(partial.windows[0]?.text).toContain('missing');
    expect(partial.windows[0]?.partial).toBe(true);
    expect(partial.windows[1]?.text).toBe('Sample missing');
    expect(partial.windows[1]?.partial).toBe(true);
  });

  it('counts report check statuses', () => {
    const checks: Pick<PhaseReportCheck, 'status'>[] = [
      { status: 'pass' },
      { status: 'pass' },
      { status: 'fail' },
      { status: 'unverified' },
      { status: 'waiting' },
      { status: 'later' },
    ];
    expect(reportCheckCounts(checks)).toEqual({
      pass: 2,
      fail: 1,
      unverified: 1,
      waiting: 1,
      later: 1,
      total: 6,
    });
  });

  it('enforces canUndoPhase for only the latest finished done phase and never while hands-off runs', () => {
    const p1 = makePhase({ id: 'P1', state: 'done', status: { state: 'done' } });
    const p2 = makePhase({ id: 'P2', state: 'done', status: { state: 'done' } });
    const p3 = makePhase({ id: 'P3', state: 'open' });
    const plan: Pick<ProjectPlanDetail, 'phases' | 'latestDonePhaseId' | 'run'> = {
      phases: [p1, p2, p3],
      latestDonePhaseId: 'P2',
      run: null,
    };

    expect(canUndoPhase(plan, p1)).toBe(false);
    expect(canUndoPhase(plan, p2)).toBe(true);
    expect(canUndoPhase(plan, p3)).toBe(false);

    // Falls back to phase order when latestDonePhaseId is omitted
    const planFallback = { phases: [p1, p2, p3], run: null };
    expect(canUndoPhase(planFallback, p1)).toBe(false);
    expect(canUndoPhase(planFallback, p2)).toBe(true);

    // Explicit daemon canUndo boolean wins
    expect(canUndoPhase(plan, { ...p2, canUndo: false })).toBe(false);

    // Active hands-off run blocks undo
    expect(canUndoPhase({ ...plan, run: makeRun({ status: 'running' }) }, p2)).toBe(false);
  });

  it('handles proposal status metadata, visibility, and suggest target', () => {
    expect(PROPOSAL_STATUS_META.pending.tone).toBe('attention');
    expect(PROPOSAL_STATUS_META.invalid.label).toBe('Rejected (invalid)');

    const shown = visibleProposals([
      makeProposal({ id: 'p-pending', status: 'pending' }),
      makeProposal({ id: 'p-invalid', status: 'invalid', error: 'Tried to edit finished phase P1.' }),
      makeProposal({ id: 'p-accepted', status: 'accepted' }),
      makeProposal({ id: 'p-rejected', status: 'rejected' }),
    ]);
    expect(shown.map((p) => p.id)).toEqual(['p-pending', 'p-invalid']);

    expect(proposalSuggestTarget({ phases: [makePhase({ id: 'P1', state: 'open' })] })).toBeNull();
    expect(proposalSuggestTarget({ phases: [makePhase({ id: 'P1', state: 'done' })] })).toBeNull();
    expect(
      proposalSuggestTarget({
        phases: [
          makePhase({ id: 'P1', state: 'done' }),
          makePhase({ id: 'P2', state: 'open' }),
        ],
      })
    ).toBe('P1');

    expect(canShowPhaseReport(makePhase({ state: 'open', chains: [], review: null }))).toBe(false);
    expect(canShowPhaseReport(makePhase({ state: 'done' }))).toBe(true);
    expect(
      canShowPhaseReport(makePhase({ state: 'open', chains: [{ id: 'c1', title: 'Chain', status: 'done', createdAt: 1 }] }))
    ).toBe(true);
  });
});
