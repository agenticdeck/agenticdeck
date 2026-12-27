import type { CliInstallState, UpdatableCli } from '../types/index.js';
import { stripAnsi } from './cli-auth-manager.js';
import {
  CLI_MIN_FREE_BYTES,
  CLI_OUTPUT_LIMIT,
  CliUpdateError,
  defaultCliDeps,
  isDiskFull,
  type CliUpdateCommand,
  type CliUpdateDeps,
} from './cli-updates.js';

/**
 * Installs a missing agent CLI with its vendor's official installer. Nothing runs
 * without `start` (a click), and only the commands listed here are ever run.
 * - Claude Code: https://code.claude.com/docs/en/setup
 * - Antigravity: https://antigravity.google/cli
 * - Codex: https://github.com/openai/codex (standalone installer, no npm or Node)
 */
const INSTALLERS: Record<
  UpdatableCli,
  { binary: string; shell: 'bash' | 'sh'; unixUrl: string; windowsUrl: string; env?: Record<string, string> }
> = {
  'claude-code': {
    binary: 'claude',
    shell: 'bash',
    unixUrl: 'https://claude.ai/install.sh',
    windowsUrl: 'https://claude.ai/install.ps1',
  },
  antigravity: {
    binary: 'agy',
    shell: 'bash',
    unixUrl: 'https://antigravity.google/cli/install.sh',
    windowsUrl: 'https://antigravity.google/cli/install.ps1',
  },
  codex: {
    binary: 'codex',
    shell: 'sh',
    unixUrl: 'https://chatgpt.com/codex/install.sh',
    windowsUrl: 'https://chatgpt.com/codex/install.ps1',
    // No questions, and don't open Codex when it finishes
    env: { CODEX_NON_INTERACTIVE: '1' },
  },
};

export function cliInstallCommand(
  provider: UpdatableCli,
  platform: NodeJS.Platform
): { command: string; run: CliUpdateCommand } {
  const { shell, unixUrl, windowsUrl, env } = INSTALLERS[provider];
  if (platform === 'win32') {
    const command = `irm ${windowsUrl} | iex`;
    // Without the progress bar Windows PowerShell downloads far faster
    const script = `$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'; ${command}`;
    const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script];
    return { command, run: { file: 'powershell.exe', args, env } };
  }
  const command = `curl -fsSL ${unixUrl} | ${shell}`;
  // pipefail: a failed download must not count as a successful install
  return { command, run: { file: 'bash', args: ['-c', `set -o pipefail; ${command}`], env } };
}

export type CliInstallDeps = Pick<
  CliUpdateDeps,
  'platform' | 'home' | 'findBinary' | 'runCommand' | 'freeBytes' | 'refreshModels'
>;

export class CliInstallService {
  private deps: CliInstallDeps;
  private readonly runs = new Map<UpdatableCli, NonNullable<CliInstallState['run']>>();

  constructor(
    private readonly options: { onInstalled?: (provider: UpdatableCli) => void } = {},
    deps: Partial<CliInstallDeps> = {}
  ) {
    this.deps = { ...defaultCliDeps(), ...deps };
  }

  /** Test hook: fake binaries and commands. */
  setDeps(deps: Partial<CliInstallDeps>): void {
    this.deps = { ...this.deps, ...deps };
  }

  state(provider: UpdatableCli): CliInstallState {
    const run = this.runs.get(provider);
    return {
      provider,
      command: cliInstallCommand(provider, this.deps.platform).command,
      run: run && { ...run },
    };
  }

  /** Starts the installer and returns at once; follow it with `state`. */
  async start(provider: UpdatableCli): Promise<CliInstallState> {
    const { binary } = INSTALLERS[provider];
    if (this.runs.get(provider)?.state === 'running') {
      throw new CliUpdateError(`\`${binary}\` is already being installed.`, 409);
    }
    if (this.deps.findBinary(provider)) {
      throw new CliUpdateError(`\`${binary}\` is already installed. Click Refresh.`, 409);
    }
    const { command, run: installer } = cliInstallCommand(provider, this.deps.platform);
    const run: NonNullable<CliInstallState['run']> = { state: 'running', output: `> ${command}\n` };
    // Claimed before the first await, so a second click can't start another one
    this.runs.set(provider, run);
    const free = await this.deps.freeBytes(this.deps.home);
    if (free !== null && free < CLI_MIN_FREE_BYTES) {
      this.runs.delete(provider);
      throw new CliUpdateError('Not enough free disk space to install (500 MB needed).', 507);
    }
    void this.finish(provider, installer, run);
    return this.state(provider);
  }

  private async finish(
    provider: UpdatableCli,
    installer: CliUpdateCommand,
    run: NonNullable<CliInstallState['run']>
  ): Promise<void> {
    const { binary } = INSTALLERS[provider];
    let error: string | undefined;
    try {
      const code = await this.deps.runCommand(installer, (chunk) => {
        run.output = (run.output + stripAnsi(chunk)).slice(-CLI_OUTPUT_LIMIT);
      });
      if (isDiskFull(run.output) && code !== 0) error = 'The disk is full.';
      else if (code !== 0) error = `The installer failed (exit code ${code ?? 'unknown'}).`;
      else if (!this.deps.findBinary(provider)) {
        error = `The installer finished, but \`${binary}\` still wasn't found.`;
      }
    } catch (err) {
      error = `Couldn't run the installer: ${err instanceof Error ? err.message : String(err)}`;
    }
    run.error = error;
    run.state = error ? 'failed' : 'done';
    if (error) return;
    this.deps.refreshModels(provider);
    this.options.onInstalled?.(provider);
  }
}
