import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { startDaemon, type RunningDaemon } from '@local-code/daemon';
import { PLAN_FIRST_NOTE } from '../src/runtime/plan-first.js';
import { DRAFT_PLAN_NOTE, extractPlanBlock } from '../src/runtime/project-plan-prompts.js';
import { derivePhaseState } from '../src/runtime/project-plan-state.js';

const calls: Array<{ prompt: string; readOnly: boolean; approvalMode: string }> = [];
/** What the next stand-in turn does. */
const cli = { reply: '', gate: null as Promise<void> | null, fail: false };

// Stand-in for the Claude Code CLI: records how it was started and replies
vi.mock('@local-code/core', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  runClaudeCodeTurn: async (o: {
    prompt: string;
    readOnly?: boolean;
    approvalMode: string;
    sessionId: string;
    turnId: string;
    onEvent(e: object): void;
    onMessagePersist(m: object): void;
  }) => {
    calls.push({ prompt: o.prompt, readOnly: o.readOnly === true, approvalMode: o.approvalMode });
    const { reply, fail } = cli;
    await cli.gate;
    const message = { id: `m_${o.turnId}`, sessionId: o.sessionId, turnId: o.turnId, role: 'assistant', content: reply, createdAt: Date.now() };
    o.onMessagePersist(message);
    o.onEvent({ type: 'assistant_message', sessionId: o.sessionId, turnId: o.turnId, message });
    if (fail) throw new Error('boom');
    o.onEvent({ type: 'turn_complete', sessionId: o.sessionId, turnId: o.turnId, status: 'completed' });
    return { status: 'completed' };
  },
}));

const PLAN = `# Plan: Offline mode

Works without a connection.

## Phases

### P1: Local cache

- Status: open
- Continue: when-clean

**Goal:** Reads work offline.

**Done when:**

- P1-C1 [auto]: \`pnpm test cache\`

### P2: Offline writes

- Status: open

**Goal:** Writes are queued.
`;
const planReply = (plan = PLAN) => `Here it is:\n\n\`\`\`\`markdown\n${plan}\`\`\`\`\n\nAnything to change?`;
const JOBS = '**Job 1: Build the cache (waits for: nothing)**\n```text\nBuild it.\n```';
const AGENT = { backend: 'claude-code' };

let tmp: string;
let repo: string;
let daemon: RunningDaemon;
let base: string;
let workspaceId: string;
const previousHome = process.env.LOCAL_CODE_HOME;

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

beforeEach(async () => {
  calls.length = 0;
  Object.assign(cli, { reply: 'ok', gate: null, fail: false });
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'lc-project-plans-')));
  process.env.LOCAL_CODE_HOME = path.join(tmp, 'home');
  repo = path.join(tmp, 'repo');
  await fs.mkdir(repo);
  daemon = await startDaemon({ port: 0, dbPath: ':memory:' });
  workspaceId = daemon.db.createOrOpenWorkspace(repo).id;
  daemon.db.updateWorkspaceSecurity(workspaceId, { trusted: true });
  base = `/api/workspaces/${workspaceId}/project-plans`;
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

const planFile = (slug = 'offline-mode') => path.join(repo, 'docs', 'plans', `${slug}.md`);
async function writePlanFile(content = PLAN, slug = 'offline-mode') {
  await fs.mkdir(path.dirname(planFile(slug)), { recursive: true });
  await fs.writeFile(planFile(slug), content);
}
const plan = async (slug = 'offline-mode') => (await request(`${base}/${slug}`)).body.plan;
const state = async (phaseId = 'P1') => (await plan()).phases.find((p: { id: string }) => p.id === phaseId).state;
const idle = (id: string) => vi.waitFor(() => expect(daemon.sessions.isRunning(id)).toBe(false), { timeout: 10_000 });

