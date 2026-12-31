import { execFile, type ChildProcess } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import type { GitBranchInfo, GitFileStatus, GitStatusInfo } from '../types/index.js';
import { copyWorktreeLocalFiles } from './worktree-setup.js';

const execFileAsync = promisify(execFile);

const FETCH_TIMEOUT_MS = 2 * 60_000;
const PUSH_TIMEOUT_MS = 5 * 60_000;

/** The git command, skipping leading `-c name=value` settings. */
function gitCommandName(args: string[]): string {
  let i = 0;
  while (args[i] === '-c') i += 2;
  return args[i] ?? '';
}

/**
 * Time limit for commands that talk to a remote. A stalled connection or a sign-in window nobody
 * sees would otherwise hold the folder's git lock forever, and no chat there could send again.
 */
export function gitNetworkTimeoutMs(args: string[]): number | undefined {
  const command = gitCommandName(args);
  if (command === 'push') return PUSH_TIMEOUT_MS;
  if (command === 'fetch' || command === 'ls-remote' || command === 'pull') return FETCH_TIMEOUT_MS;
  return undefined;
}

/** Stops git and the helpers it started (git-remote-https, credential helpers). */
export function killGit(child: ChildProcess): void {
  if (process.platform === 'win32' && child.pid) {
    execFile('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }, () => {});
  } else {
    child.kill('SIGTERM');
  }
}

export function gitTimeoutError(args: string[], timeoutMs: number): Error {
  return new Error(`git ${gitCommandName(args)} got no answer after ${Math.round(timeoutMs / 1000)} seconds and was stopped.`);
}

export interface GitCommandOptions {
  cwd: string;
  env?: NodeJS.ProcessEnv;
  maxBuffer?: number;
  /** Fails the command after this long. Default: only for commands that use the network. */
  timeoutMs?: number;
  /** Redirects `core.hooksPath` to the null device so repository git hooks do not run on the host. */
  disableHooks?: boolean;
}

const NULL_HOOKS_PATH = process.platform === 'win32' ? 'NUL' : '/dev/null';

export function runGit(
  args: string[],
  options: GitCommandOptions
): Promise<{ stdout: string; stderr: string }> {
  const finalArgs = options.disableHooks
    ? ['-c', `core.hooksPath=${NULL_HOOKS_PATH}`, ...args]
    : args;
  const running = execFileAsync('git', finalArgs, {
    cwd: options.cwd,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...options.env },
    maxBuffer: options.maxBuffer ?? 10 * 1024 * 1024,
    windowsHide: true,
  });
  const timeoutMs = options.timeoutMs ?? gitNetworkTimeoutMs(args);
  if (timeoutMs === undefined) return running;
  // Settles at the limit, not when the process closes: a leftover helper can keep its output pipes open
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      killGit(running.child);
      reject(gitTimeoutError(args, timeoutMs));
    }, timeoutMs);
  });
  return Promise.race([running, limit]).finally(() => clearTimeout(timer));
}

/**
 * Environment that answers git's sign-in question with a GitHub token. Git itself matches the URL,
 * so only `https://github.com` ever gets it: a remote on another host must not receive the token.
 * The helper line is fixed text and reads the token from the environment (needs git 2.31 or newer).
 */
export function gitHubAuthEnv(token: string, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const count = Number.parseInt(base.GIT_CONFIG_COUNT ?? '', 10) || 0;
  return {
    GIT_CONFIG_COUNT: String(count + 1),
    [`GIT_CONFIG_KEY_${count}`]: 'credential.https://github.com.helper',
    [`GIT_CONFIG_VALUE_${count}`]:
      '!f() { test "$1" = get && echo username=x-access-token && echo "password=$LOCAL_CODE_GIT_TOKEN"; }; f',
    LOCAL_CODE_GIT_TOKEN: token,
    // No other program may ask for a password in the background
    GIT_ASKPASS: '',
  };
}

/** Branch names, bases and URLs from outside must never be read by git as an option (`--output=…`). */
export function assertNotGitOption(value: string, what: string): string {
  if (value.trim().startsWith('-')) throw new Error(`Invalid ${what}: "${value}"`);
  return value;
}

export function parseGitHubRemote(url: string): { owner: string; repo: string } | null {
  const trimmed = url.trim();
  // SSH: git@github.com:owner/repo.git
  const sshMatch = trimmed.match(/^git@github\.com:([^/]+)\/([^/]+?)(?:\.git)?$/i);
  if (sshMatch) {
    return { owner: sshMatch[1], repo: sshMatch[2] };
  }
  // HTTPS: https://github.com/owner/repo(.git)
  const httpsMatch = trimmed.match(/^https?:\/\/(?:[^@]+@)?github\.com\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/i);
  if (httpsMatch) {
    return { owner: httpsMatch[1], repo: httpsMatch[2] };
  }
  // ssh://git@github.com/owner/repo.git
  const sshProtoMatch = trimmed.match(/^ssh:\/\/git@github\.com\/([^/]+)\/([^/]+?)(?:\.git)?$/i);
  if (sshProtoMatch) {
    return { owner: sshProtoMatch[1], repo: sshProtoMatch[2] };
  }
  return null;
}

