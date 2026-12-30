import fs from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildEmbeddingArgs,
  buildServerArgs,
  CACHE_REUSE_FLAG,
  controlsCacheReuse,
  controlsSlotSave,
  DEFAULT_CACHE_REUSE_MIN,
  engineSupportsCacheReuse,
  engineSupportsSlots,
  engineSupportsSlotSave,
  getKvSlotsDir,
  parseServerFlags,
  pruneSlotCache,
  removeSessionSlots,
  restoreSlot,
  saveSlot,
  SLOT_SAVE_PATH_FLAG,
  slotCacheMaxBytes,
  slotFilenameFor,
  SLOTS_FLAG,
  touchSlotFile,
} from '../src/index.js';

const GIB = 1024 ** 3;
const model = { id: 'm', name: 'M', path: '/m.gguf', sizeBytes: 4 * GIB, root: '/' };
const baseOpts = {
  contextLength: 16384,
  gpuLayers: -1,
  flashAttention: 'auto' as const,
  useMmproj: true,
  extraArgs: [] as string[],
};

const tempDirs: string[] = [];
const servers: http.Server[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lc-slot-cache-test-'));
  tempDirs.push(dir);
  return dir;
}

async function startServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
): Promise<string> {
  const server = http.createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as AddressInfo;
  return `http://127.0.0.1:${addr.port}`;
}

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (srv) =>
        new Promise<void>((resolve) => {
          srv.close(() => resolve());
        }),
    ),
  );
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe('slot cache flags and buildServerArgs', () => {
  it('exports expected constants and detects engine flags', () => {
    expect(SLOT_SAVE_PATH_FLAG).toBe('--slot-save-path');
    expect(SLOTS_FLAG).toBe('--slots');
    expect(CACHE_REUSE_FLAG).toBe('--cache-reuse');
    expect(DEFAULT_CACHE_REUSE_MIN).toBe(256);

    const flags = parseServerFlags(
      [
        '--slot-save-path PATH   path to save slot kv cache',
        '--slots                 expose slots monitoring endpoint',
        '--cache-reuse N         min chunk size to attempt reusing from the cache',
      ].join('\n'),
    );
    expect(engineSupportsSlotSave(flags)).toBe(true);
    expect(engineSupportsSlots(flags)).toBe(true);
    expect(engineSupportsCacheReuse(flags)).toBe(true);

    const empty = parseServerFlags('--unrelated-flag   text\n');
    expect(engineSupportsSlotSave(empty)).toBe(false);
    expect(engineSupportsSlots(empty)).toBe(false);
    expect(engineSupportsCacheReuse(empty)).toBe(false);
  });

  it('detects extraArgs overrides for --slot-save-path and --cache-reuse', () => {
    expect(controlsSlotSave(['--slot-save-path', '/custom'])).toBe(true);
    expect(controlsSlotSave(['--slot-save-path=/custom'])).toBe(true);
    expect(controlsSlotSave(['--slots'])).toBe(false);

    expect(controlsCacheReuse(['--cache-reuse', '512'])).toBe(true);
    expect(controlsCacheReuse(['--cache-reuse=128'])).toBe(true);
    expect(controlsCacheReuse(['--top-k', '40'])).toBe(false);
  });

  it('passes slot flags in buildServerArgs and respects extraArgs overrides', () => {
    const args = buildServerArgs(model, 8080, {
      ...baseOpts,
      slotSavePath: '/tmp/slots',
      enableSlotsEndpoint: true,
      cacheReuse: 256,
    });
    expect(args).toContain('--slot-save-path');
    expect(args[args.indexOf('--slot-save-path') + 1]).toBe('/tmp/slots');
    expect(args).toContain('--slots');
    expect(args).toContain('--cache-reuse');
    expect(args[args.indexOf('--cache-reuse') + 1]).toBe('256');

    const overridden = buildServerArgs(model, 8080, {
      ...baseOpts,
      slotSavePath: '/tmp/slots',
      enableSlotsEndpoint: true,
      cacheReuse: 256,
      extraArgs: ['--slot-save-path', '/user-slots', '--cache-reuse=512'],
    });
    expect(overridden.filter((a) => a === '--slot-save-path')).toHaveLength(1);
    expect(overridden[overridden.indexOf('--slot-save-path') + 1]).toBe('/user-slots');
    expect(overridden).not.toContain('--cache-reuse');
    expect(overridden).toContain('--cache-reuse=512');
    expect(overridden).toContain('--slots');

    const zeroReuse = buildServerArgs(model, 8080, { ...baseOpts, cacheReuse: 0 });
    expect(zeroReuse).not.toContain('--cache-reuse');
  });

  it('leaves buildEmbeddingArgs untouched', () => {
    const embArgs = buildEmbeddingArgs(model, 8080, {
      ...baseOpts,
      slotSavePath: '/tmp/slots',
      enableSlotsEndpoint: true,
      cacheReuse: 256,
    });
    expect(embArgs).not.toContain('--slot-save-path');
    expect(embArgs).not.toContain('--slots');
    expect(embArgs).not.toContain('--cache-reuse');
    expect(embArgs).toContain('--embedding');
  });
});

