/**
 * Workspace relocate: points a sidebar group at another folder.
 *
 * - `move`: moves the folder's contents (including `.git`) to a new, empty or missing folder, then
 *   relinks the group. Same drive: one rename. Other drive (EXDEV): the source is first renamed
 *   aside (this also fails early when a file is locked on Windows), copied, the copy is verified,
 *   and only then is the old copy deleted. Any failure before that puts everything back.
 * - `link`: points the group at a folder that already exists (e.g. one moved by hand) and warns
 *   when its git remote differs from the current one.
 *
 * The group's chats, display name, sort order, permission rules, ruleset and GitHub link are kept
 * (they are stored by workspace id). What is stored by path follows: the workspace row, worktree
 * chat paths inside the folder (and `git worktree repair` for every worktree chat), CLI
 * conversations of chats whose folder changed (dropped: the next turn replays the transcript),
 * dev processes (stopped first) and the repo map cache. Checkpoints, saved prompts and
 * `.localcode/` live inside the folder and move with it.
 */
import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { dropRepoMapCache, runGit, type Workspace } from '@local-code/core';
import type { LocalCodeDatabase } from '../db/database.js';
import type { SessionManager } from './session-manager.js';

export type RelocateMode = 'move' | 'link';

export class RelocateError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 404 | 409 | 500,
    readonly code: string
  ) {
    super(message);
  }
}

export interface RelocateWorktree {
  sessionId: string;
  title: string;
  from: string;
  to: string;
  /** Lives inside the group's folder (moves with it). */
  inside: boolean;
}

export interface RelocatePlan {
  mode: RelocateMode;
  from: string;
  to: string;
  chats: number;
  worktrees: RelocateWorktree[];
  /** Dev processes that will be stopped. */
  processes: number;
  currentRemote: string | null;
  targetRemote: string | null;
  remoteDiffers: boolean;
  /** What will happen, in order, for the confirmation dialog. */
  steps: string[];
}

export interface RelocateResult {
  workspace: Workspace;
  plan: RelocatePlan;
  warnings: string[];
}

/** File operations, replaceable in tests (cross-drive copy, locked files, failures). */
export interface RelocateFsOps {
  rename(from: string, to: string): Promise<void>;
  cp(from: string, to: string): Promise<void>;
  rm(target: string): Promise<void>;
}

export const defaultFsOps: RelocateFsOps = {
  rename: (from, to) => fs.rename(from, to),
  cp: (from, to) =>
    fs.cp(from, to, {
      recursive: true,
      errorOnExist: true,
      force: false,
      preserveTimestamps: true,
      verbatimSymlinks: true,
    }),
  rm: (target) => fs.rm(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }),
};

const LOCK_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);

const norm = (p: string) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));
const samePath = (a: string, b: string) => norm(a) === norm(b);
/** `child` is `parent` itself or somewhere below it. */
export function isInsideFolder(child: string, parent: string): boolean {
  const c = norm(child);
  const p = norm(parent);
  return c === p || c.startsWith(p.endsWith(path.sep) ? p : p + path.sep);
}

