import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  LocalCodeDatabase,
  SessionManager,
  context7SetupTestHooks,
  createDaemonApp,
  pushTestHooks,
  starterSkillsTestHooks,
} from '@local-code/daemon';

const tempDirs: string[] = [];
const prevHome = process.env.LOCAL_CODE_HOME;

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function initGitRepo(dir: string): void {
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['commit', '--allow-empty', '-m', 'init'], { cwd: dir, stdio: 'pipe' });
}

function setupApp() {
  const db = new LocalCodeDatabase(':memory:');
  const sessions = new SessionManager(db);
  const app = createDaemonApp({ db, sessions });
  return { db, sessions, app };
}

function req(
  app: ReturnType<typeof createDaemonApp>,
  urlPath: string,
  init: RequestInit = {},
  opts: { viaPhoneRemote?: boolean } = {}
): Promise<Response> {
  const headers = new Headers(init.headers);
  if (init.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  const request = new Request(`http://127.0.0.1:4111${urlPath}`, { ...init, headers });
  return Promise.resolve(app.fetch(request, opts.viaPhoneRemote ? { viaPhoneRemote: true } : undefined));
}

afterEach(async () => {
  context7SetupTestHooks.options = undefined;
  starterSkillsTestHooks.fetchFn = undefined;
  pushTestHooks.fetchFn = undefined;
  if (prevHome === undefined) delete process.env.LOCAL_CODE_HOME;
  else process.env.LOCAL_CODE_HOME = prevHome;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe('Phase 14a: worktree setup trust & execution', () => {
  it('loads status, gates trust by hash + PC-only guard, and runs setup on worktree creation when trusted', async () => {
    const home = await makeTempDir('lc-home-p14a-');
    process.env.LOCAL_CODE_HOME = home;
    const repo = await makeTempDir('lc-repo-p14a-');
    initGitRepo(repo);

    await fs.mkdir(path.join(repo, '.localcode'), { recursive: true });
    await fs.writeFile(
      path.join(repo, '.localcode', 'worktree.json'),
      JSON.stringify({
        setup: ['node -e "require(\'fs\').writeFileSync(\'setup-ran.txt\', \'ok\')"'],
        timeoutSeconds: 30,
      }),
      'utf8'
    );

    const { db, sessions, app } = setupApp();
    try {
      const ws = db.createOrOpenWorkspace(repo);

      // Initially untrusted
      const statusRes = await req(app, `/api/workspaces/${ws.id}/worktree-setup`);
      expect(statusRes.status).toBe(200);
      const status = (await statusRes.json()) as {
        exists: boolean;
        commands: string[];
        hash: string | null;
        trusted: boolean;
      };
      expect(status.exists).toBe(true);
      expect(status.commands).toHaveLength(1);
      expect(status.hash).toBeTruthy();
      expect(status.trusted).toBe(false);

      // Untrusted worktree creation skips setup
      const untrustedSessionRes = await req(app, '/api/sessions', {
        method: 'POST',
        body: JSON.stringify({ workspaceId: ws.id, isolatedWorktree: true, branchName: 'feat/untrusted' }),
      });
      expect(untrustedSessionRes.status).toBe(201);
      const untrustedBody = (await untrustedSessionRes.json()) as {
        session: { worktreePath: string };
        worktreeSetup: { ran: boolean; skippedReason?: string };
      };
      expect(untrustedBody.worktreeSetup.ran).toBe(false);
      expect(untrustedBody.worktreeSetup.skippedReason).toBe('untrusted');
      await expect(fs.stat(path.join(untrustedBody.session.worktreePath, 'setup-ran.txt'))).rejects.toThrow();

      // Phone remote cannot modify trust
      const phoneTrust = await req(
        app,
        `/api/workspaces/${ws.id}/worktree-setup/trust`,
        { method: 'PUT', body: JSON.stringify({ hash: status.hash }) },
        { viaPhoneRemote: true }
      );
      expect(phoneTrust.status).toBe(403);

      // Hash mismatch returns 409
      const mismatch = await req(app, `/api/workspaces/${ws.id}/worktree-setup/trust`, {
        method: 'PUT',
        body: JSON.stringify({ hash: 'deadbeef' }),
      });
      expect(mismatch.status).toBe(409);

      // Trusting with matching hash succeeds
      const trustRes = await req(app, `/api/workspaces/${ws.id}/worktree-setup/trust`, {
        method: 'PUT',
        body: JSON.stringify({ hash: status.hash }),
      });
      expect(trustRes.status).toBe(200);
      expect(((await trustRes.json()) as { trusted: boolean }).trusted).toBe(true);

      // Isolated worktree chat runs setup automatically
      const trustedSessionRes = await req(app, '/api/sessions', {
        method: 'POST',
        body: JSON.stringify({ workspaceId: ws.id, isolatedWorktree: true, branchName: 'feat/trusted' }),
      });
      expect(trustedSessionRes.status).toBe(201);
      const trustedBody = (await trustedSessionRes.json()) as {
        session: { worktreePath: string };
        worktreeSetup: { ran: boolean; ok: boolean };
      };
      expect(trustedBody.worktreeSetup.ran).toBe(true);
      expect(trustedBody.worktreeSetup.ok).toBe(true);
      expect(await fs.readFile(path.join(trustedBody.session.worktreePath, 'setup-ran.txt'), 'utf8')).toBe('ok');

      // SessionManager.createJobWorktree also runs setup when trusted
      const jobWt = await sessions.createJobWorktree(ws.id, 'sess_job1', 'agenticdeck-chain/job1');
      expect(jobWt).not.toBeNull();
      expect(await fs.readFile(path.join(jobWt!.path, 'setup-ran.txt'), 'utf8')).toBe('ok');

      // Revoking trust with null clears it
      const revokeRes = await req(app, `/api/workspaces/${ws.id}/worktree-setup/trust`, {
        method: 'PUT',
        body: JSON.stringify({ hash: null }),
      });
      expect(revokeRes.status).toBe(200);
      expect(((await revokeRes.json()) as { trusted: boolean }).trusted).toBe(false);
    } finally {
      db.close();
    }
  });
});

describe('Phase 14b: push notification routes & viaPhoneRemote guards', () => {
  it('guards config/test on phone remote while allowing vapid-public-key and subscribe/unsubscribe', async () => {
    const { db, app } = setupApp();
    try {
      // PC can read & update config
      const getRes = await req(app, '/api/remote/push/config');
      expect(getRes.status).toBe(200);
      const initial = (await getRes.json()) as {
        config: { enabled: boolean; ntfyUrl: string };
        subscriptionCount: number;
        vapidPublicKey: string;
      };
      expect(initial.config.enabled).toBe(false);
      expect(initial.vapidPublicKey.length).toBeGreaterThan(20);

      // Invalid ntfy URL rejected
      const badUrl = await req(app, '/api/remote/push/config', {
        method: 'PUT',
        body: JSON.stringify({ enabled: true, ntfyUrl: 'https://ntfy.sh/' }),
      });
      expect(badUrl.status).toBe(400);

      // Valid ntfy URL saved
      const putRes = await req(app, '/api/remote/push/config', {
        method: 'PUT',
        body: JSON.stringify({
          enabled: true,
          ntfyUrl: 'https://ntfy.sh/agenticdeck-test-topic',
          webPushEnabled: true,
        }),
      });
      expect(putRes.status).toBe(200);
      expect(((await putRes.json()) as { config: { enabled: boolean; ntfyUrl: string } }).config.ntfyUrl).toBe(
        'https://ntfy.sh/agenticdeck-test-topic'
      );

      // Phone remote is blocked from config and test
      expect((await req(app, '/api/remote/push/config', {}, { viaPhoneRemote: true })).status).toBe(403);
      expect(
        (
          await req(
            app,
            '/api/remote/push/config',
            { method: 'PUT', body: JSON.stringify({ enabled: false }) },
            { viaPhoneRemote: true }
          )
        ).status
      ).toBe(403);
      expect(
        (await req(app, '/api/remote/push/test', { method: 'POST', body: '{}' }, { viaPhoneRemote: true })).status
      ).toBe(403);

      // Phone remote CAN fetch VAPID public key and subscribe / unsubscribe
      const vapidRes = await req(app, '/api/remote/push/vapid-public-key', {}, { viaPhoneRemote: true });
      expect(vapidRes.status).toBe(200);
      const vapidBody = (await vapidRes.json()) as { publicKey: string; enabled: boolean };
      expect(vapidBody.publicKey).toBe(initial.vapidPublicKey);
      expect(vapidBody.enabled).toBe(true);

      const subRes = await req(
        app,
        '/api/remote/push/subscribe',
        {
          method: 'POST',
          body: JSON.stringify({
            endpoint: 'https://push.example.com/sub/abc',
            keys: { p256dh: 'B'.repeat(87), auth: 'A'.repeat(22) },
          }),
        },
        { viaPhoneRemote: true }
      );
      expect(subRes.status).toBe(200);
      expect(((await subRes.json()) as { subscriptionCount: number }).subscriptionCount).toBe(1);

      // PC can trigger test push via mocked fetchFn
      const calls: string[] = [];
      pushTestHooks.fetchFn = (async (input: RequestInfo | URL) => {
        calls.push(String(input));
        return new Response('ok', { status: 200 });
      }) as typeof fetch;

      const testRes = await req(app, '/api/remote/push/test', {
        method: 'POST',
        body: JSON.stringify({ channel: 'ntfy' }),
      });
      expect(testRes.status).toBe(200);
      const testBody = (await testRes.json()) as { ok: boolean; results: Array<{ channel: string; ok: boolean }> };
      expect(testBody.ok).toBe(true);
      expect(calls).toEqual(['https://ntfy.sh/agenticdeck-test-topic']);

      // Phone remote can unsubscribe
      const unsubRes = await req(
        app,
        '/api/remote/push/unsubscribe',
        {
          method: 'POST',
          body: JSON.stringify({ endpoint: 'https://push.example.com/sub/abc' }),
        },
        { viaPhoneRemote: true }
      );
      expect(unsubRes.status).toBe(200);
      expect(((await unsubRes.json()) as { removed: boolean; subscriptionCount: number })).toMatchObject({
        removed: true,
        subscriptionCount: 0,
      });
    } finally {
      db.close();
    }
  });
});

describe('Phase 14c: project memory routes & memoryAutoCapture setting', () => {
  it('supports GET, PUT, and DELETE for .localcode/memory.md and persists memoryAutoCapture', async () => {
    const dir = await makeTempDir('lc-mem-p14c-');
    const { db, app } = setupApp();
    try {
      const ws = db.createOrOpenWorkspace(dir);

      const emptyRes = await req(app, `/api/workspaces/${ws.id}/memory`);
      expect(emptyRes.status).toBe(200);
      expect(await emptyRes.json()).toMatchObject({ exists: false, content: '', chars: 0, lines: 0 });

      const putRes = await req(app, `/api/workspaces/${ws.id}/memory`, {
        method: 'PUT',
        body: JSON.stringify({ content: '- Always run pnpm typecheck before commit\n' }),
      });
      expect(putRes.status).toBe(200);
      expect(await putRes.json()).toMatchObject({
        exists: true,
        content: '- Always run pnpm typecheck before commit',
        lines: 1,
      });

      const readRes = await req(app, `/api/workspaces/${ws.id}/memory`);
      expect(readRes.status).toBe(200);
      expect(((await readRes.json()) as { content: string }).content).toBe(
        '- Always run pnpm typecheck before commit'
      );

      const delRes = await req(app, `/api/workspaces/${ws.id}/memory`, { method: 'DELETE' });
      expect(delRes.status).toBe(200);
      expect(await delRes.json()).toEqual({ ok: true, deleted: true });

      const afterDel = await req(app, `/api/workspaces/${ws.id}/memory`);
      expect(((await afterDel.json()) as { exists: boolean }).exists).toBe(false);

      // Settings memoryAutoCapture defaults to false and updates cleanly
      expect(db.getSettings().memoryAutoCapture).toBe(false);
      const settingsRes = await req(app, '/api/settings', {
        method: 'PUT',
        body: JSON.stringify({ memoryAutoCapture: true }),
      });
      expect(settingsRes.status).toBe(200);
      expect(((await settingsRes.json()) as { memoryAutoCapture: boolean }).memoryAutoCapture).toBe(true);
    } finally {
      db.close();
    }
  });
});

describe('Phase 14d: Context7 MCP setup & curated starter skills routes', () => {
  it('sets up Context7 MCP on PC, blocks phone remote, and lists/installs starter skills', async () => {
    const dir = await makeTempDir('lc-skills-p14d-');
    const { db, sessions, app } = setupApp();
    try {
      const ws = db.createOrOpenWorkspace(dir);

      // Context7 blocked on phone remote
      const phoneC7 = await req(
        app,
        '/api/mcp/setup/context7',
        { method: 'POST', body: '{}' },
        { viaPhoneRemote: true }
      );
      expect(phoneC7.status).toBe(403);

      // Stub connectServer so the test never hits the live network
      sessions.mcp.connectServer = async (id: string) => ({
        id,
        name: 'context7',
        transport: 'http',
        url: 'https://mcp.context7.com/mcp',
        enabled: true,
        connected: true,
        tools: [],
      });

      const c7Res = await req(app, '/api/mcp/setup/context7', {
        method: 'POST',
        body: JSON.stringify({ apiKey: 'test-key' }),
      });
      expect(c7Res.status).toBe(200);
      const c7Body = (await c7Res.json()) as {
        ok: boolean;
        config: { name: string; transport: string; url: string; headers?: Record<string, string> };
      };
      expect(c7Body.ok).toBe(true);
      expect(c7Body.config.name).toBe('context7');
      expect(c7Body.config.transport).toBe('http');
      expect(c7Body.config.headers?.CONTEXT7_API_KEY).toBe('test-key');
      expect(db.getSettings().mcpServers.some((s) => s.name === 'context7')).toBe(true);

      // Starter skills list initially uninstalled
      const listRes = await req(app, `/api/workspaces/${ws.id}/starter-skills`);
      expect(listRes.status).toBe(200);
      const listBody = (await listRes.json()) as { skills: Array<{ id: string; installed: boolean }> };
      expect(listBody.skills.length).toBeGreaterThanOrEqual(4);
      expect(listBody.skills.every((s) => !s.installed)).toBe(true);

      // Phone remote blocked from installing starter skills
      const phoneInstall = await req(
        app,
        `/api/workspaces/${ws.id}/starter-skills/install`,
        { method: 'POST', body: JSON.stringify({ skillId: 'test-driven-development' }) },
        { viaPhoneRemote: true }
      );
      expect(phoneInstall.status).toBe(403);

      // Mock upstream fetch for skill + MIT LICENSE
      starterSkillsTestHooks.fetchFn = (async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith('/LICENSE')) {
          return new Response('MIT License\n\nCopyright (c) obra\n', { status: 200 });
        }
        return new Response('---\nname: test-driven-development\ndescription: Write tests first\n---\nAlways write a failing test first.\n', {
          status: 200,
        });
      }) as typeof fetch;

      const installRes = await req(app, `/api/workspaces/${ws.id}/starter-skills/install`, {
        method: 'POST',
        body: JSON.stringify({ skillId: 'test-driven-development' }),
      });
      expect(installRes.status).toBe(200);
      const installBody = (await installRes.json()) as {
        ok: boolean;
        skills: Array<{ id: string; installed: boolean }>;
      };
      expect(installBody.ok).toBe(true);
      expect(installBody.skills.find((s) => s.id === 'test-driven-development')?.installed).toBe(true);
    } finally {
      db.close();
    }
  });
});
