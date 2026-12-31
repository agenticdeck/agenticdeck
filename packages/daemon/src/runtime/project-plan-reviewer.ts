/**
 * Phase 17b: Cross-agent read-only phase reviewer.
 * - Collects the whole-phase diff (committed + uncommitted tracked/untracked files) and SHA-256 hash.
 * - Selects an available reviewer agent distinct from the phase's author agent(s), or flags a
 *   fresh-chat fallback on the author's agent (kept plan-agnostic so 20b can reuse it).
 * - Runs a read-only turn in a fresh chat (attaching `review.diff` for Antigravity) or resumes
 *   an already-started review turn across a daemon restart.
 * - Parses verdicts + Code review findings strictly and treats missing/broken/failed output as `unverified`.
 */
import crypto from 'node:crypto';
import {
  REVIEW_DIFF_LIMIT,
  REVIEW_LOCAL_DIFF_LIMIT,
  branchDiff,
  buildPhaseReviewPrompt,
  capDiff,
  impactLimit,
  isPhaseReviewClean,
  loadRepoInstructions,
  parsePhaseReviewReply,
  pickReviewerAgent,
  reviewImpact,
  runGit,
  snapshotWorkingTree,
  type AgentEvent,
  type AutoCheckResult,
  type MessageAttachment,
  type PhaseCheckVerdict,
  type PhaseReviewAgentInfo,
  type ProjectPlanPhase,
  type ReviewFinding,
  type ReviewerAgentPreference,
  type SessionBackend,
  type TesterEvidence,
} from '@local-code/core';
import type { LocalCodeDatabase } from '../db/database.js';
import { createAgentChat, type ChatAgent } from './agent-chat.js';
import { isLimitReply, resetFromError, type TurnSettled } from './job-chains.js';

/** Candidate reviewer agents in selection priority order (cloud CLIs before local model). */
export const PHASE_REVIEWER_BACKENDS: readonly SessionBackend[] = [
  'claude-code',
  'antigravity',
  'codex',
  'lmstudio',
];

/** Narrow host interface satisfied by `SessionManager` (avoids import cycles and simplifies tests). */
export interface PhaseReviewerHost {
  isBackendAvailable(backend: SessionBackend): Promise<boolean>;
  subscribe(listener: (event: AgentEvent) => void): () => void;
  onTurnSettled(listener: (s: TurnSettled) => void): () => void;
  startTurn(
    sessionId: string,
    prompt: string,
    overrideModelId?: string,
    attachments?: MessageAttachment[],
    options?: { modelNote?: string; readOnly?: boolean; cwd?: string }
  ): Promise<{ turnId: string }>;
  isRunning?(sessionId: string): boolean;
  readonly isStopping?: boolean;
}

export interface PhaseDiffResult {
  diff: string;
  diffHash: string;
}

export interface ResumePhaseReviewRef {
  sessionId: string;
  turnId: string;
  reviewer: PhaseReviewAgentInfo;
}

export interface RunPhaseReviewerInput {
  db: LocalCodeDatabase;
  host: PhaseReviewerHost;
  workspaceId: string;
  cwd: string;
  planTitle: string;
  phase: Pick<ProjectPlanPhase, 'id' | 'title' | 'goal' | 'scope' | 'checks' | 'text'>;
  baseSha?: string | null;
  /** Optional pre-collected whole-phase diff; when omitted, `collectPhaseDiff(cwd, baseSha)` is called. */
  diff?: string;
  diffHash?: string;
  autoResults?: readonly AutoCheckResult[];
  tester?: TesterEvidence | null;
  authorBackends: readonly SessionBackend[];
  preferredReviewer?: ReviewerAgentPreference | SessionBackend | null;
  round?: number;
  note?: string | null;
  /** Resume an already-started review turn after a daemon restart (never starts a duplicate turn). */
  resume?: ResumePhaseReviewRef | null;
  /** Called right after the review chat and read-only turn start so the caller can persist IDs. */
  onStarted?: (started: {
    sessionId: string;
    turnId: string;
    reviewer: PhaseReviewAgentInfo;
    diffHash: string;
  }) => void;
  signal?: AbortSignal;
}

export interface PhaseReviewerOutcome {
  reviewer: PhaseReviewAgentInfo | null;
  reviewSessionId: string | null;
  reviewTurnId: string | null;
  checks: PhaseCheckVerdict[];
  findings: ReviewFinding[];
  parseError: string | null;
  invalidFindings: number;
  clean: boolean;
  diffHash: string;
  /** True when stopped early by daemon shutdown, abort signal, or cancelled turn. */
  interrupted: boolean;
  reply: string | null;
}

type TurnEnd = { status: 'completed' | 'aborted' | 'max_steps' } | { error: string };

