#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';
import { copyLegalFiles } from './legal-files.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopDir = path.resolve(__dirname, '..');
const rootDir = path.resolve(desktopDir, '../..');
const webDistDir = path.join(rootDir, 'packages', 'web', 'dist');
const outDir = path.join(desktopDir, 'dist');
const buildResDir = path.join(desktopDir, 'build');

function generateIconPng(size = 256) {
  const W = size;
  const H = size;
  const raw = Buffer.alloc((W * 4 + 1) * H);

  function distToSeg(px, py, x1, y1, x2, y2) {
    const dx = x2 - x1;
    const dy = y2 - y1;
    const len2 = dx * dx + dy * dy;
    const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / len2));
    return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
  }

  function insideRoundedRect(x, y, rx, ry, rw, rh, r) {
    const cx = Math.max(rx + r, Math.min(rx + rw - r, x));
    const cy = Math.max(ry + r, Math.min(ry + rh - r, y));
    return Math.hypot(x - cx, y - cy) <= r;
  }

  const s = size / 256;
  for (let y = 0; y < H; y++) {
    const rowStart = y * (W * 4 + 1);
    raw[rowStart] = 0;
    for (let x = 0; x < W; x++) {
      const off = rowStart + 1 + x * 4;
      if (!insideRoundedRect(x, y, 4 * s, 4 * s, 248 * s, 248 * s, 46 * s)) {
        raw[off] = raw[off + 1] = raw[off + 2] = raw[off + 3] = 0;
        continue;
      }
      let r = 18;
      let g = 20;
      let b = 25;
      const a = 255;
      if (!insideRoundedRect(x, y, 12 * s, 12 * s, 232 * s, 232 * s, 40 * s)) {
        r = 42;
        g = 47;
        b = 58;
      }
      const d1 = distToSeg(x, y, 68 * s, 92 * s, 114 * s, 128 * s);
      const d2 = distToSeg(x, y, 114 * s, 128 * s, 68 * s, 164 * s);
      if (Math.min(d1, d2) <= 9.5 * s) {
        r = 230;
        g = 220;
        b = 200;
      }
      if (distToSeg(x, y, 128 * s, 164 * s, 188 * s, 164 * s) <= 9.5 * s) {
        r = 56;
        g = 184;
        b = 124;
      }
      raw[off] = r;
      raw[off + 1] = g;
      raw[off + 2] = b;
      raw[off + 3] = a;
    }
  }

  function crc32(buf) {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) {
      c ^= buf[i];
      for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
    }
    return (c ^ 0xffffffff) >>> 0;
  }

  function chunk(type, data) {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const t = Buffer.from(type, 'ascii');
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
    return Buffer.concat([len, t, data, crc]);
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(W, 0);
  ihdr.writeUInt32BE(H, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;

  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/**
 * Wraps a 256x256 PNG buffer into a standard Windows Vista+ ICO file.
 */
function wrapPngAsIco(pngBuf) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type: ICO
  header.writeUInt16LE(1, 4); // count: 1 image

  const entry = Buffer.alloc(16);
  entry[0] = 0; // 0 means 256px width
  entry[1] = 0; // 0 means 256px height
  entry[2] = 0; // palette colors
  entry[3] = 0; // reserved
  entry.writeUInt16LE(1, 4); // color planes
  entry.writeUInt16LE(32, 6); // bits per pixel
  entry.writeUInt32LE(pngBuf.length, 8); // image size
  entry.writeUInt32LE(22, 12); // offset (6 + 16)

  return Buffer.concat([header, entry, pngBuf]);
}

async function main() {
  if (!fs.existsSync(path.join(webDistDir, 'index.html'))) {
    throw new Error('packages/web/dist not found. Run `pnpm build` first.');
  }

  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });
  fs.mkdirSync(buildResDir, { recursive: true });

  // 1. Generate PNG + Windows ICO icons
  const png256 = generateIconPng(256);
  const ico = wrapPngAsIco(png256);
  fs.writeFileSync(path.join(buildResDir, 'icon.png'), png256);
  fs.writeFileSync(path.join(buildResDir, 'icon.ico'), ico);
  fs.writeFileSync(path.join(outDir, 'icon.png'), png256);

  // 2. Copy built React Web UI into dist/web
  fs.cpSync(webDistDir, path.join(outDir, 'web'), { recursive: true });

  // 3. License files shipped with every build
  copyLegalFiles(outDir);

  // 4. Bundle Electron main & preload into self-contained CJS files
  const bakedClientId = (process.env.LOCAL_CODE_GITHUB_CLIENT_ID || '').trim();
  const banner = bakedClientId
    ? `globalThis.__LOCAL_CODE_GITHUB_CLIENT_ID__ = ${JSON.stringify(bakedClientId)};`
    : '';

  await esbuild.build({
    entryPoints: [path.join(desktopDir, 'src', 'main.ts')],
    outfile: path.join(outDir, 'main.cjs'),
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    external: ['electron', 'node:sqlite', 'node:sea'],
    banner: banner ? { js: banner } : undefined,
    define: { 'process.env.NODE_ENV': '"production"' },
    logLevel: 'warning',
  });

  await esbuild.build({
    entryPoints: [path.join(desktopDir, 'src', 'preload.ts')],
    outfile: path.join(outDir, 'preload.cjs'),
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    external: ['electron'],
    logLevel: 'warning',
  });

  console.log('Prepared @local-code/desktop dist/ bundle and icons.');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
