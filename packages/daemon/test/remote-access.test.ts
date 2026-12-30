import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { freePort } from '@local-code/core';
import { RemoteAccess, startDaemon, type RunningDaemon } from '@local-code/daemon';

let daemon: RunningDaemon | null = null;
let tempHome: string;
let prevHome: string | undefined;

beforeEach(async () => {
  prevHome = process.env.LOCAL_CODE_HOME;
  tempHome = await fs.mkdtemp(path.join(os.tmpdir(), 'agenticdeck-remote-'));
  process.env.LOCAL_CODE_HOME = tempHome;
});

afterEach(async () => {
  await daemon?.close();
  daemon = null;
  if (prevHome === undefined) delete process.env.LOCAL_CODE_HOME;
  else process.env.LOCAL_CODE_HOME = prevHome;
  await fs.rm(tempHome, { recursive: true, force: true });
});

const json = { 'Content-Type': 'application/json' };
const authHeaders = (d: RunningDaemon) => ({ Authorization: `Bearer ${d.localAuthToken}` });

function wsOpens(url: string, headers: Record<string, string> = {}): Promise<boolean> {
  return new Promise((resolve) => {
    const ws = new WebSocket(url, { headers });
    ws.on('open', () => {
      ws.close();
      resolve(true);
    });
    ws.on('error', () => resolve(false));
    ws.on('unexpected-response', () => resolve(false));
  });
}

describe('security: other websites', () => {
  it('rejects API calls and WebSocket connections from foreign browser origins', async () => {
    daemon = await startDaemon({ port: 0, dbPath: ':memory:' });
    const auth = authHeaders(daemon);
    const evil = await fetch(`${daemon.url}/api/settings`, { headers: { ...auth, Origin: 'https://evil.example' } });
    expect(evil.status).toBe(403);
    expect((await fetch(`${daemon.url}/api/settings`, { headers: auth })).status).toBe(200);
    expect((await fetch(`${daemon.url}/api/settings`, { headers: { ...auth, Origin: daemon.url } })).status).toBe(200);
    const wsUrl = daemon.url.replace('http', 'ws') + '/ws';
    expect(await wsOpens(wsUrl, { ...auth, Origin: 'https://evil.example' })).toBe(false);
    expect(await wsOpens(wsUrl, auth)).toBe(true);
  });
});

describe('phone remote (pairing)', () => {
  it('requires pairing on the LAN listener, issues device tokens, and keeps management on the PC', async () => {
    daemon = await startDaemon({ port: 0, dbPath: ':memory:' });
    const auth = authHeaders(daemon);
    const port = await freePort();
    const enabled = (await (
      await fetch(`${daemon.url}/api/remote/enable`, { method: 'POST', headers: { ...json, ...auth }, body: JSON.stringify({ port }) })
    ).json()) as { running: boolean; urls: string[] };
    expect(enabled.running).toBe(true);
    const lan = `http://127.0.0.1:${port}`;

    // Not paired: API 401, pages redirect to /pair, WebSocket refused
    expect((await fetch(`${lan}/api/settings`)).status).toBe(401);
    const page = await fetch(`${lan}/`, { redirect: 'manual' });
    expect(page.status).toBe(302);
    expect(page.headers.get('location')).toBe('/pair');
    expect(await wsOpens(`ws://127.0.0.1:${port}/ws`)).toBe(false);

    const { pairing } = (await (await fetch(`${daemon.url}/api/remote/pairing`, { method: 'POST', headers: auth })).json()) as {
      pairing: { code: string };
    };
    expect(pairing.code).toMatch(/^[A-Z2-9]{8}$/);

    const form = (code: string) =>
      fetch(`${lan}/pair`, {
        method: 'POST',
        redirect: 'manual',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ code, name: 'My Phone' }).toString(),
      });
    expect((await form('WRONGCOD')).status).toBe(401);
    const ok = await form(pairing.code.toLowerCase());
    expect(ok.status).toBe(303);
    const cookie = ok.headers.get('set-cookie')!.split(';')[0];
    expect(cookie).toMatch(/^lc_device=[0-9a-f]{64}$/);
    // Codes are single use
    expect((await form(pairing.code)).status).toBe(401);

    expect((await fetch(`${lan}/api/settings`, { headers: { cookie } })).status).toBe(200);
    expect(await wsOpens(`ws://127.0.0.1:${port}/ws`, { cookie })).toBe(true);
    // The phone can't create pairing codes or manage devices
    expect((await fetch(`${lan}/api/remote/pairing`, { method: 'POST', headers: { cookie } })).status).toBe(403);

    const status = (await (await fetch(`${daemon.url}/api/remote/status`, { headers: auth })).json()) as {
      devices: Array<{ id: string; name: string; tokenHash?: string }>;
    };
    expect(status.devices).toHaveLength(1);
    expect(status.devices[0].name).toBe('My Phone');
    expect(status.devices[0].tokenHash).toBeUndefined();

    await fetch(`${daemon.url}/api/remote/devices/${status.devices[0].id}`, { method: 'DELETE', headers: auth });
    expect((await fetch(`${lan}/api/settings`, { headers: { cookie } })).status).toBe(401);

    await fetch(`${daemon.url}/api/remote/disable`, { method: 'POST', headers: auth });
    await expect(fetch(`${lan}/api/settings`)).rejects.toThrow();
  });

  it('burns the pairing code after five wrong attempts', async () => {
    daemon = await startDaemon({ port: 0, dbPath: ':memory:' });
    const r = new RemoteAccess(daemon.db);
    const { code } = r.newPairingCode();
    for (let i = 0; i < 5; i++) expect(() => r.pair('XXXXXXXX', 'x')).toThrow();
    expect(() => r.pair(code, 'x')).toThrow(/No active pairing code/);
  });
});
