import { contextBridge, ipcRenderer } from 'electron';
import { isGamescope } from './gamescope';

contextBridge.exposeInMainWorld('localCodeDesktop', {
  isDesktop: true,
  platform: process.platform,
  /** Steam Deck Gaming Mode: the page draws its own dropdown lists. */
  gamescope: isGamescope(process.env),
  pickFolder: (): Promise<string | null> => ipcRenderer.invoke('dialog:pickFolder'),
  openExternal: (url: string): Promise<void> => ipcRenderer.invoke('shell:openExternal', url),
  getAppInfo: (): Promise<{
    executablePath: string;
    version: string;
    mtimeMs: number | null;
    size: number | null;
  }> => ipcRenderer.invoke('app:info'),
});