describe('slot cache storage and naming', () => {
  it('computes getKvSlotsDir under LOCAL_CODE_HOME and caps by RAM', () => {
    const prev = process.env.LOCAL_CODE_HOME;
    try {
      process.env.LOCAL_CODE_HOME = path.join(os.tmpdir(), 'lc-home-test');
      expect(getKvSlotsDir()).toBe(path.join(path.resolve(process.env.LOCAL_CODE_HOME), 'kv-slots'));
    } finally {
      if (prev === undefined) delete process.env.LOCAL_CODE_HOME;
      else process.env.LOCAL_CODE_HOME = prev;
    }

    expect(slotCacheMaxBytes(16 * GIB)).toBe(2 * GIB);
    expect(slotCacheMaxBytes(15 * GIB)).toBe(2 * GIB);
    expect(slotCacheMaxBytes(16 * GIB + 1)).toBe(4 * GIB);
    expect(slotCacheMaxBytes(32 * GIB)).toBe(4 * GIB);
  });

  it('generates deterministic, flat, collision-resistant filenames', () => {
    const base = {
      sessionId: '../chat/with:weird chars',
      modelId: 'qwen3.5-4b',
      kvQuant: 'q8_0' as const,
      contextLength: 16384,
      engineTag: 'b5000',
    };
    const a = slotFilenameFor(base);
    const b = slotFilenameFor(base);
    expect(a).toBe(b);
    expect(a).toMatch(/^[a-zA-Z0-9_-]+-[0-9a-f]{16}\.bin$/);
    expect(a).not.toContain('..');
    expect(a).not.toContain('/');
    expect(a).not.toContain('\\');

    // Different model, kvQuant, contextLength, or engineTag produce different filenames
    expect(slotFilenameFor({ ...base, modelId: 'qwen3.5-9b' })).not.toBe(a);
    expect(slotFilenameFor({ ...base, kvQuant: 'f16' })).not.toBe(a);
    expect(slotFilenameFor({ ...base, contextLength: 32768 })).not.toBe(a);
    expect(slotFilenameFor({ ...base, engineTag: 'b5001' })).not.toBe(a);

    // Raw sessionId differences that sanitize to the same prefix still produce unique hashes
    const s1 = slotFilenameFor({ ...base, sessionId: 'a/b' });
    const s2 = slotFilenameFor({ ...base, sessionId: 'a_b' });
    expect(s1).not.toBe(s2);
  });
});

