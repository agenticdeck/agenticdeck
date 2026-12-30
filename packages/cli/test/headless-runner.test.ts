import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { verifyAuditBundleSha256 } from '@local-code/daemon';
import { EXIT, runChainCommand } from '../src/headless-runner.js';
import { parseChainSpec, parseRunChainArgs } from '../src/headless-spec.js';

const job = (id: string, extra: Record<string, unknown> = {}) => ({ id, title: `Job ${id}`, prompt: `Do ${id}`, ...extra });

describe('chain spec', () => {
  it('orders jobs by their dependencies', () => {
    const spec = parseChainSpec({ name: 'c', jobs: [job('b', { dependsOn: ['a'] }), job('a')] });
    expect(spec.jobs.map((j) => j.id)).toEqual(['a', 'b']);
    expect(spec.jobs[0]).toMatchObject({ agent: 'lmstudio', dependsOn: [] });
  });

  it.each([
    [{ jobs: [job('a')] }, 'name'],
    [{ name: 'c', jobs: [] }, 'non-empty'],
    [{ name: 'c', jobs: [{ id: 'a', title: 't' }] }, 'jobs[0].prompt'],
    [{ name: 'c', jobs: [job('a'), job('a')] }, 'Duplicate'],
    [{ name: 'c', jobs: [job('a', { dependsOn: ['z'] })] }, 'unknown job'],
    [{ name: 'c', jobs: [job('a', { dependsOn: ['b'] }), job('b', { dependsOn: ['a'] })] }, 'cycle'],
    [{ name: 'c', jobs: [job('a', { dependsOn: ['a'] })] }, 'cycle'],
    [{ name: 'c', jobs: [job('a', { verifyCommand: 'x' })] }, 'unknown field "verifyCommand"'],
    [{ name: 'c', jobs: [job('a', { agent: 'gpt' })] }, 'agent'],
  ])('rejects %j', (spec, message) => {
    expect(() => parseChainSpec(spec)).toThrow(message);
  });

  it('parses flags and rejects unknown ones', () => {
    expect(parseRunChainArgs(['s.json', '--sandbox=bwrap', '--timeout-min', '5', '--allow-auto-all'])).toMatchObject({
      specPath: 's.json',
      sandbox: 'bwrap',
      timeoutMin: 5,
      allowAutoAll: true,
      auditOut: null,
      push: false,
    });
    expect(() => parseRunChainArgs(['s.json', '--nope'])).toThrow('Unknown flag');
    expect(() => parseRunChainArgs(['s.json', '--audit-out'])).toThrow('needs a value');
  });
});

/** A stand-in for LM Studio: every chat request gets `reply()`, or no answer at all for null. */
type Reply = { content?: string; tool?: { name: string; args: object } } | null;

