/**
 * Plans (docs/PLANS.md): plan files, the chats that draft them or write a phase's job list, and the
 * state of each phase. The file holds goals, checks and finished phases; the database only links chats.
 */
import {
  parseProjectPlan,
  projectPlanDiff,
  ProjectPlanWriteError,
  runGit,
  setProjectPlanPhaseStatus,
  type AgentEvent,
  type ApprovedPlanCommand,
  type CliModelOption,
  type GitService,
  type MessageAttachment,
  type ModelInfo,
  type NeedsYouItem,
  type PhaseReviewRun,
  type PlanAttentionSummary,
  type PlanGitResult,
  type PlanPhaseAction,
  type ProjectPlanChangedEvent,
  type ProjectPlanDetail,
  type ProjectPlanRun,
  type ProjectPlanRunAgent,
  type ProjectPlanSettings,
  type ProjectPlanSummary,
  type ProjectPlanUpdateProposal,
  type PlanChatRef,
  type ProjectPlanChatView as SharedPlanChatView,
  type ProjectPlanFile,
  type ProjectPlanStatus,
  type SandboxConfig,
  type Session,
  type SessionBackend,
  type StoredMessage,
  type TurnFileRegistry,
  type UnapprovedPlanCommand,
  type Workspace,
} from '@local-code/core';
import type { LocalCodeDatabase, ProjectPlanChat } from '../db/database.js';
import { createAgentChat, type ChatAgent } from './agent-chat.js';
import { sanitizeChainPlanLink, type ChainPlanLink } from './chain-plan-link.js';
import { ChainError, type CreateChainInput, type JobChain, type JobChainEvent, type TurnSettled } from './job-chains.js';
import { findUnapprovedAutoChecks } from './project-plan-auto-checks.js';
import {
  ProjectPlanAutoRunner,
  type ProjectPlanAutoRunnerOptions,
  type StartHandsOffInput,
} from './project-plan-auto-runner.js';
import {
  commitPlan,
  findPlanFile,
  newPlanSlug,
  planPath,
  preparePlanContent,
  ProjectPlanError,
  readPlan,
  staleError,
  writePlan,
} from './project-plan-files.js';
import {
  answerNeedsYouItem,
  getNextPhaseGate,
  listPlanAttention,
  NeedsYouError,
  type NeedsYouAction,
} from './project-plan-needs-you.js';
import { DRAFT_PLAN_NOTE, draftPrompt, extractPlanBlock, jobListNote, jobListPrompt, savedPlanNote } from './project-plan-prompts.js';
import { buildPhaseReport, type BuiltPhaseReport } from './project-plan-report.js';
import {
  ProjectPlanReviewRunner,
  type ProjectPlanReviewRunnerOptions,
} from './project-plan-review-runner.js';
import { undoLatestFinishedPhase, type BuiltPhaseUndoResult } from './project-plan-undo.js';
import { ProjectPlanUpdateService } from './project-plan-updates.js';
import { ProjectPlanViews } from './project-plan-views.js';
import type { PushAlertEvent } from './push-notifications.js';

export type ProjectPlanChatView = ProjectPlanChat & SharedPlanChatView;

export type {
  BuiltPhaseReport,
  BuiltPhaseUndoResult,
  NeedsYouAction,
  PlanPhaseAction,
  ProjectPlanChangedEvent,
  StartHandsOffInput,
};

