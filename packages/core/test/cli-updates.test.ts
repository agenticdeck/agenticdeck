import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AGY_INSTALLER_URL,
  AGY_MANIFESTS_URL,
  CliUpdateError,
  CliUpdateService,
  CODEX_LATEST_URL,
  compareCliVersions,
  detectCliInstall,
  fetchLatestCliVersion,
  parseCliVersion,
  type CliUpdateDeps,
  type CliUpdateServiceOptions,
  type UpdatableCli,
} from '../src/index.js';

const DAY = 24 * 60 * 60_000;
let dataDir: string;
let previousHome: string | undefined;

beforeEach(() => {
  previousHome = process.env.LOCAL_CODE_HOME;
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-cli-updates-'));
  process.env.LOCAL_CODE_HOME = dataDir;
});

afterEach(() => {
  if (previousHome === undefined) delete process.env.LOCAL_CODE_HOME;
  else process.env.LOCAL_CODE_HOME = previousHome;
  fs.rmSync(dataDir, { recursive: true, force: true });
});

const slashes = (p: string) => p.replace(/\\/g, '/');

/** Detection inputs for a pretend computer where only `files` exist. */
function machine(options: {
  platform?: NodeJS.Platform;
  home?: string;
  files?: string[];
  links?: Record<string, string>;
  readOnly?: boolean;
  env?: NodeJS.ProcessEnv;
}) {
  const platform = options.platform ?? 'linux';
  const home = options.home ?? (platform === 'win32' ? 'C:/Users/u' : '/home/u');
  const files = new Set(options.files ?? []);
  return {
    platform,
    home,
    env: () => options.env ?? {},
    findOnPath: (name: string) => {
      const hit = [...files].find((f) => f.endsWith(`/${name}`));
      return hit ?? null;
    },
    realpath: (p: string) => options.links?.[slashes(p)] ?? p,
    exists: (p: string) => files.has(slashes(p)),
    isWritable: () => !options.readOnly,
  };
}

describe('versions', () => {
  it('reads the version each CLI prints and compares them', () => {
    expect(parseCliVersion('2.1.358 (Claude Code)')).toBe('2.1.358');
    expect(parseCliVersion('codex-cli 0.180.0\n')).toBe('0.180.0');
    expect(parseCliVersion('1.6.4')).toBe('1.6.4');
    expect(parseCliVersion('command not found')).toBeNull();
    expect(compareCliVersions('2.1.9', '2.1.10')).toBeLessThan(0);
    expect(compareCliVersions('0.180.0', '0.180.0')).toBe(0);
    expect(compareCliVersions('1.0.0', '0.999.0')).toBeGreaterThan(0);
    expect(compareCliVersions('0.160.0-alpha.2', '0.160.0')).toBeLessThan(0);
    expect(compareCliVersions('0.160.0-alpha.2', '0.160.0-alpha.10')).toBeLessThan(0);
  });
});

