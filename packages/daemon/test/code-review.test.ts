import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { GitHubService, GitService, runGit, type AgentEvent, type GhRunner, type MessageAttachment } from '@local-code/core';
import { LocalCodeDatabase } from '../src/db/database.js';
import { CodeReviewService } from '../src/runtime/code-review-service.js';
import type { SessionManager } from '../src/runtime/session-manager.js';

const PR_DIFF = 'diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1,2 @@\n one\n+two\n';
const REPLY =
  '```json\n{"findings":[{"file":"a.txt","line":2,"severity":"major","summary":"bad line"},{"file":"z","summary":"other"}]}\n```';

interface Started {
  sessionId: string;
  prompt: string;
  attachments?: MessageAttachment[];
  options?: { readOnly?: boolean; modelNote?: string; cwd?: string };
}

let dir: string;
let home: string;
let db: LocalCodeDatabase;
let workspaceId: string;
let started: Started[];
let ghCalls: Array<{ args: string[]; input?: string }>;
let service: CodeReviewService;
let host: { isStopping: boolean };
let events: AgentEvent[];
let aborted: string[];
let turnListener: (e: AgentEvent) => void;
let settleListener: (s: { sessionId: string; turnId: string; push: { status: string; message: string } | null }) => void;
let chainListener: (e: {
  type: string;
  chain: {
    id: string;
    status: string;
    workspaceId: string;
    planLink?: { slug: string; phaseId: string; planTitle: string };
    jobs?: Array<{ title: string; prompt: string; status: string }>;
  };
}) => void;
let github: GitHubService;
const running = new Set<string>();
const previousHome = process.env.LOCAL_CODE_HOME;

let headSha = 'sha1';

const gh: GhRunner = async (args, options) => {
  ghCalls.push({ args, input: options?.input });
  if (args[1] === 'view') return JSON.stringify({ headRefOid: headSha, headRefName: 'work', baseRefName: 'main', title: 'T' });
  if (args[1] === 'diff') return PR_DIFF;
  if (args[1] === 'list') return JSON.stringify([{ number: 7 }]);
  return JSON.stringify({ html_url: 'https://github.com/o/r/pull/7#r1' });
};

const tick = async (count: number) => {
  for (let i = 0; i < 200 && started.length < count; i++) await new Promise((r) => setTimeout(r, 20));
};

beforeEach(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'lc-review-home-'));
  process.env.LOCAL_CODE_HOME = home;
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lc-review-repo-'));
  await runGit(['init', '-b', 'main'], { cwd: dir });
  await runGit(['config', 'user.email', 't@example.com'], { cwd: dir });
  await runGit(['config', 'user.name', 'T'], { cwd: dir });
  await runGit(['remote', 'add', 'origin', 'https://github.com/o/r.git'], { cwd: dir });
  await fs.writeFile(path.join(dir, 'a.txt'), 'one\n');
  await fs.writeFile(path.join(dir, 'AGENTS.md'), 'PROJECT-RULE\n');
  await runGit(['add', '-A'], { cwd: dir });
  await runGit(['commit', '-m', 'base'], { cwd: dir });
  await runGit(['switch', '-c', 'work'], { cwd: dir });
  await fs.writeFile(path.join(dir, 'a.txt'), 'one\ntwo\n');

  db = new LocalCodeDatabase(path.join(home, 'state.db'));
  workspaceId = db.createOrOpenWorkspace(dir).id;
  started = [];
  events = [];
  aborted = [];
  headSha = 'sha1';
  ghCalls = [];
  running.clear();
  github = new GitHubService({ apiBaseUrl: 'http://127.0.0.1:1' });
  const fake = {
    isStopping: false,
    subscribe: (l: typeof turnListener) => (turnListener = l),
    onTurnSettled: (l: typeof settleListener) => (settleListener = l),
    abortTurn: (id: string) => aborted.push(id),
    git: new GitService(),
    github,
    credentials: { getGitHubToken: async () => 'token' },
    chains: {
      list: () => [{ id: 'old', status: 'done', workspaceId }],
      subscribe: (l: typeof chainListener) => (chainListener = l),
    },
    announce: (e: AgentEvent) => events.push(e),
    isRunning: (id: string) => running.has(id),
    startTurn: async (
      sessionId: string,
      prompt: string,
      _model?: string,
      attachments?: MessageAttachment[],
      options?: Started['options']
    ) => {
      started.push({ sessionId, prompt, attachments, options });
      return { turnId: `turn_${started.length}` };
    },
  };
  host = fake;
  service = new CodeReviewService(db, fake as unknown as SessionManager);
  service.gh = gh;
});

