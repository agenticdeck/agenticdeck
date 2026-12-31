import type { Context, Hono } from 'hono';
import type {
  ApprovalMode,
  ProjectPlanRunAgent,
  ProjectPlanRunChainOptions,
  ProjectPlanSettings,
  SessionBackend,
  ThinkingMode,
} from '@local-code/core';
import type { ChatAgent } from '../runtime/agent-chat.js';
import { ProjectPlanError } from '../runtime/project-plan-files.js';
import type { NeedsYouAction, PlanPhaseAction, ProjectPlanService } from '../runtime/project-plans.js';

const BACKENDS: readonly unknown[] = ['lmstudio', 'claude-code', 'antigravity', 'codex'] satisfies SessionBackend[];
const EFFORTS: readonly unknown[] = ['default', 'none', 'low', 'medium', 'high', 'xhigh', 'max'] satisfies ThinkingMode[];
const APPROVAL_MODES: readonly unknown[] = ['ask', 'auto-edit', 'auto-all'] satisfies ApprovalMode[];
const ACTIONS: readonly unknown[] = ['done', 'skip', 'reopen'] satisfies PlanPhaseAction[];
const NEEDS_YOU_ACTIONS: readonly unknown[] = ['pass', 'fail', 'later'] satisfies NeedsYouAction[];

type Body = Record<string, unknown>;

function text(body: Body, key: string): string | undefined {
  const value = body[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw new ProjectPlanError(`${key} must be text.`);
  return value;
}

function stringList(body: Body, key: string): string[] | undefined {
  const value = body[key];
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    throw new ProjectPlanError(`${key} must be a list of strings.`);
  }
  return value as string[];
}

function settingsPatchOf(body: Body): Partial<ProjectPlanSettings> {
  const patch: Partial<ProjectPlanSettings> = {};
  if ('testerEnabled' in body && body.testerEnabled !== undefined) {
    if (typeof body.testerEnabled !== 'boolean') {
      throw new ProjectPlanError('testerEnabled must be a boolean.');
    }
    patch.testerEnabled = body.testerEnabled;
  }
  if ('needsYouThreshold' in body && body.needsYouThreshold !== undefined) {
    if (
      typeof body.needsYouThreshold !== 'number' ||
      !Number.isFinite(body.needsYouThreshold) ||
      body.needsYouThreshold < 0 ||
      !Number.isInteger(body.needsYouThreshold)
    ) {
      throw new ProjectPlanError('needsYouThreshold must be a non-negative integer.');
    }
    patch.needsYouThreshold = body.needsYouThreshold;
  }
  if ('maxJobs' in body && body.maxJobs !== undefined) {
    if (
      typeof body.maxJobs !== 'number' ||
      !Number.isFinite(body.maxJobs) ||
      body.maxJobs < 1 ||
      !Number.isInteger(body.maxJobs)
    ) {
      throw new ProjectPlanError('maxJobs must be a positive integer.');
    }
    patch.maxJobs = body.maxJobs;
  }
  if ('maxRunningMinutes' in body && body.maxRunningMinutes !== undefined) {
    if (
      typeof body.maxRunningMinutes !== 'number' ||
      !Number.isFinite(body.maxRunningMinutes) ||
      body.maxRunningMinutes < 1 ||
      !Number.isInteger(body.maxRunningMinutes)
    ) {
      throw new ProjectPlanError('maxRunningMinutes must be a positive integer.');
    }
    patch.maxRunningMinutes = body.maxRunningMinutes;
  }
  if ('proposePlanUpdates' in body && body.proposePlanUpdates !== undefined) {
    if (typeof body.proposePlanUpdates !== 'boolean') {
      throw new ProjectPlanError('proposePlanUpdates must be a boolean.');
    }
    patch.proposePlanUpdates = body.proposePlanUpdates;
  }
  return patch;
}

function agentOf(body: Body): ChatAgent {
  const source =
    body.agent && typeof body.agent === 'object' && !Array.isArray(body.agent)
      ? (body.agent as Body)
      : body;
  const backend = source.backend;
  if (!BACKENDS.includes(backend)) throw new ProjectPlanError('Pick an agent for the chat (backend).');
  const effort = source.effort ?? source.thinkingMode ?? null;
  if (effort !== null && !EFFORTS.includes(effort)) throw new ProjectPlanError('Unknown effort.');
  const model =
    text(source, 'model') ??
    (backend === 'lmstudio'
      ? text(source, 'modelId')
      : backend === 'claude-code'
        ? text(source, 'claudeModel')
        : backend === 'antigravity'
          ? text(source, 'antigravityModel')
          : text(source, 'codexModel')) ??
    null;
  return { backend: backend as SessionBackend, model, effort: effort as ThinkingMode | null };
}

