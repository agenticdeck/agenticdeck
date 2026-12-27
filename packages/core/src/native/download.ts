import crypto from 'node:crypto';
import { createWriteStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

export interface DownloadProgress {
  received: number;
  total: number | null;
}

/** The hash in a `sha256:<hex>` digest (GitHub release assets) or a bare hex hash; null for anything else. */
export function parseSha256(digest: string | null | undefined): string | null {
  return /^(?:sha256:)?([0-9a-f]{64})$/i.exec(digest?.trim() ?? '')?.[1].toLowerCase() ?? null;
}

/** The published hash of a program about to be run. Without one it isn't installed. */
export function requireSha256(digest: string | null | undefined, name: string): string {
  const hash = parseSha256(digest);
  if (!hash) throw new Error(`No published SHA-256 checksum was found for ${name}, so it was not installed.`);
  return hash;
}

export function assertSha256(actual: string, expected: string, name: string): void {
  if (actual.toLowerCase() !== expected.toLowerCase()) {
    throw new Error(`The checksum of ${name} doesn't match the published one, so the download was deleted. Try again later.`);
  }
}

/**
 * Streams a URL to disk via `<dest>.part`, renaming on success, reporting progress
 * (throttled) and honoring an AbortSignal. Never buffers the whole file in memory.
 * With `sha256`, a file with another hash is deleted and never gets its final name.
 */
export async function downloadToFile(
  url: string,
  dest: string,
  options: {
    onProgress?: (p: DownloadProgress) => void;
    signal?: AbortSignal;
    headers?: Record<string, string>;
    sha256?: string;
  } = {}
): Promise<void> {
  const res = await fetch(url, { headers: { 'User-Agent': 'AgenticDeck', ...options.headers }, signal: options.signal, redirect: 'follow' });
  if (!res.ok || !res.body) throw new Error(`Download failed (HTTP ${res.status}): ${url}`);
  const total = Number(res.headers.get('content-length')) || null;
  await fs.mkdir(path.dirname(dest), { recursive: true });
  const part = `${dest}.part`;
  const hash = options.sha256 ? crypto.createHash('sha256') : null;
  let received = 0;
  let lastReport = 0;
  const counter = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      received += chunk.length;
      hash?.update(chunk);
      const now = Date.now();
      if (now - lastReport > 250) {
        lastReport = now;
        options.onProgress?.({ received, total });
      }
      cb(null, chunk);
    },
  });
  try {
    await pipeline(
      Readable.fromWeb(res.body as import('node:stream/web').ReadableStream),
      counter,
      createWriteStream(part),
      { signal: options.signal }
    );
  } catch (err) {
    await fs.rm(part, { force: true }).catch(() => {});
    throw err;
  }
  if (total !== null && received !== total) {
    await fs.rm(part, { force: true }).catch(() => {});
    throw new Error(`Download incomplete (${received} of ${total} bytes): ${url}`);
  }
  if (hash && options.sha256) {
    try {
      assertSha256(hash.digest('hex'), options.sha256, path.basename(dest));
    } catch (err) {
      await fs.rm(part, { force: true }).catch(() => {});
      throw err;
    }
  }
  await fs.rename(part, dest);
  options.onProgress?.({ received, total });
}
