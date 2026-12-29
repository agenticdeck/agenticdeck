import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AppUpdater,
  detectSelfUpdateCapability,
  extractWhatsChanged,
  isAllowedReleaseUrl,
  isNewerVersion,
  parseSemver,
  parseSha256Sums,
  platformAssetName,
} from '../src/app-updater';
import {
  applyUpdateAndRelaunch,
  buildWindowsSwapScript,
  cleanupUpdateArtifacts,
  stagingPathFor,
} from '../src/app-update-apply';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agenticdeck-updater-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const d of tempDirs.splice(0)) {
    fs.rmSync(d, { recursive: true, force: true });
  }
  vi.useRealTimers();
});

function sha256(content: string | Buffer): string {
  return crypto.createHash('sha256').update(content).digest('hex');
}

describe('app-updater pure helpers', () => {
  it('parses and compares semver versions accurately', () => {
    expect(parseSemver('v0.14.2')).toEqual({ major: 0, minor: 14, patch: 2, prerelease: null });
    expect(parseSemver('1.0.0-rc.1')).toEqual({ major: 1, minor: 0, patch: 0, prerelease: 'rc.1' });
    expect(parseSemver('site-2026-04-01')).toBeNull();

    expect(isNewerVersion('0.14.0', '0.13.5')).toBe(true);
    expect(isNewerVersion('v0.13.6', '0.13.5')).toBe(true);
    expect(isNewerVersion('1.0.0', '0.99.99')).toBe(true);
    expect(isNewerVersion('0.14.0', '0.14.0-rc.1')).toBe(true);
    expect(isNewerVersion('0.14.0-rc.1', '0.14.0')).toBe(false);
    expect(isNewerVersion('0.13.5', '0.13.5')).toBe(false);
    expect(isNewerVersion('0.13.4', '0.13.5')).toBe(false);
    expect(isNewerVersion('bad-tag', '0.13.5')).toBe(false);
  });

  it('resolves official release asset names by platform and arch', () => {
    expect(platformAssetName('win32', 'x64')).toBe('AgenticDeck-win-x64.exe');
    expect(platformAssetName('linux', 'x64')).toBe('AgenticDeck-x86_64.AppImage');
    expect(platformAssetName('darwin', 'arm64')).toBeNull();
    expect(platformAssetName('linux', 'arm64')).toBeNull();
  });

  it('restricts download URLs to official HTTPS GitHub release hosts', () => {
    expect(
      isAllowedReleaseUrl(
        'https://github.com/agenticdeck/agenticdeck/releases/download/v0.14.0/AgenticDeck-x86_64.AppImage'
      )
    ).toBe(true);
    expect(isAllowedReleaseUrl('https://objects.githubusercontent.com/some/path')).toBe(true);
    expect(isAllowedReleaseUrl('https://release-assets.githubusercontent.com/some/path')).toBe(true);
    expect(isAllowedReleaseUrl('http://github.com/agenticdeck/agenticdeck/releases/latest')).toBe(false);
    expect(isAllowedReleaseUrl('https://github.com/evil/fork/releases/download/v1/app.exe')).toBe(false);
    expect(isAllowedReleaseUrl('https://example.com/AgenticDeck-win-x64.exe')).toBe(false);
    expect(isAllowedReleaseUrl('not-a-url')).toBe(false);
  });

  it('parses SHA256SUMS.txt lines cleanly', () => {
    const winHash = 'a'.repeat(64);
    const linuxHash = 'b'.repeat(64);
    const content = [
      `# checksums`,
      `${winHash.toUpperCase()}  AgenticDeck-win-x64.exe`,
      `${linuxHash} *./AgenticDeck-x86_64.AppImage`,
    ].join('\r\n');
    expect(parseSha256Sums(content, 'AgenticDeck-win-x64.exe')).toBe(winHash);
    expect(parseSha256Sums(content, 'AgenticDeck-x86_64.AppImage')).toBe(linuxHash);
    expect(parseSha256Sums(content, 'missing.exe')).toBeNull();
  });

  it('extracts the user-facing release notes before Downloads boilerplate', () => {
    const body = [
      "## What's changed",
      '',
      '- Added in-app self-update.',
      '- Fixed a bug.',
      '',
      'Portable **native desktop GUI** builds for **AgenticDeck – local-first agentic coding studio**.',
      '',
      '## Downloads',
      '- Windows: AgenticDeck-win-x64.exe',
    ].join('\n');
    expect(extractWhatsChanged(body)).toBe('- Added in-app self-update.\n- Fixed a bug.');
  });

  it('detects self-update capability across packaged, dev, and read-only setups', () => {
    const dir = makeTempDir();
    const appImage = path.join(dir, 'AgenticDeck-x86_64.AppImage');
    fs.writeFileSync(appImage, 'fake-appimage');

    expect(
      detectSelfUpdateCapability({
        platform: 'linux',
        arch: 'x64',
        env: { APPIMAGE: appImage },
      })
    ).toMatchObject({ canSelfUpdate: true, targetPath: appImage, assetName: 'AgenticDeck-x86_64.AppImage' });

    expect(
      detectSelfUpdateCapability({
        platform: 'linux',
        arch: 'x64',
        env: {},
      })
    ).toMatchObject({ canSelfUpdate: false, targetPath: null });

    expect(
      detectSelfUpdateCapability({
        platform: 'win32',
        arch: 'x64',
        env: { PORTABLE_EXECUTABLE_FILE: appImage },
        probeWritable: () => false,
      })
    ).toMatchObject({ canSelfUpdate: false });
  });
});

