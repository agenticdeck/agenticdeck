import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getAugmentedEnv } from '../src/config/env.js';
import {
  configureRtkHook,
  detectRtkStatus,
  getRtkBinaryPath,
  getRtkInstallDir,
  installRtkOss,
  lookupChecksumInText,
  removeRtkHook,
  RTK_LICENSE,
  selectRtkOssAsset,
  type RtkReleaseAsset,
} from '../src/providers/rtk-setup.js';

const sha = (s: string) => crypto.createHash('sha256').update(s).digest('hex');

let tempRoot: string;
let dataHome: string;
let userHome: string;

beforeEach(async () => {
  tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'agenticdeck-rtk-'));
  dataHome = path.join(tempRoot, 'data');
  userHome = path.join(tempRoot, 'home');
  await fs.mkdir(dataHome, { recursive: true });
  await fs.mkdir(userHome, { recursive: true });
  vi.stubEnv('LOCAL_CODE_HOME', dataHome);
  vi.stubEnv('HOME', userHome);
  vi.stubEnv('USERPROFILE', userHome);
});

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await fs.rm(tempRoot, { recursive: true, force: true });
});

function makeAsset(name: string, digest?: string | null, size = 123): RtkReleaseAsset {
  return {
    name,
    browser_download_url: `https://example.test/releases/${name}`,
    size,
    digest,
  };
}

describe('selectRtkOssAsset', () => {
  it('picks the exact rtk-oss asset for every supported platform/arch', () => {
    const hash = sha('ok');
    const cases: Array<[NodeJS.Platform, string, string]> = [
      ['linux', 'x64', 'rtk-oss-x86_64-unknown-linux-musl.tar.gz'],
      ['linux', 'arm64', 'rtk-oss-aarch64-unknown-linux-musl.tar.gz'],
      ['win32', 'x64', 'rtk-oss-x86_64-pc-windows-msvc.zip'],
      ['darwin', 'arm64', 'rtk-oss-aarch64-apple-darwin.tar.gz'],
      ['darwin', 'x64', 'rtk-oss-x86_64-apple-darwin.tar.gz'],
    ];

    for (const [platform, arch, expected] of cases) {
      const assets = [
        makeAsset('rtk-proxy-x86_64-unknown-linux-musl.tar.gz', `sha256:${hash}`),
        makeAsset(expected, `sha256:${hash}`),
      ];
      const selected = selectRtkOssAsset(assets, platform, arch);
      expect(selected.name).toBe(expected);
      expect(selected.sha256).toBe(hash);
    }
  });

  it('falls back to linux arm64 gnu tarball when musl is absent', () => {
    const hash = sha('arm64-gnu');
    const selected = selectRtkOssAsset(
      [makeAsset('rtk-oss-aarch64-unknown-linux-gnu.tar.gz', `sha256:${hash}`)],
      'linux',
      'arm64'
    );
    expect(selected.name).toBe('rtk-oss-aarch64-unknown-linux-gnu.tar.gz');
    expect(selected.sha256).toBe(hash);
  });

  it('explicitly rejects rtk-proxy assets even when they have valid checksums', () => {
    const hash = sha('proxy');
    expect(() =>
      selectRtkOssAsset(
        [makeAsset('rtk-proxy-x86_64-unknown-linux-musl.tar.gz', `sha256:${hash}`)],
        'linux',
        'x64'
      )
    ).toThrow(/rtk-proxy.*BUSL-1\.1/i);
  });

  it('refuses assets without a SHA-256 checksum', () => {
    expect(() =>
      selectRtkOssAsset([makeAsset('rtk-oss-x86_64-unknown-linux-musl.tar.gz', null)], 'linux', 'x64')
    ).toThrow(/No published SHA-256/);
  });

  it('resolves checksum from checksums.txt when digest is missing', () => {
    const hash = sha('from-txt');
    const checksums = `${hash}  rtk-oss-x86_64-unknown-linux-musl.tar.gz\n`;
    expect(lookupChecksumInText(checksums, 'rtk-oss-x86_64-unknown-linux-musl.tar.gz')).toBe(hash);
    const selected = selectRtkOssAsset(
      [makeAsset('rtk-oss-x86_64-unknown-linux-musl.tar.gz', null)],
      'linux',
      'x64',
      checksums
    );
    expect(selected.sha256).toBe(hash);
  });
});

