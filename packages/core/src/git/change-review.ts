import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runGit } from './git-service.js';

/**
 * Change review: lists what changed since a turn's checkpoint (tracked and new files, as the
 * checkpoint captured them) and lets the user reject single hunks or whole files.
 * Rejecting restores that part from the checkpoint in the working tree; nothing touches the
 * user's index, branches or history.
 */

export type ReviewFileStatus = 'added' | 'deleted' | 'modified';

export interface ReviewHunk {
  /** Stable id: hash of path + header + lines. Changes when the hunk changes. */
  id: string;
  header: string;
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  /** Raw diff lines, each starting with ' ', '+', '-' or '\'. */
  lines: string[];
}

export interface ReviewFile {
  path: string;
  status: ReviewFileStatus;
  binary: boolean;
  additions: number;
  deletions: number;
  hunks: ReviewHunk[];
}

export interface ChangeReview {
  files: ReviewFile[];
  /** True when the list was cut at the file limit. */
  truncated: boolean;
}

export class ChangeReviewConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ChangeReviewConflictError';
  }
}

const MAX_FILES = 300;
const HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

async function withTempIndex<T>(fn: (env: Record<string, string>) => Promise<T>): Promise<T> {
  const tmpIndex = path.join(os.tmpdir(), `local-code-review-${crypto.randomUUID()}`);
  try {
    return await fn({ GIT_INDEX_FILE: tmpIndex });
  } finally {
    await fs.unlink(tmpIndex).catch(() => {});
  }
}

/** Tree of the current working tree (tracked + untracked, non-ignored), like a checkpoint. */
export async function snapshotWorkingTree(cwd: string): Promise<string> {
  return withTempIndex(async (env) => {
    const head = await runGit(['rev-parse', '--verify', '-q', 'HEAD'], { cwd }).catch(() => ({ stdout: '' }));
    if (head.stdout.trim()) await runGit(['read-tree', head.stdout.trim()], { cwd, env });
    await runGit(['add', '-A'], { cwd, env });
    const { stdout } = await runGit(['write-tree'], { cwd, env });
    return stdout.trim();
  });
}

function hunkId(filePath: string, header: string, lines: string[]): string {
  return crypto.createHash('sha1').update(`${filePath}\0${header}\0${lines.join('\n')}`).digest('hex').slice(0, 12);
}

/** Parses one file's `git diff` output into hunks. Exported for tests. */
export function parseFilePatch(filePath: string, patch: string): { binary: boolean; hunks: ReviewHunk[] } {
  const rows = patch.split('\n');
  if (rows.length && rows[rows.length - 1] === '') rows.pop();
  const hunks: ReviewHunk[] = [];
  let binary = false;
  let current: Omit<ReviewHunk, 'id'> | null = null;
  const flush = () => {
    if (current) hunks.push({ ...current, id: hunkId(filePath, current.header, current.lines) });
    current = null;
  };
  for (const row of rows) {
    const m = HUNK_RE.exec(row);
    if (m) {
      flush();
      current = {
        header: row,
        oldStart: Number(m[1]),
        oldCount: m[2] === undefined ? 1 : Number(m[2]),
        newStart: Number(m[3]),
        newCount: m[4] === undefined ? 1 : Number(m[4]),
        lines: [],
      };
      continue;
    }
    if (current) {
      const c = row[0];
      if (c === ' ' || c === '+' || c === '-' || c === '\\') current.lines.push(row);
      else if (row === '') current.lines.push(' '); // some tools drop the space on empty context lines
      continue;
    }
    if (row.startsWith('Binary files ') || row.startsWith('GIT binary patch')) binary = true;
  }
  flush();
  return { binary, hunks };
}

/** Lists the changes between a checkpoint commit and the current working tree. */
export async function getChangeReview(cwd: string, checkpointSha: string): Promise<ChangeReview> {
  const tree = await snapshotWorkingTree(cwd);
  const { stdout } = await runGit(
    ['diff', '--no-color', '--no-ext-diff', '--no-renames', '--name-status', '-z', checkpointSha, tree],
    { cwd }
  );
  const parts = stdout.split('\0').filter((p, i, arr) => p !== '' || i < arr.length - 1);
  const entries: Array<{ status: ReviewFileStatus; path: string }> = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const code = parts[i][0];
    const status: ReviewFileStatus = code === 'A' ? 'added' : code === 'D' ? 'deleted' : 'modified';
    entries.push({ status, path: parts[i + 1] });
  }
  const truncated = entries.length > MAX_FILES;
  const files: ReviewFile[] = [];
  for (const entry of entries.slice(0, MAX_FILES)) {
    const { stdout: patch } = await runGit(
      ['diff', '--no-color', '--no-ext-diff', '--no-renames', '-U3', checkpointSha, tree, '--', `:(literal)${entry.path}`],
      { cwd }
    );
    const { binary, hunks } = parseFilePatch(entry.path, patch);
    let additions = 0;
    let deletions = 0;
    for (const h of hunks) {
      for (const l of h.lines) {
        if (l[0] === '+') additions++;
        else if (l[0] === '-') deletions++;
      }
    }
    files.push({ path: entry.path, status: entry.status, binary, additions, deletions, hunks });
  }
  return { files, truncated };
}

