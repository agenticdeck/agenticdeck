import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  hashPlanCommand,
  MAX_PHASE_REVIEW_ROUNDS,
  type NeedsYouItem,
  type PhaseReviewRun,
  type ProjectPlanRun,
  type ProjectPlanUpdateProposal,
} from '@local-code/core';
import { LocalCodeDatabase, type ProjectPlanTesterRun } from '../src/db/database.js';
import { derivePhaseState } from '../src/runtime/project-plan-state.js';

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

function openMemoryDb(): { db: LocalCodeDatabase; workspaceId: string } {
  const db = new LocalCodeDatabase(':memory:');
  dbs.push(db);
  const ws = db.createOrOpenWorkspace('/tmp/lc-test-repo');
  return { db, workspaceId: ws.id };
}

function makeReview(workspaceId: string, overrides: Partial<PhaseReviewRun> = {}): PhaseReviewRun {
  return {
    id: overrides.id ?? 'rev_1',
    workspaceId,
    slug: overrides.slug ?? 'offline-mode',
    phaseId: overrides.phaseId ?? 'P1',
    triggerChainId: overrides.triggerChainId ?? 'chain_1',
    baseSha: overrides.baseSha ?? 'abc1234',
    round: overrides.round ?? 1,
    maxRounds: overrides.maxRounds ?? MAX_PHASE_REVIEW_ROUNDS,
    status: overrides.status ?? 'reviewing',
    stopReason: overrides.stopReason ?? null,
    stopMessage: overrides.stopMessage ?? null,
    clean: overrides.clean ?? false,
    rounds: overrides.rounds ?? [
      {
        round: 1,
        autoResults: [
          {
            checkId: 'P1-C1',
            command: 'pnpm test',
            commandHash: hashPlanCommand('pnpm test'),
            ok: true,
            exitCode: 0,
            output: 'ok',
            timedOut: false,
            deniedByRule: false,
            durationMs: 120,
            finishedAt: 1000,
          },
        ],
        tester: null,
        reviewer: {
          backend: 'codex',
          model: null,
          effort: null,
          sameAgentFallback: false,
          fallbackReason: null,
        },
        reviewSessionId: 'sess_rev_1',
        checks: [{ id: 'P1-C2', verdict: 'pass', evidence: 'src/cache.ts:12' }],
        findings: [],
        parseError: null,
        invalidFindings: 0,
        clean: true,
        diffHash: 'diffhash1',
        fixChainId: null,
        startedAt: 900,
        finishedAt: 1100,
      },
    ],
    fixChainIds: overrides.fixChainIds ?? [],
    seenFindingKeys: overrides.seenFindingKeys ?? [],
    seenBlockers: overrides.seenBlockers ?? [],
    lastDiffHash: overrides.lastDiffHash ?? 'diffhash1',
    createdAt: overrides.createdAt ?? 1000,
    updatedAt: overrides.updatedAt ?? 1100,
  };
}

function makeNeedsYou(workspaceId: string, overrides: Partial<NeedsYouItem> = {}): NeedsYouItem {
  return {
    id: overrides.id ?? 'ny_1',
    workspaceId,
    slug: overrides.slug ?? 'offline-mode',
    phaseId: overrides.phaseId ?? 'P1',
    kind: overrides.kind ?? 'you',
    checkId: overrides.checkId ?? 'P1-C4',
    reviewId: overrides.reviewId ?? 'rev_1',
    title: overrides.title ?? 'Verify offline load',
    steps: overrides.steps ?? 'Disable Wi-Fi and reload app.',
    blocking: overrides.blocking ?? true,
    status: overrides.status ?? 'waiting',
    note: overrides.note ?? null,
    fixChainId: overrides.fixChainId ?? null,
    createdAt: overrides.createdAt ?? 1000,
    updatedAt: overrides.updatedAt ?? 1000,
  };
}