afterEach(async () => {
  db.close();
  if (previousHome === undefined) delete process.env.LOCAL_CODE_HOME;
  else process.env.LOCAL_CODE_HOME = previousHome;
  await fs.rm(dir, { recursive: true, force: true });
  await fs.rm(home, { recursive: true, force: true });
});

const reply = (sessionId: string, content: string) =>
  db.insertMessage({ id: `msg_${Math.random()}`, sessionId, turnId: 'turn_1', role: 'assistant', content, createdAt: Date.now() });

describe('code review service', () => {
  it('starts a read-only turn in a new chat with the diff and project rules', async () => {
    const session = await service.start(workspaceId, { backend: 'codex', model: 'gpt', target: { kind: 'branch' } });
    expect(session).toMatchObject({ backend: 'codex', codexModel: 'gpt', approvalMode: 'ask' });
    expect(session.title).toContain('Review: branch work');
    expect(started[0].options).toMatchObject({ readOnly: true });
    expect(started[0].options?.modelNote).toContain('+two');
    expect(started[0].options?.modelNote).toContain('PROJECT-RULE');
  });

  it('attaches the diff for Antigravity', async () => {
    await service.start(workspaceId, { backend: 'antigravity', target: { kind: 'branch' } });
    expect(Buffer.from(started[0].attachments![0].data!, 'base64').toString()).toContain('+two');
    expect(started[0].options?.modelNote).not.toContain('+two');
  });

  it('lists the files importing the changed ones, inline and shorter for Antigravity', async () => {
    await fs.writeFile(path.join(dir, 'lib.ts'), 'export const lib = 1;\n');
    for (let i = 0; i < 60; i++) {
      await fs.writeFile(path.join(dir, `user${i}.ts`), "import { lib } from './lib.js';\n");
    }
    await runGit(['add', '-A'], { cwd: dir });
    await runGit(['commit', '-m', 'lib'], { cwd: dir });
    await runGit(['branch', '-f', 'main'], { cwd: dir });
    await fs.writeFile(path.join(dir, 'lib.ts'), 'export const other = 1;\n');

    for (const backend of ['codex', 'antigravity'] as const) {
      await service.start(workspaceId, { backend, target: { kind: 'branch' } });
    }
    const [full, small] = started.map((s) => s.options!.modelNote!.match(/^- user\d+\.ts imports lib\.ts/gm)!.length);
    expect(full).toBe(40);
    expect(small).toBeGreaterThan(0);
    expect(small).toBeLessThanOrEqual(40);
    expect(started[1].options!.modelNote!.length).toBeLessThan(8000);
    expect(started[1].options!.modelNote).not.toContain('+export const other');
    expect(Buffer.from(started[1].attachments![0].data!, 'base64').toString()).toContain('+export const other');
  });

  it('posts the findings of a PR review through gh', async () => {
    const session = await service.start(workspaceId, { backend: 'claude-code', target: { kind: 'pr', number: 7 } });
    reply(session.id, REPLY);
    expect(service.get(session.id).findings).toHaveLength(2);
    const posted = await service.post(session.id);
    expect(posted).toMatchObject({ number: 7, comments: 1 });
    const call = ghCalls.at(-1)!;
    expect(call.args).toEqual(['api', 'repos/o/r/pulls/7/reviews', '--method', 'POST', '--input', '-']);
    expect(JSON.parse(call.input!)).toMatchObject({
      event: 'COMMENT',
      commit_id: 'sha1',
      comments: [{ path: 'a.txt', line: 2, side: 'RIGHT', body: '**major**: bad line' }],
    });
    expect(service.get(session.id).postedUrl).toContain('pull/7');
  });

  it('finds the PR of a reviewed branch, and reports bad JSON without posting', async () => {
    const session = await service.start(workspaceId, { backend: 'claude-code', target: { kind: 'branch' } });
    reply(session.id, '```json\n{"findings":[,]}\n```');
    expect(service.get(session.id).error).toMatch(/not valid JSON/);
    await expect(service.post(session.id)).rejects.toThrow(/no findings/);
    reply(session.id, REPLY);
    expect((await service.post(session.id)).number).toBe(7);
    expect(ghCalls.some((c) => c.args[1] === 'list' && c.args.includes('work'))).toBe(true);
  });

  it('"Fix these" starts a normal turn with the findings', async () => {
    const session = await service.start(workspaceId, { backend: 'claude-code', target: { kind: 'pr', number: 7 } });
    running.add(session.id);
    await expect(service.fix(session.id)).rejects.toThrow(/still running/);
    running.clear();
    reply(session.id, REPLY);
    await service.fix(session.id, [0]);
    expect(started[1].options).toBeUndefined();
    expect(started[1].prompt).toContain('a.txt:2: bad line');
    expect(started[1].prompt).not.toContain('other');
  });

  it('auto-reviews when a job chain finishes, once, and only when enabled', async () => {
    const done = (id: string) =>
      chainListener({ type: 'job_chain_updated', chain: { id, status: 'done', workspaceId } });
    done('c0');
    service.setAutoReview(workspaceId, { onChain: true, backend: 'codex' });
    done('old');
    done('c1');
    await tick(1);
    done('c1');
    await new Promise((r) => setTimeout(r, 100));
    expect(started).toHaveLength(1);
    expect(db.getSession(started[0].sessionId)?.backend).toBe('codex');

    // Plan-linked chains are reviewed by ProjectPlanReviewRunner, not workspace CodeReviewService auto-review
    chainListener({
      type: 'job_chain_updated',
      chain: {
        id: 'c_plan',
        status: 'done',
        workspaceId,
        planLink: { slug: 'offline-mode', phaseId: 'P1', planTitle: 'Offline mode' },
      },
    });
    await service.onChainDone({
      workspaceId,
      jobs: [],
      planLink: { slug: 'offline-mode', phaseId: 'P1', planTitle: 'Offline mode' },
    });
    await new Promise((r) => setTimeout(r, 100));
    expect(started).toHaveLength(1);
  });

  it('auto-reviews a PR AgenticDeck created in that repository', async () => {
    const created = { owner: 'O', repo: 'R', head: 'work', pr: { number: 7 } as never };
    await service.onPrCreated(created);
    expect(started).toHaveLength(0);
    service.setAutoReview(workspaceId, { onPr: true });
    await service.onPrCreated({ ...created, repo: 'elsewhere' });
    expect(started).toHaveLength(0);
    await service.onPrCreated(created);
    expect(started).toHaveLength(1);
    expect(started[0].options?.readOnly).toBe(true);
  });
});