function resolveInside(cwd: string, relPath: string): string {
  const full = path.resolve(cwd, relPath);
  const rel = path.relative(path.resolve(cwd), full);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('Path is outside the workspace.');
  return full;
}

/** Restores one whole file from the checkpoint (or deletes it if the checkpoint didn't have it). */
async function restoreFile(cwd: string, checkpointSha: string, file: ReviewFile): Promise<void> {
  const full = resolveInside(cwd, file.path);
  if (file.status === 'added') {
    await fs.unlink(full).catch((err: NodeJS.ErrnoException) => {
      if (err.code !== 'ENOENT') throw err;
    });
    return;
  }
  // checkout-index applies the repo's line-ending and filter settings, like Undo turn does
  await withTempIndex(async (env) => {
    await runGit(['read-tree', checkpointSha], { cwd, env });
    await runGit(['checkout-index', '-f', '--', file.path], { cwd, env });
  });
}

const stripCr = (s: string) => (s.endsWith('\r') ? s.slice(0, -1) : s);

/** Reverts one hunk in `text` (the current file). Exported for tests. */
export function revertHunkInText(text: string, hunk: ReviewHunk): string {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  let lines = text === '' ? [] : text.split(/\r?\n/);
  let finalNewline = false;
  if (lines.length && lines[lines.length - 1] === '') {
    lines.pop();
    finalNewline = true;
  }

  const expected: string[] = [];
  const replacement: string[] = [];
  let oldNoEol = false;
  let newNoEol = false;
  let prev = '';
  for (const raw of hunk.lines) {
    const kind = raw[0];
    if (kind === '\\') {
      if (prev === '-' || prev === ' ') oldNoEol = true;
      if (prev === '+' || prev === ' ') newNoEol = true;
      continue;
    }
    const body = stripCr(raw.slice(1));
    if (kind === ' ' || kind === '+') expected.push(body);
    if (kind === ' ' || kind === '-') replacement.push(body);
    prev = kind;
  }

  const start = hunk.newCount === 0 ? hunk.newStart : hunk.newStart - 1;
  const actual = lines.slice(start, start + expected.length).map(stripCr);
  if (actual.length !== expected.length || actual.some((l, i) => l !== expected[i])) {
    throw new ChangeReviewConflictError('This part of the file changed since the list was loaded. Refresh and try again.');
  }
  const reachesEnd = start + expected.length === lines.length;
  lines = [...lines.slice(0, start), ...replacement, ...lines.slice(start + expected.length)];
  if (reachesEnd) {
    if (newNoEol && !oldNoEol) finalNewline = true;
    else if (oldNoEol && !newNoEol) finalNewline = false;
  }
  if (lines.length === 0) return '';
  return lines.join(eol) + (finalNewline ? eol : '');
}

export interface RejectChangeTarget {
  path: string;
  /** Omit to reject the whole file. */
  hunkId?: string;
}

/**
 * Rejects a hunk or a whole file: puts that part back as it was at the checkpoint.
 * Throws ChangeReviewConflictError when the hunk is no longer in the current changes.
 */
export async function rejectChange(cwd: string, checkpointSha: string, target: RejectChangeTarget): Promise<void> {
  const review = await getChangeReview(cwd, checkpointSha);
  const file = review.files.find((f) => f.path === target.path);
  if (!file) throw new ChangeReviewConflictError('This file no longer differs from the checkpoint. Refresh the list.');

  // New, deleted and binary files can only be rejected as a whole; so can a file's only hunk
  if (!target.hunkId || file.status !== 'modified' || file.binary) {
    if (target.hunkId && !file.hunks.some((h) => h.id === target.hunkId)) {
      throw new ChangeReviewConflictError('This change is no longer there. Refresh the list.');
    }
    await restoreFile(cwd, checkpointSha, file);
    return;
  }

  const hunk = file.hunks.find((h) => h.id === target.hunkId);
  if (!hunk) throw new ChangeReviewConflictError('This change is no longer there. Refresh the list.');
  const full = resolveInside(cwd, file.path);
  const text = await fs.readFile(full, 'utf8');
  await fs.writeFile(full, revertHunkInText(text, hunk), 'utf8');
}
