import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  cleanupSandboxCommand,
  DEFAULT_SANDBOX_CONTAINER_IMAGE,
  detectAvailableSandboxes,
  findBinaryOnPath,
  ProcessManager,
  resolveWorktreeGitDirs,
  sandboxProcessNetworkNote,
  SandboxUnavailableError,
  spawnIsolatedProcess,
  wrapCommandForSandbox,
  wrapShellCommandForSandbox,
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

    // Network/PID isolation and lifecycle flags
    expect(a).toContain('--unshare-net');
    expect(a).toContain('--unshare-pid');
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
      {
        ...linuxOpts,
        pathExists: (p: string) =>
          ['/usr', '/bin', '/lib', '/lib64', '/etc', '/opt/toolchains', '/home/tester/.cache/lc-node'].includes(p),
      }
    );

    expect(wrapped.args).not.toContain('--unshare-net');
    const optIdx = wrapped.args.indexOf('/opt/toolchains');
    expect(optIdx).toBeGreaterThan(0);
    expect(wrapped.args[optIdx - 1]).toBe('--ro-bind');
    expect(wrapped.args[optIdx + 1]).toBe('/opt/toolchains');
  });

  it('throws SandboxUnavailableError when an extraReadOnlyPath is missing', () => {
    const cwd = '/home/tester/projects/demo';
    expect(() =>
      wrapCommandForSandbox(
        'node',
        ['-v'],
        cwd,
        {
          mode: 'bwrap',
          extraReadOnlyPaths: ['/home/tester/.cache/deleted-node'],
        },
        linuxOpts
      )
    ).toThrow(SandboxUnavailableError);
  });

  it('appends extraReadOnlyPaths (or their bin/ subdir) to PATH when missing for bwrap', () => {
    const cwd = '/home/tester/projects/demo';
    const wrapped = wrapCommandForSandbox(
      'node',
      ['-v'],
      cwd,
      {
        mode: 'bwrap',
        extraReadOnlyPaths: ['/home/tester/.cache/lc-node', '/home/tester/.cargo/bin'],
      },
      {
        ...linuxOpts,
        env: { PATH: '/usr/bin:/bin' },
        pathExists: (p: string) =>
          [
            '/usr',
            '/bin',
            '/lib',
            '/lib64',
            '/etc',
            '/home/tester/.cache/lc-node',
            '/home/tester/.cache/lc-node/bin',
            '/home/tester/.cargo/bin',
          ].includes(p),
      }
    );

    expect(wrapped.envOverrides?.PATH).toBe('/usr/bin:/bin:/home/tester/.cache/lc-node/bin:/home/tester/.cargo/bin');

    const alreadyOnPath = wrapCommandForSandbox(
      'node',
      ['-v'],
      cwd,
      {
        mode: 'bwrap',
        extraReadOnlyPaths: ['/home/tester/.cache/lc-node'],
      },
      {
        ...linuxOpts,
        env: { PATH: '/home/tester/.cache/lc-node/bin:/usr/bin:/bin' },
        pathExists: (p: string) =>
          ['/usr', '/bin', '/lib', '/lib64', '/etc', '/home/tester/.cache/lc-node', '/home/tester/.cache/lc-node/bin'].includes(
            p
          ),
      }
    );
    expect(alreadyOnPath.envOverrides).toBeUndefined();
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
    expect(wrapped.containerName).toMatch(/^agenticdeck-sbx-[a-f0-9]{12}$/);
    expect(wrapped.args.slice(0, 3)).toEqual(['run', '--rm', '-i']);
    expect(wrapped.args[3]).toBe('--name');
    expect(wrapped.args[4]).toBe(wrapped.containerName);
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
        pathExists: (p) => p === path.resolve('/opt/tools'),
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

describe('wrapShellCommandForSandbox', () => {
  const linuxOpts = {
    platform: 'linux' as const,
    homeDir: '/home/tester',
    resolveBinary: (bin: string) =>
      bin === 'bwrap' ? '/usr/bin/bwrap' : bin === 'docker' ? '/usr/bin/docker' : null,
    pathExists: (p: string) => ['/usr', '/bin', '/lib', '/lib64', '/etc'].includes(p),
    uid: 1000,
    gid: 1000,
  };

  it('keeps shell execution and host env unchanged when sandbox is off', () => {
    const cwd = path.resolve('/tmp/ws-shell-off');
    const prepared = wrapShellCommandForSandbox('echo ok', cwd, { mode: 'off' }, {
      baseEnv: { PATH: '/usr/bin', AWS_SECRET_ACCESS_KEY: 'keep-when-off' },
      extraEnv: { CI: '1', PAGER: 'cat' },
    });
    expect(prepared.shell).toBe(true);
    expect(prepared.command).toBe('echo ok');
    expect(prepared.args).toEqual([]);
    expect(prepared.mode).toBe('off');
    expect(prepared.env.AWS_SECRET_ACCESS_KEY).toBe('keep-when-off');
    expect(prepared.env.CI).toBe('1');
    expect(prepared.env.PAGER).toBe('cat');
  });

  it('wraps sh -c and sanitizes env in bwrap mode', () => {
    const cwd = '/home/tester/ws';
    const prepared = wrapShellCommandForSandbox('echo hi', cwd, { mode: 'bwrap' }, {
      ...linuxOpts,
      baseEnv: {
        PATH: '/usr/bin',
        AWS_SECRET_ACCESS_KEY: 'secret-aws',
        GITHUB_TOKEN: 'ghp_secret',
      },
      extraEnv: { CI: '1', PAGER: 'cat' },
    });
    expect(prepared.shell).toBe(false);
    expect(prepared.command).toBe('/usr/bin/bwrap');
    expect(prepared.args).toContain('--unshare-pid');
    expect(prepared.args.slice(-4)).toEqual(['--', '/bin/sh', '-c', 'echo hi']);
    expect(prepared.env.AWS_SECRET_ACCESS_KEY).toBeUndefined();
    expect(prepared.env.GITHUB_TOKEN).toBeUndefined();
    expect(prepared.env.CI).toBe('1');
    expect(prepared.env.PAGER).toBe('cat');
  });

  it('uses /bin/sh -c inside containers (even on win32) and forwards only safe extraEnv', () => {
    const cwd = path.resolve('/tmp/ws-container-shell');
    const prepared = wrapShellCommandForSandbox('npm test', cwd, { mode: 'container' }, {
      platform: 'win32',
      resolveBinary: (bin) => (bin === 'docker' ? 'C:\\Docker\\docker.exe' : null),
      baseEnv: {
        PATH: 'C:\\Windows',
        AWS_SECRET_ACCESS_KEY: 'host-secret',
        OPENAI_API_KEY: 'sk-secret',
      },
      extraEnv: {
        CI: '1',
        PAGER: 'cat',
        GITHUB_TOKEN: 'should-not-forward',
      },
      containerName: 'agenticdeck-sbx-test123',
    });
    expect(prepared.shell).toBe(false);
    expect(prepared.containerName).toBe('agenticdeck-sbx-test123');
    expect(prepared.args).toContain('--name');
    expect(prepared.args).toContain('agenticdeck-sbx-test123');
    expect(prepared.args).toContain('CI=1');
    expect(prepared.args).toContain('PAGER=cat');
    expect(prepared.args.join(' ')).not.toContain('host-secret');
    expect(prepared.args.join(' ')).not.toContain('sk-secret');
    expect(prepared.args.join(' ')).not.toContain('should-not-forward');
    expect(prepared.env.AWS_SECRET_ACCESS_KEY).toBeUndefined();
    expect(prepared.env.OPENAI_API_KEY).toBeUndefined();
    expect(prepared.args.slice(-4)).toEqual([DEFAULT_SANDBOX_CONTAINER_IMAGE, '/bin/sh', '-c', 'npm test']);
  });
});

describe('sandboxProcessNetworkNote', () => {
  it('returns notes only when host access is blocked by sandbox network or container ports', () => {
    expect(sandboxProcessNetworkNote(undefined)).toBeNull();
    expect(sandboxProcessNetworkNote({ mode: 'off' })).toBeNull();
    expect(sandboxProcessNetworkNote({ mode: 'bwrap', allowNetwork: true })).toBeNull();
    expect(sandboxProcessNetworkNote({ mode: 'bwrap', allowNetwork: false })).toMatch(/network is off/i);
    expect(sandboxProcessNetworkNote({ mode: 'container', allowNetwork: false })).toMatch(/ports are not published/i);
    expect(sandboxProcessNetworkNote({ mode: 'container', allowNetwork: true })).toMatch(/ports are not published/i);
  });
});

describe('container cleanup on stop and terminate', () => {
  it.skipIf(process.platform === 'win32')('removes the container via `rm -f <name>` on ProcessManager.stop and isolated terminateTree', async () => {
    const dir = await makeTempDir('agenticdeck-fake-docker-');
    const logFile = path.join(dir, 'docker.log');
    const fakeDocker = path.join(dir, 'docker');
    await fs.writeFile(
      fakeDocker,
      [
        '#!/bin/sh',
        `printf '%s\\n' "$*" >> "${logFile}"`,
        'if [ "$1" = "run" ]; then',
        '  sleep 30',
        'fi',
        'exit 0',
      ].join('\n'),
      'utf8'
    );
    await fs.chmod(fakeDocker, 0o755);

    // 1. ProcessManager.stop removes the container
    const pm = new ProcessManager();
    const proc = pm.start({
      workspacePath: dir,
      command: 'echo dev',
      sandbox: { mode: 'container', containerRuntime: 'docker' },
      sandboxOptions: {
        resolveBinary: (bin) => (bin === 'docker' ? fakeDocker : null),
        containerName: 'agenticdeck-sbx-pmstop',
      },
    });
    expect(proc.sandboxNote).toMatch(/ports are not published/i);
    await new Promise((r) => setTimeout(r, 150));
    pm.stop(proc.id);
    await new Promise((r) => setTimeout(r, 300));

    // 2. spawnIsolatedProcess terminateTree removes the container
    const prepared = wrapShellCommandForSandbox('sleep 30', dir, { mode: 'container', containerRuntime: 'docker' }, {
      resolveBinary: (bin) => (bin === 'docker' ? fakeDocker : null),
      containerName: 'agenticdeck-sbx-timeout',
    });
    const isolated = await spawnIsolatedProcess(prepared.command, prepared.args, {
      cwd: prepared.cwd,
      shell: prepared.shell,
      env: prepared.env,
      useSystemdScope: false,
      onTerminate: () => cleanupSandboxCommand(prepared),
    });
    await new Promise((r) => setTimeout(r, 150));
    await isolated.terminateTree({ graceMs: 300 });

    const log = await fs.readFile(logFile, 'utf8');
    expect(log).toContain('run --rm -i --name agenticdeck-sbx-pmstop');
    expect(log).toContain('rm -f agenticdeck-sbx-pmstop');
    expect(log).toContain('run --rm -i --name agenticdeck-sbx-timeout');
    expect(log).toContain('rm -f agenticdeck-sbx-timeout');
  });
});

function canRunRealBwrap(): boolean {
  if (process.platform !== 'linux') return false;
  const bin = findBinaryOnPath('bwrap');
  if (!bin) return false;
  try {
    execFileSync(
      bin,
      [
        '--ro-bind', '/usr', '/usr',
        '--ro-bind', '/bin', '/bin',
        '--ro-bind', '/lib', '/lib',
        '--ro-bind-try', '/lib64', '/lib64',
        '--proc', '/proc',
        '--dev', '/dev',
        '--unshare-pid',
        '--die-with-parent',
        '--',
        '/bin/sh', '-c', 'true',
      ],
      { stdio: 'ignore', timeout: 3000 }
    );
    return true;
  } catch {
    return false;
  }
}

async function findPidsMatchingCmdline(needle: string): Promise<number[]> {
  const entries = await fs.readdir('/proc');
  const found: number[] = [];
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const cmdline = await fs.readFile(`/proc/${name}/cmdline`, 'utf8');
      if (cmdline.includes(needle)) found.push(Number(name));
    } catch {
      // Process exited while scanning
    }
  }
  return found;
}

