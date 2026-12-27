import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { promisify } from 'node:util';
import { findBinaryInPath, getAugmentedEnv } from '../config/env.js';
import type { CliAuthProvider, CliLoginSessionState } from '../types/index.js';
import { forgetProviderModels } from './cli-models.js';
import { findCodexBinary } from './codex-files.js';

const execFileAsync = promisify(execFile);

const MAX_OUTPUT_CHARS = 12_000;
const LOGIN_TIMEOUT_MS = 5 * 60 * 1000;

const CLI_BINARIES: Record<CliAuthProvider, { name: string; label: string }> = {
  'claude-code': { name: 'claude', label: 'Claude Code CLI' },
  antigravity: { name: 'agy', label: 'Antigravity CLI' },
  codex: { name: 'codex', label: 'Codex CLI' },
};

function findCli(provider: CliAuthProvider, env: NodeJS.ProcessEnv): string | null {
  return provider === 'codex' ? findCodexBinary(env) : findBinaryInPath(CLI_BINARIES[provider].name, env);
}

function loginArgs(provider: CliAuthProvider, options: StartCliLoginOptions): string[] {
  if (provider === 'claude-code') return ['auth', 'login', ...(options.console ? ['--console'] : [])];
  // Codex prints a link and a one-time code to type in any browser
  if (provider === 'codex') return ['login', ...(options.noBrowser ? ['--device-auth'] : [])];
  return ['login', ...(options.noBrowser ? ['--no-browser'] : [])];
}

export interface StartCliLoginOptions {
  noBrowser?: boolean;
  console?: boolean;
  /** Test/override hook for spawning a custom binary */
  binaryOverride?: string;
  /** Test/override hook for spawning custom args */
  argsOverride?: string[];
}

interface ActiveLoginEntry {
  child: ChildProcess | null;
  timeout: ReturnType<typeof setTimeout> | null;
  state: CliLoginSessionState;
}

