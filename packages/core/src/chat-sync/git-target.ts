import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { GitService, gitNetworkTimeoutMs, gitTimeoutError, killGit } from '../git/git-service.js';
import type { ChatSyncFile, ChatSyncTarget } from './target.js';

/** Orphan branch in the workspace's own repo that holds the synced chats. Only the app writes it. */
export const CHAT_SYNC_BRANCH = 'localcode-chats';
/** When the branch would get more commits than this, it is rewritten as a single commit. */
export const CHAT_SYNC_SQUASH_LIMIT = 50;
/** Private local ref the fetched branch is kept under (not a local branch, so it never shows up as one). */
const LOCAL_REF = 'refs/localcode/chats';
/** Reserved domain (RFC 2606), so no GitHub account can ever claim the synced-chat commits. */
export const CHAT_SYNC_EMAIL = 'chat-sync@agenticdeck.invalid';

/** The push lost a race with another machine: read again, re-plan and retry. */
export class ChatSyncPushRejectedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ChatSyncPushRejectedError';
  }
}

interface GitRunResult {
  stdout: Buffer;
  stderr: string;
  code: number;
}

/** Runs git with binary-safe stdin/stdout. Never opens a console window on Windows. */
function git(cwd: string, args: string[], options: { env?: NodeJS.ProcessEnv; input?: Uint8Array | string } = {}): Promise<GitRunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn('git', args, {
      cwd,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...options.env },
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on('data', (d: Buffer) => out.push(d));
    child.stderr.on('data', (d: Buffer) => err.push(d));
    // Same limit as runGit: this runs inside the folder's git lock, which every new turn waits for
    const timeoutMs = gitNetworkTimeoutMs(args);
    const timer =
      timeoutMs === undefined
        ? undefined
        : setTimeout(() => {
            killGit(child);
            reject(gitTimeoutError(args, timeoutMs));
          }, timeoutMs);
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ stdout: Buffer.concat(out), stderr: Buffer.concat(err).toString('utf8'), code: code ?? 1 });
    });
    child.stdin.on('error', () => {});
    child.stdin.end(options.input ?? '');
  });
}

async function gitOk(cwd: string, args: string[], options: { env?: NodeJS.ProcessEnv; input?: Uint8Array | string } = {}): Promise<string> {
  const r = await git(cwd, args, options);
  if (r.code !== 0) throw new Error(`git ${args[0]} failed: ${r.stderr.trim() || `exit ${r.code}`}`);
  return r.stdout.toString('utf8').trim();
}

export interface GitBranchTargetOptions {
  /** Folder of the workspace (any checkout or worktree of the repo). */
  cwd: string;
  remote?: string;
  branch?: string;
  /** GitHub token for fetch / push (github.com only, like Always push). */
  token?: string | null;
  squashLimit?: number;
}

/**
 * `ChatSyncTarget` on an orphan branch, written only with git plumbing (temporary
 * GIT_INDEX_FILE, hash-object, write-tree, commit-tree, push of the ref), so the working tree,
 * the current branch, the real index and Always push commits are never touched.
 * `read()` remembers the tip it saw; `write()` builds on it and fails with
 * `ChatSyncPushRejectedError` if the branch moved meanwhile.
 */
export class GitBranchChatSyncTarget implements ChatSyncTarget {
  readonly kind = 'git-branch';
  private readonly cwd: string;
  private readonly remote: string;
  private readonly branch: string;
  private readonly token: string | undefined;
  private readonly squashLimit: number;
  private readonly auth = new GitService();
  /** Tip seen by the last read (null = branch doesn't exist yet; undefined = not read). */
  private base: string | null | undefined;
  /** Set by the last write: whether it rewrote the branch as one commit. */
  lastWriteSquashed = false;

  constructor(options: GitBranchTargetOptions) {
    this.cwd = options.cwd;
    this.remote = options.remote ?? 'origin';
    this.branch = options.branch ?? CHAT_SYNC_BRANCH;
    this.token = options.token ?? undefined;
    this.squashLimit = options.squashLimit ?? CHAT_SYNC_SQUASH_LIMIT;
  }

  private withAuth<T>(fn: (env?: NodeJS.ProcessEnv) => Promise<T>): Promise<T> {
    return this.auth.runWithAuthEnv(this.token, fn);
  }

  /** Commit the remote branch points at, or null when it doesn't exist. Throws when the remote can't be reached. */
  async remoteTip(): Promise<string | null> {
    const out = await this.withAuth((env) => gitOk(this.cwd, ['ls-remote', '--heads', this.remote, `refs/heads/${this.branch}`], { env }));
    const line = out.split('\n').find((l) => l.endsWith(`refs/heads/${this.branch}`));
    return line ? line.split(/\s+/)[0]! : null;
  }

