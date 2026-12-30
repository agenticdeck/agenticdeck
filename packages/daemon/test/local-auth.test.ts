import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CredentialStore, freePort } from '@local-code/core';
import {
  getLocalAuthFilePath,
  LOCAL_AUTH_BOOTSTRAP_PATH,
  LOCAL_AUTH_COOKIE,
  readLocalAuthFile,
  startDaemon,
  verifyLocalAuthToken,
  type RunningDaemon,
} from '@local-code/daemon';

let tempHome: string;
let prevHome: string | undefined;
let daemon: RunningDaemon | null = null;
let secondDaemon: RunningDaemon | null = null;

beforeEach(async () => {
  prevHome = process.env.LOCAL_CODE_HOME;
  tempHome = await fs.mkdtemp(path.join(os.tmpdir(), 'agenticdeck-local-auth-'));
  process.env.LOCAL_CODE_HOME = tempHome;
});

afterEach(async () => {
  await secondDaemon?.close();
  secondDaemon = null;
  await daemon?.close();
  daemon = null;
  if (prevHome === undefined) delete process.env.LOCAL_CODE_HOME;
  else process.env.LOCAL_CODE_HOME = prevHome;
  await fs.rm(tempHome, { recursive: true, force: true });
});

function rawRequest(
  port: number,
  target: string,
  headers: Record<string, string> = {},
  method = 'GET'
): Promise<{ status: number; text: string; headers: http.IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: target, method, headers }, (res) => {
      let text = '';
      res.on('data', (d) => (text += d));
      res.on('end', () => resolve({ status: res.statusCode!, text, headers: res.headers }));
    });
    req.on('error', reject);
    req.end();
  });
}

function wsConnect(port: number, headers: Record<string, string> = {}): Promise<{ open: boolean; status?: number }> {
  return new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers });
    ws.on('open', () => {
      ws.close();
      resolve({ open: true });
    });
    ws.on('unexpected-response', (_req, res) => {
      resolve({ open: false, status: res.statusCode });
    });
    ws.on('error', () => {
      resolve({ open: false });
    });
  });
}

