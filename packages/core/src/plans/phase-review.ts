/**
 * Pure Phase 17 automatic phase-review logic:
 * - Cross-agent reviewer selection (reusable by 20b chain reviewer)
 * - Read-only phase review prompt builder
 * - Strict reply parser (checks + Code review findings)
 * - Exact clean / repeated-failure / next-phase-gate predicates
 */
import { createHash } from 'node:crypto';
import {
  capDiff,
  isBlockingFinding,
  isSameFinding,
  OVERBUILDING_PREFIX,
  parseReviewFindings,
} from '../review/code-review.js';
import type { ReviewFinding } from '../review/types.js';
import type { SessionBackend } from '../types/index.js';
import type {
  AutoCheckResult,
  NeedsYouItem,
  NextPhaseGate,
  PhaseCheckVerdict,
  PhaseReviewAgentInfo,
  PhaseReviewStatus,
  ProjectPlanSettings,
  TesterEvidence,
} from './review-types.js';
import type { ProjectPlanCheck, ProjectPlanPhase } from './types.js';

export const MAX_PHASE_REVIEW_ROUNDS = 3;
export const DEFAULT_NEEDS_YOU_THRESHOLD = 5;
export const DEFAULT_PLAN_MAX_JOBS = 40;
export const DEFAULT_PLAN_MAX_RUNNING_MINUTES = 240;

export const DEFAULT_PROJECT_PLAN_SETTINGS: Readonly<ProjectPlanSettings> = {
  testerEnabled: false,
  needsYouThreshold: DEFAULT_NEEDS_YOU_THRESHOLD,
  maxJobs: DEFAULT_PLAN_MAX_JOBS,
  maxRunningMinutes: DEFAULT_PLAN_MAX_RUNNING_MINUTES,
  proposePlanUpdates: true,
};

export const PHASE_REVIEW_AUTO_OUTPUT_LIMIT = 4_000;
export const PHASE_REVIEW_TESTER_OUTPUT_LIMIT = 6_000;

/** Preference order for automatic reviewer selection: cloud CLIs before local model. */
const REVIEWER_PRIORITY_ORDER: readonly SessionBackend[] = [
  'claude-code',
  'antigravity',
  'codex',
  'lmstudio',
];

const VALID_CHECK_VERDICTS = new Set(['pass', 'fail', 'unverified']);

export function isActivePhaseReviewStatus(status: PhaseReviewStatus): boolean {
  return status !== 'clean' && status !== 'stopped';
}

/** Exact SHA-256 hash of an `auto` check command string; any edit invalidates prior approval. */
export function hashPlanCommand(command: string): string {
  return createHash('sha256').update(command, 'utf8').digest('hex');
}

function normalizePositiveInt(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 1
    ? Math.floor(value)
    : fallback;
}

export function normalizeProjectPlanSettings(
  raw?: Partial<ProjectPlanSettings> | null,
): ProjectPlanSettings {
  const threshold = raw?.needsYouThreshold;
  return {
    testerEnabled: Boolean(raw?.testerEnabled),
    needsYouThreshold:
      typeof threshold === 'number' && Number.isFinite(threshold) && threshold >= 0
        ? Math.floor(threshold)
        : DEFAULT_NEEDS_YOU_THRESHOLD,
    maxJobs: normalizePositiveInt(raw?.maxJobs, DEFAULT_PLAN_MAX_JOBS),
    maxRunningMinutes: normalizePositiveInt(raw?.maxRunningMinutes, DEFAULT_PLAN_MAX_RUNNING_MINUTES),
    proposePlanUpdates:
      typeof raw?.proposePlanUpdates === 'boolean' ? raw.proposePlanUpdates : true,
  };
}

// ---- Reusable cross-agent reviewer selector ----

export interface ReviewerAgentPreference {
  backend: SessionBackend;
  model?: string | null;
  effort?: string | null;
}

export interface PickReviewerAgentInput {
  /** Backends that authored the work being reviewed (e.g. phase chain jobs). */
  authorBackends: readonly SessionBackend[];
  /** Backends currently available on this machine (installed/configured and usable). */
  availableBackends: readonly SessionBackend[];
  /** Optional preferred reviewer agent (honored when it does not violate cross-agent preference). */
  preferred?: ReviewerAgentPreference | SessionBackend | null;
}

