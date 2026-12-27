import { describe, expect, it } from 'vitest';
import {
  captureInstanceIdentity,
  cleanLaunchEnv,
  createSecondInstanceHandler,
  differentBuildDialogText,
  isDifferentBuild,
  parseIncomingIdentity,
  resolveLaunchExecutable,
  type InstanceIdentity,
} from '../src/single-instance';

const baseIdentity: InstanceIdentity = {
  executablePath: 'C:\\Users\\TestUser\\Downloads\\AgenticDeck-win-x64.exe',
  version: '0.8.1',
  mtimeMs: 1798060200000,
  size: 84259941,
};

describe('single-instance build detection', () => {
  it('resolves the user-launched executable per platform', () => {
    expect(
      resolveLaunchExecutable({
        platform: 'win32',
        env: { PORTABLE_EXECUTABLE_FILE: 'C:\\Downloads\\AgenticDeck-win-x64.exe' },
        execPath: 'C:\\Temp\\LocalCode-app\\AgenticDeck.exe',
      })
    ).toBe('C:\\Downloads\\AgenticDeck-win-x64.exe');

    expect(
      resolveLaunchExecutable({
        platform: 'linux',
        env: { APPIMAGE: '/home/user/AgenticDeck-x86_64.AppImage' },
        execPath: '/tmp/.mount_abc/agenticdeck',
      })
    ).toBe('/home/user/AgenticDeck-x86_64.AppImage');

    expect(
      resolveLaunchExecutable({
        platform: 'win32',
        env: {},
        execPath: 'C:\\apps\\AgenticDeck\\node_modules\\electron\\electron.exe',
      })
    ).toBe('C:\\apps\\AgenticDeck\\node_modules\\electron\\electron.exe');
  });

  it('captures file stats and tolerates missing files', () => {
    const ok = captureInstanceIdentity({
      version: '0.8.1',
      platform: 'win32',
      env: { PORTABLE_EXECUTABLE_FILE: baseIdentity.executablePath },
      statSync: () => ({ mtimeMs: 1798060200123.7, size: 12345 }),
    });
    expect(ok).toEqual({
      executablePath: baseIdentity.executablePath,
      version: '0.8.1',
      mtimeMs: 1798060200124,
      size: 12345,
    });

    const missing = captureInstanceIdentity({
      version: '0.8.1',
      platform: 'win32',
      env: { PORTABLE_EXECUTABLE_FILE: baseIdentity.executablePath },
      statSync: () => {
        throw new Error('ENOENT');
      },
    });
    expect(missing).toMatchObject({ mtimeMs: null, size: null });
  });

  it('detects same vs different or rebuilt executables', () => {
    // Exact same build (including Windows case differences)
    expect(
      isDifferentBuild(
        baseIdentity,
        { ...baseIdentity, executablePath: baseIdentity.executablePath.toLowerCase() },
        'win32'
      )
    ).toBe(false);

    // Different filename (e.g. LocalCode-win-x64.exe vs AgenticDeck-win-x64.exe)
    expect(
      isDifferentBuild(
        baseIdentity,
        { ...baseIdentity, executablePath: 'C:\\Users\\TestUser\\Downloads\\LocalCode-win-x64.exe' },
        'win32'
      )
    ).toBe(true);

    // Same path rebuilt on disk (renamed running exe to .old.exe, built new exe at same path)
    expect(
      isDifferentBuild(baseIdentity, { ...baseIdentity, mtimeMs: baseIdentity.mtimeMs! + 60_000 }, 'win32')
    ).toBe(true);
    expect(isDifferentBuild(baseIdentity, { ...baseIdentity, size: baseIdentity.size! + 128 }, 'win32')).toBe(true);

    // Different version
    expect(isDifferentBuild(baseIdentity, { ...baseIdentity, version: '0.8.2' }, 'win32')).toBe(true);
  });

  it('formats dialog text clearly for newer builds, same-name folders and active turns', () => {
    const newer = { ...baseIdentity, mtimeMs: baseIdentity.mtimeMs! + 120_000 };
    const text = differentBuildDialogText(baseIdentity, newer, []);
    expect(text.message).toBe('A newer AgenticDeck build was launched');
    expect(text.detail).toContain('AgenticDeck-win-x64.exe');

    const otherFolder = {
      ...baseIdentity,
      executablePath: 'C:\\apps\\AgenticDeck\\releases\\AgenticDeck-win-x64.exe',
    };
    const pathText = differentBuildDialogText(baseIdentity, otherFolder, [
      { sessionId: 's1', title: 'Fix shaders', backend: 'antigravity', workspaceId: 'w1' },
    ]);
    expect(pathText.message).toBe('A different AgenticDeck build was launched');
    expect(pathText.detail).toContain('C:\\Users\\TestUser\\Downloads\\AgenticDeck-win-x64.exe');
    expect(pathText.detail).toContain('C:\\apps\\AgenticDeck\\releases\\AgenticDeck-win-x64.exe');
    expect(pathText.detail).toContain('Fix shaders');
  });

  it('strips portable/AppImage env vars when spawning a replacement build', () => {
    const cleaned = cleanLaunchEnv({
      PATH: 'C:\\Windows',
      PORTABLE_EXECUTABLE_FILE: 'C:\\old.exe',
      PORTABLE_EXECUTABLE_DIR: 'C:\\',
      PORTABLE_EXECUTABLE_APP_FILENAME: 'old.exe',
      APPIMAGE: '/tmp/old.AppImage',
      APPDIR: '/tmp/.mount',
      OWD: '/home/user',
      LOCAL_CODE_HOME: 'C:\\data',
    });
    expect(cleaned.PATH).toBe('C:\\Windows');
    expect(cleaned.LOCAL_CODE_HOME).toBe('C:\\data');
    expect(cleaned.PORTABLE_EXECUTABLE_FILE).toBeUndefined();
    expect(cleaned.APPIMAGE).toBeUndefined();
  });

  it('focuses on same build, prompts and switches on a different build, and deduplicates prompts', async () => {
    expect(parseIncomingIdentity(null)).toBeNull();
    expect(parseIncomingIdentity({ executablePath: '' })).toBeNull();

    let focused = 0;
    const switched: string[] = [];
    let resolveConfirm!: (ok: boolean) => void;
    let confirmCalls = 0;

    const handler = createSecondInstanceHandler({
      current: baseIdentity,
      platform: 'win32',
      focusWindow: () => {
        focused += 1;
      },
      getRunningTurns: () => [],
      executableExists: () => true,
      confirmSwitch: () => {
        confirmCalls += 1;
        return new Promise<boolean>((resolve) => {
          resolveConfirm = resolve;
        });
      },
      switchTo: (exe) => {
        switched.push(exe);
      },
    });

    // Same build -> just focus, no prompt
    expect(await handler(baseIdentity)).toBe('focused');
    expect(focused).toBe(1);
    expect(confirmCalls).toBe(0);

    // Missing additionalData (old build) -> just focus
    expect(await handler({})).toBe('focused');
    expect(confirmCalls).toBe(0);

    // Different build -> prompts once; concurrent second launch is ignored while prompt is open
    const newer = { ...baseIdentity, mtimeMs: baseIdentity.mtimeMs! + 30_000 };
    const p1 = handler(newer);
    const p2 = handler(newer);
    expect(await p2).toBe('ignored');
    expect(confirmCalls).toBe(1);
    resolveConfirm(true);
    expect(await p1).toBe('switched');
    expect(switched).toEqual([newer.executablePath]);
  });
});
