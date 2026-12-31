/** Read side of plans: what a plan file, its chats and its chains say together. Nothing here is stored. */
import {
  parseJobBlocks,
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
import { listPlanSlugs, planPath, ProjectPlanError, readPlan } from './project-plan-files.js';
import { derivePhaseState } from './project-plan-state.js';

export type { PlanChatRef, ProjectPlanDetail, ProjectPlanPhaseView, ProjectPlanSummary };

interface Sources {
  chats: ProjectPlanChat[];
  chains: JobChain[];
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
        const views = phases.map((p) => this.phaseView(slug, p, sources));
        return [{ ...base, title: title || slug, revision: file.revision, errors, phases: views.map(({ id, title, state }) => ({ id, title, state })) }];
      } catch (err) {
        return [{ ...base, title: slug, revision: '', errors: [], phases: [], problem: err instanceof Error ? err.message : String(err) }];
      }
    });
  }

  detail(workspace: Workspace, slug: string, file: ProjectPlanFile): ProjectPlanDetail {
    const sources = this.sources(workspace.id);
    const { title, intro, notes, errors, phases } = file.plan;
    return {
      slug,
      path: planPath(slug),
      title: title || slug,
      revision: file.revision,
      content: file.content,
      intro,
      notes,
      errors,
      phases: phases.map((phase) => this.phaseView(slug, phase, sources)),
      draftChats: this.chatRefs(sources.chats.filter((c) => c.kind === 'draft' && c.slug === slug)),
    };
  }

  private sources(workspaceId: string): Sources {
    return {
      chats: this.db.listProjectPlanChats(workspaceId),
      chains: this.host.chains.list(workspaceId).filter((c) => c.planLink),
    };
  }

  private phaseView(slug: string, phase: ProjectPlanPhase, sources: Sources): ProjectPlanPhaseView {
    const chats = sources.chats.filter((c) => c.kind === 'jobs' && c.slug === slug && c.phaseId === phase.id);
    const chains = sources.chains.filter((c) => c.planLink!.slug === slug && c.planLink!.phaseId === phase.id);
    const lists = chats.flatMap(({ sessionId }) => {
      // shortcut: a list cut short by Stop counts as readable; check the turn's end before starting chains by itself (Phase 18).
      const found = this.newestReply(sessionId, (text) => (parseJobBlocks(text).length > 0 ? true : null));
      return found ? [{ sessionId, messageId: found.message.id, at: found.message.createdAt }] : [];
    });
    const newest = lists.sort((a, b) => b.at - a.at)[0];
    return {
      ...phase,
      state: derivePhaseState({
        status: phase.status,
        chains,
        drafting: chats.some((c) => this.host.isRunning(c.sessionId)),
        jobListAt: newest?.at ?? null,
      }),
      chats: this.chatRefs(chats),
      jobList: newest ? { sessionId: newest.sessionId, messageId: newest.messageId } : null,
      chains: chains.map(({ id, title, status, createdAt }) => ({ id, title, status, createdAt })),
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