function normalizePreference(
  preferred?: ReviewerAgentPreference | SessionBackend | null,
): ReviewerAgentPreference | null {
  if (!preferred) return null;
  if (typeof preferred === 'string') return { backend: preferred };
  return {
    backend: preferred.backend,
    model: preferred.model ?? null,
    effort: preferred.effort ?? null,
  };
}

function pickByPriority(candidates: readonly SessionBackend[]): SessionBackend {
  for (const backend of REVIEWER_PRIORITY_ORDER) {
    if (candidates.includes(backend)) return backend;
  }
  return candidates[0]!;
}

/**
 * Selects a read-only reviewer agent, designed for both Phase 17 phase reviews and 20b chain reviews.
 * Prefers an available agent different from `authorBackends` (cloud CLIs before `lmstudio`).
 * Falls back to a fresh chat on an available author backend only when no other agent is available.
 */
export function pickReviewerAgent(input: PickReviewerAgentInput): PhaseReviewAgentInfo | null {
  const available: SessionBackend[] = [];
  for (const backend of input.availableBackends) {
    if (!available.includes(backend)) available.push(backend);
  }
  if (available.length === 0) return null;

  const authors = new Set<SessionBackend>(input.authorBackends);
  const preferred = normalizePreference(input.preferred);
  const different = available.filter((backend) => !authors.has(backend));

  if (different.length > 0) {
    if (preferred && different.includes(preferred.backend)) {
      return {
        backend: preferred.backend,
        model: preferred.model ?? null,
        effort: preferred.effort ?? null,
        sameAgentFallback: false,
        fallbackReason: null,
      };
    }
    return {
      backend: pickByPriority(different),
      model: null,
      effort: null,
      sameAgentFallback: false,
      fallbackReason: null,
    };
  }

  const chosen =
    preferred && available.includes(preferred.backend)
      ? preferred
      : { backend: pickByPriority(available), model: null, effort: null };
  const fallbackReason =
    available.length === 1
      ? `No other agent is available; falling back to a fresh ${chosen.backend} chat.`
      : `All available agents (${available.join(', ')}) authored part of the work; falling back to a fresh ${chosen.backend} chat.`;

  return {
    backend: chosen.backend,
    model: chosen.model ?? null,
    effort: chosen.effort ?? null,
    sameAgentFallback: true,
    fallbackReason,
  };
}

// ---- Phase review prompt builder ----

export interface BuildPhaseReviewPromptInput {
  planTitle: string;
  phase: Pick<ProjectPlanPhase, 'id' | 'title' | 'goal' | 'scope' | 'checks' | 'text'>;
  /** Whole-phase unified diff (never builder summaries or replies). */
  diff: string;
  autoResults?: readonly AutoCheckResult[];
  tester?: TesterEvidence | null;
  rules?: string | null;
  /** Unchanged files that import the changed ones (`reviewImpact`). */
  impact?: string | null;
  /** True when the diff is attached as a file (e.g. review.diff for Antigravity). */
  diffAttached?: boolean;
  diffLimit?: number;
  autoOutputLimit?: number;
  testerOutputLimit?: number;
  note?: string | null;
}

function boundText(text: string, limit: number): string {
  const trimmed = text.trim();
  if (!trimmed) return '(no output)';
  if (trimmed.length <= limit) return trimmed;
  return `${trimmed.slice(0, limit)}\n[output cut after ${limit} characters]`;
}

function formatCheckLine(check: ProjectPlanCheck): string {
  const kind = check.kind === 'you' && check.blocking ? 'you, blocking' : check.kind;
  return `- ${check.id} [${kind}]: ${check.text}`;
}

function formatAutoResult(result: AutoCheckResult, outputLimit: number): string {
  const status = result.deniedByRule
    ? 'DENIED BY PERMISSION RULE'
    : result.timedOut
      ? 'TIMED OUT'
      : result.ok
        ? 'PASS'
        : 'FAIL';
  const exitText = result.exitCode === null ? 'null' : String(result.exitCode);
  return [
    `### ${result.checkId}: ${status} (exit code: ${exitText}, ${result.durationMs}ms)`,
    `Command: \`${result.command}\``,
    '```text',
    boundText(result.output, outputLimit),
    '```',
  ].join('\n');
}

function formatTesterEvidence(tester: TesterEvidence, outputLimit: number): string {
  const status = tester.timedOut ? 'TIMED OUT' : tester.ok ? 'PASS' : 'FAIL';
  const lines = [
    `Status: ${status} (${tester.durationMs}ms)`,
    ...(tester.error ? [`Error: ${tester.error}`] : []),
    `Summary: ${tester.summary.trim() || '(none)'}`,
    '```text',
    boundText(tester.output, outputLimit),
    '```',
  ];
  return lines.join('\n');
}

