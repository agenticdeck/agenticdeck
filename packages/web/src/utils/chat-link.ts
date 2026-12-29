import { defaultUrlTransform } from 'react-markdown';

/**
 * Classifies links written by models in chat markdown so local `file://` and workspace-relative
 * links never navigate/reload the app window, image links open in the in-app lightbox, and other
 * local files can be revealed in the file manager without executing them.
 */

const LOCAL_IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp|bmp|avif)$/i;

export type ChatLinkTarget =
  | { kind: 'external'; href: string }
  | { kind: 'local-image'; filePath: string; line?: string }
  | { kind: 'local-file'; filePath: string; line?: string }
  | { kind: 'blocked' };

/**
 * Custom `urlTransform` for `react-markdown`. Preserves `file:` URLs (which `defaultUrlTransform`
 * would otherwise replace with `""`, turning them into links that reload the current page) while
 * keeping all other protocol filtering intact.
 */
export function chatMarkdownUrlTransform(url: string): string {
  if (!url || url.includes('\0')) return '';
  if (/^file:/i.test(url)) return url;
  return defaultUrlTransform(url);
}

export function isLocalImagePath(filePath: string): boolean {
  return LOCAL_IMAGE_EXT_RE.test(filePath);
}

/** Builds the daemon endpoint URL for previewing a local raster image in-app. */
export function localImageApiUrl(filePath: string): string {
  return `/api/local-image?path=${encodeURIComponent(filePath)}`;
}

function safeDecodeUri(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/**
 * Resolves a relative path against a POSIX (`/…`) or Windows (`C:\…` / `C:/…`) workspace folder
 * without depending on Node's `path` module.
 */
function resolveAgainstWorkspace(workspacePath: string, relPath: string): string | null {
  if (!workspacePath || workspacePath.includes('\0') || relPath.includes('\0')) return null;
  const isWin = /^[a-zA-Z]:[\\/]/.test(workspacePath);
  const sep = isWin ? '\\' : '/';
  const cleanRel = relPath.replace(/\\/g, '/');

  let prefix: string;
  let baseParts: string[];
  if (isWin) {
    prefix = workspacePath.slice(0, 2) + '\\';
    baseParts = workspacePath.slice(2).split(/[\\/]+/).filter(Boolean);
  } else if (workspacePath.startsWith('/')) {
    prefix = '/';
    baseParts = workspacePath.split('/').filter(Boolean);
  } else {
    return null;
  }

  const stack = [...baseParts];
  for (const seg of cleanRel.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (stack.length > 0) stack.pop();
    } else {
      stack.push(seg);
    }
  }
  return prefix + stack.join(sep);
}

function splitHashAndQuery(raw: string): { pathPart: string; line?: string } {
  let pathPart = raw;
  let line: string | undefined;
  const hashIdx = pathPart.indexOf('#');
  if (hashIdx !== -1) {
    const frag = pathPart.slice(hashIdx + 1).trim();
    if (frag) line = frag;
    pathPart = pathPart.slice(0, hashIdx);
  }
  const queryIdx = pathPart.indexOf('?');
  if (queryIdx !== -1) {
    pathPart = pathPart.slice(0, queryIdx);
  }
  return { pathPart, line };
}

/**
 * Parses a `file://` URL, absolute local POSIX path, or workspace-relative path into a local
 * filesystem path. Rejects remote UNC / non-localhost hosts and NUL bytes.
 */
export function parseLocalFileUrl(
  href: string,
  workspacePath?: string | null
): { filePath: string; line?: string } | null {
  const trimmed = href.trim();
  if (!trimmed || trimmed.includes('\0')) return null;

  if (/^file:/i.test(trimmed)) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      return null;
    }
    if (parsed.protocol !== 'file:') return null;
    // Refuse remote hosts (`file://host/share`) so a link can't trigger SMB connections.
    if (parsed.hostname && parsed.hostname.toLowerCase() !== 'localhost') return null;
    const decoded = safeDecodeUri(parsed.pathname);
    if (!decoded || decoded.includes('\0')) return null;
    // Refuse double-slash UNC-like pathnames (`file:////host/share`).
    if (decoded.startsWith('//')) return null;
    const line = parsed.hash ? parsed.hash.slice(1).trim() || undefined : undefined;
    // Windows drive path encoded as `/C:/Users/...` -> `C:/Users/...`
    if (/^\/[a-zA-Z]:\//.test(decoded)) {
      return { filePath: decoded.slice(1), line };
    }
    if (!decoded.startsWith('/')) return null;
    return { filePath: decoded, line };
  }

  // Scheme-relative URLs (`//example.com/...`) or in-page anchors (`#...`) are not local files.
  if (trimmed.startsWith('//') || trimmed.startsWith('#')) return null;

  const { pathPart, line } = splitHashAndQuery(trimmed);
  if (!pathPart) return null;

  // Bare Windows drive path (`C:/...` or `C:\...`)
  if (/^[a-zA-Z]:[\\/]/.test(pathPart)) {
    const decoded = safeDecodeUri(pathPart);
    if (decoded.includes('\0')) return null;
    return { filePath: decoded, line };
  }

  // Any other scheme (`http:`, `javascript:`, `ms-msdt:`, etc.) is not a local file.
  const colon = pathPart.indexOf(':');
  const slash = pathPart.indexOf('/');
  if (colon !== -1 && (slash === -1 || colon < slash)) return null;

  const decoded = safeDecodeUri(pathPart);
  if (!decoded || decoded.includes('\0')) return null;

  // Bare absolute POSIX path (`/home/deck/foo.png`)
  if (decoded.startsWith('/')) {
    if (decoded.startsWith('//')) return null;
    return { filePath: decoded, line };
  }

  // Workspace-relative path (`tools/compare.gd`, `./shots/a.png`)
  if (!workspacePath) return null;
  const resolved = resolveAgainstWorkspace(workspacePath, decoded);
  if (!resolved) return null;
  return { filePath: resolved, line };
}

export function classifyChatLink(
  href: string | undefined,
  workspacePath?: string | null
): ChatLinkTarget {
  if (!href) return { kind: 'blocked' };
  const trimmed = href.trim();
  if (!trimmed || trimmed.includes('\0')) return { kind: 'blocked' };

  if (/^(https?|mailto):/i.test(trimmed)) {
    try {
      const u = new URL(trimmed);
      if (u.protocol === 'http:' || u.protocol === 'https:' || u.protocol === 'mailto:') {
        return { kind: 'external', href: trimmed };
      }
    } catch {
      return { kind: 'blocked' };
    }
  }

  const local = parseLocalFileUrl(trimmed, workspacePath);
  if (local) {
    return isLocalImagePath(local.filePath)
      ? { kind: 'local-image', filePath: local.filePath, line: local.line }
      : { kind: 'local-file', filePath: local.filePath, line: local.line };
  }

  return { kind: 'blocked' };
}
