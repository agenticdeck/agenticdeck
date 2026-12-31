import { existsSync } from 'node:fs';
import path from 'node:path';
import { runGit, type GitService } from '@local-code/core';

/**
 * Git steps for merging a parallel chain job's worktree branch back into the main checkout
 * (`SessionManager.mergeJobWorktree`). Kept apart so tests can run the same steps on a real repo.
 */

/** Result of `ChainHost.mergeJobWorktree`. */
export type JobMergeResult =
  | {
      ok: true;
      commitSha: string | null;
      /** Files the merge brought into the main checkout. */
      changedFiles?: string[];
      /** Commits the merge added to the main checkout (first-parent). */
      commits?: string[];
    }
  | {
      ok: false;
      /** The merge itself failed (a conflict, or git refused to merge). False: commit or push failure. */
      conflict: boolean;
      message: string;
      /** Files git left unmerged before the merge was aborted. */
      files?: string[];
      /** Branch checked out in the main checkout (the one the job merges into). */
      targetBranch?: string | null;
      /** The worktree still has an unfinished merge or conflict markers: nothing was merged. */
      unresolved?: boolean;
      /** True when the branch was already merged and the worktree removed (e.g. only the push failed). */
      worktreeRemoved?: boolean;
      commits?: string[];
      /** Merge commit SHA in the main checkout when the merge succeeded before a push failure. */
      commitSha?: string | null;
      changedFiles?: string[];
    };

const out = (args: string[], cwd: string) => runGit(args, { cwd }).then((r) => r.stdout);

/** Files git lists as unmerged in `cwd`. */
export async function unmergedFiles(cwd: string): Promise<string[]> {
  const raw = await out(['diff', '--name-only', '--diff-filter=U', '-z'], cwd).catch(() => '');
  return [...new Set(raw.split('\0').map((f) => f.trim()).filter(Boolean))];
}

/** True while a merge or rebase is unfinished in `cwd` (a worktree has its own state). */
export async function mergeInProgress(cwd: string): Promise<boolean> {
  const head = await out(['rev-parse', '-q', '--verify', 'MERGE_HEAD'], cwd).catch(() => '');
  if (head.trim()) return true;
  for (const dir of ['rebase-merge', 'rebase-apply']) {
    const p = (await out(['rev-parse', '--git-path', dir], cwd).catch(() => '')).trim();
    if (p && existsSync(path.resolve(cwd, p))) return true;
  }
  return false;
}

/** Of `files`, those that still hold a conflict marker line (`<<<<<<<` or `>>>>>>>`). */
export async function filesWithConflictMarkers(cwd: string, files: string[]): Promise<string[]> {
  if (files.length === 0) return [];
  // Exit code 1 means no match; missing files simply don't match
  const raw = await out(['grep', '-l', '-z', '--untracked', '-E', '^(<<<<<<<|>>>>>>>)( |$)', '--', ...files], cwd).catch(() => '');
  return raw.split('\0').map((f) => f.trim()).filter(Boolean);
}

/** Why the worktree can't be merged yet (unfinished merge, unmerged files, markers), or null. */
export async function unresolvedConflict(worktreePath: string, conflictFiles: string[]): Promise<string | null> {
  const unmerged = await unmergedFiles(worktreePath);
  if (unmerged.length > 0) return `Files are still unmerged in the job's worktree: ${unmerged.join(', ')}.`;
  if (await mergeInProgress(worktreePath)) return "The merge in the job's worktree was not committed.";
  const marked = await filesWithConflictMarkers(worktreePath, conflictFiles);
  if (marked.length > 0) return `Conflict markers are still in: ${marked.join(', ')}.`;
  return null;
}

/** Current branch of `cwd`, or null when detached / not a repo. */
export async function currentBranch(cwd: string): Promise<string | null> {
  const name = (await out(['rev-parse', '--abbrev-ref', 'HEAD'], cwd).catch(() => '')).trim();
  return name && name !== 'HEAD' ? name : null;
}

