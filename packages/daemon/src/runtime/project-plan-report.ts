/**
 * Phase 18d: Data-driven phase report builder.
 * Purely reads stored database records, plan files, and git history — ZERO model calls.
 * Missing or unavailable data is reported explicitly rather than guessed.
 */
import {
  assertNotGitOption,
  isActivePhaseReviewStatus,
  PHASE_REVIEW_AUTO_OUTPUT_LIMIT,
  runGit,
  type AutoCheckResult,
  type NeedsYouItem,
  type PhaseCheckVerdict,
  type PhaseReport,
  type PhaseReportCheck,
  type PhaseReportCommit,
  type PhaseReportFileChange,
  type PhaseReportQuotaWindow,
  type PhaseReportTime,
  type PhaseReviewRun,
  type ProjectPlanPhase,
  type ReviewFinding,
  type SessionBackend,
} from '@local-code/core';
import type { LocalCodeDatabase } from '../db/database.js';
import type { ChainJob, JobChain } from './job-chains.js';
import { ProjectPlanError, readPlan } from './project-plan-files.js';
import { derivePhaseState } from './project-plan-state.js';
import type { QuotaUnusable, RunSample } from './run-samples.js';
import { collectPhaseCommitShas } from './project-plan-commits.js';

export interface PhaseReportAutoEvidence {
  ok: boolean;
  exitCode: number | null;
  command: string;
  durationMs: number;
  output: string;
  timedOut: boolean;
  deniedByRule: boolean;
  finishedAt: number;
}

export interface PhaseReportCheckDetail extends PhaseReportCheck {
  /** Raw latest auto-check result when `kind === 'auto'` and the check has run. */
  auto?: PhaseReportAutoEvidence;
  /** Raw `NeedsYou` status when `kind === 'you'` and an item exists. */
  needsYouStatus?: NeedsYouItem['status'] | null;
  /** User note from the latest `NeedsYou` item, if any. */
  note?: string | null;
}

export interface PhaseReportTimeBreakdown {
  jobListChatsMs: number;
  phaseChainsMs: number;
  fixChainsMs: number;
  autoChecksMs: number;
  testerMs: number;
  reviewRoundsMs: number;
}

export interface PhaseReportQuotaGroup extends PhaseReportQuotaWindow {
  backend: SessionBackend;
  usableSamples: number;
  unusableSamples: number;
  unusableReasons: Partial<Record<QuotaUnusable, number>>;
}

export interface BuiltPhaseReport extends PhaseReport {
  /** Explanation when git history or commit range could not be resolved. */
  note: string | null;
  totals: {
    commits: number;
    files: number;
    additions: number;
    deletions: number;
  };
  checks: PhaseReportCheckDetail[];
  unverifiedChecks: PhaseReportCheckDetail[];
  /** Unresolved `NeedsYou` items (`status !== 'passed'`), including open `stopped_review` items. */
  openNeedsYou: NeedsYouItem[];
  time: PhaseReportTime & {
    breakdown: PhaseReportTimeBreakdown;
  };
  quotaSummary: PhaseReportQuotaGroup[];
  quotaTotals: {
    matchedSamples: number;
    usableSamples: number;
    unusableSamples: number;
  };
}

export type PhaseReportDb = Pick<
  LocalCodeDatabase,
  | 'getWorkspace'
  | 'listProjectPlanChats'
  | 'listProjectPlanReviews'
  | 'listPlanNeedsYouItems'
  | 'listRunSamples'
  | 'listMessages'
  | 'listTurnUsage'
>;

export interface BuildPhaseReportInput {
  db: PhaseReportDb;
  workspaceId: string;
  slug: string;
  phaseId: string;
  /** Workspace job chains (filtered internally to this phase and its linked fix chains). */
  chains?: readonly JobChain[];
  /** Optional override for the folder path used for git inspection. */
  cwd?: string;
  /** Optional callback to report whether a session is currently running (used for derived state). */
  isRunning?: (sessionId: string) => boolean;
  /** Optional clock override for deterministic tests. */
  now?: number;
}

interface GitChangesResult {
  baseSha: string | null;
  headSha: string | null;
  commits: PhaseReportCommit[];
  files: PhaseReportFileChange[];
  diffStat: string;
  totals: { commits: number; files: number; additions: number; deletions: number };
  note: string | null;
}