/**
 * Builds the read-only phase review prompt from the phase spec, checks, `auto` results,
 * optional tester evidence, project rules, `reviewImpact`, and whole-phase diff.
 * Never includes builder replies or summaries.
 */
export function buildPhaseReviewPrompt(input: BuildPhaseReviewPromptInput): string {
  const autoLimit = input.autoOutputLimit ?? PHASE_REVIEW_AUTO_OUTPUT_LIMIT;
  const testerLimit = input.testerOutputLimit ?? PHASE_REVIEW_TESTER_OUTPUT_LIMIT;
  const reviewChecks = input.phase.checks.filter((c) => c.kind === 'review');
  const reviewIds = reviewChecks.map((c) => c.id);

  const parts: string[] = [
    `[AgenticDeck phase review] Review plan "${input.planTitle}", phase ${input.phase.id}: ${input.phase.title}.`,
    'This turn is read-only: every write is denied. Do not edit files or run commands; you may read and search files.',
    'Judge strictly from the code, the whole-phase diff, and the check/tester evidence below. Comments, commit messages, or claims that something is done are not evidence.',
    'Look for bugs, security problems, broken project rules, risky changes, and unmet phase checks. Report only real problems caused by the change, not style preferences.',
    'A finding may be in an unchanged file when the change is what breaks it (a caller, importer or test that no longer fits): use that file and its line, and say which change breaks it. Do not report pre-existing problems.',
    `Also report over-building: a new helper that duplicates one already in the repository (name it), options or abstractions nobody asked for, and dependencies the change does not need. Start these summaries with "${OVERBUILDING_PREFIX}" and give them severity minor or nit, never higher.`,
  ];

  if (input.impact?.trim()) {
    parts.push(
      'The files listed below import the changed files. Check whether the change breaks them: removed or renamed exports, changed parameters, return values or behaviour. When one only re-exports a changed name, look for the files that use that name.',
    );
  }

  parts.push(
    [
      'Finish your reply with exactly one fenced json block in this shape, and nothing after it:',
      '```json',
      '{"checks":[{"id":"P1-C2","verdict":"pass","evidence":"Concrete file/line or test evidence."}],"findings":[{"file":"src/example.ts","line":12,"severity":"major","summary":"What is wrong and why it matters."}]}',
      '```',
      reviewIds.length > 0
        ? `Include an entry in \`checks\` for every \`review\` check ID (${reviewIds.join(', ')}).`
        : 'This phase has no `review` checks, so return `"checks": []`.',
      '`verdict` must be one of `pass`, `fail`, or `unverified`. `evidence` is required: cite concrete files, lines, symbols, or check output. A `pass` without evidence is treated as `unverified`. If you cannot prove a check from the code and evidence, use `unverified` and explain what could not be verified.',
      '`findings` uses the exact code-review schema: `file` (required repo-relative path), `line` (new-file line number or null), `severity` (one of critical, major, minor, nit), `summary`. With no findings, use `"findings": []`.',
    ].join('\n'),
  );

  if (input.note?.trim()) parts.push(input.note.trim());

  const phaseDetails = [
    `Phase ${input.phase.id}: ${input.phase.title}`,
    ...(input.phase.goal.trim() ? [`Goal: ${input.phase.goal.trim()}`] : []),
    ...(input.phase.scope.trim() ? [`Scope: ${input.phase.scope.trim()}`] : []),
    'Phase checks:',
    ...(input.phase.checks.length > 0
      ? input.phase.checks.map(formatCheckLine)
      : ['- (no checks listed)']),
  ].join('\n');
  parts.push(phaseDetails);

  if (input.autoResults && input.autoResults.length > 0) {
    parts.push(
      `Auto check results:\n\n${input.autoResults.map((r) => formatAutoResult(r, autoLimit)).join('\n\n')}`,
    );
  }

  if (input.tester) {
    parts.push(`Tester evidence (throwaway worktree):\n${formatTesterEvidence(input.tester, testerLimit)}`);
  }

  if (input.rules?.trim()) {
    parts.push(`Project rules (AGENTS.md / CLAUDE.md):\n${input.rules.trim()}`);
  }

  if (input.impact?.trim()) {
    parts.push(
      `Unchanged files that import the changed files (from the local checkout, may be incomplete):\n${input.impact.trim()}`,
    );
  }

  const diffBody = input.diffLimit ? capDiff(input.diff, input.diffLimit) : input.diff;
  parts.push(
    input.diffAttached
      ? 'The diff is in the attached file review.diff.'
      : `Whole-phase diff:\n\n${diffBody}`,
  );

  return parts.join('\n\n');
}

