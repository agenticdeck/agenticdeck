/**
 * Phase 18d: Safe revert-based Undo for the latest finished plan phase.
 *
 * Safety invariants:
 * - Only the latest `done` phase in file order can be undone.
 * - Refuses stale plan revisions, active chains/reviews, running turns, dirty working trees,
 *   non-git folders, and in-progress merge/revert/rebase/cherry-pick operations.
 * - Preflights every revert in a detached temporary worktree first (always cleaned up in `finally`);
 *   on ANY conflict, aborts cleanly leaving HEAD, index, working tree, and plan file untouched.
 * - Applies new revert commits via `git revert --no-edit` (with `-m 1` for merge commits);
 *   NEVER uses `git reset`, `git rebase`, or `git commit --amend`.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  filePathKey,
  isActivePhaseReviewStatus,
  listDirtyFiles,
  ProjectPlanWriteError,
  runGit,
  setProjectPlanPhaseStatus,
  type GitService,
  type PhaseUndoResult,
  type PlanGitResult,
  type TurnFileRegistry,
} from '@local-code/core';
import type { LocalCodeDatabase } from '../db/database.js';
import type { JobChain } from './job-chains.js';
import { collectPhaseCommitShas } from './project-plan-commits.js';
import {
  commitPlan,
  findPlanFile,
  planPath,
  ProjectPlanError,
  readPlan,
  staleError,
} from './project-plan-files.js';

export interface PhaseUndoConflictDetail {
  commitSha: string;
  files: string[];
  message: string;
}

export interface BuiltPhaseUndoResult extends PhaseUndoResult {
  /** Detailed conflict info when preflight aborts on a git revert conflict. */
  conflict?: PhaseUndoConflictDetail;
  /** Git commit/push result for reopening the plan file (when `ok` is true). */
  git?: PlanGitResult;
}

export type PhaseUndoDb = Pick<
  LocalCodeDatabase,
  'getWorkspace' | 'listProjectPlanReviews' | 'listPlanNeedsYouItems' | 'saveProjectPlanReview'
>;

export interface PhaseUndoHost {
  readonly git: GitService;
  readonly credentials: { getGitHubToken(): Promise<string | null> };
  readonly turnFiles: Pick<TurnFileRegistry, 'inFolder'>;
  readonly chains: { list(workspaceId?: string): JobChain[] };
  withGitLock<T>(key: string, fn: () => Promise<T>): Promise<T>;
}

export interface UndoLatestFinishedPhaseInput {
  db: PhaseUndoDb;
  host: PhaseUndoHost;
  workspaceId: string;
  slug: string;
  phaseId: string;
  /** Expected SHA-256 revision of the plan file (409 `stale` if it changed). */
  revision: string;
  /** Optional parent directory for temporary preflight worktrees (defaults to `os.tmpdir()`). */
  tempWorktreesDir?: string;
}

const IN_PROGRESS_GIT_MARKERS = [
  { file: 'MERGE_HEAD', label: 'merge' },
  { file: 'REVERT_HEAD', label: 'revert' },
  { file: 'CHERRY_PICK_HEAD', label: 'cherry-pick' },
  { file: 'rebase-merge', label: 'rebase' },
  { file: 'rebase-apply', label: 'rebase' },
] as const;

const ACTIVE_CHAIN_STATUSES = new Set(['queued', 'running', 'waiting', 'paused']);

function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, 100);
}

async function resolveGitRepoRoot(cwd: string): Promise<string | null> {
  try {
    const inside = await runGit(['rev-parse', '--is-inside-work-tree'], { cwd });
    if (inside.stdout.trim() !== 'true') return null;
    const top = await runGit(['rev-parse', '--show-toplevel'], { cwd });
    const root = top.stdout.trim();
    if (!root) return null;
    await runGit(['rev-parse', '--verify', 'HEAD'], { cwd: root });
    return root;
  } catch {
    return null;
  }
}

