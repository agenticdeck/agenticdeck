/** Isolated environment of one rig run: temp folders, clean variables, free port. */
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const RIG_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const REPO_DIR = path.resolve(RIG_DIR, '../..');
/** Playwright, its browser, the lock and the results. Never inside the repo. */
export const CACHE_DIR = path.join(os.homedir(), '.cache', 'agenticdeck-media');
export const OUT_DIR = path.join(CACHE_DIR, 'out');
/** High-quality copies for later editing; a run replaces only its own files. */
export const MASTERS_DIR = path.join(CACHE_DIR, 'masters');
/** Every process of a run carries this variable, so clean-up only ever finds the rig's own. */
export const RUN_MARKER = 'AGENTICDECK_MEDIA_RUN';
/** Default port of the user's own AgenticDeck. */
export const RESERVED_PORT = 4111;

const inside = (child, parent) => {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
};

/** Creates the temp folders of a run. `/tmp` keeps the real home path out of every path the app shows. */
export function createRunDirs(base = os.tmpdir()) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(base, 'agenticdeck-media-')));
  const home = path.join(root, 'home');
  const dirs = {
    root,
    home,
    localCodeHome: path.join(home, '.local_code'),
    claudeHome: path.join(home, '.claude'),
    codexHome: path.join(home, '.codex'),
    projects: path.join(home, 'projects'),
    bin: path.join(root, 'bin'),
    tmp: path.join(root, 'tmp'),
    remotes: path.join(root, 'remotes'),
    state: path.join(root, 'state'),
    staging: path.join(root, 'staging'),
  };
  for (const dir of Object.values(dirs)) fs.mkdirSync(dir, { recursive: true });
  return { ...dirs, id: path.basename(root) };
}

/** Only what is listed here reaches a child process; nothing is copied from the caller's variables. */
export function buildIsolatedEnv(run, port, extra = {}) {
  const env = {
    PATH: [run.bin, path.dirname(process.execPath), '/usr/local/bin', '/usr/bin', '/bin'].join(':'),
    HOME: run.home,
    USER: 'demo',
    LOGNAME: 'demo',
    SHELL: '/bin/sh',
    LANG: 'C.UTF-8',
    TZ: 'UTC',
    TMPDIR: run.tmp,
    XDG_CONFIG_HOME: path.join(run.home, '.config'),
    XDG_CACHE_HOME: path.join(run.home, '.cache'),
    XDG_DATA_HOME: path.join(run.home, '.local', 'share'),
    XDG_STATE_HOME: path.join(run.home, '.local', 'state'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: path.join(run.home, '.gitconfig'),
    GIT_TERMINAL_PROMPT: '0',
    LOCAL_CODE_HOME: run.localCodeHome,
    LOCAL_CODE_PORT: String(port),
    CLAUDE_CONFIG_DIR: run.claudeHome,
    CODEX_HOME: run.codexHome,
    [RUN_MARKER]: run.id,
    ...extra,
  };
  assertIsolated(env, run);
  return env;
}

/** Throws when anything could reach the user's data, logins or running app. */
export function assertIsolated(env, run, realHome = os.homedir()) {
  if (inside(run.root, realHome) || inside(run.root, REPO_DIR)) {
    throw new Error(`The run folder must be outside the real home and the repo: ${run.root}`);
  }
  const homes = ['HOME', 'LOCAL_CODE_HOME', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'TMPDIR', 'GIT_CONFIG_GLOBAL'];
  for (const key of homes) {
    if (!env[key] || !inside(path.resolve(env[key]), run.root)) {
      throw new Error(`${key} is not inside the run folder: ${env[key] ?? '(unset)'}`);
    }
  }
  const port = Number(env.LOCAL_CODE_PORT);
  if (!Number.isInteger(port) || port <= 0 || port === RESERVED_PORT) {
    throw new Error(`LOCAL_CODE_PORT must be a free port other than ${RESERVED_PORT}: ${env.LOCAL_CODE_PORT}`);
  }
  if (env.PATH.split(':')[0] !== run.bin) throw new Error('The stand-in CLIs must come first on PATH.');
  const leaked = Object.keys(env).filter((k) =>
    /^(APPIMAGE|APPDIR|PORTABLE_EXECUTABLE_DIR|LOCAL_CODE_PORTABLE|CLAUDECODE|DBUS_.*|SSH_.*|ANTHROPIC_.*|OPENAI_.*|GH_.*|GITHUB_.*)$/.test(k)
  );
  if (leaked.length > 0) throw new Error(`Variables that must not reach the rig: ${leaked.join(', ')}`);
}

/** A free localhost port that isn't the user's app. */
export async function findFreePort() {
  for (let i = 0; i < 20; i++) {
    const port = await new Promise((resolve, reject) => {
      const server = net.createServer();
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        const { port: free } = server.address();
        server.close(() => resolve(free));
      });
    });
    if (port !== RESERVED_PORT) return port;
  }
  throw new Error('No free port found.');
}
