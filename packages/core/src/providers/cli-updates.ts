import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { findBinaryInPath, getAugmentedEnv } from '../config/env.js';
import { getLocalCodeHome } from '../config/paths.js';
import type { CliInstallMethod, CliUpdateRun, CliUpdateStatus, CliUpdatesState, UpdatableCli } from '../types/index.js';
import { stripAnsi } from './cli-auth-manager.js';
import { CliCompatCache, defaultHelpOutput } from './cli-compat.js';
import { forgetProviderModels, listProviderModels } from './cli-models.js';
import { findCodexBinary } from './codex-files.js';

/**
 * Update checks for the agent CLIs AgenticDeck drives. Nothing is ever installed
 * without `startUpdate` (a click), and it only runs commands built here.
 *
 * Where the latest version is published and how each install updates:
 * - Claude Code (https://code.claude.com/docs/en/setup): native installs run
 *   `claude update` and follow `downloads.claude.ai/claude-code-releases/<channel>`;
 *   npm installs use `npm install -g @anthropic-ai/claude-code@latest`.
 * - Antigravity: `agy update`; the latest version is in the manifest the official
 *   installer (https://antigravity.google/cli/install.sh) reads.
 * - Codex: `codex update`; releases.openai.com (standalone) or the npm registry.
 * Package-manager installs are never run for the user: the command is shown.
 */

export const UPDATABLE_CLIS: UpdatableCli[] = ['claude-code', 'antigravity', 'codex'];

export const CLAUDE_RELEASES_URL = 'https://downloads.claude.ai/claude-code-releases';
export const AGY_MANIFESTS_URL = 'https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests';
/** Google's installer, which shows whether we're online when the manifest address doesn't answer. */
export const AGY_INSTALLER_URL = 'https://antigravity.google/cli/install.sh';
export const CODEX_LATEST_URL = 'https://releases.openai.com/codex/channels/latest';
const CODEX_GITHUB_URL = 'https://api.github.com/repos/openai/codex/releases/latest';
const NPM_REGISTRY = 'https://registry.npmjs.org';
const BREW_API = 'https://formulae.brew.sh/api/cask';

const CHECK_EVERY_MS = 24 * 60 * 60_000;
const RETRY_AFTER_ERROR_MS = 60 * 60_000;
const TICK_MS = 60 * 60_000;
const START_DELAY_MS = 3_000;
export const CLI_OUTPUT_LIMIT = 8_000;
export const CLI_MIN_FREE_BYTES = 500 * 1024 * 1024;

interface CliInfo {
  label: string;
  binary: string;
  npmPackage: string | null;
  wingetId: string;
  brewCask: string;
}

const CLIS: Record<UpdatableCli, CliInfo> = {
  'claude-code': {
    label: 'Claude Code',
    binary: 'claude',
    npmPackage: '@anthropic-ai/claude-code',
    wingetId: 'Anthropic.ClaudeCode',
    brewCask: 'claude-code',
  },
  antigravity: {
    label: 'Antigravity CLI',
    binary: 'agy',
    npmPackage: null,
    wingetId: 'Google.AntigravityCLI',
    brewCask: 'antigravity-cli',
  },
  codex: {
    label: 'Codex CLI',
    binary: 'codex',
    npmPackage: '@openai/codex',
    wingetId: 'OpenAI.Codex',
    brewCask: 'codex',
  },
};

export interface CliUpdateCommand {
  file: string;
  args: string[];
  env?: Record<string, string>;
}

export interface CliInstall {
  method: CliInstallMethod;
  /** Fixed command the app may run; absent when the user has to do it. */
  run?: CliUpdateCommand;
  /** Shown to the user: what Update runs, or what to run by hand. */
  command?: string;
  note?: string;
  brewCask?: string;
}

export class CliUpdateError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 409 | 507 = 400
  ) {
    super(message);
  }
}

export interface CliUpdateDeps {
  platform: NodeJS.Platform;
  arch: string;
  home: string;
  env: () => NodeJS.ProcessEnv;
  findBinary: (provider: UpdatableCli) => string | null;
  findOnPath: (name: string) => string | null;
  realpath: (p: string) => string;
  exists: (p: string) => boolean;
  readFile: (p: string) => string;
  isWritable: (dir: string) => boolean;
  /** Output of `<binary> --version`. */
  versionOutput: (file: string) => Promise<string>;
  /** Output of `<binary> ...args` (used for `--help` flag compatibility checks). */
  helpOutput?: (file: string, args: string[]) => Promise<string>;
  /** Runs an update to the end (never killed); resolves with the exit code. */
  runCommand: (command: CliUpdateCommand, onOutput: (chunk: string) => void) => Promise<number | null>;
  fetch: typeof fetch;
  /** Free bytes on the volume holding `dir`, or null when unknown. */
  freeBytes: (dir: string) => Promise<number | null>;
  now: () => number;
  /** Drops a backend's cached model list and reads it again. */
  refreshModels: (provider: UpdatableCli) => void;
}

