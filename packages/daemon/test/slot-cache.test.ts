import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  buildServerArgs,
  DEFAULT_CACHE_REUSE_MIN,
  getKvSlotsDir,
  slotCacheMaxBytes,
  slotFilenameFor,
  type NativeLoadOptions,
  type NativeModelFile,
  type NativeServerState,
} from '@local-code/core';
import { startDaemon, type RunningDaemon } from '@local-code/daemon';

interface FakeNative {
  activeEngine: () => Promise<unknown>;
  listModels: () => Promise<NativeModelFile[]>;
  server: {
    load: (e: unknown, m: NativeModelFile, o: NativeLoadOptions) => Promise<NativeServerState>;
    unload: () => Promise<void>;
    getState: () => NativeServerState;
    getLogs: () => string[];
    isLoaded: (id: string) => boolean;
  };
  load: (id: string, overrides?: object) => Promise<NativeServerState>;
  unload: () => Promise<void>;
  prepareSlotForSession: (sessionId: string) => Promise<void>;
  saveActiveSlot: (sessionId: string) => Promise<void>;
  markSlotDirty: () => void;
  deleteSessionSlots: (sessionId: string) => Promise<void>;
}

interface SlotCall {
  action: string | null;
  filename: string;
}

const TEST_MODEL: NativeModelFile = {
  id: 'm',
  name: 'M',
  path: '/models/m.gguf',
  sizeBytes: 4 * 1024 ** 3,
  root: '/models',
  maxContextLength: 32768,
};

let daemon: RunningDaemon | null = null;
let prevHome: string | undefined;
let home: string;
let native: FakeNative;
let tried: NativeLoadOptions[];
let currentState: NativeServerState;
let slotServer: http.Server | null = null;
let slotBaseUrl = '';
let slotCalls: SlotCall[] = [];
let slotStatusOverride: number | null = null;

async function startFakeSlotServer(): Promise<void> {
  slotCalls = [];
  slotStatusOverride = null;
  slotServer = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok' }));
      return;
    }
    if (url.pathname === '/props') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ default_generation_settings: { n_ctx: 22528 } }));
      return;
    }
    if (url.pathname === '/slots/0' && req.method === 'POST') {
      const action = url.searchParams.get('action');
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { filename: string };
      slotCalls.push({ action, filename: body.filename });
      if (slotStatusOverride !== null) {
        res.writeHead(slotStatusOverride, { 'content-type': 'text/plain' });
        res.end('unsupported');
        return;
      }
      if (action === 'save') {
        const dir = getKvSlotsDir();
        await fs.mkdir(dir, { recursive: true });
        await fs.writeFile(path.join(dir, body.filename), `saved:${body.filename}`);
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id_slot: 0 }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => slotServer!.listen(0, '127.0.0.1', resolve));
  const addr = slotServer.address() as { port: number };
  slotBaseUrl = `http://127.0.0.1:${addr.port}`;
}

async function fakeEngine(variant: string, flags: string[]) {
  const dir = await fs.mkdtemp(path.join(home, 'engine-'));
  const serverPath = path.join(dir, 'llama-server');
  await fs.writeFile(
    serverPath,
    `#!/bin/sh\ncat <<'END'\n${flags.map((f) => `${f}   text`).join('\n')}\nEND\n`,
    { mode: 0o755 }
  );
  native.activeEngine = async () => ({ variant, tag: 'b5000', serverPath, installedAt: 1 });
}

function wireServer(fail: (o: NativeLoadOptions) => string | null = () => null) {
  currentState = { status: 'idle' };
  native.server.getState = () => ({ ...currentState });
  native.server.isLoaded = (id: string) => currentState.status === 'loaded' && currentState.modelId === id;
  native.server.unload = async () => {
    currentState = { status: 'idle' };
  };
  native.server.load = async (_e, m, o) => {
    tried.push({ ...o, extraArgs: [...o.extraArgs] });
    const error = fail(o);
    if (error) throw new Error(error);
    currentState = {
      status: 'loaded',
      modelId: m.id,
      modelName: m.name,
      engineTag: 'b5000',
      baseUrl: slotBaseUrl,
      contextLength: o.contextLength,
      options: { ...o },
    };
    return { ...currentState };
  };
}

function slotName(sessionId: string): string {
  return slotFilenameFor({
    sessionId,
    modelId: 'm',
    kvQuant: 'f16',
    contextLength: 22528,
    engineTag: 'b5000',
  });
}

