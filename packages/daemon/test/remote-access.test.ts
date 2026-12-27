import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { freePort } from '@local-code/core';
import { RemoteAccess, startDaemon, type RunningDaemon } from '@local-code/daemon';

let daemon: RunningDaemon | null = null;
afterEach(async () => {
  await daemon?.close();
  daemon = null;
});

const json = { 'Content-Type': 'application/json' };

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
    const evil = await fetch(`${daemon.url}/api/settings`, { headers: { Origin: 'https://evil.example' } });
    expect(evil.status).toBe(403);
    expect((await fetch(`${daemon.url}/api/settings`)).status).toBe(200);
    expect((await fetch(`${daemon.url}/api/settings`, { headers: { Origin: daemon.url } })).status).toBe(200);
    const wsUrl = daemon.url.replace('http', 'ws') + '/ws';
    expect(await wsOpens(wsUrl, { Origin: 'https://evil.example' })).toBe(false);
    expect(await wsOpens(wsUrl)).toBe(true);
  });
});

describe('phone remote (pairing)', () => {
  it('requires pairing on the LAN listener, issues device tokens, and keeps management on the PC', async () => {
    daemon = await startDaemon({ port: 0, dbPath: ':memory:' });
    const port = await freePort();
    const enabled = (await (
      await fetch(`${daemon.url}/api/remote/enable`, { method: 'POST', headers: json, body: JSON.stringify({ port }) })
    ).json()) as { running: boolean; urls: string[] };
    expect(enabled.running).toBe(true);
    const lan = `http://127.0.0.1:${port}`;

    // Not paired: API 401, pages redirect to /pair, WebSocket refused
    expect((await fetch(`${lan}/api/settings`)).status).toBe(401);
    const page = await fetch(`${lan}/`, { redirect: 'manual' });
    expect(page.status).toBe(302);
    expect(page.headers.get('location')).toBe('/pair');
    expect(await wsOpens(`ws://127.0.0.1:${port}/ws`)).toBe(false);

    const { pairing } = (await (await fetch(`${daemon.url}/api/remote/pairing`, { method: 'POST' })).json()) as {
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

    const status = (await (await fetch(`${daemon.url}/api/remote/status`)).json()) as {
      devices: Array<{ id: string; name: string; tokenHash?: string }>;
    };
    expect(status.devices).toHaveLength(1);
    expect(status.devices[0].name).toBe('My Phone');
    expect(status.devices[0].tokenHash).toBeUndefined();

    await fetch(`${daemon.url}/api/remote/devices/${status.devices[0].id}`, { method: 'DELETE' });
    expect((await fetch(`${lan}/api/settings`, { headers: { cookie } })).status).toBe(401);

    await fetch(`${daemon.url}/api/remote/disable`, { method: 'POST' });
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
