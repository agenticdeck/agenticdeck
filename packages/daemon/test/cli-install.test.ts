import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CliInstallState, CliUpdateCommand } from '@local-code/core';
import { startDaemon, type RunningDaemon } from '@local-code/daemon';

let daemon: RunningDaemon | null = null;
let dataDir: string;
let previousHome: string | undefined;

beforeEach(() => {
  previousHome = process.env.LOCAL_CODE_HOME;
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-cli-install-api-'));
  process.env.LOCAL_CODE_HOME = dataDir;
});

afterEach(async () => {
  await daemon?.close();
  daemon = null;
  if (previousHome === undefined) delete process.env.LOCAL_CODE_HOME;
  else process.env.LOCAL_CODE_HOME = previousHome;
  fs.rmSync(dataDir, { recursive: true, force: true });
});

describe('CLI install routes', () => {
  it('runs only the fixed installer for a known CLI', async () => {
    daemon = await startDaemon({ port: 0, dbPath: ':memory:' });
    // Never resolves: nothing is really installed
    const runCommand = vi.fn((_command: CliUpdateCommand) => new Promise<number>(() => {}));
    daemon.sessions.cliInstalls.setDeps({
      platform: 'linux',
      home: '/home/u',
      findBinary: () => null,
      runCommand,
      freeBytes: async () => 50e9,
    });
    const base = daemon.url;
    const call = async (route: string, init?: RequestInit) => {
      const res = await fetch(`${base}${route}`, init);
      return { status: res.status, body: (await res.json()) as CliInstallState & { error?: string } };
    };

    const before = await call('/api/cli-install/codex');
    expect(before.body).toMatchObject({
      command: 'curl -fsSL https://chatgpt.com/codex/install.sh | sh',
      canInstallHere: true,
    });
    expect(runCommand).not.toHaveBeenCalled();

    const started = await call('/api/cli-install/codex', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ command: 'rm -rf /' }),
    });
    expect(started.status).toBe(202);
    expect(started.body.run?.state).toBe('running');
    expect(runCommand.mock.calls[0][0].args[1]).toBe(`set -o pipefail; ${before.body.command}`);

    expect((await call('/api/cli-install/codex', { method: 'POST' })).status).toBe(409);
    expect((await call('/api/cli-install/nope', { method: 'POST' })).status).toBe(404);
  });
});
