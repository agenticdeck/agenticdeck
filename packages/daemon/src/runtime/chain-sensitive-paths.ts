import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { runGit } from '@local-code/core';

/**
 * Sensitive-path circuit breaker for autonomous job chains.
 * Inspects a job's changed files before merging a worktree or advancing to the next job
 * and flags modifications to high-impact automation/execution paths:
 *  - `.github/workflows/**`
 *  - `.localcode/hooks.json`
 *  - `.git/hooks/**` (matched by write time, since git does not track it)
 *  - `package.json` `scripts` section changes
 */

function normalizeRelPath(filePath: string): string {
  return filePath.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
}

/** True for repository paths that are always sensitive when modified autonomously. */
export function isSensitivePath(filePath: string): boolean {
  const p = normalizeRelPath(filePath);
  if (!p) return false;
  if (/^\.github\/workflows\//i.test(p)) return true;
  if (/^\.localcode\/hooks\.json$/i.test(p)) return true;
  if (/(?:^|\/)\.git\/hooks(?:\/|$)/i.test(p)) return true;
  return false;
}

/** True for any `package.json` file in the repository. */
export function isPackageJsonPath(filePath: string): boolean {
  const p = normalizeRelPath(filePath);
  return p === 'package.json' || p.endsWith('/package.json');
}

function canonicalize(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(canonicalize);
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value as Record<string, unknown>).sort()) {
    const v = (value as Record<string, unknown>)[key];
    if (v !== undefined) out[key] = canonicalize(v);
  }
  return out;
}

function extractScripts(raw: string | null): { ok: true; scripts: unknown } | { ok: false } {
  if (raw === null) return { ok: true, scripts: null };
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: true, scripts: null };
    }
    const scripts = (parsed as Record<string, unknown>).scripts;
    return { ok: true, scripts: scripts === undefined ? null : scripts };
  } catch {
    return { ok: false };
  }
}

/**
 * Returns true when `package.json`'s `scripts` section was added, removed, or changed
 * between `oldContent` and `newContent`. Non-script edits (version, dependencies, etc.) return false.
 */
export function hasPackageJsonScriptsChanged(oldContent: string | null, newContent: string | null): boolean {
  const oldParsed = extractScripts(oldContent);
  const newParsed = extractScripts(newContent);
  if (!oldParsed.ok || !newParsed.ok) {
    // Fail safe if invalid JSON mentions "scripts"
    return Boolean(
      (oldContent && /"scripts"\s*:/.test(oldContent)) || (newContent && /"scripts"\s*:/.test(newContent))
    );
  }
  return JSON.stringify(canonicalize(oldParsed.scripts)) !== JSON.stringify(canonicalize(newParsed.scripts));
}

/** Splits NUL-separated git output (`-z`), so unusual file names are never quoted or escaped. */
function parseNul(stdout: string | undefined): string[] {
  return (stdout ?? '').split('\0').filter(Boolean).map(normalizeRelPath);
}

/**
 * Git hooks live outside the tree, so git never lists them: report files in the hooks folder
 * (shared by all worktrees) written since `since`. Git's inactive `*.sample` files are ignored.
 */
async function changedGitHooks(root: string, since: number): Promise<string[]> {
  const out = await runGit(['rev-parse', '--git-path', 'hooks'], { cwd: root });
  const dir = path.resolve(root, out.stdout.trim());
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
  const changed: string[] = [];
  for (const entry of entries) {
    if (entry.isDirectory() || entry.name.endsWith('.sample')) continue;
    const info = await fs.lstat(path.join(dir, entry.name)).catch(() => null);
    // ctime too: it also moves on chmod and on copies that keep an old mtime
    if (info && Math.max(info.mtimeMs, info.ctimeMs) >= since) changed.push(`.git/hooks/${entry.name}`);
  }
  return changed;
}

