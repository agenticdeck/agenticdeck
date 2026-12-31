/**
 * Phase 18b restart-safe hands-off plan runner:
 * - Drives a project plan from phase to phase according to each phase's `Continue` mode
 *   (`always`, `when-clean`, `wait`), persisting every stage transition in `project_plan_runs`.
 * - Enforces per-plan job and running-time limits, workspace trust and autonomy rules,
 *   exact `auto` command approval, strict generated job-list validation, and hard blockers
 *   (paused chains, merge failures, unapproved commands, blocking "Needs you" items, waiting threshold).
 * - Attaches to Phase 17's `ProjectPlanReviewRunner` without duplicating reviews, supports an
 *   optional between-phases plan update proposal hook, and emits `plan_needs_you` / `plan_finished`
 *   push alerts.
 */
import crypto from 'node:crypto';
import {
  isActivePhaseReviewStatus,
  MAX_GENERATED_PLAN_JOBS,
  resolveJobProposalSettings,
  validateGeneratedJobList,
  type AgentEvent,
  type ApprovalMode,
  type AvailableChainModels,
  type CliModelOption,
  type JobProposalTargetSettings,
  type ModelInfo,
  type PhaseReviewRun,
  type ProjectPlanFile,
  type ProjectPlanPhase,
  type ProjectPlanRun,
  type ProjectPlanRunAgent,
  type ProjectPlanRunChainOptions,
  type ProjectPlanRunStage,
  type ProjectPlanRunStopReason,
  type ProjectPlanUpdateProposal,
  type Session,
  type SessionBackend,
  type Workspace,
} from '@local-code/core';
import type { LocalCodeDatabase } from '../db/database.js';
import type { ChatAgent } from './agent-chat.js';
import type { CreateChainInput, JobChain, JobChainEvent, JobInput, TurnSettled } from './job-chains.js';
import { findUnapprovedAutoChecks } from './project-plan-auto-checks.js';
import { ProjectPlanError, readPlan } from './project-plan-files.js';
import { getNextPhaseGate } from './project-plan-needs-you.js';
import type { PushAlertEvent, PushAlertSource } from './push-notifications.js';

export const DEFAULT_AUTO_RUNNER_TICK_MS = 15_000;

export interface StartHandsOffInput {
  agent: ProjectPlanRunAgent;
  chainOptions?: ProjectPlanRunChainOptions;
}

export interface ProposeBetweenPhasesInput {
  workspaceId: string;
  slug: string;
  afterPhaseId: string;
  run: ProjectPlanRun;
  planFile: ProjectPlanFile;
  review: PhaseReviewRun | null;
}

/** Narrow host interface so the runner stays isolated from `ProjectPlanService` and easy to test. */
export interface ProjectPlanAutoHost {
  readonly chains: {
    list(workspaceId?: string): JobChain[];
    get(id: string): JobChain | null;
    create(input: CreateChainInput): JobChain;
    pause?(id: string): JobChain;
    cancel?(id: string): JobChain;
    update?(id: string, patch: { autoResume?: boolean }): JobChain;
    subscribe(listener: (event: JobChainEvent) => void): () => void;
  };
  subscribe(listener: (event: AgentEvent) => void): () => void;
  onTurnSettled(listener: (settled: TurnSettled) => void): () => void;
  isRunning(sessionId: string): boolean;
  abortTurn?(sessionId: string): boolean;
  startJobList(
    workspaceId: string,
    slug: string,
    phaseId: string,
    agent: ChatAgent
  ): Promise<{ session: Session; turnId: string }>;
  markPhaseDone(
    workspaceId: string,
    slug: string,
    phaseId: string,
    revision: string
  ): Promise<unknown>;
  listModelsForBackend(backend: SessionBackend): Promise<CliModelOption[] | ModelInfo[]>;
  cancelReview?(workspaceId: string, slug: string, phaseId: string): Promise<unknown>;
  subscribeReviewChanges?(listener: (workspaceId: string, slug: string) => void): () => void;
  readonly isStopping?: boolean;
}

export interface ProjectPlanAutoRunnerOptions {
  onChanged?: (workspaceId: string, slug: string) => void;
  onPushAlert?: (event: PushAlertEvent) => void;
  proposeBetweenPhases?: (
    input: ProposeBetweenPhasesInput
  ) => Promise<ProjectPlanUpdateProposal | null | undefined>;
  now?: () => number;
  tickIntervalMs?: number;
}

type TurnOutcome =
  | { kind: 'complete'; turnId: string; status: 'completed' | 'aborted' | 'max_steps' }
  | { kind: 'error'; turnId: string; error: string };

function normalizeRunAgent(agent: ProjectPlanRunAgent): ProjectPlanRunAgent {
  return {
    backend: agent.backend,
    modelId: agent.modelId ?? null,
    claudeModel: agent.claudeModel ?? null,
    antigravityModel: agent.antigravityModel ?? null,
    codexModel: agent.codexModel ?? null,
    thinkingMode: agent.thinkingMode ?? 'default',
  };
}

function runAgentToChatAgent(agent: ProjectPlanRunAgent): ChatAgent {
  const model =
    agent.backend === 'lmstudio'
      ? agent.modelId
      : agent.backend === 'claude-code'
        ? agent.claudeModel
        : agent.backend === 'antigravity'
          ? agent.antigravityModel
          : agent.codexModel;
  return {
    backend: agent.backend,
    model: model ?? null,
    effort: agent.thinkingMode ?? 'default',
  };
}

function resolveSafeApprovalMode(
  requested: ApprovalMode | undefined,
  workspace: Workspace
): ApprovalMode {
  if (requested === 'auto-all') {
    return workspace.trusted && workspace.allowAutonomousAutoAll ? 'auto-all' : 'auto-edit';
  }
  if (requested === 'ask' || requested === 'auto-edit') {
    return requested;
  }
  return 'auto-edit';
}

function availableModelsForBackend(
  backend: SessionBackend,
  models: CliModelOption[] | ModelInfo[]
): AvailableChainModels {
  switch (backend) {
    case 'claude-code':
      return { claudeModels: models as CliModelOption[] };
    case 'antigravity':
      return { antigravityModels: models as CliModelOption[] };
    case 'codex':
      return { codexModels: models as CliModelOption[] };
    case 'lmstudio':
      return { localModels: models as ModelInfo[] };
  }
}

