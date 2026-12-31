/** Read side of plans: what a plan file, its chats, chains, reviews and Needs You items say together. */
import {
  evaluateNextPhaseGate,
  isActivePhaseReviewStatus,
  parseJobBlocks,
  type NeedsYouItem,
  type PhaseReviewRun,
  type PlanChatRef,
  type ProjectPlanDetail,
  type ProjectPlanPhaseState,
  type ProjectPlanPhaseView,
  type ProjectPlanSummary,
  type ProjectPlanFile,
  type ProjectPlanIssue,
  type ProjectPlanPhase,
  type StoredMessage,
  type Workspace,
} from '@local-code/core';
import type { LocalCodeDatabase, ProjectPlanChat } from '../db/database.js';
import type { JobChain } from './job-chains.js';
import { findUnapprovedAutoChecks } from './project-plan-auto-checks.js';
import { listPlanSlugs, planPath, ProjectPlanError, readPlan } from './project-plan-files.js';
import { derivePhaseState } from './project-plan-state.js';

export type { PlanChatRef, ProjectPlanDetail, ProjectPlanPhaseView, ProjectPlanSummary };

const ACTIVE_CHAIN_STATUSES = new Set(['queued', 'running', 'waiting', 'paused']);

interface Sources {
  chats: ProjectPlanChat[];
  allChains: JobChain[];
  chains: JobChain[];
  reviews: PhaseReviewRun[];
  needsYou: NeedsYouItem[];
}

export class ProjectPlanViews {
  constructor(
    private readonly db: LocalCodeDatabase,
    private readonly host: { readonly chains: { list(workspaceId?: string): JobChain[] }; isRunning(sessionId: string): boolean }
  ) {}

  workspace(id: string): Workspace {
    const workspace = this.db.getWorkspace(id);
    if (!workspace) throw new ProjectPlanError('Workspace not found.', 404);
    return workspace;
  }

  requirePlan(workspace: Workspace, slug: string): ProjectPlanFile {
    const file = readPlan(workspace.path, slug);
    if (!file) throw new ProjectPlanError('Plan not found.', 404);
    return file;
  }

  requirePhase(plan: ProjectPlanDetail, phaseId: string): ProjectPlanPhaseView {
    const phase = plan.phases.find((p) => p.id === phaseId);
    if (!phase) throw new ProjectPlanError(`The plan has no phase ${phaseId}.`, 404);
    return phase;
  }

  summaries(workspace: Workspace): ProjectPlanSummary[] {
    const sources = this.sources(workspace.id);
    return listPlanSlugs(workspace.path).flatMap((slug): ProjectPlanSummary[] => {
      const base = { slug, path: planPath(slug) };
      try {
        const file = readPlan(workspace.path, slug);
        if (!file) return [];
        const { title, errors, phases } = file.plan;
        const views = phases.map((p) => this.phaseView(workspace.id, slug, p, sources));
        return [{ ...base, title: title || slug, revision: file.revision, errors, phases: views.map(({ id, title, state }) => ({ id, title, state })) }];
      } catch (err) {
        return [{ ...base, title: slug, revision: '', errors: [], phases: [], problem: err instanceof Error ? err.message : String(err) }];
      }
    });
  }

  detail(workspace: Workspace, slug: string, file: ProjectPlanFile): ProjectPlanDetail {
    const sources = this.sources(workspace.id);
    const { title, intro, notes, errors, phases } = file.plan;
    const settings = this.db.getProjectPlanSettings(workspace.id, slug);
    const needsYou = sources.needsYou.filter((item) => item.slug === slug);
    const nextPhaseGate = evaluateNextPhaseGate(needsYou, settings.needsYouThreshold);
    const run = this.db.getLatestProjectPlanRun(workspace.id, slug);
    const proposals = this.db.listProjectPlanProposals({ workspaceId: workspace.id, slug });
    const latestDonePhaseId =
      [...phases].reverse().find((p) => p.status.state === 'done')?.id ?? null;
    const handsOffRunning = run?.status === 'running';
    return {
      slug,
      path: planPath(slug),
      title: title || slug,
      revision: file.revision,
      content: file.content,
      intro,
      notes,
      errors,
      phases: phases.map((phase) =>
        this.phaseView(workspace.id, slug, phase, sources, {
          latestDonePhaseId,
          handsOffRunning,
        })
      ),
      draftChats: this.chatRefs(sources.chats.filter((c) => c.kind === 'draft' && c.slug === slug)),
      settings,
      needsYou,
      nextPhaseGate,
      run,
      proposals,
      latestDonePhaseId,
    };
  }