export function stripAnsi(text: string): string {
  return text
    .replace(/\x1B(?:\][^\x07\x1B]*(?:\x07|\x1B\\)|\[[0-?]*[ -/]*[@-~])/g, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n');
}

export function extractFirstAuthUrl(text: string): string | null {
  const match = text.match(/https:\/\/[^\s<>"'`]+/i);
  if (!match) return null;
  return match[0].replace(/[),.;:\]]+$/, '');
}

function killProcessTree(child: ChildProcess): void {
  try {
    if (process.platform === 'win32' && child.pid) {
      execFileSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
    } else {
      child.kill('SIGTERM');
    }
  } catch {
    try {
      child.kill();
    } catch {
      // Ignore kill error
    }
  }
}

function createIdleState(provider: CliAuthProvider): CliLoginSessionState {
  return {
    provider,
    status: 'idle',
    authUrl: null,
    needsCodeInput: false,
    output: '',
    error: null,
  };
}

/**
 * Manages in-app interactive OAuth login & logout flows for local coding CLIs
 * (`claude auth login` and `agy login` / `agy login --no-browser`) over standard
 * pipes without opening an external PowerShell/Konsole window or requiring native PTY addons.
 */
export class CliAuthManager {
  private readonly entries = new Map<CliAuthProvider, ActiveLoginEntry>();

  private getOrCreateEntry(provider: CliAuthProvider): ActiveLoginEntry {
    let entry = this.entries.get(provider);
    if (!entry) {
      entry = {
        child: null,
        timeout: null,
        state: createIdleState(provider),
      };
      this.entries.set(provider, entry);
    }
    return entry;
  }

  getState(provider: CliAuthProvider): CliLoginSessionState {
    const entry = this.getOrCreateEntry(provider);
    return { ...entry.state };
  }

  startLogin(provider: CliAuthProvider, options: StartCliLoginOptions = {}): CliLoginSessionState {
    this.cancelLogin(provider);
    const entry = this.getOrCreateEntry(provider);

    const env = { ...getAugmentedEnv() };
    delete env.CLAUDECODE;
    const { name: binaryName, label } = CLI_BINARIES[provider];
    const binaryPath = options.binaryOverride ?? findCli(provider, env);

    if (!binaryPath) {
      const installHint = `${label} (\`${binaryName}\`) was not found in PATH. Install it first, then click Refresh.`;
      entry.state = {
        provider,
        status: 'error',
        authUrl: null,
        needsCodeInput: false,
        output: '',
        error: installHint,
      };
      return { ...entry.state };
    }

    const args = options.argsOverride ?? loginArgs(provider, options);

    const child = spawn(binaryPath, args, {
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });

    entry.child = child;
    entry.state = {
      provider,
      status: 'running',
      authUrl: null,
      // Codex's device code is typed in the browser, not here
      needsCodeInput: Boolean(options.noBrowser) && provider !== 'codex',
      output: `$ ${binaryName} ${args.join(' ')}\n`,
      error: null,
      startedAt: Date.now(),
    };

    const appendOutput = (chunk: string) => {
      if (entry.child !== child) return;
      const clean = stripAnsi(chunk);
      if (!clean) return;

      let next = entry.state.output + clean;
      if (next.length > MAX_OUTPUT_CHARS) {
        next = next.slice(-MAX_OUTPUT_CHARS);
      }
      entry.state.output = next;

      if (!entry.state.authUrl) {
        const url = extractFirstAuthUrl(next);
        if (url) {
          entry.state.authUrl = url;
        }
      }

      if (
        provider !== 'codex' &&
        !entry.state.needsCodeInput &&
        /paste|authorization code|auth code|enter.*code|copy.*code|press enter|token:/i.test(clean)
      ) {
        entry.state.needsCodeInput = true;
      }
    };

    child.stdout?.on('data', (buf: Buffer) => appendOutput(buf.toString('utf8')));
    child.stderr?.on('data', (buf: Buffer) => appendOutput(buf.toString('utf8')));

    entry.timeout = setTimeout(() => {
      if (entry.child !== child) return;
      killProcessTree(child);
      entry.child = null;
      entry.timeout = null;
      entry.state.status = 'error';
      entry.state.error = 'Sign-in timed out after 5 minutes. Click Sign in to try again.';
    }, LOGIN_TIMEOUT_MS);

    child.on('error', (err) => {
      if (entry.child !== child) return;
      if (entry.timeout) clearTimeout(entry.timeout);
      entry.timeout = null;
      entry.child = null;
      entry.state.status = 'error';
      entry.state.error = err.message;
    });

    child.on('close', (code) => {
      if (entry.child !== child) return;
      if (entry.timeout) clearTimeout(entry.timeout);
      entry.timeout = null;
      entry.child = null;

      if (code === 0) {
        entry.state.status = 'success';
        entry.state.error = null;
        forgetProviderModels(provider); // another account may offer other models
      } else {
        entry.state.status = 'error';
        const lines = entry.state.output
          .split('\n')
          .map((l) => l.trim())
          .filter((l) => l.length > 0 && !l.startsWith('$ ') && !l.startsWith('[AgenticDeck]'));
        entry.state.error =
          lines[lines.length - 1] || `Sign-in process exited with code ${code ?? 'unknown'}.`;
      }
    });

    return { ...entry.state };
  }

  submitCode(provider: CliAuthProvider, code: string): CliLoginSessionState {
    const entry = this.getOrCreateEntry(provider);
    if (!entry.child || entry.state.status !== 'running') {
      throw new Error('No active sign-in flow is running for this provider.');
    }
    const stdin = entry.child.stdin;
    if (!stdin || stdin.destroyed || !stdin.writable) {
      throw new Error('The sign-in process is no longer accepting input.');
    }

    const trimmed = code.trim();
    stdin.write(`${trimmed}\n`, 'utf8');
    entry.state.output += trimmed
      ? '[AgenticDeck] Submitted code to CLI...\n'
      : '[AgenticDeck] Sent Enter to CLI...\n';
    if (entry.state.output.length > MAX_OUTPUT_CHARS) {
      entry.state.output = entry.state.output.slice(-MAX_OUTPUT_CHARS);
    }

    return { ...entry.state };
  }

  cancelLogin(provider: CliAuthProvider): CliLoginSessionState {
    const entry = this.getOrCreateEntry(provider);
    if (entry.timeout) {
      clearTimeout(entry.timeout);
      entry.timeout = null;
    }
    if (entry.child) {
      const childToKill = entry.child;
      entry.child = null;
      killProcessTree(childToKill);
    }
    entry.state = createIdleState(provider);
    return { ...entry.state };
  }

  async logout(provider: CliAuthProvider): Promise<{ ok: boolean; output: string }> {
    this.cancelLogin(provider);
    const env = { ...getAugmentedEnv() };
    delete env.CLAUDECODE;
    const binaryName = CLI_BINARIES[provider].name;
    const binaryPath = findCli(provider, env);
    if (!binaryPath) {
      return { ok: false, output: `${binaryName} CLI was not found in PATH.` };
    }

    const args = provider === 'claude-code' ? ['auth', 'logout'] : ['logout'];
    try {
      const { stdout, stderr } = await execFileAsync(binaryPath, args, {
        env,
        timeout: 8000,
        windowsHide: true,
      });
      forgetProviderModels(provider);
      return {
        ok: true,
        output: stripAnsi(`${stdout}\n${stderr}`).trim() || 'Signed out.',
      };
    } catch (err) {
      const e = err as { stdout?: string; stderr?: string; message?: string };
      const msg = stripAnsi(`${e.stdout ?? ''}\n${e.stderr ?? ''}`).trim() || e.message || 'Logout failed.';
      return { ok: false, output: msg };
    }
  }

  disposeAll(): void {
    for (const provider of this.entries.keys()) {
      this.cancelLogin(provider);
    }
  }
}
