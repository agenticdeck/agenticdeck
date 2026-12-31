import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_NEEDS_YOU_THRESHOLD,
  MAX_PHASE_REVIEW_ROUNDS,
  type PhaseReviewRun,
  type ProjectPlanPhase,
  type Workspace,
} from '@local-code/core';
import { LocalCodeDatabase } from '../src/db/database.js';
import {
  answerNeedsYouItem,
  getNextPhaseGate,
  listPlanAttention,
  NeedsYouError,
  syncPhaseNeedsYou,
} from '../src/runtime/project-plan-needs-you.js';

const dbs: LocalCodeDatabase[] = [];
const dirs: string[] = [];

afterEach(async () => {
  for (const db of dbs.splice(0)) {
    try {
      db.close();
    } catch {
      // Already closed
    }
  }
  await Promise.all(dirs.splice(0).map((d) => fs.rm(d, { recursive: true, force: true })));
});

function openMemoryDb(): { db: LocalCodeDatabase; workspace: Workspace } {
  const db = new LocalCodeDatabase(':memory:');
  dbs.push(db);
  const workspace = db.createOrOpenWorkspace('/tmp/lc-ny-test');
  return { db, workspace };
}

function makePhase(overrides: Partial<ProjectPlanPhase> = {}): ProjectPlanPhase {
  return {
    id: overrides.id ?? 'P1',
    title: overrides.title ?? 'Offline mode',
    line: 1,
    status: { state: 'open' },
    continueMode: 'wait',
    goal: 'Work offline.',
    scope: 'cache only',
    checks: overrides.checks ?? [
      { id: 'P1-C1', kind: 'auto', blocking: false, text: 'Unit tests (`pnpm test`)', command: 'pnpm test', line: 5 },
      { id: 'P1-C2', kind: 'review', blocking: false, text: 'Handles offline cleanly.', line: 6 },
      { id: 'P1-C3', kind: 'you', blocking: true, text: 'Disconnect Wi-Fi and reload the app.', line: 7 },
      { id: 'P1-C4', kind: 'you', blocking: false, text: 'Check empty-state copy.', line: 8 },
    ],
    text: '## Phase P1',
  };
}

function makeReview(workspaceId: string, overrides: Partial<PhaseReviewRun> = {}): PhaseReviewRun {
  return {
    id: overrides.id ?? 'rev_1',
    workspaceId,
    slug: overrides.slug ?? 'offline-mode',
    phaseId: overrides.phaseId ?? 'P1',
    triggerChainId: overrides.triggerChainId ?? 'chain_1',
    baseSha: 'abc123',
    round: overrides.round ?? 1,
    maxRounds: MAX_PHASE_REVIEW_ROUNDS,
    status: overrides.status ?? 'stopped',
    stopReason: overrides.stopReason ?? null,
    stopMessage: overrides.stopMessage ?? null,
    clean: overrides.clean ?? false,
    rounds: overrides.rounds ?? [
      {
        round: 1,
        autoResults: [],
        tester: null,
        reviewer: { backend: 'codex', model: null, effort: null, sameAgentFallback: false, fallbackReason: null },
        reviewSessionId: 'sess_rev_1',
        checks: [],
        findings: [],
        parseError: null,
        invalidFindings: 0,
        clean: false,
        diffHash: 'h1',
        fixChainId: null,
        startedAt: 1000,
        finishedAt: 2000,
      },
    ],
    fixChainIds: [],
    seenFindingKeys: [],
    seenBlockers: [],
    lastDiffHash: 'h1',
    createdAt: overrides.createdAt ?? 1000,
    updatedAt: overrides.updatedAt ?? 2000,
  };
}

