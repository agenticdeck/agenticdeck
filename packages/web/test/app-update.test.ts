import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { AppUpdateNoticeCard, AppUpdatePanel, type AppUpdateController } from '../src/components/AppUpdate';
import {
  appUpdatePercent,
  formatBytes,
  formatDownloadProgress,
  shouldShowAppUpdateBell,
} from '../src/utils/app-update';
import type { AppUpdateState } from '../src/types';

function makeState(patch: Partial<AppUpdateState> = {}): AppUpdateState {
  return {
    currentVersion: '0.13.5',
    phase: 'up-to-date',
    checkedAt: 1770000000000,
    available: null,
    canSelfUpdate: true,
    progress: null,
    error: null,
    skippedVersion: null,
    dismissedForSession: false,
    notify: false,
    ...patch,
  };
}

function makeController(state: AppUpdateState | null, supported = true): AppUpdateController {
  return {
    supported,
    state,
    checkNow: vi.fn(async () => {}),
    install: vi.fn(async () => {}),
    cancel: vi.fn(async () => {}),
    dismiss: vi.fn(async () => {}),
    skip: vi.fn(async () => {}),
  };
}

describe('app-update UI & helpers', () => {
  it('formats byte sizes and download percentages', () => {
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(2048)).toBe('2.0 KB');
    expect(formatBytes(1024 * 1024 * 85)).toBe('85.0 MB');
    expect(appUpdatePercent({ received: 25, total: 100 })).toBe(25);
    expect(appUpdatePercent({ received: 25, total: null })).toBeNull();
    expect(formatDownloadProgress({ received: 50 * 1024 * 1024, total: 100 * 1024 * 1024 })).toBe(
      '50.0 MB / 100.0 MB (50%)'
    );
  });

  it('decides when to surface the app update in the notifications bell', () => {
    expect(shouldShowAppUpdateBell(null)).toBe(false);
    expect(shouldShowAppUpdateBell(makeState({ phase: 'up-to-date', notify: false }))).toBe(false);
    expect(shouldShowAppUpdateBell(makeState({ phase: 'available', notify: true }))).toBe(true);
    expect(shouldShowAppUpdateBell(makeState({ phase: 'downloading', notify: false }))).toBe(true);
    expect(shouldShowAppUpdateBell(makeState({ phase: 'available', notify: false, dismissedForSession: true }))).toBe(
      false
    );
  });

  it('renders available update with release notes and Update & restart button in Settings → About', () => {
    const state = makeState({
      phase: 'available',
      notify: true,
      canSelfUpdate: true,
      available: {
        version: '0.14.0',
        tagName: 'v0.14.0',
        releaseUrl: 'https://github.com/agenticdeck/agenticdeck/releases/tag/v0.14.0',
        notes: '- Added in-app self-update',
        publishedAt: '2026-04-20T00:00:00Z',
        assetName: 'AgenticDeck-x86_64.AppImage',
        assetSize: 90 * 1024 * 1024,
      },
    });
    const html = renderToStaticMarkup(
      React.createElement(AppUpdatePanel, {
        automatic: true,
        onAutomaticChange: () => {},
        controller: makeController(state, true),
      })
    );
    expect(html).toContain('Check for updates');
    expect(html).toContain('Version v0.14.0 is available');
    expect(html).toContain('Update &amp; restart');
    expect(html).toContain('Added in-app self-update');
  });

  it('renders fallback release link and reason when in-place update is unavailable', () => {
    const state = makeState({
      phase: 'available',
      notify: true,
      canSelfUpdate: false,
      selfUpdateReason: 'In-place updates only run from the packaged AppImage.',
      available: {
        version: '0.14.0',
        tagName: 'v0.14.0',
        releaseUrl: 'https://github.com/agenticdeck/agenticdeck/releases/tag/v0.14.0',
        notes: '',
        publishedAt: null,
        assetName: 'AgenticDeck-x86_64.AppImage',
        assetSize: null,
      },
    });
    const html = renderToStaticMarkup(
      React.createElement(AppUpdatePanel, {
        automatic: false,
        onAutomaticChange: () => {},
        controller: makeController(state, true),
      })
    );
    expect(html).toContain('Open release page');
    expect(html).not.toContain('Update &amp; restart');
    expect(html).toContain('packaged AppImage');
  });

  it('renders downloading progress in the notifications bell card', () => {
    const state = makeState({
      phase: 'downloading',
      progress: { received: 25 * 1024 * 1024, total: 100 * 1024 * 1024 },
      available: {
        version: '0.14.0',
        tagName: 'v0.14.0',
        releaseUrl: 'https://github.com/agenticdeck/agenticdeck/releases/tag/v0.14.0',
        notes: '',
        publishedAt: null,
        assetName: 'AgenticDeck-win-x64.exe',
        assetSize: 100 * 1024 * 1024,
      },
    });
    const html = renderToStaticMarkup(
      React.createElement(AppUpdateNoticeCard, {
        state,
        onInstall: () => {},
        onCancel: () => {},
        onDismiss: () => {},
        onSkip: () => {},
        onOpenDetails: () => {},
      })
    );
    expect(html).toContain('AgenticDeck v0.14.0 available');
    expect(html).toContain('25.0 MB / 100.0 MB (25%)');
    expect(html).toContain('Cancel');
  });
});