function runAgentOf(body: Body): ProjectPlanRunAgent {
  const source =
    body.agent && typeof body.agent === 'object' && !Array.isArray(body.agent)
      ? (body.agent as Body)
      : body;
  const backend = source.backend;
  if (!BACKENDS.includes(backend)) throw new ProjectPlanError('Pick an agent for hands-off run (backend).');
  const rawEffort = source.thinkingMode ?? source.effort ?? 'default';
  if (!EFFORTS.includes(rawEffort)) throw new ProjectPlanError('Unknown thinkingMode/effort.');
  const genericModel = text(source, 'model') ?? null;
  return {
    backend: backend as SessionBackend,
    modelId: text(source, 'modelId') ?? (backend === 'lmstudio' ? genericModel : null),
    claudeModel: text(source, 'claudeModel') ?? (backend === 'claude-code' ? genericModel : null),
    antigravityModel: text(source, 'antigravityModel') ?? (backend === 'antigravity' ? genericModel : null),
    codexModel: text(source, 'codexModel') ?? (backend === 'codex' ? genericModel : null),
    thinkingMode: rawEffort as ThinkingMode,
  };
}

function chainOptionsOf(body: Body): ProjectPlanRunChainOptions | undefined {
  const raw = body.chainOptions;
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ProjectPlanError('chainOptions must be an object.');
  }
  const obj = raw as Body;
  const opts: ProjectPlanRunChainOptions = {};
  if (obj.approvalMode !== undefined) {
    if (!APPROVAL_MODES.includes(obj.approvalMode)) {
      throw new ProjectPlanError('chainOptions.approvalMode must be ask, auto-edit or auto-all.');
    }
    opts.approvalMode = obj.approvalMode as ApprovalMode;
  }
  for (const key of ['autoResume', 'allowAgentFallback', 'allowParallel', 'allowSensitiveEdits'] as const) {
    if (obj[key] !== undefined) {
      if (typeof obj[key] !== 'boolean') {
        throw new ProjectPlanError(`chainOptions.${key} must be a boolean.`);
      }
      opts[key] = obj[key] as boolean;
    }
  }
  for (const key of ['maxParallel', 'maxVerifyRetries'] as const) {
    if (obj[key] !== undefined) {
      const val = obj[key];
      if (typeof val !== 'number' || !Number.isInteger(val) || val < 0) {
        throw new ProjectPlanError(`chainOptions.${key} must be a non-negative integer.`);
      }
      opts[key] = val;
    }
  }
  if ('verifyCommand' in obj && obj.verifyCommand !== undefined) {
    if (obj.verifyCommand !== null && typeof obj.verifyCommand !== 'string') {
      throw new ProjectPlanError('chainOptions.verifyCommand must be a string or null.');
    }
    opts.verifyCommand = obj.verifyCommand as string | null;
  }
  const mcp = stringList(obj, 'enabledMcpServers');
  if (mcp !== undefined) opts.enabledMcpServers = mcp;
  if (obj.fallbackAgents !== undefined) {
    if (!Array.isArray(obj.fallbackAgents)) {
      throw new ProjectPlanError('chainOptions.fallbackAgents must be a list.');
    }
    opts.fallbackAgents = obj.fallbackAgents.map((entry) => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        throw new ProjectPlanError('Each fallbackAgent must be an object.');
      }
      const item = entry as Body;
      if (!BACKENDS.includes(item.backend)) {
        throw new ProjectPlanError('Each fallbackAgent needs a valid backend.');
      }
      return { backend: item.backend as SessionBackend, model: text(item, 'model') ?? null };
    });
  }
  return opts;
}