describe('install method', () => {
  it('runs the CLI own updater for native installs', () => {
    const linux = detectCliInstall(
      'claude-code',
      '/home/u/.local/bin/claude',
      machine({ links: { '/home/u/.local/bin/claude': '/home/u/.local/share/claude/versions/2.1.0' } })
    );
    expect(linux).toMatchObject({ method: 'native', run: { args: ['update'] } });

    const windows = detectCliInstall(
      'claude-code',
      'C:/Users/u/.local/bin/claude.exe',
      machine({ platform: 'win32', files: ['C:/Users/u/.local/share/claude/versions'] })
    );
    expect(windows).toMatchObject({ method: 'native', command: 'claude update' });

    const agyWin = detectCliInstall(
      'antigravity',
      'C:/Users/u/AppData/Local/agy/bin/agy.exe',
      machine({ platform: 'win32' })
    );
    expect(agyWin).toMatchObject({ method: 'native', command: 'agy update' });
    expect(detectCliInstall('antigravity', '/home/u/.local/bin/agy', machine({})).method).toBe('native');

    const codex = detectCliInstall(
      'codex',
      '/home/u/.local/bin/codex',
      machine({ links: { '/home/u/.local/bin/codex': '/home/u/.codex/packages/standalone/releases/x/bin/codex' } }),
    );
    expect(codex.method).toBe('native');
    expect(codex.run?.env).toEqual({ CODEX_NON_INTERACTIVE: '1' });
  });

  it('installs npm copies with the npm that owns them, into the same prefix', () => {
    const windows = detectCliInstall(
      'claude-code',
      'C:/Users/u/AppData/Roaming/npm/claude.cmd',
      machine({
        platform: 'win32',
        files: [
          'C:/Users/u/AppData/Roaming/npm/node_modules/@anthropic-ai/claude-code/package.json',
          'C:/nodejs/npm.cmd',
          'C:/nodejs/node.exe',
          'C:/nodejs/node_modules/npm/bin/npm-cli.js',
        ],
      }),
      'stable'
    );
    expect(windows.method).toBe('npm');
    expect(slashes(windows.run!.file)).toBe('C:/nodejs/node.exe');
    expect(windows.run!.args.map(slashes)).toEqual([
      'C:/nodejs/node_modules/npm/bin/npm-cli.js',
      'install',
      '-g',
      '--prefix',
      'C:/Users/u/AppData/Roaming/npm',
      '@anthropic-ai/claude-code@stable',
    ]);

    const nvm = '/home/u/.nvm/versions/node/v22.0.0';
    const linux = detectCliInstall(
      'codex',
      `${nvm}/bin/codex`,
      machine({
        links: { [`${nvm}/bin/codex`]: `${nvm}/lib/node_modules/@openai/codex/bin/codex.js` },
        files: [`${nvm}/bin/npm`],
      })
    );
    expect(linux.run).toEqual({ file: `${nvm}/bin/npm`, args: ['install', '-g', '--prefix', nvm, '@openai/codex@latest'] });
  });

  it('only shows a command when it can not update safely', () => {
    const rootOwned = detectCliInstall(
      'claude-code',
      '/usr/local/bin/claude',
      machine({
        readOnly: true,
        links: { '/usr/local/bin/claude': '/usr/local/lib/node_modules/@anthropic-ai/claude-code/cli.js' },
      })
    );
    expect(rootOwned.run).toBeUndefined();
    expect(rootOwned.note).toMatch(/sudo npm/);

    const cases: Array<[UpdatableCli, string, string, string]> = [
      ['claude-code', 'C:/Users/u/AppData/Local/Microsoft/WinGet/Links/claude.exe', 'winget', 'winget upgrade --id Anthropic.ClaudeCode -e'],
      ['codex', '/opt/homebrew/Caskroom/codex/0.1.0/codex', 'homebrew', 'brew upgrade --cask codex'],
      ['claude-code', '/home/u/.local/share/pnpm/global/5/node_modules/@anthropic-ai/claude-code/cli.js', 'pnpm', 'pnpm add -g @anthropic-ai/claude-code@latest'],
      ['antigravity', '/somewhere/else/agy', 'unknown', 'agy update'],
    ];
    for (const [provider, binary, method, command] of cases) {
      const install = detectCliInstall(provider, binary, machine({}));
      expect(install, binary).toMatchObject({ method, command });
      expect(install.run, binary).toBeUndefined();
    }
    const apt = detectCliInstall('claude-code', '/usr/bin/claude', machine({ files: ['/usr/bin/apt-get'] }));
    expect(apt).toMatchObject({ method: 'system' });
    expect(apt.command).toContain('apt upgrade claude-code');
    expect(apt.run).toBeUndefined();
  });
});

/** `fetch` answering from a table; anything else is offline. */
function fakeFetch(answers: Record<string, string>) {
  return vi.fn(async (url: string | URL | Request) => {
    const body = answers[String(url)];
    if (body === undefined) throw new Error('offline');
    return new Response(body);
  }) as unknown as typeof fetch & ReturnType<typeof vi.fn>;
}

const CLAUDE_LATEST = 'https://downloads.claude.ai/claude-code-releases/latest';