function currentRunningMs(run: ProjectPlanRun, now: number): number {
  const delta = run.activeSince !== null && now > run.activeSince ? now - run.activeSince : 0;
  return run.runningMs + delta;
}

function flushActiveTime(run: ProjectPlanRun, now: number): void {
  if (run.activeSince !== null && now > run.activeSince) {
    run.runningMs += now - run.activeSince;
  }
  run.activeSince = now;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export class ProjectPlanAutoRunner implements PushAlertSource {
  private readonly driving = new Map<string, AbortController>();
  private readonly pendingDrive = new Set<string>();
  private readonly turnOutcomes = new Map<string, TurnOutcome>();
  private readonly sessionTurnIds = new Map<string, string>();
  private readonly pushListeners = new Set<(event: PushAlertEvent) => void>();
  private readonly unsubscribers: Array<() => void> = [];
  private readonly now: () => number;
  private readonly tickIntervalMs: number;
  private timer: ReturnType<typeof setInterval> | null = null;
  private started = false;
  private disposed = false;
  private startupPromise: Promise<void> | null = null;

  constructor(
    private readonly db: LocalCodeDatabase,
    private readonly host: ProjectPlanAutoHost,
    private readonly options: ProjectPlanAutoRunnerOptions = {}
  ) {
    this.now = options.now ?? (() => Date.now());
    this.tickIntervalMs = Math.max(50, options.tickIntervalMs ?? DEFAULT_AUTO_RUNNER_TICK_MS);

    this.unsubscribers.push(
      this.host.subscribe((event) => this.onAgentEvent(event)),
      this.host.onTurnSettled((settled) => this.onTurnSettled(settled)),
      this.host.chains.subscribe((event) => this.onChainEvent(event))
    );
    if (this.host.subscribeReviewChanges) {
      this.unsubscribers.push(
        this.host.subscribeReviewChanges((workspaceId, slug) => {
          this.onPlanActivity(workspaceId, slug);
        })
      );
    }
  }

  /** Allows `PushNotificationService.attach(autoRunner)` to subscribe to plan alerts directly. */
  subscribe(listener: (event: PushAlertEvent) => void): () => void {
    this.pushListeners.add(listener);
    return () => {
      this.pushListeners.delete(listener);
    };
  }

  /** Resumes active hands-off runs persisted in SQLite without double-starting chats, chains, or reviews. */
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

  /** Stops timers and in-memory listeners WITHOUT marking active runs `stopped` so the next launch resumes. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.stopTicker();
    while (this.unsubscribers.length > 0) {
      try {
        this.unsubscribers.pop()?.();
      } catch {
        // Ignore teardown listener errors
      }
    }
    for (const ac of this.driving.values()) {
      ac.abort();
    }
    this.driving.clear();
    this.pendingDrive.clear();

    // Flush active running time while preserving status = 'running' for restart recovery.
    const now = this.now();
    try {
      for (const run of this.db.listProjectPlanRuns({ activeOnly: true })) {
        if (run.activeSince !== null) {
          flushActiveTime(run, now);
          run.activeSince = null;
          run.updatedAt = now;
          this.db.saveProjectPlanRun(run);
        }
      }
    } catch {
      // DB may already be closed during test teardown
    }
  }

  /** Starts a restart-safe hands-off run for the next open phase of a plan. */
  startHandsOff(workspaceId: string, slug: string, input: StartHandsOffInput): ProjectPlanRun {
    const workspace = this.db.getWorkspace(workspaceId);
    if (!workspace) {
      throw new ProjectPlanError('Workspace not found.', 404);
    }
    if (!workspace.trusted) {
      throw new ProjectPlanError('Trust this folder before running a plan hands-off.', 403);
    }

    const planFile = readPlan(workspace.path, slug);
    if (!planFile) {
      throw new ProjectPlanError('Plan not found.', 404);
    }
    if (planFile.plan.errors.length > 0) {
      const first = planFile.plan.errors[0]!;
      throw new ProjectPlanError(
        `Fix the plan file first: line ${first.line}: ${first.message}`,
        409
      );
    }

    const activeInWorkspace = this.db.listProjectPlanRuns({ workspaceId, activeOnly: true });
    if (activeInWorkspace.length > 0) {
      const existing = activeInWorkspace[0]!;
      if (existing.slug === slug) {
        throw new ProjectPlanError('A hands-off run is already active for this plan.', 409);
      }
      throw new ProjectPlanError(
        `Another plan ("${existing.slug}") is already running hands-off in this workspace.`,
        409
      );
    }

    const nextPhase = planFile.plan.phases.find((p) => p.status.state === 'open');
    if (!nextPhase) {
      throw new ProjectPlanError('No open phases remain in this plan.', 409);
    }

    const settings = this.db.getProjectPlanSettings(workspaceId, slug);
    const resume = this.resumePoint(workspaceId, slug, nextPhase.id);

    const now = this.now();
    const run: ProjectPlanRun = {
      id: `prun_${crypto.randomUUID().slice(0, 12)}`,
      workspaceId,
      slug,
      status: 'running',
      stage: resume.stage,
      currentPhaseId: nextPhase.id,
      currentSessionId: null,
      currentChainId: resume.chainId,
      currentReviewId: resume.reviewId,
      agent: normalizeRunAgent(input.agent),
      ...(input.chainOptions ? { chainOptions: { ...input.chainOptions } } : {}),
      jobsUsed: 0,
      runningMs: 0,
      maxJobs: settings.maxJobs,
      maxRunningMinutes: settings.maxRunningMinutes,
      stopReason: null,
      stopMessage: null,
      activeSince: now,
      startedAt: now,
      updatedAt: now,
      finishedAt: null,
    };

    this.db.saveProjectPlanRun(run);
    this.ensureTicker();
    this.notifyChanged(workspaceId, slug);
    void this.driveRun(run.id);
    return run;
  }

  /**
   * Where a new run picks up a phase, so work that already exists is never skipped or redone:
   * an active review, else an unfinished (also paused) chain, else (after a stopped run on this
   * phase) its finished review.
   */
  private resumePoint(
    workspaceId: string,
    slug: string,
    phaseId: string
  ): { stage: ProjectPlanRunStage; chainId: string | null; reviewId: string | null } {
    const reviews = this.db
      .listProjectPlanReviews({ workspaceId, slug, phaseId })
      .filter((r) => !r.undoneAt);
    const activeReview = reviews.find((r) => isActivePhaseReviewStatus(r.status));
    if (activeReview) {
      return { stage: 'reviewing', chainId: activeReview.triggerChainId, reviewId: activeReview.id };
    }

    const open = this.phaseChains(workspaceId, slug, phaseId).find(
      (c) => c.status !== 'done' && c.status !== 'cancelled'
    );
    if (open) {
      const fixedBy = reviews.find((r) => r.fixChainIds.includes(open.id));
      return { stage: 'running_chain', chainId: open.id, reviewId: fixedBy?.id ?? null };
    }

    // `phase_wait` means the phase was already done; open again, it was reopened to be redone.
    const last = this.db.listProjectPlanRuns({ workspaceId, slug })[0];
    const review = reviews[0];
    if (review && last?.status === 'stopped' && last.currentPhaseId === phaseId && last.stopReason !== 'phase_wait') {
      return { stage: 'advancing', chainId: review.triggerChainId, reviewId: review.id };
    }
    return { stage: 'drafting_jobs', chainId: null, reviewId: null };
  }

  /** Stops the active hands-off run cleanly without deleting or discarding chats or chains. */
  stopHandsOff(workspaceId: string, slug: string, reason?: string): ProjectPlanRun {
    const run = this.db.listProjectPlanRuns({ workspaceId, slug, activeOnly: true })[0] ?? null;
    if (!run) {
      throw new ProjectPlanError('No active hands-off run for this plan.', 404);
    }

    const now = this.now();
    flushActiveTime(run, now);
    run.status = 'stopped';
    run.stage = null;
    run.stopReason = 'user';
    run.stopMessage = reason?.trim() || 'Stopped by user.';
    run.activeSince = null;
    run.finishedAt = now;
    run.updatedAt = now;
    this.db.saveProjectPlanRun(run);

    this.driving.get(run.id)?.abort();
    this.updateTickerState();
    this.notifyChanged(workspaceId, slug);
    return run;
  }

  /** Wakes the active run for `(workspaceId, slug)` when external review/plan state changes. */
  onPlanActivity(workspaceId: string, slug: string): void {
    if (this.disposed || this.host.isStopping) return;
    const active = this.db.listProjectPlanRuns({ workspaceId, slug, activeOnly: true })[0];
    if (active) {
      void this.driveRun(active.id);
    }
  }

  // ---- Startup recovery & ticker ----

  private async recoverOnStart(): Promise<void> {
    if (this.disposed || this.host.isStopping) return;
    const activeRuns = this.db.listProjectPlanRuns({ activeOnly: true });
    if (activeRuns.length === 0) return;

    this.ensureTicker();
    const now = this.now();
    for (const run of activeRuns) {
      if (this.disposed || this.host.isStopping) return;
      // Reset activeSince to now so offline downtime does not burn the active running-time budget.
      run.activeSince = now;
      run.updatedAt = now;
      this.db.saveProjectPlanRun(run);
      void this.driveRun(run.id);
    }
  }

  private ensureTicker(): void {
    if (this.disposed || this.timer) return;
    this.timer = setInterval(() => this.onTick(), this.tickIntervalMs);
    if (typeof this.timer === 'object' && 'unref' in this.timer) {
      this.timer.unref();
    }
  }

  private stopTicker(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private updateTickerState(): void {
    if (this.disposed) {
      this.stopTicker();
      return;
    }
    const active = this.db.listProjectPlanRuns({ activeOnly: true });
    if (active.length === 0) {
      this.stopTicker();
    } else {
      this.ensureTicker();
    }
  }

  private onTick(): void {
    if (this.disposed || this.host.isStopping) return;
    const activeRuns = this.db.listProjectPlanRuns({ activeOnly: true });
    if (activeRuns.length === 0) {
      this.stopTicker();
      return;
    }
    for (const run of activeRuns) {
      void this.driveRun(run.id);
    }
  }

  // ---- Event listeners ----

  private onAgentEvent(event: AgentEvent): void {
    if (this.disposed || this.host.isStopping) return;
    if (event.type === 'turn_complete') {
      this.turnOutcomes.set(event.sessionId, {
        kind: 'complete',
        turnId: event.turnId,
        status: event.status,
      });
    } else if (event.type === 'turn_error') {
      this.turnOutcomes.set(event.sessionId, {
        kind: 'error',
        turnId: event.turnId,
        error: event.error,
      });
    }
  }

  private onTurnSettled(settled: TurnSettled): void {
    if (this.disposed || this.host.isStopping) return;
    for (const run of this.db.listProjectPlanRuns({ activeOnly: true })) {
      if (run.stage === 'drafting_jobs' && run.currentSessionId === settled.sessionId) {
        this.sessionTurnIds.set(settled.sessionId, settled.turnId);
        void this.driveRun(run.id);
      }
    }
  }

  private onChainEvent(event: JobChainEvent): void {
    if (this.disposed || this.host.isStopping) return;
    if (event.type === 'job_chain_deleted') {
      for (const run of this.db.listProjectPlanRuns({ activeOnly: true })) {
        if (run.stage === 'running_chain' && run.currentChainId === event.chainId) {
          void this.driveRun(run.id);
        }
      }
      return;
    }

    const { chain } = event;
    for (const run of this.db.listProjectPlanRuns({ workspaceId: chain.workspaceId, activeOnly: true })) {
      if (run.stage === 'running_chain' && run.currentChainId === chain.id) {
        void this.driveRun(run.id);
      } else if (
        run.stage === 'reviewing' &&
        chain.planLink?.slug === run.slug &&
        chain.planLink?.phaseId === run.currentPhaseId
      ) {
        void this.driveRun(run.id);
      }
    }
  }

  // ---- Core per-run state machine ----

  private async driveRun(runId: string): Promise<void> {
    if (this.disposed || this.host.isStopping) return;
    if (this.driving.has(runId)) {
      this.pendingDrive.add(runId);
      return;
    }
    const ac = new AbortController();
    this.driving.set(runId, ac);

    try {
      if (this.startupPromise) await this.startupPromise;

      while (!ac.signal.aborted && !this.disposed && !this.host.isStopping) {
        const run = this.db.getProjectPlanRun(runId);
        if (!run || run.status !== 'running') return;

        const workspace = this.db.getWorkspace(run.workspaceId);
        if (!workspace) {
          this.stopRun(run, 'error', 'Workspace not found.', run.slug);
          return;
        }
        if (!workspace.trusted) {
          this.stopRun(run, 'error', 'Workspace is no longer trusted.', run.slug);
          return;
        }

        const planFile = this.safeReadPlan(workspace.path, run);
        if (!planFile) return;

        const planTitle = planFile.plan.title || run.slug;
        if (planFile.plan.errors.length > 0) {
          const first = planFile.plan.errors[0]!;
          this.stopRun(
            run,
            'plan_errors',
            `Plan file has parse errors (line ${first.line}: ${first.message}).`,
            planTitle
          );
          return;
        }

        const settings = this.db.getProjectPlanSettings(run.workspaceId, run.slug);
        run.maxJobs = settings.maxJobs;
        run.maxRunningMinutes = settings.maxRunningMinutes;

        if (this.checkTimeLimit(run, planTitle)) return;

        const stage = run.stage ?? 'drafting_jobs';
        let shouldContinue = false;

        if (stage === 'drafting_jobs') {
          shouldContinue = await this.handleDraftingJobs(run, workspace, planFile, planTitle, ac.signal);
        } else if (stage === 'starting_chain') {
          shouldContinue = await this.handleStartingChain(run, workspace, planFile, planTitle, ac.signal);
        } else if (stage === 'running_chain') {
          shouldContinue = this.handleRunningChain(run, planTitle);
        } else if (stage === 'reviewing') {
          shouldContinue = this.handleReviewing(run, planTitle);
        } else if (stage === 'advancing') {
          shouldContinue = await this.handleAdvancing(run, workspace, planFile, planTitle, ac.signal);
        } else if (stage === 'proposing_updates') {
          shouldContinue = await this.handleProposingUpdates(run, planFile, planTitle, ac.signal);
        }

        if (!shouldContinue) return;
      }
    } finally {
      this.driving.delete(runId);
      if (this.pendingDrive.delete(runId) && !this.disposed && !this.host.isStopping) {
        queueMicrotask(() => void this.driveRun(runId));
      }
      this.updateTickerState();
    }
  }

  private async handleDraftingJobs(
    run: ProjectPlanRun,
    _workspace: Workspace,
    planFile: ProjectPlanFile,
    planTitle: string,
    signal: AbortSignal
  ): Promise<boolean> {
    const phase = this.resolveCurrentOpenPhase(run, planFile, planTitle);
    if (!phase) return false;

    if (run.jobsUsed >= run.maxJobs) {
      this.stopRun(
        run,
        'limit_jobs',
        `Reached the plan job limit (${run.jobsUsed}/${run.maxJobs} jobs).`,
        planTitle
      );
      return false;
    }

    const unapproved = findUnapprovedAutoChecks(
      this.db,
      run.workspaceId,
      run.slug,
      phase.checks,
      phase.id
    );
    if (unapproved.length > 0) {
      this.stopRun(
        run,
        'unapproved_commands',
        `Phase ${phase.id} has ${unapproved.length} unapproved auto command(s): ${unapproved.map((u) => u.checkId).join(', ')}.`,
        planTitle
      );
      return false;
    }

    const gate = getNextPhaseGate(this.db, run.workspaceId, run.slug);
    if (gate.blocked) {
      this.stopRun(
        run,
        gate.blockingCount > 0 ? 'blocking_needs_you' : 'needs_you_threshold',
        gate.reasons.join(' '),
        planTitle
      );
      return false;
    }

    // Start the job-list chat only if none is recorded yet (never duplicate on restart).
    if (!run.currentSessionId) {
      let started: { session: Session; turnId: string };
      try {
        started = await this.host.startJobList(
          run.workspaceId,
          run.slug,
          phase.id,
          runAgentToChatAgent(run.agent)
        );
      } catch (err) {
        if (signal.aborted || this.disposed || this.host.isStopping) return false;
        this.stopRun(run, 'error', `Could not start job-list chat: ${errorMessage(err)}`, planTitle);
        return false;
      }

      this.sessionTurnIds.set(started.session.id, started.turnId);
      // The user may have pressed Stop while the chat started: never save the older copy over it.
      const stored = this.db.getProjectPlanRun(run.id);
      if (!stored) return false;
      stored.currentSessionId = started.session.id;
      stored.updatedAt = this.now();
      this.db.saveProjectPlanRun(stored);
      if (stored.status !== 'running') return false;
      Object.assign(run, stored);
      run.currentSessionId = started.session.id;
      this.notifyChanged(run.workspaceId, run.slug);

      if (signal.aborted || this.disposed || this.host.isStopping) return false;
    }

    const sessionId = run.currentSessionId;
    if (!this.db.getSession(sessionId)) {
      this.stopRun(run, 'error', 'Job-list chat was deleted before completing.', planTitle);
      return false;
    }

    if (this.host.isRunning(sessionId)) {
      return false; // Wait for `onTurnSettled`
    }

    const verification = this.verifyCompletedJobListTurn(sessionId);
    if (!verification.ok) {
      this.stopRun(run, 'invalid_job_list', verification.error, planTitle);
      return false;
    }

    run.stage = 'starting_chain';
    run.updatedAt = this.now();
    this.db.saveProjectPlanRun(run);
    this.notifyChanged(run.workspaceId, run.slug);
    return true;
  }

  private async handleStartingChain(
    run: ProjectPlanRun,
    workspace: Workspace,
    planFile: ProjectPlanFile,
    planTitle: string,
    signal: AbortSignal
  ): Promise<boolean> {
    const phase = this.resolveCurrentOpenPhase(run, planFile, planTitle);
    if (!phase) return false;

    // Restart idempotency: adopt an already-created chain instead of creating a duplicate.
    if (run.currentChainId && this.host.chains.get(run.currentChainId)) {
      run.stage = 'running_chain';
      run.updatedAt = this.now();
      this.db.saveProjectPlanRun(run);
      this.notifyChanged(run.workspaceId, run.slug);
      return true;
    }
    if (run.currentSessionId) {
      const existingChain = this.phaseChains(run.workspaceId, run.slug, phase.id).find(
        (c) => c.sourceSessionId === run.currentSessionId && c.status !== 'cancelled'
      );
      if (existingChain) {
        run.currentChainId = existingChain.id;
        run.stage = 'running_chain';
        run.updatedAt = this.now();
        this.db.saveProjectPlanRun(run);
        this.notifyChanged(run.workspaceId, run.slug);
        return true;
      }
    }

    if (run.jobsUsed >= run.maxJobs) {
      this.stopRun(
        run,
        'limit_jobs',
        `Reached the plan job limit (${run.jobsUsed}/${run.maxJobs} jobs).`,
        planTitle
      );
      return false;
    }

    const unapproved = findUnapprovedAutoChecks(
      this.db,
      run.workspaceId,
      run.slug,
      phase.checks,
      phase.id
    );
    if (unapproved.length > 0) {
      this.stopRun(
        run,
        'unapproved_commands',
        `Phase ${phase.id} has ${unapproved.length} unapproved auto command(s): ${unapproved.map((u) => u.checkId).join(', ')}.`,
        planTitle
      );
      return false;
    }

    if (!run.currentSessionId) {
      run.stage = 'drafting_jobs';
      run.updatedAt = this.now();
      this.db.saveProjectPlanRun(run);
      return true;
    }

    const verification = this.verifyCompletedJobListTurn(run.currentSessionId);
    if (!verification.ok) {
      this.stopRun(run, 'invalid_job_list', verification.error, planTitle);
      return false;
    }

    const validated = validateGeneratedJobList(verification.reply, {
      maxJobs: MAX_GENERATED_PLAN_JOBS,
    });
    if (!validated.ok) {
      const details = validated.errors.map((e) => e.message).join(' ');
      this.stopRun(run, 'invalid_job_list', `Generated job list is invalid: ${details}`, planTitle);
      return false;
    }

    if (run.jobsUsed + validated.jobs.length > run.maxJobs) {
      this.stopRun(
        run,
        'limit_jobs',
        `Starting ${validated.jobs.length} job(s) for ${phase.id} would exceed the plan job limit (${run.jobsUsed} + ${validated.jobs.length} > ${run.maxJobs}).`,
        planTitle
      );
      return false;
    }

    const rawModels = await this.host
      .listModelsForBackend(run.agent.backend)
      .catch(() => [] as CliModelOption[]);
    if (signal.aborted || this.disposed || this.host.isStopping) return false;

    const available = availableModelsForBackend(run.agent.backend, rawModels);
    const baseSettings: JobProposalTargetSettings = {
      backend: run.agent.backend,
      modelId: run.agent.modelId ?? null,
      claudeModel: run.agent.claudeModel ?? null,
      antigravityModel: run.agent.antigravityModel ?? null,
      codexModel: run.agent.codexModel ?? null,
      thinkingMode: run.agent.thinkingMode ?? 'default',
    };

    const opts = run.chainOptions;
    const approvalMode = resolveSafeApprovalMode(opts?.approvalMode, workspace);
    const idByNumber = new Map<number, string>();
    for (const job of validated.jobs) {
      idByNumber.set(job.number, `job_${job.number}`);
    }

    const chainJobs: JobInput[] = validated.jobs.map((job) => {
      const resolved = resolveJobProposalSettings(
        baseSettings,
        { proposedModel: job.proposedModel, proposedEffort: job.proposedEffort },
        available
      );
      return {
        id: idByNumber.get(job.number)!,
        title: job.title,
        prompt: job.prompt,
        dependsOn: job.after
          .map((depNum) => idByNumber.get(depNum))
          .filter((id): id is string => Boolean(id)),
        backend: resolved.backend,
        modelId: resolved.modelId,
        claudeModel: resolved.claudeModel,
        antigravityModel: resolved.antigravityModel,
        codexModel: resolved.codexModel,
        thinkingMode: resolved.thinkingMode,
        approvalMode,
        ...(opts?.enabledMcpServers ? { enabledMcpServers: [...opts.enabledMcpServers] } : {}),
      };
    });

    const createInput: CreateChainInput = {
      workspaceId: run.workspaceId,
      sourceSessionId: run.currentSessionId,
      title: `${planTitle} · ${phase.id}`,
      planLink: { slug: run.slug, phaseId: phase.id, planTitle },
      jobs: chainJobs,
      ...(opts?.allowParallel !== undefined ? { allowParallel: opts.allowParallel } : {}),
      ...(opts?.maxParallel !== undefined ? { maxParallel: opts.maxParallel } : {}),
      ...(opts?.autoResume !== undefined ? { autoResume: opts.autoResume } : {}),
      ...(opts?.allowAgentFallback !== undefined ? { allowAgentFallback: opts.allowAgentFallback } : {}),
      ...(opts?.fallbackAgents !== undefined ? { fallbackAgents: opts.fallbackAgents } : {}),
      ...(opts?.verifyCommand !== undefined ? { verifyCommand: opts.verifyCommand } : {}),
      ...(opts?.maxVerifyRetries !== undefined ? { maxVerifyRetries: opts.maxVerifyRetries } : {}),
      ...(opts?.allowSensitiveEdits !== undefined ? { allowSensitiveEdits: opts.allowSensitiveEdits } : {}),
    };

    let chain: JobChain;
    try {
      chain = this.host.chains.create(createInput);
    } catch (err) {
      this.stopRun(run, 'error', `Could not start job chain: ${errorMessage(err)}`, planTitle);
      return false;
    }

    run.jobsUsed += validated.jobs.length;
    run.currentChainId = chain.id;
    run.stage = 'running_chain';
    run.updatedAt = this.now();
    this.db.saveProjectPlanRun(run);
    this.notifyChanged(run.workspaceId, run.slug);
    return true;
  }

  private handleRunningChain(run: ProjectPlanRun, planTitle: string): boolean {
    const chain = run.currentChainId ? this.host.chains.get(run.currentChainId) : null;
    if (!chain) {
      this.stopRun(run, 'error', 'The active job chain was deleted or not found.', planTitle);
      return false;
    }

    if (chain.status === 'queued' || chain.status === 'running' || chain.status === 'waiting') {
      return false; // Wait for chain update event
    }

    if (chain.status === 'cancelled') {
      this.stopRun(run, 'chain_paused', 'The phase job chain was cancelled.', planTitle);
      return false;
    }

    if (chain.status === 'paused') {
      if (chain.pauseReason === 'usage_limit' && chain.autoResume && chain.resumeAt !== null) {
        return false; // Wait for JobChainRunner auto-resume (running-time limit still applies)
      }
      if (chain.pauseReason === 'merge_conflict') {
        const msg = chain.pauseMessage?.trim()
          ? `Phase job chain merge failed: ${chain.pauseMessage.trim()}`
          : 'Phase job chain paused due to a merge conflict.';
        this.stopRun(run, 'merge_failed', msg, planTitle);
        return false;
      }
      const detail = chain.pauseMessage?.trim();
      const reasonLabel = chain.pauseReason ?? 'paused';
      const msg = detail
        ? `Job chain paused (${reasonLabel}): ${detail}`
        : `Job chain paused (${reasonLabel}).`;
      this.stopRun(run, 'chain_paused', msg, planTitle);
      return false;
    }

    // chain.status === 'done': attach to Phase 17's review runner.
    run.stage = 'reviewing';
    run.updatedAt = this.now();
    this.db.saveProjectPlanRun(run);
    this.notifyChanged(run.workspaceId, run.slug);
    // Queue a microtask re-check in case ProjectPlanReviewRunner's chain listener runs right after ours.
    queueMicrotask(() => {
      if (!this.disposed && !this.host.isStopping) void this.driveRun(run.id);
    });
    return true;
  }

  private handleReviewing(run: ProjectPlanRun, planTitle: string): boolean {
    const review = this.findPhaseReview(run);
    if (!review) {
      return false; // Wait for ProjectPlanReviewRunner to create and persist the review
    }

    if (run.currentReviewId !== review.id) {
      run.currentReviewId = review.id;
      run.updatedAt = this.now();
      this.db.saveProjectPlanRun(run);
      this.notifyChanged(run.workspaceId, run.slug);
    }

    if (review.status === 'awaiting_approval') {
      this.stopRun(
        run,
        'unapproved_commands',
        `Phase ${run.currentPhaseId ?? review.phaseId} review requires approval of auto check command(s).`,
        planTitle
      );
      return false;
    }

    if (isActivePhaseReviewStatus(review.status)) {
      return false; // Still running auto checks, tester, reviewer, or fix chain
    }

    // Terminal review status ('clean' | 'stopped'): evaluate continuation strictly.
    run.stage = 'advancing';
    run.updatedAt = this.now();
    this.db.saveProjectPlanRun(run);
    this.notifyChanged(run.workspaceId, run.slug);
    return true;
  }

  private async handleAdvancing(
    run: ProjectPlanRun,
    workspace: Workspace,
    planFile: ProjectPlanFile,
    planTitle: string,
    signal: AbortSignal
  ): Promise<boolean> {
    const phaseId = run.currentPhaseId;
    const phase = phaseId ? planFile.plan.phases.find((p) => p.id === phaseId) ?? null : null;
    if (!phase) {
      const nextOpen = planFile.plan.phases.find((p) => p.status.state === 'open');
      if (!nextOpen) {
        this.completeRun(run, planTitle);
        return false;
      }
      this.advanceToPhase(run, nextOpen.id);
      return true;
    }

    const review = this.findPhaseReview(run);
    if (!review || isActivePhaseReviewStatus(review.status)) {
      run.stage = 'reviewing';
      run.updatedAt = this.now();
      this.db.saveProjectPlanRun(run);
      return false;
    }

    // Hard blockers that NEITHER `when-clean` NOR `always` may ever bypass:
    // (a) Any paused phase chain or merge failure.
    const pausedChain = this.phaseChains(run.workspaceId, run.slug, phase.id).find(
      (c) => c.status === 'paused'
    );
    if (review.stopReason === 'merge_failed' || pausedChain?.pauseReason === 'merge_conflict') {
      const msg =
        review.stopMessage?.trim() ||
        pausedChain?.pauseMessage?.trim() ||
        `Merge failed while completing ${phase.id}.`;
      this.stopRun(run, 'merge_failed', msg, planTitle);
      return false;
    }
    if (review.stopReason === 'fix_chain_paused' || pausedChain) {
      const msg =
        review.stopMessage?.trim() ||
        pausedChain?.pauseMessage?.trim() ||
        `A chain for ${phase.id} is paused.`;
      this.stopRun(run, 'chain_paused', msg, planTitle);
      return false;
    }

    // (b) Any unapproved `auto` command on the current phase.
    const currentUnapproved = findUnapprovedAutoChecks(
      this.db,
      run.workspaceId,
      run.slug,
      phase.checks,
      phase.id
    );
    if (currentUnapproved.length > 0) {
      this.stopRun(
        run,
        'unapproved_commands',
        `Phase ${phase.id} has ${currentUnapproved.length} unapproved auto command(s): ${currentUnapproved.map((u) => u.checkId).join(', ')}.`,
        planTitle
      );
      return false;
    }

    // (c) Any unresolved blocking "Needs you" item or waiting count above threshold.
    const gate = getNextPhaseGate(this.db, run.workspaceId, run.slug);
    if (gate.blocked) {
      this.stopRun(
        run,
        gate.blockingCount > 0 ? 'blocking_needs_you' : 'needs_you_threshold',
        gate.reasons.join(' '),
        planTitle
      );
      return false;
    }

    // `when-clean` requires a clean review; `wait` also lets the user decide before an unclean
    // phase is marked done; `always` allows non-blocking open problems.
    const unclean =
      phase.continueMode === 'when-clean' ||
      (phase.continueMode === 'wait' && phase.status.state !== 'done');
    if (unclean && !review.clean) {
      this.stopRun(
        run,
        'review_not_clean',
        review.stopMessage?.trim() || `Phase ${phase.id} review did not finish clean.`,
        planTitle
      );
      return false;
    }

    // Mark finished phase `done` (idempotent if already marked done before a restart).
    let latestPlan = planFile;
    if (phase.status.state !== 'done') {
      try {
        await this.host.markPhaseDone(run.workspaceId, run.slug, phase.id, planFile.revision);
      } catch (err) {
        if (signal.aborted || this.disposed || this.host.isStopping) return false;
        this.stopRun(
          run,
          'error',
          `Could not mark ${phase.id} as done: ${errorMessage(err)}`,
          planTitle
        );
        return false;
      }
      if (signal.aborted || this.disposed || this.host.isStopping) return false;
      const refreshed = this.safeReadPlan(workspace.path, run);
      if (!refreshed) return false;
      latestPlan = refreshed;
    }

    const nextOpen = latestPlan.plan.phases.find((p) => p.status.state === 'open');
    if (!nextOpen) {
      this.completeRun(run, latestPlan.plan.title || planTitle);
      return false;
    }

    if (phase.continueMode === 'wait') {
      this.stopRun(
        run,
        'phase_wait',
        `Phase ${phase.id} finished; waiting for your confirmation before starting ${nextOpen.id}.`,
        latestPlan.plan.title || planTitle
      );
      return false;
    }

    // Hard blocker (b) for the upcoming phase before proposing updates or drafting jobs.
    const nextUnapproved = findUnapprovedAutoChecks(
      this.db,
      run.workspaceId,
      run.slug,
      nextOpen.checks,
      nextOpen.id
    );
    if (nextUnapproved.length > 0) {
      this.stopRun(
        run,
        'unapproved_commands',
        `Next phase ${nextOpen.id} has ${nextUnapproved.length} unapproved auto command(s): ${nextUnapproved.map((u) => u.checkId).join(', ')}.`,
        latestPlan.plan.title || planTitle
      );
      return false;
    }

    const settings = this.db.getProjectPlanSettings(run.workspaceId, run.slug);
    if (settings.proposePlanUpdates && this.options.proposeBetweenPhases) {
      run.stage = 'proposing_updates';
      run.updatedAt = this.now();
      this.db.saveProjectPlanRun(run);
      this.notifyChanged(run.workspaceId, run.slug);
      return true;
    }

    this.advanceToPhase(run, nextOpen.id);
    return true;
  }

  private async handleProposingUpdates(
    run: ProjectPlanRun,
    planFile: ProjectPlanFile,
    planTitle: string,
    signal: AbortSignal
  ): Promise<boolean> {
    const afterPhaseId = run.currentPhaseId;
    // Restart idempotency: if a pending proposal already exists for this run & phase, stop immediately.
    const existingPending = this.db
      .listProjectPlanProposals({ workspaceId: run.workspaceId, slug: run.slug, status: 'pending' })
      .find((p) => p.runId === run.id && (!afterPhaseId || p.afterPhaseId === afterPhaseId));
    if (existingPending) {
      this.stopRun(
        run,
        'plan_update_proposed',
        existingPending.summary?.trim() ||
          `Proposed plan updates after ${existingPending.afterPhaseId}.`,
        planTitle
      );
      return false;
    }

    const nextOpen = planFile.plan.phases.find((p) => p.status.state === 'open');
    if (!nextOpen) {
      this.completeRun(run, planTitle);
      return false;
    }

    const settings = this.db.getProjectPlanSettings(run.workspaceId, run.slug);
    if (settings.proposePlanUpdates && this.options.proposeBetweenPhases && afterPhaseId) {
      let proposal: ProjectPlanUpdateProposal | null | undefined;
      try {
        proposal = await this.options.proposeBetweenPhases({
          workspaceId: run.workspaceId,
          slug: run.slug,
          afterPhaseId,
          run,
          planFile,
          review: this.findPhaseReview(run),
        });
      } catch (err) {
        if (signal.aborted || this.disposed || this.host.isStopping) return false;
        this.stopRun(
          run,
          'error',
          `Plan update proposal failed: ${errorMessage(err)}`,
          planTitle
        );
        return false;
      }

      if (signal.aborted || this.disposed || this.host.isStopping) return false;

      if (proposal && proposal.status === 'pending' && proposal.diff.trim().length > 0) {
        if (!this.db.getProjectPlanProposal(proposal.id)) {
          this.db.saveProjectPlanProposal(proposal);
        }
        this.stopRun(
          run,
          'plan_update_proposed',
          proposal.summary?.trim() ||
            `Proposed plan updates after ${proposal.afterPhaseId} (${proposal.changedPhaseIds.join(', ')}).`,
          planTitle
        );
        return false;
      }
    }

    this.advanceToPhase(run, nextOpen.id);
    return true;
  }

  // ---- Verification & lookup helpers ----

  private verifyCompletedJobListTurn(
    sessionId: string
  ): { ok: true; reply: string } | { ok: false; error: string } {
    const outcome = this.turnOutcomes.get(sessionId);
    if (outcome?.kind === 'error') {
      return { ok: false, error: `Job-list turn failed: ${outcome.error}` };
    }
    if (outcome?.kind === 'complete' && outcome.status !== 'completed') {
      return { ok: false, error: `Job-list turn did not complete (${outcome.status}).` };
    }

    const messages = this.db.listMessages(sessionId, true);
    const trackedTurnId = this.sessionTurnIds.get(sessionId) ?? outcome?.turnId ?? null;
    const latestMessageTurnId = [...messages].reverse().find((m) => m.turnId)?.turnId ?? null;
    const targetTurnId = trackedTurnId ?? latestMessageTurnId;

    const failures = this.db.listTurnFailures(sessionId);
    const relevantFailure = targetTurnId
      ? failures.find((f) => f.turnId === targetTurnId)
      : failures.at(-1);
    if (relevantFailure) {
      const reason = relevantFailure.error?.trim() || relevantFailure.details?.reason || 'failed';
      return { ok: false, error: `Job-list turn failed (${reason}).` };
    }

    const assistantMessages = targetTurnId
      ? messages.filter((m) => m.role === 'assistant' && m.turnId === targetTurnId)
      : messages.filter((m) => m.role === 'assistant').slice(-1);
    const reply = assistantMessages
      .map((m) => m.content.trim())
      .filter((c) => c.length > 0)
      .join('\n\n');

    if (!reply) {
      return { ok: false, error: 'Job-list turn produced no assistant reply.' };
    }

    return { ok: true, reply };
  }

  private resolveCurrentOpenPhase(
    run: ProjectPlanRun,
    planFile: ProjectPlanFile,
    planTitle: string
  ): ProjectPlanPhase | null {
    const current = run.currentPhaseId
      ? planFile.plan.phases.find((p) => p.id === run.currentPhaseId) ?? null
      : null;
    if (current && current.status.state === 'open') {
      return current;
    }
    const nextOpen = planFile.plan.phases.find((p) => p.status.state === 'open');
    if (!nextOpen) {
      this.completeRun(run, planTitle);
      return null;
    }
    this.advanceToPhase(run, nextOpen.id);
    return nextOpen;
  }

  private findPhaseReview(run: ProjectPlanRun): PhaseReviewRun | null {
    if (run.currentReviewId) {
      const byId = this.db.getProjectPlanReview(run.currentReviewId);
      if (byId) return byId;
    }
    if (run.currentChainId) {
      const byTrigger = this.db.getProjectPlanReviewByTriggerChain(run.currentChainId);
      if (byTrigger) return byTrigger;
    }
    if (run.currentPhaseId) {
      const latest = this.db.listProjectPlanReviews({
        workspaceId: run.workspaceId,
        slug: run.slug,
        phaseId: run.currentPhaseId,
      })[0];
      if (latest && (latest.createdAt >= run.startedAt || isActivePhaseReviewStatus(latest.status))) {
        return latest;
      }
    }
    return null;
  }

  private phaseChains(workspaceId: string, slug: string, phaseId: string): JobChain[] {
    return this.host.chains
      .list(workspaceId)
      .filter((c) => c.planLink?.slug === slug && c.planLink?.phaseId === phaseId)
      .sort((a, b) => b.createdAt - a.createdAt);
  }

  private safeReadPlan(workspacePath: string, run: ProjectPlanRun): ProjectPlanFile | null {
    try {
      const file = readPlan(workspacePath, run.slug);
      if (!file) {
        this.stopRun(run, 'error', 'Plan file was removed.', run.slug);
        return null;
      }
      return file;
    } catch (err) {
      this.stopRun(run, 'error', `Could not read plan file: ${errorMessage(err)}`, run.slug);
      return null;
    }
  }

  private checkTimeLimit(run: ProjectPlanRun, planTitle: string): boolean {
    const limitMs = Math.max(1, run.maxRunningMinutes) * 60_000;
    const elapsed = currentRunningMs(run, this.now());
    if (elapsed >= limitMs) {
      this.stopRun(
        run,
        'limit_time',
        `Reached the plan running-time limit (${run.maxRunningMinutes} min).`,
        planTitle
      );
      this.haltPhaseWork(run);
      return true;
    }
    return false;
  }

  /** Pauses what the run started, so nothing keeps spending time or quota past the limit. */
  private haltPhaseWork(run: ProjectPlanRun): void {
    const phaseId = run.currentPhaseId;
    if (!phaseId) return;
    const attempt = (fn: () => unknown) => {
      try {
        void Promise.resolve(fn()).catch(() => {});
      } catch {
        // Already settled or gone
      }
    };

    const sessionId = run.currentSessionId;
    if (sessionId && this.host.isRunning(sessionId)) attempt(() => this.host.abortTurn?.(sessionId));

    for (const chain of this.phaseChains(run.workspaceId, run.slug, phaseId)) {
      if (chain.status === 'running' || chain.status === 'waiting' || chain.status === 'paused') {
        if (chain.autoResume) attempt(() => this.host.chains.update?.(chain.id, { autoResume: false }));
        if (chain.status !== 'paused') attempt(() => this.host.chains.pause?.(chain.id));
      } else if (chain.status === 'queued') {
        attempt(() => this.host.chains.cancel?.(chain.id)); // A queued chain cannot be paused
      }
    }

    // A review that is fixing stops itself when its chain pauses.
    const review = this.db.listProjectPlanReviews({
      workspaceId: run.workspaceId,
      slug: run.slug,
      phaseId,
      activeOnly: true,
    })[0];
    if (review && review.status !== 'fixing') {
      attempt(() => this.host.cancelReview?.(run.workspaceId, run.slug, phaseId));
    }
  }

  private advanceToPhase(run: ProjectPlanRun, nextPhaseId: string): void {
    const now = this.now();
    flushActiveTime(run, now);
    run.currentPhaseId = nextPhaseId;
    run.currentSessionId = null;
    run.currentChainId = null;
    run.currentReviewId = null;
    run.stage = 'drafting_jobs';
    run.updatedAt = now;
    this.db.saveProjectPlanRun(run);
    this.notifyChanged(run.workspaceId, run.slug);
  }

  private stopRun(
    run: ProjectPlanRun,
    reason: ProjectPlanRunStopReason,
    message: string,
    planTitle: string
  ): void {
    const now = this.now();
    flushActiveTime(run, now);
    run.status = 'stopped';
    run.stage = null;
    run.stopReason = reason;
    run.stopMessage = message;
    run.activeSince = null;
    run.finishedAt = now;
    run.updatedAt = now;
    this.db.saveProjectPlanRun(run);

    if (reason !== 'user') {
      this.emitPushAlert({
        kind: 'plan_needs_you',
        workspaceId: run.workspaceId,
        slug: run.slug,
        reason,
        planTitle,
        ...(run.currentPhaseId ? { phaseId: run.currentPhaseId } : {}),
        body: message,
      });
    }
    this.notifyChanged(run.workspaceId, run.slug);
  }

  private completeRun(run: ProjectPlanRun, planTitle: string): void {
    const now = this.now();
    flushActiveTime(run, now);
    run.status = 'completed';
    run.stage = null;
    run.stopReason = null;
    run.stopMessage = null;
    run.activeSince = null;
    run.finishedAt = now;
    run.updatedAt = now;
    this.db.saveProjectPlanRun(run);

    this.emitPushAlert({
      kind: 'plan_finished',
      workspaceId: run.workspaceId,
      slug: run.slug,
      planTitle,
    });
    this.notifyChanged(run.workspaceId, run.slug);
  }

  private notifyChanged(workspaceId: string, slug: string): void {
    try {
      this.options.onChanged?.(workspaceId, slug);
    } catch {
      // Ignore listener errors
    }
  }

  private emitPushAlert(event: PushAlertEvent): void {
    try {
      this.options.onPushAlert?.(event);
    } catch {
      // Ignore listener errors
    }
    for (const listener of this.pushListeners) {
      try {
        listener(event);
      } catch {
        // Ignore listener errors
      }
    }
  }
}