/** What a job's changes are compared against, recorded when the job first starts. */
export interface SensitiveBase {
  /** HEAD at the start (null: compare with the current HEAD). */
  sha: string | null;
  /** Start time, for git hooks. */
  since: number | null;
  /** Sensitive files already modified at the start (a user's edit, an earlier job's) → fingerprint. */
  dirty: Record<string, string>;
}

/** Content identity of a sensitive file; for `package.json` only its `scripts` count. */
async function fingerprint(root: string, filePath: string): Promise<string> {
  const content = await fs.readFile(path.join(root, filePath), 'utf8').catch(() => null);
  if (content === null) return 'deleted';
  if (isPackageJsonPath(filePath)) {
    const parsed = extractScripts(content);
    if (parsed.ok) return `scripts:${JSON.stringify(canonicalize(parsed.scripts))}`;
  }
  return crypto.createHash('sha256').update(content).digest('hex');
}

async function repoRoot(cwd: string): Promise<string | null> {
  return runGit(['rev-parse', '--show-toplevel'], { cwd })
    .then((r) => r.stdout.trim())
    .catch(() => null);
}

/** The uncommitted sensitive changes already in `cwd`'s repository, to leave out of a job's review. */
export async function sensitiveSnapshot(cwd: string): Promise<Record<string, string>> {
  const root = await repoRoot(cwd);
  if (!root) return {};
  const files = await detectSensitiveChanges(root);
  return Object.fromEntries(await Promise.all(files.map(async (f) => [f, await fingerprint(root, f)] as const)));
}

/**
 * Inspects git changes in `cwd`'s repository (relative to `baseSha` when provided, plus untracked
 * files, plus git hooks written since `base.since`) and returns the sorted repository-relative paths of
 * any sensitive modifications.
 */
export async function detectSensitiveChanges(cwd: string, base: Partial<SensitiveBase> = {}): Promise<string[]> {
  const { sha: baseSha, since, dirty = {} } = base;
  // Run from the top level: `ls-files` paths are relative to the cwd, `diff` paths to the root
  const root = await repoRoot(cwd);
  if (!root) return [];
  const git = (args: string[]) => runGit(args, { cwd: root }).catch(() => null);
  // --no-renames: moving a workflow or hook file away must list its old path too
  const diffArgs = ['diff', '--name-only', '--no-renames', '-z'];

  const changed = new Set<string>();
  let diffBase: string | null = null;

  if (baseSha) {
    const diff = await git([...diffArgs, baseSha]);
    if (diff) {
      diffBase = baseSha;
      for (const f of parseNul(diff.stdout)) changed.add(f);
    }
  }

  if (!diffBase) {
    const [unstaged, staged] = await Promise.all([git([...diffArgs, 'HEAD']), git([...diffArgs, '--cached'])]);
    for (const f of parseNul(unstaged?.stdout)) changed.add(f);
    for (const f of parseNul(staged?.stdout)) changed.add(f);
  }

  const untracked = await git(['ls-files', '--others', '--exclude-standard', '-z']);
  for (const f of parseNul(untracked?.stdout)) changed.add(f);

  const matched: string[] = since ? await changedGitHooks(root, since) : [];
  const compareRef = diffBase ?? 'HEAD';

  for (const filePath of changed) {
    if (isSensitivePath(filePath)) {
      matched.push(filePath);
      continue;
    }
    if (isPackageJsonPath(filePath)) {
      const oldContent = await git(['show', `${compareRef}:${filePath}`]).then((r) => r?.stdout ?? null);
      const newContent = await fs.readFile(path.join(root, filePath), 'utf8').catch(() => null);
      if (hasPackageJsonScriptsChanged(oldContent, newContent)) {
        matched.push(filePath);
      }
    }
  }

  const fresh: string[] = [];
  for (const filePath of matched) {
    if (dirty[filePath] === undefined || dirty[filePath] !== (await fingerprint(root, filePath))) fresh.push(filePath);
  }
  return fresh.sort();
}