describe('syncPhaseNeedsYou', () => {
  it('syncs you checks, preserves decisions when unchanged, and resets to waiting when text or blocking changes', () => {
    const { db, workspace } = openMemoryDb();
    const phase = makePhase();

    const initial = syncPhaseNeedsYou(db, {
      workspaceId: workspace.id,
      slug: 'offline-mode',
      phase,
      now: 100,
    });
    expect(initial).toHaveLength(2);
    const blockingItem = initial.find((i) => i.checkId === 'P1-C3')!;
    const normalItem = initial.find((i) => i.checkId === 'P1-C4')!;
    expect(blockingItem.kind).toBe('you');
    expect(blockingItem.blocking).toBe(true);
    expect(blockingItem.steps).toBe('Disconnect Wi-Fi and reload the app.');
    expect(blockingItem.status).toBe('waiting');
    expect(normalItem.blocking).toBe(false);

    // User passes blocking item and defers normal item
    answerNeedsYouItem(db, workspace.id, 'offline-mode', blockingItem.id, 'pass', 'Verified on Linux');
    answerNeedsYouItem(db, workspace.id, 'offline-mode', normalItem.id, 'later');

    // Re-sync with identical phase: decisions and notes preserved
    syncPhaseNeedsYou(db, {
      workspaceId: workspace.id,
      slug: 'offline-mode',
      phase,
      now: 200,
    });
    expect(db.getPlanNeedsYouItem(blockingItem.id)?.status).toBe('passed');
    expect(db.getPlanNeedsYouItem(blockingItem.id)?.note).toBe('Verified on Linux');
    expect(db.getPlanNeedsYouItem(normalItem.id)?.status).toBe('later');

    // Change P1-C3 check text -> resets to waiting; change P1-C4 blocking -> resets to waiting
    const updatedPhase = makePhase({
      checks: [
        { id: 'P1-C3', kind: 'you', blocking: true, text: 'Disconnect Wi-Fi, reload, and submit a form.', line: 7 },
        { id: 'P1-C4', kind: 'you', blocking: true, text: 'Check empty-state copy.', line: 8 },
      ],
    });
    syncPhaseNeedsYou(db, {
      workspaceId: workspace.id,
      slug: 'offline-mode',
      phase: updatedPhase,
      now: 300,
    });
    expect(db.getPlanNeedsYouItem(blockingItem.id)?.status).toBe('waiting');
    expect(db.getPlanNeedsYouItem(blockingItem.id)?.note).toBeNull();
    expect(db.getPlanNeedsYouItem(blockingItem.id)?.steps).toBe('Disconnect Wi-Fi, reload, and submit a form.');
    expect(db.getPlanNeedsYouItem(normalItem.id)?.status).toBe('waiting');
    expect(db.getPlanNeedsYouItem(normalItem.id)?.blocking).toBe(true);
  });

  it('upserts unverified checks (non-blocking) and removes stale ones once a later review passes them', () => {
    const { db, workspace } = openMemoryDb();
    const phase = makePhase();

    const review1 = makeReview(workspace.id, {
      id: 'rev_1',
      status: 'stopped',
      stopReason: 'unverified_only',
      rounds: [
        {
          round: 1,
          autoResults: [],
          tester: null,
          reviewer: null,
          reviewSessionId: 'sess_1',
          checks: [{ id: 'P1-C2', verdict: 'unverified', evidence: 'Could not simulate offline mode.' }],
          findings: [],
          parseError: null,
          invalidFindings: 0,
          clean: false,
          diffHash: 'h1',
          fixChainId: null,
          startedAt: 100,
          finishedAt: 200,
        },
      ],
    });

    syncPhaseNeedsYou(db, { workspaceId: workspace.id, slug: 'offline-mode', phase, review: review1, now: 300 });
    const afterRev1 = db.listPlanNeedsYouItems({ workspaceId: workspace.id, slug: 'offline-mode', phaseId: 'P1' });
    const unverified = afterRev1.find((i) => i.kind === 'unverified')!;
    expect(unverified).toBeDefined();
    expect(unverified.blocking).toBe(false);
    expect(unverified.checkId).toBe('P1-C2');
    expect(unverified.steps).toContain('Could not simulate offline mode.');

    // unverified_only stopped review is non-blocking
    const stopped = afterRev1.find((i) => i.kind === 'stopped_review')!;
    expect(stopped).toBeDefined();
    expect(stopped.blocking).toBe(false);

    // Subsequent clean review passes P1-C2 -> both unverified and stopped_review removed
    const review2 = makeReview(workspace.id, {
      id: 'rev_2',
      status: 'clean',
      clean: true,
      stopReason: null,
      rounds: [
        {
          round: 1,
          autoResults: [],
          tester: null,
          reviewer: null,
          reviewSessionId: 'sess_2',
          checks: [{ id: 'P1-C2', verdict: 'pass', evidence: 'src/cache.ts:42' }],
          findings: [],
          parseError: null,
          invalidFindings: 0,
          clean: true,
          diffHash: 'h2',
          fixChainId: null,
          startedAt: 400,
          finishedAt: 500,
        },
      ],
    });
    syncPhaseNeedsYou(db, { workspaceId: workspace.id, slug: 'offline-mode', phase, review: review2, now: 600 });
    const afterRev2 = db.listPlanNeedsYouItems({ workspaceId: workspace.id, slug: 'offline-mode', phaseId: 'P1' });
    expect(afterRev2.some((i) => i.kind === 'unverified')).toBe(false);
    expect(afterRev2.some((i) => i.kind === 'stopped_review')).toBe(false);
    expect(afterRev2.filter((i) => i.kind === 'you')).toHaveLength(2);
  });

  it('marks stopped reviews blocking for failed checks, blocking findings, paused fix chain, or merge failure', () => {
    const { db, workspace } = openMemoryDb();
    const phase = makePhase({ checks: [] });

    for (const stopReason of ['fix_chain_paused', 'merge_failed', 'max_rounds', 'repeated', 'no_changes'] as const) {
      const review = makeReview(workspace.id, { id: `rev_${stopReason}`, status: 'stopped', stopReason, stopMessage: 'Boom' });
      syncPhaseNeedsYou(db, { workspaceId: workspace.id, slug: 'offline-mode', phase, review });
      const items = db.listPlanNeedsYouItems({ workspaceId: workspace.id, slug: 'offline-mode', phaseId: 'P1' });
      const stopped = items.find((i) => i.kind === 'stopped_review')!;
      expect(stopped.blocking, stopReason).toBe(true);
      expect(stopped.steps, stopReason).toContain(stopReason);
      expect(stopped.steps, stopReason).toContain('Boom');
    }

    // Cancelled review without failures is non-blocking
    syncPhaseNeedsYou(db, {
      workspaceId: workspace.id,
      slug: 'offline-mode',
      phase,
      review: makeReview(workspace.id, { id: 'rev_cancel', status: 'stopped', stopReason: 'cancelled' }),
    });
    const cancelled = db.listPlanNeedsYouItems({ workspaceId: workspace.id, slug: 'offline-mode', phaseId: 'P1' })[0]!;
    expect(cancelled.blocking).toBe(false);
  });

  it('leaves existing review items intact when review is omitted (undefined)', () => {
    const { db, workspace } = openMemoryDb();
    const phase = makePhase();
    syncPhaseNeedsYou(db, {
      workspaceId: workspace.id,
      slug: 'offline-mode',
      phase,
      review: makeReview(workspace.id, { status: 'stopped', stopReason: 'merge_failed' }),
    });

    syncPhaseNeedsYou(db, { workspaceId: workspace.id, slug: 'offline-mode', phase });
    const items = db.listPlanNeedsYouItems({ workspaceId: workspace.id, slug: 'offline-mode', phaseId: 'P1' });
    expect(items.some((i) => i.kind === 'stopped_review')).toBe(true);
  });
});

