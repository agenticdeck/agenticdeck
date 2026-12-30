import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_SANDBOX_CONTAINER_IMAGE,
  detectAvailableSandboxes,
  resolveWorktreeGitDirs,
  SandboxUnavailableError,
  wrapCommandForSandbox,
} from '../src/index.js';
import { runCliProcess } from '../src/providers/cli-process.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

async function createFakeWorktree(): Promise<{ root: string; mainGitDir: string; wtDir: string }> {
  const root = await makeTempDir('agenticdeck-sandbox-wt-');
  const mainGitDir = path.join(root, 'main-repo', '.git');
  const wtGitDir = path.join(mainGitDir, 'worktrees', 'sess_42');
  const wtDir = path.join(root, 'worktrees', 'sess_42');
  await fs.mkdir(wtGitDir, { recursive: true });
  await fs.mkdir(wtDir, { recursive: true });
  await fs.writeFile(path.join(wtDir, '.git'), `gitdir: ${wtGitDir}\n`, 'utf8');
  await fs.writeFile(path.join(wtGitDir, 'commondir'), '../..\n', 'utf8');
  return { root, mainGitDir, wtDir };
}

describe('wrapCommandForSandbox (mode: off)', () => {
  it('passes command and args through unchanged', () => {
    const cwd = path.resolve('/tmp/ws-off');
    const wrapped = wrapCommandForSandbox('node', ['-v'], cwd, { mode: 'off' });
    expect(wrapped).toEqual({
      command: 'node',
      args: ['-v'],
      cwd,
      mode: 'off',
    });
  });
});

describe('wrapCommandForSandbox (mode: bwrap)', () => {
  const linuxOpts = {
    platform: 'linux' as const,
    homeDir: '/home/tester',
    resolveBinary: (bin: string) => (bin === 'bwrap' ? '/usr/bin/bwrap' : null),
    pathExists: (p: string) => ['/usr', '/bin', '/lib', '/lib64', '/etc'].includes(p),
  };

  it('builds read-only system mounts, private /tmp, hidden $HOME, rw cwd, --unshare-net, and --die-with-parent', () => {
    const cwd = '/home/tester/projects/demo';
    const wrapped = wrapCommandForSandbox('pnpm', ['test'], cwd, { mode: 'bwrap' }, linuxOpts);

    expect(wrapped.command).toBe('/usr/bin/bwrap');
    expect(wrapped.mode).toBe('bwrap');

    const a = wrapped.args;
    // Read-only system mounts
    for (const dir of ['/usr', '/bin', '/lib', '/lib64', '/etc']) {
      const idx = a.indexOf(dir);
      expect(idx, `missing mount ${dir}`).toBeGreaterThan(0);
      expect(a[idx - 1]).toBe('--ro-bind');
      expect(a[idx + 1]).toBe(dir);
    }

    // Private /tmp and hidden $HOME BEFORE rw bind of cwd
    const tmpfsHomeIdx = a.findIndex((val, i) => val === '--tmpfs' && a[i + 1] === '/home/tester');
    const bindCwdIdx = a.findIndex((val, i) => val === '--bind' && a[i + 1] === cwd && a[i + 2] === cwd);
    expect(tmpfsHomeIdx).toBeGreaterThan(-1);
    expect(bindCwdIdx).toBeGreaterThan(tmpfsHomeIdx);
    expect(a.findIndex((val, i) => val === '--tmpfs' && a[i + 1] === '/tmp')).toBeGreaterThan(-1);

    // Network isolation and lifecycle flags
    expect(a).toContain('--unshare-net');
    expect(a).toContain('--die-with-parent');
    expect(a).toContain('--new-session');
    expect(a.slice(-3)).toEqual(['--', 'pnpm', 'test']);
  });

  it('omits --unshare-net when allowNetwork is true and binds extraReadOnlyPaths', () => {
    const cwd = '/home/tester/projects/demo';
    const wrapped = wrapCommandForSandbox(
      'node',
      ['index.js'],
      cwd,
      {
        mode: 'bwrap',
        allowNetwork: true,
        extraReadOnlyPaths: ['/opt/toolchains', '/home/tester/.cache/lc-node'],
      },
      linuxOpts
    );

    expect(wrapped.args).not.toContain('--unshare-net');
    const optIdx = wrapped.args.indexOf('/opt/toolchains');
    expect(optIdx).toBeGreaterThan(0);
    expect(wrapped.args[optIdx - 1]).toBe('--ro-bind');
    expect(wrapped.args[optIdx + 1]).toBe('/opt/toolchains');
  });

  it('binds git common dir when cwd is a git worktree', async () => {
    const { mainGitDir, wtDir } = await createFakeWorktree();
    expect(resolveWorktreeGitDirs(wtDir)).toEqual([mainGitDir]);

    const wrapped = wrapCommandForSandbox('git', ['status'], wtDir, { mode: 'bwrap' }, linuxOpts);
    const gitBindIdx = wrapped.args.findIndex(
      (val, i) => val === '--bind' && wrapped.args[i + 1] === mainGitDir && wrapped.args[i + 2] === mainGitDir
    );
    expect(gitBindIdx).toBeGreaterThan(-1);
  });

  it('fails closed when bwrap is missing or on a non-Linux platform', () => {
    expect(() =>
      wrapCommandForSandbox('ls', [], '/tmp/ws', { mode: 'bwrap' }, { ...linuxOpts, resolveBinary: () => null })
    ).toThrow(SandboxUnavailableError);

    expect(() =>
      wrapCommandForSandbox('ls', [], '/tmp/ws', { mode: 'bwrap' }, { ...linuxOpts, platform: 'win32' })
    ).toThrow(SandboxUnavailableError);
  });
});

