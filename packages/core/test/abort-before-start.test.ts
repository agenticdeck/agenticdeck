import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { expect, it, vi } from 'vitest';

const spawned: string[] = [];
vi.mock('node:child_process', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:child_process')>();
  const realExecFile = promisify(real.execFile) as (...a: unknown[]) => Promise<unknown>;
  return {
    ...real,
    // The sign-in check of the fake CLIs succeeds
    execFile: Object.assign(() => {}, {
      [promisify.custom]: async (cmd: string, ...rest: unknown[]) =>
        cmd.startsWith('/fake/') ? { stdout: '{"loggedIn": true}', stderr: '' } : realExecFile(cmd, ...rest),
    }),
    spawn: (cmd: string, ...rest: unknown[]) => {
      if (cmd.startsWith('/fake/')) {
        spawned.push(cmd);
        throw new Error('agent was started');
      }
      return (real.spawn as (...a: unknown[]) => unknown)(cmd, ...rest);
    },
  };
});
vi.mock('../src/config/env.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  findBinaryInPath: (name: string) => `/fake/${name}`,
}));

import { runAntigravityTurn, runClaudeCodeTurn } from '../src/index.js';

it('does not start a CLI agent whose turn was stopped while preparing', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'local-code-abort-'));
  for (const run of [runClaudeCodeTurn, runAntigravityTurn]) {
    const events: string[] = [];
    const controller = new AbortController();
    controller.abort();
    const result = await run({
      prompt: 'hi',
      workspacePath: dir,
      sessionId: 's',
      turnId: 't',
      approvalMode: 'ask',
      signal: controller.signal,
      onEvent: (e: { type: string }) => void events.push(e.type),
      onMessagePersist: () => {},
      requestApproval: async () => ({ approved: false }),
    } as never);
    expect(result.status).toBe('aborted');
    expect(events.at(-1)).toBe('turn_complete');
  }
  expect(spawned).toEqual([]);
  await fs.rm(dir, { recursive: true, force: true });
});
