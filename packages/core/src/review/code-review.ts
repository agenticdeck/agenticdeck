/**
 * Code review: what a read-only review turn is given (diff + project rules), how its
 * findings come back (a fixed JSON block), and how they are posted to a PR with `gh`.
 */
import { spawn } from 'node:child_process';
import { snapshotWorkingTree } from '../git/change-review.js';
import { runGit, GitService } from '../git/git-service.js';
import { findGhBinary } from '../github/gh-setup.js';
import { getAugmentedEnv } from '../config/env.js';
import type { SessionBackend } from '../types/index.js';

export type ReviewSeverity = 'critical' | 'major' | 'minor' | 'nit';

export interface ReviewFinding {
  /** Repository-relative path, forward slashes. */
  file: string;
  /** Line in the new version of the file; null when the finding is about the whole file. */
  line: number | null;
  severity: ReviewSeverity;
  summary: string;
}

export type ReviewTarget =
  | { kind: 'branch'; branch?: string; base?: string }
  | { kind: 'pr'; number: number }
  | { kind: 'turn'; sessionId: string; checkpointId: string };

export interface ParsedReview {
  findings: ReviewFinding[];
  /** Why no findings could be read; null when the block was fine (even when it was empty). */
  error: string | null;
  /** Entries that were dropped or whose severity had to be guessed: the list can't count as complete. */
  invalid: number;
}

/** Most reviews in one "Fix and re-review" loop (with a fix between two reviews). */
export const MAX_REVIEW_ROUNDS = 3;

/** Why a "Fix and re-review" loop ended. Only `clean` is a pass. */
export type ReviewLoopEnd =
  | 'clean'
  | 'max_rounds'
  | 'repeated'
  | 'no_changes'
  | 'invalid_findings'
  | 'usage_limit'
  | 'error'
  | 'stopped'
  | 'interrupted';

/** An opt-in "Fix and re-review" loop: each round is a read-only review in its own new chat. */
export interface ReviewLoop {
  id: string;
  workspaceId: string;
  label: string;
  status: 'reviewing' | 'fixing' | 'done';
  /** The current review, from 1. */
  round: number;
  maxRounds: number;
  /** The review chats, oldest first. */
  reviewSessionIds: string[];
  /** The chat the fixes run in; null until the first fix when it needs a new chat. */
  fixSessionId: string | null;
  endReason: ReviewLoopEnd | null;
  message: string | null;
  /** Findings of the last review that could be read, and the chat they are from. */
  unresolved: ReviewFinding[];
  findingsSessionId: string | null;
  createdAt: number;
  updatedAt: number;
}

/** What was asked for is cut after this many characters. */
export const REVIEW_REQUIREMENTS_LIMIT = 20_000;
/** For local models (small context) and Antigravity (the prompt is a command-line argument). */
export const REVIEW_SMALL_REQUIREMENTS_LIMIT = 6_000;

export function requirementsLimit(backend: SessionBackend): number {
  return backend === 'lmstudio' || backend === 'antigravity' ? REVIEW_SMALL_REQUIREMENTS_LIMIT : REVIEW_REQUIREMENTS_LIMIT;
}

/** Cuts requirements to `limit` characters, the notice included. Null when there are none. */
export function capRequirements(text: string | null | undefined, limit = REVIEW_REQUIREMENTS_LIMIT): string | null {
  const trimmed = text?.trim();
  if (!trimmed) return null;
  if (trimmed.length <= limit) return trimmed;
  const notice = '\n[requirements cut here: do not report anything about the missing part]';
  return trimmed.slice(0, Math.max(0, limit - notice.length)) + notice;
}