const execFileAsync = promisify(execFile);

export function defaultCliDeps(): CliUpdateDeps {
  const platform = process.platform;
  return {
    platform,
    arch: process.arch,
    home: os.homedir(),
    env: () => getAugmentedEnv(),
    findBinary: (provider) => {
      if (provider === 'codex') return findCodexBinary();
      const found = findBinaryInPath(CLIS[provider].binary);
      // npm on Windows also writes an extensionless shell script, which can't be run
      if (found && platform === 'win32' && !path.extname(found)) {
        for (const ext of ['.exe', '.cmd']) if (fs.existsSync(found + ext)) return found + ext;
      }
      return found;
    },
    findOnPath: (name) => findBinaryInPath(name),
    realpath: (p) => fs.realpathSync(p),
    exists: (p) => fs.existsSync(p),
    readFile: (p) => fs.readFileSync(p, 'utf8'),
    isWritable: (dir) => {
      try {
        fs.accessSync(dir, fs.constants.W_OK);
        return true;
      } catch {
        return false;
      }
    },
    versionOutput: async (file) => {
      const options = { env: getAugmentedEnv(), timeout: 20_000, windowsHide: true };
      // `.cmd` shims only run through cmd.exe
      const { stdout } = /\.(cmd|bat)$/i.test(file)
        ? await execFileAsync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `""${file}" --version"`], {
            ...options,
            windowsVerbatimArguments: true,
          })
        : await execFileAsync(file, ['--version'], options);
      return String(stdout);
    },
    helpOutput: (file, args) => defaultHelpOutput(file, args),
    runCommand: (command, onOutput) =>
      new Promise((resolve, reject) => {
        const child = spawn(command.file, command.args, {
          env: { ...getAugmentedEnv(), ...command.env },
          cwd: os.homedir(),
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
        });
        child.stdout.on('data', (d: Buffer) => onOutput(d.toString('utf8')));
        child.stderr.on('data', (d: Buffer) => onOutput(d.toString('utf8')));
        child.on('error', reject);
        child.on('close', (code) => resolve(code));
      }),
    fetch: (input, init) => fetch(input, init),
    freeBytes: async (dir) => {
      let current = dir;
      while (!fs.existsSync(current) && path.dirname(current) !== current) current = path.dirname(current);
      try {
        const stats = await fs.promises.statfs(current);
        return stats.bavail * stats.bsize;
      } catch {
        return null;
      }
    },
    now: () => Date.now(),
    refreshModels: (provider) => {
      forgetProviderModels(provider);
      void listProviderModels(provider).catch(() => {});
    },
  };
}

// ---- Versions ----

export function parseCliVersion(text: string): string | null {
  return /\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?/.exec(text)?.[0] ?? null;
}

/** Negative when `a` is older than `b`. A pre-release is older than its release. */
export function compareCliVersions(a: string, b: string): number {
  const split = (v: string) => {
    const [core, ...pre] = v.split('-');
    return { core: core.split('.').map(Number), pre: pre.join('-') };
  };
  const x = split(a);
  const y = split(b);
  for (let i = 0; i < Math.max(x.core.length, y.core.length); i++) {
    const diff = (x.core[i] ?? 0) - (y.core[i] ?? 0);
    if (diff !== 0) return diff;
  }
  if (x.pre === y.pre) return 0;
  if (!x.pre) return 1;
  if (!y.pre) return -1;
  return x.pre.localeCompare(y.pre, 'en', { numeric: true });
}

// ---- Install method ----

type DetectDeps = Pick<
  CliUpdateDeps,
  'platform' | 'home' | 'env' | 'findOnPath' | 'realpath' | 'exists' | 'isWritable'
>;

