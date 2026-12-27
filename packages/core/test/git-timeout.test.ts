import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { gitNetworkTimeoutMs, runGit } from '../src/git/git-service.js';

let cleanup: (() => Promise<void>) | undefined;
afterEach(async () => cleanup?.());

describe('git time limits', () => {
  it('limits only commands that use the network', () => {
    expect(gitNetworkTimeoutMs(['fetch', '--prune', 'origin'])).toBeGreaterThan(0);
    expect(gitNetworkTimeoutMs(['-c', 'a.b=c', 'fetch', 'origin'])).toBeGreaterThan(0);
    expect(gitNetworkTimeoutMs(['push', 'origin', 'work'])).toBeGreaterThan(0);
    expect(gitNetworkTimeoutMs(['commit', '-m', 'push'])).toBeUndefined();
    expect(gitNetworkTimeoutMs(['status'])).toBeUndefined();
  });

  it('gives up on a server that never answers, so the folder is not blocked forever', async () => {
    const server = http.createServer(() => {});
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lc-git-timeout-'));
    cleanup = async () => {
      server.closeAllConnections();
      server.close();
      await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    };
    await runGit(['init'], { cwd: dir });
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/x.git`;
    const started = Date.now();
    await expect(runGit(['fetch', url], { cwd: dir, timeoutMs: 1500 })).rejects.toThrow(/fetch got no answer after 2 seconds/);
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  it('still reports stderr when a command fails', async () => {
    await expect(runGit(['rev-parse', '--verify', 'nope'], { cwd: os.tmpdir() })).rejects.toMatchObject({
      stderr: expect.stringMatching(/fatal/),
    });
  });
});
