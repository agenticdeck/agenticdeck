import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CredentialStore,
  GitHubService,
  RefreshTokenRejectedError,
  readGhToken,
  setupGitHubCli,
} from '@local-code/core';

let dir: string;
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'local-code-login-'));
});
afterEach(async () => {
  vi.unstubAllGlobals();
  await fs.rm(dir, { recursive: true, force: true });
});

const expiring = (ms: number) => ({ clientId: 'cid', refreshToken: 'r1', expiresAt: Date.now() + ms });

function setup(gh: string | null = 'gh_live_1') {
  const state = { gh };
  const hooks = {
    ghToken: vi.fn(async () => state.gh),
    renew: vi.fn(async () => ({ accessToken: 'new', refreshToken: 'r2', expiresIn: 28_800 })),
    onRenewed: vi.fn(async () => {}),
  };
  const store = new CredentialStore(dir);
  store.setGitHubLoginHooks(hooks);
  return { state, hooks, store };
}

describe('GitHub login', () => {
  it("uses gh's current token without storing a copy, until Disconnect", async () => {
    const { state, store } = setup();
    expect(await store.getGitHubToken()).toBe('gh_live_1');
    state.gh = 'gh_live_2';
    expect(await store.getGitHubToken()).toBe('gh_live_2');
    expect(await store.getGitHubLogin()).toMatchObject({ viaGh: true, legacy: false });

    await store.clearGitHubToken();
    expect(await store.getGitHubToken()).toBeNull();
    expect((await store.getGitHubLogin()).viaGh).toBe(false);
    await store.useGhLogin('gh_live_2');
    expect(await store.getGitHubToken()).toBe('gh_live_2');
  });

  it('never asks gh without hooks, and prefers a token the user gave', async () => {
    expect(await new CredentialStore(dir).getGitHubToken()).toBeNull();
    const { hooks, store } = setup();
    await store.setGitHubToken('pat');
    expect(await store.getGitHubToken()).toBe('pat');
    expect(hooks.ghToken).not.toHaveBeenCalled();
  });

  it('renews an expiring sign-in once for parallel callers and keeps other credentials', async () => {
    const { hooks, store } = setup();
    await store.setChatSyncPassphrase('secret');
    await store.setGitHubToken('old', expiring(60 * 60_000));
    expect(await store.getGitHubToken()).toBe('old');
    expect(hooks.renew).not.toHaveBeenCalled();

    await store.setGitHubToken('old', expiring(60_000));
    expect(await Promise.all([1, 2, 3].map(() => store.getGitHubToken()))).toEqual(['new', 'new', 'new']);
    expect(await store.getGitHubToken()).toBe('new');
    expect(hooks.renew).toHaveBeenCalledTimes(1);
    expect(hooks.onRenewed).toHaveBeenCalledWith('old', 'new');
    expect(await store.getChatSyncPassphrase()).toBe('secret');
  });

  it('keeps the sign-in when GitHub is unreachable, drops it when GitHub rejects it', async () => {
    const { hooks, store } = setup(null);
    await store.setGitHubToken('old', expiring(60_000));
    hooks.renew.mockRejectedValueOnce(new Error('offline'));
    expect(await store.getGitHubToken()).toBe('old');
    await store.setGitHubToken('old', expiring(-1));
    hooks.renew.mockRejectedValueOnce(new Error('offline'));
    expect(await store.getGitHubToken()).toBeNull();
    hooks.renew.mockRejectedValueOnce(new RefreshTokenRejectedError('x'));
    expect(await store.getGitHubToken()).toBeNull();
    expect((await store.getGitHubLogin()).renews).toBe(false);
  });

  it('stays disconnected when Disconnect is clicked during a renewal', async () => {
    const { hooks, store } = setup();
    await store.setGitHubToken('old', expiring(60_000));
    hooks.renew.mockImplementationOnce(async () => {
      await store.clearGitHubToken();
      return { accessToken: 'new', refreshToken: 'r2', expiresIn: 28_800 };
    });
    expect(await store.getGitHubToken()).toBeNull();
    expect(await store.getGitHubToken()).toBeNull();
  });

  it('reads renewal data from the device flow and renews without a secret', async () => {
    const answers: unknown[] = [
      { access_token: 'a1', refresh_token: 'r1', expires_in: 28_800 },
      { access_token: 'a2', refresh_token: 'r2', expires_in: 28_800 },
      { error: 'bad_refresh_token' },
    ];
    const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => new Response(JSON.stringify(answers.shift())));
    vi.stubGlobal('fetch', fetchMock);
    const github = new GitHubService();
    const poll = await github.pollDeviceFlow('cid', 'dev');
    expect(poll).toMatchObject({ status: 'authorized', renewal: { clientId: 'cid', refreshToken: 'r1' } });
    expect(await github.refreshAccessToken('cid', 'r1')).toEqual({
      accessToken: 'a2',
      refreshToken: 'r2',
      expiresIn: 28_800,
    });
    expect(JSON.parse(String(fetchMock.mock.calls[1][1].body))).toEqual({
      client_id: 'cid',
      grant_type: 'refresh_token',
      refresh_token: 'r1',
    });
    await expect(github.refreshAccessToken('cid', 'r2')).rejects.toBeInstanceOf(RefreshTokenRejectedError);
  });
});

describe.skipIf(process.platform === 'win32')('gh (fake binary)', () => {
  const fakeGh = async (body: string) => {
    const file = path.join(dir, 'gh');
    await fs.writeFile(file, `#!/bin/sh\necho "$*" >> "${dir}/calls"\n${body}\n`, { mode: 0o755 });
    return file;
  };

  it('stops waiting for a slow gh but never kills it', async () => {
    const gh = await fakeGh(`sleep 0.5; echo done > "${dir}/finished"; echo gho_slow_token`);
    expect(await readGhToken(gh, 50)).toBeNull();
    // The next call joins the same run instead of starting a second renewal
    expect(await readGhToken(gh)).toBe('gho_slow_token');
    expect(await fs.readFile(path.join(dir, 'finished'), 'utf8')).toBe('done\n');
    expect((await fs.readFile(path.join(dir, 'calls'), 'utf8')).trim().split('\n')).toHaveLength(1);
  });

  it("setup keeps gh's working login instead of replacing it with an expiring token", async () => {
    const gh = await fakeGh('[ "$2" = token ] && echo gho_own_login; exit 0');
    const res = await setupGitHubCli({ token: 'gho_expiring', tokenRenews: true, ghPathOverride: gh });
    expect(res.ok).toBe(true);
    expect(await fs.readFile(path.join(dir, 'calls'), 'utf8')).not.toContain('auth login');
  });
});
