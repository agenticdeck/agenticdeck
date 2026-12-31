import fs from 'node:fs/promises';
import http from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadHooksFile, type AgentEvent } from '@local-code/core';
import { startDaemon, type RunningDaemon } from '@local-code/daemon';
import { LocalCodeDatabase } from '../src/db/database.js';

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');

let daemon: RunningDaemon | null = null;
let mockLlm: http.Server | null = null;
let prevHome: string | undefined;
const tmpDirs: string[] = [];

async function tmp() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'local-code-trust-'));
  tmpDirs.push(dir);
  return dir;
}

beforeEach(async () => {
  prevHome = process.env.LOCAL_CODE_HOME;
  process.env.LOCAL_CODE_HOME = await tmp();
});

afterEach(async () => {
  await daemon?.close();
  daemon = null;
  if (mockLlm) {
    mockLlm.closeAllConnections?.();
    await new Promise<void>((r) => mockLlm!.close(() => r()));
  }
  mockLlm = null;
  if (prevHome === undefined) delete process.env.LOCAL_CODE_HOME;
  else process.env.LOCAL_CODE_HOME = prevHome;
  for (const d of tmpDirs.splice(0)) await fs.rm(d, { recursive: true, force: true }).catch(() => {});
});

/** A local model that writes one file, then answers. */
async function startMockLlm() {
  mockLlm = http.createServer((req, res) => {
    if (req.url?.endsWith('/models')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'm' }] }));
      return;
    }
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const messages = (JSON.parse(body || '{}') as { messages?: Array<{ role: string }> }).messages ?? [];
      const send = (delta: unknown, finish: string) => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(`data: ${JSON.stringify({ choices: [{ delta, finish_reason: finish }] })}\n\n`);
        res.end('data: [DONE]\n\n');
      };
      if (messages.at(-1)?.role === 'tool') return send({ content: 'Wrote it.' }, 'stop');
      send(
        {
          tool_calls: [
            { index: 0, id: 'w1', type: 'function', function: { name: 'write_file', arguments: JSON.stringify({ path: 'out.txt', content: 'x\n' }) } },
          ],
        },
        'tool_calls'
      );
    });
  });
  await new Promise<void>((r) => mockLlm!.listen(0, '127.0.0.1', () => r()));
  return `http://127.0.0.1:${(mockLlm.address() as { port: number }).port}`;
}

async function setup(llmUrl?: string) {
  daemon = await startDaemon({ port: 0, dbPath: ':memory:' });
  const call = async (method: string, url: string, body?: unknown) => {
    const res = await fetch(`${daemon!.url}${url}`, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: (await res.json()) as any };
  };
  if (llmUrl) daemon.db.updateSettings({ localProvider: 'lmstudio', lmStudioUrl: llmUrl });
  const folder = await tmp();
  const { workspace } = (await call('POST', '/api/workspaces', { path: folder })).body;
  const newChat = async (approvalMode: string) =>
    (await call('POST', '/api/sessions', { workspaceId: workspace.id, approvalMode })).body.session.id as string;
  const security = (patch: Record<string, unknown>) => call('PUT', `/api/workspaces/${workspace.id}/security`, patch);
  /** Runs one local-model turn to its end. */
  const turn = async (sessionId: string) => {
    const done = new Promise<AgentEvent>((resolve) => {
      const off = daemon!.sessions.subscribe((e) => {
        if (e.type !== 'turn_complete' && e.type !== 'turn_error') return;
        if (e.sessionId !== sessionId) return;
        off();
        resolve(e);
      });
    });
    const started = await call('POST', `/api/sessions/${sessionId}/turns`, { prompt: 'write out.txt' });
    expect(started.status).toBe(202);
    expect((await done).type).toBe('turn_complete');
  };
  return { call, folder, workspace, newChat, security, turn };
}

describe('workspace security profile', () => {
  it('keeps folders from before the migration trusted and starts new ones untrusted', async () => {
    const file = path.join(await tmp(), 'state.db');
    const first = new LocalCodeDatabase(file);
    const old = first.createOrOpenWorkspace(await tmp(), 'old');
    expect(old).toMatchObject({
      trusted: false,
      allowAutonomousAutoAll: false,
      baselineSafetyEnabled: true,
      sandboxMode: 'off',
      sandboxAllowNetwork: false,
      sandboxContainerImage: null,
      sandboxExtraReadOnlyPaths: [],
    });
    first.close();

    const raw = new DatabaseSync(file);
    for (const col of [
      'trusted',
      'allow_autonomous_auto_all',
      'baseline_safety_enabled',
      'sandbox_mode',
      'sandbox_allow_network',
      'sandbox_container_image',
      'sandbox_extra_read_only_paths',
    ]) {
      raw.exec(`ALTER TABLE workspaces DROP COLUMN ${col}`);
    }
    raw.close();

    const migrated = new LocalCodeDatabase(file);
    expect(migrated.getWorkspace(old.id)).toMatchObject({ trusted: true, allowAutonomousAutoAll: false, sandboxMode: 'off' });
    expect(migrated.createOrOpenWorkspace(await tmp(), 'new').trusted).toBe(false);
    migrated.close();
  });

  it('persists sandbox settings and rejects an unknown mode', async () => {
    const file = path.join(await tmp(), 'state.db');
    const db = new LocalCodeDatabase(file);
    const ws = db.createOrOpenWorkspace(await tmp(), 'ws');
    db.updateWorkspaceSecurity(ws.id, {
      sandboxMode: 'container',
      sandboxAllowNetwork: true,
      sandboxContainerImage: ' node:22 ',
      baselineSafetyEnabled: false,
    });
    db.close();
    const again = new LocalCodeDatabase(file);
    expect(again.getWorkspaceSecurity(ws.id)).toEqual({
      trusted: false,
      allowAutonomousAutoAll: false,
      baselineSafetyEnabled: false,
      sandboxMode: 'container',
      sandboxAllowNetwork: true,
      sandboxContainerImage: 'node:22',
      sandboxExtraReadOnlyPaths: [],
    });
    again.close();

    const t = await setup();
    expect((await t.security({ sandboxMode: 'chroot' })).status).toBe(400);
  });
});

