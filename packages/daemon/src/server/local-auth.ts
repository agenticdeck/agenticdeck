import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { MiddlewareHandler } from 'hono';
import { getLocalCodeHome } from '@local-code/core';
import { parseCookie } from './remote-access.js';

export const LOCAL_AUTH_COOKIE = 'lc_local_auth';
export const LOCAL_AUTH_FILE = 'daemon-auth.json';
export const LOCAL_AUTH_BOOTSTRAP_PATH = '/api/auth/local/bootstrap';

export interface LocalAuthRecord {
  token: string;
  port: number;
  pid: number;
  createdAt: number;
}

export interface LocalAuthHeaders {
  authorization?: string | string[] | undefined;
  cookie?: string | string[] | undefined;
}

function firstHeaderValue(value: string | string[] | undefined): string | undefined {
  if (typeof value === 'string') return value;
  if (Array.isArray(value) && value.length > 0) return value[0];
  return undefined;
}

/** Path to the per-launch `0600` daemon auth file inside `LOCAL_CODE_HOME`. */
export function getLocalAuthFilePath(homeDir?: string): string {
  return path.join(homeDir ?? getLocalCodeHome(), LOCAL_AUTH_FILE);
}

/** Generates a cryptographically random 32-byte hex token (256 bits of entropy). */
export function generateLocalAuthToken(): string {
  return crypto.randomBytes(32).toString('hex');
}

/** Constant-time comparison for local daemon bearer / cookie tokens. */
export function verifyLocalAuthToken(candidate: string | undefined, expected: string): boolean {
  if (!candidate || !expected) return false;
  const a = Buffer.from(candidate, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/** Extracts a Bearer token from an Authorization header. */
export function extractBearerToken(header: string | undefined): string | undefined {
  if (!header) return undefined;
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return match?.[1];
}

/**
 * Verifies an incoming local HTTP or WebSocket upgrade request's auth headers.
 * If an `Authorization` header is present it must be a valid Bearer token;
 * otherwise the `lc_local_auth` HttpOnly cookie is checked.
 */
export function verifyLocalAuthHeaders(headers: LocalAuthHeaders, expectedToken: string): boolean {
  const authHeader = firstHeaderValue(headers.authorization);
  if (authHeader !== undefined && authHeader.trim() !== '') {
    return verifyLocalAuthToken(extractBearerToken(authHeader), expectedToken);
  }
  const cookieHeader = firstHeaderValue(headers.cookie);
  return verifyLocalAuthToken(parseCookie(cookieHeader, LOCAL_AUTH_COOKIE), expectedToken);
}

/** Builds the `Set-Cookie` header value for the local session cookie. */
export function localAuthCookieHeader(token: string): string {
  return `${LOCAL_AUTH_COOKIE}=${encodeURIComponent(token)}; HttpOnly; SameSite=Strict; Path=/`;
}

/** Returns true for paths that are intentionally reachable without a local auth token. */
export function isLocalAuthPublicPath(pathname: string): boolean {
  return pathname === '/api/health' || pathname === LOCAL_AUTH_BOOTSTRAP_PATH;
}

function isApiPath(rawPath: string): boolean {
  let decoded = rawPath;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    // Keep raw path for matching if malformed
  }
  return /^\/+api(?:\/|$)/i.test(rawPath) || /^\/+api(?:\/|$)/i.test(decoded);
}

/**
 * Hono middleware requiring the per-launch local daemon token on local `/api/*` requests.
 * Requests arriving through the paired LAN phone remote (`viaPhoneRemote`) are already
 * authenticated by `RemoteAccess` (`lc_device`) and bypass local token checks.
 */
export function localAuthMiddleware(expectedToken: string): MiddlewareHandler {
  return async (c, next) => {
    const viaPhoneRemote = Boolean((c.env as { viaPhoneRemote?: boolean } | undefined)?.viaPhoneRemote);
    if (viaPhoneRemote) {
      await next();
      return;
    }

    const reqPath = c.req.path;
    if (reqPath === LOCAL_AUTH_BOOTSTRAP_PATH) {
      await next();
      return;
    }

    if (isApiPath(reqPath) && !isLocalAuthPublicPath(reqPath)) {
      const ok = verifyLocalAuthHeaders(
        {
          authorization: c.req.header('authorization'),
          cookie: c.req.header('cookie'),
        },
        expectedToken
      );
      if (!ok) {
        c.header('Cache-Control', 'no-store');
        return c.json({ error: 'Local daemon authentication required.' }, 401);
      }
    }

    await next();
  };
}

/**
 * Atomically writes the active daemon token and port to a `0600` JSON file inside
 * `getLocalCodeHome()` so only the current OS user's local tools (e.g. CLI) can read it.
 */
export function writeLocalAuthFile(record: LocalAuthRecord, filePath = getLocalAuthFilePath()): string {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  const payload = JSON.stringify(record, null, 2) + '\n';
  fs.writeFileSync(tmpPath, payload, { encoding: 'utf8', mode: 0o600 });
  try {
    fs.chmodSync(tmpPath, 0o600);
  } catch {
    // Best-effort on platforms without POSIX chmod semantics
  }
  fs.renameSync(tmpPath, filePath);
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {
    // Best-effort on platforms without POSIX chmod semantics
  }
  return filePath;
}

/** Reads the active daemon auth record, returning `null` if missing or malformed. */
export function readLocalAuthFile(filePath = getLocalAuthFilePath()): LocalAuthRecord | null {
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<LocalAuthRecord>;
    if (
      typeof parsed?.token !== 'string' ||
      parsed.token.length === 0 ||
      typeof parsed.port !== 'number' ||
      !Number.isFinite(parsed.port)
    ) {
      return null;
    }
    return {
      token: parsed.token,
      port: parsed.port,
      pid: typeof parsed.pid === 'number' ? parsed.pid : 0,
      createdAt: typeof parsed.createdAt === 'number' ? parsed.createdAt : 0,
    };
  } catch {
    return null;
  }
}

/**
 * Removes the daemon auth file on graceful shutdown.
 * When `expectedToken` is provided, the file is only deleted if it still holds that token
 * so a closing daemon cannot delete a newer daemon's auth file.
 */
export function removeLocalAuthFile(filePath: string, expectedToken?: string): void {
  try {
    if (expectedToken !== undefined) {
      const current = readLocalAuthFile(filePath);
      if (current && current.token !== expectedToken) return;
    }
    fs.unlinkSync(filePath);
  } catch {
    // Already deleted or never created
  }
}