function errCode(err: unknown): string {
  return (err as NodeJS.ErrnoException)?.code ?? '';
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function remoteOf(folder: string): Promise<string | null> {
  try {
    const { stdout } = await runGit(['remote', 'get-url', 'origin'], { cwd: folder });
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

/** Compares remotes loosely: `https://github.com/a/b.git` and `git@github.com:a/b` are the same. */
export function sameRemote(a: string | null, b: string | null): boolean {
  const key = (u: string | null) =>
    (u ?? '')
      .trim()
      .toLowerCase()
      .replace(/\.git$/, '')
      .replace(/\/+$/, '')
      .replace(/^[a-z+]+:\/\/(?:[^@/]+@)?/, '')
      .replace(/^[^@/]+@/, '')
      .replace(':', '/');
  return key(a) === key(b);
}

async function isTopLevelRepo(folder: string): Promise<boolean> {
  try {
    const { stdout } = await runGit(['rev-parse', '--show-toplevel'], { cwd: folder });
    const top = stdout.trim();
    if (samePath(top, folder)) return true;
    // Windows may report 8.3 short names (RUNNER~1) on one side only: compare real paths
    const [a, b] = await Promise.all([fs.realpath(top), fs.realpath(folder)]);
    return samePath(a, b);
  } catch {
    return false;
  }
}

/** Files (relative path → size) and folders of a tree; symlinks are compared by target. */
async function snapshot(root: string): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const walk = async (rel: string): Promise<void> => {
    const entries = await fs.readdir(path.join(root, rel), { withFileTypes: true });
    for (const e of entries) {
      const r = rel ? path.join(rel, e.name) : e.name;
      const full = path.join(root, r);
      if (e.isSymbolicLink()) out.set(r, `link:${await fs.readlink(full)}`);
      else if (e.isDirectory()) {
        out.set(r, 'dir');
        await walk(r);
      } else out.set(r, `file:${(await fs.stat(full)).size}`);
    }
  };
  await walk('');
  return out;
}

async function verifyCopy(source: string, copy: string): Promise<void> {
  const [a, b] = await Promise.all([snapshot(source), snapshot(copy)]);
  if (a.size !== b.size) throw new Error(`The copy has ${b.size} entries, the original ${a.size}.`);
  for (const [rel, v] of a) {
    if (b.get(rel) !== v) throw new Error(`The copy of ${rel} doesn't match the original.`);
  }
}

function isEmptyDir(folder: string): boolean {
  try {
    return fsSync.readdirSync(folder).length === 0;
  } catch {
    return false;
  }
}

/** Checks the request and lists what will happen; throws RelocateError when it must be refused. */
export async function planRelocation(
  db: LocalCodeDatabase,
  sessions: SessionManager,
  workspaceId: string,
  input: { path?: unknown; mode?: unknown },
  /** Set when called by relocateWorkspace while it holds the group. */
  held = false
): Promise<RelocatePlan> {
  const ws = db.getWorkspace(workspaceId);
  if (!ws) throw new RelocateError('Workspace not found.', 404, 'not_found');
  const mode = input.mode;
  if (mode !== 'move' && mode !== 'link') throw new RelocateError("mode must be 'move' or 'link'.", 400, 'bad_mode');
  const raw = typeof input.path === 'string' ? input.path.trim() : '';
  if (!raw || !path.isAbsolute(raw)) throw new RelocateError('Choose a full folder path.', 400, 'bad_path');
  const from = path.resolve(ws.path);
  const to = path.resolve(raw);
  if (samePath(from, to)) throw new RelocateError('That is already the folder of this group.', 400, 'same_path');

  const busy = sessions.workspaceBusy(ws.id);
  if (busy.running.length > 0) {
    throw new RelocateError('A chat in this group is still running. Stop it first.', 409, 'running');
  }
  if (busy.queued.length > 0) {
    throw new RelocateError('A chat in this group has queued messages. Cancel them or let them run first.', 409, 'queued');
  }
  if (!held && sessions.isRelocating(ws.id)) throw new RelocateError('This group is already being moved.', 409, 'relocating');
  const other = db.findWorkspaceByPath(to);
  if (other && other.id !== ws.id) {
    throw new RelocateError(`Another group (${other.displayName || other.name}) already uses that folder.`, 409, 'taken');
  }

  const targetExists = fsSync.existsSync(to);
  if (mode === 'move') {
    if (isInsideFolder(to, from)) throw new RelocateError("A folder can't be moved inside itself.", 400, 'inside_source');
    if (isInsideFolder(from, to)) throw new RelocateError("A folder can't be moved into one of its parent folders.", 400, 'inside_target');
    if (!fsSync.existsSync(from) || !fsSync.statSync(from).isDirectory()) {
      throw new RelocateError(`The current folder doesn't exist: ${from}. Use "Use existing folder" instead.`, 409, 'source_missing');
    }
    if (targetExists && (!fsSync.statSync(to).isDirectory() || !isEmptyDir(to))) {
      throw new RelocateError(`The new folder must be empty or not exist yet: ${to}`, 409, 'target_not_empty');
    }
  } else if (!targetExists || !fsSync.statSync(to).isDirectory()) {
    throw new RelocateError(`Folder does not exist: ${to}`, 400, 'target_missing');
  }

  const chats = db.listSessions(ws.id);
  const worktrees: RelocateWorktree[] = [];
  for (const s of chats) {
    if (!s.worktreePath) continue;
    const inside = isInsideFolder(s.worktreePath, from);
    const moved = inside ? path.join(to, path.relative(from, s.worktreePath)) : s.worktreePath;
    if (inside && mode === 'link' && !fsSync.existsSync(moved)) {
      throw new RelocateError(
        `The worktree of chat "${s.title}" lives inside the old folder and isn't in the new one (${moved}). Move it there first, or delete that chat.`,
        409,
        'worktree_inside'
      );
    }
    worktrees.push({ sessionId: s.id, title: s.title, from: s.worktreePath, to: moved, inside });
  }
  if (worktrees.length > 0 && mode === 'link' && !(await isTopLevelRepo(to))) {
    throw new RelocateError(
      'This group has worktree chats, so the new folder must be the same git repository (its top folder).',
      409,
      'worktree_repo'
    );
  }

  const currentRemote = fsSync.existsSync(from) ? await remoteOf(from) : null;
  const targetRemote = mode === 'link' ? await remoteOf(to) : currentRemote;
  const remoteDiffers = mode === 'link' && !sameRemote(currentRemote, targetRemote);
  const processes = sessions.processes
    .list()
    .filter((p) => isInsideFolder(p.workspacePath, from) || worktrees.some((w) => w.inside && isInsideFolder(p.workspacePath, w.from))).length;

  const steps: string[] = [];
  if (processes > 0) steps.push(`Stop ${processes} dev process${processes === 1 ? '' : 'es'} running in this folder.`);
  if (mode === 'move') {
    steps.push(`Move everything in ${from} (including .git) to ${to}.`);
    steps.push('If it is on another drive: copy, check the copy, then delete the old folder. Nothing is deleted before the copy is checked.');
  } else {
    steps.push(`Point this group at ${to}. Nothing is moved or deleted; ${from} is left as it is.`);
  }
  const insideCount = worktrees.filter((w) => w.inside).length;
  if (insideCount > 0) steps.push(`Update ${insideCount} worktree chat path${insideCount === 1 ? '' : 's'} inside the folder.`);
  if (worktrees.length > 0) steps.push('Reconnect the worktree chats to the repository (git worktree repair).');
  steps.push(`Keep the ${chats.length} chat${chats.length === 1 ? '' : 's'}, the group's name, place in the sidebar, rules and GitHub link.`);
  steps.push('Claude Code / Antigravity / Codex chats in this folder start a fresh CLI conversation, with the chat history replayed.');
  if (remoteDiffers) {
    steps.push(`Warning: the new folder's git remote (${targetRemote ?? 'none'}) differs from the current one (${currentRemote ?? 'none'}).`);
  }
  return { mode, from, to, chats: chats.length, worktrees, processes, currentRemote, targetRemote, remoteDiffers, steps };
}

function lockedError(folder: string, err: unknown): RelocateError {
  return new RelocateError(
    `Some files in ${folder} are in use by another program (an editor, terminal or dev server). Close it and try again. Nothing was moved. (${errCode(err) || errText(err)})`,
    409,
    'locked'
  );
}

async function renameWithRetry(ops: RelocateFsOps, from: string, to: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await ops.rename(from, to);
      return;
    } catch (err) {
      // Windows: antivirus / indexer handles are often released a moment later
      if (attempt >= 3 || !LOCK_CODES.has(errCode(err))) throw err;
      await new Promise((r) => setTimeout(r, 150 * (attempt + 1)));
    }
  }
}