function makePlanRun(workspaceId: string, overrides: Partial<ProjectPlanRun> = {}): ProjectPlanRun {
  return {
    id: overrides.id ?? 'prun_1',
    workspaceId,
    slug: overrides.slug ?? 'offline-mode',
    status: overrides.status ?? 'running',
    stage: overrides.stage !== undefined ? overrides.stage : 'drafting_jobs',
    currentPhaseId: overrides.currentPhaseId !== undefined ? overrides.currentPhaseId : 'P1',
    currentSessionId: overrides.currentSessionId ?? null,
    currentChainId: overrides.currentChainId ?? null,
    currentReviewId: overrides.currentReviewId ?? null,
    agent: overrides.agent ?? {
      backend: 'claude-code',
      modelId: null,
      claudeModel: 'sonnet',
      antigravityModel: null,
      codexModel: null,
      thinkingMode: 'default',
    },
    ...(overrides.chainOptions ? { chainOptions: overrides.chainOptions } : {}),
    jobsUsed: overrides.jobsUsed ?? 0,
    runningMs: overrides.runningMs ?? 0,
    maxJobs: overrides.maxJobs ?? 40,
    maxRunningMinutes: overrides.maxRunningMinutes ?? 240,
    stopReason: overrides.stopReason ?? null,
    stopMessage: overrides.stopMessage ?? null,
    activeSince: overrides.activeSince !== undefined ? overrides.activeSince : 1000,
    startedAt: overrides.startedAt ?? 1000,
    updatedAt: overrides.updatedAt ?? 1000,
    finishedAt: overrides.finishedAt ?? null,
  };
}

function makeProposal(
  workspaceId: string,
  overrides: Partial<ProjectPlanUpdateProposal> = {},
): ProjectPlanUpdateProposal {
  return {
    id: overrides.id ?? 'prop_1',
    workspaceId,
    slug: overrides.slug ?? 'offline-mode',
    afterPhaseId: overrides.afterPhaseId ?? 'P1',
    runId: overrides.runId ?? 'prun_1',
    sessionId: overrides.sessionId ?? 'sess_prop_1',
    status: overrides.status ?? 'pending',
    summary: overrides.summary ?? 'Tighten P2 scope',
    baseRevision: overrides.baseRevision ?? 'rev_abc',
    proposedContent: overrides.proposedContent ?? '# Plan\n## P1: One\n## P2: Two updated\n',
    diff: overrides.diff ?? '--- a/docs/plans/offline-mode.md\n+++ b/docs/plans/offline-mode.md\n@@ -1 +1 @@\n-old\n+new\n',
    changedPhaseIds: overrides.changedPhaseIds ?? ['P2'],
    error: overrides.error ?? null,
    createdAt: overrides.createdAt ?? 1000,
    updatedAt: overrides.updatedAt ?? 1000,
    decidedAt: overrides.decidedAt ?? null,
  };
}