beforeEach(async () => {
  prevHome = process.env.LOCAL_CODE_HOME;
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'lc-slot-home-'));
  process.env.LOCAL_CODE_HOME = home;
  await startFakeSlotServer();
  daemon = await startDaemon({ port: 0, dbPath: ':memory:' });
  native = daemon.sessions.native as unknown as FakeNative;
  daemon.sessions.native.readAvailableRam = async () => undefined;
  native.listModels = async () => [TEST_MODEL];
  tried = [];
  wireServer();
});

afterEach(async () => {
  await daemon?.close();
  daemon = null;
  if (slotServer) {
    await new Promise<void>((resolve) => slotServer!.close(() => resolve()));
    slotServer = null;
  }
  await fs.rm(home, { recursive: true, force: true }).catch(() => {});
  if (prevHome === undefined) delete process.env.LOCAL_CODE_HOME;
  else process.env.LOCAL_CODE_HOME = prevHome;
});

describe.skipIf(process.platform === 'win32')('KV-cache disk slots and --cache-reuse in daemon', () => {
  it('enables --slot-save-path, --slots, and --cache-reuse when supported by engineFlags', async () => {
    await fakeEngine('vulkan', ['--slot-save-path', '--slots', '--cache-reuse']);
    const state = await native.load('m');
    expect(state.note).toBeUndefined();
    expect(tried).toHaveLength(1);
    const args = buildServerArgs(TEST_MODEL, 8080, tried[0]);
    expect(args).toContain('--slot-save-path');
    expect(args).toContain(getKvSlotsDir());
    expect(args).toContain('--slots');
    const reuseIdx = args.indexOf('--cache-reuse');
    expect(reuseIdx).toBeGreaterThan(-1);
    expect(args[reuseIdx + 1]).toBe(String(DEFAULT_CACHE_REUSE_MIN));
  });

  it('omits flags when unsupported or overridden in extraArgs', async () => {
    await fakeEngine('vulkan', ['--other']);
    await native.load('m');
    expect(tried[0].slotSavePath).toBeUndefined();
    expect(tried[0].enableSlotsEndpoint).toBe(false);
    expect(tried[0].cacheReuse).toBeUndefined();

    await fakeEngine('vulkan', ['--slot-save-path', '--slots', '--cache-reuse']);
    await native.load('m', { extraArgs: ['--slot-save-path', '/custom/slots', '--cache-reuse', '512'] });
    expect(tried[1].slotSavePath).toBeUndefined();
    expect(tried[1].enableSlotsEndpoint).toBe(false);
    expect(tried[1].cacheReuse).toBeUndefined();
  });

  it('falls back cleanly when loading with --cache-reuse fails and records a note', async () => {
    await fakeEngine('vulkan', ['--slot-save-path', '--slots', '--cache-reuse']);
    wireServer((o) => (o.cacheReuse ? 'llama-server exited (code 1). unknown option --cache-reuse' : null));
    const state = await native.load('m');
    expect(tried).toHaveLength(2);
    expect(tried[0].cacheReuse).toBe(DEFAULT_CACHE_REUSE_MIN);
    expect(tried[1].cacheReuse).toBeUndefined();
    expect(tried[1].slotSavePath).toBe(getKvSlotsDir());
    expect(state.note).toMatch(/--cache-reuse.*failed.*unknown option --cache-reuse/i);
  });

  it('falls back cleanly when loading with --slot-save-path fails and records a note', async () => {
    await fakeEngine('vulkan', ['--slot-save-path', '--slots', '--cache-reuse']);
    wireServer((o) => (o.slotSavePath ? 'llama-server exited (code 1). cannot open slot dir' : null));
    const state = await native.load('m');
    expect(tried).toHaveLength(3);
    expect(tried[0].cacheReuse).toBe(DEFAULT_CACHE_REUSE_MIN);
    expect(tried[0].slotSavePath).toBe(getKvSlotsDir());
    expect(tried[1].cacheReuse).toBeUndefined();
    expect(tried[1].slotSavePath).toBe(getKvSlotsDir());
    expect(tried[2].slotSavePath).toBeUndefined();
    expect(state.note).toMatch(/--slot-save-path.*failed.*cannot open slot dir/i);
  });

  it('skips redundant restore on same chat, saves A and restores B on switch, and saves on unload', async () => {
    await fakeEngine('vulkan', ['--slot-save-path', '--slots']);
    await native.load('m');

    // First turn on chat A: no existing file, so no restore
    await native.prepareSlotForSession('chatA');
    expect(slotCalls).toEqual([]);
    await native.saveActiveSlot('chatA');
    expect(slotCalls).toEqual([{ action: 'save', filename: slotName('chatA') }]);

    // Consecutive turn on chat A: already in slot 0 -> no restore or save during prepare
    slotCalls = [];
    await native.prepareSlotForSession('chatA');
    expect(slotCalls).toEqual([]);

    // Pre-create slot file for chat B
    const dir = getKvSlotsDir();
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, slotName('chatB')), 'preexisting-b');

    // Switch from chat A -> chat B: saves A first, then restores B
    slotCalls = [];
    await native.prepareSlotForSession('chatB');
    expect(slotCalls).toEqual([
      { action: 'save', filename: slotName('chatA') },
      { action: 'restore', filename: slotName('chatB') },
    ]);

    // Unload saves active slot B before stopping
    slotCalls = [];
    await native.unload();
    expect(slotCalls).toEqual([{ action: 'save', filename: slotName('chatB') }]);
  });

  it('marks slot dirty for readOnly turns without overwriting chat A saved slot', async () => {
    await fakeEngine('vulkan', ['--slot-save-path', '--slots']);
    await native.load('m');

    await native.prepareSlotForSession('chatA');
    await native.saveActiveSlot('chatA');
    const dir = getKvSlotsDir();
    const contentBefore = await fs.readFile(path.join(dir, slotName('chatA')), 'utf8');

    // Simulate a readOnly turn or /btw marking slot dirty
    slotCalls = [];
    native.markSlotDirty();
    // Switching to chat B now should NOT save over chat A
    await native.prepareSlotForSession('chatB');
    expect(slotCalls).toEqual([]);
    expect(await fs.readFile(path.join(dir, slotName('chatA')), 'utf8')).toBe(contentBefore);
  });

  it('disables slots endpoint cleanly when /slots/0 returns 404/501', async () => {
    await fakeEngine('vulkan', ['--slot-save-path', '--slots']);
    await native.load('m');

    slotStatusOverride = 404;
    await native.prepareSlotForSession('chatA');
    await native.saveActiveSlot('chatA');
    expect(slotCalls).toHaveLength(1);

    // Subsequent calls are no-ops once disabled
    slotCalls = [];
    await native.prepareSlotForSession('chatB');
    await native.saveActiveSlot('chatB');
    expect(slotCalls).toEqual([]);
  });

  it('deleteSession API removes persisted slot files for that session', async () => {
    await fakeEngine('vulkan', ['--slot-save-path', '--slots']);
    await native.load('m');

    const wsRes = await fetch(`${daemon!.url}/api/workspaces`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'test', path: home }),
    });
    const ws = ((await wsRes.json()) as { workspace: { id: string } }).workspace;
    const sRes = await fetch(`${daemon!.url}/api/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ workspaceId: ws.id, title: 'Slot chat', backend: 'lmstudio' }),
    });
    const session = ((await sRes.json()) as { session: { id: string } }).session;

    await native.prepareSlotForSession(session.id);
    await native.saveActiveSlot(session.id);
    const file = path.join(getKvSlotsDir(), slotName(session.id));
    expect(await fs.stat(file).then(() => true, () => false)).toBe(true);

    const delRes = await fetch(`${daemon!.url}/api/sessions/${session.id}`, { method: 'DELETE' });
    expect(delRes.ok).toBe(true);
    expect(await fs.stat(file).then(() => true, () => false)).toBe(false);
  });

  it('runs LRU eviction after saving a slot', async () => {
    await fakeEngine('vulkan', ['--slot-save-path', '--slots']);
    await native.load('m');

    const dir = getKvSlotsDir();
    await fs.mkdir(dir, { recursive: true });
    const oldFile = path.join(dir, slotName('oldChat'));
    const fh = await fs.open(oldFile, 'w');
    await fh.truncate(slotCacheMaxBytes() + 1024);
    await fh.close();
    const past = new Date(Date.now() - 60_000);
    await fs.utimes(oldFile, past, past);

    await native.prepareSlotForSession('newChat');
    await native.saveActiveSlot('newChat');

    expect(await fs.stat(oldFile).then(() => true, () => false)).toBe(false);
    expect(await fs.stat(path.join(dir, slotName('newChat'))).then(() => true, () => false)).toBe(true);
  });
});