/** Claude Code's release channel from the user's settings (`latest` by default). */
function claudeChannel(deps: Pick<CliUpdateDeps, 'home' | 'env' | 'readFile'>): 'latest' | 'stable' {
  const dir = deps.env().CLAUDE_CONFIG_DIR?.trim() || path.join(deps.home, '.claude');
  try {
    const settings = JSON.parse(deps.readFile(path.join(dir, 'settings.json'))) as { autoUpdatesChannel?: string };
    return settings.autoUpdatesChannel === 'stable' ? 'stable' : 'latest';
  } catch {
    return 'latest';
  }
}

/** How to run npm without a `.cmd` shim, preferring the npm that owns `prefix`. */
function npmRunner(prefix: string, deps: DetectDeps): { file: string; args: string[] } | null {
  if (deps.platform !== 'win32') {
    const own = path.posix.join(prefix, 'bin', 'npm');
    const npm = deps.exists(own) ? own : deps.findOnPath('npm');
    return npm ? { file: npm, args: [] } : null;
  }
  const shim = deps.findOnPath('npm.cmd');
  for (const dir of [prefix, ...(shim ? [path.dirname(shim)] : [])]) {
    const cli = path.join(dir, 'node_modules', 'npm', 'bin', 'npm-cli.js');
    if (!deps.exists(cli)) continue;
    const bundled = path.join(dir, 'node.exe');
    const node = deps.exists(bundled) ? bundled : deps.findOnPath('node.exe');
    if (node) return { file: node, args: [cli] };
  }
  return null;
}

function systemUpgradeCommand(provider: UpdatableCli, deps: DetectDeps): string | undefined {
  if (provider !== 'claude-code') return undefined;
  if (deps.exists('/usr/bin/apt-get')) return 'sudo apt update && sudo apt upgrade claude-code';
  if (deps.exists('/usr/bin/dnf')) return 'sudo dnf upgrade claude-code';
  if (deps.exists('/sbin/apk')) return 'apk update && apk upgrade claude-code';
  return undefined;
}

