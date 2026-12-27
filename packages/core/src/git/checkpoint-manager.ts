import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { CheckpointInfo } from '../types/index.js';
import { GitService, runGit } from './git-service.js';

/**
 * Shadow-index Git Checkpoint manager.
 *
 * Captures the exact working tree state (tracked + untracked files, respecting
 * .gitignore) using a temporary GIT_INDEX_FILE, writes a tree + commit object,
 * and stores it under `refs/local-code/checkpoints/<sessionId>/<checkpointId>`.
 *
 * This never modifies the user's real git index, stash list, or branch history.
 */
export class CheckpointManager {
  private readonly git = new GitService();

  async createCheckpoint(
    cwd: string,
    sessionId: string,
    turnId: string,
    summary = 'Before agent edits'
  ): Promise<CheckpointInfo | null> {
    if (!(await this.git.isGitRepo(cwd))) {
      return null;
    }

    const checkpointId = `cp_${crypto.randomUUID().slice(0, 10)}`;
    const tmpIndex = path.join(os.tmpdir(), `local-code-idx-${crypto.randomUUID()}`);

    try {
      // Seed temp index from HEAD if repo has commits
      let parentCommit: string | null = null;
      try {
        const { stdout } = await runGit(['rev-parse', 'HEAD'], { cwd });
        parentCommit = stdout.trim() || null;
      } catch {
        parentCommit = null;
      }

      const env = { GIT_INDEX_FILE: tmpIndex };
      if (parentCommit) {
        await runGit(['read-tree', parentCommit], { cwd, env });
      }

      // Stage all tracked and untracked (non-ignored) files into the shadow index
      await runGit(['add', '-A'], { cwd, env });
      const { stdout: treeOut } = await runGit(['write-tree'], { cwd, env });
      const treeSha = treeOut.trim();

      const commitArgs = ['commit-tree', treeSha, '-m', `AgenticDeck checkpoint: ${summary}`];
      if (parentCommit) {
        commitArgs.push('-p', parentCommit);
      }

      const { stdout: commitOut } = await runGit(commitArgs, {
        cwd,
        env: {
          ...env,
          GIT_AUTHOR_NAME: 'AgenticDeck',
          GIT_AUTHOR_EMAIL: 'checkpoint@localcode.local',
          GIT_COMMITTER_NAME: 'AgenticDeck',
          GIT_COMMITTER_EMAIL: 'checkpoint@localcode.local',
        },
      });
      const commitSha = commitOut.trim();

      const safeSession = sessionId.replace(/[^a-zA-Z0-9_-]/g, '_');
      const ref = `refs/local-code/checkpoints/${safeSession}/${checkpointId}`;
      await runGit(['update-ref', ref, commitSha], { cwd });

      return {
        id: checkpointId,
        sessionId,
        turnId,
        ref,
        commitSha,
        summary,
        createdAt: Date.now(),
      };
    } finally {
      await fs.unlink(tmpIndex).catch(() => {});
    }
  }

  /**
   * Restores the working directory to the exact tree recorded in `commitSha`,
   * removing files added after the checkpoint and restoring modified/deleted files.
   */
  async restoreCheckpoint(cwd: string, commitSha: string): Promise<{ restoredFiles: number; removedFiles: number }> {
    if (!(await this.git.isGitRepo(cwd))) {
      throw new Error('Workspace is not a git repository.');
    }

    const tmpIndex = path.join(os.tmpdir(), `local-code-restore-${crypto.randomUUID()}`);

    try {
      // List all files currently in working tree (tracked + untracked, non-ignored)
      const { stdout: currentTracked } = await runGit(['ls-files'], { cwd });
      const { stdout: currentUntracked } = await runGit(
        ['ls-files', '--others', '--exclude-standard'],
        { cwd }
      );
      const currentFiles = new Set(
        [...currentTracked.split(/\r?\n/), ...currentUntracked.split(/\r?\n/)].filter(Boolean)
      );

      // List all files in the checkpoint tree
      const { stdout: checkpointFilesOut } = await runGit(
        ['ls-tree', '-r', '--name-only', commitSha],
        { cwd }
      );
      const checkpointFiles = new Set(checkpointFilesOut.split(/\r?\n/).filter(Boolean));

      // Remove files that exist now but were NOT in the checkpoint
      let removedFiles = 0;
      for (const relPath of currentFiles) {
        if (!checkpointFiles.has(relPath)) {
          const fullPath = path.join(cwd, relPath);
          await fs.unlink(fullPath).catch(() => {});
          removedFiles++;
        }
      }

      // Checkout every file from the checkpoint tree into the working directory
      // using a temporary index so the user's staged index is untouched.
      const env = { GIT_INDEX_FILE: tmpIndex };
      await runGit(['read-tree', commitSha], { cwd, env });
      if (checkpointFiles.size > 0) {
        await runGit(['checkout-index', '-a', '-f'], { cwd, env });
      }

      return {
        restoredFiles: checkpointFiles.size,
        removedFiles,
      };
    } finally {
      await fs.unlink(tmpIndex).catch(() => {});
    }
  }
}