async function findInProgressOperation(repoRoot: string): Promise<string | null> {
  for (const marker of IN_PROGRESS_GIT_MARKERS) {
    try {
      const { stdout } = await runGit(['rev-parse', '--git-path', marker.file], { cwd: repoRoot });
      const rawPath = stdout.trim();
      if (!rawPath) continue;
      const fullPath = path.isAbsolute(rawPath) ? rawPath : path.resolve(repoRoot, rawPath);
      if (fs.existsSync(fullPath)) return marker.label;
    } catch {
      // Ignore probe error
    }
  }
  return null;
}

async function isMergeCommit(cwd: string, sha: string): Promise<boolean> {
  const { stdout } = await runGit(['rev-list', '--parents', '-n', '1', sha], { cwd });
  const parts = stdout.trim().split(/\s+/).filter(Boolean);
  return parts.length >= 3;
}

async function listCommitFiles(cwd: string, sha: string): Promise<string[]> {
  const { stdout } = await runGit(
    ['diff-tree', '--no-commit-id', '--name-only', '-z', '-r', '-m', '--first-parent', sha],
    { cwd }
  );
  return stdout.split('\0').filter(Boolean);
}

async function collectPhaseCommits(input: {
  repoRoot: string;
  relPlanPath: string;
  phaseId: string;
  chains: readonly JobChain[];
}): Promise<string[]> {
  const refuse = (why: string) => new ProjectPlanError(`Cannot undo ${input.phaseId}: ${why}`, 409);
  const { commits, incomplete, missing } = await collectPhaseCommitShas(input.repoRoot, input.chains);
  if (missing.length > 0) {
    throw refuse(`commit ${missing[0]!.slice(0, 7)} is not an ancestor of HEAD.`);
  }
  if (incomplete.length > 0) {
    throw refuse(`the commits of job "${oneLine(incomplete[0]!)}" were not all recorded. Revert them by hand.`);
  }

  // Exclude commits that touched ONLY the plan file itself (we reopen the status explicitly).
  const planKey = filePathKey(input.relPlanPath);
  const filtered: string[] = [];
  for (const sha of commits) {
    const files = await listCommitFiles(input.repoRoot, sha);
    if (files.length > 0 && files.every((f) => filePathKey(f) === planKey)) continue;
    filtered.push(sha);
  }

  if (filtered.length === 0) {
    throw refuse('no safe phase commits could be determined to revert.');
  }

  return filtered;
}

async function runRevertCommit(cwd: string, sha: string, options: { disableHooks?: boolean } = {}): Promise<void> {
  const merge = await isMergeCommit(cwd, sha);
  const args = merge ? ['revert', '--no-edit', '-m', '1', sha] : ['revert', '--no-edit', sha];
  await runGit(args, { cwd, disableHooks: options.disableHooks });
}

async function preflightRevertsInTempWorktree(
  repoRoot: string,
  commits: readonly string[],
  tempWorktreesDir?: string
): Promise<PhaseUndoConflictDetail | null> {
  const parentDir = tempWorktreesDir ?? os.tmpdir();
  await fs.promises.mkdir(parentDir, { recursive: true });
  const tempRoot = fs.mkdtempSync(path.join(parentDir, 'agenticdeck-plan-undo-'));
  const worktreePath = path.join(tempRoot, 'wt');

  try {
    await runGit(['worktree', 'prune'], { cwd: repoRoot }).catch(() => {});
    await runGit(['worktree', 'add', '--detach', worktreePath, 'HEAD'], { cwd: repoRoot });

    for (const sha of commits) {
      try {
        await runRevertCommit(worktreePath, sha, { disableHooks: true });
      } catch (err) {
        const filesOut = await runGit(['diff', '--name-only', '--diff-filter=U'], {
          cwd: worktreePath,
        })
          .then((r) => r.stdout)
          .catch(() => '');
        const files = filesOut
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter(Boolean);
        await runGit(['revert', '--abort'], { cwd: worktreePath, disableHooks: true }).catch(() => {});
        const message = err instanceof Error ? err.message : String(err);
        return { commitSha: sha, files, message };
      }
    }
    return null;
  } finally {
    await runGit(['worktree', 'remove', '--force', worktreePath], { cwd: repoRoot }).catch(() => {});
    await runGit(['worktree', 'prune'], { cwd: repoRoot }).catch(() => {});
    try {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    } catch {
      // Already removed or inaccessible
    }
  }
}