/**
 * Merges `branch` into the main checkout. On failure the merge is aborted, so the main checkout
 * is left as it was, and the conflicting files are returned.
 */
export async function mergeIntoCheckout(
  mainPath: string,
  branch: string,
  jobTitle: string
): Promise<{ ok: true } | { ok: false; files: string[]; targetBranch: string | null; message: string }> {
  try {
    await runGit(['merge', '--no-edit', branch], { cwd: mainPath });
    return { ok: true };
  } catch (err) {
    const files = await unmergedFiles(mainPath);
    const targetBranch = await currentBranch(mainPath);
    await runGit(['merge', '--abort'], { cwd: mainPath }).catch(() => {});
    // `merge --abort` can fail (e.g. no merge was started); make sure nothing is left half-merged
    if (await mergeInProgress(mainPath)) await runGit(['reset', '--merge'], { cwd: mainPath }).catch(() => {});
    const detail = (err instanceof Error ? err.message : String(err)).trim();
    const what = files.length > 0 ? `conflicts in ${files.join(', ')}` : detail;
    return {
      ok: false,
      files,
      targetBranch,
      message: `Merge conflict merging "${jobTitle}" (${branch}): ${what}. The worktree branch was kept so it can be resolved.`,
    };
  }
}

/**
 * Whether `branch` is already in the main checkout's HEAD (merged by hand). True also when the
 * branch no longer exists (removed after a manual merge: nothing is left to merge).
 */
export async function branchAlreadyMerged(mainPath: string, branch: string): Promise<boolean> {
  const isRepo = await runGit(['rev-parse', '--git-dir'], { cwd: mainPath })
    .then(() => true)
    .catch(() => false);
  if (!isRepo) return false;
  const exists = await runGit(['rev-parse', '-q', '--verify', `refs/heads/${branch}`], { cwd: mainPath })
    .then(() => true)
    .catch(() => false);
  if (!exists) return true;
  return runGit(['merge-base', '--is-ancestor', branch, 'HEAD'], { cwd: mainPath })
    .then(() => true)
    .catch(() => false);
}

/**
 * The git part of `ChainHost.mergeJobWorktree`: refuses while the worktree has an unfinished
 * merge or markers left in `conflictFiles`, commits leftover changes, then merges the branch into
 * the main checkout. `merged: false`: the branch had nothing new. Cleanup and push are the caller's.
 */
export async function mergeWorktreeBranch(
  git: Pick<GitService, 'stageAndCommit'>,
  mainPath: string,
  worktreePath: string,
  branch: string,
  jobTitle: string,
  conflictFiles: string[] = []
): Promise<{ ok: true; merged: boolean } | Extract<JobMergeResult, { ok: false }>> {
  // An unfinished merge or leftover conflict markers would otherwise be committed as they are
  const unresolved = await unresolvedConflict(worktreePath, conflictFiles);
  if (unresolved) {
    return { ok: false, conflict: true, unresolved: true, files: conflictFiles, targetBranch: await currentBranch(mainPath), message: unresolved };
  }
  const status = () => out(['status', '--porcelain'], worktreePath).then((o) => o.trim()).catch(() => '');
  if (await status()) {
    try {
      await git.stageAndCommit(worktreePath, `Chain job: ${jobTitle}`);
    } catch (err) {
      if (await status()) {
        return {
          ok: false,
          conflict: false,
          message: `Could not commit worktree changes for "${jobTitle}": ${err instanceof Error ? err.message : String(err)}`,
        };
      }
    }
  }
  const ahead = await out(['rev-list', '--count', `HEAD..${branch}`], mainPath)
    .then((o) => Number(o.trim()))
    .catch(() => 0);
  if (!ahead) return { ok: true, merged: false };
  const merged = await mergeIntoCheckout(mainPath, branch, jobTitle);
  return merged.ok ? { ok: true, merged: true } : { conflict: true, ...merged };
}