describe('slot cache disk management', () => {
  it('prunes least-recently-used .bin files while protecting keepFilename', async () => {
    const dir = await makeTempDir();
    const mk = async (name: string, size: number, mtimeSec: number) => {
      const full = path.join(dir, name);
      await fs.writeFile(full, Buffer.alloc(size));
      await fs.utimes(full, new Date(mtimeSec * 1000), new Date(mtimeSec * 1000));
    };

    await mk('oldest-keep.bin', 100, 1000);
    await mk('old-drop.bin', 100, 2000);
    await mk('mid-drop.bin', 100, 3000);
    await mk('newest.bin', 100, 4000);
    await mk('notes.txt', 500, 500); // non-.bin files are ignored

    const result = await pruneSlotCache(dir, 200, 'oldest-keep.bin');
    expect(result).toEqual({ removed: 2, totalBytes: 200 });

    const remaining = (await fs.readdir(dir)).sort();
    expect(remaining).toEqual(['newest.bin', 'notes.txt', 'oldest-keep.bin']);
  });

  it('safely ignores missing directories in pruneSlotCache and removeSessionSlots', async () => {
    const missing = path.join(os.tmpdir(), `lc-nonexistent-${Date.now()}-${Math.random()}`);
    expect(await pruneSlotCache(missing, 1024)).toEqual({ removed: 0, totalBytes: 0 });
    expect(await removeSessionSlots(missing, 'sess')).toBe(0);
    await expect(touchSlotFile(missing, 'a.bin')).resolves.toBeUndefined();
  });

  it('removes only matching session slots and touches mtime', async () => {
    const dir = await makeTempDir();
    const targetA = slotFilenameFor({
      sessionId: 'sess',
      modelId: 'm1',
      kvQuant: 'q8_0',
      contextLength: 8192,
      engineTag: 'b1',
    });
    const targetB = slotFilenameFor({
      sessionId: 'sess',
      modelId: 'm2',
      kvQuant: 'f16',
      contextLength: 16384,
      engineTag: 'b2',
    });
    const other = slotFilenameFor({
      sessionId: 'sess-other',
      modelId: 'm1',
      kvQuant: 'q8_0',
      contextLength: 8192,
      engineTag: 'b1',
    });

    await fs.writeFile(path.join(dir, targetA), 'a');
    await fs.writeFile(path.join(dir, targetB), 'b');
    await fs.writeFile(path.join(dir, other), 'c');

    const oldDate = new Date(1000 * 1000);
    await fs.utimes(path.join(dir, targetA), oldDate, oldDate);
    await touchSlotFile(dir, targetA);
    const stat = await fs.stat(path.join(dir, targetA));
    expect(stat.mtimeMs).toBeGreaterThan(oldDate.getTime());

    expect(await removeSessionSlots(dir, 'sess')).toBe(2);
    expect(await fs.readdir(dir)).toEqual([other]);
  });
});

describe('slot cache HTTP helpers', () => {
  it('sends POST /slots/0?action=save|restore with JSON filename', async () => {
    const received: Array<{ url: string; method: string; body: string }> = [];
    const baseUrl = await startServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        received.push({
          url: req.url ?? '',
          method: req.method ?? '',
          body: Buffer.concat(chunks).toString('utf8'),
        });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      });
    });

    expect(await saveSlot(baseUrl, 'chat-0123456789abcdef.bin')).toEqual({ ok: true });
    expect(await restoreSlot(`${baseUrl}/`, 'chat-0123456789abcdef.bin')).toEqual({ ok: true });

    expect(received).toEqual([
      { url: '/slots/0?action=save', method: 'POST', body: '{"filename":"chat-0123456789abcdef.bin"}' },
      { url: '/slots/0?action=restore', method: 'POST', body: '{"filename":"chat-0123456789abcdef.bin"}' },
    ]);
  });

  it('treats HTTP 404 and 501 as unsupported', async () => {
    let status = 404;
    const baseUrl = await startServer((_req, res) => {
      res.writeHead(status);
      res.end('nope');
    });

    expect(await saveSlot(baseUrl, 'a.bin')).toEqual({ ok: false, unsupported: true });
    status = 501;
    expect(await restoreSlot(baseUrl, 'a.bin')).toEqual({ ok: false, unsupported: true });
  });

  it('returns error without throwing on HTTP 500, timeout, or network failure', async () => {
    const errUrl = await startServer((_req, res) => {
      res.writeHead(500);
      res.end('disk full');
    });
    const res500 = await saveSlot(errUrl, 'a.bin');
    expect(res500.ok).toBe(false);
    expect(res500.unsupported).toBeUndefined();
    expect(res500.error).toContain('disk full');

    const slowUrl = await startServer((_req, _res) => {
      // intentionally hang
    });
    const timedOut = await restoreSlot(slowUrl, 'a.bin', { timeoutMs: 50 });
    expect(timedOut.ok).toBe(false);
    expect(timedOut.error).toBeTruthy();

    const closed = await startServer((_req, res) => res.end());
    await new Promise<void>((resolve) => servers.pop()!.close(() => resolve()));
    const netErr = await saveSlot(closed, 'a.bin', { timeoutMs: 500 });
    expect(netErr.ok).toBe(false);
    expect(netErr.error).toBeTruthy();
  });
});
