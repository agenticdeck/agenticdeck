/** Matches `appId` in `electron-builder.yml`. */
export const WINDOWS_APP_ID = 'dev.agenticdeck.desktop';

export interface WindowsAppDetails {
  appId: string;
  appIconPath: string;
  appIconIndex: number;
  relaunchCommand: string;
  relaunchDisplayName: string;
}

/**
 * Tells Windows which portable `.exe` owns this window so taskbar pins
 * relaunch the portable wrapper (instead of `%TEMP%\LocalCode-app\AgenticDeck.exe`)
 * and group the running window with the pinned icon.
 */
export function getWindowsAppDetails(
  opts: { platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv } = {}
): WindowsAppDetails | null {
  const platform = opts.platform ?? process.platform;
  if (platform !== 'win32') return null;

  const env = opts.env ?? process.env;
  const portableExe = env.PORTABLE_EXECUTABLE_FILE?.trim();
  if (!portableExe) return null;

  return {
    appId: WINDOWS_APP_ID,
    appIconPath: portableExe,
    appIconIndex: 0,
    relaunchCommand: `"${portableExe.replace(/"/g, '')}"`,
    relaunchDisplayName: 'AgenticDeck',
  };
}

/** Sets the Windows AppUserModelId early so windows and notifications share one taskbar identity. */
export function configureWindowsAppId(
  appObj: { setAppUserModelId(id: string): void },
  platform: NodeJS.Platform = process.platform
): boolean {
  if (platform !== 'win32') return false;
  appObj.setAppUserModelId(WINDOWS_APP_ID);
  return true;
}

/** Applies portable relaunch details to a BrowserWindow on Windows. */
export function applyWindowsTaskbarDetails(
  win: { setAppDetails(options: WindowsAppDetails): void },
  opts: { platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv } = {}
): boolean {
  const details = getWindowsAppDetails(opts);
  if (!details) return false;
  win.setAppDetails(details);
  return true;
}
