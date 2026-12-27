import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CredentialStore, GitHubService } from '@local-code/core';

let server: http.Server | null = null;
let tmpDir: string | null = null;

afterEach(async () => {
  if (server) {
    await new Promise<void>((r) => server!.close(() => r()));
    server = null;
  }
  if (tmpDir) {
    await fs.rm(tmpDir, { recursive: true, force: true });
    tmpDir = null;
  }
});

describe('GitHubService & CredentialStore', () => {
  it('completes OAuth Device Flow, encrypts token at rest, creates PR, and fetches comments', async () => {
    let pollCalls = 0;

    server = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const bodyStr = Buffer.concat(chunks).toString('utf8');
      const body = bodyStr ? JSON.parse(bodyStr) : {};

      res.setHeader('Content-Type', 'application/json');

      if (req.url === '/login/device/code' && req.method === 'POST') {
        res.end(
          JSON.stringify({
            device_code: 'dev_123',
            user_code: 'ABCD-1234',
            verification_uri: 'https://github.com/login/device',
            expires_in: 900,
            interval: 1,
          })
        );
        return;
      }

      if (req.url === '/login/oauth/access_token' && req.method === 'POST') {
        pollCalls++;
        if (pollCalls === 1) {
          res.end(JSON.stringify({ error: 'authorization_pending' }));
        } else {
          res.end(
            JSON.stringify({
              access_token: 'gho_test_secret_token',
              token_type: 'bearer',
              scope: 'repo,read:user',
            })
          );
        }
        return;
      }

      if (req.url === '/user') {
        res.end(
          JSON.stringify({
            login: 'octocat',
            name: 'The Octocat',
            avatar_url: 'https://avatars.githubusercontent.com/u/1',
            html_url: 'https://github.com/octocat',
          })
        );
        return;
      }

      if (req.url === '/repos/octocat/demo-repo/pulls' && req.method === 'POST') {
        res.end(
          JSON.stringify({
            number: 7,
            title: body.title,
            body: body.body,
            state: 'open',
            draft: Boolean(body.draft),
            html_url: 'https://github.com/octocat/demo-repo/pull/7',
            head: { ref: body.head },
            base: { ref: body.base },
            user: { login: 'octocat' },
            created_at: '2026-12-08T00:00:00Z',
            updated_at: '2026-12-08T00:00:00Z',
          })
        );
        return;
      }

      if (req.url?.startsWith('/repos/octocat/demo-repo/issues/7/comments')) {
        res.end(
          JSON.stringify([
            {
              id: 101,
              user: { login: 'reviewer' },
              body: 'Looks great overall!',
              created_at: '2026-12-08T01:00:00Z',
              html_url: 'https://github.com/octocat/demo-repo/pull/7#issuecomment-101',
            },
          ])
        );
        return;
      }

      if (req.url?.startsWith('/repos/octocat/demo-repo/pulls/7/comments')) {
        res.end(
          JSON.stringify([
            {
              id: 202,
              user: { login: 'reviewer' },
              body: 'Rename this variable to ctx.',
              path: 'src/app.ts',
              line: 42,
              created_at: '2026-12-08T02:00:00Z',
              html_url: 'https://github.com/octocat/demo-repo/pull/7#discussion_r202',
            },
          ])
        );
        return;
      }

      res.statusCode = 404;
      res.end(JSON.stringify({ error: 'not_found' }));
    });

    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address() as { port: number };
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    const gh = new GitHubService({ oauthBaseUrl: baseUrl, apiBaseUrl: baseUrl });
    const device = await gh.startDeviceFlow('Iv1.testclient');
    expect(device.userCode).toBe('ABCD-1234');

    const firstPoll = await gh.pollDeviceFlow('Iv1.testclient', device.deviceCode);
    expect(firstPoll.status).toBe('pending');

    const secondPoll = await gh.pollDeviceFlow('Iv1.testclient', device.deviceCode);
    expect(secondPoll.status).toBe('authorized');
    if (secondPoll.status !== 'authorized') throw new Error('expected authorized');

    // Encrypt and round-trip via CredentialStore
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'local-code-creds-'));
    const store = new CredentialStore(tmpDir);
    await store.setGitHubToken(secondPoll.accessToken);
    const rawOnDisk = await fs.readFile(path.join(tmpDir, 'credentials.enc.json'), 'utf8');
    expect(rawOnDisk).not.toContain('gho_test_secret_token');
    expect(await store.getGitHubToken()).toBe('gho_test_secret_token');

    const user = await gh.getViewer(secondPoll.accessToken);
    expect(user.login).toBe('octocat');

    const pr = await gh.createPullRequest(secondPoll.accessToken, 'octocat', 'demo-repo', {
      title: 'feat: add game loop',
      body: '## Summary\nAdds playable loop',
      head: 'feat/game-loop',
      base: 'main',
    });
    expect(pr.number).toBe(7);

    const comments = await gh.getPullRequestComments(secondPoll.accessToken, 'octocat', 'demo-repo', 7);
    expect(comments).toHaveLength(2);
    expect(comments[1].path).toBe('src/app.ts');
    expect(comments[1].line).toBe(42);
  });
});
