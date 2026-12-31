/**
 * Phase 18c: Between-phases plan update proposals.
 *
 * Opens a strictly read-only chat turn after a phase finishes, validates any suggested
 * plan edits with `validatePlanUpdateProposal` so finished (`done` / `skipped`) and
 * already-started phases can NEVER be altered, persists valid diffs as `'pending'`
 * without touching the plan file, and re-validates under the folder's git lock before
 * writing and committing on explicit user acceptance.
 */
import crypto from 'node:crypto';
import {
  validatePlanUpdateProposal,
  type AgentEvent,
  type GitService,
  type MessageAttachment,
  type PhaseReviewRun,
  type PlanGitResult,
  type ProjectPlanFile,
  type ProjectPlanUpdateProposal,
  type StoredMessage,
  type TurnFileRegistry,
} from '@local-code/core';
import type { LocalCodeDatabase } from '../db/database.js';
import { createAgentChat, type ChatAgent } from './agent-chat.js';
import type { JobChain, TurnSettled } from './job-chains.js';
import {
  commitPlan,
  MAX_PLAN_BYTES,
  planPath,
  ProjectPlanError,
  readPlan,
  staleError,
  writePlan,
} from './project-plan-files.js';
import {
  extractPlanBlock,
  NO_PLAN_CHANGES_SENTINEL,
  planUpdateProposalNote,
  planUpdateProposalPrompt,
} from './project-plan-prompts.js';
import { buildPhaseReport } from './project-plan-report.js';

export interface ProjectPlanUpdateHost {
  readonly git: GitService;
  readonly credentials: { getGitHubToken(): Promise<string | null> };
  readonly turnFiles: Pick<TurnFileRegistry, 'inFolder'>;
  readonly chains: { list(workspaceId?: string): JobChain[] };
  withGitLock<T>(key: string, fn: () => Promise<T>): Promise<T>;
  isRunning(sessionId: string): boolean;
  abortTurn?(sessionId: string): boolean;
  subscribe(listener: (event: AgentEvent) => void): () => void;
  onTurnSettled(listener: (s: TurnSettled) => void): () => void;
  startTurn(
    sessionId: string,
    prompt: string,
    overrideModelId?: string,
    attachments?: MessageAttachment[],
    options?: { modelNote?: string; readOnly?: boolean; cwd?: string }
  ): Promise<{ turnId: string; userMessage?: StoredMessage }>;
  readonly isStopping?: boolean;
}

export interface ProposeUpdatesInput {
  afterPhaseId: string;
  agent: ChatAgent;
  runId?: string | null;
  planFile?: ProjectPlanFile;
  review?: PhaseReviewRun | null;
  signal?: AbortSignal;
}

export interface ProposeUpdatesResult {
  proposal: ProjectPlanUpdateProposal | null;
  hasChanges: boolean;
  rejectionReason?: string;
}

export interface ProjectPlanUpdateServiceOptions {
  onChanged?: (workspaceId: string, slug: string) => void;
  now?: () => number;
}

type TurnEnd = { status: 'completed' | 'aborted' | 'max_steps' } | { error: string };

const NO_CHANGES_RE = new RegExp(`\\b${NO_PLAN_CHANGES_SENTINEL.replace(/\s+/g, '\\s+')}\\b`, 'i');

function oneLine(text: string, limit = 100): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, limit);
}

function normalizeProposedContent(raw: string, referenceContent: string): string {
  const normalized = `${raw.replace(/\r\n?/g, '\n').trim()}\n`;
  if (Buffer.byteLength(normalized) > MAX_PLAN_BYTES) {
    throw new ProjectPlanError('The proposed plan is too large.', 409);
  }
  return referenceContent.includes('\r\n') ? normalized.replace(/\n/g, '\r\n') : normalized;
}