  async read(): Promise<ChatSyncFile[]> {
    const tip = await this.remoteTip();
    this.base = tip;
    if (!tip) return [];
    const have = await git(this.cwd, ['cat-file', '-e', `${tip}^{commit}`]);
    if (have.code !== 0) {
      await this.withAuth((env) =>
        gitOk(this.cwd, ['fetch', '--no-tags', this.remote, `+refs/heads/${this.branch}:${LOCAL_REF}`], { env })
      );
    }
    const listing = await git(this.cwd, ['ls-tree', '-r', '-z', tip]);
    if (listing.code !== 0) throw new Error(`git ls-tree failed: ${listing.stderr.trim()}`);
    const entries = listing.stdout
      .toString('utf8')
      .split('\0')
      .filter(Boolean)
      .map((e) => {
        const tab = e.indexOf('\t');
        const [, type, sha] = e.slice(0, tab).split(' ');
        return { type, sha: sha!, path: e.slice(tab + 1) };
      })
      .filter((e) => e.type === 'blob');
    if (entries.length === 0) return [];
    const batch = await git(this.cwd, ['cat-file', '--batch'], { input: entries.map((e) => `${e.sha}\n`).join('') });
    if (batch.code !== 0) throw new Error(`git cat-file failed: ${batch.stderr.trim()}`);
    const files: ChatSyncFile[] = [];
    let pos = 0;
    for (const e of entries) {
      const nl = batch.stdout.indexOf(0x0a, pos);
      const header = batch.stdout.subarray(pos, nl).toString('utf8').split(' ');
      const size = Number(header[2]);
      if (header[1] !== 'blob' || !Number.isFinite(size)) throw new Error(`Unexpected git object for ${e.path}.`);
      files.push({ path: e.path, data: new Uint8Array(batch.stdout.subarray(nl + 1, nl + 1 + size)) });
      pos = nl + 1 + size + 1;
    }
    return files;
  }

  async write(files: ChatSyncFile[], message: string): Promise<void> {
    if (this.base === undefined) await this.read();
    const base = this.base ?? null;
    const indexFile = path.join(os.tmpdir(), `localcode-chat-sync-${crypto.randomUUID()}.index`);
    const env: NodeJS.ProcessEnv = {
      GIT_INDEX_FILE: indexFile,
      GIT_AUTHOR_NAME: 'AgenticDeck',
      GIT_AUTHOR_EMAIL: CHAT_SYNC_EMAIL,
      GIT_COMMITTER_NAME: 'AgenticDeck',
      GIT_COMMITTER_EMAIL: CHAT_SYNC_EMAIL,
    };
    try {
      await gitOk(this.cwd, base ? ['read-tree', base] : ['read-tree', '--empty'], { env });
      for (const f of files) {
        if (f.data === null) {
          await gitOk(this.cwd, ['update-index', '--force-remove', '--', f.path], { env });
        } else {
          const blob = await gitOk(this.cwd, ['hash-object', '-w', '--stdin'], { input: f.data });
          await gitOk(this.cwd, ['update-index', '--add', '--cacheinfo', `100644,${blob},${f.path}`], { env });
        }
      }
      const tree = await gitOk(this.cwd, ['write-tree'], { env });
      const count = base ? Number(await gitOk(this.cwd, ['rev-list', '--count', base])) : 0;
      const squash = Boolean(base) && count + 1 > this.squashLimit;
      const commit = await gitOk(this.cwd, ['commit-tree', tree, ...(base && !squash ? ['-p', base] : []), '-m', message], { env });
      // Normal case: fast-forward push (rejected if another machine pushed first). Squash: the
      // one rewrite on purpose, only of this branch, and only if it is still where we read it.
      const args = ['push', '--no-verify', this.remote, `${commit}:refs/heads/${this.branch}`];
      if (squash) args.splice(2, 0, `--force-with-lease=refs/heads/${this.branch}:${base}`);
      const pushed = await this.withAuth((authEnv) => git(this.cwd, args, { env: authEnv }));
      if (pushed.code !== 0) {
        const err = pushed.stderr.trim();
        if (/rejected|non-fast-forward|fetch first|stale info|failed to push/i.test(err) && !/could not read|authentication|permission|not found/i.test(err)) {
          this.base = undefined;
          throw new ChatSyncPushRejectedError(err || 'Push rejected.');
        }
        throw new Error(`git push failed: ${err || `exit ${pushed.code}`}`);
      }
      await git(this.cwd, ['update-ref', LOCAL_REF, commit]);
      this.base = commit;
      this.lastWriteSquashed = squash;
    } finally {
      await fs.unlink(indexFile).catch(() => {});
      await fs.unlink(`${indexFile}.lock`).catch(() => {});
    }
  }
}
