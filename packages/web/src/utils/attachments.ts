import type { MessageAttachment } from '../types';

const MAX_FILE_BYTES = 15 * 1024 * 1024; // 15 MB per file
const MAX_IMAGE_DIMENSION = 2048;
const DOWNSCALE_THRESHOLD_BYTES = 2.5 * 1024 * 1024;

const EXT_TO_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.pdf': 'application/pdf',
  '.json': 'application/json',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.log': 'text/plain',
  '.gd': 'text/plain',
  '.tscn': 'text/plain',
  '.tres': 'text/plain',
  '.py': 'text/x-python',
  '.ts': 'text/typescript',
  '.tsx': 'text/typescript',
  '.js': 'text/javascript',
  '.jsx': 'text/javascript',
  '.css': 'text/css',
  '.html': 'text/html',
  '.xml': 'application/xml',
  '.svg': 'image/svg+xml',
};

function inferMimeType(file: File): string {
  if (file.type) return file.type;
  const idx = file.name.lastIndexOf('.');
  if (idx >= 0) {
    const ext = file.name.slice(idx).toLowerCase();
    if (EXT_TO_MIME[ext]) return EXT_TO_MIME[ext];
  }
  return 'application/octet-stream';
}

function readAsDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ''));
    reader.onerror = () => reject(new Error('Failed to read file'));
    reader.readAsDataURL(blob);
  });
}

function stripDataUrlPrefix(dataUrl: string): string {
  const comma = dataUrl.indexOf(',');
  return comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl;
}

async function maybeCompressLargeImage(
  file: File,
  mimeType: string
): Promise<{ mimeType: string; data: string; size: number }> {
  const rawDataUrl = await readAsDataUrl(file);
  const rawBase64 = stripDataUrlPrefix(rawDataUrl);

  // Skip SVG/GIF (preserve animation/vector) or already-compact images
  if (
    mimeType === 'image/gif' ||
    mimeType === 'image/svg+xml' ||
    file.size <= DOWNSCALE_THRESHOLD_BYTES
  ) {
    return { mimeType, data: rawBase64, size: file.size };
  }

  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Image decode failed'));
      el.src = rawDataUrl;
    });

    const maxSide = Math.max(img.width, img.height);
    const scale = maxSide > MAX_IMAGE_DIMENSION ? MAX_IMAGE_DIMENSION / maxSide : 1;
    const width = Math.max(1, Math.round(img.width * scale));
    const height = Math.max(1, Math.round(img.height * scale));

    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) return { mimeType, data: rawBase64, size: file.size };

    ctx.drawImage(img, 0, 0, width, height);
    const outMime = mimeType === 'image/png' ? 'image/jpeg' : mimeType;
    const compressedUrl = canvas.toDataURL(outMime, 0.9);
    const compressedBase64 = stripDataUrlPrefix(compressedUrl);
    if (compressedBase64.length < rawBase64.length) {
      return {
        mimeType: outMime,
        data: compressedBase64,
        size: Math.round((compressedBase64.length * 3) / 4),
      };
    }
  } catch {
    // Fall back to original image bytes
  }
  return { mimeType, data: rawBase64, size: file.size };
}

export async function filesToAttachments(files: FileList | File[]): Promise<{
  attachments: MessageAttachment[];
  errors: string[];
}> {
  const list = Array.from(files);
  const attachments: MessageAttachment[] = [];
  const errors: string[] = [];

  for (const file of list) {
    if (file.size > MAX_FILE_BYTES) {
      errors.push(`${file.name} is too large (${formatFileSize(file.size)}; max 15 MB).`);
      continue;
    }

    const inferredMime = inferMimeType(file);
    const isImage =
      inferredMime.startsWith('image/') && inferredMime !== 'image/svg+xml';

    try {
      const id = `att_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
      const name =
        file.name ||
        (isImage ? `screenshot_${Date.now()}.${inferredMime.split('/')[1] || 'png'}` : 'attachment');

      if (isImage) {
        const processed = await maybeCompressLargeImage(file, inferredMime);
        attachments.push({
          id,
          name,
          mimeType: processed.mimeType,
          size: processed.size,
          kind: 'image',
          data: processed.data,
        });
      } else {
        const dataUrl = await readAsDataUrl(file);
        attachments.push({
          id,
          name,
          mimeType: inferredMime,
          size: file.size,
          kind: 'file',
          data: stripDataUrlPrefix(dataUrl),
        });
      }
    } catch (err) {
      errors.push(`Could not read ${file.name}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  return { attachments, errors };
}

export function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
