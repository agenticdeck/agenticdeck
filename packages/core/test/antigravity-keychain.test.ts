import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { detectAntigravityCli } from '../src/providers/antigravity-runner.js';

let dir = '';
afterEach(async () => {
  vi.unstubAllEnvs();
  await fs.rm(dir, { recursive: true, force: true });
});

/** A fake `agy` whose `login --status` fails with this text on stderr. */
async function statusWith(stderr: string) {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lc-agy-keychain-'));
  const script = `#!/bin/sh\n[ "$1" = --version ] && { echo 1.6.4; exit 0; }\necho '${stderr}' >&2\nexit 1\n`;
  await fs.writeFile(path.join(dir, 'agy'), script, { mode: 0o755 });
  vi.stubEnv('PATH', `${dir}${path.delimiter}${process.env.PATH}`);
  const status = await detectAntigravityCli();
  expect(status.binaryPath).toBe(path.join(dir, 'agy')); // never the real agy
  return status;
}

it.skipIf(process.platform === 'win32')('tells a login it cannot reach from being signed out', async () => {
  const locked = await statusWith(
    'Failed to load stored token from keyring, falling back to file: The name org.freedesktop.secrets was not provided by any .service files\nError: not signed in'
  );
  expect(locked).toMatchObject({ authenticated: false, keychainUnavailable: true });
  await fs.rm(dir, { recursive: true, force: true });

  const signedOut = await statusWith('Error: not signed in; run agy login to sign in');
  expect(signedOut.authenticated).toBe(false);
  expect(signedOut.keychainUnavailable).toBeUndefined();
});