function boundText(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const marker = `\n[output cut after ${limit} characters]`;
  if (limit <= marker.length) return text.slice(0, limit);
  return text.slice(0, limit - marker.length) + marker;
}

function roundDelta(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

function mapFileStatus(code: string): PhaseReportFileChange['status'] {
  const lead = code[0];
  if (lead === 'A') return 'added';
  if (lead === 'M') return 'modified';
  if (lead === 'D') return 'deleted';
  if (lead === 'R') return 'renamed';
  if (lead === 'C') return 'copied';
  return 'unknown';
}

function parseNameStatusZ(stdout: string): Map<string, PhaseReportFileChange['status']> {
  const map = new Map<string, PhaseReportFileChange['status']>();
  const parts = stdout.split('\0');
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i];
    if (!entry) continue;
    const status = mapFileStatus(entry);
    if (entry[0] === 'R' || entry[0] === 'C') {
      const nextPath = parts[i + 2];
      if (nextPath) map.set(nextPath, status);
      i += 2;
    } else {
      const filePath = parts[i + 1];
      if (filePath) map.set(filePath, status);
      i += 1;
    }
  }
  return map;
}

function parseNumstatZ(
  stdout: string
): Array<{ path: string; additions: number | null; deletions: number | null }> {
  const entries: Array<{ path: string; additions: number | null; deletions: number | null }> = [];
  const parts = stdout.split('\0');
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i];
    if (!entry) continue;
    const firstTab = entry.indexOf('\t');
    if (firstTab === -1) continue;
    const secondTab = entry.indexOf('\t', firstTab + 1);
    if (secondTab === -1) continue;

    const rawAdd = entry.slice(0, firstTab);
    const rawDel = entry.slice(firstTab + 1, secondTab);
    let filePath = entry.slice(secondTab + 1);
    if (filePath === '') {
      // Rename/copy format: "<add>\t<del>\t\0<old>\0<new>\0"
      const newPath = parts[i + 2];
      i += 2;
      if (!newPath) continue;
      filePath = newPath;
    }
    const additions = /^\d+$/.test(rawAdd) ? Number.parseInt(rawAdd, 10) : null;
    const deletions = /^\d+$/.test(rawDel) ? Number.parseInt(rawDel, 10) : null;
    entries.push({ path: filePath, additions, deletions });
  }
  return entries;
}

function parseCommitsLog(stdout: string): PhaseReportCommit[] {
  const commits: PhaseReportCommit[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    if (!line) continue;
    const [sha, shortSha, subject = '', authoredAt = ''] = line.split('\x1f');
    if (!sha) continue;
    commits.push({
      sha,
      shortSha: shortSha || sha.slice(0, 7),
      subject,
      authoredAt: authoredAt || null,
    });
  }
  return commits;
}

