import { describe, expect, it } from 'vitest';
import {
  WINDOWS_APP_ID,
  applyWindowsTaskbarDetails,
  configureWindowsAppId,
  getWindowsAppDetails,
  type WindowsAppDetails,
} from '../src/windows-taskbar';

describe('Windows taskbar identity', () => {
  it('sets AppUserModelId on Windows and skips other platforms', () => {
    const ids: string[] = [];
    const appObj = { setAppUserModelId: (id: string) => void ids.push(id) };

    expect(configureWindowsAppId(appObj, 'linux')).toBe(false);
    expect(configureWindowsAppId(appObj, 'darwin')).toBe(false);
    expect(ids).toEqual([]);

    expect(configureWindowsAppId(appObj, 'win32')).toBe(true);
    expect(WINDOWS_APP_ID).toBe('dev.agenticdeck.desktop');
    expect(ids).toEqual([WINDOWS_APP_ID]);
  });

  it('builds portable relaunch details using PORTABLE_EXECUTABLE_FILE on Windows', () => {
    const exePath = 'C:\\Users\\My User\\Downloads\\AgenticDeck-win-x64.exe';
    const details = getWindowsAppDetails({
      platform: 'win32',
      env: { PORTABLE_EXECUTABLE_FILE: `  ${exePath}  ` },
    });

    expect(details).toEqual({
      appId: WINDOWS_APP_ID,
      appIconPath: exePath,
      appIconIndex: 0,
      relaunchCommand: `"${exePath}"`,
      relaunchDisplayName: 'AgenticDeck',
    });
  });

  it('applies app details to the window when running from the portable exe', () => {
    const applied: WindowsAppDetails[] = [];
    const win = { setAppDetails: (d: WindowsAppDetails) => void applied.push(d) };
    const exePath = 'C:\\apps\\AgenticDeck\\AgenticDeck-win-x64.exe';

    expect(
      applyWindowsTaskbarDetails(win, {
        platform: 'win32',
        env: { PORTABLE_EXECUTABLE_FILE: exePath },
      })
    ).toBe(true);
    expect(applied).toHaveLength(1);
    expect(applied[0]?.relaunchCommand).toBe(`"${exePath}"`);
    expect(applied[0]?.appIconPath).toBe(exePath);
  });

  it('does nothing outside Windows or without PORTABLE_EXECUTABLE_FILE', () => {
    const applied: WindowsAppDetails[] = [];
    const win = { setAppDetails: (d: WindowsAppDetails) => void applied.push(d) };

    expect(applyWindowsTaskbarDetails(win, { platform: 'win32', env: {} })).toBe(false);
    expect(applyWindowsTaskbarDetails(win, { platform: 'win32', env: { PORTABLE_EXECUTABLE_FILE: '   ' } })).toBe(false);
    expect(
      applyWindowsTaskbarDetails(win, {
        platform: 'linux',
        env: { PORTABLE_EXECUTABLE_FILE: '/tmp/AgenticDeck.exe' },
      })
    ).toBe(false);
    expect(applied).toEqual([]);
  });
});
