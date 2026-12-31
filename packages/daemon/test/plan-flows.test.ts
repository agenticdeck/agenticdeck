/** New plan, Save as plan and Start phase, over the routes the app uses. */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startDaemon, type RunningDaemon } from '@local-code/daemon';

/** Replies of the next stand-in turns, and how each turn was started. */
const cli = { reply: '' };
const calls: Array<{ readOnly: boolean }> = [];

// Stand-in for the Claude Code CLI
vi.mock('@local-code/core', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  runClaudeCodeTurn: async (o: {
    readOnly?: boolean;
    sessionId: string;
    turnId: string;
    onEvent(e: object): void;
    onMessagePersist(m: object): void;
  }) => {
    calls.push({ readOnly: o.readOnly === true });
    const message = { id: `m_${o.turnId}`, sessionId: o.sessionId, turnId: o.turnId, role: 'assistant', content: cli.reply, createdAt: Date.now() };
    o.onMessagePersist(message);
    o.onEvent({ type: 'assistant_message', sessionId: o.sessionId, turnId: o.turnId, message });
    o.onEvent({ type: 'turn_complete', sessionId: o.sessionId, turnId: o.turnId, status: 'completed' });
    return { status: 'completed' };
  },
}));

const PLAN = `# Plan: Offline mode

Works without a connection.

## Phases

### P1: Local cache

- Status: open

**Goal:** Reads work offline.

**Done when:**

- P1-C1 [review]: Reads go through the cache. For example:

\`\`\`ts
cache.get(id);
\`\`\`
`;
const fenced = (plan: string) => `Here is the plan.\n\n\`\`\`\`markdown\n${plan}\`\`\`\`\n\nAnything to change?`;
const JOBS = 'Ready.\n\n**Job 1: Build the cache (waits for: nothing)**\n````text\nBuild it.\n````';

let tmp: string;
let repo: string;
let daemon: RunningDaemon;
let workspaceId: string;
let plans: string;
const previousHome = process.env.LOCAL_CODE_HOME;

beforeEach(async () => {
  calls.length = 0;
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'lc-plan-flows-')));
  process.env.LOCAL_CODE_HOME = path.join(tmp, 'home');
  repo = path.join(tmp, 'repo');
  await fs.mkdir(repo);
  daemon = await startDaemon({ port: 0, dbPath: ':memory:' });
  workspaceId = daemon.db.createOrOpenWorkspace(repo).id;
  daemon.db.updateWorkspaceSecurity(workspaceId, { trusted: true });
  plans = `/api/workspaces/${workspaceId}/project-plans`;
});

afterEach(async () => {
  await daemon.close();
  if (previousHome === undefined) delete process.env.LOCAL_CODE_HOME;
  else process.env.LOCAL_CODE_HOME = previousHome;
  await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5 });
});

