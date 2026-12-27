import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  downloadHfGguf,
  downloadToFile,
  EMBEDDING_MODEL,
  installEngine,
  installWhisperEngine,
  listHfGgufFiles,
  parseSha256,
  supportedVariants,
  WHISPER_MODEL_CATALOG,
  whisperSupportedVariants,
} from '@local-code/core';

let home: string;
beforeEach(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'agenticdeck-dl-'));
  vi.stubEnv('LOCAL_CODE_HOME', home);
});
afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await fs.rm(home, { recursive: true, force: true });
});

const sha = (s: string) => crypto.createHash('sha256').update(s).digest('hex');
const body = 'tampered archive';
const arch = process.arch === 'arm64' ? 'arm64' : 'x64';

/** Every file in the folder, so a test can say that nothing was left. */
const files = async () => (await fs.readdir(home, { recursive: true, withFileTypes: true })).filter((e) => e.isFile()).map((e) => e.name);

/** The release list for one call, then `body` for every download. */
function stubReleases(tag: string, names: string[], digest: string | null) {
  vi.stubGlobal('fetch', async (url: string) =>
    String(url).includes('api.github.com')
      ? Response.json([{ tag_name: tag, assets: names.map((name) => ({ name, browser_download_url: `https://example.test/${name}`, size: body.length, digest })) }])
      : new Response(body)
  );
}

describe('download checksums', () => {
  it('reads GitHub digests and plain hashes', () => {
    expect(parseSha256(`sha256:${sha('a')}`)).toBe(sha('a'));
    expect(parseSha256(sha('a').toUpperCase())).toBe(sha('a'));
    for (const bad of [null, undefined, '', 'sha512:abc', 'sha256:123']) expect(parseSha256(bad)).toBeNull();
  });

  it('keeps a matching file and deletes one that differs', async () => {
    vi.stubGlobal('fetch', async () => new Response(body));
    const dest = path.join(home, 'file.bin');
    await downloadToFile('https://example.test/x', dest, { sha256: sha(body) });
    expect(await fs.readFile(dest, 'utf8')).toBe(body);
    await fs.rm(dest);
    await expect(downloadToFile('https://example.test/x', dest, { sha256: sha('other') })).rejects.toThrow(/checksum of file\.bin/);
    expect(await files()).toEqual([]);
  });

  const llamaAsset = `llama-b1-bin-${process.platform === 'win32' ? `win-cpu-${arch}.zip` : process.platform === 'darwin' ? `macos-${arch}.tar.gz` : `ubuntu-${arch}.tar.gz`}`;
  const llamaVariant = process.platform === 'darwin' ? supportedVariants()[0]! : 'cpu';

  it.each([
    ['with the wrong checksum', `sha256:${sha('original')}`, /doesn't match/],
    ['without a published checksum', null, /No published SHA-256/],
  ])('does not install llama.cpp %s', async (_name, digest, message) => {
    stubReleases('b1', [llamaAsset], digest);
    await expect(installEngine(llamaVariant)).rejects.toThrow(message);
    expect(await files()).toEqual([]);
  });

  it.skipIf(!whisperSupportedVariants().includes('cpu'))('does not install whisper.cpp with the wrong checksum', async () => {
    const names = ['whisper-bin-x64.zip', 'whisper-bin-win-cpu-arm64.zip', 'whisper-bin-ubuntu-x64.tar.gz', 'whisper-bin-ubuntu-arm64.tar.gz'];
    stubReleases('b1', names, `sha256:${sha('original')}`);
    await expect(installWhisperEngine('cpu')).rejects.toThrow(/doesn't match/);
    expect(await files()).toEqual([]);
  });

  it('checks every part of a Hugging Face model against its listed hash', async () => {
    const parts = ['m-00001-of-00002.gguf', 'm-00002-of-00002.gguf'];
    vi.stubGlobal('fetch', async (url: string) =>
      String(url).includes('/api/models/')
        ? Response.json(parts.map((p, i) => ({ type: 'file', path: p, lfs: { size: body.length, oid: i === 0 ? sha(body) : sha('original') } })))
        : new Response(body)
    );
    const [file] = await listHfGgufFiles('owner/repo');
    expect(Object.keys(file!.sha256!)).toEqual(parts);
    await expect(downloadHfGguf('owner/repo', file!)).rejects.toThrow(/m-00002/);
  });

  it('has a fixed hash for every built-in model', () => {
    for (const m of [...WHISPER_MODEL_CATALOG, EMBEDDING_MODEL]) expect(parseSha256(m.sha256)).toBe(m.sha256);
  });
});
