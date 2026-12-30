import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GpuInfo, NativeLoadOptions, NativeServerState } from '@local-code/core';
import { startDaemon, type RunningDaemon } from '@local-code/daemon';
import {
  HELPER_BUSY_WAIT_MS,
  HELPER_IDLE_MS,
  HELPER_LOAD_LIMIT_MS,
  NativeHelperService,
  type HelperLease,
} from '../src/runtime/native-helper-service.js';

const MIB = 1024 ** 2;
const GIB = 1024 ** 3;
let daemon: RunningDaemon;
let helper: NativeHelperService;
let home: string;
let prevHome: string | undefined;
/** What happened, in order: `helper:load`, `helper:unload`, `main:load:<id>` … */
let events: string[];
let helperOptions: NativeLoadOptions[];
let gate: Promise<void>;

const native = () => daemon.sessions.native;
const availableMiB = (n: number) => (native().readAvailableRam = async () => n * MIB);
const useGpu = (gpu: GpuInfo, variant: string) => {
  native().getGpu = async () => gpu;
  native().activeEngine = async () => ({ variant, tag: 'b1', serverPath: 'x', installedAt: 0 }) as never;
};
const enable = (id: string | null = 'small') =>
  daemon.db.updateSettings({ nativeHelperEnabled: true, nativeHelperModelId: id });
const model = (id: string, sizeBytes: number, architecture = 'qwen3') => ({
  id, name: id, path: 'x', sizeBytes, root: 'x', architecture, maxContextLength: 262144, contextBytesPerToken: 32768,
});

/** Replaces the process handling of a server; a load waits for `gate` when it is the helper's. */
function fakeServer(server: NativeHelperService['server'], name: 'main' | 'helper') {
  let state: NativeServerState = { status: 'idle' };
  let seq = 0;
  server.getState = () => ({ ...state });
  server.isLoaded = (id) => state.status === 'loaded' && state.modelId === id;
  server.unload = async () => {
    seq++;
    if (state.status !== 'idle') events.push(`${name}:unload`);
    state = { status: 'idle' };
  };
  server.load = async (_engine, m, options) => {
    await server.unload();
    const mine = ++seq;
    events.push(`${name}:load:${m.id}`);
    if (name === 'helper') helperOptions.push(options);
    state = { status: 'loading', modelId: m.id };
    if (name === 'helper') await gate;
    if (mine !== seq) return { ...state };
    state = { status: 'loaded', modelId: m.id, contextLength: options.contextLength, options, baseUrl: `http://${name}` };
    return { ...state };
  };
}

async function lease(): Promise<HelperLease> {
  const res = await helper.ensureLoaded();
  if (!res.available) throw new Error(`Helper not available: ${res.reason}`);
  return res;
}
async function refusal(): Promise<string> {
  const res = await helper.ensureLoaded();
  if (res.available) throw new Error('The helper was available');
  return res.reason;
}

beforeEach(async () => {
  prevHome = process.env.LOCAL_CODE_HOME;
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'lc-helper-home-'));
  process.env.LOCAL_CODE_HOME = home;
  daemon = await startDaemon({ port: 0, dbPath: ':memory:' });
  events = [];
  helperOptions = [];
  gate = Promise.resolve();
  useGpu({ vendor: 'nvidia', vramMiB: 12288 }, 'cuda');
  availableMiB(16384);
  native().listModels = async () => [
    model('main', 6 * GIB),
    model('other', 5 * GIB),
    model('small', 2 * GIB),
    model('bge-m3', GIB, 'bert'),
    model('qwen3-embedding', GIB),
  ];
  helper = new NativeHelperService(daemon.db, native());
  fakeServer(native().server, 'main');
  fakeServer(helper.server, 'helper');
});

afterEach(async () => {
  vi.useRealTimers();
  await daemon.close();
  if (prevHome === undefined) delete process.env.LOCAL_CODE_HOME;
  else process.env.LOCAL_CODE_HOME = prevHome;
  await fs.rm(home, { recursive: true, force: true });
});

describe('choosing the helper', () => {
  it('is off by default', async () => {
    expect(daemon.db.getSettings()).toMatchObject({ nativeHelperEnabled: false, nativeHelperModelId: null });
    expect(await refusal()).toMatch(/turned off/);
    enable(null);
    expect(await refusal()).toMatch(/No helper model is chosen/);
    expect(events).toEqual([]);
  });

  it('refuses the main model, embedding models and unknown models', async () => {
    await native().ensureLoaded('main');
    enable('main');
    expect(await refusal()).toMatch(/same as the main model/);
    enable('bge-m3');
    expect(await refusal()).toMatch(/embedding model/);
    enable('qwen3-embedding');
    expect(await refusal()).toMatch(/embedding model/);
    enable('gone');
    expect(await refusal()).toMatch(/not found/);
    expect(helperOptions).toEqual([]);
  });
});