function sha256(text: string): string {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

function replyOf(db: LocalCodeDatabase, sessionId: string, turnId: string): string {
  return db
    .listMessages(sessionId, true)
    .filter((m) => m.turnId === turnId && m.role === 'assistant')
    .map((m) => m.content)
    .join('\n\n');
}

function isUsageNotice(reply: string): boolean {
  return (
    !reply.includes('"findings"') &&
    !reply.includes('"checks"') &&
    isLimitReply(reply) &&
    (resetFromError(reply) !== null || /you.ve hit your|(usage )?limit reached/i.test(reply))
  );
}

function reviewChecksOf(phase: Pick<ProjectPlanPhase, 'checks'>) {
  return phase.checks.filter((c) => c.kind === 'review');
}

function unverifiedOutcome(
  input: Pick<RunPhaseReviewerInput, 'phase'>,
  reason: string,
  extra: {
    reviewer?: PhaseReviewAgentInfo | null;
    reviewSessionId?: string | null;
    reviewTurnId?: string | null;
    diffHash?: string;
    interrupted?: boolean;
    reply?: string | null;
  } = {}
): PhaseReviewerOutcome {
  return {
    reviewer: extra.reviewer ?? null,
    reviewSessionId: extra.reviewSessionId ?? null,
    reviewTurnId: extra.reviewTurnId ?? null,
    checks: reviewChecksOf(input.phase).map((c) => ({
      id: c.id,
      verdict: 'unverified',
      evidence: reason,
    })),
    findings: [],
    parseError: reason,
    invalidFindings: 0,
    clean: false,
    diffHash: extra.diffHash ?? sha256(''),
    interrupted: extra.interrupted ?? false,
    reply: extra.reply ?? null,
  };
}

/**
 * Collects the whole-phase unified diff from `baseSha` to the current working tree
 * (including uncommitted tracked and untracked files). Falls back to `branchDiff`
 * when `baseSha` is absent or unreachable in `cwd`.
 */
export async function collectPhaseDiff(cwd: string, baseSha?: string | null): Promise<PhaseDiffResult> {
  const trimmed = baseSha?.trim();
  if (trimmed && !trimmed.startsWith('-')) {
    const valid = await runGit(['rev-parse', '--verify', '--quiet', `${trimmed}^{commit}`], { cwd }).then(
      (res) => res.stdout.trim() || null,
      () => null
    );
    if (valid) {
      const treeSha = await snapshotWorkingTree(cwd);
      const { stdout } = await runGit(['diff', '--no-color', '--no-ext-diff', valid, treeSha], { cwd });
      return { diff: stdout, diffHash: sha256(stdout) };
    }
  }
  const { diff } = await branchDiff(cwd, {});
  return { diff, diffHash: sha256(diff) };
}

/**
 * Selects an available read-only reviewer agent distinct from `authorBackends`,
 * or falls back to a fresh chat on an available author agent with `sameAgentFallback: true`.
 * Kept plan-agnostic so 20b chain reviews can reuse it directly.
 */
export async function selectPhaseReviewer(
  host: Pick<PhaseReviewerHost, 'isBackendAvailable'>,
  authorBackends: readonly SessionBackend[],
  preferred?: ReviewerAgentPreference | SessionBackend | null
): Promise<PhaseReviewAgentInfo | null> {
  const checks = await Promise.all(
    PHASE_REVIEWER_BACKENDS.map(async (backend) => ({
      backend,
      available: await host.isBackendAvailable(backend).catch(() => false),
    }))
  );
  const availableBackends = checks.filter((c) => c.available).map((c) => c.backend);
  return pickReviewerAgent({
    authorBackends,
    availableBackends,
    preferred,
  });
}

function finalizeReply(
  input: RunPhaseReviewerInput,
  reviewer: PhaseReviewAgentInfo,
  reviewSessionId: string,
  reviewTurnId: string,
  diffHash: string,
  reply: string
): PhaseReviewerOutcome {
  if (!reply.trim()) {
    return unverifiedOutcome(input, 'The reviewer returned an empty reply.', {
      reviewer,
      reviewSessionId,
      reviewTurnId,
      diffHash,
      reply,
    });
  }
  if (isUsageNotice(reply)) {
    return unverifiedOutcome(input, `Reviewer hit a usage limit: ${reply.trim()}`, {
      reviewer,
      reviewSessionId,
      reviewTurnId,
      diffHash,
      reply,
    });
  }

  const parsed = parsePhaseReviewReply(reply, reviewChecksOf(input.phase));
  const clean = isPhaseReviewClean({
    phaseChecks: input.phase.checks,
    autoResults: input.autoResults ?? [],
    checkVerdicts: parsed.checks,
    findings: parsed.findings,
    parseError: parsed.error,
    invalidFindings: parsed.invalidFindings,
  });

  return {
    reviewer,
    reviewSessionId,
    reviewTurnId,
    checks: parsed.checks,
    findings: parsed.findings,
    parseError: parsed.error,
    invalidFindings: parsed.invalidFindings,
    clean,
    diffHash,
    interrupted: false,
    reply,
  };
}

interface TurnTracker {
  attach(sessionId: string): void;
  wait(turnId: string, signal?: AbortSignal): Promise<{ end: TurnEnd | null; push: TurnSettled['push']; interrupted: boolean }>;
  dispose(): void;
}

function createTurnTracker(host: PhaseReviewerHost): TurnTracker {
  let trackedSessionId: string | null = null;
  let unsubEvents: (() => void) | null = null;
  let unsubSettled: (() => void) | null = null;
  let wake: (() => void) | null = null;
  const ends = new Map<string, TurnEnd>();
  const settled = new Map<string, TurnSettled['push']>();

  const attach = (sessionId: string) => {
    trackedSessionId = sessionId;
    unsubEvents = host.subscribe((event) => {
      if (event.sessionId !== trackedSessionId) return;
      if (event.type !== 'turn_complete' && event.type !== 'turn_error') return;
      ends.set(event.turnId, event.type === 'turn_error' ? { error: event.error } : { status: event.status });
    });
    unsubSettled = host.onTurnSettled((s) => {
      if (s.sessionId !== trackedSessionId) return;
      settled.set(s.turnId, s.push);
      wake?.();
    });
  };

  const wait = async (turnId: string, signal?: AbortSignal) => {
    const onAbort = () => wake?.();
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      while (!settled.has(turnId) && !signal?.aborted && !host.isStopping) {
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      }
    } finally {
      wake = null;
      signal?.removeEventListener('abort', onAbort);
    }
    const interrupted = Boolean(signal?.aborted || host.isStopping) && !settled.has(turnId);
    return {
      end: ends.get(turnId) ?? null,
      push: settled.get(turnId) ?? null,
      interrupted,
    };
  };

  const dispose = () => {
    wake?.();
    unsubEvents?.();
    unsubSettled?.();
    unsubEvents = null;
    unsubSettled = null;
  };

  return { attach, wait, dispose };
}

