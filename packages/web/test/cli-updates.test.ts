import { describe, expect, it } from 'vitest';
import type { CliUpdateStatus, CliUpdatesState } from '../src/types';
import { cliUpdateNotices, cliUpdateSummary } from '../src/utils/cli-updates';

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
});
