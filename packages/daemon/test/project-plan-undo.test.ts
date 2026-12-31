import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  GitService,
  MAX_PHASE_REVIEW_ROUNDS,
  readProjectPlanFile,
  runGit,
  type PhaseReviewRun,
} from '@local-code/core';
import { LocalCodeDatabase } from '../src/db/database.js';
import type { JobChain } from '../src/runtime/job-chains.js';
import { ProjectPlanError } from '../src/runtime/project-plan-files.js';
import { undoLatestFinishedPhase, type PhaseUndoHost } from '../src/runtime/project-plan-undo.js';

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

async function initGitRepo(dir: string): Promise<void> {
  await runGit(['init', '-b', 'main'], { cwd: dir });
  await runGit(['config', 'user.email', 'test@example.com'], { cwd: dir });
  await runGit(['config', 'user.name', 'Test User'], { cwd: dir });
  await runGit(['config', 'core.autocrlf', 'false'], { cwd: dir });
}

function makeHost(options: {
  chains?: JobChain[];
  runningTurns?: number;
  git?: GitService;
} = {}): PhaseUndoHost {
  const git = options.git ?? new GitService();
  return {
    git,
    credentials: { getGitHubToken: async () => null },
    turnFiles: {
      inFolder: () =>
        Array.from({ length: options.runningTurns ?? 0 }, (_, i) => ({
          folder: '',
          sessionId: `s_${i}`,
          turnId: `t_${i}`,
          files: new Map(),
        })),
    },
    chains: { list: () => options.chains ?? [] },
    withGitLock: (_key, fn) => fn(),
  };
}

function makeReview(workspaceId: string, phaseId: string, baseSha: string | null, status: PhaseReviewRun['status'] = 'clean'): PhaseReviewRun {
  return {
    id: `rev_${phaseId}`,
    workspaceId,
    slug: 'demo',
    phaseId,
    triggerChainId: `chain_${phaseId}`,
    baseSha,
    round: 1,
    maxRounds: MAX_PHASE_REVIEW_ROUNDS,
    status,
    stopReason: null,
    stopMessage: null,
    clean: status === 'clean',
    rounds: [],
    fixChainIds: [],
    seenFindingKeys: [],
    seenBlockers: [],
    lastDiffHash: null,
    createdAt: 1000,
    updatedAt: 2000,
  };
}

/** A finished phase chain whose one job recorded `commits`. */
function doneChain(workspaceId: string, phaseId: string, commits: string[]): JobChain {
  return {
    id: `chain_${phaseId}`,
    workspaceId,
    planLink: { slug: 'demo', phaseId, planTitle: 'Demo' },
    status: 'done',
    jobs: [{ title: `Do ${phaseId}`, status: 'done', commitSha: commits[0] ?? null, commits }],
  } as unknown as JobChain;
}

async function gitLogShas(cwd: string): Promise<string[]> {
  const { stdout } = await runGit(['log', '--format=%H'], { cwd });
  return stdout.trim().split(/\r?\n/).filter(Boolean);
}

