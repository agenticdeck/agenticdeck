import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { CredentialStore, type SecretProtector } from '@local-code/core';
import { startDaemon, type RunningDaemon } from '@local-code/daemon';

const prevHome = process.env.LOCAL_CODE_HOME;
let home: string;
let daemon: RunningDaemon | null = null;

beforeEach(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'agenticdeck-locked-'));
  process.env.LOCAL_CODE_HOME = home;
});
afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await daemon?.close();
  daemon = null;
  if (prevHome === undefined) delete process.env.LOCAL_CODE_HOME;
  else process.env.LOCAL_CODE_HOME = prevHome;
  await fs.rm(home, { recursive: true, force: true }).catch(() => {});
});

const keychain = (available: boolean): SecretProtector => ({
  isAvailable: () => available,
  protect: (s) => Buffer.from(s).toString('base64'),
  unprotect: (v) => Buffer.from(v, 'base64').toString('utf8'),
});

it('refuses a GitHub sign-in before contacting GitHub when the saved tokens are locked', async () => {
  // Saved in the desktop session, then started where the keychain is missing (Steam Deck Gaming Mode)
  await new CredentialStore(home, keychain(true)).setGitHubToken('ghp_saved');
  const file = path.join(home, 'credentials.enc.json');
  const before = await fs.readFile(file, 'utf8');
  daemon = await startDaemon({ port: 0, credentials: new CredentialStore(home, keychain(false)) });

  const realFetch = globalThis.fetch;
  const outside: string[] = [];
  vi.stubGlobal('fetch', (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.startsWith(daemon!.url)) return realFetch(input, init);
    outside.push(url);
    return Promise.reject(new Error('no network in tests'));
  });

  for (const [route, body] of [
    ['device/start', { clientId: 'client' }],
    ['token', { token: 'ghp_new' }],
    ['import-gh', {}],
  ] as const) {
    const res = await fetch(`${daemon.url}/api/auth/github/${route}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    expect(res.status, route).toBe(400);
    expect(((await res.json()) as { error: string }).error, route).toContain('Desktop Mode');
  }
  expect(outside).toEqual([]);
  expect(await fs.readFile(file, 'utf8')).toBe(before);
});

it('says that the GitHub login is locked, not that there is none', async () => {
  vi.stubEnv('GH_CONFIG_DIR', path.join(home, 'gh')); // never this computer's own gh login
  vi.stubEnv('GH_TOKEN', '');
  vi.stubEnv('GITHUB_TOKEN', '');
  const status = async (available: boolean) => {
    daemon = await startDaemon({ port: 0, credentials: new CredentialStore(home, keychain(available)) });
    const res = await (await fetch(`${daemon.url}/api/auth/github/status`)).json();
    await daemon.close();
    daemon = null;
    return res;
  };
  expect(await status(true)).toMatchObject({ connected: false, locked: false });
  await new CredentialStore(home, keychain(true)).setGitHubToken('ghp_saved');
  expect(await status(false)).toMatchObject({ connected: false, locked: true });
});
