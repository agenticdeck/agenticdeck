/**
 * Links in a chat are written by models, so they can point anywhere. Only web and mail links go to the
 * system: `file:` or an app's own scheme could start a program.
 */
export function isSafeExternalUrl(target: string): boolean {
  try {
    return ['http:', 'https:', 'mailto:'].includes(new URL(target).protocol);
  } catch {
    return false;
  }
}

/** Compares whole origins: `http://127.0.0.1:4111@evil.example` only starts like the app's address. */
export function isAppUrl(target: string, appUrl: string): boolean {
  try {
    return new URL(target).origin === new URL(appUrl).origin;
  } catch {
    return false;
  }
}

/** A page served by this computer (dev server preview), which may open in an app window. */
export function isLocalPage(target: string): boolean {
  try {
    const u = new URL(target);
    return u.protocol === 'http:' && !u.username && !u.password && ['127.0.0.1', 'localhost'].includes(u.hostname);
  } catch {
    return false;
  }
}

/**
 * Only absolute local paths may be passed to `shell.showItemInFolder` (which reveals a file in the
 * system file manager without running it). UNC network paths (`\\host\share`, `//host/share`) are
 * refused so a model-written link cannot trigger SMB connections.
 */
export function isSafeRevealPath(filePath: string): boolean {
  if (!filePath || filePath.includes('\0')) return false;
  if (filePath.startsWith('//') || filePath.startsWith('\\\\')) return false;
  return filePath.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(filePath);
}