describe('real bwrap stopping (--unshare-pid)', () => {
  it.skipIf(!canRunRealBwrap())('ends bwrap and leaves no grandchild processes alive when stopped', async () => {
    const dir = await makeTempDir('agenticdeck-bwrap-stop-');
    const marker = `bwrap_grandchild_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const grandchildScript = path.join(dir, `${marker}.sh`);
    await fs.writeFile(grandchildScript, '#!/bin/sh\nsleep 60\n', 'utf8');
    await fs.chmod(grandchildScript, 0o755);

    const pm = new ProcessManager();
    const proc = pm.start({
      workspacePath: dir,
      command: `"${grandchildScript}" & echo READY; wait`,
      sandbox: { mode: 'bwrap', allowNetwork: false },
    });
    expect(proc.sandboxNote).toMatch(/network is off/i);

    try {
      // Wait until the grandchild process is visible on the host
      const appearDeadline = Date.now() + 4000;
      let aliveBefore: number[] = [];
      while (Date.now() < appearDeadline) {
        aliveBefore = await findPidsMatchingCmdline(marker);
        if (aliveBefore.length > 0) break;
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(aliveBefore.length).toBeGreaterThan(0);

      // Stop the sandboxed process and confirm all grandchildren die too
      expect(pm.stop(proc.id)).toBe(true);

      const exitDeadline = Date.now() + 4000;
      let aliveAfter: number[] = aliveBefore;
      while (Date.now() < exitDeadline) {
        aliveAfter = await findPidsMatchingCmdline(marker);
        if (aliveAfter.length === 0) break;
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(aliveAfter).toEqual([]);
    } finally {
      pm.stopAll();
    }
  });
});
