import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RtkHookProvider, RtkHookStatus, RtkStatus } from '@local-code/core';
import {
  createDaemonApp,
  LocalCodeDatabase,
  rtkSetupTestHooks,
  SessionManager,
} from '@local-code/daemon';

let dataDir: string;
let previousHome: string | undefined;
let db: LocalCodeDatabase;
let sessions: SessionManager;

function makeStatus(overrides: Partial<RtkStatus> = {}): RtkStatus {
  return {
    installed: false,
    source: null,
    binaryPath: null,
    version: null,
    license: 'Apache-2.0',
    hooks: {
      claude: { supported: true, enabled: false, detail: 'Not configured.' },
      codex: { supported: true, enabled: false, detail: 'Not configured.' },
      antigravity: { supported: false, enabled: false, detail: 'Not supported.' },
    },
    ...overrides,
  };
}

function resetHooks() {
  delete rtkSetupTestHooks.detectOptions;
  delete rtkSetupTestHooks.installOptions;
  delete rtkSetupTestHooks.hookOptions;
  delete rtkSetupTestHooks.detectFn;
  delete rtkSetupTestHooks.installFn;
  delete rtkSetupTestHooks.configureHookFn;
  delete rtkSetupTestHooks.removeHookFn;
}

beforeEach(() => {
  previousHome = process.env.LOCAL_CODE_HOME;
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-rtk-api-'));
  process.env.LOCAL_CODE_HOME = dataDir;
  db = new LocalCodeDatabase(':memory:');
  sessions = new SessionManager(db);
});

afterEach(() => {
  resetHooks();
  db.close();
  if (previousHome === undefined) delete process.env.LOCAL_CODE_HOME;
  else process.env.LOCAL_CODE_HOME = previousHome;
  fs.rmSync(dataDir, { recursive: true, force: true });
});

