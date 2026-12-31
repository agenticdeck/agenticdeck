/**
 * Phase 17a–17d restart-safe automatic phase review orchestrator:
 * - Listens to `JobChainRunner` for linked plan chains reaching `done` (or fix chains pausing/cancelling)
 * - Drives each round with SQLite persistence at every transition:
 *   `awaiting_approval` -> `auto_checks` -> optional `tester` -> `reviewing` -> `fixing` (up to 3 reviews)
 * - Stops early on `unverified_only`, `repeated`, `no_changes`, `max_rounds`, `fix_chain_paused`, `merge_failed`, `cancelled`
 * - Syncs "Needs you" items on clean completion and on any stop, and resumes safely across daemon restarts.
 */
import crypto from 'node:crypto';
import {
  isActivePhaseReviewStatus,
  isBlockingFinding,
  isRepeatedPhaseFailure,
  isSameFinding,
  MAX_PHASE_REVIEW_ROUNDS,
  PHASE_REVIEW_AUTO_OUTPUT_LIMIT,
  runGit,
  type AgentEvent,
  type ApprovalMode,
  type ApprovedPlanCommand,
  type AutoCheckResult,
  type MessageAttachment,
  type NeedsYouItem,
  type PhaseReviewAgentInfo,
  type PhaseReviewRound,
  type PhaseReviewRun,
  type PhaseReviewStopReason,
  type ProjectPlanPhase,
  type ReviewFinding,
  type SandboxConfig,
  type SessionBackend,
  type TesterEvidence,
  type Workspace,
} from '@local-code/core';
import type { LocalCodeDatabase } from '../db/database.js';
import { createAgentChat } from './agent-chat.js';
import type { CreateChainInput, JobChain, JobChainEvent, TurnSettled } from './job-chains.js';
import {
  approvePlanAutoCommands,
  findUnapprovedAutoChecks,
  runPhaseAutoChecks,
  UnapprovedPlanCommandsError,
  type AutoCheckCommandRunner,
} from './project-plan-auto-checks.js';
import { ProjectPlanError, readPlan } from './project-plan-files.js';
import { syncPhaseNeedsYou, type NeedsYouFixJobSpec } from './project-plan-needs-you.js';
import {
  collectPhaseDiff,
  runPhaseReviewer,
  type PhaseDiffResult,
  type PhaseReviewerOutcome,
  type RunPhaseReviewerInput,
} from './project-plan-reviewer.js';
import {
  cleanupOrphanedPlanTesters,
  runPhaseTester,
  type PlanTesterCleanupHost,
  type PlanTesterHost,
  type PlanTesterTurnResult,
  type RunPhaseTesterInput,
} from './project-plan-tester.js';

/** Narrow host interface satisfied by `SessionManager` (avoids import cycles and simplifies tests). */
export interface ProjectPlanReviewHost {
  readonly chains: {
    list(workspaceId?: string): JobChain[];
    get(id: string): JobChain | null;
    create(input: CreateChainInput): JobChain;
    cancel(id: string): JobChain;
    subscribe(listener: (event: JobChainEvent) => void): () => void;
  };
  readonly processes: {
    list(workspacePath?: string): Array<{ id: string }>;
    stop(id: string): boolean;
  };
  isBackendAvailable(backend: SessionBackend): Promise<boolean>;
  getReadyWorkspaceSandbox(workspaceId: string): Promise<SandboxConfig | undefined>;
  subscribe(listener: (event: AgentEvent) => void): () => void;
  onTurnSettled(listener: (s: TurnSettled) => void): () => void;
  startTurn(
    sessionId: string,
    prompt: string,
    overrideModelId?: string,
    attachments?: MessageAttachment[],
    options?: { modelNote?: string; readOnly?: boolean; cwd?: string }
  ): Promise<{ turnId: string }>;
  abortTurn(sessionId: string): boolean;
  isRunning(sessionId: string): boolean;
  readonly isStopping?: boolean;
}

export interface ProjectPlanReviewRunnerOptions {
  onChanged?: (workspaceId: string, slug: string) => void;
  /** Optional overrides for deterministic tests. */
  commandRunner?: AutoCheckCommandRunner;
  diffCollector?: (cwd: string, baseSha?: string | null) => Promise<PhaseDiffResult>;
  testerRunner?: (input: RunPhaseTesterInput) => Promise<TesterEvidence | null>;
  reviewerRunner?: (input: RunPhaseReviewerInput) => Promise<PhaseReviewerOutcome>;
  testerWorktreesDir?: string;
  autoCheckTimeoutMs?: number;
  testerTimeoutMs?: number;
}

function createEmptyRound(round: number, now: number): PhaseReviewRound {
  return {
    round,
    autoResults: [],
    tester: null,
    reviewer: null,
    reviewSessionId: null,
    reviewTurnId: null,
    checks: [],
    findings: [],
    parseError: null,
    invalidFindings: 0,
    clean: false,
    diffHash: null,
    fixChainId: null,
    startedAt: now,
    finishedAt: null,
  };
}

function currentRoundOf(run: PhaseReviewRun): PhaseReviewRound {
  let round = run.rounds.find((r) => r.round === run.round);
  if (!round) {
    round = createEmptyRound(run.round, Date.now());
    run.rounds.push(round);
  }
  return round;
}

function earliestJobBaseSha(chain: JobChain | null | undefined): string | null {
  if (!chain) return null;
  const withSha = chain.jobs
    .filter((j) => typeof j.baseSha === 'string' && j.baseSha.trim().length > 0)
    .sort((a, b) => (a.startedAt ?? Number.MAX_SAFE_INTEGER) - (b.startedAt ?? Number.MAX_SAFE_INTEGER));
  return withSha[0]?.baseSha?.trim() ?? null;
}

