import { describe, expect, it, vi } from 'vitest';
import {
  cliInstallCommand,
  CliInstallService,
  type CliInstallDeps,
  type CliUpdateCommand,
  type UpdatableCli,
} from '../src/index.js';

/** A pretend computer with no CLI; the installer runs until `finish` is called. */
function setup(overrides: Partial<CliInstallDeps> = {}) {
  const fake = {
    installed: false,
    print: (_chunk: string) => {},
    finish: (_code: number) => {},
    installs: [] as UpdatableCli[],
  };
  const deps: Partial<CliInstallDeps> = {
    platform: 'linux',
    home: '/home/u',
    findBinary: () => (fake.installed ? '/home/u/.local/bin/agy' : null),
    runCommand: vi.fn(
      (_command: CliUpdateCommand, onOutput: (chunk: string) => void) =>
        new Promise<number>((resolve) => {
          fake.print = onOutput;
          fake.finish = resolve;
        })
    ),
    freeBytes: async () => 50e9,
    refreshModels: vi.fn(),
    ...overrides,
  };
  const service = new CliInstallService({ onInstalled: (p) => fake.installs.push(p) }, deps);
  return { service, fake, deps };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('install commands', () => {
  it('pipes the official script into the shell, failing when the download fails', () => {
    expect(cliInstallCommand('claude-code', 'linux')).toEqual({
      command: 'curl -fsSL https://claude.ai/install.sh | bash',
      run: {
        file: 'bash',
        args: ['-c', 'set -o pipefail; curl -fsSL https://claude.ai/install.sh | bash'],
        env: undefined,
      },
    });
    expect(cliInstallCommand('antigravity', 'darwin').command).toBe(
      'curl -fsSL https://antigravity.google/cli/install.sh | bash'
    );
  });

  it('installs Codex without npm and without questions', () => {
    for (const platform of ['linux', 'win32'] as const) {
      const { command, run } = cliInstallCommand('codex', platform);
      expect(command).toContain('https://chatgpt.com/codex/install.');
      expect(command).not.toContain('npm');
      expect(run.env).toEqual({ CODEX_NON_INTERACTIVE: '1' });
    }
  });

  it('uses PowerShell on Windows', () => {
    const { command, run } = cliInstallCommand('antigravity', 'win32');
    expect(command).toBe('irm https://antigravity.google/cli/install.ps1 | iex');
    expect(run.file).toBe('powershell.exe');
    expect(run.args.at(-1)).toContain(command);
  });
});

describe('CliInstallService', () => {
  it('shows the command, runs it once and reports success', async () => {
    const { service, fake, deps } = setup();
    expect(service.state('antigravity')).toEqual({
      provider: 'antigravity',
      command: 'curl -fsSL https://antigravity.google/cli/install.sh | bash',
      run: undefined,
    });

    const first = service.start('antigravity');
    await expect(service.start('antigravity')).rejects.toMatchObject({ status: 409 });
    expect((await first).run?.state).toBe('running');
    expect(deps.runCommand).toHaveBeenCalledTimes(1);

    fake.print('\u001b[32mDownloading\u001b[0m\n');
    expect(service.state('antigravity').run?.output).toContain('Downloading\n');
    fake.installed = true;
    fake.finish(0);
    await settle();
    expect(service.state('antigravity').run).toMatchObject({ state: 'done', error: undefined });
    expect(deps.refreshModels).toHaveBeenCalledWith('antigravity');
    expect(fake.installs).toEqual(['antigravity']);
  });

  it('reports a failed installer, and one that leaves no binary behind', async () => {
    const { service, fake } = setup();
    await service.start('antigravity');
    fake.finish(22);
    await settle();
    expect(service.state('antigravity').run).toMatchObject({
      state: 'failed',
      error: 'The installer failed (exit code 22).',
    });

    await service.start('antigravity');
    fake.finish(0);
    await settle();
    expect(service.state('antigravity').run?.error).toContain("`agy` still wasn't found");
    expect(fake.installs).toEqual([]);
  });

  it('reports a shell that cannot be started', async () => {
    const { service } = setup({ runCommand: async () => Promise.reject(new Error('spawn bash ENOENT')) });
    await service.start('codex');
    await settle();
    expect(service.state('codex').run?.error).toBe("Couldn't run the installer: spawn bash ENOENT");
  });

  it('runs nothing when already installed or the disk is nearly full', async () => {
    const installed = setup({ findBinary: () => '/usr/bin/claude' });
    await expect(installed.service.start('claude-code')).rejects.toMatchObject({ status: 409 });
    expect(installed.deps.runCommand).not.toHaveBeenCalled();

    const full = setup({ freeBytes: async () => 1000 });
    await expect(full.service.start('claude-code')).rejects.toMatchObject({ status: 507 });
    expect(full.deps.runCommand).not.toHaveBeenCalled();
    expect(full.service.state('claude-code').run).toBeUndefined();
  });
});
