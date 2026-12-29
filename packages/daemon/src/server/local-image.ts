import fs from 'node:fs';
import path from 'node:path';

/**
 * Serves local raster images clicked from chat links (e.g. `file:///…/shot.png`) so the UI can
 * preview them in-app without passing `file:` URLs to the OS. Non-image files and files whose
 * bytes don't match an image header are refused so this endpoint never leaks arbitrary files.
 */

export const MAX_LOCAL_IMAGE_BYTES = 25 * 1024 * 1024;

export const LOCAL_IMAGE_MIME_BY_EXT: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.avif': 'image/avif',
};

export type LocalImageResult =
  | { ok: true; data: Buffer; mimeType: string }
  | { ok: false; status: 400 | 404 | 413 | 415; error: string };

/** True for an absolute local path on POSIX (`/…`) or Windows (`C:\…` / `C:/…`), rejecting UNC and NULs. */
export function isAbsoluteLocalPath(rawPath: string): boolean {
  if (!rawPath || rawPath.includes('\0')) return false;
  // Reject UNC network paths (`\\host\share` or `//host/share`)
  if (rawPath.startsWith('//') || rawPath.startsWith('\\\\')) return false;
  return rawPath.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(rawPath);
}

/** Verifies the leading bytes match the expected raster image format. */
export function matchesImageMagic(buf: Buffer, mimeType: string): boolean {
  if (buf.length < 4) return false;
  switch (mimeType) {
    case 'image/png':
      return (
        buf.length >= 8 &&
        buf[0] === 0x89 &&
        buf[1] === 0x50 &&
        buf[2] === 0x4e &&
        buf[3] === 0x47 &&
        buf[4] === 0x0d &&
        buf[5] === 0x0a &&
        buf[6] === 0x1a &&
        buf[7] === 0x0a
      );
    case 'image/jpeg':
      return buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
    case 'image/gif':
      return (
        buf.length >= 6 &&
        (buf.subarray(0, 6).equals(Buffer.from('GIF87a')) ||
          buf.subarray(0, 6).equals(Buffer.from('GIF89a')))
      );
    case 'image/webp':
      return (
        buf.length >= 12 &&
        buf.subarray(0, 4).equals(Buffer.from('RIFF')) &&
        buf.subarray(8, 12).equals(Buffer.from('WEBP'))
      );
    case 'image/bmp':
      return buf[0] === 0x42 && buf[1] === 0x4d;
    case 'image/avif':
      return buf.length >= 12 && buf.subarray(4, 8).equals(Buffer.from('ftyp'));
    default:
      return false;
  }
}

export async function readLocalImage(
  rawPath: string,
  maxBytes = MAX_LOCAL_IMAGE_BYTES
): Promise<LocalImageResult> {
  if (!isAbsoluteLocalPath(rawPath)) {
    return { ok: false, status: 400, error: 'Image path must be an absolute local file path.' };
  }
  const ext = path.extname(rawPath).toLowerCase();
  const mimeType = LOCAL_IMAGE_MIME_BY_EXT[ext];
  if (!mimeType) {
    return { ok: false, status: 415, error: 'Only raster image files can be previewed.' };
  }
  let stat: fs.Stats;
  try {
    stat = await fs.promises.stat(rawPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return { ok: false, status: 404, error: 'Image file not found on disk.' };
    }
    return { ok: false, status: 400, error: 'Could not read image file.' };
  }
  if (!stat.isFile()) {
    return { ok: false, status: 400, error: 'Path is not a regular file.' };
  }
  if (stat.size > maxBytes) {
    return { ok: false, status: 413, error: 'Image file is too large to preview.' };
  }
  let data: Buffer;
  try {
    data = await fs.promises.readFile(rawPath);
  } catch {
    return { ok: false, status: 400, error: 'Could not read image file.' };
  }
  if (!matchesImageMagic(data, mimeType)) {
    return { ok: false, status: 415, error: 'File contents do not match an image format.' };
  }
  return { ok: true, data, mimeType };
}
