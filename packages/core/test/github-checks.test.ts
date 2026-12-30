import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { GitHubService } from '../src/github/github-service.js';
import { mapCheckRun, mapCommitStatus, summarizeChecks } from '../src/github/pr-checks.js';

const run = (name: string, status: string, conclusion: string | null) =>
  mapCheckRun({ name, status, conclusion, html_url: `https://github.com/o/r/runs/${name}` });

describe('summarizeChecks', () => {
  it('passes when every check finished without failing', () => {
    const result = summarizeChecks([
      run('build', 'completed', 'success'),
      run('docs', 'completed', 'skipped'),
      run('lint', 'completed', 'neutral'),
      mapCommitStatus({ context: 'legacy', state: 'success', target_url: 'https://ci.example/1' }),
    ]);
    expect(result.state).toBe('passed');
    expect(result.checks[3]).toEqual({
      name: 'legacy',
      status: 'completed',
      conclusion: 'success',
      url: 'https://ci.example/1',
    });
  });

  it('is pending while anything runs, and while nothing is reported yet', () => {
    expect(summarizeChecks([run('build', 'completed', 'success'), run('test', 'in_progress', null)]).state).toBe('pending');
    expect(summarizeChecks([mapCommitStatus({ context: 'legacy', state: 'pending' })]).state).toBe('pending');
    expect(summarizeChecks([]).state).toBe('pending');
  });

  it('fails as soon as one check failed, even with others still running', () => {
    for (const conclusion of ['failure', 'cancelled', 'timed_out', 'action_required', 'startup_failure']) {
      expect(summarizeChecks([run('a', 'queued', null), run('b', 'completed', conclusion)]).state).toBe('failed');
    }
    expect(summarizeChecks([mapCommitStatus({ context: 'legacy', state: 'error' })]).state).toBe('failed');
  });
});

describe('GitHubService.getPrChecksStatus', () => {
  let server: http.Server;
  let repo: string;
  let base: string;
  const seen: Array<{ url: string; auth: string }> = [];

  beforeAll(async () => {
    repo = await fs.mkdtemp(path.join(os.tmpdir(), 'local-code-checks-'));
    execFileSync('git', ['init', '-q'], { cwd: repo });
    execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/o/r.git'], { cwd: repo });
    server = http.createServer((req, res) => {
      const url = req.url ?? '';
      seen.push({ url, auth: String(req.headers.authorization) });
      const send = (body: unknown) => res.end(JSON.stringify(body));
      if (url === '/repos/o/r/pulls/7') return send({ head: { sha: 'abc' } });
      if (url.startsWith('/repos/o/r/commits/abc/check-runs')) {
        return send({
          check_runs: [{ name: 'build', status: 'completed', conclusion: 'failure', html_url: 'https://github.com/o/r/runs/1' }],
        });
      }
      if (url.startsWith('/repos/o/r/commits/abc/status')) return send({ statuses: [] });
      if (url.startsWith('/repos/o/r/commits/feature%2Fx/check-runs')) return send({ check_runs: [] });
      if (url.startsWith('/repos/o/r/commits/feature%2Fx/status')) {
        return send({ statuses: [{ context: 'ci', state: 'success' }] });
      }
      res.statusCode = 404;
      send({ message: 'Not Found' });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });

  afterAll(async () => {
    await new Promise((r) => server.close(r));
    await fs.rm(repo, { recursive: true, force: true });
  });

  it("reads a Pull Request's head checks with the given token", async () => {
    const github = new GitHubService({ apiBaseUrl: base });
    const result = await github.getPrChecksStatus(repo, 7, { token: 'tkn' });
    expect(result).toEqual({
      state: 'failed',
      checks: [{ name: 'build', status: 'completed', conclusion: 'failure', url: 'https://github.com/o/r/runs/1' }],
    });
    expect(seen.every((r) => r.auth === 'Bearer tkn')).toBe(true);
  });

  it("reads a branch's commit statuses, falling back to gh's token", async () => {
    const github = new GitHubService({ apiBaseUrl: base, fallbackToken: async () => 'gh-token' });
    expect((await github.getPrChecksStatus(repo, 'feature/x')).state).toBe('passed');
    expect(seen.at(-1)!.auth).toBe('Bearer gh-token');
  });

  it('does not fall back to gh when signed out, and reports API errors', async () => {
    const github = new GitHubService({ apiBaseUrl: base, fallbackToken: async () => 'gh-token' });
    await expect(github.getPrChecksStatus(repo, 7, { token: null })).rejects.toThrow('Not connected to GitHub');
    await expect(github.getPrChecksStatus(repo, 'missing', { token: 't' })).rejects.toThrow('(404)');
  });
});