describe('undoLatestFinishedPhase', () => {
  it('undoes the latest finished phase (multi-commit + merge commit) via new revert commits without rewriting history', async () => {
    const repo = await makeTempDir('lc-phase-undo-');
    const wtRoot = await makeTempDir('lc-phase-undo-wt-');
    await initGitRepo(repo);

    // Base commit
    await fs.mkdir(path.join(repo, 'docs', 'plans'), { recursive: true });
    await fs.writeFile(path.join(repo, 'app.txt'), 'v0\n', 'utf8');
    await fs.writeFile(
      path.join(repo, 'docs', 'plans', 'demo.md'),
      [
        '# Demo',
        '',
        '## Phases',
        '',
        '### P1: Foundation',
        '- Status: done (2026-12-30)',
        '',
        '### P2: Feature',
        '- Status: open',
        '',
      ].join('\n'),
      'utf8'
    );
    await runGit(['add', '-A'], { cwd: repo });
    await runGit(['commit', '-m', 'chore: base after P1'], { cwd: repo });
    const p2Base = (await runGit(['rev-parse', 'HEAD'], { cwd: repo })).stdout.trim();

    // P2 commit 1 (normal commit)
    await fs.writeFile(path.join(repo, 'app.txt'), 'v0\np2-line1\n', 'utf8');
    await runGit(['add', '-A'], { cwd: repo });
    await runGit(['commit', '-m', 'feat(p2): step 1'], { cwd: repo });
    const p2Commit1 = (await runGit(['rev-parse', 'HEAD'], { cwd: repo })).stdout.trim();

    // P2 commit 2 (feature branch merged with --no-ff)
    await runGit(['checkout', '-b', 'p2-branch'], { cwd: repo });
    await fs.writeFile(path.join(repo, 'feature.txt'), 'from branch\n', 'utf8');
    await runGit(['add', '-A'], { cwd: repo });
    await runGit(['commit', '-m', 'feat(p2): branch work'], { cwd: repo });
    await runGit(['checkout', 'main', '--'], { cwd: repo });
    await runGit(['merge', '--no-ff', 'p2-branch', '-m', 'Merge branch p2-branch'], { cwd: repo });
    const p2Merge = (await runGit(['rev-parse', 'HEAD'], { cwd: repo })).stdout.trim();
    const p2MergeShort = p2Merge.slice(0, 7);

    // Unrelated work committed after the phase's jobs: never reverted
    await fs.writeFile(path.join(repo, 'user.txt'), 'mine\n', 'utf8');
    await runGit(['add', '-A'], { cwd: repo });
    await runGit(['commit', '-m', 'docs: unrelated'], { cwd: repo });

    // Mark P2 done in a separate plan-only commit (must be excluded from reverts)
    const planPath = path.join(repo, 'docs', 'plans', 'demo.md');
    const markedDone = (await fs.readFile(planPath, 'utf8')).replace(
      '### P2: Feature\n- Status: open',
      `### P2: Feature\n- Status: done (2026-12-31, ${p2MergeShort})`
    );
    await fs.writeFile(planPath, markedDone, 'utf8');
    await runGit(['add', '-A'], { cwd: repo });
    await runGit(['commit', '-m', 'Mark P2 as done'], { cwd: repo });
    const planOnlyCommit = (await runGit(['rev-parse', 'HEAD'], { cwd: repo })).stdout.trim();

    const db = new LocalCodeDatabase(':memory:');
    dbs.push(db);
    const ws = db.createOrOpenWorkspace(repo);
    db.saveProjectPlanReview(makeReview(ws.id, 'P2', p2Base));

    const beforePlan = readProjectPlanFile(planPath);
    const result = await undoLatestFinishedPhase({
      db,
      host: makeHost({ chains: [doneChain(ws.id, 'P2', [p2Merge, p2Commit1])] }),
      workspaceId: ws.id,
      slug: 'demo',
      phaseId: 'P2',
      revision: beforePlan.revision,
      tempWorktreesDir: wtRoot,
    });

    expect(result.ok).toBe(true);
    expect(result.unchanged).toBe(false);
    expect(result.conflicts).toEqual([]);
    expect(result.revertedCommits).toEqual([p2Merge, p2Commit1]);
    expect(result.revertCommitShas).toHaveLength(2);
    expect(await fs.readFile(path.join(repo, 'user.txt'), 'utf8')).toBe('mine\n');
    expect(db.listProjectPlanReviews({ workspaceId: ws.id, slug: 'demo' })[0]?.undoneAt).toEqual(expect.any(Number));

    // History never rewritten: every original commit is still in git log
    const logAfter = await gitLogShas(repo);
    expect(logAfter).toContain(p2Base);
    expect(logAfter).toContain(p2Commit1);
    expect(logAfter).toContain(p2Merge);
    expect(logAfter).toContain(planOnlyCommit);
    for (const sha of result.revertCommitShas) expect(logAfter).toContain(sha);

    // Working tree reflects reverted files
    expect(await fs.readFile(path.join(repo, 'app.txt'), 'utf8')).toBe('v0\n');
    await expect(fs.access(path.join(repo, 'feature.txt'))).rejects.toThrow();

    // Plan file reopened P2 to open while keeping P1 done
    const afterPlan = readProjectPlanFile(planPath);
    expect(afterPlan.plan.phases.find((p) => p.id === 'P1')?.status.state).toBe('done');
    expect(afterPlan.plan.phases.find((p) => p.id === 'P2')?.status.state).toBe('open');

    // No leftover temp worktrees
    expect(await fs.readdir(wtRoot)).toEqual([]);
    const worktrees = await new GitService().listWorktrees(repo);
    expect(worktrees).toHaveLength(1);
  });

  it('aborts cleanly on a revert conflict leaving HEAD, status, working files, and plan file untouched', async () => {
    const repo = await makeTempDir('lc-phase-undo-conflict-');
    const wtRoot = await makeTempDir('lc-phase-undo-conflict-wt-');
    await initGitRepo(repo);

    await fs.mkdir(path.join(repo, 'docs', 'plans'), { recursive: true });
    await fs.writeFile(path.join(repo, 'shared.txt'), 'initial\n', 'utf8');
    await fs.writeFile(
      path.join(repo, 'docs', 'plans', 'demo.md'),
      ['# Demo', '', '## Phases', '', '### P1: Edit shared', '- Status: open', ''].join('\n'),
      'utf8'
    );
    await runGit(['add', '-A'], { cwd: repo });
    await runGit(['commit', '-m', 'base'], { cwd: repo });
    const baseSha = (await runGit(['rev-parse', 'HEAD'], { cwd: repo })).stdout.trim();

    // P1 commit modifies shared.txt
    await fs.writeFile(path.join(repo, 'shared.txt'), 'phase 1 value\n', 'utf8');
    await runGit(['add', '-A'], { cwd: repo });
    await runGit(['commit', '-m', 'feat(p1): change shared'], { cwd: repo });
    const p1Sha = (await runGit(['rev-parse', 'HEAD'], { cwd: repo })).stdout.trim();

    // Later commit modifies the exact same line, guaranteeing a revert conflict
    await fs.writeFile(path.join(repo, 'shared.txt'), 'later conflicting edit\n', 'utf8');
    const planPath = path.join(repo, 'docs', 'plans', 'demo.md');
    const planText = `# Demo\n\n## Phases\n\n### P1: Edit shared\n- Status: done (2026-12-31, ${p1Sha.slice(0, 7)})\n`;
    await fs.writeFile(planPath, planText, 'utf8');
    await runGit(['add', '-A'], { cwd: repo });
    await runGit(['commit', '-m', 'later change on shared'], { cwd: repo });

    const headBefore = (await runGit(['rev-parse', 'HEAD'], { cwd: repo })).stdout.trim();
    const statusBefore = (await runGit(['status', '--porcelain'], { cwd: repo })).stdout;
    const fileBefore = await fs.readFile(path.join(repo, 'shared.txt'), 'utf8');
    const planBefore = readProjectPlanFile(planPath);

    const db = new LocalCodeDatabase(':memory:');
    dbs.push(db);
    const ws = db.createOrOpenWorkspace(repo);
    db.saveProjectPlanReview(makeReview(ws.id, 'P1', baseSha));
    const chains = [doneChain(ws.id, 'P1', [p1Sha])];

    const result = await undoLatestFinishedPhase({
      db,
      host: makeHost({ chains }),
      workspaceId: ws.id,
      slug: 'demo',
      phaseId: 'P1',
      revision: planBefore.revision,
      tempWorktreesDir: wtRoot,
    });

    expect(result.ok).toBe(false);
    expect(result.unchanged).toBe(true);
    expect(result.revertedCommits).toEqual([]);
    expect(result.revertCommitShas).toEqual([]);
    expect(result.conflict?.commitSha).toBe(p1Sha);
    expect(result.conflict?.files).toContain('shared.txt');
    expect(result.conflicts.map((c) => c.path)).toContain('shared.txt');

    // Main checkout is 100% untouched
    expect((await runGit(['rev-parse', 'HEAD'], { cwd: repo })).stdout.trim()).toBe(headBefore);
    expect((await runGit(['status', '--porcelain'], { cwd: repo })).stdout).toBe(statusBefore);
    expect(await fs.readFile(path.join(repo, 'shared.txt'), 'utf8')).toBe(fileBefore);
    expect(readProjectPlanFile(planPath).content).toBe(planBefore.content);
    expect(readProjectPlanFile(planPath).plan.phases[0]?.status.state).toBe('done');

    // No leftover temp worktrees
    expect(await fs.readdir(wtRoot)).toEqual([]);
    expect(await new GitService().listWorktrees(repo)).toHaveLength(1);
  });

  it('refuses earlier finished phase, dirty working tree, stale revision, active review/chain, and running turns', async () => {
    const repo = await makeTempDir('lc-phase-undo-refuse-');
    await initGitRepo(repo);

    await fs.mkdir(path.join(repo, 'docs', 'plans'), { recursive: true });
    await fs.writeFile(path.join(repo, 'a.txt'), '1\n', 'utf8');
    const planPath = path.join(repo, 'docs', 'plans', 'demo.md');
    await fs.writeFile(
      planPath,
      [
        '# Demo',
        '',
        '## Phases',
        '',
        '### P1: First',
        '- Status: done (2026-12-30)',
        '',
        '### P2: Second',
        '- Status: done (2026-12-31)',
        '',
      ].join('\n'),
      'utf8'
    );
    await runGit(['add', '-A'], { cwd: repo });
    await runGit(['commit', '-m', 'init'], { cwd: repo });
    const rev = readProjectPlanFile(planPath).revision;

    const db = new LocalCodeDatabase(':memory:');
    dbs.push(db);
    const ws = db.createOrOpenWorkspace(repo);

    // Earlier phase refused
    await expect(
      undoLatestFinishedPhase({
        db,
        host: makeHost(),
        workspaceId: ws.id,
        slug: 'demo',
        phaseId: 'P1',
        revision: rev,
      })
    ).rejects.toThrow(/Only the latest finished phase \(P2\) can be undone/i);

    // Stale revision refused
    await expect(
      undoLatestFinishedPhase({
        db,
        host: makeHost(),
        workspaceId: ws.id,
        slug: 'demo',
        phaseId: 'P2',
        revision: 'wrong-revision',
      })
    ).rejects.toMatchObject({ status: 409, code: 'stale' });

    // Active review refused
    db.saveProjectPlanReview(makeReview(ws.id, 'P2', null, 'reviewing'));
    await expect(
      undoLatestFinishedPhase({
        db,
        host: makeHost(),
        workspaceId: ws.id,
        slug: 'demo',
        phaseId: 'P2',
        revision: rev,
      })
    ).rejects.toThrow(/review.*still active/i);
    db.saveProjectPlanReview(makeReview(ws.id, 'P2', null, 'clean'));

    // Active chain refused
    const runningChain: JobChain = {
      id: 'chain_active',
      workspaceId: ws.id,
      sourceSessionId: null,
      title: 'Active',
      planLink: { slug: 'demo', phaseId: 'P2', planTitle: 'Demo' },
      status: 'running',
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
      jobs: [],
      createdAt: 1000,
      updatedAt: 1000,
    };
    await expect(
      undoLatestFinishedPhase({
        db,
        host: makeHost({ chains: [runningChain] }),
        workspaceId: ws.id,
        slug: 'demo',
        phaseId: 'P2',
        revision: rev,
      })
    ).rejects.toThrow(/chain.*still running/i);

    // A reviewed chain that no longer exists is refused: its commits are unknown
    await expect(
      undoLatestFinishedPhase({
        db,
        host: makeHost(),
        workspaceId: ws.id,
        slug: 'demo',
        phaseId: 'P2',
        revision: rev,
      })
    ).rejects.toThrow(/job chains was deleted/i);
    const phaseChains = [doneChain(ws.id, 'P2', [])];

    // Running turn refused
    await expect(
      undoLatestFinishedPhase({
        db,
        host: makeHost({ chains: phaseChains, runningTurns: 1 }),
        workspaceId: ws.id,
        slug: 'demo',
        phaseId: 'P2',
        revision: rev,
      })
    ).rejects.toThrow(/turn is running/i);

    // Dirty working tree refused
    await fs.writeFile(path.join(repo, 'a.txt'), 'dirty\n', 'utf8');
    await expect(
      undoLatestFinishedPhase({
        db,
        host: makeHost({ chains: phaseChains }),
        workspaceId: ws.id,
        slug: 'demo',
        phaseId: 'P2',
        revision: rev,
      })
    ).rejects.toThrow(/uncommitted changes/i);
  });

  it('reverts the commits a chain job recorded and commits the plan when Always push is enabled', async () => {
    const bare = await makeTempDir('lc-phase-undo-origin-');
    const repo = await makeTempDir('lc-phase-undo-fallback-');
    const wtRoot = await makeTempDir('lc-phase-undo-fallback-wt-');
    await runGit(['init', '--bare', '-b', 'main'], { cwd: bare });
    await initGitRepo(repo);
    await runGit(['remote', 'add', 'origin', bare], { cwd: repo });

    await fs.mkdir(path.join(repo, 'docs', 'plans'), { recursive: true });
    await fs.writeFile(path.join(repo, 'x.txt'), 'before\n', 'utf8');
    const planPath = path.join(repo, 'docs', 'plans', 'demo.md');
    await fs.writeFile(planPath, ['# Demo', '', '## Phases', '', '### P1: Only', '- Status: open', ''].join('\n'), 'utf8');
    await runGit(['add', '-A'], { cwd: repo });
    await runGit(['commit', '-m', 'base'], { cwd: repo });

    await fs.writeFile(path.join(repo, 'x.txt'), 'after\n', 'utf8');
    await fs.writeFile(planPath, ['# Demo', '', '## Phases', '', '### P1: Only', '- Status: done (2026-12-31)', ''].join('\n'), 'utf8');
    await runGit(['add', '-A'], { cwd: repo });
    await runGit(['commit', '-m', 'feat(p1): update x and mark done'], { cwd: repo });
    const p1Sha = (await runGit(['rev-parse', 'HEAD'], { cwd: repo })).stdout.trim();
    await runGit(['push', '-u', 'origin', 'main'], { cwd: repo });

    const db = new LocalCodeDatabase(':memory:');
    dbs.push(db);
    const ws = db.createOrOpenWorkspace(repo);
    db.updateWorkspaceGitSync(ws.id, { autoPush: true, workBranch: 'main' });

    const chain: JobChain = {
      id: 'chain_fb',
      workspaceId: ws.id,
      sourceSessionId: null,
      title: 'Fallback chain',
      planLink: { slug: 'demo', phaseId: 'P1', planTitle: 'Demo' },
      status: 'done',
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
      jobs: [
        {
          id: 'j1',
          title: 'Do P1',
          prompt: 'Go',
          status: 'done',
          sessionId: null,
          turnId: null,
          commitSha: p1Sha,
          commits: [p1Sha],
          reason: null,
          message: null,
          startedAt: 1000,
          finishedAt: 2000,
          attempts: 1,
          dependsOn: [],
          backend: 'codex',
          modelId: null,
          claudeModel: null,
          antigravityModel: null,
          codexModel: null,
          thinkingMode: 'default',
          approvalMode: 'auto-edit',
          enabledMcpServers: [],
        },
      ],
      createdAt: 1000,
      updatedAt: 2000,
    };

    const result = await undoLatestFinishedPhase({
      db,
      host: makeHost({ chains: [chain] }),
      workspaceId: ws.id,
      slug: 'demo',
      phaseId: 'P1',
      revision: readProjectPlanFile(planPath).revision,
      tempWorktreesDir: wtRoot,
    });

    expect(result.ok).toBe(true);
    expect(result.revertedCommits).toEqual([p1Sha]);
    expect(result.revertCommitShas).toHaveLength(1);
    expect(await fs.readFile(path.join(repo, 'x.txt'), 'utf8')).toBe('before\n');
    expect(readProjectPlanFile(planPath).plan.phases[0]?.status.state).toBe('open');
    expect(result.git?.committed).toBe(true);
    expect(await fs.readdir(wtRoot)).toEqual([]);
  });

  it('refuses when workspace is not a git repo or no phase is done', async () => {
    const dir = await makeTempDir('lc-phase-undo-nogit-');
    await fs.mkdir(path.join(dir, 'docs', 'plans'), { recursive: true });
    const planPath = path.join(dir, 'docs', 'plans', 'demo.md');
    await fs.writeFile(planPath, ['# Demo', '', '## Phases', '', '### P1: Open', '- Status: open', ''].join('\n'), 'utf8');

    const db = new LocalCodeDatabase(':memory:');
    dbs.push(db);
    const ws = db.createOrOpenWorkspace(dir);

    await expect(
      undoLatestFinishedPhase({
        db,
        host: makeHost(),
        workspaceId: ws.id,
        slug: 'demo',
        phaseId: 'P1',
        revision: readProjectPlanFile(planPath).revision,
      })
    ).rejects.toThrow(/no finished phase/i);

    await fs.writeFile(planPath, ['# Demo', '', '## Phases', '', '### P1: Done', '- Status: done (2026-12-31)', ''].join('\n'), 'utf8');
    await expect(
      undoLatestFinishedPhase({
        db,
        host: makeHost(),
        workspaceId: ws.id,
        slug: 'demo',
        phaseId: 'P1',
        revision: readProjectPlanFile(planPath).revision,
      })
    ).rejects.toThrow(ProjectPlanError);
  });
});
