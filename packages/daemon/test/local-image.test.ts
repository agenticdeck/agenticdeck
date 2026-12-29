import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CredentialStore } from '@local-code/core';
import { startDaemon, type RunningDaemon } from '@local-code/daemon';
import { isAbsoluteLocalPath, matchesImageMagic, readLocalImage } from '../src/server/local-image';

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
const JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
const GIF_BYTES = Buffer.from('GIF89a\x01\x00\x01\x00', 'binary');
const WEBP_BYTES = Buffer.from('RIFF\x24\x00\x00\x00WEBPVP8 ', 'binary');
const BMP_BYTES = Buffer.from('BM\x00\x00\x00\x00', 'binary');
const AVIF_BYTES = Buffer.from('\x00\x00\x00\x1cftypavif', 'binary');

let dir: string;
let daemon: RunningDaemon;

beforeAll(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agenticdeck-local-img-'));
  await fs.writeFile(path.join(dir, 'shot.png'), PNG_BYTES);
  await fs.writeFile(path.join(dir, 'photo.jpg'), JPEG_BYTES);
  await fs.writeFile(path.join(dir, 'fake.png'), 'not actually a png secret=123');
  await fs.writeFile(path.join(dir, 'secret.txt'), 'token=abc');
  await fs.writeFile(path.join(dir, 'vector.svg'), '<svg xmlns="http://www.w3.org/2000/svg"></svg>');
  await fs.mkdir(path.join(dir, 'folder.png'));

  daemon = await startDaemon({
    port: 0,
    dbPath: ':memory:',
    credentials: new CredentialStore(dir),
  });
});

afterAll(async () => {
  await daemon.close();
  await fs.rm(dir, { recursive: true, force: true });
});

function rawGet(port: number, urlPath: string, headers: Record<string, string> = {}): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: urlPath, method: 'GET', headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.end();
  });
}

describe('local image preview helpers', () => {
  it('accepts absolute local paths and rejects UNC, relative, or NUL paths', () => {
    expect(isAbsoluteLocalPath('/home/deck/shots/a.png')).toBe(true);
    expect(isAbsoluteLocalPath('C:\\Users\\me\\a.png')).toBe(true);
    expect(isAbsoluteLocalPath('C:/Users/me/a.png')).toBe(true);
    for (const bad of ['', 'relative/a.png', '//host/share/a.png', '\\\\host\\share\\a.png', '/tmp/a\0.png']) {
      expect(isAbsoluteLocalPath(bad), bad).toBe(false);
    }
  });

  it('verifies magic headers for each supported raster format', () => {
    expect(matchesImageMagic(PNG_BYTES, 'image/png')).toBe(true);
    expect(matchesImageMagic(JPEG_BYTES, 'image/jpeg')).toBe(true);
    expect(matchesImageMagic(GIF_BYTES, 'image/gif')).toBe(true);
    expect(matchesImageMagic(WEBP_BYTES, 'image/webp')).toBe(true);
    expect(matchesImageMagic(BMP_BYTES, 'image/bmp')).toBe(true);
    expect(matchesImageMagic(AVIF_BYTES, 'image/avif')).toBe(true);
    expect(matchesImageMagic(Buffer.from('plain text'), 'image/png')).toBe(false);
    expect(matchesImageMagic(JPEG_BYTES, 'image/png')).toBe(false);
  });

  it('enforces the byte size cap', async () => {
    const res = await readLocalImage(path.join(dir, 'shot.png'), 4);
    expect(res).toEqual({ ok: false, status: 413, error: 'Image file is too large to preview.' });
  });
});

describe('GET /api/local-image', () => {
  it('serves a real raster image with nosniff and no-store headers', async () => {
    const target = path.join(dir, 'shot.png');
    const res = await fetch(`${daemon.url}/api/local-image?path=${encodeURIComponent(target)}`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('image/png');
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(Buffer.from(await res.arrayBuffer())).toEqual(PNG_BYTES);
  });

  it('refuses non-image files, SVGs, fake-extension text files, directories, and missing files', async () => {
    const txt = await fetch(`${daemon.url}/api/local-image?path=${encodeURIComponent(path.join(dir, 'secret.txt'))}`);
    expect(txt.status).toBe(415);

    const svg = await fetch(`${daemon.url}/api/local-image?path=${encodeURIComponent(path.join(dir, 'vector.svg'))}`);
    expect(svg.status).toBe(415);

    const fake = await fetch(`${daemon.url}/api/local-image?path=${encodeURIComponent(path.join(dir, 'fake.png'))}`);
    expect(fake.status).toBe(415);

    const folder = await fetch(`${daemon.url}/api/local-image?path=${encodeURIComponent(path.join(dir, 'folder.png'))}`);
    expect(folder.status).toBe(400);

    const missing = await fetch(`${daemon.url}/api/local-image?path=${encodeURIComponent(path.join(dir, 'nope.png'))}`);
    expect(missing.status).toBe(404);

    const unc = await fetch(`${daemon.url}/api/local-image?path=${encodeURIComponent('\\\\evil\\share\\a.png')}`);
    expect(unc.status).toBe(400);
  });

  it('blocks cross-site image requests via requestGuard', async () => {
    const target = `/api/local-image?path=${encodeURIComponent(path.join(dir, 'shot.png'))}`;
    const res = await rawGet(daemon.port, target, {
      Host: `127.0.0.1:${daemon.port}`,
      'Sec-Fetch-Site': 'cross-site',
    });
    expect(res.status).toBe(403);
  });
});