describe('installRtkOss', () => {
  it('rejects checksum mismatches and leaves no binary behind', async () => {
    const body = 'tampered-rtk-archive';
    const expectedHash = sha('real-rtk-archive');
    vi.stubGlobal('fetch', async () => new Response(body));

    const fetchFn: typeof fetch = async () =>
      Response.json({
        tag_name: 'v0.10.0',
        assets: [makeAsset('rtk-oss-x86_64-unknown-linux-musl.tar.gz', `sha256:${expectedHash}`, body.length)],
      });

    await expect(
      installRtkOss({
        platform: 'linux',
        arch: 'x64',
        fetchFn,
      })
    ).rejects.toThrow(/checksum/i);

    await expect(fs.access(getRtkBinaryPath('linux'))).rejects.toThrow();
  });

  it('installs cleanly into <data>/tools/rtk and verifies --version', async () => {
    const body = 'fake-archive-bytes';
    const hash = sha(body);
    vi.stubGlobal('fetch', async () => new Response(body));

    const fetchFn: typeof fetch = async () =>
      Response.json({
        tag_name: 'v0.12.3',
        assets: [
          makeAsset('rtk-proxy-x86_64-unknown-linux-musl.tar.gz', `sha256:${sha('proxy')}`),
          makeAsset('rtk-oss-x86_64-unknown-linux-musl.tar.gz', `sha256:${hash}`, body.length),
        ],
      });

    const result = await installRtkOss({
      platform: 'linux',
      arch: 'x64',
      fetchFn,
      extractFn: async (_archive, dest) => {
        await fs.mkdir(dest, { recursive: true });
        await fs.writeFile(path.join(dest, 'rtk'), '#!/bin/sh\necho "rtk 0.12.3"\n', 'utf8');
      },
      runFn: async (bin, args) => {
        expect(bin).toBe(getRtkBinaryPath('linux'));
        expect(args).toEqual(['--version']);
        return { stdout: 'rtk 0.12.3\n', stderr: '' };
      },
    });

    expect(result).toEqual({
      binaryPath: getRtkBinaryPath('linux'),
      version: '0.12.3',
      assetName: 'rtk-oss-x86_64-unknown-linux-musl.tar.gz',
    });
    const stat = await fs.stat(getRtkBinaryPath('linux'));
    expect(stat.isFile()).toBe(true);
    if (process.platform !== 'win32') {
      expect(stat.mode & 0o111).not.toBe(0);
    }
  });
});

