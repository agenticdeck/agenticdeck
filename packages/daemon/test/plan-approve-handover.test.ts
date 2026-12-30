import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startDaemon, type RunningDaemon } from '@local-code/daemon';
import { APPROVE_PLAN_PROMPT, PLAN_FIRST_NOTE } from '../src/runtime/plan-first.js';

interface RecordedCall {
  backend: 'claude-code' | 'codex' | 'lmstudio';
  prompt: string;
  readOnly: boolean;
  model: string | null;
  effort: string | null;
  cliSessionId: string | null;
}

const calls: RecordedCall[] = [];
const state = { failNext: false };

vi.mock('@local-code/core', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  runClaudeCodeTurn: async (o: {
    prompt: string;
    readOnly?: boolean;
    model?: string | null;
    effort?: string | null;
    claudeSessionId?: string | null;
    sessionId: string;
    turnId: string;
    onEvent(e: object): void;
    onMessagePersist(m: object): void;
  }) => {
    calls.push({
      backend: 'claude-code',
      prompt: o.prompt,
      readOnly: o.readOnly === true,
      model: o.model ?? null,
      effort: o.effort ?? null,
      cliSessionId: o.claudeSessionId ?? null,
    });
    if (state.failNext) throw new Error('claude start boom');
    const message = {
      id: `m_${o.turnId}`,
      sessionId: o.sessionId,
      turnId: o.turnId,
      role: 'assistant',
      content: 'Goal: ship it.\nPlan: 1. Edit.',
      createdAt: Date.now(),
    };
    o.onMessagePersist(message);
    o.onEvent({ type: 'assistant_message', sessionId: o.sessionId, turnId: o.turnId, message });
    o.onEvent({ type: 'turn_complete', sessionId: o.sessionId, turnId: o.turnId, status: 'completed' });
    return { status: 'completed', claudeSessionId: 'cc_plan_1' };
  },
  runCodexAppServerTurn: async () => ({ status: 'unsupported', reason: 'test' }),
  runCodexTurn: async (o: {
    prompt: string;
    readOnly?: boolean;
    model?: string | null;
    effort?: string | null;
    codexThreadId?: string | null;
    sessionId: string;
    turnId: string;
    onEvent(e: object): void;
    onMessagePersist(m: object): void;
  }) => {
    calls.push({
      backend: 'codex',
      prompt: o.prompt,
      readOnly: o.readOnly === true,
      model: o.model ?? null,
      effort: o.effort ?? null,
      cliSessionId: o.codexThreadId ?? null,
    });
    if (state.failNext) throw new Error('codex boom');
    const message = {
      id: `m_${o.turnId}`,
      sessionId: o.sessionId,
      turnId: o.turnId,
      role: 'assistant',
      content: 'Implemented with Codex.',
      createdAt: Date.now(),
    };
    o.onMessagePersist(message);
    o.onEvent({ type: 'assistant_message', sessionId: o.sessionId, turnId: o.turnId, message });
    o.onEvent({ type: 'turn_complete', sessionId: o.sessionId, turnId: o.turnId, status: 'completed' });
    return { status: 'completed', threadId: 'cx_1' };
  },
  runAgentLoop: async (o: {
    userPrompt: string;
    readOnly?: boolean;
    modelId?: string | null;
    reasoningEffort?: string | null;
    sessionId: string;
    turnId: string;
    onEvent(e: object): void;
    onMessagePersist(m: object): void;
  }) => {
    calls.push({
      backend: 'lmstudio',
      prompt: o.userPrompt,
      readOnly: o.readOnly === true,
      model: o.modelId ?? null,
      effort: o.reasoningEffort ?? null,
      cliSessionId: null,
    });
    if (state.failNext) throw new Error('local boom');
    const message = {
      id: `m_${o.turnId}`,
      sessionId: o.sessionId,
      turnId: o.turnId,
      role: 'assistant',
      content: 'Implemented locally.',
      createdAt: Date.now(),
    };
    o.onMessagePersist(message);
    o.onEvent({ type: 'assistant_message', sessionId: o.sessionId, turnId: o.turnId, message });
    o.onEvent({ type: 'turn_complete', sessionId: o.sessionId, turnId: o.turnId, status: 'completed' });
    return { status: 'completed' };
  },
}));

let tmp: string;
let repo: string;
let daemon: RunningDaemon;
const previousHome = process.env.LOCAL_CODE_HOME;

beforeEach(async () => {
  calls.length = 0;
  state.failNext = false;
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'lc-plan-approve-'));
  process.env.LOCAL_CODE_HOME = path.join(tmp, 'home');
  repo = path.join(tmp, 'repo');
  await fs.mkdir(repo);
  daemon = await startDaemon({ port: 0, dbPath: ':memory:' });
});

afterEach(async () => {
  await daemon.close();
  if (previousHome === undefined) delete process.env.LOCAL_CODE_HOME;
  else process.env.LOCAL_CODE_HOME = previousHome;
  await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5 });
});