describe('requirements given to the reviewer', () => {
  const message = (sessionId: string, turnId: string, role: 'user' | 'assistant', content: string) =>
    db.insertMessage({ id: `msg_${Math.random()}`, sessionId, turnId, role, content, createdAt: Date.now() });

  it("a turn review gets the user's message of that turn, never the agent's reply", async () => {
    const chat = db.createSession({ workspaceId, title: 'Feature' });
    message(chat.id, 'turn_old', 'user', 'OLDER-REQUEST');
    message(chat.id, 'turn_x', 'user', 'ADD-A-SECOND-LINE');
    message(chat.id, 'turn_x', 'assistant', 'AGENT-SUMMARY: all done');
    const { stdout } = await runGit(['rev-parse', 'HEAD'], { cwd: dir });
    db.insertCheckpoint({
      id: 'cp',
      sessionId: chat.id,
      turnId: 'turn_x',
      ref: 'r',
      commitSha: stdout.trim(),
      summary: '',
      createdAt: 1,
    });
    await service.start(workspaceId, {
      backend: 'claude-code',
      target: { kind: 'turn', sessionId: chat.id, checkpointId: 'cp' },
    });
    const note = started[0].options!.modelNote!;
    expect(note).toContain('<requirements>\nADD-A-SECOND-LINE\n</requirements>');
    expect(note).not.toContain('AGENT-SUMMARY');
    expect(note).not.toContain('OLDER-REQUEST');
  });

  it("a branch review gets the dialog's text, capped", async () => {
    await service.start(workspaceId, {
      backend: 'antigravity',
      target: { kind: 'branch' },
      requirements: `WANTED ${'x'.repeat(50_000)}`,
    });
    const note = started[0].options!.modelNote!;
    expect(note).toContain('WANTED');
    expect(note.length).toBeLessThan(10_000);
  });

  it("a chain review gets the prompts of the chain's finished jobs, and never loops", async () => {
    service.setAutoReview(workspaceId, { onChain: true, fixLoop: true } as never);
    chainListener({
      type: 'job_chain_updated',
      chain: {
        id: 'c2',
        status: 'done',
        workspaceId,
        jobs: [
          { title: 'One', prompt: 'JOB-ONE-PROMPT', status: 'done' },
          { title: 'Two', prompt: 'SKIPPED-PROMPT', status: 'skipped' },
        ],
      },
    });
    await tick(1);
    expect(started[0].options?.modelNote).toContain('## Job 1: One\nJOB-ONE-PROMPT');
    expect(started[0].options?.modelNote).not.toContain('SKIPPED-PROMPT');
    expect(service.loopOf(started[0].sessionId)).toBeNull();
  });
});