// ---- Strict reply parser ----

export interface ParsedPhaseReview {
  checks: PhaseCheckVerdict[];
  findings: ReviewFinding[];
  /** Non-null when the JSON block or required top-level fields could not be read. */
  error: string | null;
  /** Number of dropped or unclear-severity finding entries. */
  invalidFindings: number;
}

function resolveExpectedReviewIds(
  expectedReviewChecks: ReadonlyArray<Pick<ProjectPlanCheck, 'id' | 'kind'>> | readonly string[],
): string[] {
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const item of expectedReviewChecks) {
    const id = typeof item === 'string' ? item : item.kind === 'review' ? item.id : null;
    if (id && !seen.has(id)) {
      seen.add(id);
      ids.push(id);
    }
  }
  return ids;
}

function allUnverified(ids: readonly string[], reason: string): PhaseCheckVerdict[] {
  return ids.map((id) => ({ id, verdict: 'unverified', evidence: reason }));
}

function extractLastJsonCandidate(text: string): { value: Record<string, unknown> | null; error: string | null } {
  const lastKey = [...text.matchAll(/"(?:checks|findings)"\s*:/g)].at(-1)?.index;
  if (lastKey === undefined) {
    return { value: null, error: 'The reply has no phase review JSON block.' };
  }

  const fences = [...text.matchAll(/```(?:json)?[ \t]*\r?\n([\s\S]*?)```/gi)];
  const enclosingFence = fences.find((m) => m.index <= lastKey && lastKey < m.index + m[0].length);

  if (enclosingFence) {
    try {
      const parsed = JSON.parse(enclosingFence[1]!.trim()) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return { value: parsed as Record<string, unknown>, error: null };
      }
      return { value: null, error: 'The phase review JSON block must be an object.' };
    } catch {
      // Never fall back to an earlier block; only allow a bare object starting within this same fence.
      const inside = enclosingFence[1]!;
      const rel = lastKey - enclosingFence.index;
      const braceStart = inside.indexOf('{');
      const braceEnd = inside.lastIndexOf('}');
      if (braceStart !== -1 && braceEnd > braceStart && braceEnd >= rel - 10) {
        try {
          const parsed = JSON.parse(inside.slice(braceStart, braceEnd + 1)) as unknown;
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            return { value: parsed as Record<string, unknown>, error: null };
          }
        } catch {
          // Fall through to invalid JSON error.
        }
      }
      return { value: null, error: 'The phase review JSON block is not valid JSON.' };
    }
  }

  // Not inside any closed fenced block: search only after the last closed fence before `lastKey`
  // so a broken/truncated final block can never fall back to an earlier closed draft block.
  const prevFenceEnd = fences
    .filter((m) => m.index + m[0].length <= lastKey)
    .reduce((max, m) => Math.max(max, m.index + m[0].length), 0);
  const tail = text.slice(prevFenceEnd);
  const relKey = lastKey - prevFenceEnd;
  const endIdx = tail.lastIndexOf('}');
  if (endIdx === -1 || endIdx < relKey) {
    return { value: null, error: 'The phase review JSON block is not valid JSON.' };
  }

  for (let pos = tail.lastIndexOf('{', relKey); pos !== -1; pos = pos > 0 ? tail.lastIndexOf('{', pos - 1) : -1) {
    const slice = tail.slice(pos, endIdx + 1);
    try {
      const parsed = JSON.parse(slice) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const obj = parsed as Record<string, unknown>;
        if ('checks' in obj || 'findings' in obj) {
          return { value: obj, error: null };
        }
      }
    } catch {
      // Keep scanning left within `tail` in case `{` was an inner object before `lastKey`.
    }
  }

  return { value: null, error: 'The phase review JSON block is not valid JSON.' };
}

/**
 * Strictly parses the final JSON block of a phase reviewer's reply.
 * Reuses `parseReviewFindings` from `code-review.ts` and never falls back to an earlier block.
 */