describe('latest version', () => {
  it('reads each official source', async () => {
    const fetch = fakeFetch({
      'https://downloads.claude.ai/claude-code-releases/stable': '2.1.352\n',
      'https://registry.npmjs.org/-/package/@anthropic-ai/claude-code/dist-tags': '{"latest":"2.1.358","stable":"2.1.352"}',
      [`${AGY_MANIFESTS_URL}/windows_amd64.json`]: '{"version":"1.6.4"}',
      [`${AGY_MANIFESTS_URL}/linux_arm64.json`]: '{"version":"1.6.5"}',
      [CODEX_LATEST_URL]: '{"tag_name":"rust-v0.180.0"}',
      'https://registry.npmjs.org/@openai/codex/latest': '{"version":"0.179.0"}',
      'https://formulae.brew.sh/api/cask/antigravity-cli.json': '{"version":"1.6.3,4620"}',
    });
    const win = { fetch, platform: 'win32' as const, arch: 'x64' };
    const latest = (p: UpdatableCli, method: 'native' | 'npm' | 'homebrew', deps: typeof win | { fetch: typeof fetch; platform: 'linux'; arch: string } = win) =>
      fetchLatestCliVersion(p, { method }, p === 'claude-code' && method === 'native' ? 'stable' : 'latest', deps);
    expect(await latest('claude-code', 'native')).toBe('2.1.352');
    expect(await latest('claude-code', 'npm')).toBe('2.1.358');
    expect(await latest('antigravity', 'native')).toBe('1.6.4');
    expect(await latest('antigravity', 'native', { fetch, platform: 'linux', arch: 'arm64' })).toBe('1.6.5');
    expect(await latest('antigravity', 'homebrew')).toBe('1.6.3');
    expect(await latest('codex', 'native')).toBe('0.180.0');
    expect(await latest('codex', 'npm')).toBe('0.179.0');
    await expect(latest('claude-code', 'native', { fetch: fakeFetch({}), platform: 'linux', arch: 'x64' })).rejects.toThrow();
  });
});

/** A computer with a native Claude Code, whose version and published version the test controls. */
function fixture(options: CliUpdateServiceOptions = {}, overrides: Partial<CliUpdateDeps> = {}) {
  const state = { installed: '2.1.0', latest: '2.1.5', now: 1_000_000_000, online: true };
  const fetch = vi.fn(async (url: string | URL | Request) => {
    if (!state.online || String(url) !== CLAUDE_LATEST) throw new Error('offline');
    return new Response(state.latest);
  });
  const runCommand = vi.fn(async (_command: unknown, onOutput: (s: string) => void) => {
    onOutput('Downloading…\n');
    state.installed = state.latest;
    return 0;
  });
  const refreshModels = vi.fn();
  const deps: Partial<CliUpdateDeps> = {
    ...machine({ links: { '/home/u/.local/bin/claude': '/home/u/.local/share/claude/versions/x' } }),
    findBinary: (p) => (p === 'claude-code' ? '/home/u/.local/bin/claude' : null),
    readFile: () => {
      throw new Error('no settings');
    },
    versionOutput: async () => `${state.installed} (Claude Code)`,
    runCommand: runCommand as unknown as CliUpdateDeps['runCommand'],
    fetch: fetch as unknown as typeof globalThis.fetch,
    freeBytes: async () => 50e9,
    now: () => state.now,
    refreshModels,
    ...overrides,
  };
  const service = () => new CliUpdateService(options, deps);
  return { state, fetch, runCommand, refreshModels, service };
}

const claude = (service: CliUpdateService) => service.state().clis[0];

