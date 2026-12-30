import { contextBridge, ipcRenderer } from 'electron';
import type { AppUpdateState } from '@local-code/core';
import { isGamescope } from './gamescope';

contextBridge.exposeInMainWorld('localCodeDesktop', {
  isDesktop: true,
  platform: process.platform,
  /** Steam Deck Gaming Mode: the page draws its own dropdown lists. */
  gamescope: isGamescope(process.env),
  pickFolder: (): Promise<string | null> => ipcRenderer.invoke('dialog:pickFolder'),
  openExternal: (url: string): Promise<void> => ipcRenderer.invoke('shell:openExternal', url),
  showItemInFolder: (filePath: string): Promise<boolean> =>
    ipcRenderer.invoke('shell:showItemInFolder', filePath),
  getLocalAuthToken: (): Promise<string | null> => ipcRenderer.invoke('auth:localToken'),
  getAppInfo: (): Promise<{
    executablePath: string;
    version: string;
    mtimeMs: number | null;
    size: number | null;
  }> => ipcRenderer.invoke('app:info'),
  appUpdate: {
    getState: (): Promise<AppUpdateState> => ipcRenderer.invoke('app-update:state'),
    check: (): Promise<AppUpdateState> => ipcRenderer.invoke('app-update:check'),
    install: (): Promise<AppUpdateState> => ipcRenderer.invoke('app-update:install'),
    cancel: (): Promise<AppUpdateState> => ipcRenderer.invoke('app-update:cancel'),
    dismiss: (): Promise<AppUpdateState> => ipcRenderer.invoke('app-update:dismiss'),
    skip: (version: string): Promise<AppUpdateState> => ipcRenderer.invoke('app-update:skip', version),
    onStateChange: (listener: (state: AppUpdateState) => void): (() => void) => {
      const handler = (_evt: Electron.IpcRendererEvent, state: AppUpdateState) => listener(state);
      ipcRenderer.on('app-update:state', handler);
      return () => {
        ipcRenderer.removeListener('app-update:state', handler);
      };
    },
  },
});