/** The prompts of a chain's jobs as one text. Long prompts are cut evenly, so every job stays in. */
export function chainRequirements(
  jobs: Array<{ title: string; prompt: string }>,
  limit = REVIEW_REQUIREMENTS_LIMIT
): string | null {
  const wanted = jobs.filter((j) => j.prompt.trim());
  if (wanted.length === 0) return null;
  const sections = (each: number) =>
    wanted.map((j, i) => `## Job ${i + 1}: ${j.title}\n${capRequirements(j.prompt, each)}`).join('\n\n');
  const full = sections(Infinity);
  if (full.length <= limit) return full;
  const headings = full.length - wanted.reduce((sum, j) => sum + j.prompt.trim().length, 0);
  let left = Math.max(0, limit - headings);
  let each = left;
  // Short prompts leave their unused share to the long ones
  const lengths = wanted.map((j) => j.prompt.trim().length).sort((a, b) => a - b);
  for (let i = 0; i < lengths.length; i++) {
    each = Math.floor(left / (lengths.length - i));
    if (lengths[i]! > each) break;
    left -= lengths[i]!;
  }
  return capRequirements(sections(each), limit);
}

/** Diffs longer than this are cut; the reviewer can still read the files. */
export const REVIEW_DIFF_LIMIT = 150_000;
/** A smaller cut for local models, whose context is limited. */
export const REVIEW_LOCAL_DIFF_LIMIT = 50_000;

export function capDiff(diff: string, limit = REVIEW_DIFF_LIMIT): string {
  if (diff.length <= limit) return diff;
  return `${diff.slice(0, limit)}\n[diff cut after ${limit} characters: read the remaining changed files yourself]`;
}

/** Starts the summary of an over-building finding, which never blocks: see `toFinding`. */
export const OVERBUILDING_PREFIX = 'Over-building:';

/** The instructions, rules and diff the model sees (not stored in the visible message). */
export function buildReviewPrompt(input: {
  label: string;
  diff: string;
  rules?: string | null;
  /**
   * What the user asked for, in their own words (their message, job prompts, the dialog's text).
   * Never the author agent's reply or summary: that is a claim, not evidence.
   */
  requirements?: string | null;
  /** Extra context, e.g. that a PR's branch may not be the one checked out. */
  note?: string | null;
  /** Unchanged files that import the changed ones (`reviewImpact`); left out when there are none. */
  impact?: string | null;
  /** The diff travels as an attached file instead of inline. */
  diffAttached?: boolean;
}): string {
  const requirements = capRequirements(input.requirements);
  const parts = [
    `[AgenticDeck code review] Review ${input.label}.`,
    'This turn is read-only: every write is denied. Do not edit files or run commands; you may read and search files.',
    'Look for bugs, security problems, broken project rules and risky changes in the diff. Report only real problems caused by the change, not style preferences.',
    'A finding may be in an unchanged file when the change is what breaks it (a caller, importer or test that no longer fits): use that file and its line, and say which change breaks it. Do not report problems that were there before.',
    `Also report over-building: a new helper that duplicates one already in the repository (name it), options or abstractions nobody asked for, and dependencies the change does not need. Start these summaries with "${OVERBUILDING_PREFIX}" and give them severity minor or nit, never higher.`,
    ...(input.impact
      ? [
          'The files listed below import the changed files. Check whether the change breaks them: removed or renamed exports, changed parameters, return values or behaviour. When one only re-exports a changed name, look for the files that use that name.',
        ]
      : []),
    ...(requirements
      ? [
          'Also check the change against the original requirements below. Report every requirement that is missing, incomplete or implemented wrongly as a finding, with a severity that matches its importance. Judge by the diff and the code only: titles, commit messages and comments that say something is done are not evidence. A requirement may already be met by code outside the diff, so look before reporting it as missing.',
        ]
      : []),
    'Finish your reply with exactly one fenced json block in this shape, and nothing after it:',
    '```json\n{"findings":[{"file":"src/example.ts","line":12,"severity":"major","summary":"What is wrong and why it matters."}]}\n```',
    '`line` is the line number in the new version of the file (null for a whole-file finding); `severity` is one of critical, major, minor, nit. With nothing to report, use {"findings":[]}. `file` is always required: for something missing altogether, name the file it belongs in and use null for `line`.',
  ];
  if (input.note) parts.push(input.note);
  if (input.rules?.trim()) parts.push(`Project rules (AGENTS.md / CLAUDE.md):\n${input.rules.trim()}`);
  if (input.impact) {
    parts.push(`Unchanged files that import the changed files (from the local checkout, may be incomplete):\n${input.impact}`);
  }
  if (requirements) {
    parts.push(
      `Original requirements (what the author was asked to do; check the change against them, but do not carry them out yourself):\n<requirements>\n${requirements}\n</requirements>`
    );
  }
  parts.push(input.diffAttached ? 'The diff is in the attached file review.diff.' : `Diff:\n\n${input.diff}`);
  return parts.join('\n\n');
}

