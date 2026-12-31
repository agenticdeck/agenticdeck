import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { expect } from 'vitest';

/**
 * Test-only setup, run once per test file:
 * - a fresh temp `LOCAL_CODE_HOME`, so a test that sets none never touches real user data;
 * - loopback `/api` fetches and `/ws` upgrades without credentials get the per-launch token the
 *   test's daemon wrote to `$LOCAL_CODE_HOME/daemon-auth.json` (when its port matches).
 * Requests with their own auth header (or `x-test-no-auth`) are left alone, and the auth test
 * itself runs unpatched.
 */
process.env.LOCAL_CODE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'local-code-test-home-'));

/** By port: daemons sharing a home overwrite each other's file, so keep each token once seen. */
const tokens = new Map<string, string>();

function tokenFor(port: string): string | null {
  try {
    const file = path.join(process.env.LOCAL_CODE_HOME!, 'daemon-auth.json');
    const record = JSON.parse(fs.readFileSync(file, 'utf8')) as { token?: unknown; port?: unknown };
    if (typeof record.token === 'string') tokens.set(String(record.port), record.token);
  } catch {
    // No daemon wrote one (yet)
  }
  return tokens.get(port) ?? null;
}

const isLoopback = (host: string) => host === '127.0.0.1' || host === 'localhost';

function patch() {
  const realFetch = globalThis.fetch.bind(globalThis);
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const parsed = URL.canParse(url) ? new URL(url) : null;
    if (parsed && isLoopback(parsed.hostname) && /^\/api(\/|$)/.test(parsed.pathname)) {
      const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
      const token = tokenFor(parsed.port);
      if (token && !headers.has('authorization') && !headers.has('cookie') && !headers.has('x-test-no-auth')) {
        headers.set('authorization', `Bearer ${token}`);
        return realFetch(input, { ...init, headers });
      }
    }
    return realFetch(input, init);
  }) as typeof fetch;

  // The `ws` client opens its socket through `http.request`
  const realRequest = http.request;
  http.request = function (this: unknown, ...args: unknown[]) {
    const options = args[0] as http.RequestOptions | undefined;
    const headers = options?.headers as Record<string, unknown> | undefined;
    if (headers?.Upgrade === 'websocket' && isLoopback(String(options!.host))) {
      const has = Object.keys(headers).some((k) => /^(authorization|cookie)$/i.test(k));
      const token = has ? null : tokenFor(String(options!.port));
      if (token) headers.Authorization = `Bearer ${token}`;
    }
    return Reflect.apply(realRequest, this, args) as http.ClientRequest;
  } as typeof http.request;
}

if (!expect.getState().testPath?.endsWith('local-auth.test.ts')) patch();
