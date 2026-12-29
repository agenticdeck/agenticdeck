import type { AppUpdateProgress, AppUpdateState } from '../types';
import { SOURCE_URL } from './about';

export const APP_RELEASES_URL = `${SOURCE_URL}/releases`;

export interface DesktopAppUpdateBridge {
  getState: () => Promise<AppUpdateState>;
  check: () => Promise<AppUpdateState>;
  install: () => Promise<AppUpdateState>;
  cancel: () => Promise<AppUpdateState>;
  dismiss: () => Promise<AppUpdateState>;
  skip: (version: string) => Promise<AppUpdateState>;
  onStateChange: (listener: (state: AppUpdateState) => void) => () => void;
}

interface DesktopWindow {
  localCodeDesktop?: {
    openExternal?: (url: string) => Promise<void>;
    appUpdate?: DesktopAppUpdateBridge;
  };
}

export function getDesktopAppUpdateBridge(): DesktopAppUpdateBridge | null {
  if (typeof window === 'undefined') return null;
  return (window as unknown as DesktopWindow).localCodeDesktop?.appUpdate ?? null;
}

export function openReleaseLink(url: string): void {
  if (typeof window === 'undefined') return;
  const openExternal = (window as unknown as DesktopWindow).localCodeDesktop?.openExternal;
  if (openExternal) {
    void openExternal(url);
  } else {
    window.open(url, '_blank', 'noopener,noreferrer');
  }
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(1)} MB`;
  return `${(mb / 1024).toFixed(2)} GB`;
}

export function appUpdatePercent(progress: AppUpdateProgress | null): number | null {
  if (!progress || !progress.total || progress.total <= 0) return null;
  return Math.max(0, Math.min(100, Math.round((progress.received / progress.total) * 100)));
}

/** True when the sidebar notification bell should surface an app update entry. */
export function shouldShowAppUpdateBell(state: AppUpdateState | null): boolean {
  if (!state) return false;
  if (state.notify) return true;
  if (state.phase === 'downloading' || state.phase === 'verifying' || state.phase === 'installing') {
    return true;
  }
  if (state.phase === 'error' && state.available && !state.dismissedForSession) {
    return true;
  }
  return false;
}

export function formatDownloadProgress(progress: AppUpdateProgress | null): string {
  if (!progress) return 'Downloading…';
  const pct = appUpdatePercent(progress);
  if (progress.total && pct !== null) {
    return `${formatBytes(progress.received)} / ${formatBytes(progress.total)} (${pct}%)`;
  }
  return `${formatBytes(progress.received)} downloaded`;
}