describe('fix and re-review loop', () => {
  const block = (...list: Array<[severity: string, summary: string]>) =>
    `\`\`\`json\n${JSON.stringify({ findings: list.map(([severity, summary]) => ({ file: 'a.txt', line: 2, severity, summary })) })}\n\`\`\``;
  const BUG_A = 'The second line breaks the parser on Windows';
  const BUG_B = 'Missing requirement: no error message for empty input';
  const BUG_C = 'Password gets logged in plain text';

  /** Ends the newest started turn. */
  const endTurn = (content: string, end: Partial<AgentEvent> & { push?: { status: string; message: string } } = {}) => {
    const { sessionId } = started.at(-1)!;
    const turnId = `turn_${started.length}`;
    if (content) {
      db.insertMessage({ id: `msg_${Math.random()}`, sessionId, turnId, role: 'assistant', content, createdAt: Date.now() });
    }
    const { push, ...event } = end;
    turnListener({ type: 'turn_complete', status: 'completed', ...event, sessionId, turnId } as AgentEvent);
    settleListener({ sessionId, turnId, push: push ?? null });
  };
  /** A fix that changes the code, up to the start of the next review. */
  const fixAndContinue = async (text: string) => {
    const count = started.length;
    await fs.writeFile(path.join(dir, 'a.txt'), text);
    endTurn('Fixed. AUTHOR-SUMMARY');
    await tick(count + 1);
  };
  const begin = async (extra: object = {}) => {
    const session = await service.start(workspaceId, {
      backend: 'codex',
      target: { kind: 'branch' },
      requirements: 'THE-REQUEST',
      fixLoop: true,
      ...extra,
    });
    return session.id;
  };
  const ended = async (sessionId: string) => {
    for (let i = 0; i < 200 && service.loopOf(sessionId)?.status !== 'done'; i++) await new Promise((r) => setTimeout(r, 10));
    return service.loopOf(sessionId)!;
  };

  it('is off by default', async () => {
    const session = await service.start(workspaceId, { backend: 'codex', target: { kind: 'branch' } });
    endTurn(block(['critical', BUG_A]));
    await new Promise((r) => setTimeout(r, 100));
    expect(started).toHaveLength(1);
    expect(service.loopOf(session.id)).toBeNull();
  });

  it('reviews, fixes and reviews again in a fresh read-only chat until nothing blocking is left', async () => {
    const first = await begin({ fixApprovalMode: 'auto-edit' });
    expect(service.loopOf(first)).toMatchObject({ status: 'reviewing', round: 1, maxRounds: 3 });
    endTurn(block(['major', BUG_A], ['nit', 'typo']));
    await tick(2);
    // The fix is a normal turn in its own chat, with only the blocking findings
    const fix = started[1];
    expect(service.loopOf(first)).toMatchObject({ status: 'fixing', fixSessionId: fix.sessionId });
    expect(db.getSession(fix.sessionId)?.approvalMode).toBe('auto-edit');
    expect(fix.options?.readOnly).toBeUndefined();
    expect(fix.options?.modelNote).toContain('THE-REQUEST');
    expect(fix.prompt).toContain(BUG_A);
    expect(fix.prompt).not.toContain('typo');
    await expect(service.fix(first)).rejects.toThrow(/still working/);

    await fixAndContinue('one\nTWO\n');
    const second = started[2];
    expect(new Set([first, fix.sessionId, second.sessionId]).size).toBe(3);
    expect(second.options).toMatchObject({ readOnly: true });
    expect(db.getSession(second.sessionId)?.approvalMode).toBe('ask');
    expect(second.options?.modelNote).toContain('+TWO');
    expect(second.options?.modelNote).toContain('THE-REQUEST');
    expect(second.options?.modelNote).not.toContain('AUTHOR-SUMMARY');
    expect(service.loopOf(second.sessionId)).toMatchObject({ status: 'reviewing', round: 2 });

    endTurn(block(['minor', 'small thing']));
    const loop = await ended(first);
    expect(loop).toMatchObject({ endReason: 'clean', round: 2, findingsSessionId: second.sessionId });
    expect(loop.unresolved.map((f) => f.summary)).toEqual(['small thing']);
    expect(started).toHaveLength(3);
    expect(events.some((e) => e.type === 'review_loop_updated')).toBe(true);
  });

  it('stops after three reviews with the unresolved findings, every review read-only', async () => {
    const first = await begin();
    endTurn(block(['major', BUG_A]));
    await tick(2);
    await fixAndContinue('one\n2\n');
    endTurn(block(['major', BUG_B]));
    await tick(4);
    expect(started[3].sessionId).toBe(started[1].sessionId);
    await fixAndContinue('one\n3\n');
    endTurn(block(['critical', BUG_C]));
    const loop = await ended(first);
    expect(loop).toMatchObject({ endReason: 'max_rounds', round: 3 });
    expect(loop.unresolved).toMatchObject([{ severity: 'critical', summary: BUG_C }]);
    expect(started.map((s) => s.options?.readOnly === true)).toEqual([true, false, true, false, true]);
    // The chat with the fixes shows the result too, until the user goes on there
    expect(service.loopOf(started[1].sessionId)?.id).toBe(loop.id);
  });

  it('stops when the same findings come back, and when the fix changed nothing', async () => {
    const first = await begin();
    endTurn(block(['major', BUG_A]));
    await tick(2);
    await fixAndContinue('one\n2\n');
    endTurn(block(['critical', `${BUG_A} again`]));
    expect(await ended(first)).toMatchObject({ endReason: 'repeated', round: 2 });
    expect(started).toHaveLength(3);

    const other = await begin();
    endTurn(block(['major', BUG_A]));
    await tick(5);
    endTurn('This finding is wrong.');
    const loop = await ended(other);
    expect(loop.endReason).toBe('no_changes');
    expect(loop.unresolved).toHaveLength(1);
    expect(started).toHaveLength(5);
  });

  it('unreadable findings end the loop and never count as a pass', async () => {
    for (const bad of [
      '```json\n{"findings":[,]}\n```',
      'All good!',
      '```json\n{"findings":[]}\n```\n```json\n{"findings":[{"file":',
      '```json\n{"findings":[{"file":"a","severity":"nit","summary":"x"},{"severity":"critical","summary":"no file"}]}\n```',
      '```json\n{"findings":[{"file":"a","severity":"very bad","summary":"x"}]}\n```',
    ]) {
      const count = started.length;
      const id = await begin();
      endTurn(bad);
      expect((await ended(id)).endReason).toBe('invalid_findings');
      expect(started).toHaveLength(count + 1);
    }
  });

  it('keeps the last readable findings when a later review cannot be read', async () => {
    const first = await begin();
    endTurn(block(['major', BUG_A]));
    await tick(2);
    await fixAndContinue('one\n2\n');
    endTurn('Looks fine now.');
    const loop = await ended(first);
    expect(loop).toMatchObject({ endReason: 'invalid_findings', findingsSessionId: first });
    expect(loop.unresolved).toMatchObject([{ summary: BUG_A }]);
  });

  it('ends on an error, a usage limit, a push conflict or a stopped turn', async () => {
    const cases: Array<[string, Parameters<typeof endTurn>[1], string]> = [
      ['', { type: 'turn_error', error: 'boom' }, 'error'],
      ['', { type: 'turn_error', error: 'usage limit reached' }, 'usage_limit'],
      ["You've hit your 5-hour limit · resets 1am (America/Sao_Paulo)", {}, 'usage_limit'],
      ['partial', { status: 'max_steps' } as never, 'error'],
      ['partial', { status: 'aborted' } as never, 'stopped'],
      ['Fixed.', { push: { status: 'error', message: 'conflict' } }, 'error'],
    ];
    for (const [content, end, reason] of cases) {
      const count = started.length;
      const id = await begin();
      endTurn(block(['major', BUG_A]));
      await tick(count + 2);
      endTurn(content, end);
      const loop = await ended(id);
      expect(loop.endReason).toBe(reason);
      expect(loop.unresolved).toHaveLength(1);
      expect(started).toHaveLength(count + 2);
    }
  });

  it('Stop ends it at once, stops the running turn and starts nothing more', async () => {
    const id = await begin();
    await expect(begin()).rejects.toThrow(/already running/);
    expect(service.stopLoop(service.loopOf(id)!.id)).toMatchObject({ status: 'done', endReason: 'stopped' });
    expect(aborted).toEqual([id]);
    endTurn(block(['major', BUG_A]));
    await new Promise((r) => setTimeout(r, 100));
    expect(started).toHaveLength(1);
    expect(service.loopOf(id)?.endReason).toBe('stopped');
  });

  it('ends cleanly on a daemon restart, keeping the findings', async () => {
    const id = await begin();
    endTurn(block(['major', BUG_A]));
    await tick(2);
    host.isStopping = true;
    endTurn('partial', { status: 'aborted' } as never);
    await new Promise((r) => setTimeout(r, 50));
    expect(service.loopOf(id)?.status).toBe('fixing');

    const restarted = new CodeReviewService(db, { ...host, isStopping: false } as unknown as SessionManager);
    const loop = restarted.loopOf(id)!;
    expect(loop).toMatchObject({ status: 'done', endReason: 'interrupted' });
    expect(loop.unresolved).toHaveLength(1);
    await new Promise((r) => setTimeout(r, 50));
    expect(started).toHaveLength(2);
  });

  it('needs the reviewed branch checked out, and reviews a PR from the local branch', async () => {
    await expect(begin({ target: { kind: 'branch', branch: 'main' } })).rejects.toThrow(/Check out main/);
    await expect(begin({ target: { kind: 'pr', number: 7 } })).rejects.toThrow(/latest commit/);
    headSha = (await runGit(['rev-parse', 'HEAD'], { cwd: dir })).stdout.trim();
    const id = await begin({ target: { kind: 'pr', number: 7 } });
    expect(ghCalls.some((c) => c.args[1] === 'diff')).toBe(false);
    expect(started[0].options?.modelNote).toContain('+two');
    // Switching branches meanwhile must not send a fix elsewhere
    await runGit(['switch', '-c', 'elsewhere'], { cwd: dir });
    endTurn(block(['major', BUG_A]));
    expect(await ended(id)).toMatchObject({ endReason: 'error', message: expect.stringContaining('elsewhere') });
    expect(started).toHaveLength(1);
  });

  it('is forgotten with the last of its review chats', async () => {
    const id = await begin();
    const loopId = service.stopLoop(service.loopOf(id)!.id).id;
    db.deleteSession(id);
    expect(db.getMeta(`reviewLoop:${loopId}`)).toBeNull();
  });
});

describe('removed Gemini CLI backend', () => {
  it('moves stored chats and settings to Antigravity when the database opens', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lc-gemini-'));
    const file = path.join(dir, 'db.sqlite');
    const first = new LocalCodeDatabase(file);
    const ws = first.createOrOpenWorkspace(dir);
    const chat = first.createSession({ workspaceId: ws.id, title: 'Old chat', backend: 'gemini' as never });
    first.setMeta('auto', { backend: 'gemini' });
    first.close();

    const second = new LocalCodeDatabase(file);
    expect(second.getSession(chat.id)?.backend).toBe('antigravity');
    expect(second.getMeta('auto')).toEqual({ backend: 'antigravity' });
    second.close();
    await fs.rm(dir, { recursive: true, force: true });
  });
});
