import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('localCodeDesktop', {
  isDesktop: true,
  platform: process.platform,
  pickFolder: (): Promise<string | null> => ipcRenderer.invoke('dialog:pickFolder'),
  openExternal: (url: string): Promise<void> => ipcRenderer.invoke('shell:openExternal', url),
  getAppInfo: (): Promise<{
    executablePath: string;
    version: string;
    mtimeMs: number | null;
    size: number | null;
  }> => ipcRenderer.invoke('app:info'),
});