describe('local daemon authentication', () => {
  it('verifies tokens with constant-time comparison helper', () => {
    const expected = 'a'.repeat(64);
    expect(verifyLocalAuthToken(expected, expected)).toBe(true);
    expect(verifyLocalAuthToken('b'.repeat(64), expected)).toBe(false);
    expect(verifyLocalAuthToken('a'.repeat(63), expected)).toBe(false);
    expect(verifyLocalAuthToken('', expected)).toBe(false);
    expect(verifyLocalAuthToken(undefined, expected)).toBe(false);
  });

  it('writes a 0600 daemon-auth.json file in LOCAL_CODE_HOME and cleans it up on shutdown', async () => {
    daemon = await startDaemon({
      port: 0,
      dbPath: ':memory:',
      credentials: new CredentialStore(tempHome),
    });

    expect(daemon.localAuthToken).toMatch(/^[0-9a-f]{64}$/);
    const authFile = getLocalAuthFilePath();
    expect(authFile).toBe(path.join(tempHome, 'daemon-auth.json'));

    const record = readLocalAuthFile();
    expect(record).not.toBeNull();
    expect(record!.token).toBe(daemon.localAuthToken);
    expect(record!.port).toBe(daemon.port);
    expect(record!.pid).toBe(process.pid);

    if (process.platform !== 'win32') {
      const stat = await fs.stat(authFile);
      expect(stat.mode & 0o777).toBe(0o600);
    }

    await daemon.close();
    daemon = null;
    await expect(fs.stat(authFile)).rejects.toThrow();
  });

  it('does not delete a newer daemon auth file when an older daemon closes', async () => {
    daemon = await startDaemon({
      port: 0,
      dbPath: ':memory:',
      credentials: new CredentialStore(tempHome),
    });
    secondDaemon = await startDaemon({
      port: 0,
      dbPath: ':memory:',
      credentials: new CredentialStore(tempHome),
    });

    expect(readLocalAuthFile()?.token).toBe(secondDaemon.localAuthToken);
    await daemon.close();
    daemon = null;
    expect(readLocalAuthFile()?.token).toBe(secondDaemon.localAuthToken);

    await secondDaemon.close();
    secondDaemon = null;
    expect(readLocalAuthFile()).toBeNull();
  });

  it('rejects missing or wrong tokens on HTTP /api/* and /ws, and exposes minimal unauthenticated /api/health', async () => {
    daemon = await startDaemon({
      port: 0,
      dbPath: ':memory:',
      localAuthToken: '11'.repeat(32),
      credentials: new CredentialStore(tempHome),
    });

    // Unauthenticated /api/health returns minimal { ok: true }
    const healthAnon = await fetch(`${daemon.url}/api/health`);
    expect(healthAnon.status).toBe(200);
    expect(await healthAnon.json()).toEqual({ ok: true });

    // Authenticated /api/health returns full metadata
    const healthAuth = await fetch(`${daemon.url}/api/health`, {
      headers: { Authorization: `Bearer ${daemon.localAuthToken}` },
    });
    expect(healthAuth.status).toBe(200);
    const healthAuthBody = (await healthAuth.json()) as { ok: boolean; name?: string; version?: string };
    expect(healthAuthBody.ok).toBe(true);
    expect(healthAuthBody.name).toBe('local_code');

    // Missing token rejected (HTTP + path tricks)
    for (const target of ['/api/settings', '/api//settings', '/api/%73ettings']) {
      const res = await rawRequest(daemon.port, target);
      expect(res.status, target).toBe(401);
    }

    // Wrong bearer token and wrong cookie rejected
    expect((await fetch(`${daemon.url}/api/settings`, { headers: { Authorization: `Bearer ${'22'.repeat(32)}` } })).status).toBe(401);
    expect((await fetch(`${daemon.url}/api/settings`, { headers: { cookie: `${LOCAL_AUTH_COOKIE}=${'22'.repeat(32)}` } })).status).toBe(401);
    // Wrong Authorization header is rejected even if a valid cookie is also sent
    expect(
      (
        await fetch(`${daemon.url}/api/settings`, {
          headers: {
            Authorization: `Bearer ${'22'.repeat(32)}`,
            cookie: `${LOCAL_AUTH_COOKIE}=${daemon.localAuthToken}`,
          },
        })
      ).status
    ).toBe(401);

    // WebSocket missing / wrong token rejected with 401
    expect(await wsConnect(daemon.port)).toEqual({ open: false, status: 401 });
    expect(await wsConnect(daemon.port, { Authorization: `Bearer ${'22'.repeat(32)}` })).toEqual({ open: false, status: 401 });
    expect(await wsConnect(daemon.port, { cookie: `${LOCAL_AUTH_COOKIE}=${'22'.repeat(32)}` })).toEqual({ open: false, status: 401 });
  });

  it('accepts valid bearer token and HttpOnly SameSite=Strict cookie from bootstrap endpoints', async () => {
    daemon = await startDaemon({
      port: 0,
      dbPath: ':memory:',
      credentials: new CredentialStore(tempHome),
    });

    // Valid bearer token works on HTTP and WS
    expect(
      (await fetch(`${daemon.url}/api/settings`, { headers: { Authorization: `Bearer ${daemon.localAuthToken}` } })).status
    ).toBe(200);
    expect(await wsConnect(daemon.port, { Authorization: `Bearer ${daemon.localAuthToken}` })).toEqual({ open: true });

    // Invalid token rejected on bootstrap endpoints
    expect((await fetch(`${daemon.url}${LOCAL_AUTH_BOOTSTRAP_PATH}?token=wrong`, { redirect: 'manual' })).status).toBe(401);
    expect(
      (
        await fetch(`${daemon.url}${LOCAL_AUTH_BOOTSTRAP_PATH}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ token: 'wrong' }),
        })
      ).status
    ).toBe(401);

    // GET bootstrap redirects to / and sets HttpOnly SameSite=Strict cookie
    const getBoot = await fetch(
      `${daemon.url}${LOCAL_AUTH_BOOTSTRAP_PATH}?token=${encodeURIComponent(daemon.localAuthToken)}`,
      { redirect: 'manual' }
    );
    expect(getBoot.status).toBe(303);
    expect(getBoot.headers.get('location')).toBe('/');
    expect(getBoot.headers.get('referrer-policy')).toBe('no-referrer');
    expect(getBoot.headers.get('cache-control')).toBe('no-store');
    const getCookieHeader = getBoot.headers.get('set-cookie')!;
    expect(getCookieHeader).toContain(`${LOCAL_AUTH_COOKIE}=${daemon.localAuthToken}`);
    expect(getCookieHeader).toMatch(/HttpOnly/i);
    expect(getCookieHeader).toMatch(/SameSite=Strict/i);
    const cookiePair = getCookieHeader.split(';')[0]!;

    expect((await fetch(`${daemon.url}/api/settings`, { headers: { cookie: cookiePair } })).status).toBe(200);
    expect(await wsConnect(daemon.port, { cookie: cookiePair })).toEqual({ open: true });

    // POST bootstrap with Bearer also sets the HttpOnly cookie
    const postBoot = await fetch(`${daemon.url}${LOCAL_AUTH_BOOTSTRAP_PATH}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${daemon.localAuthToken}` },
    });
    expect(postBoot.status).toBe(200);
    const postCookieHeader = postBoot.headers.get('set-cookie')!;
    expect(postCookieHeader).toContain(`${LOCAL_AUTH_COOKIE}=${daemon.localAuthToken}`);
    expect(postCookieHeader).toMatch(/HttpOnly/i);
    expect(postCookieHeader).toMatch(/SameSite=Strict/i);
  });

  it('keeps paired LAN phone remote working independently via lc_device cookie', async () => {
    daemon = await startDaemon({
      port: 0,
      dbPath: ':memory:',
      credentials: new CredentialStore(tempHome),
    });
    const authHeaders = { Authorization: `Bearer ${daemon.localAuthToken}` };
    const lanPort = await freePort();
    const enableRes = await fetch(`${daemon.url}/api/remote/enable`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify({ port: lanPort }),
    });
    expect(enableRes.status).toBe(200);
    const lan = `http://127.0.0.1:${lanPort}`;

    const { pairing } = (await (
      await fetch(`${daemon.url}/api/remote/pairing`, { method: 'POST', headers: authHeaders })
    ).json()) as { pairing: { code: string } };

    const pairRes = await fetch(`${lan}/pair`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ code: pairing.code, name: 'Test Phone' }).toString(),
    });
    expect(pairRes.status).toBe(303);
    const deviceCookie = pairRes.headers.get('set-cookie')!.split(';')[0]!;

    // Paired phone works with ONLY lc_device (no local daemon token)
    expect((await fetch(`${lan}/api/settings`, { headers: { cookie: deviceCookie } })).status).toBe(200);
    expect(await wsConnect(lanPort, { cookie: deviceCookie })).toEqual({ open: true });

    // Local auth bootstrap endpoint is refused on phone remote
    expect(
      (
        await fetch(`${lan}${LOCAL_AUTH_BOOTSTRAP_PATH}?token=${encodeURIComponent(daemon.localAuthToken)}`, {
          headers: { cookie: deviceCookie },
        })
      ).status
    ).toBe(403);

    // The phone device cookie is NOT accepted on the local listener
    expect((await fetch(`${daemon.url}/api/settings`, { headers: { cookie: deviceCookie } })).status).toBe(401);
    expect(await wsConnect(daemon.port, { cookie: deviceCookie })).toEqual({ open: false, status: 401 });
  });
});