async function send(id: string, prompt: string) {
  expect((await request(`/api/sessions/${id}/turns`, 'POST', { prompt })).status).toBe(202);
  await idle(id);
}
/** Holds the next turns until the returned function is called. */
function hold() {
  let release!: () => void;
  cli.gate = new Promise<void>((r) => (release = r));
  return () => {
    cli.gate = null;
    release();
  };
}
async function draft(body: object = { goal: 'Make it work offline' }): Promise<string> {
  const res = await request(`${base}/draft`, 'POST', { ...AGENT, ...body });
  expect(res.body.error).toBeUndefined();
  expect(res.status).toBe(202);
  return res.body.session.id;
}
const startJobs = (phaseId = 'P1', slug = 'offline-mode') => request(`${base}/${slug}/phases/${phaseId}/jobs`, 'POST', AGENT);
const mark = async (phaseId: string, action: string, revision?: string) =>
  request(`${base}/offline-mode/phases/${phaseId}/status`, 'POST', { action, revision: revision ?? (await plan()).revision });
const startChain = async (phaseId = 'P1') => {
  const res = await request('/api/job-chains', 'POST', {
    workspaceId,
    title: 'Chain',
    jobs: [{ title: 'Job', prompt: 'do it', backend: 'claude-code' }],
    planLink: { slug: 'offline-mode', phaseId, planTitle: 'Offline mode' },
  });
  expect(res.status).toBe(201);
  return res.body.chain.id as string;
};

describe('Phase states', () => {
  it('follows a phase from open to done, always derived from its file, chats and chains', async () => {
    await writePlanFile();
    expect(await state()).toBe('open');

    let release = hold();
    cli.reply = JOBS;
    const jobs = await startJobs();
    expect(jobs.status).toBe(202);
    const chat = jobs.body.session.id;
    expect(await state()).toBe('drafting-jobs');
    expect((await startJobs()).status).toBe(409);
    release();
    await idle(chat);
    const ready = (await plan()).phases[0];
    expect(ready).toMatchObject({ state: 'jobs-ready', chats: [{ sessionId: chat, running: false }] });
    expect(ready.jobList.sessionId).toBe(chat);

    release = hold();
    cli.reply = 'no marker';
    const chain = await startChain();
    await vi.waitFor(async () => expect(calls).toHaveLength(2));
    expect(await state()).toBe('running');
    expect((await mark('P1', 'done')).status).toBe(409);
    expect((await startJobs()).status).toBe(409);
    release();
    await vi.waitFor(async () => expect(await state()).toBe('paused'));

    cli.reply = 'JOB DONE';
    await request(`/api/job-chains/${chain}/resume`, 'POST', {});
    // P1 has an unapproved `auto` check, so Phase 17 auto-review starts in `awaiting_approval`
    await vi.waitFor(async () => expect(await state()).toBe('reviewing'));
    expect((await plan()).phases[0]).toMatchObject({
      chains: [{ id: chain, status: 'done' }],
      review: { status: 'awaiting_approval' },
      unapprovedCommands: [{ checkId: 'P1-C1', command: 'pnpm test cache' }],
    });
    expect((await request(`${base}/offline-mode/phases/P1/review/cancel`, 'POST')).status).toBe(200);
    expect(await state()).toBe('to-check');

    expect((await mark('P1', 'done')).body.plan.phases[0].state).toBe('done');
    expect((await mark('P2', 'skip')).body.plan.phases[1].state).toBe('skipped');
    expect((await mark('P2', 'reopen')).body.plan.phases[1].state).toBe('open');
    expect(await fs.readFile(planFile(), 'utf8')).toMatch(/- Status: done \(\d{4}-\d\d-\d\d\)\n/);
  });

  it('goes back when the job-list chat or the chain is gone, and ignores failed lists', async () => {
    await writePlanFile();
    cli.reply = JOBS;
    const chat = (await startJobs()).body.session.id;
    await idle(chat);
    expect(await state()).toBe('jobs-ready');
    const chain = await startChain();
    await vi.waitFor(async () => expect(await state()).toBe('paused'));
    await request(`/api/job-chains/${chain}/cancel`, 'POST', {});
    expect(await state()).toBe('jobs-ready');
    await request(`/api/sessions/${chat}`, 'DELETE');
    expect(await state()).toBe('open');

    cli.fail = true;
    await idle((await startJobs()).body.session.id);
    expect(await state()).toBe('open');
  });

  it('decides between old chains and newer lists', () => {
    const open = { status: { state: 'open' as const }, chains: [], drafting: false, jobListAt: null };
    const done = { status: 'done' as const, createdAt: 10 };
    expect(derivePhaseState({ ...open, chains: [done], jobListAt: 5 })).toBe('to-check');
    expect(derivePhaseState({ ...open, chains: [done], jobListAt: 20 })).toBe('jobs-ready');
    expect(derivePhaseState({ ...open, chains: [done], drafting: true })).toBe('drafting-jobs');
    expect(derivePhaseState({ ...open, chains: [done, { status: 'paused', createdAt: 5 }] })).toBe('to-check');
    expect(derivePhaseState({ ...open, chains: [done, { status: 'queued', createdAt: 5 }] })).toBe('running');
    expect(derivePhaseState({ ...open, chains: [{ status: 'waiting', createdAt: 5 }] })).toBe('running');
    expect(derivePhaseState({ ...open, chains: [done], reviewing: true })).toBe('reviewing');
    expect(derivePhaseState({ ...open, status: { state: 'done' }, chains: [{ status: 'running', createdAt: 5 }], reviewing: true })).toBe('done');
  });

  it('starts phases in file order, and none of a plan with errors', async () => {
    await writePlanFile();
    expect((await startJobs('P2')).body.error).toContain('P1 first');
    expect((await startJobs('P9')).status).toBe(404);
    await mark('P1', 'skip');
    expect((await startJobs('P1')).status).toBe(409);
    expect((await startJobs('P2')).status).toBe(202);

    await writePlanFile(PLAN.replace('- P1-C1 [auto]: `pnpm test cache`', '- P1-C1 [auto]: run the tests'), 'broken');
    expect((await plan('broken')).errors).toHaveLength(1);
    expect((await startJobs('P1', 'broken')).body.error).toContain('line');
  });
});