describe('wrapCommandForSandbox (mode: container)', () => {
  it('generates hardened docker argv with network isolation, cap-drop, non-root user, and cwd mount', () => {
    const cwd = '/home/tester/repo';
    const wrapped = wrapCommandForSandbox(
      'pnpm',
      ['typecheck'],
      cwd,
      { mode: 'container' },
      {
        platform: 'linux',
        uid: 1000,
        gid: 1000,
        resolveBinary: (bin) => (bin === 'docker' ? '/usr/bin/docker' : null),
      }
    );

    expect(wrapped.command).toBe('/usr/bin/docker');
    expect(wrapped.containerRuntime).toBe('docker');
    expect(wrapped.args.slice(0, 3)).toEqual(['run', '--rm', '-i']);
    expect(wrapped.args).toContain('--cap-drop=ALL');
    expect(wrapped.args).toContain('--network=none');
    expect(wrapped.args).toContain('--user');
    expect(wrapped.args[wrapped.args.indexOf('--user') + 1]).toBe('1000:1000');
    expect(wrapped.args).toContain(`${cwd}:${cwd}`);
    expect(wrapped.args.slice(-3)).toEqual([DEFAULT_SANDBOX_CONTAINER_IMAGE, 'pnpm', 'typecheck']);
  });

  it('supports podman fallback with --userns=keep-id, custom image, network toggle, and worktree gitdir mount', async () => {
    const { mainGitDir, wtDir } = await createFakeWorktree();
    const wrapped = wrapCommandForSandbox(
      'git',
      ['diff'],
      wtDir,
      {
        mode: 'container',
        allowNetwork: true,
        containerImage: 'alpine:3.20',
        extraReadOnlyPaths: ['/opt/tools'],
      },
      {
        platform: 'linux',
        uid: 1001,
        gid: 1001,
        resolveBinary: (bin) => (bin === 'podman' ? '/usr/bin/podman' : null),
      }
    );

    expect(wrapped.command).toBe('/usr/bin/podman');
    expect(wrapped.containerRuntime).toBe('podman');
    expect(wrapped.args).toContain('--userns=keep-id');
    expect(wrapped.args).not.toContain('--network=none');
    expect(wrapped.args).toContain(`${mainGitDir}:${mainGitDir}`);
    expect(wrapped.args).toContain(`${path.resolve('/opt/tools')}:${path.resolve('/opt/tools')}:ro`);
    expect(wrapped.args.slice(-3)).toEqual(['alpine:3.20', 'git', 'diff']);
  });

  it('uses /workspace mount target on win32 without POSIX --user flags', () => {
    const cwd = path.resolve('/tmp/win-ws');
    const wrapped = wrapCommandForSandbox(
      'node',
      ['-e', '1'],
      cwd,
      { mode: 'container' },
      {
        platform: 'win32',
        resolveBinary: (bin) => (bin === 'docker' ? 'C:\\Program Files\\Docker\\docker.exe' : null),
      }
    );

    expect(wrapped.args).toContain(`${cwd}:/workspace`);
    expect(wrapped.args).not.toContain('--user');
    expect(wrapped.args).not.toContain('--userns=keep-id');
  });

  it('fails closed when neither docker nor podman is available', () => {
    expect(() =>
      wrapCommandForSandbox(
        'node',
        ['-v'],
        '/tmp/ws',
        { mode: 'container' },
        { platform: 'linux', resolveBinary: () => null }
      )
    ).toThrow(SandboxUnavailableError);

    // Explicit runtime override fails closed even if the other runtime exists
    expect(() =>
      wrapCommandForSandbox(
        'node',
        ['-v'],
        '/tmp/ws',
        { mode: 'container', containerRuntime: 'podman' },
        { platform: 'linux', resolveBinary: (bin) => (bin === 'docker' ? '/usr/bin/docker' : null) }
      )
    ).toThrow(SandboxUnavailableError);
  });
});