describe('answerNeedsYouItem', () => {
  it('persists pass/later/fail and returns a fixJobSpec only on fail', () => {
    const { db, workspace } = openMemoryDb();
    const [item] = syncPhaseNeedsYou(db, {
      workspaceId: workspace.id,
      slug: 'offline-mode',
      phase: makePhase({ checks: [{ id: 'P1-C3', kind: 'you', blocking: true, text: 'Test offline reload', line: 1 }] }),
    });

    const failRes = answerNeedsYouItem(db, workspace.id, 'offline-mode', item!.id, 'fail', 'Reload shows blank screen');
    expect(failRes.item.status).toBe('failed');
    expect(failRes.item.note).toBe('Reload shows blank screen');
    expect(failRes.fixJobSpec).not.toBeNull();
    expect(failRes.fixJobSpec?.phaseId).toBe('P1');
    expect(failRes.fixJobSpec?.prompt).toContain('P1-C3');
    expect(failRes.fixJobSpec?.prompt).toContain('Test offline reload');
    expect(failRes.fixJobSpec?.prompt).toContain('Reload shows blank screen');

    const passRes = answerNeedsYouItem(db, workspace.id, 'offline-mode', item!.id, 'pass');
    expect(passRes.item.status).toBe('passed');
    expect(passRes.item.note).toBe('Reload shows blank screen');
    expect(passRes.fixJobSpec).toBeNull();

    expect(() =>
      answerNeedsYouItem(db, workspace.id, 'wrong-slug', item!.id, 'pass')
    ).toThrow(NeedsYouError);
  });
});

