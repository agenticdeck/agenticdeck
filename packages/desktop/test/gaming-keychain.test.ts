import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openGamingKeychain } from '../src/gaming-keychain';

/**
 * Stand-ins for the session bus and KDE's keychain: a service "owns" its name while its file exists.
 * They never reach the real ones, because PATH has only this folder in front of the shell's own tools.
 */
const BUSCTL = `#!/bin/sh
echo "$*" >>"$BOX/calls"
for last; do :; done
case "$*" in
  *NameHasOwner*) [ -e "$BOX/bus-$last" ] && echo "b true" || echo "b false" ;;
  *status*) [ -e "$BOX/bus-$last" ] ;;
  *" open "*) [ -e "$BOX/has-password" ] && exit 1; echo "i 1234" ;;
  *Lock*) : >"$BOX/flushed" ;;
esac
`;
const service = (names: string[]) => `#!/bin/sh
[ "$QT_QPA_PLATFORM" = offscreen ] || exit 134
echo $$ >"$BOX/pid-$(basename "$0")"
trap 'cd "$BOX"; rm -f ${names.map((n) => `bus-${n}`).join(' ')}; exit 0' TERM
${names.map((n) => `: >"$BOX/bus-${n}"`).join('\n')}
while :; do sleep 0.05; done
`;

describe.skipIf(process.platform !== 'linux')('Gaming Mode keychain', () => {
  let box: string;
  let env: NodeJS.ProcessEnv;
  const has = (name: string) => fs.existsSync(path.join(box, name));
  const bin = (name: string, body: string) => fs.writeFileSync(path.join(box, 'bin', name), body, { mode: 0o755 });

  beforeEach(() => {
    box = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-gaming-keychain-'));
    fs.mkdirSync(path.join(box, 'bin'));
    bin('busctl', BUSCTL);
    bin('ksecretd', service(['org.freedesktop.secrets', 'org.kde.ksecretd']));
    bin('kwalletd6', service(['org.kde.kwalletd6']));
    bin('setpriv', '#!/bin/sh\nshift 2\nexec "$@"\n');
    env = { PATH: `${box}/bin:/usr/bin:/bin`, BOX: box, XDG_CURRENT_DESKTOP: 'gamescope' };
  });
  afterEach(() => fs.rmSync(box, { recursive: true, force: true }));

  it('starts it without a display, opens the wallet, and saves it before ending it', async () => {
    const keychain = openGamingKeychain(env)!;
    expect(keychain.open).toBe(true);
    expect(has('flushed')).toBe(false);
    await keychain.stop();
    expect(has('flushed')).toBe(true);
    expect(has('bus-org.freedesktop.secrets')).toBe(false);
    expect(has('bus-org.kde.kwalletd6')).toBe(false);
  });

  it('ends what it started when the wallet needs a password', async () => {
    fs.writeFileSync(path.join(box, 'has-password'), '');
    const keychain = openGamingKeychain(env)!;
    expect(keychain.open).toBe(false);
    await keychain.stop();
    expect(has('bus-org.freedesktop.secrets')).toBe(false);
  });

  it('uses a running KDE keychain without starting or ending anything', async () => {
    for (const n of ['org.freedesktop.secrets', 'org.kde.ksecretd', 'org.kde.kwalletd6']) fs.writeFileSync(path.join(box, `bus-${n}`), '');
    const keychain = openGamingKeychain(env)!;
    expect(keychain.open).toBe(true);
    await keychain.stop();
    expect(has('pid-ksecretd')).toBe(false);
    expect(has('flushed')).toBe(false);
  });

  it("leaves another program's keychain alone", () => {
    fs.writeFileSync(path.join(box, 'bus-org.freedesktop.secrets'), '');
    expect(openGamingKeychain(env)).toBeNull();
    expect(has('pid-ksecretd')).toBe(false);
  });

  it('does nothing in Desktop Mode or on other systems', () => {
    expect(openGamingKeychain({ ...env, XDG_CURRENT_DESKTOP: 'KDE' })).toBeNull();
    expect(openGamingKeychain(env, 'win32')).toBeNull();
    expect(openGamingKeychain(env, 'darwin')).toBeNull();
    expect(has('calls')).toBe(false);
  });
});
