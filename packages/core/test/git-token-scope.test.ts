import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { GitService, gitHubAuthEnv } from '@local-code/core';

let dir: string;
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agenticdeck-git-'));
});
afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

/** Asks git which credentials it would send to `url`, without the user's own git settings. */
function credentialsFor(url: string): Promise<string> {
  const { protocol, host, username } = new URL(url);
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(dir, 'none'), GIT_TERMINAL_PROMPT: '0' };
  return new Promise((resolve) => {
    const child = execFile('git', ['credential', 'fill'], { cwd: dir, env: { ...env, ...gitHubAuthEnv('gho_secret', {}) } }, (_err, out) =>
      resolve(out)
    );
    child.stdin!.end(`protocol=${protocol.slice(0, -1)}\nhost=${host}\n${username ? `username=${username}\n` : ''}\n`);
  });
}

describe('GitHub token for git', () => {
  it('goes to https://github.com', async () => {
    expect(await credentialsFor('https://github.com/a/b')).toContain('password=gho_secret');
  });

  it.each(['https://evil.example/a/b', 'https://github.com.evil.example/a', 'http://github.com/a', 'https://github.com:8443/a', 'https://github.com@evil.example/a'])(
    'never goes to %s',
    async (url) => {
      expect(await credentialsFor(url)).not.toContain('gho_secret');
    }
  );

  it('is not sent to another server that asks for a login', async () => {
    const seen: string[] = [];
    const server = http.createServer((req, res) => {
      seen.push(req.headers.authorization ?? '');
      res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="x"' }).end();
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/a/b.git`;
      await expect(new GitService().cloneRepo(url, path.join(dir, 'clone'), { token: 'gho_secret' })).rejects.toThrow();
    } finally {
      server.close();
    }
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.join('')).toBe('');
  });

  it('keeps settings the user already passes through the environment', () => {
    const env = gitHubAuthEnv('t', { GIT_CONFIG_COUNT: '2' });
    expect(env.GIT_CONFIG_COUNT).toBe('3');
    expect(env.GIT_CONFIG_KEY_2).toBe('credential.https://github.com.helper');
  });
});

describe('git option injection', () => {
  it('refuses names, bases and URLs that git would read as options', async () => {
    const git = new GitService();
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
    const out = path.join(dir, 'written');
    await expect(git.getDiff(dir, { base: `--output=${out}` })).rejects.toThrow(/Invalid base branch/);
    await expect(git.getLogSummary(dir, `--output=${out}`)).rejects.toThrow(/Invalid base branch/);
    await expect(git.checkoutBranch(dir, '-f')).rejects.toThrow(/Invalid branch name/);
    await expect(git.createBranch(dir, '--orphan=x')).rejects.toThrow(/Invalid branch name/);
    await expect(git.pushBranch(dir, '--mirror')).rejects.toThrow(/Invalid branch name/);
    await expect(git.cloneRepo('--upload-pack=touch x', path.join(dir, 'c'))).rejects.toThrow(/Invalid repository URL/);
    expect((await fs.readdir(dir)).filter((f) => f.startsWith('written'))).toEqual([]);
  });

  it('never reads a branch name as a path', async () => {
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'x'], { cwd: dir });
    await fs.writeFile(path.join(dir, 'a.txt'), 'one');
    execFileSync('git', ['add', '-A'], { cwd: dir });
    await fs.writeFile(path.join(dir, 'a.txt'), 'two');
    await expect(new GitService().checkoutBranch(dir, '.')).rejects.toThrow();
    expect(await fs.readFile(path.join(dir, 'a.txt'), 'utf8')).toBe('two');
  });
});
