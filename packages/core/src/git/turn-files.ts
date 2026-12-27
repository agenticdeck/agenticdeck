import path from 'node:path';
import type { ToolCall } from '../types/index.js';
import { runGit } from './git-service.js';
import { snapshotWorkingTree } from './change-review.js';

/**
 * Turn file tracking: which files each running turn changes, per folder (the shared checkout
 * and every worktree chat are separate folders). "Always push" uses it to commit only a turn's
 * own files while other chats are still working in the same folder.
 */

export interface TrackedTurn {
  folder: string;
  sessionId: string;
  turnId: string;
  checkpointSha?: string;
  /** Normalized key → repo-relative path (forward slashes) */
  files: Map<string, string>;
}

export interface TurnFileConflict {
  folder: string;
  path: string;
  sessionId: string;
  turnId: string;
  otherSessionId: string;
  otherTurnId: string;
}

const caseInsensitive = process.platform === 'win32' || process.platform === 'darwin';

function folderKey(folder: string): string {
  const resolved = path.resolve(folder);
  return caseInsensitive ? resolved.toLowerCase() : resolved;
}

/** Comparison key for a repo-relative path. */
export function filePathKey(relPath: string): string {
  const p = relPath.replace(/\\/g, '/').replace(/^\.\//, '');
  return caseInsensitive ? p.toLowerCase() : p;
}

/** Repo-relative path with forward slashes, or null when it is outside the folder. */
export function toRepoRelative(folder: string, filePath: string): string | null {
  if (!filePath.trim()) return null;
  const abs = path.resolve(folder, filePath);
  const rel = path.relative(path.resolve(folder), abs);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return rel.split(path.sep).join('/');
}

const LOCAL_WRITE_TOOLS = new Set(['write_file', 'edit_file']);
const CLAUDE_WRITE_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
/** Antigravity tool names aren't documented; match the ones that look like file writes. */
const AGY_WRITE_NAME = /(write|edit|replace|create|patch|delete|remove|move|rename)/i;
const AGY_READ_NAME = /(read|view|list|search|grep|find|open)/i;
const PATH_KEYS = ['TargetFile', 'AbsolutePath', 'Path', 'FilePath', 'file_path', 'notebook_path', 'path'];

/** Paths (as given by the agent) that a tool call writes to; empty for tools that don't edit files. */
export function toolCallFilePaths(toolCall: Pick<ToolCall, 'name' | 'arguments'>): string[] {
  const args = toolCall.arguments ?? {};
  const pick = (...keys: string[]) =>
    keys.map((k) => args[k]).filter((v): v is string => typeof v === 'string' && v.trim() !== '');
  if (LOCAL_WRITE_TOOLS.has(toolCall.name)) return pick('path', 'Path');
  if (CLAUDE_WRITE_TOOLS.has(toolCall.name)) return pick(toolCall.name === 'NotebookEdit' ? 'notebook_path' : 'file_path');
  if (AGY_WRITE_NAME.test(toolCall.name) && !AGY_READ_NAME.test(toolCall.name)) return pick(...PATH_KEYS);
  return [];
}

export class TurnFileRegistry {
  private readonly turns = new Map<string, TrackedTurn & { key: string; reported: Set<string> }>();

  begin(folder: string, sessionId: string, turnId: string): void {
    this.turns.set(turnId, { folder, key: folderKey(folder), sessionId, turnId, files: new Map(), reported: new Set() });
  }

  get(turnId: string): TrackedTurn | undefined {
    return this.turns.get(turnId);
  }

  setCheckpoint(turnId: string, commitSha: string): void {
    const turn = this.turns.get(turnId);
    if (turn && !turn.checkpointSha) turn.checkpointSha = commitSha;
  }

  /** Other tracked turns in the same folder. */
  others(turnId: string): TrackedTurn[] {
    const turn = this.turns.get(turnId);
    if (!turn) return [];
    return [...this.turns.values()].filter((t) => t.turnId !== turnId && t.key === turn.key);
  }

  /** Every tracked turn in a folder. */
  /** Every tracked turn, in any folder. */
  all(): TrackedTurn[] {
    return [...this.turns.values()];
  }

  inFolder(folder: string): TrackedTurn[] {
    const key = folderKey(folder);
    return [...this.turns.values()].filter((t) => t.key === key);
  }

  /** Records files a turn changed; returns new overlaps with other running turns in the same folder. */
  record(turnId: string, filePaths: string[]): TurnFileConflict[] {
    const turn = this.turns.get(turnId);
    if (!turn) return [];
    const conflicts: TurnFileConflict[] = [];
    for (const raw of filePaths) {
      const rel = toRepoRelative(turn.folder, raw);
      if (!rel) continue;
      const k = filePathKey(rel);
      turn.files.set(k, rel);
      for (const other of this.others(turnId)) {
        if (!other.files.has(k)) continue;
        const pairKey = `${k}\0${[turnId, other.turnId].sort().join('\0')}`;
        if (turn.reported.has(pairKey)) continue;
        turn.reported.add(pairKey);
        (other as TrackedTurn & { reported: Set<string> }).reported.add(pairKey);
        conflicts.push({
          folder: turn.folder,
          path: rel,
          sessionId: turn.sessionId,
          turnId,
          otherSessionId: other.sessionId,
          otherTurnId: other.turnId,
        });
      }
    }
    return conflicts;
  }

  recordToolCall(turnId: string, toolCall: Pick<ToolCall, 'name' | 'arguments'>): TurnFileConflict[] {
    const paths = toolCallFilePaths(toolCall);
    return paths.length ? this.record(turnId, paths) : [];
  }

  end(turnId: string): void {
    this.turns.delete(turnId);
  }
}

/** Files with uncommitted changes (tracked and untracked), repo-relative with forward slashes. */
export async function listDirtyFiles(cwd: string): Promise<string[]> {
  const { stdout } = await runGit(['status', '--porcelain', '-z', '--untracked-files=all'], { cwd });
  const parts = stdout.split('\0');
  const files: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i];
    if (entry.length < 4) continue;
    files.push(entry.slice(3));
    // Renames and copies are followed by the original path
    if (entry[0] === 'R' || entry[0] === 'C') {
      if (parts[i + 1]) files.push(parts[i + 1]);
      i++;
    }
  }
  return files;
}