describe('hooks and status detection', () => {
  it('preserves existing ~/.claude/settings.json keys and other hooks idempotently', async () => {
    const claudeDir = path.join(userHome, '.claude');
    const settingsPath = path.join(claudeDir, 'settings.json');
    await fs.mkdir(claudeDir, { recursive: true });
    await fs.writeFile(
      settingsPath,
      JSON.stringify(
        {
          model: 'sonnet',
          permissions: { allow: ['Read'] },
          hooks: {
            PreToolUse: [
              {
                matcher: 'Bash',
                hooks: [{ type: 'command', command: 'echo user-hook' }],
              },
            ],
            Stop: [{ hooks: [{ type: 'command', command: 'echo done' }] }],
          },
        },
        null,
        2
      ),
      'utf8'
    );

    const managedBin = getRtkBinaryPath('linux');
    await fs.mkdir(path.dirname(managedBin), { recursive: true });
    await fs.writeFile(managedBin, '#!/bin/sh\necho "rtk 0.12.3"\n', { mode: 0o755 });

    // Enable twice to confirm idempotency
    await configureRtkHook('claude', { platform: 'linux', homeDir: userHome });
    await configureRtkHook('claude', { platform: 'linux', homeDir: userHome });

    const afterEnable = JSON.parse(await fs.readFile(settingsPath, 'utf8'));
    expect(afterEnable.model).toBe('sonnet');
    expect(afterEnable.permissions).toEqual({ allow: ['Read'] });
    expect(afterEnable.hooks.Stop).toEqual([{ hooks: [{ type: 'command', command: 'echo done' }] }]);
    expect(afterEnable.hooks.PreToolUse).toHaveLength(2);
    expect(afterEnable.hooks.PreToolUse[0].hooks[0].command).toBe('echo user-hook');
    expect(afterEnable.hooks.PreToolUse[1].hooks[0].command).toContain('agenticdeck-rtk-claude-hook');

    const statusEnabled = await detectRtkStatus({
      platform: 'linux',
      homeDir: userHome,
      runFn: async () => ({ stdout: 'rtk 0.12.3\n', stderr: '' }),
    });
    expect(statusEnabled.installed).toBe(true);
    expect(statusEnabled.source).toBe('managed');
    expect(statusEnabled.license).toBe(RTK_LICENSE);
    expect(statusEnabled.version).toBe('0.12.3');
    expect(statusEnabled.hooks.claude).toMatchObject({ supported: true, enabled: true });
    expect(statusEnabled.hooks.antigravity).toMatchObject({ supported: false, enabled: false });

    // Remove managed hook while keeping user settings and other hooks intact
    await removeRtkHook('claude', { platform: 'linux', homeDir: userHome });
    const afterRemove = JSON.parse(await fs.readFile(settingsPath, 'utf8'));
    expect(afterRemove.model).toBe('sonnet');
    expect(afterRemove.permissions).toEqual({ allow: ['Read'] });
    expect(afterRemove.hooks.Stop).toEqual([{ hooks: [{ type: 'command', command: 'echo done' }] }]);
    expect(afterRemove.hooks.PreToolUse).toEqual([
      {
        matcher: 'Bash',
        hooks: [{ type: 'command', command: 'echo user-hook' }],
      },
    ]);

    const statusRemoved = await detectRtkStatus({
      platform: 'linux',
      homeDir: userHome,
      runFn: async () => ({ stdout: 'rtk 0.12.3\n', stderr: '' }),
    });
    expect(statusRemoved.hooks.claude.enabled).toBe(false);
  });

  it('adds and removes managed Codex block without clobbering existing AGENTS.md', async () => {
    const codexDir = path.join(userHome, '.codex');
    const agentsPath = path.join(codexDir, 'AGENTS.md');
    await fs.mkdir(codexDir, { recursive: true });
    await fs.writeFile(agentsPath, '# My Codex rules\n\nKeep tests fast.\n', 'utf8');

    const managedBin = getRtkBinaryPath('linux');
    await fs.mkdir(path.dirname(managedBin), { recursive: true });
    await fs.writeFile(managedBin, '#!/bin/sh\necho "rtk 0.12.3"\n', { mode: 0o755 });

    await configureRtkHook('codex', { platform: 'linux', homeDir: userHome });
    await configureRtkHook('codex', { platform: 'linux', homeDir: userHome });

    const withHook = await fs.readFile(agentsPath, 'utf8');
    expect(withHook).toContain('# My Codex rules');
    expect(withHook.match(/agenticdeck:rtk-hook:start/g)).toHaveLength(1);

    await removeRtkHook('codex', { platform: 'linux', homeDir: userHome });
    const withoutHook = await fs.readFile(agentsPath, 'utf8');
    expect(withoutHook.trim()).toBe('# My Codex rules\n\nKeep tests fast.');
  });
});

describe('getAugmentedEnv', () => {
  it('includes <data>/tools/rtk when the directory exists', async () => {
    const rtkDir = getRtkInstallDir();
    await fs.mkdir(rtkDir, { recursive: true });
    const env = getAugmentedEnv();
    const sep = process.platform === 'win32' ? ';' : ':';
    const entries = (env.PATH ?? '').split(sep);
    expect(entries).toContain(rtkDir);
  });
});