/**
 * Moves the folder. Returns `commit` (deletes what is left of the old copy, returns warnings)
 * and `rollback` (puts the folder back as it was).
 */
async function moveFolder(
  ops: RelocateFsOps,
  from: string,
  to: string
): Promise<{ commit: () => Promise<string[]>; rollback: () => Promise<void> }> {
  const targetWasEmptyDir = fsSync.existsSync(to);
  await fs.mkdir(path.dirname(to), { recursive: true });
  // Windows can't rename onto an existing folder, even an empty one
  if (targetWasEmptyDir) await fs.rmdir(to);
  const restoreTarget = async () => {
    if (targetWasEmptyDir) await fs.mkdir(to, { recursive: true }).catch(() => {});
  };

  try {
    await renameWithRetry(ops, from, to);
    return {
      commit: async () => [],
      rollback: async () => {
        await renameWithRetry(ops, to, from);
        await restoreTarget();
      },
    };
  } catch (err) {
    if (errCode(err) !== 'EXDEV') {
      await restoreTarget();
      throw LOCK_CODES.has(errCode(err)) ? lockedError(from, err) : err;
    }
  }

  // Another drive: rename aside (fails early on locked files), copy, verify, delete later
  const aside = `${from}.localcode-moving-${crypto.randomUUID().slice(0, 8)}`;
  try {
    await renameWithRetry(ops, from, aside);
  } catch (err) {
    await restoreTarget();
    throw LOCK_CODES.has(errCode(err)) ? lockedError(from, err) : err;
  }
  const undoCopy = async () => {
    await ops.rm(to).catch(() => {});
    await restoreTarget();
    await renameWithRetry(ops, aside, from);
  };
  try {
    await ops.cp(aside, to);
    await verifyCopy(aside, to);
  } catch (err) {
    try {
      await undoCopy();
    } catch (undoErr) {
      throw new RelocateError(
        `Copying failed (${errText(err)}) and the original couldn't be renamed back (${errText(undoErr)}). Your files are complete in ${aside}.`,
        500,
        'rollback_failed'
      );
    }
    throw new RelocateError(`Copying to ${to} failed, so nothing was moved: ${errText(err)}`, 500, 'copy_failed');
  }
  return {
    commit: async () => {
      try {
        await ops.rm(aside);
        return [];
      } catch (err) {
        return [`The move is complete, but the old copy couldn't be fully deleted (${errText(err)}). You can delete ${aside} yourself.`];
      }
    },
    rollback: undoCopy,
  };
}