export function detectCliInstall(
  provider: UpdatableCli,
  binaryPath: string,
  deps: DetectDeps,
  npmTag: 'latest' | 'stable' = 'latest'
): CliInstall {
  const info = CLIS[provider];
  let resolved = binaryPath;
  try {
    resolved = deps.realpath(binaryPath);
  } catch {
    // Keep the path as found
  }
  const slashed = resolved.replace(/\\/g, '/');
  const lower = slashed.toLowerCase();
  const found = binaryPath.replace(/\\/g, '/').toLowerCase();

  if (lower.includes('/microsoft/winget/') || found.includes('/microsoft/winget/')) {
    return {
      method: 'winget',
      command: `winget upgrade --id ${info.wingetId} -e`,
      note: 'Installed with WinGet: run this in a terminal. WinGet can offer a new version a little later.',
    };
  }

  const pkg = info.npmPackage;
  if (pkg) {
    const marker = `/node_modules/${pkg}`;
    // Windows npm: the shim sits next to the global node_modules
    const shimDir = path.dirname(binaryPath);
    const isWinShim =
      deps.platform === 'win32' && deps.exists(path.join(shimDir, 'node_modules', ...pkg.split('/'), 'package.json'));
    const inModules = lower.includes(marker);
    if (inModules || isWinShim) {
      const spec = `${pkg}@${npmTag}`;
      if (lower.includes('/pnpm/') || lower.includes('/.pnpm/') || found.includes('/pnpm/')) {
        return { method: 'pnpm', command: `pnpm add -g ${spec}`, note: 'Installed with pnpm: run this in a terminal.' };
      }
      if (lower.includes('/.bun/') || found.includes('/.bun/')) {
        return { method: 'bun', command: `bun install -g ${spec}`, note: 'Installed with Bun: run this in a terminal.' };
      }
      if (lower.includes('/.volta/') || found.includes('/.volta/')) {
        return { method: 'unknown', command: `volta install ${spec}`, note: 'Managed by Volta: run this in a terminal.' };
      }
      let prefix: string | null = isWinShim ? shimDir : null;
      if (!prefix) {
        const root = resolved.slice(0, lower.indexOf('/node_modules/'));
        if (deps.platform === 'win32') {
          if (deps.exists(path.join(root, `${info.binary}.cmd`))) prefix = root;
        } else if (/[/\\]lib$/.test(root)) {
          prefix = root.slice(0, -4);
        }
      }
      if (!prefix) {
        return {
          method: 'unknown',
          note: "This copy isn't a global npm install, so AgenticDeck won't update it.",
        };
      }
      const command = `npm install -g --prefix "${prefix}" ${spec}`;
      const modules =
        deps.platform === 'win32' ? path.join(prefix, 'node_modules') : path.join(prefix, 'lib', 'node_modules');
      if (!deps.isWritable(modules)) {
        return {
          method: 'npm',
          command,
          note: "npm's global folder isn't writable by your user. Don't use sudo npm; see the CLI's install docs.",
        };
      }
      const npm = npmRunner(prefix, deps);
      if (!npm) return { method: 'npm', command, note: 'npm was not found: run this in a terminal.' };
      return {
        method: 'npm',
        command,
        run: { file: npm.file, args: [...npm.args, 'install', '-g', '--prefix', prefix, spec] },
      };
    }
  }

  const cask = /\/caskroom\/([^/]+)\//i.exec(slashed)?.[1];
  if (cask || lower.includes('/cellar/')) {
    const name = cask ?? info.brewCask;
    return {
      method: 'homebrew',
      brewCask: name,
      command: `brew upgrade --cask ${name}`,
      note: 'Installed with Homebrew: run this in a terminal.',
    };
  }

  const home = deps.home.replace(/\\/g, '/').toLowerCase();
  const native = (env?: Record<string, string>): CliInstall => ({
    method: 'native',
    command: `${info.binary} update`,
    run: { file: binaryPath, args: ['update'], ...(env ? { env } : {}) },
  });

  if (provider === 'claude-code') {
    const launcher = found === `${home}/.local/bin/claude` || found === `${home}/.local/bin/claude.exe`;
    if (
      lower.includes('/.local/share/claude/') ||
      (launcher && deps.exists(path.join(deps.home, '.local', 'share', 'claude', 'versions')))
    ) {
      return native();
    }
  }
  if (provider === 'antigravity') {
    const localAppData = (deps.env().LOCALAPPDATA || path.join(deps.home, 'AppData', 'Local'))
      .replace(/\\/g, '/')
      .toLowerCase();
    if (
      deps.platform === 'win32'
        ? lower === `${localAppData}/agy/bin/agy.exe`
        : lower === `${home}/.local/bin/agy`
    ) {
      return native();
    }
  }
  if (provider === 'codex') {
    const codexHome = (deps.env().CODEX_HOME?.trim() || path.join(deps.home, '.codex')).replace(/\\/g, '/').toLowerCase();
    if (lower.startsWith(`${codexHome}/packages/standalone/`) || found.includes('/programs/openai/codex/')) {
      return native({ CODEX_NON_INTERACTIVE: '1' });
    }
  }

  if (deps.platform === 'linux' && /^\/(usr|opt)\/(?!local\/)/.test(lower)) {
    return {
      method: 'system',
      command: systemUpgradeCommand(provider, deps),
      note: "Installed by your system's package manager: update it there.",
    };
  }

  return {
    method: 'unknown',
    command: `${info.binary} update`,
    note: "AgenticDeck doesn't recognise how this copy was installed, so it won't update it. You can run this yourself.",
  };
}

// ---- Latest version ----

/** A version source that didn't answer: unreachable, failing for now, or no longer there. */
class SourceError extends Error {
  constructor(
    message: string,
    readonly kind: 'unreachable' | 'temporary' | 'gone'
  ) {
    super(message);
  }
}