export function parsePhaseReviewReply(
  text: string,
  expectedReviewChecks: ReadonlyArray<Pick<ProjectPlanCheck, 'id' | 'kind'>> | readonly string[],
): ParsedPhaseReview {
  const expectedIds = resolveExpectedReviewIds(expectedReviewChecks);
  const extracted = extractLastJsonCandidate(text);
  if (!extracted.value) {
    const reason = extracted.error ?? 'The phase review JSON block could not be read.';
    return {
      checks: allUnverified(expectedIds, reason),
      findings: [],
      error: reason,
      invalidFindings: 0,
    };
  }

  const obj = extracted.value;
  const errors: string[] = [];

  // Parse findings via `parseReviewFindings` so severity normalization, path cleaning,
  // `OVERBUILDING_PREFIX` capping, and invalid counting match Code review identically.
  let findings: ReviewFinding[] = [];
  let invalidFindings = 0;
  if (!('findings' in obj)) {
    errors.push('The review block has no findings list.');
  } else if (!Array.isArray(obj.findings)) {
    errors.push('The review block findings field is not a list.');
  } else {
    const parsedFindings = parseReviewFindings(JSON.stringify({ findings: obj.findings }));
    findings = parsedFindings.findings;
    invalidFindings = parsedFindings.invalid;
    if (parsedFindings.error) errors.push(parsedFindings.error);
  }

  // Parse check verdicts strictly for every expected `review` check ID.
  let checks: PhaseCheckVerdict[];
  if (!('checks' in obj) || obj.checks === undefined) {
    if (expectedIds.length > 0) {
      const msg = 'The review block has no checks list.';
      errors.push(msg);
      checks = allUnverified(expectedIds, msg);
    } else {
      checks = [];
    }
  } else if (!Array.isArray(obj.checks)) {
    const msg = 'The review block checks field is not a list.';
    errors.push(msg);
    checks = allUnverified(expectedIds, msg);
  } else {
    const byId = new Map<string, Array<Record<string, unknown>>>();
    for (const raw of obj.checks) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
      const entry = raw as Record<string, unknown>;
      const id = typeof entry.id === 'string' ? entry.id.trim() : '';
      if (!id) continue;
      const list = byId.get(id) ?? [];
      list.push(entry);
      byId.set(id, list);
    }

    checks = expectedIds.map((id): PhaseCheckVerdict => {
      const matches = byId.get(id);
      if (!matches || matches.length === 0) {
        return {
          id,
          verdict: 'unverified',
          evidence: 'Reviewer did not report a verdict for this check.',
        };
      }
      if (matches.length > 1) {
        const distinctVerdicts = new Set(
          matches.map((m) => (typeof m.verdict === 'string' ? m.verdict.trim().toLowerCase() : '')),
        );
        if (distinctVerdicts.size > 1) {
          return {
            id,
            verdict: 'unverified',
            evidence: 'Reviewer reported conflicting verdicts for this check.',
          };
        }
      }

      const entry = matches.at(-1)!;
      const rawVerdict = typeof entry.verdict === 'string' ? entry.verdict.trim().toLowerCase() : '';
      const evidence = typeof entry.evidence === 'string' ? entry.evidence.trim() : '';

      if (!VALID_CHECK_VERDICTS.has(rawVerdict)) {
        const rawLabel = entry.verdict === undefined ? '(missing)' : String(entry.verdict);
        return {
          id,
          verdict: 'unverified',
          evidence: evidence
            ? `Unknown reviewer verdict "${rawLabel}": ${evidence}`
            : `Unknown reviewer verdict "${rawLabel}".`,
        };
      }

      if (rawVerdict === 'pass' && !evidence) {
        return {
          id,
          verdict: 'unverified',
          evidence: 'Reviewer marked this check as pass without providing evidence.',
        };
      }

      if (rawVerdict === 'unverified') {
        return {
          id,
          verdict: 'unverified',
          evidence: evidence || 'Reviewer marked this check as unverified without details.',
        };
      }

      if (rawVerdict === 'fail') {
        return {
          id,
          verdict: 'fail',
          evidence: evidence || 'Reviewer marked this check as fail without details.',
        };
      }

      return { id, verdict: 'pass', evidence };
    });
  }

  return {
    checks,
    findings,
    error: errors.length > 0 ? errors.join(' ') : null,
    invalidFindings,
  };
}

// ---- Exact "clean" rule ----

export interface PhaseReviewCleanInput {
  phaseChecks: readonly Pick<ProjectPlanCheck, 'id' | 'kind'>[];
  autoResults: readonly Pick<AutoCheckResult, 'checkId' | 'ok'>[];
  checkVerdicts: readonly Pick<PhaseCheckVerdict, 'id' | 'verdict'>[];
  findings: readonly ReviewFinding[];
  parseError?: string | null;
  invalidFindings?: number;
}