  private sources(workspaceId: string): Sources {
    const allChains = this.host.chains.list(workspaceId);
    return {
      chats: this.db.listProjectPlanChats(workspaceId),
      allChains,
      chains: allChains.filter((c) => c.planLink),
      reviews: this.db.listProjectPlanReviews({ workspaceId }),
      needsYou: this.db.listPlanNeedsYouItems({ workspaceId }),
    };
  }

  private phaseView(
    workspaceId: string,
    slug: string,
    phase: ProjectPlanPhase,
    sources: Sources,
    undoContext?: { latestDonePhaseId: string | null; handsOffRunning: boolean }
  ): ProjectPlanPhaseView {
    const chats = sources.chats.filter((c) => c.kind === 'jobs' && c.slug === slug && c.phaseId === phase.id);
    const chains = sources.chains.filter((c) => c.planLink!.slug === slug && c.planLink!.phaseId === phase.id);
    const phaseReviews = sources.reviews.filter((r) => r.slug === slug && r.phaseId === phase.id);
    const review = phaseReviews[0] ?? null;
    const reviewing = phaseReviews.some((r) => isActivePhaseReviewStatus(r.status));
    const unapprovedCommands = findUnapprovedAutoChecks(this.db, workspaceId, slug, phase.checks, phase.id);
    const needsYou = sources.needsYou.filter((item) => item.slug === slug && item.phaseId === phase.id);
    const drafting = chats.some((c) => this.host.isRunning(c.sessionId));
    const lists = chats.flatMap(({ sessionId }) => {
      // shortcut: a list cut short by Stop counts as readable; check the turn's end before starting chains by itself (Phase 18).
      const found = this.newestReply(sessionId, (text) => (parseJobBlocks(text).length > 0 ? true : null));
      return found ? [{ sessionId, messageId: found.message.id, at: found.message.createdAt }] : [];
    });
    const newest = lists.sort((a, b) => b.at - a.at)[0];

    const fixChainIds = new Set<string>();
    for (const r of phaseReviews) {
      for (const id of r.fixChainIds) fixChainIds.add(id);
      for (const round of r.rounds) {
        if (round.fixChainId) fixChainIds.add(round.fixChainId);
      }
    }
    for (const item of needsYou) {
      if (item.fixChainId) fixChainIds.add(item.fixChainId);
    }
    const hasActiveChain = sources.allChains.some(
      (c) =>
        ACTIVE_CHAIN_STATUSES.has(c.status) &&
        ((c.planLink?.slug === slug && c.planLink?.phaseId === phase.id) || fixChainIds.has(c.id))
    );
    const canUndo = Boolean(
      undoContext &&
        undoContext.latestDonePhaseId === phase.id &&
        phase.status.state === 'done' &&
        !undoContext.handsOffRunning &&
        !reviewing &&
        !hasActiveChain &&
        !drafting
    );

    return {
      ...phase,
      state: derivePhaseState({
        status: phase.status,
        chains,
        drafting,
        jobListAt: newest?.at ?? null,
        reviewing,
      }),
      chats: this.chatRefs(chats),
      jobList: newest ? { sessionId: newest.sessionId, messageId: newest.messageId } : null,
      chains: chains.map(({ id, title, status, createdAt }) => ({ id, title, status, createdAt })),
      review,
      unapprovedCommands,
      needsYou,
      canUndo,
    };
  }

  chatRefs(chats: ProjectPlanChat[]): PlanChatRef[] {
    return chats.flatMap(({ sessionId }) => {
      const session = this.db.getSession(sessionId);
      return session ? [{ sessionId, title: session.title, running: this.host.isRunning(sessionId) }] : [];
    });
  }

  /** The newest reply `read` finds something in, leaving out turns that failed. */
  newestReply<T>(sessionId: string, read: (text: string) => T | null): { message: StoredMessage; value: T } | null {
    const failed = new Set(this.db.listTurnFailures(sessionId).map((f) => f.turnId));
    for (const message of this.db.listMessages(sessionId, true).reverse()) {
      if (message.role !== 'assistant' || failed.has(message.turnId)) continue;
      const value = read(message.content);
      if (value !== null) return { message, value };
    }
    return null;
  }
}
