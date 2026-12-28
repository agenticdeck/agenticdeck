import { execFileSync, spawn } from 'node:child_process';
import { isGamescope } from './gamescope';
import { cleanLaunchEnv } from './single-instance';

/**
 * Runs KDE's keychain for as long as this app lives: Steam Deck Gaming Mode doesn't start it.
 *
 * - `offscreen`: the services abort without a display, and must not open windows over a game.
 * - stdin is a pipe from the app, so it ends however the app ends (closed, crashed or killed).
 * - Locking the wallet writes it to disk. Killed without that, `ksecretd` loses the last seconds of
 *   changes, such as a login that `gh` or `agy` has just renewed.
 */
const KEEPER = `
export QT_QPA_PLATFORM=offscreen
setpriv --pdeathsig TERM ksecretd </dev/null >/dev/null 2>&1 & S=$!
i=0
until busctl --user --timeout=2 status org.kde.ksecretd >/dev/null 2>&1; do
  i=$((i+1)); [ $i -gt 40 ] && break; sleep 0.05
done
setpriv --pdeathsig TERM kwalletd6 </dev/null >/dev/null 2>&1 & W=$!
finish() {
  trap '' TERM INT HUP
  busctl --user --timeout=3 call org.freedesktop.secrets /org/freedesktop/secrets \\
    org.freedesktop.Secret.Service Lock ao 1 /org/freedesktop/secrets/aliases/default >/dev/null 2>&1
  kill $W $S 2>/dev/null
  wait
  exit 0
}
trap finish TERM INT HUP
read -r _
finish
`;

const OPEN_TIMEOUT_SECONDS = 5;
const START_TIMEOUT_MS = 4000;

export interface GamingKeychain {
  /** The wallet is open: Electron, `gh` and `agy` can use it. */
  open: boolean;
  /** Writes the wallet to disk and ends what was started here. Ending the app does the same. */
  stop(): Promise<void>;
}

/**
 * In Gaming Mode, starts the system keychain if none is running and opens the wallet. Blocks until that
 * worked or failed, because Electron picks its keychain before the `ready` event.
 *
 * Returns null where there is nothing to do (Desktop Mode, other systems, no KWallet). Never asks for a
 * password: a wallet that has one stays closed, and the saved logins stay locked.
 */
export function openGamingKeychain(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): GamingKeychain | null {
  if (platform !== 'linux' || !isGamescope(env)) return null;
  const childEnv = cleanLaunchEnv(env);
  delete childEnv.LD_LIBRARY_PATH; // the AppImage's own libraries; these are system programs
  const run = (file: string, args: string[], timeout: number): string | null => {
    try {
      return execFileSync(file, args, { env: childEnv, timeout, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    } catch {
      return null;
    }
  };
  const hasOwner = (name: string): boolean | null => {
    const bus = 'org.freedesktop.DBus';
    const out = run('busctl', ['--user', '--timeout=2', 'call', bus, '/org/freedesktop/DBus', bus, 'NameHasOwner', 's', name], 3000);
    return out === null ? null : out.trim() === 'b true';
  };

  const running = hasOwner('org.freedesktop.secrets');
  if (running === null) return null; // no session bus
  // Another program's keychain: leave the choice to Electron
  if (running && !hasOwner('org.kde.ksecretd')) return null;

  let stop = async (): Promise<void> => undefined;
  if (!running) {
    if (run('sh', ['-c', 'command -v ksecretd && command -v kwalletd6 && command -v setpriv'], 2000) === null) return null;
    // Not in the app's folder: an AppImage could not unmount it
    const keeper = spawn('sh', ['-c', KEEPER], { cwd: '/', env: childEnv, detached: true, stdio: ['pipe', 'ignore', 'ignore'] });
    const ended = new Promise<void>((resolve) => {
      keeper.once('exit', () => resolve());
      keeper.once('error', () => resolve());
    });
    keeper.stdin.on('error', () => undefined);
    keeper.unref();
    stop = () => {
      keeper.ref();
      keeper.stdin.end();
      return ended;
    };
    const deadline = Date.now() + START_TIMEOUT_MS;
    while (!hasOwner('org.kde.kwalletd6') && Date.now() < deadline) sleepSync(50);
  }

  // The same call Electron makes. With a password it waits for a dialog nobody can see, hence the timeout
  const wallet = ['org.kde.kwalletd6', '/modules/kwalletd6', 'org.kde.KWallet'];
  const handle = hasOwner('org.kde.kwalletd6')
    ? run(
        'busctl',
        ['--user', `--timeout=${OPEN_TIMEOUT_SECONDS}`, 'call', ...wallet, 'open', 'sxs', 'kdewallet', '0', 'AgenticDeck'],
        (OPEN_TIMEOUT_SECONDS + 1) * 1000
      )
    : null;
  const open = /^i \d+\s*$/.test(handle ?? '');
  // Leave nothing half-working behind: `gh` and `agy` would wait for the same invisible dialog
  if (!open) void stop();
  return { open, stop };
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}