function extractProposalSummary(reply: string, afterPhaseId: string, changedPhaseIds: readonly string[]): string {
  const lines = reply.replace(/\r\n?/g, '\n').split('\n');
  for (const line of lines) {
    if (/^\s*(`{3,}|~{3,})/.test(line)) break;
    const cleaned = line.replace(/^[-*#>\s]+/, '').trim();
    if (cleaned.length > 0) return oneLine(cleaned, 200);
  }
  if (changedPhaseIds.length > 0) {
    return `Proposed updates to ${changedPhaseIds.join(', ')} after ${afterPhaseId}.`;
  }
  return `Proposed plan updates after ${afterPhaseId}.`;
}

function createTurnWaiter(host: ProjectPlanUpdateHost) {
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

  const wait = async (
    turnId: string,
    signal?: AbortSignal
  ): Promise<{ end: TurnEnd | null; push: TurnSettled['push']; interrupted: boolean }> => {
    const onAbort = () => wake?.();
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      while (!settled.has(turnId) && !signal?.aborted && !host.isStopping) {
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
        wake = null;
      }
      if (!settled.has(turnId)) {
        return { end: ends.get(turnId) ?? null, push: null, interrupted: true };
      }
      return {
        end: ends.get(turnId) ?? null,
        push: settled.get(turnId) ?? null,
        interrupted: false,
      };
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
  };

  const dispose = () => {
    unsubEvents?.();
    unsubSettled?.();
    unsubEvents = null;
    unsubSettled = null;
    wake?.();
    wake = null;
  };

  return { attach, wait, dispose };
}

export class ProjectPlanUpdateService {
  private readonly proposalNotes = new Map<string, string>();
  private readonly activeControllers = new Set<AbortController>();
  private readonly now: () => number;
  private disposed = false;

  constructor(
    private readonly db: LocalCodeDatabase,
    private readonly host: ProjectPlanUpdateHost,
    private readonly options: ProjectPlanUpdateServiceOptions = {}
  ) {
    this.now = options.now ?? (() => Date.now());
  }

  /** Aborts any in-flight proposal wait cleanly on daemon shutdown. */
  dispose(): void {
    this.disposed = true;
    for (const ac of this.activeControllers) {
      ac.abort();
    }
    this.activeControllers.clear();
  }

  /** Read-only turn rule for any chat opened to propose plan updates. */
  turnRules(sessionId: string): { readOnly: boolean; note: string } | null {
    const note = this.proposalNotes.get(sessionId);
    return note ? { readOnly: true, note } : null;
  }

  /**
   * Computes all phase IDs that must remain strictly immutable (finished phases,
   * `afterPhaseId`, and any phase with a review, non-cancelled chain, or running job-list chat).
   */
  startedPhaseIds(
    workspaceId: string,
    slug: string,
    planFile: ProjectPlanFile,
    afterPhaseId?: string | null
  ): string[] {
    const started = new Set<string>();
    const phaseIds = new Set(planFile.plan.phases.map((p) => p.id));

    for (const phase of planFile.plan.phases) {
      if (phase.status.state !== 'open') {
        started.add(phase.id);
      }
    }
    if (afterPhaseId && phaseIds.has(afterPhaseId)) {
      started.add(afterPhaseId);
    }
    for (const chain of this.host.chains.list(workspaceId)) {
      if (chain.status === 'cancelled') continue;
      if (chain.planLink?.slug === slug && phaseIds.has(chain.planLink.phaseId)) {
        started.add(chain.planLink.phaseId);
      }
    }
    for (const review of this.db.listProjectPlanReviews({ workspaceId, slug })) {
      if (phaseIds.has(review.phaseId)) {
        started.add(review.phaseId);
      }
    }
    for (const chat of this.db.listProjectPlanChats(workspaceId)) {
      if (chat.kind === 'jobs' && chat.slug === slug && chat.phaseId && phaseIds.has(chat.phaseId)) {
        if (this.host.isRunning(chat.sessionId)) {
          started.add(chat.phaseId);
        }
      }
    }
    return [...started];
  }

  /**
   * Runs a strictly read-only agent turn after `afterPhaseId` to propose edits to unstarted
   * phases only. Never writes to the plan file; persists either a `'pending'` diff proposal
   * or an `'invalid'` proposal (when the agent attempted to alter immutable phases or replied
   * with an invalid plan). Returns `{ proposal: null, hasChanges: false }` when no edits are needed.
   */
  async proposeUpdates(
    workspaceId: string,
    slug: string,
    input: ProposeUpdatesInput
  ): Promise<ProposeUpdatesResult> {
    const workspace = this.db.getWorkspace(workspaceId);
    if (!workspace) throw new ProjectPlanError('Workspace not found.', 404);

    const file = input.planFile ?? readPlan(workspace.path, slug);
    if (!file) throw new ProjectPlanError('Plan not found.', 404);
    if (file.plan.errors.length > 0) {
      const first = file.plan.errors[0]!;
      throw new ProjectPlanError(
        `Fix the plan file first: line ${first.line}: ${first.message}`,
        409
      );
    }

    const afterPhase = file.plan.phases.find((p) => p.id === input.afterPhaseId);
    if (!afterPhase) {
      throw new ProjectPlanError(`The plan has no phase ${input.afterPhaseId}.`, 404);
    }

    const startedIds = this.startedPhaseIds(workspaceId, slug, file, input.afterPhaseId);
    const startedSet = new Set(startedIds);
    const editableOpen = file.plan.phases.filter(
      (p) => p.status.state === 'open' && !startedSet.has(p.id)
    );
    if (editableOpen.length === 0) {
      return { proposal: null, hasChanges: false };
    }

    const context = await this.buildPhaseContext(workspaceId, slug, input.afterPhaseId, input.review);
    const planTitle = oneLine(file.plan.title || slug);
    const modelNote = planUpdateProposalNote({
      slug,
      planFile: file,
      afterPhaseId: input.afterPhaseId,
      startedPhaseIds: startedIds,
      changedSummary: context.changedSummary,
      openFindingsSummary: context.openFindingsSummary,
      unverifiedSummary: context.unverifiedSummary,
    });
    const visiblePrompt = planUpdateProposalPrompt(planTitle, input.afterPhaseId);

    const session = createAgentChat(
      this.db,
      workspaceId,
      input.agent,
      `Plan update check: ${planTitle} · after ${input.afterPhaseId}`,
      'ask'
    );
    this.proposalNotes.set(session.id, modelNote);

    const ac = new AbortController();
    this.activeControllers.add(ac);
    const onExternalAbort = () => ac.abort();
    input.signal?.addEventListener('abort', onExternalAbort, { once: true });

    const waiter = createTurnWaiter(this.host);
    waiter.attach(session.id);

    let turnId: string;
    try {
      const started = await this.host.startTurn(session.id, visiblePrompt, undefined, [], {
        readOnly: true,
        cwd: workspace.path,
        modelNote,
      });
      turnId = started.turnId;
    } catch (err) {
      waiter.dispose();
      input.signal?.removeEventListener('abort', onExternalAbort);
      this.activeControllers.delete(ac);
      this.proposalNotes.delete(session.id);
      this.db.deleteSession(session.id);
      throw err;
    }

    let waitResult: { end: TurnEnd | null; push: TurnSettled['push']; interrupted: boolean };
    try {
      waitResult = await waiter.wait(turnId, ac.signal);
    } finally {
      waiter.dispose();
      input.signal?.removeEventListener('abort', onExternalAbort);
      this.activeControllers.delete(ac);
    }

    if (waitResult.interrupted || this.disposed || this.host.isStopping) {
      this.host.abortTurn?.(session.id);
      throw new ProjectPlanError('Plan update proposal turn was interrupted.', 409);
    }
    if (waitResult.end && 'error' in waitResult.end) {
      throw new ProjectPlanError(`Plan update proposal turn failed: ${waitResult.end.error}`, 409);
    }
    if (waitResult.end && waitResult.end.status !== 'completed') {
      throw new ProjectPlanError(
        `Plan update proposal turn did not complete (${waitResult.end.status}).`,
        409
      );
    }

    const failure = this.db.listTurnFailures(session.id).find((f) => f.turnId === turnId);
    if (failure) {
      throw new ProjectPlanError(
        `Plan update proposal turn failed: ${failure.error || failure.details?.reason || 'unknown error'}`,
        409
      );
    }

    const reply = this.db
      .listMessages(session.id, true)
      .filter((m) => m.role === 'assistant' && m.turnId === turnId)
      .map((m) => m.content.trim())
      .filter(Boolean)
      .join('\n\n');

    if (!reply) {
      throw new ProjectPlanError('Plan update proposal turn produced no assistant reply.', 409);
    }

    const proposedRaw = extractPlanBlock(reply);
    if (!proposedRaw) {
      if (NO_CHANGES_RE.test(reply)) {
        return { proposal: null, hasChanges: false };
      }
      const now = this.now();
      const reason = `Agent reply contained neither "${NO_PLAN_CHANGES_SENTINEL}" nor a valid fenced markdown plan block.`;
      const invalidProposal: ProjectPlanUpdateProposal = {
        id: `pprop_${crypto.randomUUID().slice(0, 12)}`,
        workspaceId,
        slug,
        afterPhaseId: input.afterPhaseId,
        runId: input.runId ?? null,
        sessionId: session.id,
        status: 'invalid',
        summary: `Rejected invalid plan update after ${input.afterPhaseId}.`,
        baseRevision: file.revision,
        proposedContent: '',
        diff: '',
        changedPhaseIds: [],
        error: reason,
        createdAt: now,
        updatedAt: now,
        decidedAt: now,
      };
      this.db.saveProjectPlanProposal(invalidProposal);
      this.notifyChanged(workspaceId, slug);
      return { proposal: invalidProposal, hasChanges: false, rejectionReason: reason };
    }

    const normalizedProposed = normalizeProposedContent(proposedRaw, file.content);
    const validation = validatePlanUpdateProposal(file.content, normalizedProposed, {
      planPath: planPath(slug),
      startedPhaseIds: startedIds,
    });

    const now = this.now();
    if (!validation.ok) {
      const invalidProposal: ProjectPlanUpdateProposal = {
        id: `pprop_${crypto.randomUUID().slice(0, 12)}`,
        workspaceId,
        slug,
        afterPhaseId: input.afterPhaseId,
        runId: input.runId ?? null,
        sessionId: session.id,
        status: 'invalid',
        summary: `Rejected plan update after ${input.afterPhaseId}.`,
        baseRevision: file.revision,
        proposedContent: normalizedProposed,
        diff: '',
        changedPhaseIds: [],
        error: validation.reason,
        createdAt: now,
        updatedAt: now,
        decidedAt: now,
      };
      this.db.saveProjectPlanProposal(invalidProposal);
      this.notifyChanged(workspaceId, slug);
      return { proposal: invalidProposal, hasChanges: false, rejectionReason: validation.reason };
    }

    if (!validation.hasChanges) {
      return { proposal: null, hasChanges: false };
    }

    const proposal: ProjectPlanUpdateProposal = {
      id: `pprop_${crypto.randomUUID().slice(0, 12)}`,
      workspaceId,
      slug,
      afterPhaseId: input.afterPhaseId,
      runId: input.runId ?? null,
      sessionId: session.id,
      status: 'pending',
      summary: extractProposalSummary(reply, input.afterPhaseId, validation.changedPhaseIds),
      baseRevision: file.revision,
      proposedContent: validation.proposedContent,
      diff: validation.diff,
      changedPhaseIds: validation.changedPhaseIds,
      error: null,
      createdAt: now,
      updatedAt: now,
      decidedAt: null,
    };
    this.db.saveProjectPlanProposal(proposal);
    this.notifyChanged(workspaceId, slug);
    return { proposal, hasChanges: true };
  }

  /**
   * Explicitly accepts a `'pending'` plan update proposal under the folder's git lock.
   * Re-checks revision (409 `stale` on mismatch) and re-runs `validatePlanUpdateProposal`
   * against the live plan file before writing and committing, guaranteeing finished or
   * started phases can never be modified even if the file changed since proposal time.
   */
  async acceptProposal(
    workspaceId: string,
    slug: string,
    proposalId: string,
    revision: string
  ): Promise<{ proposal: ProjectPlanUpdateProposal; git: PlanGitResult }> {
    const workspace = this.db.getWorkspace(workspaceId);
    if (!workspace) throw new ProjectPlanError('Workspace not found.', 404);

    const existing = this.db.getProjectPlanProposal(proposalId);
    if (!existing || existing.workspaceId !== workspaceId || existing.slug !== slug) {
      throw new ProjectPlanError('Plan update proposal not found.', 404);
    }
    if (existing.status === 'invalid') {
      throw new ProjectPlanError(
        existing.error || 'Cannot accept an invalid plan update proposal.',
        409
      );
    }
    if (existing.status !== 'pending') {
      throw new ProjectPlanError(`Plan update proposal is already ${existing.status}.`, 409);
    }

    const token = workspace.autoPush
      ? await this.host.credentials.getGitHubToken().catch(() => null)
      : null;

    const result = await this.host.withGitLock(workspace.path, async () => {
      const proposal = this.db.getProjectPlanProposal(proposalId);
      if (!proposal || proposal.workspaceId !== workspaceId || proposal.slug !== slug) {
        throw new ProjectPlanError('Plan update proposal not found.', 404);
      }
      if (proposal.status === 'invalid') {
        throw new ProjectPlanError(
          proposal.error || 'Cannot accept an invalid plan update proposal.',
          409
        );
      }
      if (proposal.status !== 'pending') {
        throw new ProjectPlanError(`Plan update proposal is already ${proposal.status}.`, 409);
      }

      const liveFile = readPlan(workspace.path, slug);
      if (!liveFile) throw new ProjectPlanError('Plan not found.', 404);
      if (liveFile.revision !== revision) throw staleError();

      const startedIds = this.startedPhaseIds(workspaceId, slug, liveFile, proposal.afterPhaseId);
      const candidateContent = normalizeProposedContent(proposal.proposedContent, liveFile.content);
      const validation = validatePlanUpdateProposal(liveFile.content, candidateContent, {
        planPath: planPath(slug),
        startedPhaseIds: startedIds,
      });

      const now = this.now();
      if (!validation.ok) {
        const invalidated: ProjectPlanUpdateProposal = {
          ...proposal,
          status: 'invalid',
          error: validation.reason,
          updatedAt: now,
          decidedAt: now,
        };
        this.db.saveProjectPlanProposal(invalidated);
        this.notifyChanged(workspaceId, slug);
        throw new ProjectPlanError(validation.reason, 409);
      }

      let git: PlanGitResult;
      if (validation.hasChanges) {
        const written = writePlan(workspace.path, slug, validation.proposedContent);
        const turns = this.host.turnFiles.inFolder(workspace.path);
        git = await commitPlan(
          this.host.git,
          workspace,
          slug,
          `Apply plan update after ${proposal.afterPhaseId} in "${oneLine(written.plan.title || slug)}"`,
          { token, turns }
        );
      } else {
        git = { committed: false, pushed: false, message: 'No changes to apply.' };
      }

      const accepted: ProjectPlanUpdateProposal = {
        ...proposal,
        status: 'accepted',
        updatedAt: now,
        decidedAt: now,
      };
      this.db.saveProjectPlanProposal(accepted);
      return { proposal: accepted, git };
    });

    this.notifyChanged(workspaceId, slug);
    return result;
  }

  /** Rejects (dismisses) a `'pending'` or `'invalid'` proposal without touching the plan file. */
  rejectProposal(
    workspaceId: string,
    slug: string,
    proposalId: string
  ): ProjectPlanUpdateProposal {
    const workspace = this.db.getWorkspace(workspaceId);
    if (!workspace) throw new ProjectPlanError('Workspace not found.', 404);

    const existing = this.db.getProjectPlanProposal(proposalId);
    if (!existing || existing.workspaceId !== workspaceId || existing.slug !== slug) {
      throw new ProjectPlanError('Plan update proposal not found.', 404);
    }
    if (existing.status !== 'pending' && existing.status !== 'invalid') {
      throw new ProjectPlanError(`Plan update proposal is already ${existing.status}.`, 409);
    }

    const now = this.now();
    const rejected: ProjectPlanUpdateProposal = {
      ...existing,
      status: 'rejected',
      updatedAt: now,
      decidedAt: now,
    };
    this.db.saveProjectPlanProposal(rejected);
    this.notifyChanged(workspaceId, slug);
    return rejected;
  }

  private async buildPhaseContext(
    workspaceId: string,
    slug: string,
    afterPhaseId: string,
    review?: PhaseReviewRun | null
  ): Promise<{
    changedSummary: string | null;
    openFindingsSummary: string | null;
    unverifiedSummary: string | null;
  }> {
    try {
      const report = await buildPhaseReport({
        db: this.db,
        workspaceId,
        slug,
        phaseId: afterPhaseId,
        chains: this.host.chains.list(workspaceId),
        isRunning: (sessionId) => this.host.isRunning(sessionId),
      });

      const changedParts: string[] = [];
      if (report.commits.length > 0) {
        const subjects = report.commits
          .slice(0, 8)
          .map((c) => `- ${c.shortSha} ${c.subject}`)
          .join('\n');
        changedParts.push(`Commits (${report.commits.length}):\n${subjects}`);
      }
      if (report.diffStat) {
        changedParts.push(`Diff stat:\n${report.diffStat}`);
      } else if (report.files.length > 0) {
        changedParts.push(
          `Files (${report.files.length}): ${report.files
            .slice(0, 12)
            .map((f) => f.path)
            .join(', ')}`
        );
      }

      const openFindings = report.openFindings;
      const openFindingsSummary =
        openFindings.length > 0
          ? openFindings
              .slice(0, 10)
              .map((f) => `- [${f.severity}] ${f.file}${f.line ? `:${f.line}` : ''}: ${f.summary}`)
              .join('\n')
          : null;

      const unverifiedSummary =
        report.unverifiedChecks.length > 0
          ? report.unverifiedChecks
              .slice(0, 10)
              .map((c) => `- ${c.id} [${c.kind}]: ${c.text} (${c.evidence})`)
              .join('\n')
          : null;

      return {
        changedSummary: changedParts.length > 0 ? changedParts.join('\n\n') : null,
        openFindingsSummary,
        unverifiedSummary,
      };
    } catch {
      // Fallback to review data if report generation fails (e.g. non-git folder).
      const latestRound = review?.rounds.at(-1);
      const openFindingsSummary =
        latestRound && latestRound.findings.length > 0
          ? latestRound.findings
              .slice(0, 10)
              .map((f) => `- [${f.severity}] ${f.file}${f.line ? `:${f.line}` : ''}: ${f.summary}`)
              .join('\n')
          : null;
      const unverifiedChecks = latestRound?.checks.filter((c) => c.verdict === 'unverified') ?? [];
      const unverifiedSummary =
        unverifiedChecks.length > 0
          ? unverifiedChecks.map((c) => `- ${c.id}: ${c.evidence}`).join('\n')
          : null;
      return { changedSummary: null, openFindingsSummary, unverifiedSummary };
    }
  }

  private notifyChanged(workspaceId: string, slug: string): void {
    try {
      this.options.onChanged?.(workspaceId, slug);
    } catch {
      // Ignore listener errors
    }
  }
}