const request = async (url: string, method = 'GET', body?: object) => {
  const res = await fetch(`${daemon.url}${url}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: (await res.json()) as Record<string, any> };
};
const planChat = async (id: string) => (await request(`/api/sessions/${id}/project-plan`)).body.chat;
const phase = async () => (await request(`${plans}/offline-mode`)).body.plan.phases[0];
const idle = (id: string) => vi.waitFor(() => expect(daemon.sessions.isRunning(id)).toBe(false), { timeout: 10_000 });
const file = () => fs.readFile(path.join(repo, 'docs', 'plans', 'offline-mode.md'), 'utf8');

async function say(id: string, reply: string) {
  cli.reply = reply;
  expect((await request(`/api/sessions/${id}/turns`, 'POST', { prompt: 'go on' })).status).toBe(202);
  await idle(id);
}
async function open(url: string, body: object, reply: string): Promise<string> {
  cli.reply = reply;
  const res = await request(url, 'POST', { backend: 'claude-code', ...body });
  expect(res.body.error).toBeUndefined();
  await idle(res.body.session.id);
  return res.body.session.id;
}
/** What "Save as plan" sends. */
async function save(sessionId: string) {
  const chat = await planChat(sessionId);
  return request(plans, 'POST', { sessionId, content: chat.draft.content, revision: chat.current?.revision });
}
const chainFrom = async (sourceSessionId: string) => {
  const res = await request('/api/job-chains', 'POST', {
    sourceSessionId,
    jobs: [{ title: 'Build the cache', prompt: 'Build it.', backend: 'claude-code' }],
  });
  expect(res.status).toBe(201);
  return res.body.chain;
};

describe('Reading the fenced plan', () => {
  it('reads the plan out of the newest reply that has one, inner code blocks included', async () => {
    const chat = await open(`${plans}/draft`, { goal: 'Work offline' }, 'Which data must be cached?');
    expect(await planChat(chat)).toMatchObject({ kind: 'draft', draft: null, current: null, diff: null, planLink: null });
    expect(calls).toEqual([{ readOnly: true }]);

    await say(chat, fenced(PLAN));
    const view = await planChat(chat);
    expect(view.draft.content).toBe(PLAN);
    expect(view).toMatchObject({ current: null, diff: null });

    // A later answer without a plan keeps the one before it
    await say(chat, 'Yes, that is all.');
    expect((await planChat(chat)).draft.messageId).toBe(view.draft.messageId);
  });
});

describe('The update difference', () => {
  it('shows what saving would change and updates the same file, keeping statuses', async () => {
    const chat = await open(`${plans}/draft`, { goal: 'Work offline' }, fenced(PLAN));
    expect((await save(chat)).status).toBe(201);
    expect(await planChat(chat)).toMatchObject({ slug: 'offline-mode', diff: null });

    const revision = (await request(`${plans}/offline-mode`)).body.plan.revision;
    await request(`${plans}/offline-mode/phases/P1/status`, 'POST', { action: 'skip', revision });
    await say(chat, fenced(PLAN.replace('Reads work offline.', 'Reads and searches work offline.')));
    const view = await planChat(chat);
    expect(view.diff).toContain('-**Goal:** Reads work offline.');
    expect(view.diff).toContain('+**Goal:** Reads and searches work offline.');
    // The reply still says "open": the finished phase is not part of the difference
    expect(view.diff).not.toMatch(/^[-+]- Status:/m);

    // The difference was made against an older file: nothing is written
    const stale = await request(plans, 'POST', { sessionId: chat, content: view.draft.content, revision });
    expect(stale.body.code).toBe('stale');

    expect((await save(chat)).status).toBe(201);
    expect(await file()).toBe(view.draft.content);
    expect(await file()).toContain('- Status: skipped (');
    expect(await fs.readdir(path.join(repo, 'docs', 'plans'))).toEqual(['offline-mode.md']);
    expect((await planChat(chat)).diff).toBeNull();
  });
});

describe('Linked chain creation', () => {
  it('links a chain made from a job-list chat to its phase, which is then to check', async () => {
    await save(await open(`${plans}/draft`, { goal: 'Work offline' }, fenced(PLAN)));
    const chat = await open(`${plans}/offline-mode/phases/P1/jobs`, {}, JOBS);
    const link = { slug: 'offline-mode', phaseId: 'P1', planTitle: 'Offline mode' };
    expect(await planChat(chat)).toMatchObject({ kind: 'jobs', planLink: link });
    expect(await phase()).toMatchObject({ state: 'jobs-ready', jobList: { sessionId: chat } });

    cli.reply = 'Built.\n\nJOB DONE';
    const chain = await chainFrom(chat);
    expect(chain.planLink).toEqual(link);
    await vi.waitFor(async () => expect((await phase()).state).toBe('to-check'), { timeout: 10_000 });
    expect((await phase()).chains).toMatchObject([{ id: chain.id, status: 'done' }]);
    // The app waits: the file still says open until the user presses Mark as done
    expect(await file()).toContain('- Status: open');
  });

  it('links nothing for other chats', async () => {
    const chat = await open(`${plans}/draft`, { goal: 'Work offline' }, 'ok');
    cli.reply = 'JOB DONE';
    const chain = await chainFrom(chat);
    expect(chain.planLink).toBeUndefined();
    await vi.waitFor(() => expect(daemon.sessions.chains.get(chain.id)!.status).toBe('done'), { timeout: 10_000 });
  });
});