/** What the service needs from `SessionManager` (kept narrow to avoid an import cycle). */
export interface ProjectPlanHost {
  readonly git: GitService;
  readonly credentials: { getGitHubToken(): Promise<string | null> };
  readonly turnFiles: Pick<TurnFileRegistry, 'inFolder'>;
  readonly processes: {
    list(workspacePath?: string): Array<{ id: string }>;
    stop(id: string): boolean;
  };
  readonly chains: {
    list(workspaceId?: string): JobChain[];
    get(id: string): JobChain | null;
    create(input: CreateChainInput): JobChain;
    cancel(id: string): JobChain;
    subscribe(listener: (event: JobChainEvent) => void): () => void;
  };
  withGitLock<T>(key: string, fn: () => Promise<T>): Promise<T>;
  isBackendAvailable(backend: SessionBackend): Promise<boolean>;
  listModelsForBackend(backend: SessionBackend): Promise<CliModelOption[] | ModelInfo[]>;
  getReadyWorkspaceSandbox(workspaceId: string): Promise<SandboxConfig | undefined>;
  isRunning(sessionId: string): boolean;
  abortTurn(sessionId: string): boolean;
  subscribe(listener: (event: AgentEvent) => void): () => void;
  onTurnSettled(listener: (s: TurnSettled) => void): () => void;
  startTurn(
    sessionId: string,
    prompt: string,
    overrideModelId?: string,
    attachments?: MessageAttachment[],
    options?: { modelNote?: string; readOnly?: boolean; cwd?: string }
  ): Promise<{ turnId: string; userMessage: StoredMessage }>;
  readonly isStopping?: boolean;
}

export class ProjectPlanService {
  private readonly listeners = new Set<(event: ProjectPlanChangedEvent) => void>();
  private readonly notificationListeners = new Set<(event: PushAlertEvent) => void>();
  private readonly reviewChangeListeners = new Set<(workspaceId: string, slug: string) => void>();
  /** Last state told to the windows, per workspace and plan: only compared, never read as state. */
  private readonly told = new Map<string, Map<string, string>>();

  private readonly views: ProjectPlanViews;
  readonly reviews: ProjectPlanReviewRunner;
  readonly updates: ProjectPlanUpdateService;
  readonly autoRunner: ProjectPlanAutoRunner;

  constructor(
    private readonly db: LocalCodeDatabase,
    private readonly host: ProjectPlanHost,
    reviewOptions?: Omit<ProjectPlanReviewRunnerOptions, 'onChanged'>,
    autoRunnerOptions?: Omit<ProjectPlanAutoRunnerOptions, 'onChanged' | 'onPushAlert' | 'proposeBetweenPhases'>
  ) {
    this.views = new ProjectPlanViews(db, host);
    this.reviews = new ProjectPlanReviewRunner(db, host, {
      ...reviewOptions,
      onChanged: (workspaceId, slug) => {
        this.emitReviewChanged(workspaceId, slug);
        this.notifyPlanChanged(workspaceId, slug);
      },
    });
    this.updates = new ProjectPlanUpdateService(db, host, {
      onChanged: (workspaceId, slug) => this.notifyPlanChanged(workspaceId, slug),
    });
    this.autoRunner = new ProjectPlanAutoRunner(
      db,
      {
        chains: host.chains,
        cancelReview: (workspaceId, slug, phaseId) => this.reviews.cancelReview(workspaceId, slug, phaseId),
        subscribe: (listener) => host.subscribe(listener),
        onTurnSettled: (listener) => host.onTurnSettled(listener),
        isRunning: (sessionId) => host.isRunning(sessionId),
        abortTurn: (sessionId) => host.abortTurn(sessionId),
        startJobList: (workspaceId, slug, phaseId, agent) =>
          this.startJobList(workspaceId, slug, phaseId, agent),
        markPhaseDone: (workspaceId, slug, phaseId, revision) =>
          this.setPhase(workspaceId, slug, phaseId, 'done', revision),
        listModelsForBackend: (backend) => host.listModelsForBackend(backend),
        subscribeReviewChanges: (listener) => {
          this.reviewChangeListeners.add(listener);
          return () => {
            this.reviewChangeListeners.delete(listener);
          };
        },
        get isStopping() {
          return host.isStopping;
        },
      },
      {
        ...autoRunnerOptions,
        onChanged: (workspaceId, slug) => this.notifyPlanChanged(workspaceId, slug),
        onPushAlert: (event) => this.emitNotification(event),
        proposeBetweenPhases: async ({ workspaceId, slug, afterPhaseId, run, planFile, review }) => {
          const result = await this.updates.proposeUpdates(workspaceId, slug, {
            afterPhaseId,
            agent: runAgentToChatAgent(run.agent),
            runId: run.id,
            planFile,
            review,
          });
          return result.proposal;
        },
      }
    );
    host.subscribe((event) => {
      if (event.type !== 'session_status') return;
      const chat = this.db.getProjectPlanChat(event.sessionId);
      if (chat?.kind === 'jobs') this.refresh(chat.workspaceId);
    });
    // Any turn may have changed a plan file, itself or through a pull
    host.onTurnSettled(({ sessionId }) => {
      const session = this.db.getSession(sessionId);
      if (session) this.refresh(session.workspaceId);
    });
    host.chains.subscribe((event) => {
      if (event.type === 'job_chain_deleted') this.refreshKnown();
      else if (event.chain.planLink) this.refresh(event.chain.workspaceId);
    });
  }