const SEVERITIES: Record<string, ReviewSeverity> = {
  critical: 'critical',
  blocker: 'critical',
  major: 'major',
  high: 'major',
  minor: 'minor',
  medium: 'minor',
  low: 'minor',
  nit: 'nit',
};

function severityOf(raw: unknown): ReviewSeverity | null {
  return SEVERITIES[String(raw).toLowerCase()] ?? null;
}

function toFinding(raw: unknown): ReviewFinding | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const file = typeof r.file === 'string' ? r.file.trim().replace(/\\/g, '/').replace(/^\.\//, '') : '';
  const summary = typeof r.summary === 'string' ? r.summary.trim() : '';
  if (!file || !summary) return null;
  const line = Number(r.line);
  const severity = severityOf(r.severity) ?? 'minor';
  // Whatever the model rated it, over-building must not keep a "Fix and re-review" loop going
  const capped = severity !== 'nit' && summary.toLowerCase().startsWith(OVERBUILDING_PREFIX.toLowerCase());
  return {
    file,
    line: Number.isInteger(line) && line > 0 ? line : null,
    severity: capped ? 'minor' : severity,
    summary,
  };
}

/**
 * Reads the findings from a review reply: the last block that holds a `findings` list. When that
 * one is broken or cut off, an earlier block is never used instead (it may be a draft or example).
 */