describe('Plan chats', () => {
  it('keeps every turn of a drafting chat read-only until the plan is saved', async () => {
    cli.reply = 'Which platforms?';
    const id = await draft({ goal: 'Make it work offline', document: 'docs/ROADMAP.md' });
    await idle(id);
    expect(calls[0]).toMatchObject({ readOnly: true, approvalMode: 'ask' });
    expect(calls[0].prompt).toContain('Make it work offline\n\nStart from this document: @docs/ROADMAP.md');
    expect(calls[0].prompt).toContain(DRAFT_PLAN_NOTE);
    expect((await request(base)).body.drafts).toMatchObject([{ sessionId: id }]);
    expect((await request(base, 'POST', { sessionId: id })).status).toBe(409);

    // Neither the Plan first switch, its approval nor another approval mode lifts it
    await request(`/api/sessions/${id}`, 'PATCH', { planFirst: true, approvalMode: 'auto-edit' });
    cli.reply = planReply();
    await send(id, 'Linux only');
    expect(calls[1]).toMatchObject({ readOnly: true, approvalMode: 'ask' });
    expect(calls[1].prompt).not.toContain(PLAN_FIRST_NOTE);
    expect((await request(`/api/sessions/${id}/plan/approve`, 'POST', {})).status).toBe(409);
    await request(`/api/sessions/${id}`, 'PATCH', { planFirst: false });
    await send(id, 'Go on');
    expect(calls[2].readOnly).toBe(true);

    const { chat } = (await request(`/api/sessions/${id}/project-plan`)).body;
    expect(chat).toMatchObject({ kind: 'draft', slug: null, current: null, draft: { content: PLAN } });
    const saved = await request(base, 'POST', { sessionId: id });
    expect(saved.status).toBe(201);
    expect(saved.body.plan).toMatchObject({ slug: 'offline-mode', path: 'docs/plans/offline-mode.md', draftChats: [{ sessionId: id }] });
    expect(await fs.readFile(planFile(), 'utf8')).toBe(PLAN);
    expect((await request(base)).body.drafts).toEqual([]);

    await send(id, 'Thanks');
    expect(calls[3].readOnly).toBe(false);
    expect(calls[3].prompt).toContain('saved as docs/plans/offline-mode.md');
  });

  it('updates the same file from the same chat, keeps statuses and refuses a stale file', async () => {
    cli.reply = planReply(PLAN.replace('- Status: open', '- Status: done'));
    const id = await draft();
    await idle(id);
    const first = (await request(base, 'POST', { sessionId: id })).body.plan;
    expect(first.phases[0].state).toBe('open');
    await mark('P1', 'done');

    cli.reply = planReply(PLAN.replace('Writes are queued', 'Writes are sent later'));
    await send(id, 'Change P2');
    const { chat } = (await request(`/api/sessions/${id}/project-plan`)).body;
    expect(chat.draft.content).toContain('Status: done (');
    expect(await request(base, 'POST', { sessionId: id, revision: first.revision })).toMatchObject({ status: 409, body: { code: 'stale' } });
    const second = await request(base, 'POST', { sessionId: id, revision: chat.current.revision });
    expect(second.body.plan.phases[0].state).toBe('done');
    expect(second.body.plan.content).toBe(chat.draft.content);
    expect(second.body.plan.content).toContain('Writes are sent later');
    expect(await fs.readdir(path.dirname(planFile()))).toEqual(['offline-mode.md']);
    expect((await request(base, 'POST', { content: PLAN })).body.plan.slug).toBe('offline-mode-2');
  });

  it('keeps job-list chats read-only on every turn and gives them the phase text', async () => {
    await writePlanFile();
    cli.reply = JOBS;
    const id = (await startJobs()).body.session.id;
    await idle(id);
    await send(id, 'Merge the jobs');
    for (const call of calls) {
      expect(call).toMatchObject({ readOnly: true, approvalMode: 'ask' });
      expect(call.prompt).toContain('**Goal:** Reads work offline.');
      expect(call.prompt).toContain('P1-C1 [auto]: `pnpm test cache`');
      expect(call.prompt).toContain('Run as chain');
      expect(call.prompt).not.toContain('Writes are queued');
    }
    expect((await request(base, 'POST', { sessionId: id, content: PLAN })).status).toBe(400);
    expect((await request('/api/sessions/nope/project-plan')).body.chat).toBeNull();
  });

  it('refuses unusable drafts and deletes the chat when its turn cannot start', async () => {
    for (const body of [{}, { goal: 'x', backend: 'other' }, { document: '../secret.md' }, { document: '/etc/passwd' }]) {
      expect((await request(`${base}/draft`, 'POST', { ...AGENT, ...body })).status).toBe(400);
    }
    vi.spyOn(daemon.sessions, 'startTurn').mockRejectedValueOnce(new Error('no agent'));
    expect((await request(`${base}/draft`, 'POST', { ...AGENT, goal: 'x' })).status).toBe(400);
    expect(daemon.db.listSessions()).toEqual([]);
  });

  it('reads only a complete plan block out of a reply', () => {
    const inner = PLAN.replace('**Goal:** Writes', '```sh\nls\n```\n\n**Goal:** Writes');
    expect(extractPlanBlock(planReply(inner))).toBe(inner.trimEnd());
    expect(extractPlanBlock(`\`\`\`\`markdown\n${PLAN}`)).toBeNull();
    expect(extractPlanBlock('```ts\nconst a = 1;\n```')).toBeNull();
  });
});