describe('fitting next to the main model', () => {
  it('loads with a fixed small context and leaves the main model alone', async () => {
    enable();
    await native().ensureLoaded('main');
    const res = await lease();
    expect(res).toMatchObject({ modelId: 'small', baseUrl: 'http://helper', contextLength: 8192 });
    expect(helperOptions).toMatchObject([{ contextLength: 8192, gpuLayers: -1, useMmproj: false, extraArgs: [] }]);
    expect(events).toEqual(['main:load:main', 'helper:load:small']);
    expect(helper.status()).toMatchObject({ state: 'loaded', busy: true, reason: null });
    res.release();
    expect(helper.status().busy).toBe(false);
  });

  it('counts what the main model uses of a dedicated GPU', async () => {
    enable();
    useGpu({ vendor: 'nvidia', vramMiB: 8192 }, 'cuda');
    availableMiB(2048);
    await native().load('main', { contextLength: 8192 });
    expect(await refusal()).toMatch(/Not enough free memory for the helper model small.*needs about 3\.5 GB/);
    await native().unload();
    await lease();
  });

  it('counts mapped weights of a main model on the CPU, which the system calls available', async () => {
    enable();
    useGpu({ vendor: 'none' }, 'cpu');
    availableMiB(10 * 1024);
    await native().load('main', { contextLength: 8192 });
    expect(await refusal()).toMatch(/Not enough free memory/);
  });

  it('uses one pool when the GPU shares the RAM', async () => {
    enable();
    useGpu({ vendor: 'amd', integrated: true, vramMiB: 1024, sharedMiB: 14336 }, 'vulkan');
    availableMiB(9 * 1024);
    await native().load('main', { contextLength: 8192 });
    // Needs 3.25 GB plus the 0.75 GB reserve; the GPU's own 1 GB already belongs to the main model
    availableMiB(3.9 * 1024);
    expect(await refusal()).toMatch(/Not enough free memory/);
    availableMiB(4.1 * 1024);
    (await lease()).release();
    await helper.unload();
    // Enough RAM, but the main model leaves too little of what the GPU may use
    useGpu({ vendor: 'amd', integrated: true, vramMiB: 1024, sharedMiB: 8192 }, 'vulkan');
    availableMiB(9 * 1024);
    expect(await refusal()).toMatch(/Not enough free memory/);
  });

  it('refuses when the free memory cannot be read', async () => {
    enable();
    native().readAvailableRam = async () => undefined;
    expect(await refusal()).toMatch(/cannot be read/);
  });
});

describe('sharing and unloading', () => {
  it('shares one load between callers', async () => {
    enable();
    const [a, b] = await Promise.all([lease(), lease()]);
    expect(events).toEqual(['helper:load:small']);
    a.release();
    a.release();
    expect(helper.status().busy).toBe(true);
    expect(await helper.unload()).toBe(false);
    b.release();
    expect(await helper.unload()).toBe(true);
  });

  it('unloads after 10 idle minutes, never during a request', async () => {
    enable();
    vi.useFakeTimers();
    const res = await lease();
    await vi.advanceTimersByTimeAsync(HELPER_IDLE_MS * 2);
    expect(helper.status().state).toBe('loaded');
    res.release();
    await vi.advanceTimersByTimeAsync(HELPER_IDLE_MS - 1);
    expect(helper.status().state).toBe('loaded');
    await vi.advanceTimersByTimeAsync(1);
    expect(helper.status().state).toBe('idle');
    // A load during a stop waits for it instead of blocking it
    (await lease()).release();
    void helper.unload();
    (await lease()).release();
    expect(helper.status().state).toBe('loaded');
  });
});