function outcomeFromWaitResult(
  input: RunPhaseReviewerInput,
  reviewer: PhaseReviewAgentInfo,
  sessionId: string,
  turnId: string,
  diffHash: string,
  result: { end: TurnEnd | null; push: TurnSettled['push']; interrupted: boolean }
): PhaseReviewerOutcome {
  if (result.interrupted) {
    return unverifiedOutcome(input, 'The review turn was interrupted before finishing.', {
      reviewer,
      reviewSessionId: sessionId,
      reviewTurnId: turnId,
      diffHash,
      interrupted: true,
    });
  }
  if (!result.end) {
    return unverifiedOutcome(input, 'The review turn ended without a result.', {
      reviewer,
      reviewSessionId: sessionId,
      reviewTurnId: turnId,
      diffHash,
    });
  }
  if ('error' in result.end) {
    return unverifiedOutcome(input, `Review turn failed: ${result.end.error}`, {
      reviewer,
      reviewSessionId: sessionId,
      reviewTurnId: turnId,
      diffHash,
    });
  }
  if (result.end.status === 'aborted') {
    return unverifiedOutcome(input, 'The review turn was stopped before finishing.', {
      reviewer,
      reviewSessionId: sessionId,
      reviewTurnId: turnId,
      diffHash,
      interrupted: true,
    });
  }
  if (result.end.status === 'max_steps') {
    return unverifiedOutcome(input, 'The reviewer reached its step limit before finishing.', {
      reviewer,
      reviewSessionId: sessionId,
      reviewTurnId: turnId,
      diffHash,
    });
  }
  if (result.push?.status === 'error') {
    return unverifiedOutcome(input, `Review turn error: ${result.push.message}`, {
      reviewer,
      reviewSessionId: sessionId,
      reviewTurnId: turnId,
      diffHash,
    });
  }
  const reply = replyOf(input.db, sessionId, turnId);
  return finalizeReply(input, reviewer, sessionId, turnId, diffHash, reply);
}

/**
 * Runs (or resumes after restart) one read-only phase review turn in a fresh chat.
 * Never throws on reviewer errors, empty/broken replies, or unavailable agents; instead
 * returns every `review` check marked `unverified` with the exact reason and `clean: false`.
 */