describe('project plan review SQLite persistence', () => {
  it('stores, checks, updates, and lists approved auto commands', () => {
    const { db, workspaceId } = openMemoryDb();
    const hash1 = hashPlanCommand('pnpm test');
    const hash2 = hashPlanCommand('pnpm typecheck');

    expect(db.isPlanCommandApproved(workspaceId, 'offline-mode', hash1)).toBe(false);
    expect(db.listApprovedPlanCommands(workspaceId, 'offline-mode')).toEqual([]);

    const saved = db.approvePlanCommand({
      workspaceId,
      slug: 'offline-mode',
      commandHash: hash1,
      commandText: 'pnpm test',
      approvedAt: 100,
    });
    expect(saved).toEqual({
      workspaceId,
      slug: 'offline-mode',
      commandHash: hash1,
      commandText: 'pnpm test',
      approvedAt: 100,
    });
    expect(db.isPlanCommandApproved(workspaceId, 'offline-mode', hash1)).toBe(true);
    expect(db.isPlanCommandApproved(workspaceId, 'other-plan', hash1)).toBe(false);

    db.approvePlanCommand({
      workspaceId,
      slug: 'offline-mode',
      commandHash: hash2,
      commandText: 'pnpm typecheck',
      approvedAt: 200,
    });
    // Re-approving same hash updates timestamp without duplicating
    db.approvePlanCommand({
      workspaceId,
      slug: 'offline-mode',
      commandHash: hash1,
      commandText: 'pnpm test',
      approvedAt: 300,
    });

    const list = db.listApprovedPlanCommands(workspaceId, 'offline-mode');
    expect(list.map((c) => [c.commandText, c.approvedAt])).toEqual([
      ['pnpm typecheck', 200],
      ['pnpm test', 300],
    ]);
    expect(db.listApprovedPlanCommands(workspaceId)).toHaveLength(2);
  });

  it('returns default plan settings and persists updates', () => {
    const { db, workspaceId } = openMemoryDb();

    expect(db.getProjectPlanSettings(workspaceId, 'offline-mode')).toEqual({
      testerEnabled: false,
      needsYouThreshold: 5,
      maxJobs: 40,
      maxRunningMinutes: 240,
      proposePlanUpdates: true,
    });

    const updated = db.setProjectPlanSettings(workspaceId, 'offline-mode', { testerEnabled: true }, 500);
    expect(updated).toEqual({
      testerEnabled: true,
      needsYouThreshold: 5,
      maxJobs: 40,
      maxRunningMinutes: 240,
      proposePlanUpdates: true,
    });

    const updated2 = db.setProjectPlanSettings(workspaceId, 'offline-mode', { needsYouThreshold: 2 }, 600);
    expect(updated2).toEqual({
      testerEnabled: true,
      needsYouThreshold: 2,
      maxJobs: 40,
      maxRunningMinutes: 240,
      proposePlanUpdates: true,
    });
    expect(db.getProjectPlanSettings(workspaceId, 'offline-mode')).toEqual({
      testerEnabled: true,
      needsYouThreshold: 2,
      maxJobs: 40,
      maxRunningMinutes: 240,
      proposePlanUpdates: true,
    });
  });

  it('saves, fetches, updates, and filters phase review runs', () => {
    const { db, workspaceId } = openMemoryDb();
    const r1 = makeReview(workspaceId, { id: 'rev_1', triggerChainId: 'chain_1', status: 'reviewing', createdAt: 1000 });
    const r2 = makeReview(workspaceId, {
      id: 'rev_2',
      phaseId: 'P2',
      triggerChainId: 'chain_2',
      status: 'clean',
      clean: true,
      createdAt: 2000,
    });
    const r3 = makeReview(workspaceId, {
      id: 'rev_3',
      slug: 'other-plan',
      triggerChainId: 'chain_3',
      status: 'stopped',
      stopReason: 'max_rounds',
      createdAt: 3000,
    });

    db.saveProjectPlanReview(r1);
    db.saveProjectPlanReview(r2);
    db.saveProjectPlanReview(r3);

    expect(db.getProjectPlanReview('rev_1')).toEqual(r1);
    expect(db.getProjectPlanReview('missing')).toBeNull();
    expect(db.getProjectPlanReviewByTriggerChain('chain_2')).toEqual(r2);
    expect(db.getProjectPlanReviewByTriggerChain('unknown')).toBeNull();

    // Update existing review
    const r1Updated: PhaseReviewRun = { ...r1, status: 'fixing', round: 2, updatedAt: 1500 };
    db.saveProjectPlanReview(r1Updated);
    expect(db.getProjectPlanReview('rev_1')?.status).toBe('fixing');
    expect(db.getProjectPlanReview('rev_1')?.round).toBe(2);

    expect(db.listProjectPlanReviews({ workspaceId, slug: 'offline-mode' }).map((r) => r.id)).toEqual([
      'rev_2',
      'rev_1',
    ]);
    expect(db.listProjectPlanReviews({ workspaceId, slug: 'offline-mode', phaseId: 'P1' }).map((r) => r.id)).toEqual([
      'rev_1',
    ]);
    expect(db.listProjectPlanReviews({ activeOnly: true }).map((r) => r.id)).toEqual(['rev_1']);
    expect(db.listProjectPlanReviews({ status: ['clean', 'stopped'] }).map((r) => r.id)).toEqual(['rev_3', 'rev_2']);
  });

  it('tracks active throwaway tester runs for crash recovery', () => {
    const { db, workspaceId } = openMemoryDb();
    const run1: ProjectPlanTesterRun = {
      id: 'test_1',
      workspaceId,
      reviewId: 'rev_1',
      worktreePath: '/tmp/wt-1',
      tempDataDir: '/tmp/data-1',
      branchName: 'agenticdeck-tester/test_1',
      createdAt: 100,
    };
    const run2: ProjectPlanTesterRun = {
      id: 'test_2',
      workspaceId,
      reviewId: 'rev_2',
      worktreePath: '/tmp/wt-2',
      tempDataDir: '/tmp/data-2',
      branchName: 'agenticdeck-tester/test_2',
      createdAt: 200,
    };

    db.insertPlanTesterRun(run1);
    db.insertPlanTesterRun(run2);
    expect(db.listPlanTesterRuns()).toEqual([run1, run2]);
    expect(db.listPlanTesterRuns({ reviewId: 'rev_2' })).toEqual([run2]);

    expect(db.deletePlanTesterRun('test_1')).toBe(true);
    expect(db.deletePlanTesterRun('test_1')).toBe(false);
    expect(db.listPlanTesterRuns({ workspaceId })).toEqual([run2]);
  });

  it('upserts, lists, updates status, and deletes Needs You items per phase', () => {
    const { db, workspaceId } = openMemoryDb();
    const ny1 = makeNeedsYou(workspaceId, { id: 'ny_1', phaseId: 'P1', blocking: true, status: 'waiting', createdAt: 100 });
    const ny2 = makeNeedsYou(workspaceId, {
      id: 'ny_2',
      phaseId: 'P1',
      kind: 'unverified',
      checkId: 'P1-C2',
      blocking: false,
      status: 'waiting',
      createdAt: 200,
    });
    const ny3 = makeNeedsYou(workspaceId, {
      id: 'ny_3',
      phaseId: 'P2',
      kind: 'stopped_review',
      checkId: null,
      blocking: false,
      status: 'later',
      createdAt: 300,
    });

    db.upsertPlanNeedsYouItem(ny1);
    db.upsertPlanNeedsYouItem(ny2);
    db.upsertPlanNeedsYouItem(ny3);

    expect(db.getPlanNeedsYouItem('ny_1')).toEqual(ny1);
    expect(db.getPlanNeedsYouItem('missing')).toBeNull();

    const updated = db.updatePlanNeedsYouStatus('ny_1', {
      status: 'passed',
      note: 'Tested on Steam Deck',
      updatedAt: 500,
    });
    expect(updated).toMatchObject({
      id: 'ny_1',
      status: 'passed',
      note: 'Tested on Steam Deck',
      updatedAt: 500,
    });
    expect(db.updatePlanNeedsYouStatus('missing', { status: 'passed' })).toBeNull();

    const failed = db.updatePlanNeedsYouStatus('ny_2', {
      status: 'failed',
      fixChainId: 'chain_fix_1',
      updatedAt: 600,
    });
    expect(failed?.fixChainId).toBe('chain_fix_1');

    expect(db.listPlanNeedsYouItems({ workspaceId, slug: 'offline-mode', unresolvedOnly: true }).map((i) => i.id)).toEqual([
      'ny_2',
      'ny_3',
    ]);
    expect(db.listPlanNeedsYouItems({ workspaceId, slug: 'offline-mode', phaseId: 'P1' }).map((i) => i.id)).toEqual([
      'ny_1',
      'ny_2',
    ]);

    expect(db.deletePlanNeedsYouForPhase(workspaceId, 'offline-mode', 'P1')).toBe(2);
    expect(db.listPlanNeedsYouItems({ workspaceId, slug: 'offline-mode' }).map((i) => i.id)).toEqual(['ny_3']);
  });

  it('cascades workspace deletion across all five new tables', () => {
    const { db, workspaceId } = openMemoryDb();
    db.approvePlanCommand({
      workspaceId,
      slug: 'offline-mode',
      commandHash: hashPlanCommand('pnpm test'),
      commandText: 'pnpm test',
    });
    db.setProjectPlanSettings(workspaceId, 'offline-mode', { testerEnabled: true, needsYouThreshold: 3 });
    db.saveProjectPlanReview(makeReview(workspaceId));
    db.insertPlanTesterRun({
      id: 'test_1',
      workspaceId,
      reviewId: 'rev_1',
      worktreePath: '/tmp/wt',
      tempDataDir: '/tmp/data',
      branchName: 'agenticdeck-tester/test_1',
      createdAt: 100,
    });
    db.upsertPlanNeedsYouItem(makeNeedsYou(workspaceId));
    db.saveProjectPlanRun(makePlanRun(workspaceId));
    db.saveProjectPlanProposal(makeProposal(workspaceId));

    db.deleteWorkspace(workspaceId);

    expect(db.listApprovedPlanCommands(workspaceId)).toEqual([]);
    expect(db.getProjectPlanSettings(workspaceId, 'offline-mode')).toEqual({
      testerEnabled: false,
      needsYouThreshold: 5,
      maxJobs: 40,
      maxRunningMinutes: 240,
      proposePlanUpdates: true,
    });
    expect(db.listProjectPlanReviews({ workspaceId })).toEqual([]);
    expect(db.listPlanTesterRuns({ workspaceId })).toEqual([]);
    expect(db.listPlanNeedsYouItems({ workspaceId })).toEqual([]);
    expect(db.listProjectPlanRuns({ workspaceId })).toEqual([]);
    expect(db.listProjectPlanProposals({ workspaceId })).toEqual([]);
  });

  it('saves, fetches, updates, and filters hands-off plan runs and update proposals', () => {
    const { db, workspaceId } = openMemoryDb();
    const run1 = makePlanRun(workspaceId, { id: 'prun_1', status: 'stopped', stage: null, stopReason: 'user', startedAt: 1000 });
    const run2 = makePlanRun(workspaceId, { id: 'prun_2', status: 'running', stage: 'running_chain', startedAt: 2000 });
    const run3 = makePlanRun(workspaceId, { id: 'prun_3', slug: 'other-plan', status: 'completed', stage: null, startedAt: 3000 });

    db.saveProjectPlanRun(run1);
    db.saveProjectPlanRun(run2);
    db.saveProjectPlanRun(run3);

    expect(db.getProjectPlanRun('prun_2')).toEqual(run2);
    expect(db.getProjectPlanRun('missing')).toBeNull();
    expect(db.getLatestProjectPlanRun(workspaceId, 'offline-mode')).toEqual(run2);
    expect(db.getLatestProjectPlanRun(workspaceId, 'missing')).toBeNull();
    expect(db.listProjectPlanRuns({ workspaceId, slug: 'offline-mode' }).map((r) => r.id)).toEqual(['prun_2', 'prun_1']);
    expect(db.listProjectPlanRuns({ activeOnly: true }).map((r) => r.id)).toEqual(['prun_2']);

    // Update existing run
    const updatedRun2: ProjectPlanRun = { ...run2, jobsUsed: 4, stage: 'reviewing', updatedAt: 2500 };
    db.saveProjectPlanRun(updatedRun2);
    expect(db.getProjectPlanRun('prun_2')?.jobsUsed).toBe(4);
    expect(db.getProjectPlanRun('prun_2')?.stage).toBe('reviewing');

    const prop1 = makeProposal(workspaceId, { id: 'prop_1', status: 'pending', createdAt: 1000 });
    const prop2 = makeProposal(workspaceId, { id: 'prop_2', status: 'accepted', createdAt: 2000, decidedAt: 2100 });
    const prop3 = makeProposal(workspaceId, { id: 'prop_3', slug: 'other-plan', status: 'rejected', createdAt: 3000 });

    db.saveProjectPlanProposal(prop1);
    db.saveProjectPlanProposal(prop2);
    db.saveProjectPlanProposal(prop3);

    expect(db.getProjectPlanProposal('prop_1')).toEqual(prop1);
    expect(db.getProjectPlanProposal('missing')).toBeNull();
    expect(db.listProjectPlanProposals({ workspaceId, slug: 'offline-mode' }).map((p) => p.id)).toEqual(['prop_2', 'prop_1']);
    expect(db.listProjectPlanProposals({ status: 'pending' }).map((p) => p.id)).toEqual(['prop_1']);
    expect(db.listProjectPlanProposals({ status: ['accepted', 'rejected'] }).map((p) => p.id)).toEqual(['prop_3', 'prop_2']);

    const updatedProp1: ProjectPlanUpdateProposal = { ...prop1, status: 'rejected', updatedAt: 1500, decidedAt: 1500 };
    db.saveProjectPlanProposal(updatedProp1);
    expect(db.getProjectPlanProposal('prop_1')?.status).toBe('rejected');
  });

  it('runs migrations idempotently across database reopens in a temp directory', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lc-plan-db-'));
    dirs.push(dir);
    const dbPath = path.join(dir, 'state.db');

    const db1 = new LocalCodeDatabase(dbPath);
    const ws = db1.createOrOpenWorkspace(path.join(dir, 'repo'));
    db1.approvePlanCommand({
      workspaceId: ws.id,
      slug: 'p',
      commandHash: hashPlanCommand('pnpm test'),
      commandText: 'pnpm test',
      approvedAt: 123,
    });
    db1.setProjectPlanSettings(ws.id, 'p', { testerEnabled: true, needsYouThreshold: 7 }, 124);
    db1.saveProjectPlanReview(makeReview(ws.id, { slug: 'p' }));
    db1.insertPlanTesterRun({
      id: 't1',
      workspaceId: ws.id,
      reviewId: 'rev_1',
      worktreePath: '/tmp/wt',
      tempDataDir: '/tmp/data',
      branchName: 'b1',
      createdAt: 125,
    });
    db1.upsertPlanNeedsYouItem(makeNeedsYou(ws.id, { slug: 'p' }));
    db1.saveProjectPlanRun(makePlanRun(ws.id, { id: 'prun_reopen', slug: 'p' }));
    db1.saveProjectPlanProposal(makeProposal(ws.id, { id: 'prop_reopen', slug: 'p' }));
    db1.close();

    // Reopen triggers migrate() again on existing tables
    const db2 = new LocalCodeDatabase(dbPath);
    dbs.push(db2);
    expect(db2.isPlanCommandApproved(ws.id, 'p', hashPlanCommand('pnpm test'))).toBe(true);
    expect(db2.getProjectPlanSettings(ws.id, 'p')).toEqual({
      testerEnabled: true,
      needsYouThreshold: 7,
      maxJobs: 40,
      maxRunningMinutes: 240,
      proposePlanUpdates: true,
    });
    expect(db2.getProjectPlanReview('rev_1')?.slug).toBe('p');
    expect(db2.listPlanTesterRuns({ workspaceId: ws.id })).toHaveLength(1);
    expect(db2.getPlanNeedsYouItem('ny_1')?.title).toBe('Verify offline load');
    expect(db2.getProjectPlanRun('prun_reopen')?.slug).toBe('p');
    expect(db2.getProjectPlanProposal('prop_reopen')?.slug).toBe('p');
  });

  it('derives reviewing phase state when an active review is in progress', () => {
    expect(
      derivePhaseState({
        status: { state: 'open' },
        chains: [{ status: 'done', createdAt: 100 }],
        drafting: false,
        jobListAt: null,
        reviewing: true,
      }),
    ).toBe('reviewing');
    expect(
      derivePhaseState({
        status: { state: 'done', date: '2026-12-31' },
        chains: [],
        drafting: false,
        jobListAt: null,
        reviewing: true,
      }),
    ).toBe('done');
  });
});
