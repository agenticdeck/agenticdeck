import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { branchWorkflowRules, commitAndPushAll, GitService, prepareWorkBranch, writeBranchWorkflowRules } from '@local-code/core';
import { startDaemon, type RunningDaemon } from '@local-code/daemon';

let daemon: RunningDaemon | null = null;
let mockLlm: http.Server | null = null;
const tmpDirs: string[] = [];

afterEach(async () => {
  await daemon?.close();
  daemon = null;
  if (mockLlm) await new Promise<void>((r) => mockLlm!.close(() => r()));
  mockLlm = null;
  for (const d of tmpDirs.splice(0)) await fs.rm(d, { recursive: true, force: true }).catch(() => {});
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

/** A "GitHub" bare origin plus a local clone with one commit on main. */
async function makeRepo() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'local-code-autopush-'));
  tmpDirs.push(root);
  const origin = path.join(root, 'origin.git');
  const work = path.join(root, 'work');
  git(root, 'init', '--bare', '-b', 'main', origin);
  git(root, 'clone', origin, work);
  for (const [k, v] of [['user.email', 't@local'], ['user.name', 'T'], ['commit.gpgsign', 'false']]) git(work, 'config', k, v);
  await fs.writeFile(path.join(work, 'README.md'), '# app\n');
  git(work, 'add', '-A');
  git(work, 'commit', '-m', 'init');
  git(work, 'push', '-u', 'origin', 'main');
  return { root, origin, work };
}

