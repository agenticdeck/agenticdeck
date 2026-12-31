import { describe, expect, it } from 'vitest';
import type { CliUpdateStatus, CliUpdatesState } from '../src/types';
import {
  cliCompatDisplay,
  cliUpdateNotices,
  cliUpdateSummary,
  dismissCompatVersion,
  loadDismissedCompatVersions,
} from '../src/utils/cli-updates';

const cli = (patch: Partial<CliUpdateStatus> = {}): CliUpdateStatus => ({
  provider: 'claude-code',
  label: 'Claude Code',
  method: 'native',
  currentVersion: '2.1.0',
  latestVersion: '2.1.5',
  updateAvailable: true,
  canUpdate: true,
  skipped: false,
  notify: true,
  ...patch,
});

const state = (patch: Partial<CliUpdateStatus> = {}, canInstallHere = true): CliUpdatesState => ({
  enabled: true,
  checkedAt: 1,
  checking: false,
  canInstallHere,
  clis: [cli(patch)],
});

const actions = (s: CliUpdatesState) => cliUpdateNotices(s)[0].actions.map((a) => a.label);

describe('CLI update notices', () => {
  it('offers Update, Later and Skip with both versions', () => {
    expect(cliUpdateNotices(state())[0]).toMatchObject({ title: 'Claude Code update', detail: '2.1.0 → 2.1.5' });
    expect(actions(state())).toEqual(['Update', 'Later', 'Skip this version']);
  });

  it('shows nothing when there is nothing to tell', () => {
    expect(cliUpdateNotices(null)).toEqual([]);
    expect(cliUpdateNotices(state({ notify: false }))).toEqual([]);
  });

  it('explains instead of offering Update', () => {
    const busy = state({ blocked: 'A turn is running.' });
    expect(cliUpdateNotices(busy)[0].hint).toBe('A turn is running.');
    expect(actions(busy)).toEqual(['Later', 'Skip this version']);

    const manual = state({ canUpdate: false, command: 'winget upgrade X', note: 'Installed with WinGet.' });
    expect(cliUpdateNotices(manual)[0].hint).toBe('Installed with WinGet. Run: winget upgrade X');
    expect(actions(manual)).not.toContain('Update');

    const phone = state({}, false);
    expect(cliUpdateNotices(phone)[0].hint).toBe('Install it from the PC.');
    expect(actions(phone)).not.toContain('Update');
  });

  it('follows a running, finished and failed update', () => {
    const run = { output: '', fromVersion: '2.1.0' };
    expect(actions(state({ run: { ...run, state: 'running' } }))).toEqual([]);
    const done = state({ updateAvailable: false, run: { ...run, state: 'done', toVersion: '2.1.5' } });
    expect(cliUpdateNotices(done)[0]).toMatchObject({ kind: 'done', detail: '2.1.0 → 2.1.5' });
    expect(actions(done)).toEqual(['Dismiss']);
    const failed = state({ run: { ...run, state: 'failed', error: 'The disk is full.' } });
    expect(cliUpdateNotices(failed)[0]).toMatchObject({ kind: 'failed', detail: 'The disk is full.' });
    expect(actions(failed)).toEqual(['Try again', 'Dismiss']);
  });

  it('warns when the version address seems to have moved', () => {
    const moved = state({ updateAvailable: false, warning: 'Google might have moved it.' });
    expect(cliUpdateNotices(moved)[0]).toMatchObject({ kind: 'warning', detail: 'Google might have moved it.' });
    expect(actions(moved)).toEqual(['Dismiss']);
    // A version already known to be newer keeps its Update button
    expect(actions(state({ warning: 'Google might have moved it.' }))).toContain('Update');
  });

  it('summarises a CLI for Settings', () => {
    expect(cliUpdateSummary(cli())).toBe('2.1.0 → 2.1.5');
    expect(cliUpdateSummary(cli({ skipped: true }))).toBe('2.1.0 → 2.1.5 (skipped)');
    expect(cliUpdateSummary(cli({ updateAvailable: false, latestVersion: '2.1.0' }))).toBe('2.1.0 · up to date');
    expect(cliUpdateSummary(cli({ updateAvailable: false, checkError: 'offline' }))).toBe('2.1.0 · offline');
  });

  it('builds compatibility notices and persists per-version dismissal', () => {
    const store = new Map<string, string>();
    const storage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v);
      },
    };

    const newer = cli({
      currentVersion: '2.2.0',
      updateAvailable: false,
      compat: {
        testedVersion: '2.1.358',
        versionState: 'newer',
        missingFlags: [],
        hiddenFlags: ['--permission-prompt-tool'],
        checking: false,
      },
    });
    const shown = cliCompatDisplay(newer, loadDismissedCompatVersions(storage));
    expect(shown.testedLabel).toBe('tested 2.1.358');
    expect(shown.newerNotice).toContain('newer than the last tested version');
    expect(shown.hiddenNote).toContain('--permission-prompt-tool');
    expect(shown.missingNotice).toBeNull();
    expect(shown.dismissibleVersion).toBe('2.2.0');

    const dismissed = dismissCompatVersion('claude-code', '2.2.0', storage);
    expect(cliCompatDisplay(newer, dismissed).newerNotice).toBeNull();
    // A newer version re-enables the notice
    const evenNewer = { ...newer, currentVersion: '2.3.0' };
    expect(cliCompatDisplay(evenNewer, loadDismissedCompatVersions(storage)).newerNotice).toContain('2.3.0');

    const unset = cli({
      provider: 'codex',
      compat: {
        testedVersion: null,
        versionState: 'unknown',
        missingFlags: [],
        hiddenFlags: [],
        checking: false,
      },
    });
    expect(cliCompatDisplay(unset)).toMatchObject({ testedLabel: 'not set yet', newerNotice: null, missingNotice: null });

    const missing = state({
      updateAvailable: false,
      compat: {
        testedVersion: '2.1.358',
        versionState: 'newer',
        missingFlags: ['--effort'],
        hiddenFlags: [],
        checking: false,
      },
    });
    expect(cliCompatDisplay(missing.clis[0]).missingNotice).toBe('A flag AgenticDeck uses is missing: --effort');
    expect(cliUpdateNotices(missing)[0]).toMatchObject({
      kind: 'warning',
      title: 'Claude Code: compatibility issue',
      detail: 'A flag AgenticDeck uses is missing: --effort',
    });
  });
});
