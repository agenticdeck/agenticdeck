import type { Context, Hono } from 'hono';
import type { SessionBackend, ThinkingMode } from '@local-code/core';
import type { ChatAgent } from '../runtime/agent-chat.js';
import { ProjectPlanError } from '../runtime/project-plan-files.js';
import type { PlanPhaseAction, ProjectPlanService } from '../runtime/project-plans.js';

const BACKENDS: readonly unknown[] = ['lmstudio', 'claude-code', 'antigravity', 'codex'] satisfies SessionBackend[];
const EFFORTS: readonly unknown[] = ['default', 'none', 'low', 'medium', 'high', 'xhigh', 'max'] satisfies ThinkingMode[];
const ACTIONS: readonly unknown[] = ['done', 'skip', 'reopen'] satisfies PlanPhaseAction[];

type Body = Record<string, unknown>;

function text(body: Body, key: string): string | undefined {
  const value = body[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw new ProjectPlanError(`${key} must be text.`);
  return value;
}

function agentOf(body: Body): ChatAgent {
  const backend = body.backend;
  if (!BACKENDS.includes(backend)) throw new ProjectPlanError('Pick an agent for the chat (backend).');
  const effort = body.effort ?? null;
  if (effort !== null && !EFFORTS.includes(effort)) throw new ProjectPlanError('Unknown effort.');
  return { backend: backend as SessionBackend, model: text(body, 'model') ?? null, effort: effort as ThinkingMode | null };
}

/** Plans of a folder (`docs/plans/`), their chats and phase states. */
export function registerProjectPlanRoutes(app: Hono, plans: ProjectPlanService): void {
  const route = async (c: Context, fn: (body: Body) => unknown, status: 200 | 201 | 202 = 200) => {
    try {
      const body = c.req.method === 'GET' ? {} : ((await c.req.json().catch(() => null)) as unknown);
      if (!body || typeof body !== 'object') throw new ProjectPlanError('The request needs a JSON body.');
      return c.json((await fn(body as Body)) as object, status);
    } catch (err) {
      if (!(err instanceof ProjectPlanError)) throw err;
      return c.json({ error: err.message, ...(err.code ? { code: err.code } : {}) }, err.status);
    }
  };
  const base = '/api/workspaces/:id/project-plans';
  const param = (c: Context, name: string) => c.req.param(name) ?? '';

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

  // The plan link of a chat: which plan it belongs to and, for a drafting chat, what saving would write
  app.get('/api/sessions/:id/project-plan', (c) => route(c, () => ({ chat: plans.chat(param(c, 'id')) })));
}