describe('workspace trust', () => {
  it('blocks Auto-All turns, job chains and schedules until the folder is trusted', async () => {
    const t = await setup(await startMockLlm());
    expect(t.workspace.trusted).toBe(false);
    const chat = await t.newChat('auto-all');
    const chainBody = { workspaceId: t.workspace.id, jobs: [{ title: 'One', prompt: 'p', approvalMode: 'auto-all' }] };

    const turn = await t.call('POST', `/api/sessions/${chat}/turns`, { prompt: 'hi' });
    expect(turn.status).toBe(403);
    expect(turn.body.error).toMatch(/untrusted/i);
    const chain = await t.call('POST', '/api/job-chains', chainBody);
    expect(chain.status).toBe(403);
    expect(chain.body.error).toMatch(/untrusted/i);
    const schedule = await t.call('POST', '/api/schedules', {
      workspaceId: t.workspace.id,
      rule: { kind: 'hours', every: 6 },
      target: { kind: 'prompt', prompt: 'say hello' },
    });
    expect(schedule.body.schedule.settings.approvalMode).toBe('auto-edit');
    const run = await t.call('POST', `/api/schedules/${schedule.body.schedule.id}/run`);
    expect(run.status).toBe(403);
    expect(run.body.error).toMatch(/untrusted/i);

    // Trusted, but Auto-All unattended still needs the opt-in
    expect((await t.security({ trusted: true })).body.security.trusted).toBe(true);
    await t.turn(chat);
    const refused = await t.call('POST', '/api/job-chains', chainBody);
    expect(refused.status).toBe(403);
    expect(refused.body.error).toMatch(/Auto-All is disabled/);

    await t.security({ allowAutonomousAutoAll: true });
    expect((await t.call('POST', '/api/job-chains', chainBody)).status).toBeLessThan(300);
  });

  it("runs the folder's hooks only while the folder is trusted", async () => {
    const t = await setup(await startMockLlm());
    await fs.mkdir(path.join(t.folder, '.localcode'));
    await fs.writeFile(
      path.join(t.folder, '.localcode', 'hooks.json'),
      JSON.stringify({ PreToolUse: [{ hooks: [{ command: 'echo ran > hook-ran.txt' }] }] })
    );
    const hooksUrl = `/api/workspaces/${t.workspace.id}/hooks`;
    const hash = (await loadHooksFile(t.folder))!.hash;
    const marker = () => fs.access(path.join(t.folder, 'hook-ran.txt')).then(() => true, () => false);

    expect((await t.call('GET', hooksUrl)).body).toMatchObject({ exists: false, hooks: [] });
    expect((await t.call('PUT', `${hooksUrl}/trust`, { hash })).status).toBe(403);
    // A hash trusted earlier must not run once the folder is untrusted
    daemon!.db.setTrustedHooksHash(t.workspace.id, hash);
    await t.turn(await t.newChat('auto-edit'));
    expect(await marker()).toBe(false);

    await t.security({ trusted: true });
    expect((await t.call('GET', hooksUrl)).body).toMatchObject({ exists: true, trusted: true });
    await t.turn(await t.newChat('auto-edit'));
    expect(await marker()).toBe(true);
  });

  it('refuses a turn when the configured sandbox is unavailable', async () => {
    const t = await setup(await startMockLlm());
    daemon!.sessions.detectSandboxes = async () => ({
      bwrap: { available: false, reason: 'bwrap is missing' },
      container: { available: false, runtime: null, reason: 'no container runtime' },
    });
    expect((await t.call('GET', '/api/sandbox/availability')).body.bwrap.available).toBe(false);
    const chat = await t.newChat('auto-edit');
    for (const [sandboxMode, reason] of [
      ['bwrap', 'bwrap is missing'],
      ['container', 'no container runtime'],
    ]) {
      await t.security({ sandboxMode });
      const turn = await t.call('POST', `/api/sessions/${chat}/turns`, { prompt: 'hi' });
      expect(turn.status).toBe(400);
      expect(turn.body).toMatchObject({ code: 'sandbox_unavailable', error: expect.stringContaining(reason!) });
    }
    await expect(fs.access(path.join(t.folder, 'out.txt'))).rejects.toThrow();
  });
});