describe('rtk-oss daemon routes', () => {
  it('supports GET status, POST install, POST hooks, and DELETE hooks', async () => {
    let installed = false;
    const hooks: Record<RtkHookProvider, boolean> = {
      claude: false,
      codex: false,
      antigravity: false,
    };

    const currentStatus = (): RtkStatus =>
      makeStatus({
        installed,
        source: installed ? 'managed' : null,
        binaryPath: installed ? path.join(dataDir, 'tools', 'rtk', 'rtk') : null,
        version: installed ? '0.9.0' : null,
        hooks: {
          claude: { supported: true, enabled: hooks.claude, detail: hooks.claude ? 'Enabled.' : 'Off.' },
          codex: { supported: true, enabled: hooks.codex, detail: hooks.codex ? 'Enabled.' : 'Off.' },
          antigravity: { supported: false, enabled: false, detail: 'Not supported.' },
        },
      });

    rtkSetupTestHooks.detectFn = vi.fn(async () => currentStatus());
    rtkSetupTestHooks.installFn = vi.fn(async () => {
      installed = true;
      return {
        binaryPath: path.join(dataDir, 'tools', 'rtk', 'rtk'),
        version: '0.9.0',
        assetName: 'rtk-oss-x86_64-unknown-linux-musl.tar.gz',
      };
    });
    rtkSetupTestHooks.configureHookFn = vi.fn(async (provider: RtkHookProvider): Promise<RtkHookStatus> => {
      if (provider === 'antigravity') {
        return { supported: false, enabled: false, detail: 'Not supported.' };
      }
      hooks[provider] = true;
      return { supported: true, enabled: true, detail: 'Enabled.' };
    });
    rtkSetupTestHooks.removeHookFn = vi.fn(async (provider: RtkHookProvider): Promise<RtkHookStatus> => {
      if (provider === 'antigravity') {
        return { supported: false, enabled: false, detail: 'Not supported.' };
      }
      hooks[provider] = false;
      return { supported: true, enabled: false, detail: 'Removed.' };
    });

    const app = createDaemonApp({ db, sessions, localHost: '127.0.0.1:4111' });
    const req = (url: string, init?: RequestInit) =>
      app.fetch(
        new Request(`http://127.0.0.1:4111${url}`, {
          ...init,
          headers: {
            Host: '127.0.0.1:4111',
            ...(init?.headers ?? {}),
          },
        })
      );

    // 1. Initial status (not installed)
    const statusRes = await req('/api/rtk/status');
    expect(statusRes.status).toBe(200);
    const initial = (await statusRes.json()) as RtkStatus & { canInstallHere?: boolean };
    expect(initial.installed).toBe(false);
    expect(initial.license).toBe('Apache-2.0');
    expect(initial.canInstallHere).toBe(true);

    // 2. Install rtk-oss
    const installRes = await req('/api/rtk/install', { method: 'POST' });
    expect(installRes.status).toBe(200);
    const installBody = (await installRes.json()) as {
      install: { version: string; assetName: string };
      status: RtkStatus & { canInstallHere?: boolean };
    };
    expect(installBody.install.version).toBe('0.9.0');
    expect(installBody.status.installed).toBe(true);
    expect(installBody.status.canInstallHere).toBe(true);
    expect(rtkSetupTestHooks.installFn).toHaveBeenCalledTimes(1);

    // 3. Enable Claude hook
    const enableRes = await req('/api/rtk/hooks', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider: 'claude' }),
    });
    expect(enableRes.status).toBe(200);
    const enableBody = (await enableRes.json()) as { hook: RtkHookStatus; status: RtkStatus };
    expect(enableBody.hook.enabled).toBe(true);
    expect(enableBody.status.hooks.claude.enabled).toBe(true);

    // 4. Disable Claude hook
    const disableRes = await req('/api/rtk/hooks/claude', { method: 'DELETE' });
    expect(disableRes.status).toBe(200);
    const disableBody = (await disableRes.json()) as { hook: RtkHookStatus; status: RtkStatus };
    expect(disableBody.hook.enabled).toBe(false);
    expect(disableBody.status.hooks.claude.enabled).toBe(false);
  });

  it('rejects invalid provider with 400 on POST and DELETE', async () => {
    rtkSetupTestHooks.configureHookFn = vi.fn();
    rtkSetupTestHooks.removeHookFn = vi.fn();
    const app = createDaemonApp({ db, sessions, localHost: '127.0.0.1:4111' });

    const postBad = await app.fetch(
      new Request('http://127.0.0.1:4111/api/rtk/hooks', {
        method: 'POST',
        headers: { Host: '127.0.0.1:4111', 'Content-Type': 'application/json' },
        body: JSON.stringify({ provider: 'invalid-cli' }),
      })
    );
    expect(postBad.status).toBe(400);

    const postMissing = await app.fetch(
      new Request('http://127.0.0.1:4111/api/rtk/hooks', {
        method: 'POST',
        headers: { Host: '127.0.0.1:4111', 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      })
    );
    expect(postMissing.status).toBe(400);

    const deleteBad = await app.fetch(
      new Request('http://127.0.0.1:4111/api/rtk/hooks/unknown', {
        method: 'DELETE',
        headers: { Host: '127.0.0.1:4111' },
      })
    );
    expect(deleteBad.status).toBe(400);

    expect(rtkSetupTestHooks.configureHookFn).not.toHaveBeenCalled();
    expect(rtkSetupTestHooks.removeHookFn).not.toHaveBeenCalled();
  });

  it('allows phone remote to read status but blocks install and hook mutations with 403', async () => {
    rtkSetupTestHooks.detectFn = vi.fn(async () => makeStatus({ installed: true, version: '0.9.0' }));
    rtkSetupTestHooks.installFn = vi.fn();
    rtkSetupTestHooks.configureHookFn = vi.fn();
    rtkSetupTestHooks.removeHookFn = vi.fn();

    const app = createDaemonApp({ db, sessions, localHost: '127.0.0.1:4111' });
    const phoneReq = (url: string, init?: RequestInit) =>
      app.fetch(
        new Request(`http://192.168.1.50:4112${url}`, {
          ...init,
          headers: {
            Host: '192.168.1.50:4112',
            ...(init?.headers ?? {}),
          },
        }),
        { viaPhoneRemote: true }
      );

    const statusRes = await phoneReq('/api/rtk/status');
    expect(statusRes.status).toBe(200);
    const statusBody = (await statusRes.json()) as RtkStatus & { canInstallHere?: boolean };
    expect(statusBody.canInstallHere).toBe(false);

    expect((await phoneReq('/api/rtk/install', { method: 'POST' })).status).toBe(403);
    expect(
      (
        await phoneReq('/api/rtk/hooks', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ provider: 'claude' }),
        })
      ).status
    ).toBe(403);
    expect((await phoneReq('/api/rtk/hooks/claude', { method: 'DELETE' })).status).toBe(403);

    expect(rtkSetupTestHooks.installFn).not.toHaveBeenCalled();
    expect(rtkSetupTestHooks.configureHookFn).not.toHaveBeenCalled();
    expect(rtkSetupTestHooks.removeHookFn).not.toHaveBeenCalled();
  });
});
