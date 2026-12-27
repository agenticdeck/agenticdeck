import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runGit, type GitService } from './git-service.js';
import { filePathKey, listDirtyFiles } from './turn-files.js';
import { renderManagedBlock } from '../context/ruleset-blocks.js';
import { renderBranchWorkflowBody } from '../context/ruleset-sections.js';

/**
 * "Always push" workflow (like Claude Code / Antigravity on the web): every chat turn
 * in an opted-in repo works on one shared work branch, and its changes are committed
 * and pushed to GitHub as soon as the turn ends, so nothing is left only on this PC.
 */

export interface AutoSyncResult {
  status: 'pushed' | 'committed' | 'switched' | 'updated' | 'nothing' | 'skipped' | 'error';
  branch: string | null;
  commitSha?: string;
  message: string;
  /** Files changed by this turn and another running turn: not committed now; the last of those turns commits them. */
  heldBack?: string[];
  /** Which other running chat changed each held-back file. */
  heldBackBy?: Array<{ path: string; otherSessionId: string; otherTitle: string }>;
  /** Files changed outside any tracked turn while other turns run: left for a later turn. */
  leftUncommitted?: string[];
}

async function git(cwd: string, args: string[], env?: NodeJS.ProcessEnv): Promise<string> {
  const { stdout } = await runGit(args, { cwd, env });
  return stdout.trim();
}

async function tryGit(cwd: string, args: string[], env?: NodeJS.ProcessEnv): Promise<string | null> {
  try {
    return await git(cwd, args, env);
  } catch {
    return null;
  }
}

function gitErr(err: unknown): string {
  const e = err as { stderr?: string; message?: string };
  return (e?.stderr || e?.message || String(err)).trim().split(/\r?\n/).slice(-3).join(' ');
}