describe('AppUpdater lifecycle and SHA-256 verification', () => {
  function makeReleasePayload(opts: {
    tag?: string;
    binaryDigest?: string;
    includeChecksums?: boolean;
    includeBinary?: boolean;
  } = {}) {
    const tag = opts.tag ?? 'v0.14.0';
    const assets: Array<Record<string, unknown>> = [];
    if (opts.includeBinary !== false) {
      assets.push({
        name: 'AgenticDeck-x86_64.AppImage',
        browser_download_url: `https://github.com/agenticdeck/agenticdeck/releases/download/${tag}/AgenticDeck-x86_64.AppImage`,
        size: 1234,
        ...(opts.binaryDigest ? { digest: `sha256:${opts.binaryDigest}` } : {}),
      });
    }
    if (opts.includeChecksums !== false) {
      assets.push({
        name: 'SHA256SUMS.txt',
        browser_download_url: `https://github.com/agenticdeck/agenticdeck/releases/download/${tag}/SHA256SUMS.txt`,
        size: 200,
      });
    }
    return {
      tag_name: tag,
      html_url: `https://github.com/agenticdeck/agenticdeck/releases/tag/${tag}`,
      body: "## What's changed\n\n- Self-update support\n\n## Downloads\n...",
      published_at: '2026-04-20T12:00:00Z',
      draft: false,
      prerelease: false,
      assets,
    };
  }

  it('checks GitHub releases, honors ETag 304, skip, and dismiss', async () => {
    const dir = makeTempDir();
    const targetPath = path.join(dir, 'AgenticDeck-x86_64.AppImage');
    fs.writeFileSync(targetPath, 'old-binary');

    let skipped: string | null = null;
    const seenHeaders: Array<Record<string, string>> = [];
    let call = 0;

    const fetchImpl = vi.fn(async (_url: unknown, init?: RequestInit) => {
      call++;
      seenHeaders.push((init?.headers as Record<string, string>) ?? {});
      if (call === 1) {
        return new Response(JSON.stringify(makeReleasePayload()), {
          status: 200,
          headers: { etag: '"etag-1"' },
        });
      }
      return new Response(null, { status: 304 });
    }) as unknown as typeof fetch;

    const updater = new AppUpdater({
      currentVersion: '0.13.5',
      platform: 'linux',
      arch: 'x64',
      env: { APPIMAGE: targetPath },
      isEnabled: () => true,
      getSkippedVersion: () => skipped,
      setSkippedVersion: (v) => {
        skipped = v;
      },
      getRunningTurns: () => [],
      confirmRestart: async () => true,
      applyAndRestart: async () => {},
      fetchImpl,
    });

    const s1 = await updater.checkForUpdates({ manual: false });
    expect(s1.phase).toBe('available');
    expect(s1.available?.version).toBe('0.14.0');
    expect(s1.available?.notes).toBe('- Self-update support');
    expect(s1.notify).toBe(true);
    expect(s1.canSelfUpdate).toBe(true);

    // Dismiss hides bell for session
    expect(updater.dismissForSession().notify).toBe(false);

    // Second check sends ETag and handles 304; manual check restores visibility
    const s2 = await updater.checkForUpdates({ manual: true });
    expect(seenHeaders[1]?.['If-None-Match']).toBe('"etag-1"');
    expect(s2.phase).toBe('available');
    expect(s2.notify).toBe(true);

    // Skip persists and suppresses bell
    expect(updater.skipVersion('0.14.0').notify).toBe(false);
    expect(skipped).toBe('0.14.0');
  });

  it('verifies SHA-256 against SHA256SUMS.txt, confirms running turns, and calls applyAndRestart', async () => {
    const dir = makeTempDir();
    const targetPath = path.join(dir, 'AgenticDeck-x86_64.AppImage');
    fs.writeFileSync(targetPath, 'old-binary');

    const newPayload = Buffer.from('new-agenticdeck-appimage-bytes');
    const newHash = sha256(newPayload);

    const fetchImpl = vi.fn(async (url: unknown) => {
      const s = String(url);
      if (s.includes('/releases/latest')) {
        return new Response(JSON.stringify(makeReleasePayload({ binaryDigest: newHash })), { status: 200 });
      }
      if (s.endsWith('SHA256SUMS.txt')) {
        return new Response(`${newHash}  AgenticDeck-x86_64.AppImage\n`, { status: 200 });
      }
      return new Response(newPayload, {
        status: 200,
        headers: { 'content-length': String(newPayload.length) },
      });
    }) as unknown as typeof fetch;

    const downloadImpl = vi.fn(async (_url: string, dest: string, opts?: { sha256?: string; onProgress?: (p: { received: number; total: number | null }) => void }) => {
      expect(opts?.sha256).toBe(newHash);
      fs.writeFileSync(dest, newPayload);
      opts?.onProgress?.({ received: newPayload.length, total: newPayload.length });
    });

    const confirmRestart = vi.fn(async () => true);
    const applyAndRestart = vi.fn(async () => {});

    const updater = new AppUpdater({
      currentVersion: '0.13.5',
      platform: 'linux',
      arch: 'x64',
      env: { APPIMAGE: targetPath },
      isEnabled: () => true,
      getSkippedVersion: () => null,
      setSkippedVersion: () => {},
      getRunningTurns: () => [{ sessionId: 's1', title: 'Working chat', backend: 'lmstudio', startedAt: 1 }],
      confirmRestart,
      applyAndRestart,
      fetchImpl,
      downloadImpl,
    });

    await updater.checkForUpdates({ manual: true });
    const finalState = await updater.installUpdate();
    expect(finalState.phase).toBe('installing');
    expect(confirmRestart).toHaveBeenCalledTimes(1);
    expect(applyAndRestart).toHaveBeenCalledWith({
      targetPath,
      stagedPath: stagingPathFor(targetPath, '0.14.0', 'linux'),
    });
  });

  it('aborts and deletes staged file when running-turns confirmation is declined', async () => {
    const dir = makeTempDir();
    const targetPath = path.join(dir, 'AgenticDeck-x86_64.AppImage');
    fs.writeFileSync(targetPath, 'old-binary');
    const newHash = sha256('new-bytes');

    const fetchImpl = vi.fn(async (url: unknown) => {
      if (String(url).includes('/releases/latest')) {
        return new Response(JSON.stringify(makeReleasePayload()), { status: 200 });
      }
      return new Response(`${newHash}  AgenticDeck-x86_64.AppImage\n`, { status: 200 });
    }) as unknown as typeof fetch;

    const downloadImpl = vi.fn(async (_url: string, dest: string) => {
      fs.writeFileSync(dest, 'new-bytes');
    });

    const applyAndRestart = vi.fn(async () => {});

    const updater = new AppUpdater({
      currentVersion: '0.13.5',
      platform: 'linux',
      arch: 'x64',
      env: { APPIMAGE: targetPath },
      isEnabled: () => true,
      getSkippedVersion: () => null,
      setSkippedVersion: () => {},
      getRunningTurns: () => [{ sessionId: 's1', title: 'Busy chat', backend: 'lmstudio', startedAt: 1 }],
      confirmRestart: async () => false,
      applyAndRestart,
      fetchImpl,
      downloadImpl,
    });

    await updater.checkForUpdates({ manual: true });
    const result = await updater.installUpdate();
    expect(result.phase).toBe('available');
    expect(applyAndRestart).not.toHaveBeenCalled();
    expect(fs.existsSync(stagingPathFor(targetPath, '0.14.0', 'linux'))).toBe(false);
  });

  it('refuses to download when SHA256SUMS.txt is missing or disagrees with the release digest', async () => {
    const dir = makeTempDir();
    const targetPath = path.join(dir, 'AgenticDeck-x86_64.AppImage');
    fs.writeFileSync(targetPath, 'old-binary');
    const downloadImpl = vi.fn();

    const fetchMismatch = vi.fn(async (url: unknown) => {
      if (String(url).includes('/releases/latest')) {
        return new Response(JSON.stringify(makeReleasePayload({ binaryDigest: 'a'.repeat(64) })), { status: 200 });
      }
      return new Response(`${'b'.repeat(64)}  AgenticDeck-x86_64.AppImage\n`, { status: 200 });
    }) as unknown as typeof fetch;

    const updater = new AppUpdater({
      currentVersion: '0.13.5',
      platform: 'linux',
      arch: 'x64',
      env: { APPIMAGE: targetPath },
      isEnabled: () => true,
      getSkippedVersion: () => null,
      setSkippedVersion: () => {},
      getRunningTurns: () => [],
      confirmRestart: async () => true,
      applyAndRestart: async () => {},
      fetchImpl: fetchMismatch,
      downloadImpl,
    });

    await updater.checkForUpdates({ manual: true });
    const res = await updater.installUpdate();
    expect(res.phase).toBe('error');
    expect(res.error).toContain('does not match');
    expect(downloadImpl).not.toHaveBeenCalled();
  });

  it('schedules automatic checks only when enabled', async () => {
    vi.useFakeTimers();
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify(makeReleasePayload({ tag: 'v0.13.5' })), { status: 200 })) as unknown as typeof fetch;

    let enabled = false;
    const updater = new AppUpdater({
      currentVersion: '0.13.5',
      platform: 'linux',
      arch: 'x64',
      initialDelayMs: 1000,
      checkIntervalMs: 5000,
      isEnabled: () => enabled,
      getSkippedVersion: () => null,
      setSkippedVersion: () => {},
      getRunningTurns: () => [],
      confirmRestart: async () => true,
      applyAndRestart: async () => {},
      capability: { canSelfUpdate: false, targetPath: null, assetName: 'AgenticDeck-x86_64.AppImage' },
      fetchImpl,
    });

    updater.start();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(fetchImpl).not.toHaveBeenCalled();

    enabled = true;
    updater.settingsChanged();
    await vi.advanceTimersByTimeAsync(1000);
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(5000);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    updater.stop();
  });
});