const request = async (url: string, method: string, body?: object) => {
  const res = await fetch(`${daemon.url}${url}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: (await res.json()) as Record<string, any> };
};

const idle = (id: string) => vi.waitFor(() => expect(daemon.sessions.isRunning(id)).toBe(false), { timeout: 10_000 });

async function setupProposedPlan() {
  const workspaceId = daemon.db.createOrOpenWorkspace(repo).id;
  daemon.db.updateWorkspaceSecurity(workspaceId, { trusted: true, allowAutonomousAutoAll: true });
  const session = daemon.db.createSession({
    workspaceId,
    title: 'plan chat',
    backend: 'claude-code',
    approvalMode: 'auto-all',
  });
  daemon.db.updateSession(session.id, {
    claudeModel: 'claude-opus-4-6',
    claudeSessionId: 'cc_existing',
    thinkingMode: 'high',
  });
  expect((await request(`/api/sessions/${session.id}`, 'PATCH', { planFirst: true })).status).toBe(200);
  expect((await request(`/api/sessions/${session.id}/turns`, 'POST', { prompt: 'Design feature X' })).status).toBe(202);
  await idle(session.id);
  expect(calls[0]).toMatchObject({ backend: 'claude-code', readOnly: true, model: 'claude-opus-4-6', effort: 'high' });
  expect(calls[0].prompt).toContain(PLAN_FIRST_NOTE);
  expect(daemon.db.getSession(session.id)?.planProposed).toBe(true);
  return session.id;
}

describe('Two-model Approve plan', () => {
  it('keeps default single-click approval unchanged when no overrides are given', async () => {
    const id = await setupProposedPlan();
    const res = await request(`/api/sessions/${id}/plan/approve`, 'POST', {});
    expect(res.status).toBe(202);
    await idle(id);

    expect(calls[1]).toMatchObject({
      backend: 'claude-code',
      readOnly: false,
      model: 'claude-opus-4-6',
      effort: 'high',
      cliSessionId: 'cc_existing',
    });
    expect(calls[1].prompt).toBe(APPROVE_PLAN_PROMPT);
    expect(calls[1].prompt).not.toContain('handed over');
    expect(daemon.db.getSession(id)).toMatchObject({
      backend: 'claude-code',
      claudeModel: 'claude-opus-4-6',
      thinkingMode: 'high',
      planFirst: false,
    });
  });

  it('switches to a cheaper model and effort on the same backend without a cross-agent handover', async () => {
    const id = await setupProposedPlan();
    const res = await request(`/api/sessions/${id}/plan/approve`, 'POST', {
      modelId: 'claude-sonnet-4-5',
      effort: 'low',
    });
    expect(res.status).toBe(202);
    expect(res.body.session).toMatchObject({
      backend: 'claude-code',
      claudeModel: 'claude-sonnet-4-5',
      thinkingMode: 'low',
      planFirst: false,
    });
    await idle(id);

    expect(calls[1]).toMatchObject({
      backend: 'claude-code',
      readOnly: false,
      model: 'claude-sonnet-4-5',
      effort: 'low',
      cliSessionId: 'cc_existing',
    });
    expect(calls[1].prompt).toBe(APPROVE_PLAN_PROMPT);
  });

  it('hands over to Codex with a fresh CLI session, transcript replay, and handover note', async () => {
    const id = await setupProposedPlan();
    const res = await request(`/api/sessions/${id}/plan/approve`, 'POST', {
      backend: 'codex',
      modelId: 'gpt-5-codex',
      effort: 'medium',
    });
    expect(res.status).toBe(202);
    expect(res.body.session).toMatchObject({
      backend: 'codex',
      codexModel: 'gpt-5-codex',
      thinkingMode: 'medium',
      planFirst: false,
    });
    await idle(id);

    expect(calls[1]).toMatchObject({
      backend: 'codex',
      readOnly: false,
      model: 'gpt-5-codex',
      effort: 'medium',
      cliSessionId: null,
    });
    expect(calls[1].prompt).toContain(APPROVE_PLAN_PROMPT);
    expect(calls[1].prompt).toContain('Design feature X');
    expect(calls[1].prompt).toContain('Goal: ship it.');
    expect(calls[1].prompt.toLowerCase()).toContain('claude code');
  });

  it('hands over to a local model via lmstudio with modelId and effort overrides', async () => {
    const id = await setupProposedPlan();
    const res = await request(`/api/sessions/${id}/plan/approve`, 'POST', {
      backend: 'lmstudio',
      modelId: 'local-coder-32b',
      effort: 'low',
    });
    expect(res.status).toBe(202);
    expect(res.body.session).toMatchObject({
      backend: 'lmstudio',
      modelId: 'local-coder-32b',
      thinkingMode: 'low',
      planFirst: false,
    });
    await idle(id);

    expect(daemon.db.getMeta(`lastTurnBackend:${id}`)).toBe('lmstudio');
  });

  it('rejects invalid backend/effort overrides without altering plan state', async () => {
    const id = await setupProposedPlan();
    const badBackend = await request(`/api/sessions/${id}/plan/approve`, 'POST', { backend: 'unknown' });
    expect(badBackend.status).toBe(400);
    const badEffort = await request(`/api/sessions/${id}/plan/approve`, 'POST', { effort: 'turbo' });
    expect(badEffort.status).toBe(400);
    expect(daemon.db.getSession(id)).toMatchObject({
      backend: 'claude-code',
      claudeModel: 'claude-opus-4-6',
      thinkingMode: 'high',
      planFirst: true,
      planProposed: true,
    });
  });

  it('rolls back backend, model, effort, and planFirst when startTurn fails', async () => {
    const id = await setupProposedPlan();
    vi.spyOn(daemon.sessions, 'startTurn').mockRejectedValueOnce(new Error('cannot launch'));

    await expect(
      daemon.sessions.approvePlan(id, { backend: 'codex', modelId: 'gpt-5-codex', effort: 'low' })
    ).rejects.toThrow('cannot launch');

    expect(daemon.db.getSession(id)).toMatchObject({
      backend: 'claude-code',
      claudeModel: 'claude-opus-4-6',
      codexModel: null,
      thinkingMode: 'high',
      planFirst: true,
      planProposed: true,
    });
  });
});