  /**
   * Recovers interrupted phase reviews first (cleaning up orphaned tester worktrees),
   * then resumes active hands-off plan runs without double-starting phases or reviews.
   */
  async start(): Promise<void> {
    await this.reviews.start();
    await this.autoRunner.start();
  }

  /** Stops hands-off timers, in-flight update checks, and active phase reviews/testers cleanly. */
  async dispose(): Promise<void> {
    this.autoRunner.dispose();
    this.updates.dispose();
    await this.reviews.dispose();
  }

  subscribe(listener: (event: ProjectPlanChangedEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Subscribes to plan push alerts (`plan_needs_you`, `plan_finished`) emitted by the hands-off runner. */
  subscribeNotifications(listener: (event: PushAlertEvent) => void): () => void {
    this.notificationListeners.add(listener);
    return () => {
      this.notificationListeners.delete(listener);
    };
  }

  // ---- Reading ----

  list(workspaceId: string): { plans: ProjectPlanSummary[]; drafts: PlanChatRef[] } {
    const plans = this.views.summaries(this.views.workspace(workspaceId));
    const drafts = this.db.listProjectPlanChats(workspaceId).filter((c) => c.kind === 'draft' && c.slug === null);
    return { plans, drafts: this.views.chatRefs(drafts) };
  }

  get(workspaceId: string, slug: string): ProjectPlanDetail {
    const workspace = this.views.workspace(workspaceId);
    return this.views.detail(workspace, slug, this.views.requirePlan(workspace, slug));
  }

  /** The plan link of a chat with the plan it drafted, or null for an ordinary chat. */
  chat(sessionId: string): ProjectPlanChatView | null {
    const link = this.db.getProjectPlanChat(sessionId);
    if (!link || !this.db.getSession(sessionId)) return null;
    if (link.kind !== 'draft') {
      return { ...link, planLink: this.chainLink(sessionId) ?? null, draft: null, current: null, diff: null };
    }
    const file = link.slug ? readPlan(this.views.workspace(link.workspaceId).path, link.slug) : null;
    const found = this.views.newestReply(sessionId, extractPlanBlock);
    let draft: ProjectPlanChatView['draft'] = null;
    if (found) {
      try {
        draft = { messageId: found.message.id, content: preparePlanContent(found.value, file) };
      } catch (err) {
        if (!(err instanceof ProjectPlanError)) throw err;
        draft = { messageId: found.message.id, content: found.value, problem: err.message };
      }
    }
    const current = file && { slug: link.slug!, content: file.content, revision: file.revision };
    const diff = current && draft && !draft.problem ? projectPlanDiff(planPath(current.slug), current.content, draft.content) : null;
    return { ...link, planLink: null, draft, current, diff };
  }

  /** The phase a chain made from this chat is linked to: job-list chats whose phase is still in the file. */
  chainLink(sessionId: unknown): ChainPlanLink | undefined {
    const link = typeof sessionId === 'string' ? this.db.getProjectPlanChat(sessionId) : null;
    if (link?.kind !== 'jobs') return undefined;
    try {
      const workspace = this.db.getWorkspace(link.workspaceId);
      const file = workspace && readPlan(workspace.path, link.slug!);
      if (!file?.plan.phases.some((p) => p.id === link.phaseId)) return undefined;
      const raw = { slug: link.slug, phaseId: link.phaseId, planTitle: file.plan.title || link.slug };
      return sanitizeChainPlanLink(raw) ?? undefined;
    } catch {
      return undefined; // An unreadable plan must not stop the chain
    }
  }

  // ---- Changing plan files ----

  /**
   * Writes a plan. With `slug`, or from a chat that already saved one, that file is updated and
   * `revision` must be the one it was read at; otherwise a new file is created. Without `content`,
   * the plan in the chat's newest reply is saved.
   */
  async save(
    workspaceId: string,
    input: { content?: string; slug?: string; revision?: string; sessionId?: string }
  ): Promise<{ plan: ProjectPlanDetail; git: PlanGitResult }> {
    const workspace = this.views.workspace(workspaceId);
    const raw = input.content ?? (input.sessionId ? this.views.newestReply(input.sessionId, extractPlanBlock)?.value : undefined);
    if (raw === undefined) throw new ProjectPlanError('There is no plan to save in this chat yet.', 409);
    return this.change(workspace, () => {
      // Read under the lock: saving twice from one chat must not create two plans
      const link = input.sessionId ? this.db.getProjectPlanChat(input.sessionId) : null;
      if (input.sessionId && (link?.kind !== 'draft' || link.workspaceId !== workspaceId)) {
        throw new ProjectPlanError('This chat does not draft a plan in this folder.');
      }
      if (input.slug && link?.slug && input.slug !== link.slug) {
        throw new ProjectPlanError(`This chat belongs to another plan (${planPath(link.slug)}).`);
      }
      const target = input.slug ?? link?.slug ?? null;
      const current = target ? readPlan(workspace.path, target) : null;
      if (current && current.revision !== input.revision) throw staleError();
      // A chat's own plan that was deleted meanwhile is written again
      if (target && !current && target !== link?.slug) throw new ProjectPlanError('Plan not found.', 404);
      const content = preparePlanContent(raw, current);
      const slug = target ?? newPlanSlug(workspace.path, parseProjectPlan(content).title);
      const file = current?.content === content ? current : writePlan(workspace.path, slug, content);
      if (link && link.slug !== slug) this.db.setProjectPlanChatSlug(link.sessionId, slug);
      return { slug, file, message: `${current ? 'Update' : 'Add'} plan "${oneLine(file.plan.title || slug)}"` };
    });
  }

  /** Mark as done, Skip or Reopen: changes only the phase's status line. */
  async setPhase(
    workspaceId: string,
    slug: string,
    phaseId: string,
    action: PlanPhaseAction,
    revision: string
  ): Promise<{ plan: ProjectPlanDetail; git: PlanGitResult }> {
    const workspace = this.views.workspace(workspaceId);
    return this.change(workspace, async () => {
      const before = this.views.requirePlan(workspace, slug);
      if (before.revision !== revision) throw staleError();
      const phase = this.views.requirePhase(this.views.detail(workspace, slug, before), phaseId);
      if (action !== 'reopen' && phase.state === 'running') {
        throw new ProjectPlanError(`A job chain of ${phaseId} is still running. Wait for it or cancel it first.`, 409);
      }
      const status = await phaseStatus(workspace.path, action);
      try {
        const file = setProjectPlanPhaseStatus(findPlanFile(workspace.path, slug) ?? '', phaseId, status, revision);
        const verb = { done: `Mark ${phaseId} as done`, skip: `Skip ${phaseId}`, reopen: `Reopen ${phaseId}` }[action];
        return { slug, file, message: `${verb} in plan "${oneLine(file.plan.title || slug)}"` };
      } catch (err) {
        if (!(err instanceof ProjectPlanWriteError)) throw err;
        if (err.code === 'stale') throw staleError();
        throw new ProjectPlanError(err.message, 409);
      }
    });
  }

  /** Runs a file change, its commit and the push under the folder's git lock, so no other commit picks it up. */
  private async change(
    workspace: Workspace,
    write: () => Change | Promise<Change>
  ): Promise<{ plan: ProjectPlanDetail; git: PlanGitResult }> {
    const token = workspace.autoPush ? await this.host.credentials.getGitHubToken().catch(() => null) : null;
    const { slug, git } = await this.host.withGitLock(workspace.path, async () => {
      const { slug, message } = await write();
      const turns = this.host.turnFiles.inFolder(workspace.path);
      return { slug, git: await commitPlan(this.host.git, workspace, slug, message, { token, turns }) };
    });
    this.refresh(workspace.id);
    // Read again: a push that had to rebase may have brought in a newer version
    return { plan: this.get(workspace.id, slug), git };
  }

  // ---- Chats ----

  /** Opens a chat that drafts a plan from a goal, an existing document of the project, or both. */
  async startDraft(
    workspaceId: string,
    input: { goal?: string; document?: string; agent: ChatAgent }
  ): Promise<{ session: Session; turnId: string }> {
    this.views.workspace(workspaceId);
    const goal = input.goal?.trim() ?? '';
    const document = input.document?.trim().replace(/\\/g, '/') || null;
    if (!goal && !document) throw new ProjectPlanError('Describe a goal or pick a document.');
    if (document && (/^(?:\/|[a-z]:)|[\u0000-\u001f]/i.test(document) || document.split('/').includes('..'))) {
      throw new ProjectPlanError('The document must be inside the project folder.');
    }
    const title = `Plan: ${oneLine(goal || document!)}`;
    return this.openChat(workspaceId, input.agent, title, draftPrompt(goal, document), { kind: 'draft', slug: null, phaseId: null });
  }

  /** Opens a read-only chat that writes the job list of the phase that is next in file order. */
  async startJobList(
    workspaceId: string,
    slug: string,
    phaseId: string,
    agent: ChatAgent
  ): Promise<{ session: Session; turnId: string }> {
    const plan = this.get(workspaceId, slug);
    const phase = this.views.requirePhase(plan, phaseId);
    const refuse = (why: string) => new ProjectPlanError(why, 409);
    if (plan.errors.length > 0) throw refuse(`Fix the plan file first: line ${plan.errors[0]!.line}: ${plan.errors[0]!.message}`);
    if (phase.state === 'done' || phase.state === 'skipped') throw refuse(`${phaseId} is already ${phase.state}. Reopen it first.`);
    if (phase.state === 'drafting-jobs') throw refuse(`A chat is already writing the jobs of ${phaseId}.`);
    if (phase.state === 'running' || phase.state === 'paused') throw refuse(`${phaseId} already has a job chain that is ${phase.state}.`);
    if (phase.state === 'reviewing') throw refuse(`${phaseId} is currently being reviewed. Wait for the review or cancel it first.`);
    const earlier = plan.phases.slice(0, plan.phases.indexOf(phase)).find((p) => p.state !== 'done' && p.state !== 'skipped');
    if (earlier) throw refuse(`Phases run in order: finish or skip ${earlier.id} first.`);
    const gate = plan.nextPhaseGate ?? getNextPhaseGate(this.db, workspaceId, slug);
    if (gate.blocked) throw refuse(gate.reasons.join(' '));
    const title = `Jobs: ${oneLine(plan.title)} · ${phaseId}`;
    return this.openChat(workspaceId, agent, title, jobListPrompt(oneLine(plan.title), phase), { kind: 'jobs', slug, phaseId });
  }

  // ---- Phase 17 settings, reviews & "Needs you" ----

  getSettings(workspaceId: string, slug: string): ProjectPlanSettings {
    const workspace = this.views.workspace(workspaceId);
    this.views.requirePlan(workspace, slug);
    return this.db.getProjectPlanSettings(workspaceId, slug);
  }

  updateSettings(
    workspaceId: string,
    slug: string,
    patch: Partial<ProjectPlanSettings>
  ): { settings: ProjectPlanSettings; plan: ProjectPlanDetail } {
    const workspace = this.views.workspace(workspaceId);
    this.views.requirePlan(workspace, slug);
    const settings = this.db.setProjectPlanSettings(workspaceId, slug, patch);
    this.notifyPlanChanged(workspaceId, slug);
    return { settings, plan: this.get(workspaceId, slug) };
  }

  approveCommands(
    workspaceId: string,
    slug: string,
    phaseId: string,
    commands?: readonly string[]
  ): { approved: ApprovedPlanCommand[]; plan: ProjectPlanDetail } {
    const { approved } = this.reviews.approveCommands(workspaceId, slug, phaseId, commands);
    return { approved, plan: this.get(workspaceId, slug) };
  }

  startReview(
    workspaceId: string,
    slug: string,
    phaseId: string
  ): { review: PhaseReviewRun; plan: ProjectPlanDetail } {
    const review = this.reviews.startReview(workspaceId, slug, phaseId);
    return { review, plan: this.get(workspaceId, slug) };
  }

  async cancelReview(
    workspaceId: string,
    slug: string,
    phaseId: string
  ): Promise<{ review: PhaseReviewRun; plan: ProjectPlanDetail }> {
    const review = await this.reviews.cancelReview(workspaceId, slug, phaseId);
    return { review, plan: this.get(workspaceId, slug) };
  }

  answerNeedsYou(
    workspaceId: string,
    slug: string,
    itemId: string,
    action: NeedsYouAction,
    note?: string
  ): { item: NeedsYouItem; chain: JobChain | null; plan: ProjectPlanDetail } {
    const workspace = this.views.workspace(workspaceId);
    this.views.requirePlan(workspace, slug);
    let result;
    try {
      result = answerNeedsYouItem(this.db, workspaceId, slug, itemId, action, note);
    } catch (err) {
      if (err instanceof NeedsYouError) throw new ProjectPlanError(err.message, err.status);
      throw err;
    }

    let item = result.item;
    let chain: JobChain | null = null;
    if (result.fixJobSpec) {
      try {
        const created = this.reviews.createFixChainForNeedsYou(workspaceId, slug, item, result.fixJobSpec);
        item = created.item;
        chain = created.chain;
      } catch (err) {
        if (err instanceof ChainError) throw new ProjectPlanError(err.message, err.status);
        throw err;
      }
    }

    this.notifyPlanChanged(workspaceId, slug);
    return { item, chain, plan: this.get(workspaceId, slug) };
  }

  listAttention(): PlanAttentionSummary[] {
    const workspaces = this.db.listWorkspaces();
    return listPlanAttention(this.db, workspaces, (workspace) => {
      const awaiting = this.db.listProjectPlanReviews({
        workspaceId: workspace.id,
        status: 'awaiting_approval',
      });
      const bySlug: Record<string, UnapprovedPlanCommand[]> = {};
      for (const review of awaiting) {
        try {
          const file = readPlan(workspace.path, review.slug);
          const phase = file?.plan.phases.find((p) => p.id === review.phaseId);
          if (!phase) continue;
          const cmds = findUnapprovedAutoChecks(this.db, workspace.id, review.slug, phase.checks, phase.id);
          if (cmds.length > 0) {
            bySlug[review.slug] = [...(bySlug[review.slug] ?? []), ...cmds];
          }
        } catch {
          // Folder or plan file unavailable
        }
      }
      return bySlug;
    });
  }

  // ---- Phase 18 hands-off runs, update proposals, reports & Undo ----

  startHandsOff(
    workspaceId: string,
    slug: string,
    input: StartHandsOffInput
  ): { run: ProjectPlanRun; plan: ProjectPlanDetail } {
    const run = this.autoRunner.startHandsOff(workspaceId, slug, input);
    return { run, plan: this.get(workspaceId, slug) };
  }

  stopHandsOff(
    workspaceId: string,
    slug: string,
    reason?: string
  ): { run: ProjectPlanRun; plan: ProjectPlanDetail } {
    const run = this.autoRunner.stopHandsOff(workspaceId, slug, reason);
    return { run, plan: this.get(workspaceId, slug) };
  }

  async requestUpdateProposal(
    workspaceId: string,
    slug: string,
    input: { afterPhaseId: string; agent: ChatAgent }
  ): Promise<{
    proposal: ProjectPlanUpdateProposal | null;
    hasChanges: boolean;
    rejectionReason?: string;
    plan: ProjectPlanDetail;
  }> {
    const result = await this.updates.proposeUpdates(workspaceId, slug, input);
    return { ...result, plan: this.get(workspaceId, slug) };
  }

  async acceptUpdateProposal(
    workspaceId: string,
    slug: string,
    proposalId: string,
    revision: string
  ): Promise<{ proposal: ProjectPlanUpdateProposal; plan: ProjectPlanDetail; git: PlanGitResult }> {
    const { proposal, git } = await this.updates.acceptProposal(workspaceId, slug, proposalId, revision);
    return { proposal, plan: this.get(workspaceId, slug), git };
  }

  rejectUpdateProposal(
    workspaceId: string,
    slug: string,
    proposalId: string
  ): { proposal: ProjectPlanUpdateProposal; plan: ProjectPlanDetail } {
    const proposal = this.updates.rejectProposal(workspaceId, slug, proposalId);
    return { proposal, plan: this.get(workspaceId, slug) };
  }

  getPhaseReport(workspaceId: string, slug: string, phaseId: string): Promise<BuiltPhaseReport> {
    return buildPhaseReport({
      db: this.db,
      workspaceId,
      slug,
      phaseId,
      chains: this.host.chains.list(workspaceId),
      isRunning: (sessionId) => this.host.isRunning(sessionId),
    });
  }

  async undoPhase(
    workspaceId: string,
    slug: string,
    phaseId: string,
    revision: string
  ): Promise<{ result: BuiltPhaseUndoResult; plan: ProjectPlanDetail }> {
    const activeRuns = this.db.listProjectPlanRuns({ workspaceId, slug, activeOnly: true });
    if (activeRuns.length > 0) {
      throw new ProjectPlanError(
        'A hands-off run is currently active for this plan. Stop it before undoing a phase.',
        409
      );
    }
    const result = await undoLatestFinishedPhase({
      db: this.db,
      host: this.host,
      workspaceId,
      slug,
      phaseId,
      revision,
    });
    if (result.ok) {
      this.notifyPlanChanged(workspaceId, slug);
    }
    return { result, plan: this.get(workspaceId, slug) };
  }

  private async openChat(
    workspaceId: string,
    agent: ChatAgent,
    title: string,
    prompt: string,
    link: Pick<ProjectPlanChat, 'kind' | 'slug' | 'phaseId'>
  ): Promise<{ session: Session; turnId: string }> {
    const session = createAgentChat(this.db, workspaceId, agent, title, 'ask');
    // Linked before its first turn, so that one is read-only too
    this.db.addProjectPlanChat({ sessionId: session.id, workspaceId, ...link, createdAt: Date.now() });
    try {
      const { turnId } = await this.host.startTurn(session.id, prompt);
      return { session: this.db.getSession(session.id)!, turnId };
    } catch (err) {
      this.db.deleteSession(session.id);
      throw err;
    }
  }

  /**
   * How a turn of this chat runs, or null for an ordinary chat. A job-list or update-proposal chat
   * is always read-only, a drafting chat until its plan is saved.
   */
  turnRules(sessionId: string): { readOnly: boolean; note: string } | null {
    const proposalRule = this.updates.turnRules(sessionId);
    if (proposalRule) return proposalRule;
    const link = this.db.getProjectPlanChat(sessionId);
    if (!link) return null;
    if (link.kind === 'draft') {
      return link.slug ? { readOnly: false, note: savedPlanNote(link.slug) } : { readOnly: true, note: DRAFT_PLAN_NOTE };
    }
    let file: ProjectPlanFile | null = null;
    try {
      const workspace = this.db.getWorkspace(link.workspaceId);
      file = workspace && readPlan(workspace.path, link.slug!);
    } catch {
      // Unreadable: the note says that the phase is gone, and the turn stays read-only
    }
    return { readOnly: true, note: jobListNote(link.slug!, file, link.phaseId!) };
  }

  // ---- Change events ----

  /** Compares every plan of a folder with what the windows last heard and reports the differences. */
  refresh(workspaceId: string): void {
    let plans: ProjectPlanSummary[];
    try {
      plans = this.views.summaries(this.views.workspace(workspaceId));
    } catch {
      return; // The folder or workspace is gone; opening the plans says why
    }
    const before = this.told.get(workspaceId) ?? new Map<string, string>();
    const now = new Map(plans.map((plan) => [plan.slug, JSON.stringify(plan)]));
    this.told.set(workspaceId, now);
    for (const plan of plans) {
      if (before.get(plan.slug) !== now.get(plan.slug)) this.emit({ type: 'project_plan_changed', workspaceId, slug: plan.slug, plan });
    }
    for (const slug of before.keys()) {
      if (!now.has(slug)) this.emit({ type: 'project_plan_changed', workspaceId, slug, plan: null });
    }
  }

  /** Emits a change event for one plan even when only review / Needs You / settings details changed. */
  notifyPlanChanged(workspaceId: string, slug: string): void {
    let plans: ProjectPlanSummary[];
    try {
      plans = this.views.summaries(this.views.workspace(workspaceId));
    } catch {
      return;
    }
    const now = new Map(plans.map((plan) => [plan.slug, JSON.stringify(plan)]));
    this.told.set(workspaceId, now);
    const plan = plans.find((p) => p.slug === slug) ?? null;
    this.emit({ type: 'project_plan_changed', workspaceId, slug, plan });
  }

  /** A chat or chain was deleted or restored: its phase may have changed. */
  refreshKnown(): void {
    for (const workspaceId of [...this.told.keys()]) this.refresh(workspaceId);
  }

  private emit(event: ProjectPlanChangedEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Ignore broken listener
      }
    }
  }

  private emitNotification(event: PushAlertEvent): void {
    for (const listener of this.notificationListeners) {
      try {
        listener(event);
      } catch {
        // Ignore broken listener
      }
    }
  }

  private emitReviewChanged(workspaceId: string, slug: string): void {
    for (const listener of this.reviewChangeListeners) {
      try {
        listener(workspaceId, slug);
      } catch {
        // Ignore broken listener
      }
    }
  }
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

interface Change {
  slug: string;
  file: ProjectPlanFile;
  message: string;
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, 100);
}

/** Today's date in local time, and for a finished phase the commit the folder is on. */
async function phaseStatus(cwd: string, action: PlanPhaseAction): Promise<ProjectPlanStatus> {
  if (action === 'reopen') return { state: 'open' };
  const now = new Date();
  const two = (n: number) => String(n).padStart(2, '0');
  const date = `${now.getFullYear()}-${two(now.getMonth() + 1)}-${two(now.getDate())}`;
  if (action === 'skip') return { state: 'skipped', date };
  const commit = await runGit(['rev-parse', '--short', 'HEAD'], { cwd }).then(({ stdout }) => stdout.trim(), () => '');
  return { state: 'done', date, ...(commit ? { commit } : {}) };
}
