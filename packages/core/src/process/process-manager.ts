import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import type { EnvHygieneOptions, ManagedProcessInfo, SandboxConfig } from '../types/index.js';
import {
  cleanupSandboxCommand,
  sandboxProcessNetworkNote,
  wrapShellCommandForSandbox,
  type WrapShellCommandOptions,
} from './sandbox.js';

export type ProcessEvent =
  | { type: 'process_started'; process: ManagedProcessInfo }
  | { type: 'process_updated'; process: ManagedProcessInfo }
  | { type: 'process_output'; processId: string; workspacePath: string; chunk: string }
  | { type: 'process_exited'; process: ManagedProcessInfo };

interface InternalProcess {
  info: ManagedProcessInfo;
  child: ChildProcess;
  logs: string[];
  detached: boolean;
  containerCleanup?: () => Promise<void>;
}

const URL_REGEX = /https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]):\d{2,5}(?:\/[^\s'"<>]*)?/i;

export function detectLocalUrl(text: string): string | null {
  // Strip ANSI escape codes first
  const clean = text.replace(/\x1b\[[0-9;]*m/g, '');
  const match = clean.match(URL_REGEX);
  if (!match) return null;
  return match[0].replace('0.0.0.0', 'localhost').replace('[::1]', 'localhost');
}

export class ProcessManager {
  private readonly processes = new Map<string, InternalProcess>();
  private readonly listeners = new Set<(event: ProcessEvent) => void>();
  private readonly maxLogLines = 300;

  subscribe(listener: (event: ProcessEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(event: ProcessEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Ignore broken listener
      }
    }
  }

  start(options: {
    workspacePath: string;
    command: string;
    name?: string;
    cwd?: string;
    sandbox?: SandboxConfig;
    envHygiene?: EnvHygieneOptions | boolean;
    sandboxOptions?: Omit<WrapShellCommandOptions, 'baseEnv' | 'extraEnv' | 'envHygiene'>;
  }): ManagedProcessInfo {
    const id = `proc_${crypto.randomUUID().slice(0, 8)}`;
    const cwd = options.cwd ?? options.workspacePath;
    const prepared = wrapShellCommandForSandbox(options.command, cwd, options.sandbox, {
      baseEnv: process.env,
      extraEnv: { FORCE_COLOR: '0', BROWSER: 'none' },
      envHygiene: options.envHygiene,
      ...options.sandboxOptions,
    });
    const detached = !prepared.shell && process.platform !== 'win32';
    const child = prepared.shell
      ? spawn(prepared.command, {
          cwd: prepared.cwd,
          shell: true,
          env: prepared.env,
          windowsHide: true,
        })
      : spawn(prepared.command, prepared.args, {
          cwd: prepared.cwd,
          shell: false,
          env: prepared.env,
          windowsHide: true,
          detached,
        });

    const sandboxNote = sandboxProcessNetworkNote(options.sandbox);
    const info: ManagedProcessInfo = {
      id,
      workspacePath: options.workspacePath,
      name: options.name?.trim() || options.command.slice(0, 32),
      command: options.command,
      cwd,
      pid: child.pid ?? null,
      status: 'running',
      detectedUrl: null,
      exitCode: null,
      startedAt: Date.now(),
      ...(sandboxNote ? { sandboxNote } : {}),
    };

    const entry: InternalProcess = {
      info,
      child,
      logs: [],
      detached,
      containerCleanup: prepared.containerName ? () => cleanupSandboxCommand(prepared) : undefined,
    };
    this.processes.set(id, entry);
    this.emit({ type: 'process_started', process: { ...info } });

    const appendOutput = (buf: Buffer) => {
      const chunk = buf.toString('utf8');
      const lines = chunk.split(/\r?\n/);
      for (const line of lines) {
        if (line.length === 0) continue;
        entry.logs.push(line);
        if (entry.logs.length > this.maxLogLines) {
          entry.logs.shift();
        }
      }

      if (!entry.info.detectedUrl) {
        const found = detectLocalUrl(chunk);
        if (found) {
          entry.info.detectedUrl = found;
          this.emit({ type: 'process_updated', process: { ...entry.info } });
        }
      }

      this.emit({
        type: 'process_output',
        processId: id,
        workspacePath: options.workspacePath,
        chunk,
      });
    };

    child.stdout?.on('data', appendOutput);
    child.stderr?.on('data', appendOutput);

    child.on('error', (err) => {
      entry.logs.push(`[process error] ${err.message}`);
      entry.info.status = 'exited';
      entry.info.exitCode = 1;
      this.emit({ type: 'process_exited', process: { ...entry.info } });
    });

    child.on('close', (code) => {
      if (entry.info.status === 'running') {
        entry.info.status = 'exited';
        entry.info.exitCode = code;
        this.emit({ type: 'process_exited', process: { ...entry.info } });
      }
    });

    return { ...info };
  }

  list(workspacePath?: string): ManagedProcessInfo[] {
    return Array.from(this.processes.values())
      .filter((p) => !workspacePath || p.info.workspacePath === workspacePath)
      .map((p) => ({ ...p.info }))
      .sort((a, b) => b.startedAt - a.startedAt);
  }

  get(id: string): ManagedProcessInfo | null {
    const entry = this.processes.get(id);
    return entry ? { ...entry.info } : null;
  }

  getLogs(id: string, tailLines = 100): string[] {
    const entry = this.processes.get(id);
    if (!entry) return [];
    const n = Math.max(1, Math.min(this.maxLogLines, tailLines));
    return entry.logs.slice(-n);
  }

  stop(id: string): boolean {
    const entry = this.processes.get(id);
    if (!entry) return false;
    if (entry.info.status === 'running') {
      entry.info.status = 'stopped';
      if (entry.containerCleanup) {
        void entry.containerCleanup().catch(() => {});
      }
      try {
        const pid = entry.child.pid;
        if (process.platform === 'win32' && pid) {
          try {
            execFileSync('taskkill', ['/pid', String(pid), '/T', '/F'], {
              windowsHide: true,
              stdio: 'ignore',
            });
          } catch {
            entry.child.kill();
          }
        } else {
          if (entry.detached && pid) {
            try {
              process.kill(-pid, 'SIGTERM');
            } catch {
              // Group already exited
            }
          }
          entry.child.kill('SIGTERM');
          setTimeout(() => {
            if (entry.child.exitCode !== null || entry.child.signalCode !== null) return;
            if (entry.detached && pid) {
              try {
                process.kill(-pid, 'SIGKILL');
              } catch {
                // Already exited
              }
            }
            try {
              entry.child.kill('SIGKILL');
            } catch {
              // Already exited
            }
          }, 2000).unref();
        }
      } catch {
        // Ignore kill error
      }
      this.emit({ type: 'process_exited', process: { ...entry.info } });
    }
    return true;
  }

  stopAll(): void {
    for (const id of this.processes.keys()) {
      this.stop(id);
    }
  }
}