describe('Saving outside a turn', () => {
  /** A bare "GitHub" and the project folder on branch work with one pushed commit. */
  function initRepo(autoPush: boolean) {
    const origin = path.join(tmp, 'origin.git');
    git(tmp, 'init', '--bare', '-b', 'main', origin);
    git(repo, 'init', '-b', 'main');
    for (const [k, v] of [['user.email', 't@local'], ['user.name', 'T'], ['commit.gpgsign', 'false']]) git(repo, 'config', k!, v!);
    git(repo, 'commit', '--allow-empty', '-m', 'init');
    git(repo, 'remote', 'add', 'origin', origin);
    git(repo, 'push', '-u', 'origin', 'main');
    git(repo, 'checkout', '-b', 'work');
    git(repo, 'push', '-u', 'origin', 'work');
    daemon.db.updateWorkspaceGitSync(workspaceId, { autoPush, workBranch: 'work' });
    return origin;
  }

  it('commits and pushes only the plan file with Always push on', async () => {
    const origin = initRepo(true);
    await fs.writeFile(path.join(repo, 'staged.txt'), 'mine');
    git(repo, 'add', 'staged.txt');
    await fs.writeFile(path.join(repo, 'loose.txt'), 'mine');
    const lock = vi.spyOn(daemon.sessions, 'withGitLock');

    const saved = await request(base, 'POST', { content: PLAN });
    expect(saved.body.git).toMatchObject({ committed: true, pushed: true });
    expect(git(origin, 'show', '--name-only', '--format=%s', 'work').split('\n').filter(Boolean)).toEqual([
      'Add plan "Offline mode"',
      'docs/plans/offline-mode.md',
    ]);
    const head = git(repo, 'rev-parse', '--short', 'HEAD');
    const marked = await mark('P1', 'done');
    expect(marked.body.git).toMatchObject({ committed: true, pushed: true });
    expect(git(origin, 'show', 'work:docs/plans/offline-mode.md')).toMatch(new RegExp(`Status: done \\(\\d{4}-\\d\\d-\\d\\d, ${head}\\)`));
    expect(git(repo, 'status', '--porcelain')).toBe('A  staged.txt\n?? loose.txt');
    expect(lock.mock.calls.map(([key]) => key)).toEqual([repo, repo]);
  });

  it('works for a project folder below the top of its repository', async () => {
    const origin = initRepo(true);
    const sub = path.join(repo, 'app');
    await fs.mkdir(sub);
    const id = daemon.db.createOrOpenWorkspace(sub).id;
    daemon.db.updateWorkspaceGitSync(id, { autoPush: true, workBranch: 'work' });
    const saved = await request(`/api/workspaces/${id}/project-plans`, 'POST', { content: PLAN });
    expect(saved.body.git).toMatchObject({ committed: true, pushed: true });
    expect(git(origin, 'ls-tree', '-r', '--name-only', 'work')).toBe('app/docs/plans/offline-mode.md');
  });

  it('leaves the file uncommitted and says so when it cannot or should not commit', async () => {
    initRepo(false);
    const saved = await request(base, 'POST', { content: PLAN });
    expect(saved.body.git).toMatchObject({ committed: false, pushed: false, message: expect.stringContaining('Always push is off') });
    expect(git(repo, 'status', '--porcelain', '-uall')).toBe('?? docs/plans/offline-mode.md');
    expect(git(repo, 'rev-list', '--count', 'HEAD')).toBe('1');

    daemon.db.updateWorkspaceGitSync(workspaceId, { autoPush: true, workBranch: 'work' });
    // A running chat changed the plan too: its unfinished edits must not be committed
    daemon.sessions.turnFiles.begin(repo, 'other', 'turn');
    daemon.sessions.turnFiles.record('turn', ['docs/plans/offline-mode.md']);
    expect((await mark('P1', 'done')).body.git).toMatchObject({ committed: false, message: expect.stringContaining('running chat') });
    daemon.sessions.turnFiles.end('turn');

    git(repo, 'checkout', 'main');
    expect((await mark('P1', 'reopen')).body.git).toMatchObject({ committed: false, message: expect.stringContaining('main') });
    git(repo, 'checkout', 'work');
    await fs.writeFile(path.join(repo, '.gitignore'), 'docs/\n');
    expect((await mark('P1', 'skip')).body.git).toMatchObject({ committed: false, message: expect.stringContaining('ignores') });
    expect(git(repo, 'rev-list', '--count', 'HEAD')).toBe('1');
  });

  it('keeps the commit and reports it when GitHub cannot be reached', async () => {
    initRepo(true);
    git(repo, 'remote', 'set-url', 'origin', path.join(tmp, 'gone.git'));
    const { body } = await request(base, 'POST', { content: PLAN });
    expect(body.git).toMatchObject({ committed: true, pushed: false, message: expect.stringContaining('push failed') });
    expect(body.plan.phases).toHaveLength(2);
  });
});