/** Plans of a folder (`docs/plans/`), their chats, reviews, Needs You items and phase states. */
export function registerProjectPlanRoutes(app: Hono, plans: ProjectPlanService): void {
  const route = async (
    c: Context,
    fn: (body: Body) => unknown,
    status: 200 | 201 | 202 = 200,
    allowEmptyBody = false
  ) => {
    try {
      let body: unknown = {};
      if (c.req.method !== 'GET') {
        const raw = await c.req.text();
        if (!raw.trim()) {
          if (!allowEmptyBody) throw new ProjectPlanError('The request needs a JSON body.');
          body = {};
        } else {
          try {
            body = JSON.parse(raw) as unknown;
          } catch {
            body = null;
          }
          if (!body || typeof body !== 'object' || Array.isArray(body)) {
            throw new ProjectPlanError('The request needs a JSON body.');
          }
        }
      }
      return c.json((await fn(body as Body)) as object, status);
    } catch (err) {
      if (!(err instanceof ProjectPlanError)) throw err;
      return c.json({ error: err.message, ...(err.code ? { code: err.code } : {}) }, err.status);
    }
  };
  const base = '/api/workspaces/:id/project-plans';
  const param = (c: Context, name: string) => c.req.param(name) ?? '';

  // Cross-workspace "Needs attention" summaries for plans (unresolved Needs You + awaiting command approval).
  app.get('/api/project-plans/attention', (c) => route(c, () => ({ attention: plans.listAttention() })));

  app.get(base, (c) => route(c, () => plans.list(param(c, 'id'))));

  // From a drafting chat (sessionId) or from given content. Updating a file needs the revision it was read at
  app.post(base, (c) =>
    route(
      c,
      (body) =>
        plans.save(param(c, 'id'), {
          content: text(body, 'content'),
          sessionId: text(body, 'sessionId'),
          revision: text(body, 'revision'),
        }),
      201
    )
  );

  app.post(`${base}/draft`, (c) =>
    route(
      c,
      (body) => plans.startDraft(param(c, 'id'), { goal: text(body, 'goal'), document: text(body, 'document'), agent: agentOf(body) }),
      202
    )
  );

  app.get(`${base}/:slug`, (c) => route(c, () => ({ plan: plans.get(param(c, 'id'), param(c, 'slug')) })));

  app.put(`${base}/:slug`, (c) =>
    route(c, (body) => {
      const content = text(body, 'content');
      if (content === undefined) throw new ProjectPlanError('content is required.');
      return plans.save(param(c, 'id'), { slug: param(c, 'slug'), content, revision: text(body, 'revision') });
    })
  );

  app.put(`${base}/:slug/settings`, (c) =>
    route(c, (body) => plans.updateSettings(param(c, 'id'), param(c, 'slug'), settingsPatchOf(body)))
  );

  app.post(`${base}/:slug/phases/:phaseId/status`, (c) =>
    route(c, (body) => {
      if (!ACTIONS.includes(body.action)) throw new ProjectPlanError('action must be done, skip or reopen.');
      const revision = text(body, 'revision') ?? '';
      return plans.setPhase(param(c, 'id'), param(c, 'slug'), param(c, 'phaseId'), body.action as PlanPhaseAction, revision);
    })
  );

  app.post(`${base}/:slug/phases/:phaseId/jobs`, (c) =>
    route(c, (body) => plans.startJobList(param(c, 'id'), param(c, 'slug'), param(c, 'phaseId'), agentOf(body)), 202)
  );

  app.post(`${base}/:slug/phases/:phaseId/review/approve-commands`, (c) =>
    route(
      c,
      (body) => plans.approveCommands(param(c, 'id'), param(c, 'slug'), param(c, 'phaseId'), stringList(body, 'commands')),
      200,
      true
    )
  );

  app.post(`${base}/:slug/phases/:phaseId/review/start`, (c) =>
    route(c, () => plans.startReview(param(c, 'id'), param(c, 'slug'), param(c, 'phaseId')), 202, true)
  );

  app.post(`${base}/:slug/phases/:phaseId/review/cancel`, (c) =>
    route(c, () => plans.cancelReview(param(c, 'id'), param(c, 'slug'), param(c, 'phaseId')), 200, true)
  );

  app.post(`${base}/:slug/needs-you/:itemId`, (c) =>
    route(c, (body) => {
      if (!NEEDS_YOU_ACTIONS.includes(body.action)) {
        throw new ProjectPlanError('action must be pass, fail or later.');
      }
      return plans.answerNeedsYou(
        param(c, 'id'),
        param(c, 'slug'),
        param(c, 'itemId'),
        body.action as NeedsYouAction,
        text(body, 'note')
      );
    })
  );

  // ---- Phase 18 hands-off runner, between-phases update proposals, reports & Undo ----

  app.post(`${base}/:slug/hands-off/start`, (c) =>
    route(
      c,
      (body) =>
        plans.startHandsOff(param(c, 'id'), param(c, 'slug'), {
          agent: runAgentOf(body),
          chainOptions: chainOptionsOf(body),
        }),
      202
    )
  );

  app.post(`${base}/:slug/hands-off/stop`, (c) =>
    route(c, (body) => plans.stopHandsOff(param(c, 'id'), param(c, 'slug'), text(body, 'reason')), 200, true)
  );

  app.post(`${base}/:slug/proposals`, (c) =>
    route(c, (body) => {
      const afterPhaseId = text(body, 'afterPhaseId')?.trim();
      if (!afterPhaseId) throw new ProjectPlanError('afterPhaseId is required.');
      return plans.requestUpdateProposal(param(c, 'id'), param(c, 'slug'), {
        afterPhaseId,
        agent: agentOf(body),
      });
    })
  );

  app.post(`${base}/:slug/proposals/:proposalId/accept`, (c) =>
    route(c, (body) => {
      const revision = text(body, 'revision') ?? '';
      return plans.acceptUpdateProposal(param(c, 'id'), param(c, 'slug'), param(c, 'proposalId'), revision);
    })
  );

  app.post(`${base}/:slug/proposals/:proposalId/reject`, (c) =>
    route(c, () => plans.rejectUpdateProposal(param(c, 'id'), param(c, 'slug'), param(c, 'proposalId')), 200, true)
  );

  app.get(`${base}/:slug/phases/:phaseId/report`, (c) =>
    route(c, async () => ({
      report: await plans.getPhaseReport(param(c, 'id'), param(c, 'slug'), param(c, 'phaseId')),
    }))
  );

  app.post(`${base}/:slug/phases/:phaseId/undo`, (c) =>
    route(c, (body) => {
      const revision = text(body, 'revision') ?? '';
      return plans.undoPhase(param(c, 'id'), param(c, 'slug'), param(c, 'phaseId'), revision);
    })
  );

  // The plan link of a chat: which plan it belongs to and, for a drafting chat, what saving would write
  app.get('/api/sessions/:id/project-plan', (c) => route(c, () => ({ chat: plans.chat(param(c, 'id')) })));
}