describe('applyUpdateAndRelaunch & cleanupUpdateArtifacts', () => {
  it('replaces Linux AppImage atomically, marks executable, closes daemon, and relaunches with clean env', async () => {
    const dir = makeTempDir();
    const targetPath = path.join(dir, 'AgenticDeck-x86_64.AppImage');
    const stagedPath = stagingPathFor(targetPath, '0.14.0', 'linux');
    fs.writeFileSync(targetPath, 'old-appimage');
    fs.writeFileSync(stagedPath, 'new-appimage');

    const order: string[] = [];
    const spawnCalls: Array<{ cmd: string; args: string[]; env?: NodeJS.ProcessEnv }> = [];

    await applyUpdateAndRelaunch({
      platform: 'linux',
      targetPath,
      stagedPath,
      env: { PATH: '/usr/bin', APPIMAGE: targetPath, APPDIR: '/tmp/.mount_old' },
      releaseLock: () => order.push('releaseLock'),
      closeDaemon: async () => {
        order.push('closeDaemon');
      },
      stopGamingKeychain: async () => {
        order.push('stopGamingKeychain');
      },
      spawnProcess: (cmd, args, opts) => {
        order.push('spawn');
        spawnCalls.push({ cmd, args, env: opts.env });
        return { unref: () => order.push('unref') };
      },
      exit: (code) => order.push(`exit:${code}`),
    });

    expect(fs.readFileSync(targetPath, 'utf8')).toBe('new-appimage');
    expect(fs.existsSync(stagedPath)).toBe(false);
    if (process.platform !== 'win32') {
      expect((fs.statSync(targetPath).mode & 0o111) !== 0).toBe(true);
    }
    expect(order).toEqual(['releaseLock', 'closeDaemon', 'stopGamingKeychain', 'spawn', 'unref', 'exit:0']);
    expect(spawnCalls[0]?.cmd).toBe(targetPath);
    expect(spawnCalls[0]?.env?.APPIMAGE).toBeUndefined();
    expect(spawnCalls[0]?.env?.APPDIR).toBeUndefined();
  });

  it('spawns a hidden PowerShell swap helper on Windows with paths passed strictly via env vars', async () => {
    const dir = makeTempDir();
    const tmpDir = makeTempDir();
    const targetPath = path.join(dir, 'AgenticDeck-win-x64.exe');
    const stagedPath = stagingPathFor(targetPath, '0.14.0', 'win32');
    fs.writeFileSync(targetPath, 'old-exe');
    fs.writeFileSync(stagedPath, 'new-exe');

    const spawnCalls: Array<{ cmd: string; args: string[]; env?: NodeJS.ProcessEnv; windowsHide?: boolean }> = [];
    let exitCode: number | null = null;

    await applyUpdateAndRelaunch({
      platform: 'win32',
      targetPath,
      stagedPath,
      pid: 4242,
      ppid: 1212,
      tmpDir,
      env: { PORTABLE_EXECUTABLE_FILE: targetPath, SystemRoot: 'C:\\Windows' },
      releaseLock: () => {},
      closeDaemon: async () => {},
      spawnProcess: (cmd, args, opts) => {
        spawnCalls.push({ cmd, args, env: opts.env, windowsHide: opts.windowsHide });
        return { unref: () => {} };
      },
      exit: (code) => {
        exitCode = code;
      },
    });

    expect(exitCode).toBe(0);
    expect(spawnCalls).toHaveLength(1);
    const call = spawnCalls[0]!;
    expect(call.windowsHide).toBe(true);
    expect(call.args).toContain('-WindowStyle');
    expect(call.args).toContain('Hidden');
    expect(call.env?.PORTABLE_EXECUTABLE_FILE).toBeUndefined();
    expect(call.env?.LC_UPDATE_PID).toBe('4242');
    expect(call.env?.LC_UPDATE_PPID).toBe('1212');
    expect(call.env?.LC_UPDATE_TARGET).toBe(targetPath);
    expect(call.env?.LC_UPDATE_STAGED).toBe(stagedPath);
    const scriptPath = call.env?.LC_UPDATE_SCRIPT;
    expect(scriptPath && fs.existsSync(scriptPath)).toBe(true);
    expect(buildWindowsSwapScript()).toContain('Start-Process -FilePath $target');
  });

  it('cleans up leftover staging, backup, and stale temp PowerShell scripts on startup', () => {
    const dir = makeTempDir();
    const tmpDir = makeTempDir();
    const targetPath = path.join(dir, 'AgenticDeck-win-x64.exe');
    const keepFile = path.join(dir, 'AgenticDeck-win-x64.exe');
    const staged = path.join(dir, '.AgenticDeck-update-0.14.0.exe');
    const part = path.join(dir, '.AgenticDeck-update-0.14.0.exe.part');
    const backup = path.join(dir, 'AgenticDeck-win-x64.exe.update-backup');
    const oldPs1 = path.join(tmpDir, 'agenticdeck-update-123-456.ps1');

    for (const f of [keepFile, staged, part, backup, oldPs1]) {
      fs.writeFileSync(f, 'x');
    }

    cleanupUpdateArtifacts(targetPath, { tmpDir, nowMs: Date.now() + 120_000 });

    expect(fs.existsSync(keepFile)).toBe(true);
    expect(fs.existsSync(staged)).toBe(false);
    expect(fs.existsSync(part)).toBe(false);
    expect(fs.existsSync(backup)).toBe(false);
    expect(fs.existsSync(oldPs1)).toBe(false);
  });
});
