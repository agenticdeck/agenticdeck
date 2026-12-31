/**
 * Which commits belong to a plan phase. Shared by Undo phase and the phase report.
 *
 * Only commits recorded on the phase's chain jobs count, so work committed between jobs,
 * between chains or after the phase is never included. Commits already reverted are left out.
 */
import { runGit } from '@local-code/core';
import type { JobChain } from './job-chains.js';

/** Commits a checkout gained between `base` and `head` (first-parent, so a merge counts once). */
export async function listAddedCommits(
  cwd: string,
  base: string | null | undefined,
  head: string | null | undefined
): Promise<string[]> {
  if (!head || head === base) return [];
  if (!base) return [head];
  try {
    const { stdout } = await runGit(['rev-list', '--first-parent', `${base}..${head}`], { cwd });
    return stdout.split('\n').map((l) => l.trim()).filter(Boolean);
  } catch {
    return [head];
  }
}

export interface PhaseCommits {
  /** Newest first, children always before parents. */
  commits: string[];
  /** Titles of jobs that ran before per-job commits were recorded. */
  incomplete: string[];
  /** Recorded commits of finished jobs that are no longer in HEAD's history. */
  missing: string[];
}

/** Commits undone by a later `git revert` (a revert that was itself reverted does not count). */
async function listRevertedCommits(cwd: string): Promise<Set<string>> {
  const { stdout } = await runGit(
    ['log', '--topo-order', '--grep=This reverts commit', '--format=%H%x1f%B%x1e', 'HEAD'],
    { cwd }
  );
  const reverted = new Set<string>();
  for (const entry of stdout.split('\x1e')) {
    const [sha, body = ''] = entry.trim().split('\x1f');
    if (!sha || reverted.has(sha)) continue;
    for (const match of body.matchAll(/This reverts commit ([0-9a-f]{40,64})/g)) reverted.add(match[1]!);
  }
  return reverted;
}

export async function collectPhaseCommitShas(cwd: string, chains: readonly JobChain[]): Promise<PhaseCommits> {
  const { stdout } = await runGit(['rev-list', '--topo-order', 'HEAD'], { cwd });
  const history = stdout.split('\n').map((l) => l.trim()).filter(Boolean);
  const inHistory = new Set(history);

  const wanted = new Set<string>();
  const incomplete: string[] = [];
  const missing: string[] = [];
  for (const job of chains.flatMap((c) => c.jobs)) {
    if (!job.commits) {
      if (job.status === 'done' && job.commitSha) incomplete.push(job.title);
      continue;
    }
    for (const sha of job.commits) {
      if (inHistory.has(sha)) wanted.add(sha);
      else if (job.status === 'done') missing.push(sha);
    }
  }

  if (wanted.size > 0) {
    for (const sha of await listRevertedCommits(cwd)) wanted.delete(sha);
  }
  return { commits: history.filter((sha) => wanted.has(sha)), incomplete, missing };
}