/**
 * Safely undoes the latest finished (`done`) phase by preflighting all reverts in a detached
 * temporary worktree, then applying new revert commits on the main checkout and reopening the
 * phase status in the plan file. Never rewrites git history.
 */
export async function undoLatestFinishedPhase(
  input: UndoLatestFinishedPhaseInput
): Promise<BuiltPhaseUndoResult> {
  const workspace = input.db.getWorkspace(input.workspaceId);
  if (!workspace) throw new ProjectPlanError('Workspace not found.', 404);

  const token = workspace.autoPush ? await input.host.credentials.getGitHubToken().catch(() => null) : null;

  return input.host.withGitLock(workspace.path, async () => {
    const planFile = readPlan(workspace.path, input.slug);
    if (!planFile) throw new ProjectPlanError('Plan not found.', 404);
    if (planFile.revision !== input.revision) throw staleError();

    const phase = planFile.plan.phases.find((p) => p.id === input.phaseId);
    if (!phase) throw new ProjectPlanError(`The plan has no phase ${input.phaseId}.`, 404);

    // Only the latest finished phase in file order can be undone.
    const latestDone = [...planFile.plan.phases].reverse().find((p) => p.status.state === 'done') ?? null;
    if (!latestDone) {
      throw new ProjectPlanError('There is no finished phase to undo.', 409);
    }
    if (latestDone.id !== input.phaseId) {
      throw new ProjectPlanError(`Only the latest finished phase (${latestDone.id}) can be undone.`, 409);
    }

    const reviews = input.db.listProjectPlanReviews({
      workspaceId: input.workspaceId,
      slug: input.slug,
      phaseId: input.phaseId,
    });
    const activeReview = reviews.find((r) => isActivePhaseReviewStatus(r.status));
    if (activeReview) {
      throw new ProjectPlanError(
        `A review for ${input.phaseId} is still active. Cancel or wait for it first.`,
        409
      );
    }

    const needsYou = input.db.listPlanNeedsYouItems({
      workspaceId: input.workspaceId,
      slug: input.slug,
      phaseId: input.phaseId,
    });
    const fixChainIds = new Set<string>();
    for (const review of reviews) {
      for (const id of review.fixChainIds) fixChainIds.add(id);
      for (const round of review.rounds) {
        if (round.fixChainId) fixChainIds.add(round.fixChainId);
      }
    }
    for (const item of needsYou) {
      if (item.fixChainId) fixChainIds.add(item.fixChainId);
    }

    const allPhaseChains = input.host.chains
      .list(input.workspaceId)
      .filter(
        (c) =>
          (c.planLink?.slug === input.slug && c.planLink?.phaseId === input.phaseId) ||
          fixChainIds.has(c.id)
      );
    const activeChain = allPhaseChains.find((c) => ACTIVE_CHAIN_STATUSES.has(c.status));
    if (activeChain) {
      throw new ProjectPlanError(
        `A job chain of ${input.phaseId} is still ${activeChain.status}. Wait for it or cancel it first.`,
        409
      );
    }

    // A deleted chain would leave part of the phase in place.
    const known = new Set(allPhaseChains.map((c) => c.id));
    const reviewedChainIds = reviews
      .filter((r) => !r.undoneAt)
      .flatMap((r) => [r.triggerChainId, ...r.fixChainIds])
      .filter((id) => id && !id.startsWith('manual_'));
    if (reviewedChainIds.some((id) => !known.has(id))) {
      throw new ProjectPlanError(
        `Cannot undo ${input.phaseId}: one of its job chains was deleted, so its commits are unknown.`,
        409
      );
    }

    if (input.host.turnFiles.inFolder(workspace.path).length > 0) {
      throw new ProjectPlanError(
        'Another chat turn is running in this folder. Wait for it to finish before undoing a phase.',
        409
      );
    }

    const repoRoot = await resolveGitRepoRoot(workspace.path);
    if (!repoRoot) {
      throw new ProjectPlanError('This folder is not a git repository with commits.', 409);
    }

    const dirtyFiles = await listDirtyFiles(repoRoot);
    if (dirtyFiles.length > 0) {
      throw new ProjectPlanError(
        `Working tree has uncommitted changes (${dirtyFiles.slice(0, 5).join(', ')}). Commit or stash them before undoing ${input.phaseId}.`,
        409
      );
    }

    const inProgress = await findInProgressOperation(repoRoot);
    if (inProgress) {
      throw new ProjectPlanError(
        `A git ${inProgress} is currently in progress. Finish or abort it before undoing ${input.phaseId}.`,
        409
      );
    }

    const prefix = (await runGit(['rev-parse', '--show-prefix'], { cwd: workspace.path })).stdout.replace(
      /\r?\n$/,
      ''
    );
    const relPlanPath = `${prefix}${planPath(input.slug)}`;
    const commits = await collectPhaseCommits({
      repoRoot,
      relPlanPath,
      phaseId: input.phaseId,
      chains: allPhaseChains,
    });

    // Guarantee conflict safety in a throwaway detached worktree before touching the main checkout.
    const conflict = await preflightRevertsInTempWorktree(repoRoot, commits, input.tempWorktreesDir);
    if (conflict) {
      const summaryFiles = conflict.files.length > 0 ? ` (${conflict.files.join(', ')})` : '';
      return {
        ok: false,
        phaseId: input.phaseId,
        revertedCommits: [],
        revertCommitShas: [],
        conflicts:
          conflict.files.length > 0
            ? conflict.files.map((filePath) => ({ path: filePath, reason: conflict.message }))
            : [{ path: '', reason: conflict.message }],
        conflict,
        message: `Undo aborted cleanly due to revert conflict on ${conflict.commitSha.slice(0, 7)}${summaryFiles}. No changes were made.`,
        unchanged: true,
      };
    }

    // Apply the exact same reverts on the main checkout using new revert commits.
    const revertCommitShas: string[] = [];
    for (const sha of commits) {
      try {
        await runRevertCommit(repoRoot, sha);
        const newHead = (await runGit(['rev-parse', 'HEAD'], { cwd: repoRoot })).stdout.trim();
        revertCommitShas.push(newHead);
      } catch (err) {
        await runGit(['revert', '--abort'], { cwd: repoRoot }).catch(() => {});
        const msg = err instanceof Error ? err.message : String(err);
        throw new ProjectPlanError(
          `Revert failed unexpectedly on ${sha.slice(0, 7)} after ${revertCommitShas.length} revert commit(s): ${msg}`,
          409
        );
      }
    }

    // Re-read the plan file revision in case one of the reverted phase commits also edited the plan file.
    const currentFile = readPlan(workspace.path, input.slug);
    if (!currentFile) {
      throw new ProjectPlanError('The plan file is missing after reverting phase commits.', 409);
    }

    let updatedFile;
    try {
      updatedFile = setProjectPlanPhaseStatus(
        findPlanFile(workspace.path, input.slug) ?? '',
        input.phaseId,
        { state: 'open' },
        currentFile.revision
      );
    } catch (err) {
      if (!(err instanceof ProjectPlanWriteError)) throw err;
      if (err.code === 'stale') throw staleError();
      throw new ProjectPlanError(err.message, 409);
    }

    const undoneAt = Date.now();
    for (const review of reviews) {
      if (!review.undoneAt) input.db.saveProjectPlanReview({ ...review, undoneAt });
    }

    const git = await commitPlan(
      input.host.git,
      workspace,
      input.slug,
      `Reopen ${input.phaseId} after undo in plan "${oneLine(updatedFile.plan.title || input.slug)}"`,
      { token, turns: [] }
    );

    return {
      ok: true,
      phaseId: input.phaseId,
      revertedCommits: commits,
      revertCommitShas,
      conflicts: [],
      message: `Undid ${input.phaseId} by reverting ${commits.length} commit${commits.length === 1 ? '' : 's'}.`,
      unchanged: false,
      git,
    };
  });
}