describe('checking', () => {
  it('lists only installed CLIs, asks at most once a day and caches under <data>/cache', async () => {
    const { state, fetch, service } = fixture();
    const first = service();
    await first.autoCheck(true);
    expect(first.state().clis.map((c) => c.provider)).toEqual(['claude-code']);
    expect(claude(first)).toMatchObject({ currentVersion: '2.1.0', latestVersion: '2.1.5', notify: true, canUpdate: true });
    expect(fs.existsSync(path.join(dataDir, 'cache', 'cli-updates.json'))).toBe(true);

    const restarted = service();
    await restarted.autoCheck(true);
    expect(fetch).toHaveBeenCalledTimes(1);
    state.now += DAY + 1;
    await restarted.autoCheck(false);
    expect(fetch).toHaveBeenCalledTimes(2);
    await restarted.check(true);
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('notices an update installed outside the app', async () => {
    const { state, service } = fixture();
    const s = service();
    await s.check(false);
    state.installed = '2.1.5';
    await s.autoCheck(false);
    expect(claude(s)).toMatchObject({ currentVersion: '2.1.5', updateAvailable: false, notify: false });
  });

  it('stays quiet when offline, keeps the last answer and retries later', async () => {
    const { state, fetch, service } = fixture();
    state.online = false;
    const s = service();
    await expect(s.autoCheck(true)).resolves.toBeUndefined();
    expect(claude(s)).toMatchObject({ latestVersion: null, notify: false });
    expect(claude(s).checkError).toMatch(/offline/);
    await s.check(false);
    expect(fetch).toHaveBeenCalledTimes(1);
    state.online = true;
    state.now += 60 * 60_000 + 1;
    await s.autoCheck(false);
    expect(claude(s)).toMatchObject({ latestVersion: '2.1.5', notify: true });
    expect(claude(s).checkError).toBeUndefined();
  });

  it('forces a new lookup when Check now lands during a scheduled check', async () => {
    const { fetch, service } = fixture();
    await service().check(false);
    const s = service();
    await Promise.all([s.check(false), s.check(true)]);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('does nothing automatically when turned off, but Check now still works', async () => {
    const { fetch, service } = fixture({ isEnabled: () => false });
    const s = service();
    await s.autoCheck(true);
    expect(fetch).not.toHaveBeenCalled();
    await s.check(true);
    expect(claude(s)).toMatchObject({ updateAvailable: true, notify: false });
  });

  it('honours Later for a day and Skip this version until a newer one', async () => {
    const { state, service } = fixture();
    const s = service();
    await s.check(false);
    s.later('claude-code');
    expect(claude(s).notify).toBe(false);
    state.now += DAY + 1;
    expect(claude(s).notify).toBe(true);

    s.skip('claude-code');
    expect(claude(service())).toMatchObject({ skipped: true, notify: false });
    state.latest = '2.1.6';
    await s.check(true);
    expect(claude(s)).toMatchObject({ skipped: false, notify: true, latestVersion: '2.1.6' });
  });
});

describe('Antigravity version address moved', () => {
  /** A native `agy` whose manifest and installer answers the test controls. */
  function agy() {
    const answer = { manifest: 200 as number | 'offline', body: '{"version":"1.6.4"}', installerUp: true };
    const fetch = vi.fn(async (url: string | URL | Request) => {
      if (String(url) === AGY_INSTALLER_URL) {
        if (!answer.installerUp) throw new Error('offline');
        return new Response('#!/bin/sh');
      }
      if (answer.manifest === 'offline') throw new Error('fetch failed');
      return new Response(answer.body, { status: answer.manifest });
    });
    let now = 1_000_000_000;
    const service = new CliUpdateService(
      {},
      {
        ...machine({}),
        arch: 'x64',
        findBinary: (p) => (p === 'antigravity' ? '/home/u/.local/bin/agy' : null),
        versionOutput: async () => '1.6.4',
        fetch: fetch as unknown as typeof globalThis.fetch,
        now: () => now,
      }
    );
    const check = async () => {
      await service.check(true);
      return service.state().clis[0];
    };
    return { answer, service, check, advance: (ms: number) => (now += ms) };
  }

  it('warns to update manually when the address is gone, unreadable or unreachable while online', async () => {
    for (const broken of [{ manifest: 404 }, { body: '<html>moved</html>' }, { manifest: 'offline' as const }]) {
      const { answer, check } = agy();
      Object.assign(answer, broken);
      const cli = await check();
      expect(cli.warning, JSON.stringify(broken)).toMatch(/Google might have moved it.*update manually \(run: agy update\)/);
      expect(cli.notify).toBe(true);
      fs.rmSync(path.join(dataDir, 'cache'), { recursive: true, force: true });
    }
  });

  it('stays quiet when offline or the server is failing for a moment', async () => {
    const { answer, check } = agy();
    Object.assign(answer, { manifest: 'offline', installerUp: false });
    expect(await check()).toMatchObject({ notify: false });
    expect((await check()).warning).toBeUndefined();
    answer.manifest = 503;
    expect((await check()).warning).toBeUndefined();
  });

  it('can be dismissed for a day and disappears once the check works again', async () => {
    const { answer, service, check, advance } = agy();
    answer.manifest = 404;
    await check();
    service.later('antigravity');
    expect(service.state().clis[0].notify).toBe(false);
    advance(DAY + 1);
    expect(service.state().clis[0].notify).toBe(true);
    answer.manifest = 200;
    const fixed = await check();
    expect(fixed.warning).toBeUndefined();
    expect(fixed.notify).toBe(false);
  });
});

describe('updating', () => {
  async function checked(options?: CliUpdateServiceOptions, overrides?: Partial<CliUpdateDeps>) {
    const f = fixture(options, overrides);
    const s = f.service();
    await s.check(false);
    return { ...f, s };
  }

  async function status(promise: Promise<unknown>): Promise<number> {
    const err = await promise.then(
      () => null,
      (e: unknown) => e
    );
    expect(err).toBeInstanceOf(CliUpdateError);
    return (err as CliUpdateError).status;
  }

  it('runs the fixed command, re-reads the version and refreshes the model list', async () => {
    const { s, runCommand, refreshModels } = await checked();
    const { done } = await s.startUpdate('claude-code');
    await done;
    expect(runCommand.mock.calls[0][0]).toEqual({ file: '/home/u/.local/bin/claude', args: ['update'] });
    expect(claude(s)).toMatchObject({
      currentVersion: '2.1.5',
      updateAvailable: false,
      run: { state: 'done', fromVersion: '2.1.0', toVersion: '2.1.5' },
    });
    expect(claude(s).run!.output).toContain('Downloading');
    expect(refreshModels).toHaveBeenCalledWith('claude-code');
  });

  it('waits while the agent has a turn running', async () => {
    let busy: string | null = 'a turn is running';
    const { s, runCommand } = await checked({ busyReason: () => busy });
    expect(claude(s).blocked).toBe('a turn is running');
    expect(await status(s.startUpdate('claude-code'))).toBe(409);
    expect(runCommand).not.toHaveBeenCalled();
    busy = null;
    await (await s.startUpdate('claude-code')).done;
    expect(runCommand).toHaveBeenCalledOnce();
  });

  it('refuses to start without enough disk space', async () => {
    const { s, runCommand } = await checked({}, { freeBytes: async () => 10 * 1024 * 1024 });
    await expect(s.startUpdate('claude-code')).rejects.toThrow(/Not enough free disk space.*10 MB free/);
    expect(await status(s.startUpdate('claude-code'))).toBe(507);
    expect(runCommand).not.toHaveBeenCalled();
  });

  it('says the disk is full when the updater hits ENOSPC, keeping the real error', async () => {
    const { s, refreshModels } = await checked(
      {},
      {
        runCommand: async (_c, onOutput) => {
          onOutput("Error: ENOSPC: no space left on device, write\n");
          return 1;
        },
      }
    );
    await (await s.startUpdate('claude-code')).done;
    expect(claude(s).run!.state).toBe('failed');
    expect(claude(s).run!.error).toMatch(/^The disk is full/);
    expect(claude(s).run!.error).toContain('ENOSPC');
    expect(refreshModels).not.toHaveBeenCalled();
    expect(claude(s).notify).toBe(true);
  });

  it('reports a failure when the version did not change', async () => {
    const { s } = await checked({}, { runCommand: async () => 0 });
    await (await s.startUpdate('claude-code')).done;
    expect(claude(s).run).toMatchObject({ state: 'failed' });
    expect(claude(s).run!.error).toMatch(/still reports 2\.1\.0/);
  });

  it('allows one update at a time', async () => {
    let finish!: (code: number) => void;
    const { s } = await checked({}, { runCommand: () => new Promise((resolve) => (finish = resolve)) });
    const { done } = await s.startUpdate('claude-code');
    expect(s.isUpdating('claude-code')).toBe(true);
    expect(await status(s.startUpdate('claude-code'))).toBe(409);
    finish(0);
    await done;
    expect(s.isUpdating('claude-code')).toBe(false);
  });

  it('does not run anything for package-manager installs or when already up to date', async () => {
    const winget = await checked({}, { findBinary: (p) => (p === 'claude-code' ? '/x/Microsoft/WinGet/Links/claude' : null) });
    await expect(winget.s.startUpdate('claude-code')).rejects.toThrow(/winget upgrade/);
    expect(winget.runCommand).not.toHaveBeenCalled();

    const current = await checked();
    current.state.installed = '2.1.5';
    expect(await status(current.s.startUpdate('claude-code'))).toBe(409);
    expect(current.runCommand).not.toHaveBeenCalled();
  });
});