export async function runPhaseReviewer(input: RunPhaseReviewerInput): Promise<PhaseReviewerOutcome> {
  let diff: string;
  let diffHash: string;
  if (input.diff !== undefined) {
    diff = input.diff;
    diffHash = input.diffHash ?? sha256(diff);
  } else {
    try {
      const collected = await collectPhaseDiff(input.cwd, input.baseSha);
      diff = collected.diff;
      diffHash = collected.diffHash;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return unverifiedOutcome(input, `Could not collect the phase diff: ${msg}`, {
        reviewer: input.resume?.reviewer ?? null,
        reviewSessionId: input.resume?.sessionId ?? null,
        reviewTurnId: input.resume?.turnId ?? null,
      });
    }
  }

  // Resume path: inspect an already-started review turn after a daemon restart.
  if (input.resume) {
    const { sessionId, turnId, reviewer } = input.resume;
    if (!input.db.getSession(sessionId)) {
      return unverifiedOutcome(input, 'The review chat was deleted before the review finished.', {
        reviewer,
        reviewSessionId: sessionId,
        reviewTurnId: turnId,
        diffHash,
        interrupted: true,
      });
    }

    if (input.host.isRunning?.(sessionId)) {
      const tracker = createTurnTracker(input.host);
      tracker.attach(sessionId);
      try {
        const result = await tracker.wait(turnId, input.signal);
        return outcomeFromWaitResult(input, reviewer, sessionId, turnId, diffHash, result);
      } finally {
        tracker.dispose();
      }
    }

    const failure = input.db.listTurnFailures(sessionId).find((f) => f.turnId === turnId);
    if (failure) {
      return unverifiedOutcome(input, `Review turn failed: ${failure.error}`, {
        reviewer,
        reviewSessionId: sessionId,
        reviewTurnId: turnId,
        diffHash,
      });
    }
    const storedReply = replyOf(input.db, sessionId, turnId);
    if (!storedReply.trim()) {
      return unverifiedOutcome(input, 'The review turn was interrupted before producing a reply.', {
        reviewer,
        reviewSessionId: sessionId,
        reviewTurnId: turnId,
        diffHash,
        interrupted: true,
      });
    }
    return finalizeReply(input, reviewer, sessionId, turnId, diffHash, storedReply);
  }

  const reviewer = await selectPhaseReviewer(input.host, input.authorBackends, input.preferredReviewer);
  if (!reviewer) {
    return unverifiedOutcome(input, 'No agent is available to run the phase review.', { diffHash });
  }

  const roundSuffix = input.round && input.round > 1 ? ` (round ${input.round})` : '';
  const chatTitle = `Phase review${roundSuffix}: ${input.planTitle} · ${input.phase.id}`;
  const session = createAgentChat(
    input.db,
    input.workspaceId,
    {
      backend: reviewer.backend,
      model: reviewer.model ?? null,
      effort: (reviewer.effort as ChatAgent['effort']) ?? null,
    },
    chatTitle,
    'ask'
  );

  const capped = capDiff(diff, reviewer.backend === 'lmstudio' ? REVIEW_LOCAL_DIFF_LIMIT : REVIEW_DIFF_LIMIT);
  // `agy` takes the prompt as a command-line argument, too short for a diff.
  const attachDiff = reviewer.backend === 'antigravity';
  const attachments: MessageAttachment[] = attachDiff
    ? [
        {
          id: `att_${crypto.randomUUID().slice(0, 8)}`,
          name: 'review.diff',
          mimeType: 'text/plain',
          size: Buffer.byteLength(capped),
          kind: 'file',
          data: Buffer.from(capped).toString('base64'),
        },
      ]
    : [];

  const tracker = createTurnTracker(input.host);
  tracker.attach(session.id);

  let turnId: string;
  try {
    const rules = await loadRepoInstructions(input.cwd).catch(() => null);
    const impact = await reviewImpact(input.cwd, diff, impactLimit(reviewer.backend)).catch(() => null);
    const modelNote = buildPhaseReviewPrompt({
      planTitle: input.planTitle,
      phase: input.phase,
      diff: capped,
      autoResults: input.autoResults,
      tester: input.tester ?? null,
      rules,
      impact,
      diffAttached: attachDiff,
      note: input.note ?? null,
    });
    const visiblePrompt = `Phase review${roundSuffix}: ${input.planTitle} · ${input.phase.id} — ${input.phase.title}`;
    const started = await input.host.startTurn(session.id, visiblePrompt, undefined, attachments, {
      readOnly: true,
      cwd: input.cwd,
      modelNote,
    });
    turnId = started.turnId;
  } catch (err) {
    tracker.dispose();
    input.db.deleteSession(session.id);
    const msg = err instanceof Error ? err.message : String(err);
    return unverifiedOutcome(input, `Failed to start phase review turn: ${msg}`, {
      reviewer,
      diffHash,
    });
  }

  input.onStarted?.({ sessionId: session.id, turnId, reviewer, diffHash });

  try {
    const result = await tracker.wait(turnId, input.signal);
    return outcomeFromWaitResult(input, reviewer, session.id, turnId, diffHash, result);
  } finally {
    tracker.dispose();
  }
}
