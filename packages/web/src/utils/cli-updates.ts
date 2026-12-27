import type { CliUpdateStatus, CliUpdatesState, UpdatableCli } from '../types';

/** Window event: the daemon says the CLI update state changed. */
export const CLI_UPDATES_CHANGED = 'agenticdeck:cli-updates-changed';

export type CliUpdateAction = 'update' | 'later' | 'skip';

export interface CliUpdateNotice {
  provider: UpdatableCli;
  kind: 'available' | 'running' | 'done' | 'failed' | 'warning';
  title: string;
  detail: string;
  /** Why there is no Update button, or what to run instead. */
  hint?: string;
  actions: Array<{ action: CliUpdateAction; label: string }>;
}

const versions = (from: string | null | undefined, to: string | null | undefined) =>
  [from, to].filter(Boolean).join(' → ');

/** Why the app can't install this update right now, or null when the Update button applies. */
export function cliUpdateBlocker(cli: CliUpdateStatus, canInstallHere: boolean): string | null {
  if (!cli.canUpdate) return [cli.note, cli.command && `Run: ${cli.command}`].filter(Boolean).join(' ') || null;
  if (!canInstallHere) return 'Install it from the PC.';
  return cli.blocked ?? null;
}

function noticeOf(cli: CliUpdateStatus, canInstallHere: boolean): CliUpdateNotice {
  const base = { provider: cli.provider };
  const run = cli.run;
  if (run?.state === 'running') {
    return { ...base, kind: 'running', title: `Updating ${cli.label}…`, detail: versions(run.fromVersion, cli.latestVersion), actions: [] };
  }
  if (run?.state === 'done') {
    return {
      ...base,
      kind: 'done',
      title: `${cli.label} updated`,
      detail: versions(run.fromVersion, run.toVersion),
      actions: [{ action: 'later', label: 'Dismiss' }],
    };
  }
  const blocker = cliUpdateBlocker(cli, canInstallHere);
  const update = (label: string): CliUpdateNotice['actions'] => (blocker ? [] : [{ action: 'update', label }]);
  if (run?.state === 'failed') {
    return {
      ...base,
      kind: 'failed',
      title: `${cli.label} update failed`,
      detail: run.error ?? 'The update failed.',
      ...(blocker ? { hint: blocker } : {}),
      actions: [...update('Try again'), { action: 'later', label: 'Dismiss' }],
    };
  }
  if (cli.warning && (!cli.updateAvailable || cli.skipped)) {
    return {
      ...base,
      kind: 'warning',
      title: `${cli.label}: update check failed`,
      detail: cli.warning,
      actions: [{ action: 'later', label: 'Dismiss' }],
    };
  }
  return {
    ...base,
    kind: 'available',
    title: `${cli.label} update`,
    detail: versions(cli.currentVersion, cli.latestVersion),
    ...(blocker ? { hint: blocker } : {}),
    actions: [...update('Update'), { action: 'later', label: 'Later' }, { action: 'skip', label: 'Skip this version' }],
  };
}

/** What the notifications bell shows. */
export function cliUpdateNotices(state: CliUpdatesState | null): CliUpdateNotice[] {
  if (!state) return [];
  const canInstallHere = state.canInstallHere !== false;
  return state.clis.filter((c) => c.notify).map((c) => noticeOf(c, canInstallHere));
}

/** One line for the Settings list. */
export function cliUpdateSummary(cli: CliUpdateStatus): string {
  const installed = cli.currentVersion ?? 'unknown version';
  if (cli.updateAvailable) {
    return `${installed} → ${cli.latestVersion}${cli.skipped ? ' (skipped)' : ''}`;
  }
  // The warning is shown on its own line
  if (cli.warning) return installed;
  if (cli.checkError) return `${installed} · ${cli.checkError}`;
  if (!cli.currentVersion) return 'Installed, but its version could not be read';
  return cli.latestVersion ? `${installed} · up to date` : `${installed} · not checked yet`;
}