function boundText(text: string, limit: number): string {
  const trimmed = text.trim();
  if (!trimmed) return '(no output)';
  if (trimmed.length <= limit) return trimmed;
  return `${trimmed.slice(0, limit)}\n[output cut after ${limit} characters]`;
}

function buildFixPrompt(
  planTitle: string,
  phase: Pick<ProjectPlanPhase, 'id' | 'title' | 'checks'>,
  round: PhaseReviewRound
): string {
  const checkById = new Map(phase.checks.map((c) => [c.id, c]));
  const failedAuto = round.autoResults.filter((r) => !r.ok);
  const failedReview = round.checks.filter((c) => c.verdict === 'fail');
  const blockers = round.findings.filter(isBlockingFinding);

  const sections: string[] = [
    `Fix the issues found in phase review round ${round.round} for plan "${planTitle}", phase ${phase.id}: ${phase.title}.`,
    'Address every failed check and blocking finding below with the smallest safe changes. Do not break checks that already pass.',
  ];

  if (failedAuto.length > 0) {
    const items = failedAuto.map((r) => {
      const reason = r.deniedByRule
        ? 'denied by permission rule'
        : r.timedOut
          ? 'timed out'
          : `exit code ${r.exitCode ?? 'null'}`;
      return [
        `- ${r.checkId} (\`${r.command}\`) failed (${reason}):`,
        '```text',
        boundText(r.output, Math.min(2_000, PHASE_REVIEW_AUTO_OUTPUT_LIMIT)),
        '```',
      ].join('\n');
    });
    sections.push(`Failed auto checks:\n\n${items.join('\n\n')}`);
  }

  if (failedReview.length > 0) {
    const items = failedReview.map((c) => {
      const spec = checkById.get(c.id)?.text;
      return `- ${c.id}${spec ? ` (${spec})` : ''}: ${c.evidence}`;
    });
    sections.push(`Failed review checks:\n${items.join('\n')}`);
  }

  if (blockers.length > 0) {
    const items = blockers.map((f) => {
      const loc = f.line ? `${f.file}:${f.line}` : f.file;
      return `- [${f.severity}] ${loc}: ${f.summary}`;
    });
    sections.push(`Blocking review findings:\n${items.join('\n')}`);
  }

  sections.push('Run the relevant verification commands/tests after your fix, then conclude with JOB DONE.');
  return sections.join('\n\n');
}

function safeApprovalMode(preferred: ApprovalMode | undefined, workspace: Workspace): ApprovalMode {
  const mode = preferred ?? (workspace.allowAutonomousAutoAll ? 'auto-all' : 'auto-edit');
  if (mode === 'auto-all' && !workspace.allowAutonomousAutoAll) return 'auto-edit';
  return mode;
}

function inheritJobSettings(chain: JobChain | null | undefined, workspace: Workspace) {
  const sample = chain?.jobs[0];
  const defaults = chain?.defaults;
  const backend: SessionBackend = sample?.backend ?? defaults?.backend ?? 'claude-code';
  return {
    backend,
    modelId: sample?.modelId ?? defaults?.modelId ?? null,
    claudeModel: sample?.claudeModel ?? defaults?.claudeModel ?? null,
    antigravityModel: sample?.antigravityModel ?? defaults?.antigravityModel ?? null,
    codexModel: sample?.codexModel ?? defaults?.codexModel ?? null,
    thinkingMode: sample?.thinkingMode ?? defaults?.thinkingMode ?? 'default',
    approvalMode: safeApprovalMode(sample?.approvalMode ?? defaults?.approvalMode, workspace),
    enabledMcpServers: sample?.enabledMcpServers ?? defaults?.enabledMcpServers ?? [],
  };
}

function pauseStopInfo(chain: JobChain): { reason: PhaseReviewStopReason; message: string } {
  if (chain.pauseReason === 'merge_conflict') {
    return {
      reason: 'merge_failed',
      message: chain.pauseMessage?.trim()
        ? `Fix chain merge failed: ${chain.pauseMessage.trim()}`
        : 'Fix chain paused due to a merge conflict.',
    };
  }
  const detail = chain.pauseMessage?.trim();
  const reasonLabel = chain.pauseReason ?? 'paused';
  return {
    reason: 'fix_chain_paused',
    message: detail
      ? `Fix chain paused (${reasonLabel}): ${detail}`
      : `Fix chain paused (${reasonLabel}).`,
  };
}

export class ProjectPlanReviewRunner {
  private readonly driving = new Map<string, AbortController>();
  private readonly pendingDrive = new Set<string>();
  private readonly chainBaseShas = new Map<string, string>();
  private readonly unsubChains: () => void;
  private started = false;
  private disposed = false;
  private startupPromise: Promise<void> | null = null;

  constructor(
    private readonly db: LocalCodeDatabase,
    private readonly host: ProjectPlanReviewHost,
    private readonly options: ProjectPlanReviewRunnerOptions = {}
  ) {
    this.unsubChains = this.host.chains.subscribe((event) => {
      this.onChainEvent(event);
    });
  }

  /** Startup recovery: cleans orphaned tester worktrees first, then resumes active review runs safely. */
  start(): Promise<void> {
    if (this.started) return this.startupPromise ?? Promise.resolve();
    this.started = true;
    this.disposed = false;
    const p = this.recoverOnStart().finally(() => {
      if (this.startupPromise === p) this.startupPromise = null;
    });
    this.startupPromise = p;
    return p;
  }

