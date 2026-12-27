import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { freePort, type CliUpdatesState } from '@local-code/core';
import { startDaemon, type RunningDaemon } from '@local-code/daemon';

let daemon: RunningDaemon | null = null;
let dataDir: string;
let previousHome: string | undefined;

beforeEach(() => {
  previousHome = process.env.LOCAL_CODE_HOME;
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-cli-updates-api-'));
  process.env.LOCAL_CODE_HOME = dataDir;
});

afterEach(async () => {
  await daemon?.close();
  daemon = null;
  if (previousHome === undefined) delete process.env.LOCAL_CODE_HOME;
  else process.env.LOCAL_CODE_HOME = previousHome;
  fs.rmSync(dataDir, { recursive: true, force: true });
});

/** A daemon that sees only a pretend native Claude Code; the update ends when `finish` is called. */
async function start() {
  daemon = await startDaemon({ port: 0, dbPath: ':memory:' });
  const fake = { installed: '2.1.0', finish: (_code: number) => {} };
  const runCommand = vi.fn(
    (_command: { file: string; args: string[] }, _onOutput: (s: string) => void) =>
      new Promise<number>((resolve) => {
        fake.finish = (code) => {
          if (code === 0) fake.installed = '2.1.5';
          resolve(code);
        };
      })
  );
  daemon.sessions.cliUpdates.setDeps({
    platform: 'linux',
    home: '/home/u',
    env: () => ({}),
    findBinary: (p) => (p === 'claude-code' ? '/home/u/.local/bin/claude' : null),
    realpath: () => '/home/u/.local/share/claude/versions/x',
    exists: () => false,
    readFile: () => '{}',
    versionOutput: async () => fake.installed,
    runCommand,
    fetch: (async () => new Response('2.1.5')) as unknown as typeof fetch,
    freeBytes: async () => 50e9,
    refreshModels: () => {},
  });
  const base = daemon.url;
  const call = async (route: string, init?: RequestInit) => {
    const res = await fetch(`${base}${route}`, init);
    return { status: res.status, body: (await res.json()) as CliUpdatesState & { error?: string } };
  };
  const post = (route: string, body?: unknown) =>
    call(route, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  return { daemon, fake, runCommand, call, post };
}

describe('CLI update routes', () => {
  it('checks, updates with the fixed command only, and blocks new turns meanwhile', async () => {
    const { daemon, fake, runCommand, call, post } = await start();
    expect((await call('/api/cli-updates')).body).toMatchObject({ enabled: true, clis: [], canInstallHere: true });

    const checked = await post('/api/cli-updates/check');
    expect(checked.body.clis[0]).toMatchObject({ provider: 'claude-code', latestVersion: '2.1.5', notify: true });

    const started = await post('/api/cli-updates/claude-code/update', { command: 'rm -rf /', args: ['x'] });
    expect(started.status).toBe(202);
    expect(started.body.clis[0].run?.state).toBe('running');
    expect(runCommand.mock.calls[0][0]).toEqual({ file: '/home/u/.local/bin/claude', args: ['update'] });

    const ws = daemon.db.createOrOpenWorkspace(dataDir);
    const chat = daemon.db.createSession({ workspaceId: ws.id, title: 'chat', backend: 'claude-code' });
    await expect(daemon.sessions.startTurn(chat.id, 'hello')).rejects.toThrow(/being updated/);

    fake.finish(0);
    await vi.waitFor(async () => {
      expect((await call('/api/cli-updates')).body.clis[0].run).toMatchObject({ state: 'done', toVersion: '2.1.5' });
    });
  });

  it('refuses to update while that agent has a turn running', async () => {
    const { daemon, runCommand, post } = await start();
    await post('/api/cli-updates/check');
    vi.spyOn(daemon.sessions, 'runningTurns').mockReturnValue([
      { sessionId: 's', title: 'Fix the bug', backend: 'claude-code' },
    ]);
    const res = await post('/api/cli-updates/claude-code/update');
    expect(res.status).toBe(409);
    expect(res.body.error).toContain('Fix the bug');
    expect(runCommand).not.toHaveBeenCalled();
  });

  it('handles Later, Skip and unknown names', async () => {
    const { post, call } = await start();
    await post('/api/cli-updates/check');
    expect((await post('/api/cli-updates/claude-code/later')).body.clis[0].notify).toBe(false);
    expect((await post('/api/cli-updates/claude-code/skip')).body.clis[0].skipped).toBe(true);
    expect((await post('/api/cli-updates/nope/update')).status).toBe(404);
    expect((await post('/api/cli-updates/claude-code/remove')).status).toBe(404);
    expect((await call('/api/settings')).body).toMatchObject({ cliUpdateChecks: true });
  });

  it('never lets the phone remote install', async () => {
    const { daemon, runCommand, post } = await start();
    await post('/api/cli-updates/check');
    const port = await freePort();
    await post('/api/remote/enable', { port });
    const pairing = (await (await fetch(`${daemon.url}/api/remote/pairing`, { method: 'POST' })).json()) as {
      pairing: { code: string };
    };
    const lan = `http://127.0.0.1:${port}`;
    const paired = await fetch(`${lan}/pair`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ code: pairing.pairing.code, name: 'phone' }).toString(),
    });
    const cookie = paired.headers.get('set-cookie')!.split(';')[0];

    const seen = (await (await fetch(`${lan}/api/cli-updates`, { headers: { cookie } })).json()) as CliUpdatesState;
    expect(seen.canInstallHere).toBe(false);
    const res = await fetch(`${lan}/api/cli-updates/claude-code/update`, { method: 'POST', headers: { cookie } });
    expect(res.status).toBe(403);
    expect(runCommand).not.toHaveBeenCalled();
  });
});
