import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { createTwoFilesPatch } from 'diff';
import { parseProjectPlan } from './parse.js';
import type { ProjectPlan, ProjectPlanStatus } from './types.js';

export interface ProjectPlanFile {
  plan: ProjectPlan;
  content: string;
  /** Hash of the file's bytes; pass it back when changing the file. */
  revision: string;
}

export type ProjectPlanWriteErrorCode =
  | 'stale'
  | 'unknown-phase'
  | 'ambiguous'
  | 'invalid-status'
  | 'encoding';

export class ProjectPlanWriteError extends Error {
  constructor(
    readonly code: ProjectPlanWriteErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'ProjectPlanWriteError';
  }
}

function revisionOf(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export function readProjectPlanFile(filePath: string): ProjectPlanFile {
  const bytes = fs.readFileSync(filePath);
  const content = bytes.toString('utf8');
  return { plan: parseProjectPlan(content), content, revision: revisionOf(bytes) };
}

function formatStatus(status: ProjectPlanStatus): string {
  if (status.state === 'open') return 'open';
  const { date } = status;
  const commit = status.state === 'done' ? status.commit : undefined;
  // Strict, so that a value can never add lines or break the status syntax.
  const validDate = date === undefined || /^\d{4}-\d{2}-\d{2}$/.test(date);
  const validCommit = commit === undefined || (date !== undefined && /^[0-9a-f]{4,64}$/i.test(commit));
  if (!validDate || !validCommit) {
    throw new ProjectPlanWriteError('invalid-status', 'Invalid status date or commit.');
  }
  const detail = [date, commit].filter(Boolean).join(', ');
  return detail ? `${status.state} (${detail})` : status.state;
}

/**
 * Returns `content` with one phase's status line changed, or added when missing.
 * Every other byte, including line endings, stays as it was.
 */
export function applyProjectPlanPhaseStatus(
  content: string,
  phaseId: string,
  status: ProjectPlanStatus,
): string {
  const value = formatStatus(status);
  const { phases, errors } = parseProjectPlan(content);
  const matches = phases.filter((phase) => phase.id === phaseId);
  const phase = matches[0];
  if (!phase) throw new ProjectPlanWriteError('unknown-phase', `The plan has no phase ${phaseId}.`);
  const next = phases[phases.indexOf(phase) + 1];
  const repeatedStatus = errors.some(
    (error) =>
      error.code === 'duplicate-field' &&
      /status line/i.test(error.message) &&
      error.line > phase.line &&
      (!next || error.line < next.line),
  );
  if (matches.length > 1 || repeatedStatus) {
    throw new ProjectPlanWriteError('ambiguous', `${phaseId} has no single status line.`);
  }

  // Lines at even indexes, their endings at odd ones.
  const parts = content.split(/(\r\n|\n|\r)/);
  if (phase.statusLine !== undefined) {
    const index = (phase.statusLine - 1) * 2;
    parts[index] = parts[index]!.replace(/^(\uFEFF?[-*+][ \t]+Status:).*$/i, `$1 ${value}`);
    return parts.join('');
  }

  const line = `- Status: ${value}`;
  const heading = (phase.line - 1) * 2;
  const eol = parts[heading + 1] ?? parts[1] ?? '\n';
  if (phase.continueLine !== undefined) {
    parts.splice((phase.continueLine - 1) * 2, 0, line, eol);
  } else if (parts[heading + 1] === undefined) {
    parts.push(eol, line);
  } else {
    // Without a blank line, Markdown would pull the following text into the list item.
    const following = parts[heading + 2] ?? '';
    const separate = following.trim() !== '' && !/^[-*+][ \t]/.test(following);
    parts.splice(heading + 2, 0, line, eol, ...(separate ? ['', eol] : []));
  }
  return parts.join('');
}

/**
 * Changes one phase's status in the file, refusing with `stale` when the file
 * no longer matches the `revision` it was read at.
 */
export function setProjectPlanPhaseStatus(
  filePath: string,
  phaseId: string,
  status: ProjectPlanStatus,
  revision: string,
): ProjectPlanFile {
  const stale = () =>
    new ProjectPlanWriteError('stale', 'The plan file changed since it was read.');
  let target: string;
  let bytes: Buffer;
  try {
    target = fs.realpathSync(filePath);
    bytes = fs.readFileSync(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw stale();
    throw error;
  }
  if (revisionOf(bytes) !== revision) throw stale();
  const content = bytes.toString('utf8');
  if (!Buffer.from(content, 'utf8').equals(bytes)) {
    throw new ProjectPlanWriteError('encoding', 'The plan file is not valid UTF-8.');
  }

  const updated = applyProjectPlanPhaseStatus(content, phaseId, status);
  if (updated !== content) {
    // shortcut: an edit between the check above and the rename is lost; lock if plans get concurrent writers.
    const temp = `${target}.${randomUUID()}.tmp`;
    try {
      fs.writeFileSync(temp, updated, { mode: fs.statSync(target).mode });
      fs.renameSync(temp, target);
    } finally {
      fs.rmSync(temp, { force: true });
    }
  }
  return {
    plan: parseProjectPlan(updated),
    content: updated,
    revision: revisionOf(Buffer.from(updated, 'utf8')),
  };
}

/** What saving `after` over `before` would change, as a unified diff; null when nothing differs. */
export function projectPlanDiff(path: string, before: string, after: string): string | null {
  if (before === after) return null;
  return createTwoFilesPatch(path, path, before, after, 'saved', 'from this chat', { context: 3 });
}
