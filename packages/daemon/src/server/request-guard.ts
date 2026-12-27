import type { MiddlewareHandler } from 'hono';

/**
 * Who may talk to the daemon. It can run commands, so a web page the user happens to visit must not
 * reach it: not directly (Origin / Sec-Fetch-Site), not through a name that points at this computer
 * (DNS rebinding, Host) and not by showing the app in a frame and stealing clicks.
 */

/** No Origin (CLI, curl) or exactly the address the request was sent to. Another local port is another site. */
export function isAllowedOrigin(origin: string | undefined, host: string | undefined): boolean {
  if (!origin) return true;
  if (!host) return false;
  try {
    const u = new URL(origin);
    return (u.protocol === 'http:' || u.protocol === 'https:') && u.host === host.toLowerCase();
  } catch {
    // Includes `null`, which any page can send from a sandboxed frame
    return false;
  }
}

/** The local listener only answers to this computer's own names (`extraHost`: the address it was started on). */
export function isLocalHost(host: string | undefined, extraHost?: string): boolean {
  // Browsers always send Host; without one this isn't a web page
  if (!host) return true;
  try {
    const name = new URL(`http://${host}`).hostname;
    return ['localhost', '127.0.0.1', '[::1]'].includes(name) || (extraHost !== undefined && name === extraHost.toLowerCase());
  } catch {
    return false;
  }
}

/** Browsers say where a request comes from even without an Origin (images, links, plain GETs). */
function isFromAnotherSite(secFetchSite: string | undefined): boolean {
  return secFetchSite === 'cross-site' || secFetchSite === 'same-site';
}

/** For both listeners. The phone remote has its own check for who may use it, so any Host is fine there. */
export function requestGuard(options: { localHost?: string } = {}): MiddlewareHandler {
  return async (c, next) => {
    const viaPhoneRemote = Boolean((c.env as { viaPhoneRemote?: boolean } | undefined)?.viaPhoneRemote);
    const host = c.req.header('host');
    if (!viaPhoneRemote && !isLocalHost(host, options.localHost)) {
      return c.json({ error: 'AgenticDeck only answers to this computer.' }, 403);
    }
    if (c.req.path.startsWith('/api/')) {
      if (!isAllowedOrigin(c.req.header('origin'), host) || isFromAnotherSite(c.req.header('sec-fetch-site'))) {
        return c.json({ error: 'Requests from other websites are not allowed.' }, 403);
      }
    }
    await next();
    c.header('X-Frame-Options', 'DENY');
    c.header('Content-Security-Policy', "frame-ancestors 'none'");
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('Referrer-Policy', 'no-referrer');
  };
}