describe('Always-push workflow', () => {
  it('leaves a CRLF AGENTS.md alone when its rules are already up to date', async () => {
    const { work } = await makeRepo();
    const file = path.join(work, 'AGENTS.md');
    const crlf = `# Rules\n\n${branchWorkflowRules('work', 'main')}\n`.replace(/\n/g, '\r\n');
    await fs.writeFile(file, crlf);
    await fs.writeFile(path.join(work, 'CLAUDE.md'), '@AGENTS.md\r\n');
    expect(await writeBranchWorkflowRules(work, 'work', 'main')).toEqual([]);
    expect(await writeBranchWorkflowRules(work, 'dev', 'main')).toEqual(['AGENTS.md']);
    const updated = await fs.readFile(file, 'utf8');
    expect(updated).toContain('`dev` branch');
    expect(updated.replace(/\r\n/g, '')).not.toContain('\n');
  });

  it('does not report an error when files differ only in line endings, but still reports real failures', async () => {
    const { work } = await makeRepo();
    git(work, 'config', 'core.autocrlf', 'true');
    await fs.writeFile(path.join(work, 'README.md'), '# app\r\n');
    expect(git(work, 'status', '--porcelain')).not.toBe('');
    const res = await commitAndPushAll(new GitService(), work, { message: 'eol only' });
    expect(res).toMatchObject({ status: 'nothing' });

    await fs.writeFile(path.join(work, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    await fs.writeFile(path.join(work, 'README.md'), '# changed\n');
    const failed = await commitAndPushAll(new GitService(), work, { message: 'blocked' });
    expect(failed).toMatchObject({ status: 'error' });
    expect(failed.message).toContain('Auto-commit failed');
  });

  it('switches to the work branch, writes AGENTS.md rules, and pushes each turn to origin/work (never main)', async () => {
    const { origin, work } = await makeRepo();
    const mainBefore = git(origin, 'rev-parse', 'main');

    // Mock LM Studio: first step writes a file, second step finishes
    let step = 0;
    mockLlm = http.createServer((req, res) => {
      if (req.url === '/api/v0/models') {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ data: [{ id: 'm', type: 'llm', state: 'loaded', loaded_context_length: 32768 }] }));
        return;
      }
      req.resume();
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        const send = (o: unknown) => res.write(`data: ${JSON.stringify(o)}\n\n`);
        if (step++ % 2 === 0) {
          send({
            choices: [{
              delta: { tool_calls: [{ index: 0, id: `c${step}`, type: 'function', function: { name: 'write_file', arguments: JSON.stringify({ path: `feature${step}.js`, content: 'export const x = 1;\n' }) } }] },
              finish_reason: 'tool_calls',
            }],
          });
        } else {
          send({ choices: [{ delta: { content: 'Done.' }, finish_reason: 'stop' }] });
        }
        res.end('data: [DONE]\n\n');
      });
    });
    await new Promise<void>((r) => mockLlm!.listen(0, '127.0.0.1', () => r()));
    const llmUrl = `http://127.0.0.1:${(mockLlm.address() as { port: number }).port}`;

    daemon = await startDaemon({ port: 0, dbPath: ':memory:' });
    const base = daemon.url;
    const json = { 'Content-Type': 'application/json' };
    await fetch(`${base}/api/settings`, { method: 'PUT', headers: json, body: JSON.stringify({ localProvider: 'lmstudio', lmStudioUrl: llmUrl }) });
    const { workspace } = (await (await fetch(`${base}/api/workspaces`, { method: 'POST', headers: json, body: JSON.stringify({ path: work }) })).json()) as { workspace: { id: string } };
    daemon!.db.updateWorkspaceSecurity(workspace.id, { trusted: true, allowAutonomousAutoAll: true });

    // main can't be the work branch
    const bad = await fetch(`${base}/api/workspaces/${workspace.id}/git-sync`, { method: 'PUT', headers: json, body: JSON.stringify({ autoPush: true, workBranch: 'main', writeRules: true }) });
    expect(bad.status).toBe(400);

    // Turn it on: switches to `work`, writes rules, pushes immediately
    const on = (await (await fetch(`${base}/api/workspaces/${workspace.id}/git-sync`, {
      method: 'PUT', headers: json, body: JSON.stringify({ autoPush: true, workBranch: 'work', writeRules: true }),
    })).json()) as { workspace: { autoPush: boolean; workBranch: string }; steps: string[] };
    expect(on.workspace).toMatchObject({ autoPush: true, workBranch: 'work' });
    expect(git(work, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('work');
    expect(git(origin, 'show', 'work:AGENTS.md')).toContain('All work in this repo happens on the `work` branch');
    expect(git(origin, 'show', 'work:CLAUDE.md')).toBe('@AGENTS.md');

    // Re-applying doesn't duplicate the rules block
    await fetch(`${base}/api/workspaces/${workspace.id}/git-sync`, { method: 'PUT', headers: json, body: JSON.stringify({ autoPush: true, workBranch: 'work', writeRules: true }) });
    expect((await fs.readFile(path.join(work, 'AGENTS.md'), 'utf8')).match(/## Branch workflow/g)).toHaveLength(1);

    // A chat turn edits a file → auto-committed and pushed to origin/work
    const { session } = (await (await fetch(`${base}/api/sessions`, { method: 'POST', headers: json, body: JSON.stringify({ workspaceId: workspace.id, approvalMode: 'auto-all' }) })).json()) as { session: { id: string } };
    const ws = new WebSocket(`${base.replace('http', 'ws')}/ws`);
    await new Promise((r) => ws.on('open', r));
    const pushed = new Promise<{ status: string; message: string; branch: string }>((resolve) =>
      ws.on('message', (raw) => {
        const e = JSON.parse(raw.toString());
        if (e.type === 'git_sync' && e.phase === 'push') resolve(e);
      })
    );
    await fetch(`${base}/api/sessions/${session.id}/turns`, { method: 'POST', headers: json, body: JSON.stringify({ prompt: 'add feature one' }) });
    const evt = await pushed;
    ws.close();
    expect(evt).toMatchObject({ status: 'pushed', branch: 'work' });
    expect(git(origin, 'show', 'work:feature1.js')).toBe('export const x = 1;');
    expect(git(origin, 'log', '-1', '--format=%s', 'work')).toBe('AgenticDeck: add feature one');
    expect(git(origin, 'rev-parse', 'main')).toBe(mainBefore); // main untouched
    expect(git(work, 'status', '--porcelain')).toBe('');

    // Change review: the turn's checkpoint lists feature1.js; rejecting it commits and pushes the revert
    const { checkpoints } = (await (await fetch(`${base}/api/sessions/${session.id}/checkpoints`)).json()) as { checkpoints: Array<{ id: string }> };
    const reviewUrl = `${base}/api/sessions/${session.id}/checkpoints/${checkpoints[0].id}/review`;
    const review = (await (await fetch(reviewUrl)).json()) as { files: Array<{ path: string; status: string; hunks: Array<{ id: string }> }> };
    expect(review.files).toMatchObject([{ path: 'feature1.js', status: 'added' }]);
    expect((await fetch(`${base}/api/sessions/${session.id}/checkpoints/nope/review`)).status).toBe(404);
    const stale = await fetch(`${reviewUrl}/reject`, { method: 'POST', headers: json, body: JSON.stringify({ path: 'feature1.js', hunkId: 'stale' }) });
    expect(stale.status).toBe(409);
    const rejected = (await (await fetch(`${reviewUrl}/reject`, {
      method: 'POST', headers: json, body: JSON.stringify({ path: 'feature1.js', hunkId: review.files[0].hunks[0].id }),
    })).json()) as { files: unknown[]; gitSync: { status: string; branch: string } };
    expect(rejected.files).toEqual([]);
    expect(rejected.gitSync).toMatchObject({ status: 'pushed', branch: 'work' });
    expect(git(origin, 'log', '-1', '--format=%s', 'work')).toBe('Reject a change in feature1.js from review');
    expect(() => git(origin, 'show', 'work:feature1.js')).toThrow();
    expect(git(origin, 'rev-parse', 'main')).toBe(mainBefore);
    expect(git(work, 'status', '--porcelain')).toBe('');
  });

  it('refuses to auto-push main and rebases onto newer GitHub commits before pushing', async () => {
    const { root, origin, work } = await makeRepo();
    const svc = new GitService();

    // On main with a work branch configured → skipped, nothing pushed
    await fs.writeFile(path.join(work, 'a.txt'), 'a');
    const skipped = await commitAndPushAll(svc, work, { message: 'x', workBranch: 'work', protectBranch: 'main' });
    expect(skipped.status).toBe('skipped');
    expect(git(origin, 'rev-list', '--count', 'main')).toBe('1');

    // Work branch on GitHub moved ahead from elsewhere (e.g. a web agent)
    git(work, 'checkout', '-b', 'work');
    await commitAndPushAll(svc, work, { message: 'local a', workBranch: 'work', protectBranch: 'main' });
    const other = path.join(root, 'other');
    git(root, 'clone', '-b', 'work', origin, other);
    for (const [k, v] of [['user.email', 'o@local'], ['user.name', 'O']]) git(other, 'config', k, v);
    await fs.writeFile(path.join(other, 'b.txt'), 'b');
    git(other, 'add', '-A');
    git(other, 'commit', '-m', 'remote b');
    git(other, 'push');

    await fs.writeFile(path.join(work, 'c.txt'), 'c');
    const res = await commitAndPushAll(svc, work, { message: 'local c', workBranch: 'work', protectBranch: 'main' });
    expect(res.status).toBe('pushed');
    expect(git(origin, 'log', '--format=%s', 'work').split('\n').slice(0, 3)).toEqual(['local c', 'remote b', 'local a']);
  });

  /** This computer's clone plus a second one ("the other computer"), both on `work`. */
  async function twoComputers() {
    const { root, origin, work } = await makeRepo();
    git(work, 'checkout', '-b', 'work');
    git(work, 'push', '-u', 'origin', 'work');
    const other = path.join(root, 'other');
    git(root, 'clone', '-b', 'work', origin, other);
    for (const [k, v] of [['user.email', 'o@local'], ['user.name', 'O']]) git(other, 'config', k, v);
    const commit = async (cwd: string, file: string, text: string, push = false) => {
      await fs.writeFile(path.join(cwd, file), text);
      git(cwd, 'add', '-A');
      git(cwd, 'commit', '-m', `${file} ${text}`);
      if (push) git(cwd, 'push');
    };
    const subjects = () => git(work, 'log', '--format=%s').split('\n');
    return { origin, work, other, commit, subjects, svc: new GitService() };
  }

  it('brings in commits from another computer before a turn, keeping local work', async () => {
    const { work, other, commit, subjects, svc } = await twoComputers();
    expect((await prepareWorkBranch(svc, work, 'work')).status).toBe('nothing');

    await commit(other, 'a.txt', '1', true);
    await fs.writeFile(path.join(work, 'draft.txt'), 'draft');
    const updated = await prepareWorkBranch(svc, work, 'work');
    expect(updated).toMatchObject({ status: 'updated', message: 'Updated work with 1 newer commit from GitHub' });
    expect(subjects()[0]).toBe('a.txt 1');
    expect(await fs.readFile(path.join(work, 'draft.txt'), 'utf8')).toBe('draft');

    // Commits made here but never pushed go on top of GitHub's
    await commit(other, 'b.txt', '1', true);
    await commit(work, 'c.txt', '1');
    expect((await prepareWorkBranch(svc, work, 'work', { allowRebase: false })).status).toBe('error');
    expect(subjects()[0]).toBe('c.txt 1');
    expect((await prepareWorkBranch(svc, work, 'work')).status).toBe('updated');
    expect(subjects().slice(0, 2)).toEqual(['c.txt 1', 'b.txt 1']);
  });

  it('reports a copy it cannot update and leaves local work alone', async () => {
    const { work, other, commit, subjects, svc } = await twoComputers();
    await commit(other, 'README.md', 'theirs', true);

    // Uncommitted edit to the same file
    await fs.writeFile(path.join(work, 'README.md'), 'mine');
    const dirty = await prepareWorkBranch(svc, work, 'work');
    expect(dirty.status).toBe('error');
    expect(dirty.message).toContain('GitHub has 1 newer commit on work');
    expect(await fs.readFile(path.join(work, 'README.md'), 'utf8')).toBe('mine');

    // Conflicting commit: the rebase is undone
    git(work, 'commit', '-am', 'mine');
    const conflict = await prepareWorkBranch(svc, work, 'work');
    expect(conflict.status).toBe('error');
    expect(conflict.message).toContain('conflicts');
    expect(subjects()[0]).toBe('mine');
    expect(git(work, 'status', '--porcelain')).toBe('');
    expect(git(work, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('work');
  });

  it('warns when GitHub cannot be reached, but not for repos without a remote', async () => {
    const { work, svc } = await twoComputers();
    git(work, 'remote', 'set-url', 'origin', path.join(work, 'missing.git'));
    const offline = await prepareWorkBranch(svc, work, 'work');
    expect(offline.status).toBe('skipped');
    expect(offline.message).toContain('may be out of date');

    git(work, 'remote', 'remove', 'origin');
    expect((await prepareWorkBranch(svc, work, 'work')).status).toBe('nothing');
  });

  // The public source copy has no AGENTS.md (scripts/export-public.mjs leaves it out)
  const agentsFile = path.join(__dirname, '../../../AGENTS.md');
  it.skipIf(!existsSync(agentsFile))("this repo's AGENTS.md has the current rules block", async () => {
    const agents = await fs.readFile(agentsFile, 'utf8');
    expect(agents.replace(/\r\n/g, '\n')).toContain(branchWorkflowRules('work', 'main'));
  });
});