export function isValidBranchName(name: string): boolean {
  return /^(?!\/|.*\/$|.*\.\.|.*@\{|.*\.lock$)[A-Za-z0-9._/-]+$/.test(name) && !name.startsWith('-');
}

async function currentBranch(cwd: string): Promise<string | null> {
  const b = await tryGit(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']);
  return b && b !== 'HEAD' ? b : null;
}

/**
 * Makes sure the checkout is on the work branch before a turn: switches to it
 * (creating it from the current HEAD, or tracking origin/<branch> if it exists on
 * GitHub), and brings in commits pushed from other machines or web agents. Local
 * commits that were never pushed are rebased on top. Uncommitted changes are kept.
 * When the checkout can't be brought up to date, the result says so.
 */
export async function prepareWorkBranch(
  git_: GitService,
  cwd: string,
  branch: string,
  options: { token?: string | null; allowRebase?: boolean } = {}
): Promise<AutoSyncResult> {
  if (!isValidBranchName(branch)) {
    return { status: 'error', branch, message: `Invalid work branch name "${branch}".` };
  }
  // Fetch is best-effort (offline is fine; we push later)
  let fetchError = '';
  if (await tryGit(cwd, ['remote', 'get-url', 'origin'])) {
    await git_.fetchOrigin(cwd, { token: options.token ?? undefined }).catch((err) => {
      fetchError = gitErr(err) || 'fetch failed';
    });
  }
  const hasRemote = Boolean(await tryGit(cwd, ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${branch}`]));
  const current = await currentBranch(cwd);

  let switched = '';
  if (current !== branch) {
    const hasLocal = Boolean(await tryGit(cwd, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]));
    try {
      if (hasLocal) await git(cwd, ['checkout', branch]);
      else if (hasRemote) await git(cwd, ['checkout', '-b', branch, '--track', `origin/${branch}`]);
      else await git(cwd, ['checkout', '-b', branch]);
      switched = hasLocal || hasRemote ? `Switched to ${branch}` : `Created ${branch} from ${current ?? 'HEAD'}`;
    } catch (err) {
      return {
        status: 'error',
        branch: current,
        message: `Could not switch to work branch "${branch}" (uncommitted changes conflict?): ${gitErr(err)}`,
      };
    }
  }

  const prefix = switched ? `${switched}. ` : '';
  const behind = hasRemote ? Number(await tryGit(cwd, ['rev-list', '--count', `HEAD..origin/${branch}`])) || 0 : 0;
  if (behind > 0) {
    const commits = `${behind} newer commit${behind === 1 ? '' : 's'}`;
    const ahead = Number(await tryGit(cwd, ['rev-list', '--count', `origin/${branch}..HEAD`])) || 0;
    const stale = (why: string): AutoSyncResult => ({
      status: 'error',
      branch,
      message: `${prefix}GitHub has ${commits} on ${branch}, but this copy could not be updated: ${why} Nothing was lost. Fix this before making more changes.`,
    });
    if (ahead === 0) {
      try {
        await git(cwd, ['merge', '--ff-only', `origin/${branch}`]);
      } catch (err) {
        return stale(`uncommitted changes are in the way (${gitErr(err)}).`);
      }
    } else if (options.allowRebase === false) {
      return stale('another chat is running here and there are commits that were not pushed yet.');
    } else if (await tryGit(cwd, ['status', '--porcelain', '--untracked-files=no'])) {
      return stale('there are both uncommitted changes and commits that were not pushed yet.');
    } else {
      try {
        await git(cwd, ['rebase', `origin/${branch}`]);
      } catch (err) {
        await tryGit(cwd, ['rebase', '--abort']);
        return stale(`it conflicts with commits made here (${gitErr(err)}).`);
      }
    }
    return { status: 'updated', branch, message: `${prefix}Updated ${branch} with ${commits} from GitHub` };
  }
  if (fetchError) {
    return {
      status: 'skipped',
      branch,
      message: `${prefix}Could not check GitHub for newer commits, so this copy may be out of date: ${fetchError}`,
    };
  }
  return { status: switched ? 'switched' : 'nothing', branch, message: switched || `On ${branch}` };
}

/**
 * Commits everything in the working tree and pushes the current branch. Refuses to
 * push the repo's default branch when a work branch is configured (protects main).
 * If GitHub has newer commits, rebases onto them first; on conflict it aborts and
 * reports instead of forcing anything.
 */
export async function commitAndPushAll(
  git_: GitService,
  cwd: string,
  options: {
    message: string;
    workBranch?: string | null;
    protectBranch?: string | null;
    token?: string | null;
    /** Commit only these repo-relative paths (others stay uncommitted). Omit to commit everything. */
    paths?: string[];
    /**
     * On a rejected push, rebase onto GitHub and retry (default true). Turned off while other
     * turns are still editing the folder: a rebase needs a clean tree and would touch their files.
     */
    rebaseOnReject?: boolean;
  }
): Promise<AutoSyncResult> {
  const branch = await currentBranch(cwd);
  if (!branch) return { status: 'skipped', branch: null, message: 'Detached HEAD; not auto-pushing.' };
  if (options.protectBranch && branch === options.protectBranch && options.workBranch && branch !== options.workBranch) {
    return {
      status: 'skipped',
      branch,
      message: `On ${branch}, not the work branch ${options.workBranch}; auto-push skipped to protect ${branch}.`,
    };
  }

  let commitSha: string | undefined;
  if (options.paths) {
    if (options.paths.length > 0) {
      try {
        commitSha = await commitPaths(cwd, options.paths, options.message);
      } catch (err) {
        return { status: 'error', branch, message: `Auto-commit failed: ${gitErr(err)}` };
      }
    }
  } else if ((await git(cwd, ['status', '--porcelain'])).length > 0) {
    try {
      const res = await git_.stageAndCommit(cwd, options.message);
      commitSha = res.commitSha;
    } catch (err) {
      // Files that differ only in line endings (autocrlf) look modified until they are staged,
      // and then there is nothing to commit. That isn't a failure.
      const stillDirty = (await tryGit(cwd, ['status', '--porcelain'])) !== '';
      if (stillDirty) return { status: 'error', branch, message: `Auto-commit failed: ${gitErr(err)}` };
    }
  }

  const upstreamAhead = await tryGit(cwd, ['rev-list', '--count', `origin/${branch}..HEAD`]);
  const needsPush = upstreamAhead === null || Number(upstreamAhead) > 0; // null: branch not on GitHub yet
  if (!needsPush) {
    return { status: 'nothing', branch, message: 'No changes to push.' };
  }
  const hasOrigin = Boolean(await tryGit(cwd, ['remote', 'get-url', 'origin']));
  if (!hasOrigin) {
    return commitSha
      ? { status: 'committed', branch, commitSha, message: 'Committed locally (no origin remote to push to).' }
      : { status: 'nothing', branch, message: 'No origin remote.' };
  }

  const token = options.token ?? undefined;
  try {
    await git_.pushBranch(cwd, branch, { token });
  } catch (firstErr) {
    if (options.rebaseOnReject === false) {
      return {
        status: commitSha ? 'committed' : 'skipped',
        branch,
        commitSha,
        message: `${commitSha ? `Committed ${commitSha.slice(0, 7)} locally` : 'Not pushed'}: GitHub has newer commits and another chat is still working here, so the push waits for the next turn.`,
      };
    }
    // Rejected (non-fast-forward): rebase onto GitHub's version, then retry once
    try {
      await git_.fetchOrigin(cwd, { token });
      await git(cwd, ['rebase', `origin/${branch}`]);
      await git_.pushBranch(cwd, branch, { token });
    } catch (err) {
      await tryGit(cwd, ['rebase', '--abort']);
      return {
        status: 'error',
        branch,
        commitSha,
        message: `Committed${commitSha ? ` ${commitSha.slice(0, 7)}` : ''} but push failed: ${gitErr(err) || gitErr(firstErr)}. Resolve in the Git panel, then push.`,
      };
    }
  }
  const head = commitSha ?? (await tryGit(cwd, ['rev-parse', 'HEAD'])) ?? undefined;
  return {
    status: 'pushed',
    branch,
    commitSha: head,
    message: `Pushed ${head ? head.slice(0, 7) : ''} to origin/${branch}`.trim(),
  };
}

/**
 * Stages and commits only `paths` (new, changed or deleted), leaving every other change and
 * anything already staged elsewhere out of the commit. Returns the new commit, or undefined
 * when the paths turn out to have nothing to commit (e.g. line-ending-only differences).
 */
async function commitPaths(cwd: string, wantedPaths: string[], message: string): Promise<string | undefined> {
  // Only paths that still have changes: git refuses pathspecs that match nothing
  const wanted = new Set(wantedPaths.map(filePathKey));
  const paths = (await listDirtyFiles(cwd)).filter((p) => wanted.has(filePathKey(p)));
  if (paths.length === 0) return undefined;
  const list = path.join(os.tmpdir(), `local-code-paths-${crypto.randomUUID()}`);
  await fs.writeFile(list, paths.join('\0'), 'utf8');
  try {
    const spec = ['--pathspec-from-file', list, '--pathspec-file-nul'];
    await git(cwd, ['--literal-pathspecs', 'add', '-A', ...spec]);
    const staged = (await git(cwd, ['diff', '--cached', '--no-renames', '--name-only', '-z'])).split('\0');
    if (!staged.some((p) => p && wanted.has(filePathKey(p)))) return undefined;
    await git(cwd, ['--literal-pathspecs', 'commit', '-m', message.trim(), ...spec]);
    return (await git(cwd, ['rev-parse', 'HEAD'])) || undefined;
  } finally {
    await fs.rm(list, { force: true }).catch(() => {});
  }
}

export function autoCommitMessage(prompt: string, chatTitle: string, backendLabel: string): string {
  const firstLine = prompt.replace(/\s+/g, ' ').trim().slice(0, 68) || 'agent changes';
  return `AgenticDeck: ${firstLine}\n\nChat: ${chatTitle}\nAgent: ${backendLabel}\nAuto-committed by AgenticDeck after the chat turn.`;
}

const BRANCH_WORKFLOW_BLOCK_RE =
  /<!--\s*local_code:branch-workflow:start(?:\s+hash=[0-9a-f]{8})?\s*-->[\s\S]*?<!--\s*local_code:branch-workflow:end\s*-->/i;

export function branchWorkflowRules(workBranch: string, mainBranch: string): string {
  return renderManagedBlock('branch-workflow', renderBranchWorkflowBody(workBranch, mainBranch)).block;
}

/**
 * Writes/updates the branch rules block in AGENTS.md (replacing a previous block, hashed or legacy)
 * and makes sure CLAUDE.md imports AGENTS.md, since Claude Code only reads CLAUDE.md on its own.
 */
export async function writeBranchWorkflowRules(cwd: string, workBranch: string, mainBranch: string): Promise<string[]> {
  const changed: string[] = [];
  const block = branchWorkflowRules(workBranch, mainBranch);
  const agentsPath = path.join(cwd, 'AGENTS.md');
  const raw = await fs.readFile(agentsPath, 'utf8').catch(() => '');
  // Compare without line endings and write back the file's own: Windows checkouts use CRLF
  const eol = raw.includes('\r\n') ? '\r\n' : '\n';
  const existing = raw.replace(/\r\n/g, '\n');
  const next = BRANCH_WORKFLOW_BLOCK_RE.test(existing)
    ? existing.replace(BRANCH_WORKFLOW_BLOCK_RE, () => block)
    : existing.trim()
      ? `${existing.trimEnd()}\n\n${block}\n`
      : `# Agent instructions\n\n${block}\n`;
  if (next !== existing) {
    await fs.writeFile(agentsPath, next.replace(/\n/g, eol), 'utf8');
    changed.push('AGENTS.md');
  }

  const claudePath = path.join(cwd, 'CLAUDE.md');
  const claude = await fs.readFile(claudePath, 'utf8').catch(() => null);
  if (claude === null) {
    await fs.writeFile(claudePath, '@AGENTS.md\n', 'utf8');
    changed.push('CLAUDE.md');
  } else if (!/@AGENTS\.md|AGENTS\.md/.test(claude)) {
    await fs.writeFile(claudePath, `${claude.trimEnd()}\n\n@AGENTS.md\n`, 'utf8');
    changed.push('CLAUDE.md');
  }
  return changed;
}
