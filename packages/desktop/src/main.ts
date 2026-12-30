import './steam-env'; // first: changes process.env before anything reads it
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { app, BrowserWindow, dialog, ipcMain, Menu, safeStorage, screen, shell } from 'electron';
import { CredentialStore, getLocalCodeHome } from '@local-code/core';
import { LOCAL_AUTH_COOKIE, startDaemon, type RunningDaemon } from '@local-code/daemon';
import { applyUpdateAndRelaunch, cleanupUpdateArtifacts } from './app-update-apply';
import { AppUpdater } from './app-updater';
import { closeWarningText, createCloseGuard } from './close-warning';
import { isAppUrl, isLocalPage, isSafeExternalUrl, isSafeRevealPath } from './external-links';
import { openGamingKeychain } from './gaming-keychain';
import { keychainProtector } from './keychain';
import { flashOnAgentEvents } from './taskbar-alert';
import { restrictPermissions } from './media-permissions';
import {
  captureInstanceIdentity,
  cleanLaunchEnv,
  createSecondInstanceHandler,
  differentBuildDialogText,
} from './single-instance';
import { STARTING_PAGE_URL, windowPainted } from './starting-page';
import { applyWindowsTaskbarDetails, configureWindowsAppId } from './windows-taskbar';

configureWindowsAppId(app);
const currentIdentity = captureInstanceIdentity({ version: app.getVersion() });

// Ensure portable Chromium profile & AgenticDeck SQLite state live together
// inside local_code_data/ next to the .exe or .AppImage
const dataHome = getLocalCodeHome();
app.setPath('userData', path.join(dataHome, 'desktop-profile'));

let mainWindow: BrowserWindow | null = null;
let daemon: RunningDaemon | null = null;

// Closing the app ends running turns, so ask first
const holdClose = createCloseGuard({
  getRunningTurns: () => daemon?.sessions.runningTurns() ?? [],
  confirm: async (turns) => {
    const options: Electron.MessageBoxOptions = {
      type: 'warning',
      title: 'AgenticDeck',
      ...closeWarningText(turns),
      buttons: ['Keep working', 'Close anyway'],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
    };
    const win = mainWindow;
    if (win?.isMinimized()) win.restore();
    const { response } = win ? await dialog.showMessageBox(win, options) : await dialog.showMessageBox(options);
    return response === 1;
  },
  quit: () => app.quit(),
});

async function bootDaemon(onSettingsChanged?: () => void): Promise<RunningDaemon> {
  const webDistDir = path.join(__dirname, 'web');
  const preferredPort = Number(process.env.LOCAL_CODE_PORT ?? 4111);
  const credentials = new CredentialStore(undefined, keychainProtector(safeStorage));

  try {
    return await startDaemon({
      host: '127.0.0.1',
      port: preferredPort,
      webDistDir,
      cliUpdateChecks: true,
      githubLogin: true,
      credentials,
      onSettingsChanged,
    });
  } catch {
    // Fallback to an ephemeral localhost port if 4111 is already busy
    return await startDaemon({
      host: '127.0.0.1',
      port: 0,
      webDistDir,
      cliUpdateChecks: true,
      githubLogin: true,
      credentials,
      onSettingsChanged,
    });
  }
}