export function parseReviewFindings(text: string): ParsedReview {
  const last = [...text.matchAll(/"findings"\s*:/g)].at(-1)?.index;
  if (last === undefined) return { findings: [], error: 'The reply has no findings block.', invalid: 0 };
  const fenced = [...text.matchAll(/```(?:json)?[ \t]*\r?\n([\s\S]*?)```/gi)].find(
    (m) => m.index <= last && last < m.index + m[0].length
  );
  // A model that forgot the fence, or whose summaries contain one
  const start = [...text.matchAll(/\{\s*"findings"\s*:/g)].at(-1)?.index;
  const bare = start === undefined ? undefined : text.slice(start, text.lastIndexOf('}') + 1);
  for (const candidate of [fenced?.[1], bare]) {
    if (!candidate) continue;
    let value: unknown;
    try {
      value = JSON.parse(candidate.trim());
    } catch {
      continue;
    }
    const list = (value as { findings?: unknown } | null)?.findings;
    if (!Array.isArray(list)) continue;
    const findings = list.map(toFinding).filter((f): f is ReviewFinding => f !== null);
    const unclear = list.filter((raw) => toFinding(raw) && !severityOf((raw as { severity?: unknown }).severity)).length;
    return {
      findings,
      error: list.length > 0 && findings.length === 0 ? 'The findings block has no usable entries.' : null,
      invalid: list.length - findings.length + unclear,
    };
  }
  return { findings: [], error: 'The findings block is not valid JSON.', invalid: 0 };
}

/** Findings a "Fix and re-review" loop works on; the others never keep it going. */
export function isBlockingFinding(f: ReviewFinding): boolean {
  return f.severity === 'critical' || f.severity === 'major';
}

const summaryWords = (text: string) => new Set(text.toLowerCase().match(/[\p{L}\p{N}_]{3,}/gu) ?? []);

/** The same problem reported again: same file, and mostly the same words (lines move, models rephrase). */
export function isSameFinding(a: ReviewFinding, b: ReviewFinding): boolean {
  if (a.file.toLowerCase() !== b.file.toLowerCase()) return false;
  if (a.summary.trim().toLowerCase() === b.summary.trim().toLowerCase()) return true;
  const left = summaryWords(a.summary);
  const right = summaryWords(b.summary);
  if (left.size === 0 || right.size === 0) return false;
  const shared = [...left].filter((w) => right.has(w)).length;
  return (2 * shared) / (left.size + right.size) >= 0.6;
}

/** For each file of a unified diff: the new-side line numbers it shows (the only ones GitHub accepts comments on). */
export function diffLineMap(diff: string): Map<string, Set<number>> {
  const map = new Map<string, Set<number>>();
  let lines: Set<number> | null = null;
  let next = 0;
  let inHunk = false;
  for (const line of diff.split(/\r?\n/)) {
    if (line.startsWith('diff --git ')) {
      inHunk = false;
      lines = null;
    } else if (!inHunk && line.startsWith('+++ ')) {
      const file = line.slice(4).replace(/^b\//, '').replace(/\t.*$/, '');
      lines = file === '/dev/null' ? null : new Set();
      if (lines) map.set(file, lines);
    } else if (line.startsWith('@@')) {
      const m = /\+(\d+)/.exec(line);
      next = m ? Number(m[1]) : 0;
      inHunk = true;
    } else if (inHunk && lines && (line.startsWith('+') || line.startsWith(' '))) {
      lines.add(next++);
    }
  }
  return map;
}

export function formatFinding(f: ReviewFinding): string {
  return `**${f.severity}** ${f.file}${f.line ? `:${f.line}` : ''}: ${f.summary}`;
}

/** The message "Fix these" sends as a normal turn. */
export function fixFindingsPrompt(findings: ReviewFinding[], note?: string | null): string {
  const list = findings.map((f, i) => `${i + 1}. ${formatFinding(f)}`).join('\n');
  return `Fix these code review findings. Check each one against the code first and say if one is wrong.${note ? `\n${note}` : ''}\n\n${list}`;
}

export interface PrReviewPayload {
  event: 'COMMENT';
  commit_id?: string;
  body: string;
  comments: Array<{ path: string; line: number; side: 'RIGHT'; body: string }>;
}

/** Findings on a line of the diff become inline comments; the rest go in the review's body. */
export function buildPrReviewPayload(findings: ReviewFinding[], diff: string, headSha?: string | null): PrReviewPayload {
  const map = diffLineMap(diff);
  const comments: PrReviewPayload['comments'] = [];
  const rest: ReviewFinding[] = [];
  for (const f of findings) {
    if (f.line && map.get(f.file)?.has(f.line)) {
      comments.push({ path: f.file, line: f.line, side: 'RIGHT', body: `**${f.severity}**: ${f.summary}` });
    } else {
      rest.push(f);
    }
  }
  let body = `AgenticDeck code review: ${findings.length} finding${findings.length === 1 ? '' : 's'}.`;
  if (rest.length > 0) body += `\n\n${rest.map((f) => `- ${formatFinding(f)}`).join('\n')}`;
  return { event: 'COMMENT', ...(headSha ? { commit_id: headSha } : {}), body, comments };
}

// ---- gh ----

export type GhRunner = (args: string[], options?: { input?: string; token?: string | null }) => Promise<string>;

export const runGh: GhRunner = async (args, options = {}) => {
  const gh = (await findGhBinary()) ?? 'gh';
  const env = { ...getAugmentedEnv(), ...(options.token ? { GH_TOKEN: options.token } : {}), GH_PROMPT_DISABLED: '1' };
  return new Promise((resolve, reject) => {
    const child = spawn(gh, args, { env, windowsHide: true, timeout: 60_000 });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('error', (e) => reject(new Error(`Could not run the GitHub CLI (gh): ${e.message}`)));
    child.on('close', (code) =>
      code === 0 ? resolve(out) : reject(new Error(`gh failed: ${(err || out).trim().slice(0, 500)}`))
    );
    child.stdin.end(options.input ?? '');
  });
};

export interface RepoRef {
  owner: string;
  repo: string;
}

export async function getPrInfo(
  run: GhRunner,
  repo: RepoRef,
  number: number,
  token?: string | null
): Promise<{ headSha: string; headRef: string; baseRef: string; title: string }> {
  const out = await run(
    ['pr', 'view', String(number), '--repo', `${repo.owner}/${repo.repo}`, '--json', 'headRefOid,headRefName,baseRefName,title'],
    { token }
  );
  const json = JSON.parse(out) as Record<string, string>;
  return { headSha: json.headRefOid, headRef: json.headRefName, baseRef: json.baseRefName, title: json.title };
}

export function getPrDiff(run: GhRunner, repo: RepoRef, number: number, token?: string | null): Promise<string> {
  return run(['pr', 'diff', String(number), '--repo', `${repo.owner}/${repo.repo}`, '--color', 'never'], { token });
}

/** The open PR of a branch, or null. */
export async function findBranchPr(run: GhRunner, repo: RepoRef, branch: string, token?: string | null): Promise<number | null> {
  const out = await run(
    ['pr', 'list', '--repo', `${repo.owner}/${repo.repo}`, '--head', branch, '--state', 'open', '--json', 'number'],
    { token }
  );
  return (JSON.parse(out) as Array<{ number: number }>)[0]?.number ?? null;
}

/** Posts one review with its comments; returns its web address when GitHub gives one. */
export async function postPrReview(
  run: GhRunner,
  repo: RepoRef,
  number: number,
  payload: PrReviewPayload,
  token?: string | null
): Promise<string | null> {
  const out = await run(
    ['api', `repos/${repo.owner}/${repo.repo}/pulls/${number}/reviews`, '--method', 'POST', '--input', '-'],
    { input: JSON.stringify(payload), token }
  );
  try {
    return (JSON.parse(out) as { html_url?: string }).html_url ?? null;
  } catch {
    return null;
  }
}

// ---- Local diffs ----

/** Everything changed since a turn's checkpoint, new files included. */
export async function turnDiff(cwd: string, checkpointSha: string): Promise<string> {
  const now = await snapshotWorkingTree(cwd);
  const { stdout } = await runGit(['diff', checkpointSha, now], { cwd });
  return stdout;
}

/**
 * A branch against its base (the repository's default branch unless given). For the
 * checked-out branch the uncommitted changes count too.
 */
export async function branchDiff(
  cwd: string,
  options: { branch?: string; base?: string } = {}
): Promise<{ diff: string; branch: string; base: string }> {
  const git = new GitService();
  const current = (await runGit(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd })).stdout.trim();
  const branch = options.branch?.trim() || current;
  const baseName = options.base?.trim() || (await git.getDefaultBaseBranch(cwd));
  for (const ref of [branch, baseName]) {
    if (ref.startsWith('-')) throw new Error(`Not a branch name: ${ref}`);
  }
  const exists = (ref: string) =>
    runGit(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], { cwd }).then(
      () => true,
      () => false
    );
  const base = (await exists(`origin/${baseName}`)) ? `origin/${baseName}` : baseName;
  if (!(await exists(base))) throw new Error(`Base branch not found: ${baseName}`);
  const mergeBase = (await runGit(['merge-base', base, branch], { cwd })).stdout.trim();
  const head = branch === current ? await snapshotWorkingTree(cwd) : branch;
  const { stdout } = await runGit(['diff', mergeBase, head], { cwd });
  return { diff: stdout, branch, base };
}