describe('headless run', () => {
  let root: string;
  let workspace: string;
  let server: http.Server;
  let reply: () => Reply;
  const output: string[] = [];

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'lc-headless-test-'));
    workspace = path.join(root, 'repo');
    await fs.mkdir(workspace);
    execFileSync('git', ['init', '-b', 'work'], { cwd: workspace, stdio: 'ignore' });
    server = http.createServer((req, res) => {
      if (req.url === '/v1/models') {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ data: [{ id: 'stub-model' }] }));
        return;
      }
      if (req.url !== '/v1/chat/completions') {
        res.statusCode = 404;
        res.end();
        return;
      }
      req.resume();
      const next = reply();
      if (!next) return;
      const delta = next.tool
        ? {
            tool_calls: [
              { index: 0, id: 'call_1', type: 'function', function: { name: next.tool.name, arguments: JSON.stringify(next.tool.args) } },
            ],
          }
        : { content: next.content };
      res.setHeader('Content-Type', 'text/event-stream');
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: next.tool ? 'tool_calls' : 'stop' }] })}\n\n`);
      res.end('data: [DONE]\n\n');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    vi.stubEnv('LOCAL_CODE_LM_STUDIO_URL', `http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    vi.stubEnv('LOCAL_CODE_HOME', path.join(root, 'unused-home'));
    output.length = 0;
    vi.spyOn(console, 'log').mockImplementation((line) => void output.push(String(line)));
    vi.spyOn(console, 'error').mockImplementation((line) => void output.push(String(line)));
    reply = () => ({ content: 'All set.\n\nJOB DONE' });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5 });
  });

  async function run(spec: object, ...flags: string[]) {
    const specPath = path.join(root, 'spec.json');
    await fs.writeFile(specPath, JSON.stringify(spec));
    const auditOut = path.join(root, 'audit');
    const code = await runChainCommand([specPath, '--workspace', workspace, '--audit-out', auditOut, ...flags]);
    const files = (await fs.readdir(auditOut).catch(() => [] as string[])).sort();
    const json = files.find((f) => f.endsWith('.json'));
    const bundle = json ? JSON.parse(await fs.readFile(path.join(auditOut, json), 'utf8')) : null;
    return { code, files, bundle, log: output.join('\n') };
  }

  it('exits 0 when done, writes the audit bundle and removes its data folder', async () => {
    const result = await run({ name: 'ok', jobs: [job('a'), job('b', { dependsOn: ['a'] })] }, '--keep-home');
    expect(result.code, result.log).toBe(EXIT.done);
    expect(result.files.map((f) => path.extname(f))).toEqual(['.json', '.md']);
    expect(verifyAuditBundleSha256(result.bundle)).toBe(true);
    expect(result.bundle.events.length).toBeGreaterThan(0);
    expect(process.env.LOCAL_CODE_HOME).toBe(path.join(root, 'unused-home'));

    // A kept data folder no longer trusts the workspace
    const home = /Data folder kept: (.+)/.exec(result.log)![1]!;
    const { LocalCodeDatabase } = await import('@local-code/daemon');
    const db = new LocalCodeDatabase(path.join(home, 'state.db'));
    expect(db.listWorkspaces().map((w) => w.trusted)).toEqual([false]);
    db.close();
    await fs.rm(home, { recursive: true, force: true });

    output.length = 0;
    const again = await run({ name: 'ok', jobs: [job('a')] });
    expect(again.code).toBe(EXIT.done);
    expect(again.log).not.toContain('Data folder kept');
  });

  it('exits 3 when the verification command fails', async () => {
    const result = await run({ name: 'v', verifyCommand: 'exit 1', maxVerifyRetries: 0, jobs: [job('a')] });
    expect(result.code, result.log).toBe(EXIT.verifyFailed);
    expect(result.log).toContain('paused (verify_failed)');
    expect(result.files).toHaveLength(2);
  });

  it('exits 4 when a job pauses the chain', async () => {
    reply = () => ({ content: 'JOB BLOCKED: no access' });
    const result = await run({ name: 'p', jobs: [job('a'), job('b')] });
    expect(result.code, result.log).toBe(EXIT.paused);
    expect(result.log).toContain('paused (blocked)');
  });

  it('exits 5 instead of waiting for an approval', async () => {
    reply = () => ({ tool: { name: 'run_command', args: { command: 'echo hi > out.txt' } } });
    const result = await run({ name: 'q', jobs: [job('a', { approvalMode: 'ask' })] });
    expect(result.code, result.log).toBe(EXIT.approvalRequired);
    expect(result.files).toHaveLength(2);
  });

  it('exits 6 on timeout', async () => {
    reply = () => null;
    const result = await run({ name: 't', jobs: [job('a')] }, '--timeout-min', '0.02');
    expect(result.code, result.log).toBe(EXIT.timeout);
    expect(result.files).toHaveLength(2);
  });

  it('exits 2 without running when auto-all is not allowed or the spec is unreadable', async () => {
    expect((await run({ name: 'x', jobs: [job('a', { approvalMode: 'auto-all' })] })).code).toBe(EXIT.usage);
    expect(await runChainCommand([path.join(root, 'missing.json')])).toBe(EXIT.usage);
  });
});