async function resolveCommitSha(cwd: string, ref: string | null | undefined): Promise<string | null> {
  const trimmed = ref?.trim();
  if (!trimmed) return null;
  try {
    assertNotGitOption(trimmed, 'commit ref');
    const { stdout } = await runGit(['rev-parse', '--verify', `${trimmed}^{commit}`], { cwd });
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

async function isGitRepo(cwd: string): Promise<boolean> {
  try {
    const { stdout } = await runGit(['rev-parse', '--is-inside-work-tree'], { cwd });
    return stdout.trim() === 'true';
  } catch {
    return false;
  }
}

async function collectGitChanges(input: {
  cwd: string;
  allPhaseChains: readonly JobChain[];
}): Promise<GitChangesResult> {
  const empty = (note: string | null): GitChangesResult => ({
    baseSha: null,
    headSha: null,
    commits: [],
    files: [],
    diffStat: '',
    totals: { commits: 0, files: 0, additions: 0, deletions: 0 },
    note,
  });

  if (!(await isGitRepo(input.cwd))) {
    return empty('Workspace is not a git repository.');
  }

  try {
    const found = await collectPhaseCommitShas(input.cwd, input.allPhaseChains);
    const notes: string[] = [];
    if (found.incomplete.length > 0) notes.push('Some jobs did not record their commits; changes are incomplete.');
    if (found.missing.length > 0) notes.push('Some phase commits are no longer in this branch.');
    if (found.commits.length === 0) {
      return empty(notes.join(' ') || 'No commits are recorded for this phase.');
    }

    const commits: PhaseReportCommit[] = [];
    const byPath = new Map<string, PhaseReportFileChange>();
    const diffTree = (sha: string, format: string) =>
      runGit(['diff-tree', '-r', '-z', '-M', '-m', '--first-parent', '--root', '--no-commit-id', format, sha], {
        cwd: input.cwd,
      });
    // Oldest first, so a file's status follows its history.
    for (const sha of [...found.commits].reverse()) {
      const [log, nameStatus, numstat] = await Promise.all([
        runGit(['log', '-1', '--format=%H%x1f%h%x1f%s%x1f%aI', sha], { cwd: input.cwd }),
        diffTree(sha, '--name-status'),
        diffTree(sha, '--numstat'),
      ]);
      commits.unshift(...parseCommitsLog(log.stdout));
      const statuses = parseNameStatusZ(nameStatus.stdout);
      const counts = new Map(parseNumstatZ(numstat.stdout).map((e) => [e.path, e]));
      for (const [filePath, status] of statuses) {
        const previous = byPath.get(filePath);
        const count = counts.get(filePath);
        const sum = (a: number | null | undefined, b: number | null | undefined) =>
          a == null && b == null ? null : (a ?? 0) + (b ?? 0);
        byPath.set(filePath, {
          path: filePath,
          status: previous?.status === 'added' && status !== 'deleted' ? 'added' : status,
          additions: sum(previous?.additions, count?.additions),
          deletions: sum(previous?.deletions, count?.deletions),
        });
      }
    }

    const files = [...byPath.values()].sort((a, b) => a.path.localeCompare(b.path));
    let additions = 0;
    let deletions = 0;
    for (const f of files) {
      additions += f.additions ?? 0;
      deletions += f.deletions ?? 0;
    }

    return {
      baseSha: await resolveCommitSha(input.cwd, `${found.commits.at(-1)}^`),
      headSha: found.commits[0]!,
      commits,
      files,
      diffStat: files.map((f) => `${f.path} | +${f.additions ?? '-'} -${f.deletions ?? '-'}`).join('\n'),
      totals: { commits: commits.length, files: files.length, additions, deletions },
      note: notes.join(' ') || null,
    };
  } catch (err) {
    return empty(`Could not compute git diff (${err instanceof Error ? err.message : String(err)}).`);
  }
}

function latestAutoResult(reviews: readonly PhaseReviewRun[], checkId: string): AutoCheckResult | null {
  for (const review of reviews) {
    for (let i = review.rounds.length - 1; i >= 0; i--) {
      const round = review.rounds[i]!;
      const match = [...round.autoResults].reverse().find((r) => r.checkId === checkId);
      if (match) return match;
    }
  }
  return null;
}

function latestReviewVerdict(reviews: readonly PhaseReviewRun[], checkId: string): PhaseCheckVerdict | null {
  for (const review of reviews) {
    for (let i = review.rounds.length - 1; i >= 0; i--) {
      const round = review.rounds[i]!;
      const match = [...round.checks].reverse().find((c) => c.id === checkId);
      if (match) return match;
    }
  }
  return null;
}

function latestYouItem(needsYou: readonly NeedsYouItem[], checkId: string): NeedsYouItem | null {
  const matches = needsYou
    .filter((item) => item.kind === 'you' && item.checkId === checkId)
    .sort((a, b) => b.updatedAt - a.updatedAt);
  return matches[0] ?? null;
}

function formatAutoEvidence(result: AutoCheckResult): string {
  if (result.deniedByRule) {
    return result.output.trim()
      ? `Denied by permission rule: ${result.output.trim()}`
      : 'Denied by permission rule.';
  }
  if (result.timedOut) {
    return result.output.trim()
      ? `Timed out after ${result.durationMs}ms: ${result.output.trim()}`
      : `Timed out after ${result.durationMs}ms.`;
  }
  const code = result.exitCode === null ? 'unknown' : String(result.exitCode);
  const status = result.ok ? `Passed (exit ${code}, ${result.durationMs}ms)` : `Failed (exit ${code}, ${result.durationMs}ms)`;
  return result.output.trim() ? `${status}: ${result.output.trim()}` : status;
}

function buildChecks(
  phase: ProjectPlanPhase,
  reviews: readonly PhaseReviewRun[],
  needsYou: readonly NeedsYouItem[]
): PhaseReportCheckDetail[] {
  return phase.checks.map((check) => {
    const base = {
      id: check.id,
      kind: check.kind,
      blocking: check.blocking,
      text: check.text,
      ...(check.command !== undefined ? { command: check.command } : {}),
    };

    if (check.kind === 'auto') {
      const auto = latestAutoResult(reviews, check.id);
      if (!auto) {
        return {
          ...base,
          status: 'unverified',
          evidence: 'Auto check has not been run yet.',
        };
      }
      const boundedOutput = boundText(auto.output, PHASE_REVIEW_AUTO_OUTPUT_LIMIT);
      const boundedAuto: AutoCheckResult = { ...auto, output: boundedOutput };
      return {
        ...base,
        status: auto.ok ? 'pass' : 'fail',
        evidence: formatAutoEvidence(boundedAuto),
        auto: {
          ok: auto.ok,
          exitCode: auto.exitCode,
          command: auto.command,
          durationMs: auto.durationMs,
          output: boundedOutput,
          timedOut: auto.timedOut,
          deniedByRule: auto.deniedByRule,
          finishedAt: auto.finishedAt,
        },
      };
    }

    if (check.kind === 'review') {
      const verdict = latestReviewVerdict(reviews, check.id);
      if (!verdict) {
        return {
          ...base,
          status: 'unverified',
          evidence: 'No review verdict recorded yet.',
        };
      }
      return {
        ...base,
        status: verdict.verdict,
        evidence:
          verdict.evidence.trim() ||
          (verdict.verdict === 'unverified'
            ? 'Reviewer did not provide passing evidence.'
            : verdict.verdict === 'pass'
              ? 'Passed in review.'
              : 'Failed in review.'),
      };
    }

    // `kind === 'you'`
    const item = latestYouItem(needsYou, check.id);
    if (!item) {
      return {
        ...base,
        status: 'unverified',
        evidence: 'Waiting for user verification.',
        needsYouStatus: null,
        note: null,
      };
    }
    const noteText = item.note?.trim() ?? '';
    const suffix = noteText ? ` — ${noteText}` : '';
    if (item.status === 'passed') {
      return {
        ...base,
        status: 'pass',
        evidence: `Passed by user${suffix}`,
        needsYouStatus: item.status,
        note: item.note,
      };
    }
    if (item.status === 'failed') {
      return {
        ...base,
        status: 'fail',
        evidence: `Failed by user${suffix}`,
        needsYouStatus: item.status,
        note: item.note,
      };
    }
    const label = item.status === 'later' ? 'Deferred (later)' : 'Waiting for user verification';
    return {
      ...base,
      status: 'unverified',
      evidence: `${label}${suffix}`,
      needsYouStatus: item.status,
      note: item.note,
    };
  });
}

function sampleDurationMs(sample: RunSample | undefined): number | null {
  if (!sample) return null;
  if (sample.endedAt <= sample.startedAt) return 0;
  return Math.max(0, sample.endedAt - sample.startedAt - Math.max(0, sample.waitedMs));
}

function jobDurationMs(job: ChainJob, samplesByKey: Map<string, RunSample>, chainId: string): number {
  const sample =
    (job.turnId ? samplesByKey.get(job.turnId) : undefined) ??
    samplesByKey.get(`job:${chainId}:${job.id}`);
  const fromSample = sampleDurationMs(sample);
  if (fromSample !== null) return fromSample;
  if (typeof job.startedAt === 'number' && typeof job.finishedAt === 'number' && job.finishedAt > job.startedAt) {
    return job.finishedAt - job.startedAt;
  }
  return 0;
}

function aggregateQuota(samples: readonly RunSample[]): {
  quotaWindows: PhaseReportQuotaWindow[];
  quotaSummary: PhaseReportQuotaGroup[];
  quotaTotals: { matchedSamples: number; usableSamples: number; unusableSamples: number };
} {
  interface Bucket {
    backend: SessionBackend;
    group: string;
    label: string;
    startPercent: number | null;
    startAt: number;
    endPercent: number | null;
    endAt: number;
    deltaSum: number;
    usableSamples: number;
    unusableSamples: number;
    unusableReasons: Partial<Record<QuotaUnusable, number>>;
    resetsAt: string | null;
  }

  const buckets = new Map<string, Bucket>();
  let usableSamples = 0;
  let unusableSamples = 0;

  // Iterate oldest-first so startPercent/endPercent follow chronological order.
  const chronological = [...samples].sort((a, b) => a.startedAt - b.startedAt);
  for (const sample of chronological) {
    for (const q of sample.quota) {
      const key = `${sample.backend}\u0000${q.group}\u0000${q.label}`;
      let bucket = buckets.get(key);
      if (!bucket) {
        bucket = {
          backend: sample.backend,
          group: q.group,
          label: q.label,
          startPercent: null,
          startAt: Number.POSITIVE_INFINITY,
          endPercent: null,
          endAt: Number.NEGATIVE_INFINITY,
          deltaSum: 0,
          usableSamples: 0,
          unusableSamples: 0,
          unusableReasons: {},
          resetsAt: null,
        };
        buckets.set(key, bucket);
      }

      const reset = q.resetsAtAfter ?? q.resetsAtBefore;
      if (reset) bucket.resetsAt = reset;

      if (q.unusable === null && q.before !== null && q.after !== null) {
        bucket.deltaSum += q.after - q.before;
        bucket.usableSamples += 1;
        usableSamples += 1;
        if (sample.startedAt < bucket.startAt) {
          bucket.startAt = sample.startedAt;
          bucket.startPercent = q.before;
        }
        if (sample.endedAt > bucket.endAt) {
          bucket.endAt = sample.endedAt;
          bucket.endPercent = q.after;
        }
      } else {
        bucket.unusableSamples += 1;
        unusableSamples += 1;
        const reason: QuotaUnusable = q.unusable ?? 'missing';
        bucket.unusableReasons[reason] = (bucket.unusableReasons[reason] ?? 0) + 1;
      }
    }
  }

  const quotaSummary: PhaseReportQuotaGroup[] = [...buckets.values()].map((b) => ({
    backend: b.backend,
    group: b.group,
    label: b.label,
    startPercent: b.startPercent,
    endPercent: b.endPercent,
    deltaPercent: b.usableSamples > 0 ? roundDelta(b.deltaSum) : null,
    resetsAt: b.resetsAt,
    usableSamples: b.usableSamples,
    unusableSamples: b.unusableSamples,
    unusableReasons: b.unusableReasons,
  }));

  const quotaWindows: PhaseReportQuotaWindow[] = quotaSummary.map((entry) => ({
    group: entry.group,
    label: entry.label,
    startPercent: entry.startPercent,
    endPercent: entry.endPercent,
    deltaPercent: entry.deltaPercent,
    resetsAt: entry.resetsAt,
  }));

  return {
    quotaWindows,
    quotaSummary,
    quotaTotals: {
      matchedSamples: samples.length,
      usableSamples,
      unusableSamples,
    },
  };
}

/**
 * Builds a phase report purely from stored database records, the plan file, and git inspection.
 * Makes zero model calls.
 */
export async function buildPhaseReport(input: BuildPhaseReportInput): Promise<BuiltPhaseReport> {
  const workspace = input.db.getWorkspace(input.workspaceId);
  if (!workspace) throw new ProjectPlanError('Workspace not found.', 404);
  const cwd = input.cwd ?? workspace.path;

  const planFile = readPlan(cwd, input.slug);
  if (!planFile) throw new ProjectPlanError('Plan not found.', 404);

  const phase = planFile.plan.phases.find((p) => p.id === input.phaseId);
  if (!phase) throw new ProjectPlanError(`The plan has no phase ${input.phaseId}.`, 404);

  const chats = input.db
    .listProjectPlanChats(input.workspaceId)
    .filter((c) => c.kind === 'jobs' && c.slug === input.slug && c.phaseId === input.phaseId);
  const reviews = input.db.listProjectPlanReviews({
    workspaceId: input.workspaceId,
    slug: input.slug,
    phaseId: input.phaseId,
  });
  const latestReview = reviews[0] ?? null;
  const latestRound = latestReview?.rounds[latestReview.rounds.length - 1] ?? null;
  const needsYou = input.db.listPlanNeedsYouItems({
    workspaceId: input.workspaceId,
    slug: input.slug,
    phaseId: input.phaseId,
  });

  const fixChainIds = new Set<string>();
  for (const review of reviews) {
    for (const id of review.fixChainIds) fixChainIds.add(id);
    for (const round of review.rounds) {
      if (round.fixChainId) fixChainIds.add(round.fixChainId);
    }
  }
  for (const item of needsYou) {
    if (item.fixChainId) fixChainIds.add(item.fixChainId);
  }

  const allInputChains = input.chains ?? [];
  const allPhaseChains = allInputChains.filter(
    (chain) =>
      (chain.planLink?.slug === input.slug && chain.planLink?.phaseId === input.phaseId) ||
      fixChainIds.has(chain.id)
  );
  const fixChains = allPhaseChains.filter((c) => fixChainIds.has(c.id));
  const primaryChains = allPhaseChains.filter((c) => !fixChainIds.has(c.id));

  // Gather job-list chat assistant turn IDs, timestamps, and session/turn mappings.
  const jobListTurnIds = new Set<string>();
  const jobListTimestamps: number[] = [];
  const sourceKeys = new Set<string>();
  const sessionTurnIds = new Map<string, Set<string>>();
  const trackSessionTurn = (sessionId: string | null | undefined, turnId: string | null | undefined) => {
    if (!sessionId || !turnId) return;
    let set = sessionTurnIds.get(sessionId);
    if (!set) {
      set = new Set<string>();
      sessionTurnIds.set(sessionId, set);
    }
    set.add(turnId);
  };
  for (const chat of chats) {
    for (const msg of input.db.listMessages(chat.sessionId, true)) {
      if (msg.role === 'assistant' && msg.turnId) {
        jobListTurnIds.add(msg.turnId);
        sourceKeys.add(msg.turnId);
        jobListTimestamps.push(msg.createdAt);
        trackSessionTurn(chat.sessionId, msg.turnId);
      }
    }
  }
  for (const chain of allPhaseChains) {
    for (const job of chain.jobs) {
      if (job.turnId) {
        sourceKeys.add(job.turnId);
        trackSessionTurn(job.sessionId, job.turnId);
      }
      sourceKeys.add(`job:${chain.id}:${job.id}`);
    }
  }
  for (const review of reviews) {
    for (const round of review.rounds) {
      if (round.reviewTurnId) {
        sourceKeys.add(round.reviewTurnId);
        trackSessionTurn(round.reviewSessionId, round.reviewTurnId);
      }
    }
  }

  const allSamples = input.db.listRunSamples();
  const samplesByKey = new Map<string, RunSample>();
  const matchedSamples: RunSample[] = [];
  for (const sample of allSamples) {
    if (sourceKeys.has(sample.sourceKey)) {
      matchedSamples.push(sample);
      if (!samplesByKey.has(sample.sourceKey)) {
        samplesByKey.set(sample.sourceKey, sample);
      }
    }
  }

  // Time breakdown.
  let jobListChatsMs = 0;
  for (const turnId of jobListTurnIds) {
    jobListChatsMs += sampleDurationMs(samplesByKey.get(turnId)) ?? 0;
  }

  let phaseChainsMs = 0;
  for (const chain of primaryChains) {
    for (const job of chain.jobs) {
      phaseChainsMs += jobDurationMs(job, samplesByKey, chain.id);
    }
  }

  let fixChainsMs = 0;
  for (const chain of fixChains) {
    for (const job of chain.jobs) {
      fixChainsMs += jobDurationMs(job, samplesByKey, chain.id);
    }
  }

  let autoChecksMs = 0;
  let testerMs = 0;
  let reviewRoundsMs = 0;
  const timestamps: number[] = [...jobListTimestamps];

  for (const sample of matchedSamples) {
    timestamps.push(sample.startedAt, sample.endedAt);
  }

  for (const chain of allPhaseChains) {
    timestamps.push(chain.createdAt);
    for (const job of chain.jobs) {
      if (typeof job.startedAt === 'number') timestamps.push(job.startedAt);
      if (typeof job.finishedAt === 'number') timestamps.push(job.finishedAt);
    }
  }

  for (const review of reviews) {
    timestamps.push(review.createdAt, review.updatedAt);
    for (const round of review.rounds) {
      timestamps.push(round.startedAt);
      if (typeof round.finishedAt === 'number') timestamps.push(round.finishedAt);
      const roundAutoMs = round.autoResults.reduce((sum, r) => sum + Math.max(0, r.durationMs), 0);
      const roundTesterMs = round.tester ? Math.max(0, round.tester.durationMs) : 0;
      autoChecksMs += roundAutoMs;
      testerMs += roundTesterMs;

      const sampleDur = round.reviewTurnId ? sampleDurationMs(samplesByKey.get(round.reviewTurnId)) : null;
      if (sampleDur !== null) {
        reviewRoundsMs += sampleDur;
      } else if (typeof round.finishedAt === 'number' && round.finishedAt >= round.startedAt) {
        reviewRoundsMs += Math.max(0, round.finishedAt - round.startedAt - roundAutoMs - roundTesterMs);
      }
    }
  }

  const startedAt = timestamps.length > 0 ? Math.min(...timestamps) : null;
  const finishedAt = timestamps.length > 0 ? Math.max(...timestamps) : null;
  const wallMs = startedAt !== null && finishedAt !== null ? Math.max(0, finishedAt - startedAt) : 0;
  const activeMs = jobListChatsMs + phaseChainsMs + fixChainsMs + autoChecksMs + testerMs + reviewRoundsMs;

  // Token usage aggregation.
  let inputTokens = 0;
  let outputTokens = 0;
  let cachedInputTokens = 0;
  let costSum = 0;
  let hasCost = false;
  for (const [sessionId, turnIds] of sessionTurnIds) {
    for (const rec of input.db.listTurnUsage(sessionId)) {
      if (!turnIds.has(rec.turnId)) continue;
      inputTokens += rec.inputTokens;
      outputTokens += rec.outputTokens;
      cachedInputTokens += rec.cachedInputTokens ?? 0;
      if (typeof rec.costUsd === 'number') {
        costSum += rec.costUsd;
        hasCost = true;
      }
    }
  }

  const gitChanges = await collectGitChanges({
    cwd,
    allPhaseChains,
  });

  const checks = buildChecks(phase, reviews, needsYou);
  const unverifiedChecks = checks.filter((c) => c.status === 'unverified');
  const openFindings: ReviewFinding[] = latestRound ? latestRound.findings.map((f) => ({ ...f })) : [];
  const openNeedsYou = needsYou.filter((item) => item.status !== 'passed');
  const { quotaWindows, quotaSummary, quotaTotals } = aggregateQuota(matchedSamples);

  const isRunning = input.isRunning ?? (() => false);
  const reviewing = Boolean(latestReview && isActivePhaseReviewStatus(latestReview.status));
  const phaseState = derivePhaseState({
    status: phase.status,
    chains: allPhaseChains,
    drafting: chats.some((c) => isRunning(c.sessionId)),
    jobListAt: jobListTimestamps.length > 0 ? Math.max(...jobListTimestamps) : null,
    reviewing,
  });

  return {
    workspaceId: input.workspaceId,
    slug: input.slug,
    phaseId: phase.id,
    phaseTitle: phase.title,
    phaseState,
    generatedAt: input.now ?? Date.now(),
    baseSha: gitChanges.baseSha,
    headSha: gitChanges.headSha,
    commits: gitChanges.commits,
    files: gitChanges.files,
    diffStat: gitChanges.diffStat,
    totals: gitChanges.totals,
    note: gitChanges.note,
    checks,
    unverifiedChecks,
    openFindings,
    needsYou,
    openNeedsYou,
    time: {
      startedAt,
      finishedAt,
      wallMs,
      activeMs,
      breakdown: {
        jobListChatsMs,
        phaseChainsMs,
        fixChainsMs,
        autoChecksMs,
        testerMs,
        reviewRoundsMs,
      },
    },
    usage: {
      inputTokens,
      outputTokens,
      cachedInputTokens,
      costUsd: hasCost ? costSum : null,
    },
    quotaWindows,
    quotaSummary,
    quotaTotals,
    reviewStatus: latestReview?.status ?? null,
    reviewClean: latestReview?.clean ?? false,
    chainIds: allPhaseChains.map((c) => c.id),
  };
}
