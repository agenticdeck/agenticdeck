import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { freePort } from '@local-code/core';
import { startDaemon, type RunningDaemon } from '@local-code/daemon';

let daemon: RunningDaemon | null = null;
afterEach(async () => {
  await daemon?.close();
  daemon = null;
});

const json = { 'Content-Type': 'application/json' };

async function pairPhone(d: RunningDaemon): Promise<{ lan: string; cookie: string; port: number }> {
  const port = await freePort();
  await fetch(`${d.url}/api/remote/enable`, { method: 'POST', headers: json, body: JSON.stringify({ port }) });
  const { pairing } = (await (await fetch(`${d.url}/api/remote/pairing`, { method: 'POST' })).json()) as {
    pairing: { code: string };
  };
  const lan = `http://127.0.0.1:${port}`;
  const ok = await fetch(`${lan}/pair`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ code: pairing.code, name: 'Phone' }).toString(),
  });
  return { lan, port, cookie: ok.headers.get('set-cookie')!.split(';')[0] };
}

function nextDraftEvent(ws: WebSocket): Promise<{ key: string; text: string; clientId?: string }> {
  return new Promise((resolve) => {
    ws.on('message', (raw) => {
      const msg = JSON.parse(String(raw)) as { type: string; key: string; text: string; clientId?: string };
      if (msg.type === 'draft_updated') resolve(msg);
    });
  });
}

describe('shared composer drafts', () => {
  it('shows a draft typed on the PC on the paired phone, live and after reload, and clears it', async () => {
    daemon = await startDaemon({ port: 0, dbPath: ':memory:' });
    const { lan, port, cookie } = await pairPhone(daemon);

    const phoneWs = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { cookie } });
    await new Promise((r) => phoneWs.on('open', r));
    const live = nextDraftEvent(phoneWs);

    const put = await fetch(`${daemon.url}/api/drafts/s1`, {
      method: 'PUT',
      headers: json,
      body: JSON.stringify({ text: 'half-written idea', clientId: 'pc' }),
    });
    expect(put.status).toBe(200);
    expect(await live).toMatchObject({ key: 's1', text: 'half-written idea', clientId: 'pc' });

    const listed = (await (await fetch(`${lan}/api/drafts`, { headers: { cookie } })).json()) as {
      drafts: Record<string, { text: string }>;
    };
    expect(listed.drafts.s1.text).toBe('half-written idea');

    // The phone edits it; clearing removes it
    const cleared = nextDraftEvent(phoneWs);
    await fetch(`${lan}/api/drafts/s1`, { method: 'PUT', headers: { ...json, cookie }, body: JSON.stringify({ text: '' }) });
    expect(await cleared).toMatchObject({ key: 's1', text: '' });
    const after = (await (await fetch(`${daemon.url}/api/drafts`)).json()) as { drafts: Record<string, unknown> };
    expect(after.drafts).toEqual({});
    phoneWs.close();
  });

  it('keeps drafts of new-chat views, drops a deleted chat draft and refuses bad keys', async () => {
    daemon = await startDaemon({ port: 0, dbPath: ':memory:' });
    const put = (key: string, text: string) =>
      fetch(`${daemon!.url}/api/drafts/${encodeURIComponent(key)}`, { method: 'PUT', headers: json, body: JSON.stringify({ text }) });
    expect((await put('new:ws1', 'start here')).status).toBe(200);
    expect((await put('x'.repeat(201), 'nope')).status).toBe(400);
    expect((await put('gone', 'bye')).status).toBe(200);
    await fetch(`${daemon.url}/api/sessions/gone`, { method: 'DELETE' });
    const { drafts } = (await (await fetch(`${daemon.url}/api/drafts`)).json()) as {
      drafts: Record<string, { text: string }>;
    };
    expect(Object.keys(drafts)).toEqual(['new:ws1']);
    expect(drafts['new:ws1'].text).toBe('start here');
  });
});
