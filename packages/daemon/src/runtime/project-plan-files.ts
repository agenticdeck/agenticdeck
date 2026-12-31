/** Reads and writes `docs/plans/<slug>.md` of a folder, and nothing outside it (see docs/PLANS.md). */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  applyProjectPlanPhaseStatus,
  commitAndPushAll,
  filePathKey,
  listDirtyFiles,
  parseProjectPlan,
  ProjectPlanWriteError,
  type PlanGitResult,
  readProjectPlanFile,
  runGit,
  type GitService,
  type ProjectPlanFile,
  type Workspace,
} from '@local-code/core';
import { isPlanSlug } from './chain-plan-link.js';

export const MAX_PLAN_BYTES = 512 * 1024;

export class ProjectPlanError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 403 | 404 | 409 = 400,
    /** `stale`: the file changed since the caller read it. */
    readonly code?: 'stale'
  ) {
    super(message);
    this.name = 'ProjectPlanError';
  }
}

export function staleError(): ProjectPlanError {
  return new ProjectPlanError('The plan file changed since it was read. Reload it and try again.', 409, 'stale');
}

export function planPath(slug: string): string {
  return `docs/plans/${slug}.md`;
}

/** The folder's real `docs/plans`, or null when there is none. A link in its place could point outside the project. */
function plansFolder(root: string, create = false): string | null {
  let dir: string;
  try {
    dir = fs.realpathSync(root);
  } catch {
    throw new ProjectPlanError('The project folder was not found.', 404);
  }
  for (const part of ['docs', 'plans']) {
    dir = path.join(dir, part);
    let stat = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (!stat) {
      if (!create) return null;
      fs.mkdirSync(dir);
      stat = fs.lstatSync(dir);
    }
    if (!stat.isDirectory()) {
      throw new ProjectPlanError('docs/plans must be a normal folder inside the project, not a link or a file.', 409);
    }
  }
  return dir;
}

function assertSlug(slug: string): void {
  if (!isPlanSlug(slug)) throw new ProjectPlanError('Invalid plan name.');
}

/** Absolute path of an existing plan file, or null. */
export function findPlanFile(root: string, slug: string): string | null {
  assertSlug(slug);
  const dir = plansFolder(root);
  if (!dir) return null;
  const file = path.join(dir, `${slug}.md`);
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile()) throw new ProjectPlanError(`${planPath(slug)} is not a normal file.`, 409);
  if (stat.size > MAX_PLAN_BYTES) throw new ProjectPlanError(`${planPath(slug)} is too large for a plan.`, 409);
  return file;
}

export function readPlan(root: string, slug: string): ProjectPlanFile | null {
  const file = findPlanFile(root, slug);
  return file ? readProjectPlanFile(file) : null;
}

/** Slugs of the folder's plan files, sorted. Links are left out. */
export function listPlanSlugs(root: string): string[] {
  const dir = plansFolder(root);
  if (!dir) return [];
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.md'))
    .map((entry) => entry.name.slice(0, -3))
    .filter(isPlanSlug)
    .sort((a, b) => a.localeCompare(b));
}

/** A free slug made from the plan's title. */
export function newPlanSlug(root: string, title: string): string {
  const base =
    title
      .normalize('NFKD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .slice(0, 60)
      .replace(/^-+|-+$/g, '') || 'plan';
  const safe = isPlanSlug(base) ? base : `plan-${base}`;
  const dir = plansFolder(root);
  let slug = safe;
  for (let n = 2; dir && fs.lstatSync(path.join(dir, `${slug}.md`), { throwIfNoEntry: false }); n++) slug = `${safe}-${n}`;
  return slug;
}

/** Writes a whole plan file. The caller checked the revision, under the folder's git lock. */
export function writePlan(root: string, slug: string, content: string): ProjectPlanFile {
  assertSlug(slug);
  const target = findPlanFile(root, slug) ?? path.join(plansFolder(root, true)!, `${slug}.md`);
  const temp = `${target}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temp, content, { flag: 'wx' });
    fs.renameSync(temp, target);
  } finally {
    fs.rmSync(temp, { force: true });
  }
  return readProjectPlanFile(target);
}

/**
 * The text to store for a plan written by an agent or the user: line endings of the current file,
 * and every phase's status as the current file has it, because only the app changes a status.
 */
export function preparePlanContent(raw: string, current: ProjectPlanFile | null): string {
  let content = `${raw.replace(/\r\n?/g, '\n').trim()}\n`;
  if (Buffer.byteLength(content) > MAX_PLAN_BYTES) throw new ProjectPlanError('This plan is too large.');
  const plan = parseProjectPlan(content);
  if (plan.phases.length === 0) {
    throw new ProjectPlanError('This text has no phases ("### P1: Title"), so it is not a plan.');
  }
  for (const phase of plan.phases) {
    const wanted = current?.plan.phases.find((p) => p.id === phase.id)?.status ?? { state: 'open' as const };
    const unreadable = plan.errors.some((e) => e.code === 'invalid-status' && e.line === phase.statusLine);
    if (!unreadable && JSON.stringify(wanted) === JSON.stringify(phase.status)) continue;
    try {
      content = applyProjectPlanPhaseStatus(content, phase.id, wanted);
    } catch (err) {
      if (err instanceof ProjectPlanWriteError) throw new ProjectPlanError(`The status of ${phase.id} can't be kept: ${err.message}`);
      throw err;
    }
  }
  return current?.content.includes('\r\n') ? content.replace(/\n/g, '\r\n') : content;
}

export type { PlanGitResult };

/**
 * Commits and pushes only one plan file when "Always push" is on. Call it under the folder's git lock.
 * `turns` are the turns running in the folder.
 */
export async function commitPlan(
  git: GitService,
  workspace: Workspace,
  slug: string,
  message: string,
  options: { token: string | null; turns: Array<{ files: { has(key: string): boolean } }> }
): Promise<PlanGitResult> {
  const uncommitted = (why: string): PlanGitResult => ({ committed: false, pushed: false, message: `Saved but not committed: ${why}` });
  if (!workspace.autoPush) return uncommitted('Always push is off for this folder.');
  if (!(await git.isGitRepo(workspace.path))) return uncommitted('this folder is not a git repository.');
  if (options.turns.some((turn) => turn.files.has(filePathKey(planPath(slug))))) {
    return uncommitted('a running chat changed this plan too. It is committed when that chat finishes.');
  }
  try {
    // Git reports changed files from the top of the repository, which may be above the project folder
    const show = async (flag: string) => (await runGit(['rev-parse', flag], { cwd: workspace.path })).stdout.replace(/\r?\n$/, '');
    const top = await show('--show-toplevel');
    const file = `${await show('--show-prefix')}${planPath(slug)}`;
    const isDirty = async () => (await listDirtyFiles(top)).some((f) => filePathKey(f) === filePathKey(file));
    if (await runGit(['check-ignore', '-q', '--', file], { cwd: top }).then(() => true, () => false)) {
      return uncommitted('git ignores this file.');
    }
    const result = await commitAndPushAll(git, top, {
      message,
      workBranch: workspace.workBranch,
      protectBranch: await git.getDefaultBaseBranch(top).catch(() => 'main'),
      token: options.token,
      paths: [file],
      rebaseOnReject: options.turns.length === 0,
    });
    if (await isDirty()) return uncommitted(result.message);
    return {
      committed: true,
      pushed: result.status === 'pushed',
      ...(result.commitSha ? { commitSha: result.commitSha } : {}),
      message: result.message,
    };
  } catch (err) {
    return uncommitted(err instanceof Error ? err.message : String(err));
  }
}