describe('the main model comes first', () => {
  it('evicts an idle helper before planning the main load, and keeps it when nothing loads', async () => {
    enable();
    await native().ensureLoaded('main');
    (await lease()).release();
    await native().ensureLoaded('main');
    expect(helper.status().state).toBe('loaded');

    events = [];
    native().readAvailableRam = async () => {
      events.push('read memory');
      return 16 * GIB;
    };
    await native().ensureLoaded('other');
    expect(events[0]).toBe('helper:unload');
    expect(events.slice(1)).toContain('read memory');
    expect(events.at(-1)).toBe('main:load:other');
    // Available again once the main model is in
    await lease();
  });

  it('refuses the helper while the main model loads, also after a failed load', async () => {
    enable();
    let reason = '';
    native().server.load = async () => {
      reason = await refusal();
      throw new Error('broken model');
    };
    await expect(native().ensureLoaded('main')).rejects.toThrow('broken model');
    expect(reason).toMatch(/main model is loading/);
    await lease();
  });

  it('waits for a busy helper, then stops it', async () => {
    enable();
    vi.useFakeTimers();
    const first = await lease();
    const loadA = native().ensureLoaded('main');
    await vi.advanceTimersByTimeAsync(HELPER_BUSY_WAIT_MS / 2);
    expect(events).toEqual(['helper:load:small']);
    first.release();
    await loadA;
    expect(events).toEqual(['helper:load:small', 'helper:unload', 'main:load:main']);

    const stuck = await lease();
    const loadB = native().ensureLoaded('other');
    await vi.advanceTimersByTimeAsync(HELPER_BUSY_WAIT_MS);
    await loadB;
    expect(events.slice(-3)).toEqual(['helper:unload', 'main:unload', 'main:load:other']);
    // The stopped request's release doesn't end a newer one
    await lease();
    stuck.release();
    expect(helper.status().busy).toBe(true);
  });

  it('cancels a helper load in progress', async () => {
    enable();
    let open!: () => void;
    gate = new Promise((resolve) => (open = resolve));
    const waiting = helper.ensureLoaded();
    await vi.waitFor(() => expect(events).toContain('helper:load:small'));
    const main = native().ensureLoaded('main');
    await vi.waitFor(() => expect(events).toContain('helper:unload'));
    open();
    await main;
    expect(await waiting).toMatchObject({ available: false });
    expect(events).toEqual(['helper:load:small', 'helper:unload', 'main:load:main']);
  });
});

describe('failures', () => {
  it('reports not available when the helper cannot load, after one attempt', async () => {
    enable();
    let attempts = 0;
    helper.server.load = async () => {
      attempts++;
      throw new Error('out of memory');
    };
    expect(await refusal()).toMatch(/could not be loaded: out of memory/);
    expect(attempts).toBe(1);
    expect(helper.status()).toMatchObject({ state: 'idle', reason: expect.stringMatching(/out of memory/) });
    native().listModels = async () => {
      throw new Error('disk error');
    };
    expect(await refusal()).toMatch(/disk error/);
  });

  it('gives up a load that hangs', async () => {
    enable();
    vi.useFakeTimers();
    let open!: () => void;
    gate = new Promise((resolve) => (open = resolve));
    const waiting = refusal();
    await vi.advanceTimersByTimeAsync(HELPER_LOAD_LIMIT_MS);
    open();
    expect(await waiting).toMatch(/too long/);
    expect(helper.status().state).toBe('idle');
  });
});

// The fake llama-server is a script with a shebang line
describe.skipIf(process.platform === 'win32')('with a real process', () => {
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  async function realHelper(listenDelayMs: number) {
    const pidFile = path.join(home, 'pid');
    const serverPath = path.join(home, 'llama-server');
    await fs.writeFile(
      serverPath,
      `#!${process.execPath}
const port = Number(process.argv[process.argv.indexOf('--port') + 1]);
require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
setTimeout(() => require('node:http').createServer((q, r) => r.end('{"n_ctx":8192}')).listen(port, '127.0.0.1'), ${listenDelayMs});
`,
      { mode: 0o755 }
    );
    native().activeEngine = async () => ({ variant: 'cuda', tag: 'b1', serverPath, installedAt: 0 });
    helper = new NativeHelperService(daemon.db, native());
    enable();
    return async () => Number(await fs.readFile(pidFile, 'utf8').catch(() => '0'));
  }

  it('close kills the process and ends the service', async () => {
    const pid = await realHelper(0);
    const res = await lease();
    expect((await fetch(res.baseUrl)).ok).toBe(true);
    const running = await pid();
    expect(alive(running)).toBe(true);
    await native().close();
    await vi.waitFor(() => expect(alive(running)).toBe(false));
    expect(await refusal()).toMatch(/closing/);
  });

  it('close during a load leaves no process behind', async () => {
    const pid = await realHelper(60_000);
    const waiting = helper.ensureLoaded();
    await vi.waitFor(async () => expect(await pid()).toBeGreaterThan(0), 10_000);
    await helper.close();
    expect(await waiting).toMatchObject({ available: false });
    const started = await pid();
    await vi.waitFor(() => expect(alive(started)).toBe(false));
  });
});