/** Files that differ between a checkpoint and the working tree now (tracked + untracked). */
export async function filesChangedSince(cwd: string, checkpointSha: string): Promise<string[]> {
  const tree = await snapshotWorkingTree(cwd);
  const { stdout } = await runGit(['diff', '--no-renames', '--name-only', '-z', checkpointSha, tree], { cwd });
  return stdout.split('\0').filter(Boolean);
}

export interface TurnCommitPlan {
  /** Nothing else is running in the folder: commit everything, as before. */
  all: boolean;
  /** Files to commit (when `all` is false). */
  paths: string[];
  /** Changed by this turn and by another running turn: the last of them commits it. */
  heldBack: string[];
  /** Changed outside any tracked turn while other turns run: left for a later turn. */
  leftUncommitted: string[];
  /** Files this turn's tool calls named that `git diff` from its checkpoint doesn't show (informational). */
  unchanged: string[];
}

/**
 * Decides which files a finished turn commits.
 * - `mine`: files the turn's tool calls changed; `others`: files claimed by other running turns here.
 * - `changed`: `git diff` from the turn's checkpoint (null when there is no checkpoint).
 */
export function planTurnCommit(input: {
  dirty: string[];
  changed: string[] | null;
  mine: Iterable<string>;
  others: Iterable<string>;
  otherTurnsRunning: boolean;
}): TurnCommitPlan {
  const mine = new Set([...input.mine].map(filePathKey));
  const others = new Set([...input.others].map(filePathKey));
  const changed = input.changed ? new Set(input.changed.map(filePathKey)) : null;
  const unchanged = changed ? [...input.mine].filter((p) => !changed.has(filePathKey(p))) : [];
  if (!input.otherTurnsRunning) {
    return { all: true, paths: [], heldBack: [], leftUncommitted: [], unchanged };
  }
  const plan: TurnCommitPlan = { all: false, paths: [], heldBack: [], leftUncommitted: [], unchanged };
  const seen = new Set<string>();
  for (const file of input.dirty) {
    const k = filePathKey(file);
    if (seen.has(k)) continue;
    seen.add(k);
    const isMine = mine.has(k) && (!changed || changed.has(k));
    if (isMine && others.has(k)) plan.heldBack.push(file);
    else if (isMine) plan.paths.push(file);
    else if (!others.has(k)) plan.leftUncommitted.push(file);
  }
  return plan;
}
