import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CredentialStore, freePort } from '@local-code/core';
import { isAllowedOrigin, isLocalHost, startDaemon, type RunningDaemon } from '@local-code/daemon';

let daemon: RunningDaemon;
let home: string;
let prevHome: string | undefined;
let lanPort: number;
let localAuthHeader: Record<string, string>;
beforeAll(async () => {
  prevHome = process.env.LOCAL_CODE_HOME;
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'agenticdeck-guard-'));
  process.env.LOCAL_CODE_HOME = home;
  await fs.mkdir(path.join(home, 'web'));
  await fs.writeFile(path.join(home, 'web', 'index.html'), 'the app');
  await fs.writeFile(path.join(home, 'secret.txt'), 'outside');
  daemon = await startDaemon({ port: 0, dbPath: ':memory:', webDistDir: path.join(home, 'web'), credentials: new CredentialStore(home) });
  localAuthHeader = { Authorization: `Bearer ${daemon.localAuthToken}` };
  lanPort = await freePort();
  await fetch(`${daemon.url}/api/remote/enable`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...localAuthHeader },
    body: JSON.stringify({ port: lanPort }),
  });
});
afterAll(async () => {
  await daemon.close();
  if (prevHome === undefined) delete process.env.LOCAL_CODE_HOME;
  else process.env.LOCAL_CODE_HOME = prevHome;
  await fs.rm(home, { recursive: true, force: true });
});

/** `fetch` can't set Host, and tidies paths. */
function request(port: number, headers: Record<string, string>, target = '/api/settings', method = 'GET'): Promise<{ status: number; text: string; headers: http.IncomingHttpHeaders }> {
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

function openWs(port: number, headers: Record<string, string>): Promise<WebSocket | null> {
  return new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers });
    ws.on('open', () => resolve(ws));
    ws.on('error', () => resolve(null));
  });
}

async function pairPhone(): Promise<{ cookie: string; id: string }> {
  const { pairing } = (await (await fetch(`${daemon.url}/api/remote/pairing`, { method: 'POST', headers: localAuthHeader })).json()) as { pairing: { code: string } };
  const res = await fetch(`http://127.0.0.1:${lanPort}/pair`, { method: 'POST', redirect: 'manual', body: new URLSearchParams({ code: pairing.code }) });
  const { devices } = (await (await fetch(`${daemon.url}/api/remote/status`, { headers: localAuthHeader })).json()) as { devices: Array<{ id: string }> };
  return { cookie: res.headers.get('set-cookie')!.split(';')[0]!, id: devices.at(-1)!.id };
}