describe('getNextPhaseGate', () => {
  it('blocks on unresolved blocking items and when waiting items exceed threshold (default 5 and custom)', () => {
    const { db, workspace } = openMemoryDb();

    // 5 non-blocking items allowed at default threshold (5)
    const fiveChecks = Array.from({ length: 5 }, (_, idx) => ({
      id: `P1-C${idx + 1}`,
      kind: 'you' as const,
      blocking: false,
      text: `Manual check ${idx + 1}`,
      line: idx + 1,
    }));
    syncPhaseNeedsYou(db, {
      workspaceId: workspace.id,
      slug: 'plan-a',
      phase: makePhase({ checks: fiveChecks }),
    });
    const gateAtFive = getNextPhaseGate(db, workspace.id, 'plan-a');
    expect(gateAtFive.threshold).toBe(DEFAULT_NEEDS_YOU_THRESHOLD);
    expect(gateAtFive.waitingCount).toBe(5);
    expect(gateAtFive.blocked).toBe(false);

    // 6th item exceeds default threshold
    const sixChecks = [
      ...fiveChecks,
      { id: 'P1-C6', kind: 'you' as const, blocking: false, text: 'Manual check 6', line: 6 },
    ];
    syncPhaseNeedsYou(db, {
      workspaceId: workspace.id,
      slug: 'plan-a',
      phase: makePhase({ checks: sixChecks }),
    });
    const gateAtSix = getNextPhaseGate(db, workspace.id, 'plan-a');
    expect(gateAtSix.waitingCount).toBe(6);
    expect(gateAtSix.blocked).toBe(true);
    expect(gateAtSix.reasons[0]).toMatch(/limit of 5/);

    // Custom threshold allows 6
    db.setProjectPlanSettings(workspace.id, 'plan-a', { needsYouThreshold: 6 });
    expect(getNextPhaseGate(db, workspace.id, 'plan-a').blocked).toBe(false);

    // Adding one blocking item blocks even below threshold
    const blockingChecks = [
      { id: 'P1-C1', kind: 'you' as const, blocking: true, text: 'Critical check', line: 1 },
    ];
    const [blockingItem] = syncPhaseNeedsYou(db, {
      workspaceId: workspace.id,
      slug: 'plan-b',
      phase: makePhase({ checks: blockingChecks }),
    });
    const blockedGate = getNextPhaseGate(db, workspace.id, 'plan-b');
    expect(blockedGate.blocked).toBe(true);
    expect(blockedGate.blockingCount).toBe(1);

    // Passing the blocking item clears the gate
    answerNeedsYouItem(db, workspace.id, 'plan-b', blockingItem!.id, 'pass');
    expect(getNextPhaseGate(db, workspace.id, 'plan-b').blocked).toBe(false);
  });
});

describe('listPlanAttention', () => {
  it('aggregates unresolved Needs You items and unapproved commands across workspaces, blocking first', async () => {
    const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lc-plan-att-'));
    dirs.push(repoDir);
    await fs.mkdir(path.join(repoDir, 'docs', 'plans'), { recursive: true });
    await fs.writeFile(
      path.join(repoDir, 'docs', 'plans', 'alpha.md'),
      '# Alpha Plan\n\n## Phases\n\n### P1: Ship alpha\n- Goal: Ship it\n- P1-C1 [you, blocking]: Check login.\n',
      'utf8'
    );

    const db = new LocalCodeDatabase(':memory:');
    dbs.push(db);
    const ws1 = db.createOrOpenWorkspace(repoDir);
    const ws2 = db.createOrOpenWorkspace('/tmp/lc-ny-ws2');

    syncPhaseNeedsYou(db, {
      workspaceId: ws1.id,
      slug: 'alpha',
      phase: makePhase({
        id: 'P1',
        title: 'Ship alpha',
        checks: [{ id: 'P1-C1', kind: 'you', blocking: true, text: 'Check login.', line: 5 }],
      }),
      now: 100,
    });
    db.saveProjectPlanReview(
      makeReview(ws2.id, {
        id: 'rev_wait',
        slug: 'beta',
        phaseId: 'P2',
        status: 'awaiting_approval',
        stopReason: null,
        updatedAt: 500,
      })
    );

    const summaries = listPlanAttention(db, [ws1, ws2], (ws) =>
      ws.id === ws2.id
        ? {
            beta: [
              { checkId: 'P2-C1', command: 'pnpm test', commandHash: 'h1', phaseId: 'P2' },
            ],
          }
        : {}
    );

    expect(summaries).toHaveLength(2);
    // Blocking item comes first
    expect(summaries[0]!.workspaceId).toBe(ws1.id);
    expect(summaries[0]!.slug).toBe('alpha');
    expect(summaries[0]!.planTitle).toBe('Alpha Plan');
    expect(summaries[0]!.phaseTitle).toBe('Ship alpha');
    expect(summaries[0]!.blockingCount).toBe(1);
    expect(summaries[0]!.reason).toMatch(/1 blocking item/);

    // Awaiting approval review comes second
    expect(summaries[1]!.workspaceId).toBe(ws2.id);
    expect(summaries[1]!.slug).toBe('beta');
    expect(summaries[1]!.unapprovedCommandCount).toBe(1);
    expect(summaries[1]!.reviewStatus).toBe('awaiting_approval');
    expect(summaries[1]!.reason).toMatch(/1 command awaiting approval/);
  });
});