describe('detectAvailableSandboxes', () => {
  it('detects bwrap and docker on Linux', async () => {
    const res = await detectAvailableSandboxes({
      platform: 'linux',
      resolveBinary: (bin) => (bin === 'bwrap' ? '/usr/bin/bwrap' : bin === 'docker' ? '/usr/bin/docker' : null),
      execProbe: async () => true,
    });
    expect(res.bwrap).toEqual({ available: true, path: '/usr/bin/bwrap' });
    expect(res.container).toEqual({ available: true, runtime: 'docker', path: '/usr/bin/docker' });
  });

  it('reports bwrap unavailable on Windows while detecting podman', async () => {
    const res = await detectAvailableSandboxes({
      platform: 'win32',
      resolveBinary: (bin) => (bin === 'podman' ? 'C:\\podman\\podman.exe' : null),
      execProbe: async () => true,
    });
    expect(res.bwrap.available).toBe(false);
    expect(res.bwrap.reason).toMatch(/Linux/i);
    expect(res.container).toEqual({ available: true, runtime: 'podman', path: 'C:\\podman\\podman.exe' });
  });
});

describe('runCliProcess sandbox & envHygiene hooks', () => {
  it('strips sensitive env vars when envHygiene is enabled and fails closed on unavailable sandbox', async () => {
    const ws = await makeTempDir('agenticdeck-cli-hygiene-');
    const seen: Record<string, unknown>[] = [];
    const res = await runCliProcess({
      binary: process.execPath,
      args: [
        '-e',
        'console.log(JSON.stringify({ aws: process.env.AWS_SECRET_ACCESS_KEY ?? null, anth: process.env.ANTHROPIC_API_KEY ?? null }))',
      ],
      cwd: ws,
      env: {
        ...process.env,
        AWS_SECRET_ACCESS_KEY: 'secret-aws',
        ANTHROPIC_API_KEY: 'secret-anth',
      },
      envHygiene: { profile: 'claude' },
      onJson: (evt) => seen.push(evt),
    });

    expect(res.exitCode).toBe(0);
    expect(seen).toEqual([{ aws: null, anth: 'secret-anth' }]);

    await expect(
      runCliProcess({
        binary: process.execPath,
        args: ['-e', 'console.log("{}")'],
        cwd: ws,
        env: { ...process.env, PATH: '' },
        sandbox: { mode: 'bwrap' },
        onJson: () => {},
      })
    ).rejects.toThrow(SandboxUnavailableError);
  });
});