describe('who may use the local API', () => {
  it('compares origins exactly', () => {
    const host = '127.0.0.1:4111';
    expect(isAllowedOrigin(undefined, host)).toBe(true);
    expect(isAllowedOrigin(`http://${host}`, host)).toBe(true);
    for (const origin of ['null', 'file://', 'http://localhost:3000', 'http://127.0.0.1:3000', `http://${host}.evil.example`, 'https://evil.example', 'x']) {
      expect(isAllowedOrigin(origin, host), origin).toBe(false);
    }
  });

  it('knows the names of this computer', () => {
    for (const h of [undefined, 'localhost', 'LOCALHOST:1', '127.0.0.1:4111', '[::1]:4111']) expect(isLocalHost(h), h).toBe(true);
    for (const h of ['evil.example:4111', 'localhost.evil.example', '192.168.1.2', '127.0.0.1@evil.example', '']) {
      expect(isLocalHost(h || 'bad host'), h).toBe(false);
    }
    expect(isLocalHost('192.168.1.2:4111', '192.168.1.2')).toBe(true);
  });

  it('refuses sandboxed frames, other local servers and DNS rebinding, over HTTP and WebSocket', async () => {
    const own = `127.0.0.1:${daemon.port}`;
    const cases: Record<string, string>[] = [
      { Origin: 'null' },
      { Origin: 'http://localhost:3000' },
      { Host: `evil.example:${daemon.port}`, Origin: `http://evil.example:${daemon.port}` },
      { Host: 'evil.example' },
    ];
    for (const headers of cases) {
      expect((await request(daemon.port, headers)).status, JSON.stringify(headers)).toBe(403);
      expect(await openWs(daemon.port, headers), JSON.stringify(headers)).toBeNull();
    }
    expect((await request(daemon.port, { Host: 'evil.example' }, '/')).status).toBe(403);
    for (const site of ['cross-site', 'same-site']) expect((await request(daemon.port, { ...localAuthHeader, 'Sec-Fetch-Site': site })).status).toBe(403);
    expect((await request(daemon.port, { ...localAuthHeader, Origin: `http://${own}`, 'Sec-Fetch-Site': 'same-origin' })).status).toBe(200);
    // The Vite dev server passes its own Host and Origin on
    expect((await request(daemon.port, { ...localAuthHeader, Host: 'localhost:5173', Origin: 'http://localhost:5173' })).status).toBe(200);
  });

  it('cannot be shown in a frame', async () => {
    for (const target of ['/', '/api/health']) {
      const { headers } = await request(daemon.port, {}, target);
      expect(headers['x-frame-options']).toBe('DENY');
      expect(headers['content-security-policy']).toBe("frame-ancestors 'none'");
    }
    expect((await request(lanPort, {}, '/pair')).headers['x-frame-options']).toBe('DENY');
  });

  it('serves nothing outside the web folder', async () => {
    for (const target of ['/../secret.txt', '/%2e%2e/secret.txt', '/..%2fsecret.txt', '/..%5csecret.txt', '//../secret.txt']) {
      expect((await request(daemon.port, {}, target)).text, target).not.toContain('outside');
    }
  });

  it('survives a broken WebSocket frame', async () => {
    const socket = net.connect(daemon.port, '127.0.0.1');
    socket.on('error', () => {});
    socket.write(
      `GET /ws HTTP/1.1\r\nHost: 127.0.0.1:${daemon.port}\r\nAuthorization: Bearer ${daemon.localAuthToken}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n`
    );
    await new Promise((r) => socket.once('data', r));
    // Reserved bits set, no mask
    socket.write(Buffer.from([0xff, 0x01, 0x00]));
    await new Promise((r) => socket.once('close', r));
    expect((await request(daemon.port, {}, '/api/health')).status).toBe(200);
  });
});

describe('phone remote', () => {
  it('survives a broken cookie from anyone on the network', async () => {
    const cookie = 'lc_device=%E0%A4%A';
    expect((await request(lanPort, { cookie })).status).toBe(401);
    expect(await openWs(lanPort, { cookie })).toBeNull();
    expect((await request(daemon.port, {}, '/api/health')).status).toBe(200);
  });

  it('refuses a page of another server on the same address, which shares the cookie', async () => {
    const { cookie } = await pairPhone();
    const Origin = 'http://127.0.0.1:3000';
    expect((await request(lanPort, { cookie, Origin })).status).toBe(403);
    expect(await openWs(lanPort, { cookie, Origin })).toBeNull();
    // Its own page, under any name of the PC
    const own = { cookie, Host: `my-pc:${lanPort}`, Origin: `http://my-pc:${lanPort}` };
    expect((await request(lanPort, own)).status).toBe(200);
    (await openWs(lanPort, own))!.terminate();
  });

  it('closes the open connection of a revoked device, and only that one', async () => {
    const lost = await pairPhone();
    const kept = await pairPhone();
    const lostWs = (await openWs(lanPort, { cookie: lost.cookie }))!;
    const keptWs = (await openWs(lanPort, { cookie: kept.cookie }))!;
    const closed = new Promise((r) => lostWs.once('close', r));
    await fetch(`${daemon.url}/api/remote/devices/${lost.id}`, { method: 'DELETE', headers: localAuthHeader });
    await closed;
    expect(keptWs.readyState).toBe(WebSocket.OPEN);
    keptWs.terminate();
  });

  it('cannot manage the remote or the token protection, however the path is written', async () => {
    const { cookie } = await pairPhone();
    for (const target of ['/api/remote/status', '/api/%72emote/status', '/api/remote%2Fstatus', '/api//remote/status', '/x/../api/remote/status']) {
      const res = await request(lanPort, { cookie }, target);
      expect(res.text, target).not.toContain('"devices"');
    }
    expect((await request(lanPort, { cookie }, '/api/credentials/protection', 'PUT')).status).toBe(403);
  });
});

describe('token protection route', () => {
  it('says how tokens are protected without returning any', async () => {
    await daemon.sessions.credentials.setOpenAICompatibleKey('sk-secret');
    const res = await request(daemon.port, localAuthHeader, '/api/credentials/protection');
    expect(JSON.parse(res.text)).toEqual({ protection: 'key-file', keychainAvailable: false, locked: false });
  });
});
