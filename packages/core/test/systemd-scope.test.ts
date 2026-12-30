import fs from 'node:fs/promises';
import os from 'node:os';
import { describe, expect, it } from 'vitest';
import {
  canUseSystemdScope,
  resetSystemdScopeCache,
  spawnInIsolatedScope,
  wrapWithSystemdScope,
} from '../src/index.js';

describe('systemd-scope (Linux OOM isolation)', () => {
  it('returns the original command unchanged when scope isolation is disabled', () => {
    const res = wrapWithSystemdScope('/bin/llama-server', ['-m', 'model.gguf', '-c', '8192'], 'AgenticDeck llama-server', false);
    expect(res).toEqual({
      command: '/bin/llama-server',
      args: ['-m', 'model.gguf', '-c', '8192'],
    });
  });

  it('wraps the command in systemd-run --user --scope when enabled', () => {
    const res = wrapWithSystemdScope('/bin/llama-server', ['-m', 'model.gguf', '-c', '8192'], 'AgenticDeck llama-server', true);
    expect(res).toEqual({
      command: 'systemd-run',
      args: [
        '--user',
        '--scope',
        '--quiet',
        '--description=AgenticDeck llama-server',
        '--',
        '/bin/llama-server',
        '-m',
        'model.gguf',
        '-c',
        '8192',
      ],
    });
  });

  it('reports false on non-Linux platforms without probing systemd-run', async () => {
    expect(await canUseSystemdScope('win32')).toBe(false);
    expect(await canUseSystemdScope('darwin')).toBe(false);
  });

  it('spawns in a separate systemd scope on Linux when available, preserving cwd, env, and SIGTERM', async () => {
    resetSystemdScopeCache();
    const available = await canUseSystemdScope();
    if (!available) return;

    const parentCgroup = (await fs.readFile('/proc/self/cgroup', 'utf8')).trim();
    const child = await spawnInIsolatedScope(
      'sh',
      ['-c', 'echo "CWD=$PWD"; echo "MARKER=$LC_SCOPE_TEST"; cat /proc/self/cgroup; echo "READY"; sleep 30'],
      {
        cwd: os.tmpdir(),
        env: { ...process.env, LC_SCOPE_TEST: 'ok-123' },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
      'AgenticDeck scope test'
    );

    let stdout = '';
    let stderr = '';
    child.stderr?.on('data', (d) => {
      stderr += String(d);
    });

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for child output')), 5000);
      child.stdout?.on('data', (d) => {
        stdout += String(d);
        if (stdout.includes('READY')) {
          clearTimeout(timer);
          resolve();
        }
      });
      child.once('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });

    const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
      child.once('exit', (code, signal) => resolve({ code, signal }));
    });
    child.kill('SIGTERM');
    const result = await exit;

    expect(stderr).toBe('');
    expect(stdout).toContain(`CWD=${os.tmpdir()}`);
    expect(stdout).toContain('MARKER=ok-123');
    expect(stdout).toMatch(/\.scope$/m);
    expect(stdout).not.toContain(parentCgroup);
    expect(result).toEqual({ code: null, signal: 'SIGTERM' });
  });
});
