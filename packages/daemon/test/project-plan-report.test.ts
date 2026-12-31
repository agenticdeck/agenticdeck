import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  hashPlanCommand,
  MAX_PHASE_REVIEW_ROUNDS,
  runGit,
  type NeedsYouItem,
  type PhaseReviewRun,
} from '@local-code/core';
import { LocalCodeDatabase } from '../src/db/database.js';
import type { JobChain } from '../src/runtime/job-chains.js';
import { buildPhaseReport } from '../src/runtime/project-plan-report.js';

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

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

async function initRepo(dir: string): Promise<string> {
  await runGit(['init', '-b', 'main'], { cwd: dir });
  await runGit(['config', 'user.email', 'test@example.com'], { cwd: dir });
  await runGit(['config', 'user.name', 'Test User'], { cwd: dir });
  await runGit(['config', 'core.autocrlf', 'false'], { cwd: dir });

  await fs.mkdir(path.join(dir, 'docs', 'plans'), { recursive: true });
  await fs.writeFile(path.join(dir, 'keep.txt'), 'line 1\nline 2\n', 'utf8');
  await fs.writeFile(path.join(dir, 'old.txt'), 'to delete\n', 'utf8');
  await fs.writeFile(path.join(dir, 'rename-me.txt'), 'same content\n', 'utf8');
  await fs.writeFile(
    path.join(dir, 'docs', 'plans', 'demo.md'),
    [
      '# Demo Plan',
      '',
      '## Phases',
      '',
      '### P1: Reporting',
      '',
      '- Status: open',
      '- Continue: when-clean',
      '',
      '**Goal:** Generate accurate reports.',
      '',
      '**Done when:**',
      '',
      '- P1-C1 [auto]: `pnpm typecheck`',
      '- P1-C2 [auto]: `pnpm test`',
      '- P1-C3 [auto]: `pnpm lint`',
      '- P1-C4 [review]: Changes are minimal and clear.',
      '- P1-C5 [review]: Edge cases are covered.',
      '- P1-C6 [you]: Visually check the summary.',
      '- P1-C7 [you]: Verify keyboard navigation.',
      '- P1-C8 [you]: Confirm wording with team.',
      '',
    ].join('\n'),
    'utf8'
  );
  await runGit(['add', '-A'], { cwd: dir });
  await runGit(['commit', '-m', 'chore: initial commit'], { cwd: dir });
  return (await runGit(['rev-parse', 'HEAD'], { cwd: dir })).stdout.trim();
}

function makeChain(
  workspaceId: string,
  overrides: Partial<JobChain> & { id: string; jobs: JobChain['jobs'] }
): JobChain {
  return {
    workspaceId,
    sourceSessionId: null,
    title: overrides.title ?? 'Chain',
    planLink: overrides.planLink ?? { slug: 'demo', phaseId: 'P1', planTitle: 'Demo Plan' },
    status: overrides.status ?? 'done',
    pauseReason: null,
    pauseMessage: null,
    resumeAt: null,
    autoResume: false,
    allowAgentFallback: false,
    fallbackAgents: [],
    allowParallel: false,
    maxParallel: 1,
    deliveryMode: 'branch',
    pauseRequested: false,
    defaults: {
      backend: 'codex',
      modelId: null,
      claudeModel: null,
      antigravityModel: null,
      codexModel: null,
      thinkingMode: 'default',
      approvalMode: 'auto-edit',
      enabledMcpServers: [],
    },
    createdAt: overrides.createdAt ?? 1000,
    updatedAt: overrides.updatedAt ?? 2000,
    ...overrides,
  };
}

function makeJob(overrides: Partial<JobChain['jobs'][number]> & { id: string }): JobChain['jobs'][number] {
  return {
    title: overrides.title ?? overrides.id,
    prompt: 'Do work',
    status: overrides.status ?? 'done',
    sessionId: overrides.sessionId ?? null,
    turnId: overrides.turnId ?? null,
    commitSha: overrides.commitSha ?? null,
    reason: null,
    message: null,
    startedAt: overrides.startedAt ?? null,
    finishedAt: overrides.finishedAt ?? null,
    attempts: 1,
    dependsOn: [],
    backend: overrides.backend ?? 'codex',
    modelId: null,
    claudeModel: null,
    antigravityModel: null,
    codexModel: null,
    thinkingMode: 'default',
    approvalMode: 'auto-edit',
    enabledMcpServers: [],
    ...overrides,
  };
}