export async function fetchLatestCliVersion(
  provider: UpdatableCli,
  install: CliInstall,
  channel: 'latest' | 'stable',
  deps: Pick<CliUpdateDeps, 'fetch' | 'platform' | 'arch'>
): Promise<string> {
  const read = async (url: string): Promise<string> => {
    let res: Response;
    try {
      res = await deps.fetch(url, {
        signal: AbortSignal.timeout(15_000),
        headers: { 'User-Agent': 'AgenticDeck' },
      });
    } catch (err) {
      throw new SourceError(errorText(err), 'unreachable');
    }
    if (!res.ok) {
      const temporary = res.status >= 500 || res.status === 429;
      throw new SourceError(`HTTP ${res.status} from ${new URL(url).host}`, temporary ? 'temporary' : 'gone');
    }
    return res.text();
  };
  const readJson = async <T>(url: string): Promise<T> => JSON.parse(await read(url)) as T;
  const version = (value: unknown): string => {
    const parsed = typeof value === 'string' ? parseCliVersion(value) : null;
    if (!parsed) throw new Error('No version in the answer.');
    return parsed;
  };

  if (install.method === 'homebrew') {
    const cask = encodeURIComponent(install.brewCask ?? CLIS[provider].brewCask).replace(/%40/g, '@');
    const data = await readJson<{ version?: string }>(`${BREW_API}/${cask}.json`);
    return version(data.version?.split(',')[0]);
  }
  if (provider === 'antigravity') {
    const system = deps.platform === 'win32' ? 'windows' : deps.platform === 'darwin' ? 'darwin' : 'linux';
    const arch = deps.arch === 'arm64' ? 'arm64' : 'amd64';
    const data = await readJson<{ version?: string }>(`${AGY_MANIFESTS_URL}/${system}_${arch}.json`);
    return version(data.version);
  }
  const fromNpm = ['npm', 'pnpm', 'bun'].includes(install.method);
  if (provider === 'claude-code') {
    if (fromNpm) {
      const tags = await readJson<Record<string, string>>(
        `${NPM_REGISTRY}/-/package/${CLIS[provider].npmPackage}/dist-tags`
      );
      return version(tags[channel]);
    }
    return version((await read(`${CLAUDE_RELEASES_URL}/${channel}`)).trim());
  }
  if (fromNpm) {
    return version((await readJson<{ version?: string }>(`${NPM_REGISTRY}/${CLIS[provider].npmPackage}/latest`)).version);
  }
  try {
    return version((await readJson<{ tag_name?: string }>(CODEX_LATEST_URL)).tag_name);
  } catch {
    return version((await readJson<{ tag_name?: string }>(CODEX_GITHUB_URL)).tag_name);
  }
}

// ---- Service ----

interface Entry {
  method: CliInstallMethod;
  currentVersion: string | null;
  latestVersion: string | null;
  command?: string;
  note?: string;
  runnable: boolean;
  /** When the latest version was last asked for (successfully or not). */
  checkedAt: number;
  checkError?: string;
  /** Antigravity's version address stopped working while we were online. */
  sourceMoved?: boolean;
  skippedVersion?: string;
  snoozedUntil?: number;
}

interface Stored {
  checkedAt: number | null;
  clis: Partial<Record<UpdatableCli, Entry>>;
}

export interface CliUpdateServiceOptions {
  /** The "check automatically" setting. */
  isEnabled?: () => boolean;
  /** Why this agent can't be updated right now (a turn is running), or null. */
  busyReason?: (provider: UpdatableCli) => string | null;
}

export class CliUpdateService {
  private deps: CliUpdateDeps;
  private stored: Stored | null = null;
  private checking: Promise<void> | null = null;
  private checkingForced = false;
  private readonly runs = new Map<UpdatableCli, CliUpdateRun>();
  private readonly listeners = new Set<() => void>();
  private readonly compat = new CliCompatCache(() => this.notifyChanged());
  private timers: Array<ReturnType<typeof setTimeout>> = [];

  constructor(
    private readonly options: CliUpdateServiceOptions = {},
    deps: Partial<CliUpdateDeps> = {}
  ) {
    this.deps = { ...defaultCliDeps(), ...deps };
  }