export class GitService {
  async isGitRepo(cwd: string): Promise<boolean> {
    try {
      const { stdout } = await runGit(['rev-parse', '--is-inside-work-tree'], { cwd });
      return stdout.trim() === 'true';
    } catch {
      return false;
    }
  }

  async getStatus(cwd: string): Promise<GitStatusInfo> {
    const isRepo = await this.isGitRepo(cwd);
    if (!isRepo) {
      return {
        isRepo: false,
        branch: null,
        ahead: 0,
        behind: 0,
        remoteOwner: null,
        remoteRepo: null,
        files: [],
        clean: true,
      };
    }

    const { stdout } = await runGit(['status', '--porcelain=v1', '--branch'], { cwd });
    const lines = stdout.split(/\r?\n/).filter(Boolean);

    let branch: string | null = null;
    let ahead = 0;
    let behind = 0;
    const files: GitFileStatus[] = [];

    for (const line of lines) {
      if (line.startsWith('## ')) {
        const header = line.slice(3);
        const noCommitsMatch = header.match(/^No commits yet on (.+)$/);
        if (noCommitsMatch) {
          branch = noCommitsMatch[1].trim();
          continue;
        }
        const branchPart = header.split('...')[0];
        branch = branchPart.split(' ')[0].trim();
        const aheadMatch = header.match(/ahead (\d+)/);
        const behindMatch = header.match(/behind (\d+)/);
        if (aheadMatch) ahead = Number(aheadMatch[1]);
        if (behindMatch) behind = Number(behindMatch[1]);
        continue;
      }

      if (line.length >= 4) {
        const indexStatus = line[0];
        const workTreeStatus = line[1];
        const filePath = line.slice(3).trim();
        const untracked = indexStatus === '?' && workTreeStatus === '?';
        const staged = !untracked && indexStatus !== ' ';
        files.push({
          path: filePath,
          indexStatus,
          workTreeStatus,
          staged,
          untracked,
        });
      }
    }

    const remote = await this.getRemoteRepo(cwd);

    return {
      isRepo: true,
      branch,
      ahead,
      behind,
      remoteOwner: remote?.owner ?? null,
      remoteRepo: remote?.repo ?? null,
      files,
      clean: files.length === 0,
    };
  }

  async getRemoteRepo(cwd: string): Promise<{ owner: string; repo: string; url: string } | null> {
    try {
      const { stdout } = await runGit(['remote', 'get-url', 'origin'], { cwd });
      const url = stdout.trim();
      const parsed = parseGitHubRemote(url);
      if (!parsed) return null;
      return { ...parsed, url };
    } catch {
      return null;
    }
  }

