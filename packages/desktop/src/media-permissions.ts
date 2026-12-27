/**
 * Browser permissions for the app window. Electron grants every permission by default;
 * AgenticDeck only needs the microphone (voice input) and clipboard writes (copy buttons),
 * and only for its own origin. Everything else, and every other origin, is denied.
 */

/** Permissions the UI uses on its own origin. */
const ALLOWED = new Set(['media', 'clipboard-sanitized-write']);

function originOf(url: string | undefined): string | null {
  if (!url) return null;
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

export function isPermissionAllowed(
  permission: string,
  requestingUrl: string | undefined,
  appUrl: string,
  mediaTypes: string[] = []
): boolean {
  if (!ALLOWED.has(permission)) return false;
  const origin = originOf(requestingUrl);
  if (!origin || origin !== originOf(appUrl)) return false;
  // Microphone only: no camera, no screen capture
  if (permission === 'media' && mediaTypes.some((t) => t !== 'audio')) return false;
  return true;
}

interface PermissionSession {
  setPermissionRequestHandler(
    handler: (
      webContents: unknown,
      permission: string,
      callback: (granted: boolean) => void,
      details: { requestingUrl?: string; mediaTypes?: string[] }
    ) => void
  ): void;
  setPermissionCheckHandler(
    handler: (webContents: unknown, permission: string, requestingOrigin: string, details: { mediaType?: string }) => boolean
  ): void;
}

/** Installs the request and check handlers on the window's session. */
export function restrictPermissions(session: PermissionSession, appUrl: string): void {
  session.setPermissionRequestHandler((_wc, permission, callback, details) => {
    callback(isPermissionAllowed(permission, details.requestingUrl, appUrl, details.mediaTypes ?? []));
  });
  session.setPermissionCheckHandler((_wc, permission, requestingOrigin, details) =>
    isPermissionAllowed(
      permission,
      requestingOrigin,
      appUrl,
      details.mediaType && details.mediaType !== 'unknown' ? [details.mediaType] : []
    )
  );
}