/** Moves or relinks the group's folder; see the file header. */
export async function relocateWorkspace(
  db: LocalCodeDatabase,
  sessions: SessionManager,
  workspaceId: string,
  input: { path?: unknown; mode?: unknown },
  ops: RelocateFsOps = defaultFsOps
): Promise<RelocateResult> {
  // First check outside the hold so a refused request doesn't touch anything
  await planRelocation(db, sessions, workspaceId, input);
  return sessions.withWorkspaceHold(workspaceId, async () => {
    const plan = await planRelocation(db, sessions, workspaceId, input, true);
    const { from, to } = plan;

    // Dev processes keep files open (locked on Windows) and are listed by folder
    for (const p of sessions.processes.list()) {
      if (isInsideFolder(p.workspacePath, from) || plan.worktrees.some((w) => w.inside && isInsideFolder(p.workspacePath, w.from))) {
        sessions.processes.stop(p.id);
      }
    }
    if (plan.processes > 0) await new Promise((r) => setTimeout(r, 300));

    let moved: Awaited<ReturnType<typeof moveFolder>> | null = null;
    if (plan.mode === 'move') moved = await moveFolder(ops, from, to);

    const worktreeDirs = plan.worktrees.map((w) => w.to).filter((d) => fsSync.existsSync(d));
    let workspace: Workspace | null = null;
    try {
      if (worktreeDirs.length > 0) {
        try {
          await sessions.git.repairWorktrees(to, worktreeDirs);
        } catch (err) {
          throw new RelocateError(`Reconnecting the worktree chats failed: ${errText(err)}`, 500, 'worktree_repair');
        }
      }
      const changedFolder = new Set(plan.worktrees.filter((w) => w.inside).map((w) => w.sessionId));
      const detach = db
        .listSessions(workspaceId)
        .filter((s) => !s.worktreePath || changedFolder.has(s.id))
        .map((s) => s.id);
      workspace = db.relocateWorkspace(workspaceId, to, {
        worktreePaths: plan.worktrees.filter((w) => w.inside).map((w) => ({ sessionId: w.sessionId, path: w.to })),
        detachCliSessionIds: detach,
      });
      if (!workspace) throw new RelocateError('Workspace not found.', 404, 'not_found');
    } catch (err) {
      if (moved) {
        try {
          await moved.rollback();
          const back = plan.worktrees.map((w) => w.from).filter((d) => fsSync.existsSync(d));
          if (back.length > 0) await sessions.git.repairWorktrees(from, back).catch(() => {});
        } catch (undoErr) {
          throw new RelocateError(
            `${errText(err)} Putting the folder back failed too (${errText(undoErr)}); check ${from} and ${to}.`,
            500,
            'rollback_failed'
          );
        }
      }
      throw err instanceof RelocateError ? err : new RelocateError(`${errText(err)} Nothing was changed.`, 500, 'failed');
    }

    const warnings = moved ? await moved.commit() : [];
    if (plan.remoteDiffers) {
      warnings.push(`The new folder's git remote (${plan.targetRemote ?? 'none'}) differs from the old one (${plan.currentRemote ?? 'none'}).`);
    }
    dropRepoMapCache(from);
    await sessions.codeSearch.drop(from);
    for (const w of plan.worktrees) {
      if (!w.inside) continue;
      dropRepoMapCache(w.from);
      await sessions.codeSearch.drop(w.from);
    }
    return { workspace, plan, warnings };
  });
}