  async getDefaultBaseBranch(cwd: string): Promise<string> {
    try {
      const { stdout } = await runGit(['symbolic-ref', 'refs/remotes/origin/HEAD'], { cwd });
      // Keep the whole name: branches can contain slashes (`feature/login`)
      return stdout.trim().replace(/^refs\/remotes\/origin\//, '') || 'main';
    } catch {
      const branches = await this.listBranches(cwd);
      if (branches.some((b) => b.name === 'main')) return 'main';
      if (branches.some((b) => b.name === 'master')) return 'master';
      return 'main';
    }
  }

  async getDiff(
    cwd: string,
    options: { staged?: boolean; base?: string; filePath?: string; disableHooks?: boolean } = {}
  ): Promise<string> {
    const args = ['diff'];
    if (options.staged) {
      args.push('--cached');
    } else if (options.base) {
      args.push(`${assertNotGitOption(options.base, 'base branch')}...HEAD`);
    }
    if (options.filePath) {
      args.push('--', options.filePath);
    }
    const { stdout } = await runGit(args, { cwd, disableHooks: options.disableHooks });
    return stdout;
  }

  async getLogSummary(cwd: string, base?: string, limit = 15): Promise<string> {
    if (base) assertNotGitOption(base, 'base branch');
    try {
      const range = base ? `${base}..HEAD` : `-n ${limit}`;
      const args = base
        ? ['log', range, '--oneline', `-n`, String(limit)]
        : ['log', '--oneline', `-n`, String(limit)];
      const { stdout } = await runGit(args, { cwd });
      return stdout.trim();
    } catch {
      return '';
    }
  }

  async listBranches(cwd: string): Promise<GitBranchInfo[]> {
    try {
      const { stdout } = await runGit(['branch', '--format=%(HEAD)|%(refname:short)'], { cwd });
      const localBranches: GitBranchInfo[] = stdout
        .split(/\r?\n/)
        .filter(Boolean)
        .map((line) => {
          const [head, name] = line.split('|');
          return {
            name: name.trim(),
            current: head.trim() === '*',
            remote: false,
          };
        });

      const localSet = new Set(localBranches.map((b) => b.name));
      try {
        const { stdout: remoteOut } = await runGit(
          ['branch', '-r', '--format=%(refname:short)'],
          { cwd }
        );
        for (const rawLine of remoteOut.split(/\r?\n/)) {
          const ref = rawLine.trim();
          if (!ref || ref.endsWith('/HEAD') || ref.includes(' -> ')) continue;
          const shortName = ref.startsWith('origin/') ? ref.slice('origin/'.length) : ref;
          if (!shortName || shortName === 'HEAD' || localSet.has(shortName)) continue;
          localSet.add(shortName);
          localBranches.push({
            name: shortName,
            current: false,
            remote: true,
          });
        }
      } catch {
        // Repo may have no remote tracking refs yet
      }

      return localBranches;
    } catch {
      return [];
    }
  }

  async createBranch(
    cwd: string,
    name: string,
    checkout = true,
    options: { disableHooks?: boolean } = {}
  ): Promise<void> {
    const cleanName = name.trim();
    if (!cleanName || /\s/.test(cleanName)) {
      throw new Error(`Invalid branch name: "${name}"`);
    }
    assertNotGitOption(cleanName, 'branch name');
    if (checkout) {
      await runGit(['checkout', '-b', cleanName], { cwd, disableHooks: options.disableHooks });
    } else {
      await runGit(['branch', cleanName], { cwd, disableHooks: options.disableHooks });
    }
  }

  async checkoutBranch(
    cwd: string,
    name: string,
    options: { disableHooks?: boolean } = {}
  ): Promise<void> {
    const clean = assertNotGitOption(name.trim().replace(/^origin\//, ''), 'branch name');
    try {
      // `--`: a name is never taken as a path (`checkout .` would throw away every change)
      await runGit(['checkout', clean, '--'], { cwd, disableHooks: options.disableHooks });
    } catch (err) {
      // If branch only exists on origin, create a local tracking branch automatically
      try {
        await runGit(['checkout', '-b', clean, '--track', `origin/${clean}`], {
          cwd,
          disableHooks: options.disableHooks,
        });
      } catch {
        throw err;
      }
    }
  }

  async initRepo(
    cwd: string,
    options: { remoteUrl?: string; defaultBranch?: string } = {}
  ): Promise<void> {
    const branch = options.defaultBranch?.trim() || 'main';
    try {
      await runGit(['init', '-b', branch], { cwd });
    } catch {
      await runGit(['init'], { cwd });
    }
    if (options.remoteUrl?.trim()) {
      await this.setRemoteOrigin(cwd, options.remoteUrl.trim());
    }
  }

  async setRemoteOrigin(cwd: string, remoteUrl: string): Promise<void> {
    const cleanUrl = remoteUrl.trim();
    if (!cleanUrl) throw new Error('Remote URL is required.');
    assertNotGitOption(cleanUrl, 'remote URL');
    try {
      await runGit(['remote', 'get-url', 'origin'], { cwd });
      await runGit(['remote', 'set-url', 'origin', cleanUrl], { cwd });
    } catch {
      await runGit(['remote', 'add', 'origin', cleanUrl], { cwd });
    }
  }

  /** Runs `fn` with the env that lets git sign in to github.com with the token (none = plain env). */
  async runWithAuthEnv<T>(
    token: string | undefined,
    fn: (authEnv?: NodeJS.ProcessEnv) => Promise<T>
  ): Promise<T> {
    return fn(token ? gitHubAuthEnv(token) : undefined);
  }

  /**
   * Also updates origin/HEAD, which git otherwise keeps from the first clone even after the default
   * branch changes on GitHub (needs git 2.48 or newer; older versions ignore the setting).
   */
  async fetchOrigin(cwd: string, options: { token?: string } = {}): Promise<void> {
    await this.runWithAuthEnv(options.token, (authEnv) =>
      runGit(['-c', 'remote.origin.followRemoteHEAD=always', 'fetch', '--prune', 'origin'], { cwd, env: authEnv })
    );
  }

  async cloneRepo(
    cloneUrl: string,
    targetDir: string,
    options: { branch?: string; token?: string } = {}
  ): Promise<string> {
    const resolvedTarget = path.resolve(targetDir);
    await fs.mkdir(path.dirname(resolvedTarget), { recursive: true });
    const args = ['clone'];
    if (options.branch?.trim()) {
      args.push('--branch', assertNotGitOption(options.branch.trim(), 'branch name'));
    }
    args.push('--', assertNotGitOption(cloneUrl.trim(), 'repository URL'), resolvedTarget);
    await this.runWithAuthEnv(options.token, (authEnv) =>
      runGit(args, { cwd: path.dirname(resolvedTarget), env: authEnv })
    );
    return resolvedTarget;
  }

  async stageAndCommit(
    cwd: string,
    message: string,
    files?: string[],
    options: { disableHooks?: boolean } = {}
  ): Promise<{ commitSha: string; summary: string }> {
    const cleanMsg = message.trim();
    if (!cleanMsg) {
      throw new Error('Commit message cannot be empty.');
    }

    if (files && files.length > 0) {
      await runGit(['add', '--', ...files], { cwd, disableHooks: options.disableHooks });
    } else {
      await runGit(['add', '-A'], { cwd, disableHooks: options.disableHooks });
    }

    const { stdout } = await runGit(['commit', '-m', cleanMsg], { cwd, disableHooks: options.disableHooks });
    const shaRes = await runGit(['rev-parse', 'HEAD'], { cwd, disableHooks: options.disableHooks });
    return {
      commitSha: shaRes.stdout.trim(),
      summary: stdout.trim(),
    };
  }

  /**
   * Pushes a branch to origin. A GitHub token is passed through the environment
   * (`gitHubAuthEnv`), never through .git/config or process arguments.
   */
  async pushBranch(
    cwd: string,
    branch: string,
    options: { token?: string; setUpstream?: boolean; remote?: string; disableHooks?: boolean } = {}
  ): Promise<{ stdout: string; stderr: string }> {
    const remote = options.remote ?? 'origin';
    const args = ['push'];
    if (options.setUpstream !== false) {
      args.push('-u');
    }
    args.push(remote, assertNotGitOption(branch, 'branch name'));

    return this.runWithAuthEnv(options.token, (authEnv) =>
      runGit(args, { cwd, env: authEnv, disableHooks: options.disableHooks })
    );
  }

  /**
   * Creates an isolated git worktree on a new (or existing) branch so parallel
   * chat sessions can edit code without colliding with the main checkout.
   */
  async createWorktree(
    repoRoot: string,
    branchName: string,
    worktreeDir: string
  ): Promise<{ path: string; branch: string }> {
    const cleanBranch = branchName.trim();
    if (!cleanBranch || /\s/.test(cleanBranch)) {
      throw new Error(`Invalid worktree branch name: "${branchName}"`);
    }
    assertNotGitOption(cleanBranch, 'worktree branch name');
    await fs.mkdir(path.dirname(worktreeDir), { recursive: true });
    // Prune stale admin entries for folders deleted outside `git worktree remove`
    // so recreating a worktree on an existing branch does not fail.
    await runGit(['worktree', 'prune'], { cwd: repoRoot }).catch(() => {});
    const branches = await this.listBranches(repoRoot);
    const exists = branches.some((b) => b.name === cleanBranch);
    const args = exists
      ? ['worktree', 'add', worktreeDir, cleanBranch]
      : ['worktree', 'add', '-b', cleanBranch, worktreeDir];
    await runGit(args, { cwd: repoRoot });
    await copyWorktreeLocalFiles(repoRoot, worktreeDir).catch(() => {});
    return { path: worktreeDir, branch: cleanBranch };
  }

  async removeWorktree(repoRoot: string, worktreeDir: string): Promise<void> {
    try {
      await runGit(['worktree', 'remove', '--force', worktreeDir], { cwd: repoRoot });
    } catch {
      await fs.rm(worktreeDir, { recursive: true, force: true }).catch(() => {});
      await runGit(['worktree', 'prune'], { cwd: repoRoot }).catch(() => {});
    }
  }

  /** Reconnects linked worktrees after the main checkout or the worktrees moved (both directions). */
  async repairWorktrees(repoRoot: string, worktreeDirs: string[]): Promise<void> {
    await runGit(['worktree', 'repair', ...worktreeDirs], { cwd: repoRoot });
  }

  async listWorktrees(repoRoot: string): Promise<Array<{ path: string; branch: string | null; head: string | null }>> {
    try {
      const { stdout } = await runGit(['worktree', 'list', '--porcelain'], { cwd: repoRoot });
      const blocks = stdout.trim().split(/\r?\n\r?\n/).filter(Boolean);
      return blocks.map((block) => {
        let wtPath = '';
        let branch: string | null = null;
        let head: string | null = null;
        for (const line of block.split(/\r?\n/)) {
          if (line.startsWith('worktree ')) wtPath = line.slice(9).trim();
          else if (line.startsWith('HEAD ')) head = line.slice(5).trim();
          else if (line.startsWith('branch ')) branch = line.slice(7).trim().replace(/^refs\/heads\//, '');
        }
        return { path: wtPath, branch, head };
      });
    } catch {
      return [];
    }
  }
}