/**
 * True ONLY when:
 * - No parse error or invalid finding entry occurred
 * - Every `auto` check passed (`ok === true`)
 * - Every `review` check has verdict `'pass'` (`'unverified'` is NEVER clean)
 * - Zero `critical` or `major` findings (`isBlockingFinding`) remain
 */
export function isPhaseReviewClean(input: PhaseReviewCleanInput): boolean {
  if (input.parseError) return false;
  if ((input.invalidFindings ?? 0) > 0) return false;
  if (input.findings.some(isBlockingFinding)) return false;

  const autoById = new Map<string, boolean>();
  for (const result of input.autoResults) {
    if (!result.ok) return false;
    autoById.set(result.checkId, result.ok);
  }
  for (const check of input.phaseChecks) {
    if (check.kind === 'auto' && autoById.get(check.id) !== true) {
      return false;
    }
  }

  const verdictById = new Map<string, PhaseCheckVerdict['verdict']>();
  for (const verdict of input.checkVerdicts) {
    if (verdict.verdict !== 'pass') return false;
    verdictById.set(verdict.id, verdict.verdict);
  }
  for (const check of input.phaseChecks) {
    if (check.kind === 'review' && verdictById.get(check.id) !== 'pass') {
      return false;
    }
  }

  return true;
}

// ---- Repeat detector ----

export interface PhaseFailureSnapshot {
  /** Failed check IDs in the current round (failed `auto` checks and `fail` `review` checks). */
  failedCheckIds: readonly string[];
  /** Findings in the current round (non-blocking findings are ignored). */
  findings: readonly ReviewFinding[];
}

export interface PreviousPhaseFailures {
  /** Failed check IDs reported in earlier rounds. */
  failedCheckIds: readonly string[];
  /** Blocking findings reported in earlier rounds. */
  blockingFindings: readonly ReviewFinding[];
}

/**
 * True when there is at least one current failure (failed check or blocking finding)
 * AND every failed check ID and every blocking finding was already reported earlier.
 */
export function isRepeatedPhaseFailure(
  current: PhaseFailureSnapshot,
  previous: PreviousPhaseFailures,
): boolean {
  const currentCheckIds = [...new Set(current.failedCheckIds)];
  const currentBlockers = current.findings.filter(isBlockingFinding);
  if (currentCheckIds.length === 0 && currentBlockers.length === 0) return false;

  const seenChecks = new Set(previous.failedCheckIds);
  const allChecksRepeated = currentCheckIds.every((id) => seenChecks.has(id));
  if (!allChecksRepeated) return false;

  return currentBlockers.every((finding) =>
    previous.blockingFindings.some((prev) => isSameFinding(finding, prev)),
  );
}

// ---- Next-phase gate ----

/**
 * Holds back the next phase when ANY unresolved `blocking` Needs You item exists (`status !== 'passed'`)
 * OR when unresolved waiting items (`waiting`, `later`, `failed`) exceed `threshold` (default 5).
 */
export function evaluateNextPhaseGate(
  items: readonly Pick<NeedsYouItem, 'blocking' | 'status'>[],
  threshold = DEFAULT_NEEDS_YOU_THRESHOLD,
): NextPhaseGate {
  const safeThreshold =
    typeof threshold === 'number' && Number.isFinite(threshold) && threshold >= 0
      ? Math.floor(threshold)
      : DEFAULT_NEEDS_YOU_THRESHOLD;

  let blockingCount = 0;
  let waitingCount = 0;

  for (const item of items) {
    if (item.blocking && item.status !== 'passed') {
      blockingCount++;
    }
    if (item.status === 'waiting' || item.status === 'later' || item.status === 'failed') {
      waitingCount++;
    }
  }

  const reasons: string[] = [];
  if (blockingCount > 0) {
    reasons.push(
      `${blockingCount} blocking "Needs you" ${blockingCount === 1 ? 'item is' : 'items are'} unresolved.`,
    );
  }
  if (waitingCount > safeThreshold) {
    reasons.push(
      `${waitingCount} unresolved "Needs you" ${waitingCount === 1 ? 'item exceeds' : 'items exceed'} the limit of ${safeThreshold}.`,
    );
  }

  return {
    blocked: reasons.length > 0,
    reasons,
    blockingCount,
    waitingCount,
    threshold: safeThreshold,
  };
}