  /** Test hook: fake binaries, commands and network. */
  setDeps(deps: Partial<CliUpdateDeps>): void {
    this.deps = { ...this.deps, ...deps };
    this.stored = null;
    this.compat.reset();
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Tells open windows to read the state again (also after the setting changes). */
  notifyChanged(): void {
    for (const listener of this.listeners) listener();
  }

  /** Checks shortly after start and then at most once a day. */
  start(): void {
    this.stop();
    const first = setTimeout(() => void this.autoCheck(true), START_DELAY_MS);
    const tick = setInterval(() => void this.autoCheck(false), TICK_MS);
    first.unref?.();
    tick.unref?.();
    this.timers = [first, tick];
  }

  stop(): void {
    for (const timer of this.timers) clearTimeout(timer);
    this.timers = [];
  }

  /** The setting was toggled: tell the windows, and check if it was turned on. */
  settingsChanged(): void {
    this.notifyChanged();
    if (this.timers.length) void this.autoCheck(true);
  }

  /** A scheduled check: does nothing when turned off, and never throws. */
  async autoCheck(atStart: boolean): Promise<void> {
    if (this.options.isEnabled?.() === false) return;
    const { clis, checkedAt } = this.load();
    const due = checkedAt === null || this.deps.now() - checkedAt >= CHECK_EVERY_MS;
    // An update shown as available may have been installed outside the app meanwhile
    const pending = Object.values(clis).some((e) => e && (isNewer(e) || e.checkError));
    if (!atStart && !due && !pending) return;
    await this.check(false).catch(() => {});
  }

  /**
   * Reads the installed versions, and the latest ones when they are a day old
   * (`force`: now). Failures are recorded on the CLI, never thrown.
   */
  check(force: boolean): Promise<void> {
    // "Check now" during a scheduled check: that one may answer from the cache
    if (this.checking && force && !this.checkingForced) return this.checking.then(() => this.check(true));
    if (!this.checking) {
      this.checkingForced = force;
      this.checking = this.runCheck(force).finally(() => {
        this.checking = null;
        this.notifyChanged();
      });
      this.notifyChanged();
    }
    return this.checking;
  }

  private async runCheck(force: boolean): Promise<void> {
    await Promise.all(UPDATABLE_CLIS.map((provider) => this.checkOne(provider, force)));
    this.load().checkedAt = this.oldestCheck();
    this.save();
  }

  private async checkOne(provider: UpdatableCli, force: boolean): Promise<void> {
    // The binary is being replaced
    if (this.isUpdating(provider)) return;
    try {
      const found = await this.inspect(provider);
      const stored = this.load();
      if (!found) {
        delete stored.clis[provider];
        return;
      }
      const { binary, install, currentVersion, channel } = found;
      this.scheduleCompatCheck(provider, binary, currentVersion);
      const previous = stored.clis[provider];
      const age = previous ? this.deps.now() - previous.checkedAt : Infinity;
      const due =
        force ||
        !previous ||
        previous.method !== install.method ||
        age >= (previous.checkError ? RETRY_AFTER_ERROR_MS : CHECK_EVERY_MS);
      let latestVersion = previous?.latestVersion ?? null;
      let checkedAt = previous?.checkedAt ?? 0;
      let checkError = previous?.checkError;
      let sourceMoved = previous?.sourceMoved;
      if (due) {
        checkedAt = this.deps.now();
        try {
          latestVersion = await fetchLatestCliVersion(provider, install, channel, this.deps);
          checkError = undefined;
          sourceMoved = undefined;
        } catch (err) {
          checkError = `Couldn't check for a new version: ${errorText(err)}`;
          // Homebrew versions don't come from Google's address
          if (provider === 'antigravity' && install.method !== 'homebrew' && (await this.looksMoved(err))) {
            sourceMoved = true;
          }
        }
      }
      // Re-read: "Later" or "Skip" may have been clicked while this waited
      const now = stored.clis[provider];
      stored.clis[provider] = {
        method: install.method,
        currentVersion,
        latestVersion,
        command: install.command,
        note: install.note,
        runnable: Boolean(install.run),
        checkedAt,
        checkError,
        sourceMoved,
        skippedVersion: now?.skippedVersion,
        snoozedUntil: now?.snoozedUntil,
      };
    } catch {
      // Keep what was known
    }
  }

  /** Offline and server hiccups stay quiet; a missing or unreadable answer doesn't. */
  private async looksMoved(err: unknown): Promise<boolean> {
    if (!(err instanceof SourceError)) return true;
    if (err.kind !== 'unreachable') return err.kind === 'gone';
    try {
      const res = await this.deps.fetch(AGY_INSTALLER_URL, { signal: AbortSignal.timeout(10_000) });
      await res.body?.cancel();
      return res.ok;
    } catch {
      return false;
    }
  }

  private async inspect(provider: UpdatableCli) {
    const binary = this.deps.findBinary(provider);
    if (!binary) return null;
    const channel = provider === 'claude-code' ? claudeChannel(this.deps) : 'latest';
    const install = detectCliInstall(provider, binary, this.deps, channel);
    const currentVersion = await this.deps
      .versionOutput(binary)
      .then(parseCliVersion)
      .catch(() => null);
    return { binary, install, currentVersion, channel };
  }

  state(): CliUpdatesState {
    const stored = this.load();
    const enabled = this.options.isEnabled?.() !== false;
    const clis: CliUpdateStatus[] = [];
    for (const provider of UPDATABLE_CLIS) {
      const entry = stored.clis[provider];
      if (!entry) continue;
      const updateAvailable = isNewer(entry);
      const skipped = updateAvailable && entry.skippedVersion === entry.latestVersion;
      const snoozed = (entry.snoozedUntil ?? 0) > this.deps.now();
      const run = this.runs.get(provider);
      const warning = entry.sourceMoved ? movedWarning(CLIS[provider].label, entry.command) : null;
      const blocked = updateAvailable ? this.options.busyReason?.(provider) : null;
      const compat = this.compat.status(provider, entry.currentVersion);
      clis.push({
        provider,
        label: CLIS[provider].label,
        method: entry.method,
        currentVersion: entry.currentVersion,
        latestVersion: entry.latestVersion,
        updateAvailable,
        canUpdate: entry.runnable,
        ...(entry.command ? { command: entry.command } : {}),
        ...(entry.note ? { note: entry.note } : {}),
        ...(entry.checkError ? { checkError: entry.checkError } : {}),
        skipped,
        notify:
          Boolean(run) ||
          compat.missingFlags.length > 0 ||
          (enabled && !snoozed && ((updateAvailable && !skipped) || Boolean(warning))),
        ...(warning ? { warning } : {}),
        ...(blocked ? { blocked } : {}),
        ...(run ? { run: { ...run } } : {}),
        compat,
      });
    }
    return { enabled, checkedAt: stored.checkedAt, checking: this.checking !== null, clis };
  }

  /** "Later": hides the notice for a day (and clears a finished update's result). */
  later(provider: UpdatableCli): void {
    if (!this.isUpdating(provider)) this.runs.delete(provider);
    const entry = this.load().clis[provider];
    // Dismissing a finished update must not hide the next one
    if (entry && (isNewer(entry) || entry.sourceMoved)) entry.snoozedUntil = this.deps.now() + CHECK_EVERY_MS;
    this.save();
    this.notifyChanged();
  }

  /** "Skip this version": no more notices until a newer one appears. */
  skip(provider: UpdatableCli): void {
    if (!this.isUpdating(provider)) this.runs.delete(provider);
    const entry = this.load().clis[provider];
    if (entry?.latestVersion) entry.skippedVersion = entry.latestVersion;
    this.save();
    this.notifyChanged();
  }

  isUpdating(provider: string): boolean {
    return this.runs.get(provider as UpdatableCli)?.state === 'running';
  }

  /**
   * Starts the update after a click. Throws `CliUpdateError` when it can't start;
   * the returned promise (`done`) settles when the command ends.
   */
  async startUpdate(provider: UpdatableCli): Promise<{ done: Promise<void> }> {
    const info = CLIS[provider];
    this.assertCanStart(provider);
    const found = await this.inspect(provider);
    if (!found) throw new CliUpdateError(`${info.label} is not installed.`);
    const { install, currentVersion, binary } = found;
    if (!install.run) {
      const how = install.command ? ` Run: ${install.command}` : '';
      throw new CliUpdateError(`${install.note ?? "AgenticDeck can't update this copy."}${how}`);
    }
    const latest = this.load().clis[provider]?.latestVersion ?? null;
    if (!latest) throw new CliUpdateError(`No new version of ${info.label} is known. Use Check now first.`, 409);
    if (currentVersion && compareCliVersions(currentVersion, latest) >= 0) {
      const entry = this.load().clis[provider];
      if (entry) entry.currentVersion = currentVersion;
      this.save();
      this.notifyChanged();
      throw new CliUpdateError(`${info.label} ${currentVersion} is already up to date.`, 409);
    }
    const needed = await this.checkDiskSpace(provider, binary);
    // Again: a turn or another update may have started while the checks ran
    this.assertCanStart(provider);

    const run: CliUpdateRun = {
      state: 'running',
      output: `$ ${install.command}\n`,
      fromVersion: currentVersion,
    };
    this.runs.set(provider, run);
    this.notifyChanged();
    return { done: this.finishUpdate(provider, install.run, run, needed) };
  }

  private assertCanStart(provider: UpdatableCli): void {
    const other = UPDATABLE_CLIS.find((p) => this.isUpdating(p));
    if (other) throw new CliUpdateError(`${CLIS[other].label} is being updated. Try again when it finishes.`, 409);
    const busy = this.options.busyReason?.(provider);
    if (busy) throw new CliUpdateError(busy, 409);
  }

  /** Room for a second copy of the program on each volume the update writes to. */
  private async checkDiskSpace(provider: UpdatableCli, binary: string): Promise<number> {
    let size = 0;
    try {
      size = fs.statSync(this.deps.realpath(binary)).size;
    } catch {
      // Unknown size: the minimum applies
    }
    const needed = Math.max(CLI_MIN_FREE_BYTES, size * 2 + 100 * 1024 * 1024);
    for (const dir of [path.dirname(binary), os.tmpdir(), this.deps.home]) {
      const free = await this.deps.freeBytes(dir);
      if (free !== null && free < needed) {
        throw new CliUpdateError(
          `Not enough free disk space to update ${CLIS[provider].label}: ${mb(free)} free at ${dir}, about ${mb(needed)} needed. Free some space and try again.`,
          507
        );
      }
    }
    return needed;
  }

  private async finishUpdate(
    provider: UpdatableCli,
    command: CliUpdateCommand,
    run: CliUpdateRun,
    needed: number
  ): Promise<void> {
    const info = CLIS[provider];
    const append = (chunk: string) => {
      run.output = (run.output + stripAnsi(chunk).replace(/\r\n?/g, '\n')).slice(-CLI_OUTPUT_LIMIT);
    };
    let failure: string | null = null;
    try {
      const code = await this.deps.runCommand(command, append);
      if (code !== 0) failure = lastLines(run.output) || `The update ended with exit code ${code}.`;
    } catch (err) {
      failure = errorText(err);
    }

    let version: string | null = null;
    const found = await this.inspect(provider).catch(() => null);
    version = found?.currentVersion ?? null;
    const entry = this.load().clis[provider];
    if (entry && found) {
      entry.currentVersion = version;
      this.save();
      this.scheduleCompatCheck(provider, found.binary, version);
    }

    if (failure === null) {
      try {
        this.deps.refreshModels(provider);
      } catch {
        // The daily check reads the list anyway
      }
      if (!version) {
        failure = `The updater finished, but \`${info.binary} --version\` no longer answers.`;
      } else if (version === run.fromVersion) {
        failure = `The updater finished, but ${info.label} still reports ${version}. See its output below.`;
      }
    }

    if (failure !== null && isDiskFull(`${failure}\n${run.output}`)) {
      failure = `The disk is full (about ${mb(needed)} are needed). Free some space and try again.\n${failure}`;
    }
    run.state = failure === null ? 'done' : 'failed';
    if (failure !== null) run.error = failure;
    if (version) run.toVersion = version;
    this.notifyChanged();
  }

  // ---- Cache (<data>/cache/cli-updates.json) ----

  private file(): string {
    return path.join(getLocalCodeHome(), 'cache', 'cli-updates.json');
  }

  private load(): Stored {
    if (this.stored) return this.stored;
    try {
      const data = JSON.parse(fs.readFileSync(this.file(), 'utf8')) as Stored;
      if (data && typeof data.clis === 'object' && data.clis) this.stored = data;
    } catch {
      // No cache yet
    }
    return (this.stored ??= { checkedAt: null, clis: {} });
  }

  private save(): void {
    try {
      fs.mkdirSync(path.dirname(this.file()), { recursive: true });
      fs.writeFileSync(this.file(), JSON.stringify(this.load()), 'utf8');
    } catch {
      // The in-memory copy still works
    }
  }

  private scheduleCompatCheck(provider: UpdatableCli, binary: string, currentVersion: string | null): void {
    const helpOutput = this.deps.helpOutput ?? ((file: string, args: string[]) => defaultHelpOutput(file, args));
    void this.compat.scheduleCheck(provider, binary, currentVersion, {
      helpOutput,
      now: () => this.deps.now(),
    });
  }

  private oldestCheck(): number {
    const times = Object.values(this.load().clis).map((e) => e!.checkedAt);
    return times.length ? Math.min(...times) : this.deps.now();
  }
}

function isNewer(entry: Entry): boolean {
  return Boolean(
    entry.currentVersion && entry.latestVersion && compareCliVersions(entry.currentVersion, entry.latestVersion) < 0
  );
}

function movedWarning(label: string, command: string | undefined): string {
  const how = command ? ` (run: ${command})` : '';
  return `Couldn't find the latest ${label} version: Google might have moved it. Please update manually${how}.`;
}

export function isDiskFull(text: string): boolean {
  return /ENOSPC|no space left on device|not enough (disk )?space|disk (is )?full|os error (28|112)\b|espaço insuficiente|espaço suficiente/i.test(
    text
  );
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function lastLines(output: string): string {
  return output.trim().split('\n').slice(1).filter(Boolean).slice(-6).join('\n');
}

function mb(bytes: number): string {
  return `${Math.round(bytes / (1024 * 1024))} MB`;
}