  /** Aborts all in-flight auto checks, tester runs, and review waits, and cleans up tester worktrees. */
  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.unsubChains();
    for (const [reviewId, ac] of this.driving) {
      ac.abort();
      const run = this.db.getProjectPlanReview(reviewId);
      const round = run ? run.rounds.find((r) => r.round === run.round) : null;
      if (round?.reviewSessionId && this.host.isRunning(round.reviewSessionId)) {
        this.host.abortTurn(round.reviewSessionId);
      }
    }
    this.driving.clear();
    this.pendingDrive.clear();
    await cleanupOrphanedPlanTesters(this.db, this.testerCleanupHost());
  }

  /** Approves exact `auto` command hashes for a phase and resumes any waiting review immediately. */
  approveCommands(
    workspaceId: string,
    slug: string,
    phaseId: string,
    commands?: readonly string[]
  ): { approved: ApprovedPlanCommand[]; review: PhaseReviewRun | null } {
    const { phase } = this.requirePhase(workspaceId, slug, phaseId);
    const toApprove =
      commands && commands.length > 0
        ? commands
        : findUnapprovedAutoChecks(this.db, workspaceId, slug, phase.checks, phase.id).map((u) => u.command);
    const approved = approvePlanAutoCommands(this.db, workspaceId, slug, toApprove);

    const active = this.findActiveReview(workspaceId, slug, phaseId);
    if (active && active.status === 'awaiting_approval') {
      const remaining = findUnapprovedAutoChecks(this.db, workspaceId, slug, phase.checks, phase.id);
      if (remaining.length === 0) {
        void this.driveReview(active.id);
      }
    }

    this.notifyChanged(workspaceId, slug);
    return { approved, review: this.latestReview(workspaceId, slug, phaseId) };
  }

  /** Starts a fresh manual phase review run (e.g. from `to-check`). */
  startReview(workspaceId: string, slug: string, phaseId: string): PhaseReviewRun {
    const { plan, phase } = this.requirePhase(workspaceId, slug, phaseId);
    if (plan.errors.length > 0) {
      throw new ProjectPlanError(
        `Fix the plan file first: line ${plan.errors[0]!.line}: ${plan.errors[0]!.message}`,
        409
      );
    }
    if (phase.status.state !== 'open') {
      throw new ProjectPlanError(`${phaseId} is already ${phase.status.state}. Reopen it first.`, 409);
    }
    if (this.findActiveReview(workspaceId, slug, phaseId)) {
      throw new ProjectPlanError(`A review for ${phaseId} is already in progress.`, 409);
    }
    const phaseChains = this.chainsForPhase(workspaceId, slug, phaseId);
    if (phaseChains.some((c) => c.status === 'running' || c.status === 'queued' || c.status === 'waiting')) {
      throw new ProjectPlanError(`Wait for the running job chain of ${phaseId} to finish first.`, 409);
    }

    const latestChain = phaseChains.find((c) => c.status !== 'cancelled') ?? null;
    const prevReview = this.latestReview(workspaceId, slug, phaseId);
    const baseSha = this.resolveChainBaseSha(latestChain) ?? prevReview?.baseSha ?? null;

    const now = Date.now();
    const run: PhaseReviewRun = {
      id: `rev_${crypto.randomUUID().slice(0, 12)}`,
      workspaceId,
      slug,
      phaseId,
      triggerChainId: `manual_${crypto.randomUUID().slice(0, 10)}`,
      baseSha,
      round: 1,
      maxRounds: MAX_PHASE_REVIEW_ROUNDS,
      status: 'auto_checks',
      stopReason: null,
      stopMessage: null,
      clean: false,
      rounds: [createEmptyRound(1, now)],
      fixChainIds: [],
      seenFindingKeys: [],
      seenBlockers: [],
      lastDiffHash: null,
      createdAt: now,
      updatedAt: now,
    };
    this.db.saveProjectPlanReview(run);
    this.notifyChanged(workspaceId, slug);
    void this.driveReview(run.id);
    return run;
  }

  /** Cancels an active phase review: aborts auto checks, tester, reviewer, or active fix chain. */
  async cancelReview(workspaceId: string, slug: string, phaseId: string): Promise<PhaseReviewRun> {
    const { phase } = this.requirePhase(workspaceId, slug, phaseId);
    const run = this.findActiveReview(workspaceId, slug, phaseId);
    if (!run) {
      throw new ProjectPlanError(`No active review for ${phaseId}.`, 404);
    }

    const round = currentRoundOf(run);
    const now = Date.now();
    run.status = 'stopped';
    run.stopReason = 'cancelled';
    run.stopMessage = 'Review cancelled by user.';
    run.clean = false;
    round.finishedAt = round.finishedAt ?? now;
    run.updatedAt = now;
    this.db.saveProjectPlanReview(run);

    const ac = this.driving.get(run.id);
    if (ac) ac.abort();

    if (round.reviewSessionId && this.host.isRunning(round.reviewSessionId)) {
      this.host.abortTurn(round.reviewSessionId);
    }

    if (round.fixChainId) {
      const fixChain = this.host.chains.get(round.fixChainId);
      if (fixChain && fixChain.status !== 'done' && fixChain.status !== 'cancelled') {
        try {
          this.host.chains.cancel(round.fixChainId);
        } catch {
          // Already settled or gone
        }
      }
    }

    // Ensure any leftover throwaway tester worktree for this review is torn down immediately.
    const testerRuns = this.db.listPlanTesterRuns({ workspaceId, reviewId: run.id });
    if (testerRuns.length > 0) {
      await cleanupOrphanedPlanTesters(this.db, this.testerCleanupHost());
    }

    syncPhaseNeedsYou(this.db, { workspaceId, slug, phase, review: run, now });
    this.notifyChanged(workspaceId, slug);
    return run;
  }

  /** Creates a linked fix job chain when the user clicks Fail on a "Needs you" item. */
  createFixChainForNeedsYou(
    workspaceId: string,
    slug: string,
    item: NeedsYouItem,
    fixJobSpec: NeedsYouFixJobSpec
  ): { item: NeedsYouItem; chain: JobChain } {
    const { workspace, plan } = this.requirePhase(workspaceId, slug, item.phaseId);
    const phaseChains = this.chainsForPhase(workspaceId, slug, item.phaseId);
    const refChain = phaseChains.find((c) => c.status !== 'cancelled') ?? null;
    const settings = inheritJobSettings(refChain, workspace);

    const chain = this.host.chains.create({
      workspaceId,
      title: fixJobSpec.title,
      planLink: { slug, phaseId: item.phaseId, planTitle: plan.title || slug },
      jobs: [{ title: fixJobSpec.title, prompt: fixJobSpec.prompt, ...settings }],
    });

    const updated =
      this.db.updatePlanNeedsYouStatus(item.id, {
        status: item.status,
        fixChainId: chain.id,
        updatedAt: Date.now(),
      }) ?? { ...item, fixChainId: chain.id };
    this.notifyChanged(workspaceId, slug);
    return { item: updated, chain };
  }

  // ---- Startup recovery ----

  private async recoverOnStart(): Promise<void> {
    await cleanupOrphanedPlanTesters(this.db, this.testerCleanupHost());
    if (this.disposed || this.host.isStopping) return;

    const activeRuns = this.db.listProjectPlanReviews({ activeOnly: true });
    for (const run of activeRuns) {
      if (this.disposed || this.host.isStopping) return;
      if (run.status === 'awaiting_approval') {
        continue;
      }
      if (run.status === 'fixing') {
        this.recoverFixingRun(run);
        continue;
      }
      // `auto_checks`, `tester`, `reviewing`: driveReview handles idempotent resume from persisted state.
      void this.driveReview(run.id);
    }
  }

  private recoverFixingRun(run: PhaseReviewRun): void {
    const round = currentRoundOf(run);
    const fixChainId = round.fixChainId ?? run.fixChainIds.at(-1) ?? null;
    if (!fixChainId) {
      this.stopRun(run, 'error', 'Fix chain was interrupted before starting.');
      return;
    }
    const chain = this.host.chains.get(fixChainId);
    if (!chain) {
      this.stopRun(run, 'cancelled', 'The fix chain was deleted before finishing.');
      return;
    }
    if (chain.status === 'running' || chain.status === 'queued' || chain.status === 'waiting') {
      return; // Still running; `chains.subscribe` will notify us when it settles.
    }
    this.handleFixChainSettled(run.id, chain);
  }

  // ---- Chain event listener ----

  private onChainEvent(event: JobChainEvent): void {
    if (this.disposed || this.host.isStopping) return;

    if (event.type === 'job_chain_deleted') {
      for (const run of this.db.listProjectPlanReviews({ activeOnly: true })) {
        if (run.status !== 'fixing') continue;
        const round = currentRoundOf(run);
        if (round.fixChainId === event.chainId || run.fixChainIds.at(-1) === event.chainId) {
          this.stopRun(run, 'cancelled', 'The fix chain was deleted.');
        }
      }
      return;
    }

    const { chain } = event;
    if (!chain.planLink) return;

    if (chain.status === 'running' || chain.status === 'queued' || chain.status === 'waiting') {
      this.captureChainBaseSha(chain);
      return;
    }

    // Check if this chain is the active fix chain of an in-progress review run.
    const fixingRun = this.findActiveReviewByFixChain(chain.workspaceId, chain.id);
    if (fixingRun) {
      this.handleFixChainSettled(fixingRun.id, chain);
      return;
    }

    if (chain.status !== 'done') return;

    // Idempotency: never start a second review for a chain already recorded as trigger or fix chain.
    if (this.db.getProjectPlanReviewByTriggerChain(chain.id)) return;
    if (this.isKnownFixChain(chain.workspaceId, chain.id)) return;

    const { slug, phaseId } = chain.planLink;
    if (this.findActiveReview(chain.workspaceId, slug, phaseId)) return;

    const workspace = this.db.getWorkspace(chain.workspaceId);
    if (!workspace) return;
    let planFile;
    try {
      planFile = readPlan(workspace.path, slug);
    } catch {
      return;
    }
    if (!planFile || planFile.plan.errors.length > 0) return;
    const phase = planFile.plan.phases.find((p) => p.id === phaseId);
    if (!phase || phase.status.state !== 'open') return;

    const now = Date.now();
    const run: PhaseReviewRun = {
      id: `rev_${crypto.randomUUID().slice(0, 12)}`,
      workspaceId: chain.workspaceId,
      slug,
      phaseId,
      triggerChainId: chain.id,
      baseSha: this.resolveChainBaseSha(chain),
      round: 1,
      maxRounds: MAX_PHASE_REVIEW_ROUNDS,
      status: 'auto_checks',
      stopReason: null,
      stopMessage: null,
      clean: false,
      rounds: [createEmptyRound(1, now)],
      fixChainIds: [],
      seenFindingKeys: [],
      seenBlockers: [],
      lastDiffHash: null,
      createdAt: now,
      updatedAt: now,
    };
    this.db.saveProjectPlanReview(run);
    this.notifyChanged(chain.workspaceId, slug);
    void this.driveReview(run.id);
  }

  private handleFixChainSettled(reviewId: string, chain: JobChain): void {
    const run = this.db.getProjectPlanReview(reviewId);
    if (!run || run.status !== 'fixing') return;
    const round = currentRoundOf(run);
    if (round.fixChainId !== chain.id && run.fixChainIds.at(-1) !== chain.id) return;

    if (chain.status === 'paused') {
      const info = pauseStopInfo(chain);
      this.stopRun(run, info.reason, info.message);
      return;
    }
    if (chain.status === 'cancelled') {
      this.stopRun(run, 'cancelled', 'The fix chain was cancelled.');
      return;
    }
    if (chain.status !== 'done') return;

    // Advance to the next review round and persist immediately so a restart never re-advances.
    const nextRoundNum = run.round + 1;
    const now = Date.now();
    run.round = nextRoundNum;
    run.status = 'auto_checks';
    if (!run.rounds.some((r) => r.round === nextRoundNum)) {
      run.rounds.push(createEmptyRound(nextRoundNum, now));
    }
    run.updatedAt = now;
    this.db.saveProjectPlanReview(run);
    this.notifyChanged(run.workspaceId, run.slug);
    void this.driveReview(run.id);
  }

  // ---- Per-round orchestrator ----

  private async driveReview(reviewId: string): Promise<void> {
    if (this.disposed || this.host.isStopping) return;
    if (this.driving.has(reviewId)) {
      this.pendingDrive.add(reviewId);
      return;
    }
    const ac = new AbortController();
    this.driving.set(reviewId, ac);

    try {
      if (this.startupPromise) await this.startupPromise;
      if (ac.signal.aborted || this.disposed || this.host.isStopping) return;

      const run = this.db.getProjectPlanReview(reviewId);
      if (!run || !isActivePhaseReviewStatus(run.status) || run.status === 'fixing') return;

      const workspace = this.db.getWorkspace(run.workspaceId);
      if (!workspace) {
        this.stopRun(run, 'error', 'Workspace not found.');
        return;
      }

      const planFile = (() => {
        try {
          return readPlan(workspace.path, run.slug);
        } catch (err) {
          this.stopRun(run, 'error', err instanceof Error ? err.message : String(err));
          return null;
        }
      })();
      if (!planFile) {
        if (isActivePhaseReviewStatus(run.status)) {
          this.stopRun(run, 'error', 'Plan file was removed during review.');
        }
        return;
      }

      const phase = planFile.plan.phases.find((p) => p.id === run.phaseId);
      if (!phase) {
        this.stopRun(run, 'error', `Phase ${run.phaseId} was removed from the plan.`);
        return;
      }

      const round = currentRoundOf(run);
      const planTitle = planFile.plan.title || run.slug;

      // Early no-op fix detection on round > 1 before wasting auto checks, tester, or reviewer.
      if (
        run.round > 1 &&
        run.lastDiffHash !== null &&
        round.autoResults.length === 0 &&
        round.tester === null &&
        !round.reviewSessionId
      ) {
        const collected = await this.tryCollectDiff(workspace.path, run.baseSha);
        if (ac.signal.aborted || this.disposed || this.host.isStopping) return;
        if (collected && collected.diffHash === run.lastDiffHash) {
          this.stopRun(run, 'no_changes', 'The fix round made no changes to the reviewed code.', phase);
          return;
        }
      }

      // Step 1 & 2: Approval gate + Auto checks.
      if (run.status === 'awaiting_approval' || run.status === 'auto_checks') {
        const unapproved = findUnapprovedAutoChecks(
          this.db,
          run.workspaceId,
          run.slug,
          phase.checks,
          phase.id
        );
        if (unapproved.length > 0) {
          run.status = 'awaiting_approval';
          run.updatedAt = Date.now();
          this.db.saveProjectPlanReview(run);
          this.notifyChanged(run.workspaceId, run.slug);
          return;
        }

        run.status = 'auto_checks';
        run.updatedAt = Date.now();
        this.db.saveProjectPlanReview(run);
        this.notifyChanged(run.workspaceId, run.slug);

        try {
          const autoResults = await runPhaseAutoChecks({
            db: this.db,
            host: this.host,
            workspaceId: run.workspaceId,
            slug: run.slug,
            phaseId: phase.id,
            cwd: workspace.path,
            checks: phase.checks,
            existingResults: round.autoResults,
            signal: ac.signal,
            timeoutMs: this.options.autoCheckTimeoutMs,
            commandRunner: this.options.commandRunner,
            onCheckComplete: (result: AutoCheckResult) => {
              const idx = round.autoResults.findIndex((r) => r.checkId === result.checkId);
              if (idx >= 0) round.autoResults[idx] = result;
              else round.autoResults.push(result);
              run.updatedAt = Date.now();
              this.db.saveProjectPlanReview(run);
              this.notifyChanged(run.workspaceId, run.slug);
            },
          });
          round.autoResults = autoResults;
        } catch (err) {
          if (ac.signal.aborted || this.disposed || this.host.isStopping) return;
          if (err instanceof UnapprovedPlanCommandsError) {
            run.status = 'awaiting_approval';
            run.updatedAt = Date.now();
            this.db.saveProjectPlanReview(run);
            this.notifyChanged(run.workspaceId, run.slug);
            return;
          }
          const msg = err instanceof Error ? err.message : String(err);
          this.stopRun(run, 'error', msg, phase);
          return;
        }

        if (ac.signal.aborted || this.disposed || this.host.isStopping) return;

        const settings = this.db.getProjectPlanSettings(run.workspaceId, run.slug);
        const allAutoPassed = round.autoResults.every((r) => r.ok);
        run.status = settings.testerEnabled && allAutoPassed ? 'tester' : 'reviewing';
        run.updatedAt = Date.now();
        this.db.saveProjectPlanReview(run);
        this.notifyChanged(run.workspaceId, run.slug);
      }

      // Step 3: Optional throwaway-worktree tester.
      if (run.status === 'tester') {
        const settings = this.db.getProjectPlanSettings(run.workspaceId, run.slug);
        const allAutoPassed = round.autoResults.every((r) => r.ok);
        if (settings.testerEnabled && allAutoPassed && round.tester === null) {
          const triggerChain = this.host.chains.get(run.triggerChainId);
          const inherited = inheritJobSettings(triggerChain, workspace);
          const model =
            inherited.backend === 'lmstudio'
              ? inherited.modelId
              : inherited.backend === 'claude-code'
                ? inherited.claudeModel
                : inherited.backend === 'antigravity'
                  ? inherited.antigravityModel
                  : inherited.codexModel;
          const testerFn = this.options.testerRunner ?? runPhaseTester;
          const evidence = await testerFn({
            db: this.db,
            host: this.testerHost(workspace),
            workspaceId: run.workspaceId,
            slug: run.slug,
            reviewId: run.id,
            planTitle,
            phase,
            testerEnabled: true,
            backend: inherited.backend,
            model,
            effort: inherited.thinkingMode,
            timeoutMs: this.options.testerTimeoutMs,
            signal: ac.signal,
            worktreesDir: this.options.testerWorktreesDir,
          });
          if (ac.signal.aborted || this.disposed || this.host.isStopping) return;
          round.tester = evidence;
        }
        run.status = 'reviewing';
        run.updatedAt = Date.now();
        this.db.saveProjectPlanReview(run);
        this.notifyChanged(run.workspaceId, run.slug);
      }

      // Step 4: Cross-agent read-only reviewer.
      if (run.status === 'reviewing') {
        const collected = await this.tryCollectDiff(workspace.path, run.baseSha);
        if (ac.signal.aborted || this.disposed || this.host.isStopping) return;

        const isResumingReview = Boolean(round.reviewSessionId && round.reviewTurnId);
        if (!isResumingReview && run.round > 1 && run.lastDiffHash !== null && collected && collected.diffHash === run.lastDiffHash) {
          this.stopRun(run, 'no_changes', 'The fix round made no changes to the reviewed code.', phase);
          return;
        }

        const reviewerFn = this.options.reviewerRunner ?? runPhaseReviewer;
        const outcome = await reviewerFn({
          db: this.db,
          host: this.host,
          workspaceId: run.workspaceId,
          cwd: workspace.path,
          planTitle,
          phase,
          baseSha: run.baseSha,
          ...(collected ? { diff: collected.diff, diffHash: collected.diffHash } : {}),
          autoResults: round.autoResults,
          tester: round.tester,
          authorBackends: this.authorBackendsFor(run),
          round: run.round,
          resume: isResumingReview
            ? {
                sessionId: round.reviewSessionId!,
                turnId: round.reviewTurnId!,
                reviewer: round.reviewer ?? {
                  backend: 'claude-code',
                  model: null,
                  effort: null,
                  sameAgentFallback: false,
                  fallbackReason: null,
                },
              }
            : null,
          onStarted: ({ sessionId, turnId, reviewer, diffHash }) => {
            round.reviewSessionId = sessionId;
            round.reviewTurnId = turnId;
            round.reviewer = reviewer;
            round.diffHash = diffHash;
            run.updatedAt = Date.now();
            this.db.saveProjectPlanReview(run);
            this.notifyChanged(run.workspaceId, run.slug);
          },
          signal: ac.signal,
        });

        // Shutting down mid-review: keep `reviewing` + session/turn IDs persisted for restart recovery.
        if (outcome.interrupted && (this.disposed || this.host.isStopping)) return;
        if (ac.signal.aborted) return;

        round.reviewer = outcome.reviewer;
        round.reviewSessionId = outcome.reviewSessionId;
        round.reviewTurnId = outcome.reviewTurnId;
        round.checks = outcome.checks;
        round.findings = outcome.findings;
        round.parseError = outcome.parseError;
        round.invalidFindings = outcome.invalidFindings;
        round.clean = outcome.clean;
        round.diffHash = outcome.diffHash;
        round.finishedAt = Date.now();
        if (collected) run.lastDiffHash = collected.diffHash;
        run.clean = outcome.clean;
        run.updatedAt = Date.now();
        this.db.saveProjectPlanReview(run);

        // Step 5: Decide clean vs early-stop vs fix round.
        await this.finishRound(run, round, workspace, planTitle, phase);
      }
    } finally {
      this.driving.delete(reviewId);
      if (this.pendingDrive.delete(reviewId) && !this.disposed && !this.host.isStopping) {
        queueMicrotask(() => void this.driveReview(reviewId));
      }
    }
  }

  private async finishRound(
    run: PhaseReviewRun,
    round: PhaseReviewRound,
    workspace: Workspace,
    planTitle: string,
    phase: ProjectPlanPhase
  ): Promise<void> {
    if (round.clean) {
      run.status = 'clean';
      run.clean = true;
      run.stopReason = null;
      run.stopMessage = null;
      run.updatedAt = Date.now();
      this.db.saveProjectPlanReview(run);
      syncPhaseNeedsYou(this.db, { workspaceId: run.workspaceId, slug: run.slug, phase, review: run });
      this.notifyChanged(run.workspaceId, run.slug);
      return;
    }

    const failedAuto = round.autoResults.filter((r) => !r.ok);
    const failedReview = round.checks.filter((c) => c.verdict === 'fail');
    const blockers = round.findings.filter(isBlockingFinding);
    const failedCheckIds = [...failedAuto.map((r) => r.checkId), ...failedReview.map((c) => c.id)];

    // 1. Only unverified checks (or parse/invalid error with zero concrete fixable failures).
    if (failedAuto.length === 0 && failedReview.length === 0 && blockers.length === 0) {
      const msg =
        round.parseError ??
        (round.invalidFindings > 0
          ? `${round.invalidFindings} review finding(s) could not be parsed.`
          : 'Only unverified checks remain; verify them manually.');
      this.stopRun(run, 'unverified_only', msg, phase);
      return;
    }

    // 2. Repeated failure compared to earlier rounds.
    if (
      isRepeatedPhaseFailure(
        { failedCheckIds, findings: round.findings },
        { failedCheckIds: run.seenFindingKeys, blockingFindings: run.seenBlockers }
      )
    ) {
      this.stopRun(
        run,
        'repeated',
        'The same failed checks or blocking findings repeated after the previous fix round.',
        phase
      );
      return;
    }

    // 3. Round limit reached (3 reviews total).
    if (run.round >= run.maxRounds) {
      this.stopRun(
        run,
        'max_rounds',
        `Reached the maximum of ${run.maxRounds} review rounds with unresolved failures.`,
        phase
      );
      return;
    }

    // Record current failures for repeat detection in later rounds.
    for (const id of failedCheckIds) {
      if (!run.seenFindingKeys.includes(id)) run.seenFindingKeys.push(id);
    }
    for (const blocker of blockers) {
      if (!run.seenBlockers.some((prev) => isSameFinding(prev, blocker))) {
        run.seenBlockers.push(blocker);
      }
    }

    // Create linked fix chain and persist its ID immediately.
    const refChain =
      this.host.chains.get(run.triggerChainId) ??
      this.chainsForPhase(run.workspaceId, run.slug, run.phaseId).find((c) => c.status !== 'cancelled') ??
      null;
    const jobSettings = inheritJobSettings(refChain, workspace);
    const fixPrompt = buildFixPrompt(planTitle, phase, round);
    const fixTitle = `Fix ${phase.id} review (round ${run.round})`;

    let fixChain: JobChain;
    try {
      fixChain = this.host.chains.create({
        workspaceId: run.workspaceId,
        title: fixTitle,
        planLink: { slug: run.slug, phaseId: run.phaseId, planTitle },
        jobs: [{ title: fixTitle, prompt: fixPrompt, ...jobSettings }],
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.stopRun(run, 'error', `Could not start fix chain: ${msg}`, phase);
      return;
    }

    round.fixChainId = fixChain.id;
    if (!run.fixChainIds.includes(fixChain.id)) run.fixChainIds.push(fixChain.id);
    run.status = 'fixing';
    run.updatedAt = Date.now();
    this.db.saveProjectPlanReview(run);
    this.notifyChanged(run.workspaceId, run.slug);

    // Handle chains that settle synchronously (e.g. test doubles).
    const live = this.host.chains.get(fixChain.id);
    if (live && (live.status === 'done' || live.status === 'paused' || live.status === 'cancelled')) {
      queueMicrotask(() => {
        if (!this.disposed && !this.host.isStopping) this.handleFixChainSettled(run.id, live);
      });
    }
  }

  private stopRun(
    run: PhaseReviewRun,
    reason: PhaseReviewStopReason,
    message: string,
    phase?: ProjectPlanPhase
  ): void {
    const now = Date.now();
    const round = currentRoundOf(run);
    if (round.finishedAt === null) round.finishedAt = now;
    run.status = 'stopped';
    run.stopReason = reason;
    run.stopMessage = message;
    run.clean = false;
    run.updatedAt = now;
    this.db.saveProjectPlanReview(run);

    const resolvedPhase = phase ?? this.tryReadPhase(run.workspaceId, run.slug, run.phaseId);
    if (resolvedPhase) {
      syncPhaseNeedsYou(this.db, {
        workspaceId: run.workspaceId,
        slug: run.slug,
        phase: resolvedPhase,
        review: run,
        now,
      });
    }
    this.notifyChanged(run.workspaceId, run.slug);
  }

  // ---- Helpers ----

  private async tryCollectDiff(cwd: string, baseSha?: string | null): Promise<PhaseDiffResult | null> {
    const collector = this.options.diffCollector ?? collectPhaseDiff;
    try {
      return await collector(cwd, baseSha);
    } catch {
      return null;
    }
  }

  private captureChainBaseSha(chain: JobChain): void {
    if (this.chainBaseShas.has(chain.id)) return;
    const fromJobs = earliestJobBaseSha(chain);
    if (fromJobs) {
      this.chainBaseShas.set(chain.id, fromJobs);
      return;
    }
    const workspace = this.db.getWorkspace(chain.workspaceId);
    if (!workspace) return;
    void runGit(['rev-parse', 'HEAD'], { cwd: workspace.path })
      .then(({ stdout }) => {
        const sha = stdout.trim();
        if (sha && !this.chainBaseShas.has(chain.id)) this.chainBaseShas.set(chain.id, sha);
      })
      .catch(() => {});
  }

  private resolveChainBaseSha(chain: JobChain | null | undefined): string | null {
    if (!chain) return null;
    return earliestJobBaseSha(chain) ?? this.chainBaseShas.get(chain.id) ?? null;
  }

  private authorBackendsFor(run: PhaseReviewRun): SessionBackend[] {
    const backends: SessionBackend[] = [];
    const addChain = (chainId: string) => {
      const chain = this.host.chains.get(chainId);
      if (!chain) return;
      for (const job of chain.jobs) {
        if (!backends.includes(job.backend)) backends.push(job.backend);
      }
    };
    addChain(run.triggerChainId);
    for (const fixId of run.fixChainIds) addChain(fixId);
    return backends;
  }

  private chainsForPhase(workspaceId: string, slug: string, phaseId: string): JobChain[] {
    return this.host.chains
      .list(workspaceId)
      .filter((c) => c.planLink?.slug === slug && c.planLink?.phaseId === phaseId)
      .sort((a, b) => b.createdAt - a.createdAt);
  }

  private findActiveReview(workspaceId: string, slug: string, phaseId: string): PhaseReviewRun | null {
    return this.db.listProjectPlanReviews({ workspaceId, slug, phaseId, activeOnly: true })[0] ?? null;
  }

  private latestReview(workspaceId: string, slug: string, phaseId: string): PhaseReviewRun | null {
    return this.db.listProjectPlanReviews({ workspaceId, slug, phaseId })[0] ?? null;
  }

  private findActiveReviewByFixChain(workspaceId: string, chainId: string): PhaseReviewRun | null {
    for (const run of this.db.listProjectPlanReviews({ workspaceId, activeOnly: true })) {
      if (run.status !== 'fixing') continue;
      const round = currentRoundOf(run);
      if (round.fixChainId === chainId || run.fixChainIds.at(-1) === chainId) return run;
    }
    return null;
  }

  private isKnownFixChain(workspaceId: string, chainId: string): boolean {
    return this.db
      .listProjectPlanReviews({ workspaceId })
      .some((run) => run.fixChainIds.includes(chainId));
  }

  private tryReadPhase(workspaceId: string, slug: string, phaseId: string): ProjectPlanPhase | null {
    const workspace = this.db.getWorkspace(workspaceId);
    if (!workspace) return null;
    try {
      const file = readPlan(workspace.path, slug);
      return file?.plan.phases.find((p) => p.id === phaseId) ?? null;
    } catch {
      return null;
    }
  }

  private requirePhase(workspaceId: string, slug: string, phaseId: string) {
    const workspace = this.db.getWorkspace(workspaceId);
    if (!workspace) throw new ProjectPlanError('Workspace not found.', 404);
    const file = readPlan(workspace.path, slug);
    if (!file) throw new ProjectPlanError('Plan not found.', 404);
    const phase = file.plan.phases.find((p) => p.id === phaseId);
    if (!phase) throw new ProjectPlanError(`The plan has no phase ${phaseId}.`, 404);
    return { workspace, plan: file.plan, phase };
  }

  private notifyChanged(workspaceId: string, slug: string): void {
    this.options.onChanged?.(workspaceId, slug);
  }

  private testerCleanupHost(): PlanTesterCleanupHost {
    return {
      stopProcessesInPath: (targetPath: string) => {
        for (const proc of this.host.processes.list(targetPath)) {
          this.host.processes.stop(proc.id);
        }
      },
      deleteSession: (sessionId: string) => {
        this.db.deleteSession(sessionId);
      },
    };
  }

  private testerHost(workspace: Workspace): PlanTesterHost {
    const cleanup = this.testerCleanupHost();
    const trackers = new Map<
      string,
      {
        turnId: string | null;
        ends: Map<string, { status: string } | { error: string }>;
        settled: Set<string>;
        wake: (() => void) | null;
        dispose: () => void;
      }
    >();

    return {
      createSession: (input) => {
        const approvalMode = safeApprovalMode('auto-edit', workspace);
        const session = createAgentChat(
          this.db,
          input.workspaceId,
          {
            backend: input.backend ?? 'claude-code',
            model: input.model ?? null,
            effort: (input.effort as Parameters<typeof createAgentChat>[2]['effort']) ?? null,
          },
          input.title,
          approvalMode
        );
        this.db.updateSession(session.id, {
          worktreePath: input.worktreePath,
          worktreeBranch: input.worktreeBranch ?? '',
        });
        return { id: session.id };
      },
      startTurn: async (sessionId, message, opts) => {
        const ends = new Map<string, { status: string } | { error: string }>();
        const settled = new Set<string>();
        const entry: {
          turnId: string | null;
          ends: Map<string, { status: string } | { error: string }>;
          settled: Set<string>;
          wake: (() => void) | null;
          dispose: () => void;
        } = {
          turnId: null,
          ends,
          settled,
          wake: null,
          dispose: () => {},
        };
        const unsubEvents = this.host.subscribe((event) => {
          if (event.sessionId !== sessionId) return;
          if (event.type === 'turn_complete') {
            ends.set(event.turnId, { status: event.status });
          } else if (event.type === 'turn_error') {
            ends.set(event.turnId, { error: event.error });
          }
        });
        const unsubSettled = this.host.onTurnSettled((s) => {
          if (s.sessionId !== sessionId) return;
          settled.add(s.turnId);
          entry.wake?.();
        });
        entry.dispose = () => {
          entry.wake?.();
          unsubEvents();
          unsubSettled();
        };
        trackers.set(sessionId, entry);
        try {
          const started = await this.host.startTurn(sessionId, message, undefined, [], {
            modelNote: opts?.modelNote,
            cwd: opts?.cwd,
          });
          entry.turnId = started.turnId;
          entry.wake?.();
          return started;
        } catch (err) {
          entry.dispose();
          trackers.delete(sessionId);
          throw err;
        }
      },
      abortTurn: (sessionId) => {
        this.host.abortTurn(sessionId);
      },
      waitForTurn: async (sessionId, opts): Promise<PlanTesterTurnResult> => {
        const tracker = trackers.get(sessionId);
        if (!tracker || !tracker.turnId) {
          return { status: 'error', reply: '', error: 'Tester turn did not start.' };
        }
        const turnId = tracker.turnId;
        const onAbort = () => tracker.wake?.();
        opts?.signal?.addEventListener('abort', onAbort, { once: true });
        try {
          while (!tracker.settled.has(turnId) && !opts?.signal?.aborted && !this.host.isStopping) {
            await new Promise<void>((resolve) => {
              tracker.wake = resolve;
            });
          }
        } finally {
          tracker.wake = null;
          opts?.signal?.removeEventListener('abort', onAbort);
          tracker.dispose();
          trackers.delete(sessionId);
        }
        if (opts?.signal?.aborted || this.host.isStopping) {
          return { status: 'aborted', reply: '', error: 'Cancelled' };
        }
        const end = tracker.ends.get(turnId);
        const reply = this.db
          .listMessages(sessionId, true)
          .filter((m) => m.turnId === turnId && m.role === 'assistant')
          .map((m) => m.content)
          .join('\n\n');
        if (!end) return { status: 'error', reply, error: 'Tester turn ended without a result.' };
        if ('error' in end) return { status: 'error', reply, error: end.error };
        if (end.status === 'aborted') return { status: 'aborted', reply, error: 'Cancelled' };
        return { status: end.status === 'completed' ? 'done' : end.status, reply, error: null };
      },
      stopProcessesInPath: cleanup.stopProcessesInPath,
      deleteSession: cleanup.deleteSession,
    };
  }
}
