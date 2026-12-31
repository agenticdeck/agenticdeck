import { describe, expect, it } from 'vitest';
import type {
  NeedsYouItem,
  NextPhaseGate,
  PhaseReviewStopReason,
  PlanAttentionSummary,
  ProjectPlanPhaseState,
} from '../../core/src/plans/views';
import { attentionCards } from '../src/utils/dashboard';
import {
  formatNeedsYouGateReason,
  formatReviewStopReason,
  formatReviewerBadge,
  isReviewActive,
  needsYouCounts,
  phaseActions,
  phaseStart,
  PHASE_STATES,
  REVIEW_STATUS_META,
} from '../src/utils/project-plans';

const makeNeedsYou = (over: Partial<NeedsYouItem> = {}): NeedsYouItem => ({
  id: 'ny-1',
  workspaceId: 'w1',
  slug: 'plan-a',
  phaseId: 'P1',
  kind: 'you',
  checkId: 'P1-C1',
  reviewId: null,
  title: 'Check login flow',
  steps: 'Sign in and verify dashboard loads',
  blocking: false,
  status: 'waiting',
  note: null,
  fixChainId: null,
  createdAt: 1,
  updatedAt: 1,
  ...over,
});

const makeAttention = (over: Partial<PlanAttentionSummary> = {}): PlanAttentionSummary => ({
  workspaceId: 'w1',
  slug: 'plan-a',
  planTitle: 'Auth Revamp',
  phaseId: 'P1',
  phaseTitle: 'Login',
  blockingCount: 0,
  waitingCount: 0,
  unapprovedCommandCount: 0,
  reviewStatus: null,
  reason: 'Needs attention',
  updatedAt: 100,
  ...over,
});

describe('Phase 17 review UI helpers', () => {
  it('registers reviewing phase state and disables done/skip while reviewing', () => {
    expect(PHASE_STATES.reviewing).toEqual({ label: 'Reviewing', tone: 'busy' });
    const actions = phaseActions('reviewing');
    expect(actions.map((a) => a.action)).toEqual(['done', 'skip']);
    expect(actions.every((a) => Boolean(a.disabled))).toBe(true);
  });

  it('distinguishes active vs terminal review statuses', () => {
    expect(isReviewActive('auto_checks')).toBe(true);
    expect(isReviewActive('tester')).toBe(true);
    expect(isReviewActive('reviewing')).toBe(true);
    expect(isReviewActive('fixing')).toBe(true);
    expect(isReviewActive('awaiting_approval')).toBe(false);
    expect(isReviewActive('clean')).toBe(false);
    expect(isReviewActive('stopped')).toBe(false);
    expect(REVIEW_STATUS_META.awaiting_approval.label).toBe('Awaiting approval');
    expect(REVIEW_STATUS_META.clean.tone).toBe('done');
  });

  it('formats all review stop reasons with optional detail message', () => {
    const reasons: PhaseReviewStopReason[] = [
      'max_rounds',
      'repeated',
      'no_changes',
      'fix_chain_paused',
      'merge_failed',
      'unverified_only',
      'error',
      'cancelled',
    ];
    for (const reason of reasons) {
      expect(formatReviewStopReason(reason).length).toBeGreaterThan(5);
    }
    expect(formatReviewStopReason('merge_failed', 'Conflict in src/app.ts')).toContain('Conflict in src/app.ts');
    expect(formatReviewStopReason(null, null)).toBe('Review stopped.');
  });

  it('formats reviewer badge and flags same-agent fresh-chat fallback', () => {
    expect(formatReviewerBadge({ backend: 'codex', sameAgentFallback: false })).toEqual({
      label: 'Reviewed by Codex',
      fallback: false,
      reason: null,
    });
    expect(
      formatReviewerBadge({
        backend: 'claude-code',
        sameAgentFallback: true,
        fallbackReason: 'Codex hit its usage limit.',
      })
    ).toEqual({
      label: 'Reviewed by Claude Code',
      fallback: true,
      reason: 'Codex hit its usage limit.',
    });
    expect(formatReviewerBadge({ backend: 'antigravity', sameAgentFallback: true }).reason).toBe(
      'No alternate agent was available.'
    );
  });

  it('counts Needs You items accurately', () => {
    const counts = needsYouCounts([
      makeNeedsYou({ id: '1', status: 'waiting', blocking: true }),
      makeNeedsYou({ id: '2', status: 'waiting', blocking: false }),
      makeNeedsYou({ id: '3', status: 'passed' }),
      makeNeedsYou({ id: '4', status: 'failed' }),
      makeNeedsYou({ id: '5', status: 'later' }),
    ]);
    expect(counts).toEqual({ waiting: 2, blocking: 1, passed: 1, failed: 1, later: 1, total: 5 });
  });

  it('honors nextPhaseGate in phaseStart for blocking items and waiting thresholds', () => {
    const plan = (states: ProjectPlanPhaseState[], nextPhaseGate?: NextPhaseGate) => ({
      errors: [] as unknown[],
      phases: states.map((state, i) => ({ id: `P${i + 1}`, state, jobList: state === 'jobs-ready' ? {} : null })),
      nextPhaseGate,
    });

    const blockingGate: NextPhaseGate = {
      blocked: true,
      reasons: ['1 blocking Needs You item is still waiting.'],
      blockingCount: 1,
      waitingCount: 1,
      threshold: 5,
    };
    const blockedOpen = phaseStart(plan(['done', 'open'], blockingGate), 1);
    expect(blockedOpen.start?.disabled).toContain('blocking Needs You item');

    const thresholdGate: NextPhaseGate = {
      blocked: true,
      reasons: ['6 waiting Needs You items exceed the limit of 5.'],
      blockingCount: 0,
      waitingCount: 6,
      threshold: 5,
    };
    const blockedReady = phaseStart(plan(['done', 'jobs-ready'], thresholdGate), 1);
    expect(blockedReady.start?.disabled).toContain('exceed the limit of 5');
    expect(blockedReady.review?.disabled).toContain('exceed the limit of 5');

    expect(formatNeedsYouGateReason({ blocked: true, reasons: [], blockingCount: 2, waitingCount: 7, threshold: 5 })).toBe(
      '2 blocking items still waiting. 7 waiting items exceed the limit of 5.'
    );
  });

  it('includes plan attention cards ordered by blocking, command approval, then waiting', () => {
    const cards = attentionCards(
      [],
      [],
      [],
      [
        makeAttention({ slug: 'waiting-plan', waitingCount: 2, reason: '2 waiting checks', updatedAt: 500 }),
        makeAttention({ slug: 'approval-plan', unapprovedCommandCount: 1, reason: '1 command needs approval', updatedAt: 100 }),
        makeAttention({ slug: 'blocking-plan', blockingCount: 1, waitingCount: 1, reason: '1 blocking check', updatedAt: 50 }),
        makeAttention({ slug: 'waiting-newer', waitingCount: 1, reason: '1 waiting check', updatedAt: 600 }),
      ]
    );
    expect(cards.map((c) => c.key)).toEqual([
      'plan:w1:blocking-plan:P1',
      'plan:w1:approval-plan:P1',
      'plan:w1:waiting-newer:P1',
      'plan:w1:waiting-plan:P1',
    ]);
    expect(cards[0]).toMatchObject({ kind: 'plan', priority: 'blocking', detail: '1 blocking check' });
    expect(cards[1]).toMatchObject({ kind: 'plan', priority: 'approval', detail: '1 command needs approval' });
    expect(cards[2]).toMatchObject({ kind: 'plan', priority: 'waiting', detail: '1 waiting check' });
  });
});
