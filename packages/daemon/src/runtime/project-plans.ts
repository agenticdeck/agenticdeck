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
  type GitService,
  type PlanGitResult,
  type PlanPhaseAction,
  type ProjectPlanChangedEvent,
  type ProjectPlanDetail,
  type ProjectPlanSummary,
  type PlanChatRef,
  type ProjectPlanChatView as SharedPlanChatView,
  type ProjectPlanFile,
  type ProjectPlanStatus,
  type Session,
  type StoredMessage,
  type TurnFileRegistry,
  type Workspace,
} from '@local-code/core';
import type { LocalCodeDatabase, ProjectPlanChat } from '../db/database.js';
import { createAgentChat, type ChatAgent } from './agent-chat.js';
import { sanitizeChainPlanLink, type ChainPlanLink } from './chain-plan-link.js';
import type { JobChain, JobChainEvent, TurnSettled } from './job-chains.js';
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
import { DRAFT_PLAN_NOTE, draftPrompt, extractPlanBlock, jobListNote, jobListPrompt, savedPlanNote } from './project-plan-prompts.js';
import { ProjectPlanViews } from './project-plan-views.js';

export type ProjectPlanChatView = ProjectPlanChat & SharedPlanChatView;

export type { PlanPhaseAction, ProjectPlanChangedEvent };

/** What the service needs from `SessionManager` (kept narrow to avoid an import cycle). */
export interface ProjectPlanHost {
  readonly git: GitService;
  readonly credentials: { getGitHubToken(): Promise<string | null> };
  readonly turnFiles: Pick<TurnFileRegistry, 'inFolder'>;
  readonly chains: {
    list(workspaceId?: string): JobChain[];
    subscribe(listener: (event: JobChainEvent) => void): () => void;
  };
  withGitLock<T>(key: string, fn: () => Promise<T>): Promise<T>;
  isRunning(sessionId: string): boolean;
  subscribe(listener: (event: AgentEvent) => void): () => void;
  onTurnSettled(listener: (s: TurnSettled) => void): () => void;
  startTurn(sessionId: string, prompt: string): Promise<{ turnId: string; userMessage: StoredMessage }>;
}

export class ProjectPlanService {
  private readonly listeners = new Set<(event: ProjectPlanChangedEvent) => void>();
  /** Last state told to the windows, per workspace and plan: only compared, never read as state. */
  private readonly told = new Map<string, Map<string, string>>();

  private readonly views: ProjectPlanViews;

  constructor(
    private readonly db: LocalCodeDatabase,
    private readonly host: ProjectPlanHost
  ) {
    this.views = new ProjectPlanViews(db, host);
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

  subscribe(listener: (event: ProjectPlanChangedEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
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
    const earlier = plan.phases.slice(0, plan.phases.indexOf(phase)).find((p) => p.state !== 'done' && p.state !== 'skipped');
    if (earlier) throw refuse(`Phases run in order: finish or skip ${earlier.id} first.`);
    const title = `Jobs: ${oneLine(plan.title)} · ${phaseId}`;
    return this.openChat(workspaceId, agent, title, jobListPrompt(oneLine(plan.title), phase), { kind: 'jobs', slug, phaseId });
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
   * How a turn of this chat runs, or null for an ordinary chat. A job-list chat is always
   * read-only, a drafting chat until its plan is saved.
   */
  turnRules(sessionId: string): { readOnly: boolean; note: string } | null {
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