describe('Plan files', () => {
  it('refuses to change a file that changed since it was read', async () => {
    await writePlanFile();
    const { revision } = await plan();
    const edited = PLAN.replace('Reads work', 'All reads work');
    await fs.writeFile(planFile(), edited);
    expect(await mark('P1', 'done', revision)).toMatchObject({ status: 409, body: { code: 'stale' } });
    expect(await request(`${base}/offline-mode`, 'PUT', { content: PLAN, revision })).toMatchObject({ status: 409, body: { code: 'stale' } });
    expect((await request(`${base}/offline-mode`, 'PUT', { content: PLAN })).status).toBe(409);
    expect(await fs.readFile(planFile(), 'utf8')).toBe(edited);
  });

  it('keeps Windows line endings and refuses text that is not a plan', async () => {
    await writePlanFile(PLAN.replace(/\n/g, '\r\n'));
    const next = PLAN.replace('Reads work', 'All reads work');
    const { revision } = await plan();
    expect((await request(`${base}/offline-mode`, 'PUT', { content: 'hello', revision })).status).toBe(400);
    expect((await request(`${base}/offline-mode`, 'PUT', { content: next, revision })).status).toBe(200);
    expect(await fs.readFile(planFile(), 'utf8')).toBe(next.replace(/\n/g, '\r\n'));
    expect((await request(`${base}/missing`, 'PUT', { content: next, revision })).status).toBe(404);
  });

  it('never reads or writes outside docs/plans', async () => {
    const outside = path.join(tmp, 'secret.md');
    await fs.writeFile(outside, PLAN);
    await fs.writeFile(path.join(repo, 'README.md'), PLAN);
    await writePlanFile();
    for (const slug of ['..%2F..%2FREADME', '..%5C..%5CREADME', '%2Fetc%2Fpasswd', '.hidden', 'a%00b', 'C:x', 'nul']) {
      expect((await request(`${base}/${slug}`)).status, slug).toBe(400);
      expect((await request(`${base}/${slug}`, 'PUT', { content: PLAN, revision: 'x' })).status, slug).toBe(400);
      expect((await request(`${base}/${slug}/phases/P1/status`, 'POST', { action: 'done', revision: 'x' })).status, slug).toBe(400);
    }
    expect((await request(base, 'POST', { content: PLAN.replace('Offline mode', '../../Évil: x') })).body.plan.slug).toBe('evil-x');

    // Windows needs special rights for a file link
    if (process.platform !== 'win32') {
      await fs.symlink(outside, planFile('link'));
      expect((await request(`${base}/link`)).status).toBe(409);
    }
    expect((await request(base)).body.plans.map((p: { slug: string }) => p.slug)).toEqual(['evil-x', 'offline-mode']);

    // The folder itself points elsewhere
    await fs.rename(path.join(repo, 'docs'), path.join(tmp, 'elsewhere'));
    await fs.symlink(path.join(tmp, 'elsewhere'), path.join(repo, 'docs'), 'junction');
    const before = await fs.readdir(path.join(tmp, 'elsewhere', 'plans'));
    expect((await request(`${base}/offline-mode`)).status).toBe(409);
    expect((await request(base, 'POST', { content: PLAN })).status).toBe(409);
    expect(await fs.readdir(path.join(tmp, 'elsewhere', 'plans'))).toEqual(before);
    expect(await fs.readFile(outside, 'utf8')).toBe(PLAN);
  });

  it('tells every window when a plan or a phase state changes, and only then', async () => {
    const ws = new WebSocket(`${daemon.url.replace('http', 'ws')}/ws`, { headers: { Authorization: `Bearer ${daemon.localAuthToken}` } });
    const seen: Array<{ slug: string; plan: { phases: Array<{ state: string }> } | null }> = [];
    ws.on('message', (raw) => {
      const event = JSON.parse(String(raw));
      if (event.type === 'project_plan_changed') seen.push(event);
    });
    await new Promise((r) => ws.once('open', r));
    const states = () => seen.map((e) => e.plan?.phases[0]!.state ?? null);

    await request(base, 'POST', { content: PLAN });
    cli.reply = JOBS;
    await idle((await startJobs()).body.session.id);
    await vi.waitFor(() => expect(states()).toEqual(['open', 'drafting-jobs', 'jobs-ready']));
    daemon.sessions.projectPlans.refresh(workspaceId);

    // Changed and then deleted by hand or by a pull: noticed after the next turn in the folder
    await fs.rm(planFile());
    const other = daemon.db.createSession({ workspaceId, title: 'chat', backend: 'claude-code' });
    await send(other.id, 'hi');
    await vi.waitFor(() => expect(states()).toEqual(['open', 'drafting-jobs', 'jobs-ready', null]));
    ws.close();
  });
});