/** Opens the app window; without a `url` it shows the starting page until `openApp`. */
function createWindow(url?: string, localAuthToken?: string): BrowserWindow {
  const iconPath = path.join(__dirname, 'icon.png');
  // Open at ~90% of the screen's work area (capped) so the full top bar fits on first launch
  const workArea = screen.getPrimaryDisplay().workAreaSize;
  const win = new BrowserWindow({
    width: Math.max(960, Math.min(1720, Math.round(workArea.width * 0.9))),
    height: Math.max(620, Math.min(1080, Math.round(workArea.height * 0.9))),
    minWidth: 960,
    minHeight: 620,
    title: 'AgenticDeck',
    backgroundColor: '#101114',
    autoHideMenuBar: true,
    show: false,
    icon: iconPath,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  // Pinning the running taskbar button should point back to the portable .exe, not %TEMP%
  applyWindowsTaskbarDetails(win);

  // Keep a minimal keyboard-accessible menu (Alt toggles on Windows/Linux)
  const menu = Menu.buildFromTemplate([
    {
      label: 'File',
      submenu: [{ role: 'quit' }],
    },
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { role: 'selectAll' },
      ],
    },
    {
      label: 'View',
      submenu: [
        { role: 'reload' },
        { role: 'forceReload' },
        { role: 'toggleDevTools' },
        { type: 'separator' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
      ],
    },
  ]);
  Menu.setApplicationMenu(menu);

  // Open external links (GitHub token page, PR URLs, etc.) in the user's system browser
  win.webContents.setWindowOpenHandler(({ url: targetUrl }) => {
    if (isLocalPage(targetUrl)) return { action: 'allow' };
    if (isSafeExternalUrl(targetUrl)) void shell.openExternal(targetUrl);
    return { action: 'deny' };
  });

  win.webContents.on('will-navigate', (event, targetUrl) => {
    if (daemon && isAppUrl(targetUrl, daemon.url)) return;
    // Always block file:// or external navigations so drag-and-dropping images/files
    // onto the window never replaces the AgenticDeck UI
    event.preventDefault();
    if (isSafeExternalUrl(targetUrl)) {
      void shell.openExternal(targetUrl);
    }
  });

  win.once('ready-to-show', () => {
    win.show();
  });

  win.on('focus', () => {
    // Opening the window clears a pending taskbar alert
    win.flashFrame(false);
    // Windows: after a native dialog the page can be left without keyboard input
    if (!win.webContents.isDevToolsFocused()) win.webContents.focus();
  });

  win.on('close', (event) => {
    holdClose(event);
  });

  win.on('closed', () => {
    mainWindow = null;
  });

  if (url) void openApp(win, url, localAuthToken);
  else void win.loadURL(STARTING_PAGE_URL);
  return win;
}

async function openApp(win: BrowserWindow, url: string, localAuthToken?: string): Promise<void> {
  // Microphone (voice input) and clipboard writes for the app's own origin only
  restrictPermissions(win.webContents.session, url);
  if (localAuthToken) {
    // Authenticate the renderer before loading so HTML, API, WS, and local-image requests all carry the cookie
    await win.webContents.session.cookies.set({
      url,
      name: LOCAL_AUTH_COOKIE,
      value: localAuthToken,
      httpOnly: true,
      sameSite: 'strict',
      path: '/',
    });
  }
  if (win.isDestroyed()) return;
  // Going back must not return to the starting page
  win.webContents.once('did-navigate', () => win.webContents.navigationHistory.clear());
  void win.loadURL(url);
}

const isSmokeTest = process.argv.includes('--smoke-test');

if (isSmokeTest) {
  app.whenReady().then(async () => {
    try {
      const d = await startDaemon({
        host: '127.0.0.1',
        port: 0,
        dbPath: ':memory:',
        webDistDir: path.join(__dirname, 'web'),
        localAuthFilePath: false,
      });
      const healthRes = await fetch(`${d.url}/api/health`);
      const htmlRes = await fetch(`${d.url}/`);
      const health = (await healthRes.json()) as { ok?: boolean };
      const html = await htmlRes.text();
      await d.close();
      if (!health.ok || !html.includes('AgenticDeck')) {
        console.error('Desktop smoke test failed: unexpected daemon response');
        app.exit(1);
        return;
      }
      console.log(`AgenticDeck desktop smoke test OK (Node ${process.versions.node}, Electron ${process.versions.electron})`);
      app.exit(0);
    } catch (err) {
      console.error('Desktop smoke test error:', err);
      app.exit(1);
    }
  });
} else {
  const gotLock = app.requestSingleInstanceLock(currentIdentity);
  if (!gotLock) {
    app.exit(0);
  } else {
    // Before `ready`: Electron chooses its keychain then, and doesn't recognise KDE's in Gaming Mode
    const gamingKeychain = openGamingKeychain();
    if (gamingKeychain?.open) app.commandLine.appendSwitch('password-store', 'kwallet6');

    // Clean up any leftover staging or backup files from an earlier self-update
    cleanupUpdateArtifacts(currentIdentity.executablePath);

    const appUpdater = new AppUpdater({
      currentVersion: currentIdentity.version,
      isEnabled: () => daemon?.db.getSettings().appUpdateChecks !== false,
      getSkippedVersion: () => daemon?.db.getMeta<string>('appUpdateSkippedVersion') ?? null,
      setSkippedVersion: (version) => {
        if (!daemon) return;
        if (version) daemon.db.setMeta('appUpdateSkippedVersion', version);
        else daemon.db.deleteMeta('appUpdateSkippedVersion');
      },
      getRunningTurns: () => daemon?.sessions.runningTurns() ?? [],
      confirmRestart: async (turns) => {
        const win = mainWindow && !mainWindow.isDestroyed() ? mainWindow : null;
        const options: Electron.MessageBoxOptions = {
          type: 'warning',
          title: 'AgenticDeck',
          ...closeWarningText(turns),
          buttons: ['Keep working', 'Restart and update'],
          defaultId: 0,
          cancelId: 0,
          noLink: true,
        };
        if (win?.isMinimized()) win.restore();
        const { response } = win ? await dialog.showMessageBox(win, options) : await dialog.showMessageBox(options);
        return response === 1;
      },
      applyAndRestart: async ({ targetPath, stagedPath }) => {
        await applyUpdateAndRelaunch({
          targetPath,
          stagedPath,
          releaseLock: () => app.releaseSingleInstanceLock(),
          closeDaemon: async () => {
            const closing = daemon;
            daemon = null;
            if (closing) await closing.close();
          },
          stopGamingKeychain: async () => {
            await gamingKeychain?.stop();
          },
          exit: (code) => app.exit(code),
        });
      },
    });

    appUpdater.subscribe((state) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('app-update:state', state);
      }
    });

    const handleSecondInstance = createSecondInstanceHandler({
      current: currentIdentity,
      focusWindow: () => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          if (mainWindow.isMinimized()) mainWindow.restore();
          mainWindow.show();
          mainWindow.focus();
        } else if (daemon) {
          mainWindow = createWindow(daemon.url, daemon.localAuthToken);
        }
      },
      getRunningTurns: () => daemon?.sessions.runningTurns() ?? [],
      confirmSwitch: async (current, incoming, turns) => {
        const win = mainWindow && !mainWindow.isDestroyed() ? mainWindow : null;
        const options: Electron.MessageBoxOptions = {
          type: turns.length > 0 ? 'warning' : 'info',
          title: 'AgenticDeck',
          ...differentBuildDialogText(current, incoming, turns),
          buttons: ['Keep current window', 'Switch to launched build'],
          defaultId: turns.length > 0 ? 0 : 1,
          cancelId: 0,
          noLink: true,
        };
        const { response } = win ? await dialog.showMessageBox(win, options) : await dialog.showMessageBox(options);
        return response === 1;
      },
      switchTo: async (executablePath) => {
        app.releaseSingleInstanceLock();
        const closing = daemon;
        daemon = null;
        if (closing) {
          await closing.close().catch(() => {});
        }
        // The new build must start its own, not find this one while it is ending
        await gamingKeychain?.stop();
        const child = spawn(executablePath, [], {
          detached: true,
          stdio: 'ignore',
          windowsHide: true,
          env: cleanLaunchEnv(process.env),
        });
        child.unref();
        app.exit(0);
      },
    });

    app.on('second-instance', (_event, _argv, _cwd, additionalData) => {
      void handleSecondInstance(additionalData);
    });

    ipcMain.handle('auth:localToken', (event) => {
      if (!daemon) return null;
      const senderUrl = event.senderFrame?.url ?? '';
      if (!isAppUrl(senderUrl, daemon.url)) return null;
      return daemon.localAuthToken;
    });
    ipcMain.handle('app:info', () => currentIdentity);
    ipcMain.handle('app-update:state', () => appUpdater.getState());
    ipcMain.handle('app-update:check', () => appUpdater.checkForUpdates({ manual: true }));
    ipcMain.handle('app-update:install', () => appUpdater.installUpdate());
    ipcMain.handle('app-update:cancel', () => appUpdater.cancelDownload());
    ipcMain.handle('app-update:dismiss', () => appUpdater.dismissForSession());
    ipcMain.handle('app-update:skip', (_evt, version: unknown) =>
      appUpdater.skipVersion(typeof version === 'string' ? version : '')
    );

    ipcMain.handle('dialog:pickFolder', async () => {
      const targetWin = mainWindow ?? BrowserWindow.getFocusedWindow();
      const result = targetWin
        ? await dialog.showOpenDialog(targetWin, {
            title: 'Select Local Repository Folder',
            properties: ['openDirectory'],
          })
        : await dialog.showOpenDialog({
            title: 'Select Local Repository Folder',
            properties: ['openDirectory'],
          });
      return result.canceled ? null : (result.filePaths[0] ?? null);
    });

    ipcMain.handle('shell:openExternal', async (_evt, targetUrl: string) => {
      if (typeof targetUrl === 'string' && /^https?:\/\//i.test(targetUrl)) {
        await shell.openExternal(targetUrl);
      }
    });

    ipcMain.handle('shell:showItemInFolder', (_evt, filePath: string): boolean => {
      if (typeof filePath !== 'string' || !isSafeRevealPath(filePath)) return false;
      if (!fs.existsSync(filePath)) return false;
      shell.showItemInFolder(filePath);
      return true;
    });

    app.whenReady().then(async () => {
      try {
        const win = createWindow();
        mainWindow = win;
        await windowPainted(win);
        // Closed while starting: the app is already quitting
        if (win.isDestroyed()) return;
        daemon = await bootDaemon(() => appUpdater.settingsChanged());
        if (win.isDestroyed()) {
          app.quit();
          return;
        }
        flashOnAgentEvents(daemon.sessions, () => mainWindow);
        await openApp(win, daemon.url, daemon.localAuthToken);
        appUpdater.start();
      } catch (err) {
        dialog.showErrorBox(
          'AgenticDeck Failed to Start',
          err instanceof Error ? err.message : String(err)
        );
        app.exit(1);
      }
    });

    app.on('window-all-closed', () => {
      app.quit();
    });

    app.on('before-quit', (event) => {
      if (holdClose(event)) return;
      appUpdater.stop();
      if (daemon) {
        event.preventDefault();
        const closing = daemon;
        daemon = null;
        void closing.close().finally(() => {
          app.exit(0);
        });
      }
    });
  }
}