describe('buildPhaseReport', () => {
  it('builds a full report with git changes, check evidence, unverified items, open findings, time, usage, and quota deltas', async () => {
    const repo = await makeTempDir('lc-phase-report-');
    const baseSha = await initRepo(repo);

    // Phase commits: add, modify, delete, rename
    await fs.writeFile(path.join(repo, 'added.ts'), 'export const a = 1;\nexport const b = 2;\n', 'utf8');
    await fs.writeFile(path.join(repo, 'keep.txt'), 'line 1\nline 2 updated\nline 3\n', 'utf8');
    await runGit(['add', '-A'], { cwd: repo });
    await runGit(['commit', '-m', 'feat: add module and update keep'], { cwd: repo });
    const commit1 = (await runGit(['rev-parse', 'HEAD'], { cwd: repo })).stdout.trim();

    await fs.rm(path.join(repo, 'old.txt'));
    await runGit(['mv', 'rename-me.txt', 'renamed.txt'], { cwd: repo });
    await runGit(['add', '-A'], { cwd: repo });
    await runGit(['commit', '-m', 'refactor: delete old and rename file'], { cwd: repo });
    const commit2 = (await runGit(['rev-parse', 'HEAD'], { cwd: repo })).stdout.trim();

    const db = new LocalCodeDatabase(':memory:');
    dbs.push(db);
    const ws = db.createOrOpenWorkspace(repo);

    // Job-list chat with assistant message + usage + run sample
    const jobsSession = db.createSession({ workspaceId: ws.id, title: 'Jobs: Demo · P1', backend: 'claude-code' });
    db.addProjectPlanChat({
      sessionId: jobsSession.id,
      workspaceId: ws.id,
      kind: 'jobs',
      slug: 'demo',
      phaseId: 'P1',
      createdAt: 1000,
    });
    db.insertMessage({
      id: 'msg_jobs_1',
      sessionId: jobsSession.id,
      turnId: 'turn_jobs_1',
      role: 'assistant',
      content: '```job\n# Job 1\n```',
      createdAt: 1500,
    });
    db.saveTurnUsage(jobsSession.id, 'turn_jobs_1', {
      inputTokens: 1000,
      outputTokens: 300,
      cachedInputTokens: 200,
      costUsd: 0.05,
    });

    // Phase chain + fix chain
    const job1Session = db.createSession({ workspaceId: ws.id, title: 'Job 1', backend: 'codex' });
    const fixSession = db.createSession({ workspaceId: ws.id, title: 'Fix 1', backend: 'codex' });
    const revSession = db.createSession({ workspaceId: ws.id, title: 'Review 1', backend: 'claude-code' });
    db.saveTurnUsage(job1Session.id, 'turn_job_1', {
      inputTokens: 2000,
      outputTokens: 500,
      costUsd: 0.12,
    });
    db.saveTurnUsage(revSession.id, 'turn_rev_1', {
      inputTokens: 1500,
      outputTokens: 400,
      costUsd: 0.08,
    });

    const phaseChain = makeChain(ws.id, {
      id: 'chain_main',
      createdAt: 2000,
      updatedAt: 9000,
      jobs: [
        makeJob({
          id: 'j1',
          sessionId: job1Session.id,
          turnId: 'turn_job_1',
          baseSha,
          commitSha: commit1,
          commits: [commit1],
          startedAt: 2000,
          finishedAt: 7000,
        }),
        makeJob({
          id: 'j2',
          turnId: null,
          commitSha: commit2,
          commits: [commit2],
          startedAt: 7000,
          finishedAt: 9000,
        }),
      ],
    });

    const fixChain = makeChain(ws.id, {
      id: 'chain_fix',
      createdAt: 12000,
      updatedAt: 15000,
      jobs: [
        makeJob({
          id: 'f1',
          sessionId: fixSession.id,
          turnId: 'turn_fix_1',
          commitSha: commit2,
          commits: [commit2],
          startedAt: 12000,
          finishedAt: 15000,
        }),
      ],
    });

    // Review run with auto results (P1-C1 pass, P1-C2 fail, P1-C3 missing/unrun),
    // tester duration, review verdicts (P1-C4 pass, P1-C5 unverified), and open finding.
    const review: PhaseReviewRun = {
      id: 'rev_1',
      workspaceId: ws.id,
      slug: 'demo',
      phaseId: 'P1',
      triggerChainId: 'chain_main',
      baseSha,
      round: 1,
      maxRounds: MAX_PHASE_REVIEW_ROUNDS,
      status: 'stopped',
      stopReason: 'max_rounds',
      stopMessage: 'Hit max review rounds.',
      clean: false,
      rounds: [
        {
          round: 1,
          autoResults: [
            {
              checkId: 'P1-C1',
              command: 'pnpm typecheck',
              commandHash: hashPlanCommand('pnpm typecheck'),
              ok: true,
              exitCode: 0,
              output: 'ok',
              timedOut: false,
              deniedByRule: false,
              durationMs: 400,
              finishedAt: 10000,
            },
            {
              checkId: 'P1-C2',
              command: 'pnpm test',
              commandHash: hashPlanCommand('pnpm test'),
              ok: false,
              exitCode: 1,
              output: '1 failed',
              timedOut: false,
              deniedByRule: false,
              durationMs: 800,
              finishedAt: 10800,
            },
          ],
          tester: {
            ok: true,
            summary: 'Smoke test passed',
            output: 'all good',
            timedOut: false,
            durationMs: 600,
            error: null,
          },
          reviewer: {
            backend: 'claude-code',
            model: null,
            effort: null,
            sameAgentFallback: false,
            fallbackReason: null,
          },
          reviewSessionId: revSession.id,
          reviewTurnId: 'turn_rev_1',
          checks: [
            { id: 'P1-C4', verdict: 'pass', evidence: 'added.ts:1 looks clean' },
            { id: 'P1-C5', verdict: 'unverified', evidence: 'Missing edge-case test' },
          ],
          findings: [
            { file: 'added.ts', line: 2, severity: 'major', summary: 'Exported constant b is unused' },
          ],
          parseError: null,
          invalidFindings: 0,
          clean: false,
          diffHash: 'hash_1',
          fixChainId: 'chain_fix',
          startedAt: 9500,
          finishedAt: 16000,
        },
      ],
      fixChainIds: ['chain_fix'],
      seenFindingKeys: ['P1-C2'],
      seenBlockers: [],
      lastDiffHash: 'hash_1',
      createdAt: 9500,
      updatedAt: 16000,
    };
    db.saveProjectPlanReview(review);

    // Needs you items: P1-C6 passed, P1-C7 waiting, P1-C8 missing, plus stopped_review
    const needsYouItems: NeedsYouItem[] = [
      {
        id: 'ny_1',
        workspaceId: ws.id,
        slug: 'demo',
        phaseId: 'P1',
        kind: 'you',
        checkId: 'P1-C6',
        reviewId: null,
        title: 'Visual check',
        steps: 'Open report',
        blocking: false,
        status: 'passed',
        note: 'Looks sharp',
        fixChainId: null,
        createdAt: 1000,
        updatedAt: 16500,
      },
      {
        id: 'ny_2',
        workspaceId: ws.id,
        slug: 'demo',
        phaseId: 'P1',
        kind: 'you',
        checkId: 'P1-C7',
        reviewId: null,
        title: 'Keyboard nav',
        steps: 'Tab through items',
        blocking: true,
        status: 'waiting',
        note: 'Need to test later',
        fixChainId: null,
        createdAt: 1000,
        updatedAt: 16500,
      },
      {
        id: 'ny_3',
        workspaceId: ws.id,
        slug: 'demo',
        phaseId: 'P1',
        kind: 'stopped_review',
        checkId: null,
        reviewId: 'rev_1',
        title: 'Review stopped',
        steps: 'Fix remaining findings',
        blocking: true,
        status: 'waiting',
        note: null,
        fixChainId: null,
        createdAt: 16000,
        updatedAt: 16000,
      },
    ];
    for (const item of needsYouItems) db.upsertPlanNeedsYouItem(item);

    // Run samples: usable and unusable (stale, overlap, missing)
    db.addRunSample({
      sourceKey: 'turn_jobs_1',
      backend: 'claude-code',
      model: '',
      thinkingMode: 'default',
      startedAt: 1000,
      endedAt: 1500,
      waitedMs: 100, // active = 400ms
      outcome: 'completed',
      quota: [
        {
          group: 'Claude',
          label: '5h',
          before: 10,
          after: 12.5,
          resetsAtBefore: '2026-12-31T20:00:00Z',
          resetsAtAfter: '2026-12-31T20:00:00Z',
          unusable: null,
        },
      ],
    });
    db.addRunSample({
      sourceKey: 'turn_job_1',
      backend: 'codex',
      model: '',
      thinkingMode: 'default',
      startedAt: 2000,
      endedAt: 6500,
      waitedMs: 500, // active = 4000ms
      outcome: 'completed',
      quota: [
        {
          group: 'Codex',
          label: 'weekly',
          before: 20,
          after: 23,
          resetsAtBefore: '2027-01-05T00:00:00Z',
          resetsAtAfter: '2027-01-05T00:00:00Z',
          unusable: null,
        },
      ],
    });
    // Backfilled key without turnId
    db.addRunSample({
      sourceKey: 'job:chain_main:j2',
      backend: 'codex',
      model: '',
      thinkingMode: 'default',
      startedAt: 7000,
      endedAt: 9000,
      waitedMs: 0, // active = 2000ms
      outcome: 'completed',
      quota: [
        {
          group: 'Codex',
          label: 'weekly',
          before: 23,
          after: 25,
          resetsAtBefore: '2027-01-05T00:00:00Z',
          resetsAtAfter: '2027-01-05T00:00:00Z',
          unusable: 'overlap',
        },
      ],
    });
    db.addRunSample({
      sourceKey: 'turn_fix_1',
      backend: 'codex',
      model: '',
      thinkingMode: 'default',
      startedAt: 12000,
      endedAt: 14500,
      waitedMs: 0, // active = 2500ms
      outcome: 'completed',
      quota: [
        {
          group: 'Codex',
          label: 'weekly',
          before: 25,
          after: 26.25,
          resetsAtBefore: '2027-01-05T00:00:00Z',
          resetsAtAfter: '2027-01-05T00:00:00Z',
          unusable: null,
        },
      ],
    });
    db.addRunSample({
      sourceKey: 'turn_rev_1',
      backend: 'claude-code',
      model: '',
      thinkingMode: 'default',
      startedAt: 11000,
      endedAt: 12000,
      waitedMs: 0, // active = 1000ms
      outcome: 'completed',
      quota: [
        {
          group: 'Claude',
          label: '5h',
          before: null,
          after: 15,
          resetsAtBefore: null,
          resetsAtAfter: '2026-12-31T20:00:00Z',
          unusable: 'missing',
        },
      ],
    });
    // Unrelated sample must be excluded
    db.addRunSample({
      sourceKey: 'turn_other_workspace',
      backend: 'claude-code',
      model: '',
      thinkingMode: 'default',
      startedAt: 1000,
      endedAt: 5000,
      waitedMs: 0,
      outcome: 'completed',
      quota: [
        {
          group: 'Claude',
          label: '5h',
          before: 0,
          after: 50,
          resetsAtBefore: '2026-12-31T20:00:00Z',
          resetsAtAfter: '2026-12-31T20:00:00Z',
          unusable: null,
        },
      ],
    });

    const report = await buildPhaseReport({
      db,
      workspaceId: ws.id,
      slug: 'demo',
      phaseId: 'P1',
      chains: [phaseChain, fixChain],
      now: 20000,
    });

    expect(report.baseSha).toBe(baseSha);
    expect(report.headSha).toBe(commit2);
    expect(report.note).toBeNull();
    expect(report.commits).toHaveLength(2);
    expect(report.commits.map((c) => c.sha)).toEqual([commit2, commit1]);
    expect(report.totals.commits).toBe(2);
    expect(report.totals.files).toBe(4);
    expect(report.totals.additions).toBe(4); // 2 in added.ts + 2 in keep.txt
    expect(report.totals.deletions).toBe(2); // 1 in keep.txt + 1 in old.txt
    expect(report.diffStat).toContain('added.ts');

    const byPath = new Map(report.files.map((f) => [f.path, f]));
    expect(byPath.get('added.ts')?.status).toBe('added');
    expect(byPath.get('keep.txt')?.status).toBe('modified');
    expect(byPath.get('old.txt')?.status).toBe('deleted');
    expect(byPath.get('renamed.txt')?.status).toBe('renamed');

    const byCheck = new Map(report.checks.map((c) => [c.id, c]));
    expect(byCheck.get('P1-C1')?.status).toBe('pass');
    expect(byCheck.get('P1-C1')?.auto?.exitCode).toBe(0);
    expect(byCheck.get('P1-C2')?.status).toBe('fail');
    expect(byCheck.get('P1-C2')?.auto?.exitCode).toBe(1);
    expect(byCheck.get('P1-C3')?.status).toBe('unverified');
    expect(byCheck.get('P1-C4')?.status).toBe('pass');
    expect(byCheck.get('P1-C5')?.status).toBe('unverified');
    expect(byCheck.get('P1-C6')?.status).toBe('pass');
    expect(byCheck.get('P1-C6')?.evidence).toContain('Looks sharp');
    expect(byCheck.get('P1-C7')?.status).toBe('unverified');
    expect(byCheck.get('P1-C7')?.evidence).toContain('Need to test later');
    expect(byCheck.get('P1-C8')?.status).toBe('unverified');

    expect(report.unverifiedChecks.map((c) => c.id)).toEqual(['P1-C3', 'P1-C5', 'P1-C7', 'P1-C8']);
    expect(report.openFindings).toEqual([
      { file: 'added.ts', line: 2, severity: 'major', summary: 'Exported constant b is unused' },
    ]);
    expect(report.openNeedsYou.map((i) => i.id)).toEqual(['ny_2', 'ny_3']);

    // Time breakdown
    expect(report.time.breakdown).toEqual({
      jobListChatsMs: 400,
      phaseChainsMs: 6000, // 4000 (j1) + 2000 (j2)
      fixChainsMs: 2500,
      autoChecksMs: 1200, // 400 + 800
      testerMs: 600,
      reviewRoundsMs: 1000,
    });
    expect(report.time.activeMs).toBe(11700);
    expect(report.time.startedAt).toBe(1000);
    expect(report.time.finishedAt).toBe(16000);
    expect(report.time.wallMs).toBe(15000);

    // Token usage
    expect(report.usage).toEqual({
      inputTokens: 4500,
      outputTokens: 1200,
      cachedInputTokens: 200,
      costUsd: 0.25,
    });

    // Quota aggregation
    expect(report.quotaTotals).toEqual({
      matchedSamples: 5,
      usableSamples: 3,
      unusableSamples: 2,
    });
    const claudeQuota = report.quotaSummary.find((q) => q.backend === 'claude-code' && q.group === 'Claude');
    expect(claudeQuota).toMatchObject({
      label: '5h',
      startPercent: 10,
      endPercent: 12.5,
      deltaPercent: 2.5,
      usableSamples: 1,
      unusableSamples: 1,
      unusableReasons: { missing: 1 },
    });
    const codexQuota = report.quotaSummary.find((q) => q.backend === 'codex' && q.group === 'Codex');
    expect(codexQuota).toMatchObject({
      label: 'weekly',
      startPercent: 20,
      endPercent: 26.25,
      deltaPercent: 4.25, // 3.0 + 1.25 (overlap sample excluded)
      usableSamples: 2,
      unusableSamples: 1,
      unusableReasons: { overlap: 1 },
    });
  });

  it('gracefully handles non-git workspaces and missing base commits without guessing', async () => {
    const dir = await makeTempDir('lc-phase-report-nogit-');
    await fs.mkdir(path.join(dir, 'docs', 'plans'), { recursive: true });
    await fs.writeFile(
      path.join(dir, 'docs', 'plans', 'plain.md'),
      ['# Plain Plan', '', '## Phases', '', '### P1: Only phase', '', '- Status: open', '', '- P1-C1 [review]: Done.', ''].join('\n'),
      'utf8'
    );

    const db = new LocalCodeDatabase(':memory:');
    dbs.push(db);
    const ws = db.createOrOpenWorkspace(dir);

    const noGitReport = await buildPhaseReport({ db, workspaceId: ws.id, slug: 'plain', phaseId: 'P1' });
    expect(noGitReport.commits).toEqual([]);
    expect(noGitReport.files).toEqual([]);
    expect(noGitReport.baseSha).toBeNull();
    expect(noGitReport.headSha).toBeNull();
    expect(noGitReport.note).toMatch(/not a git repository/i);
    expect(noGitReport.unverifiedChecks.map((c) => c.id)).toEqual(['P1-C1']);

    // Now turn it into a git repo with a commit, but no recorded job commits for P1.
    await runGit(['init', '-b', 'main'], { cwd: dir });
    await runGit(['config', 'user.email', 'test@example.com'], { cwd: dir });
    await runGit(['config', 'user.name', 'Test User'], { cwd: dir });
    await runGit(['add', '-A'], { cwd: dir });
    await runGit(['commit', '-m', 'init'], { cwd: dir });

    const noBaseReport = await buildPhaseReport({ db, workspaceId: ws.id, slug: 'plain', phaseId: 'P1' });
    expect(noBaseReport.commits).toEqual([]);
    expect(noBaseReport.files).toEqual([]);
    expect(noBaseReport.baseSha).toBeNull();
    expect(noBaseReport.headSha).toBeNull();
    expect(noBaseReport.note).toMatch(/no commits are recorded/i);
  });

  it('reports deltaPercent as null when all matched quota samples are unusable', async () => {
    const dir = await makeTempDir('lc-phase-report-quota-');
    await fs.mkdir(path.join(dir, 'docs', 'plans'), { recursive: true });
    await fs.writeFile(
      path.join(dir, 'docs', 'plans', 'q.md'),
      ['# Quota Plan', '', '## Phases', '', '### P1: Check quota', '', '- Status: open', ''].join('\n'),
      'utf8'
    );

    const db = new LocalCodeDatabase(':memory:');
    dbs.push(db);
    const ws = db.createOrOpenWorkspace(dir);

    const chain = makeChain(ws.id, {
      id: 'c_q',
      planLink: { slug: 'q', phaseId: 'P1', planTitle: 'Quota Plan' },
      jobs: [makeJob({ id: 'j1', turnId: 't_stale', startedAt: 1000, finishedAt: 2000 })],
    });
    db.addRunSample({
      sourceKey: 't_stale',
      backend: 'codex',
      model: '',
      thinkingMode: 'default',
      startedAt: 1000,
      endedAt: 2000,
      waitedMs: 0,
      outcome: 'completed',
      quota: [
        {
          group: 'Codex',
          label: '5h',
          before: 10,
          after: 20,
          resetsAtBefore: '2027-01-01T00:00:00Z',
          resetsAtAfter: '2027-01-01T00:00:00Z',
          unusable: 'stale',
        },
      ],
    });

    const report = await buildPhaseReport({
      db,
      workspaceId: ws.id,
      slug: 'q',
      phaseId: 'P1',
      chains: [chain],
    });
    expect(report.quotaTotals).toEqual({ matchedSamples: 1, usableSamples: 0, unusableSamples: 1 });
    expect(report.quotaSummary[0]?.deltaPercent).toBeNull();
    expect(report.quotaSummary[0]?.unusableReasons).toEqual({ stale: 1 });
  });
});
