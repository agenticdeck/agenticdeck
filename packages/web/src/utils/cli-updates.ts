import type { CliUpdateStatus, CliUpdatesState, UpdatableCli } from '../types';

/** Window event: the daemon says the CLI update state changed. */
export const CLI_UPDATES_CHANGED = 'agenticdeck:cli-updates-changed';

/** localStorage key holding per-CLI dismissed "newer than tested" versions. */
export const CLI_COMPAT_DISMISSED_KEY = 'agenticdeck:cli-compat-dismissed';

export type CliCompatDismissed = Partial<Record<UpdatableCli, string>>;

export interface CliCompatDisplay {
  /** Short label for the tested version (e.g. `tested 2.1.358` or `not set yet`). */
  testedLabel: string;
  /** Low-key notice when installed is newer than tested and not dismissed for this version. */
  newerNotice: string | null;
  /** Notice when one or more flags AgenticDeck uses are missing from `--help`. */
  missingNotice: string | null;
  /** Note for working flags known to be hidden from `--help`. */
  hiddenNote: string | null;
  /** Version key used to dismiss `newerNotice`. */
  dismissibleVersion: string | null;
}

export function loadDismissedCompatVersions(
  storage: Pick<Storage, 'getItem'> | null = typeof localStorage === 'undefined' ? null : localStorage
): CliCompatDismissed {
  if (!storage) return {};
  try {
    const raw = storage.getItem(CLI_COMPAT_DISMISSED_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' ? (parsed as CliCompatDismissed) : {};
  } catch {
    return {};
  }
}

export function dismissCompatVersion(
  provider: UpdatableCli,
  version: string,
  storage: Pick<Storage, 'getItem' | 'setItem'> | null = typeof localStorage === 'undefined' ? null : localStorage
): CliCompatDismissed {
  const next: CliCompatDismissed = { ...loadDismissedCompatVersions(storage), [provider]: version };
  try {
    storage?.setItem(CLI_COMPAT_DISMISSED_KEY, JSON.stringify(next));
  } catch {
    // Keep the in-memory dismissal even if storage is unavailable
  }
  return next;
}

/** Compatibility notices and labels for one CLI row in Settings. */
export function cliCompatDisplay(cli: CliUpdateStatus, dismissed: CliCompatDismissed = {}): CliCompatDisplay {
  const compat = cli.compat;
  if (!compat) {
    return {
      testedLabel: 'not set yet',
      newerNotice: null,
      missingNotice: null,
      hiddenNote: null,
      dismissibleVersion: null,
    };
  }
  const testedLabel = compat.testedVersion ? `tested ${compat.testedVersion}` : 'not set yet';
  const missingFlags = compat.missingFlags ?? [];
  const missingNotice =
    missingFlags.length > 0
      ? missingFlags.length === 1
        ? `A flag AgenticDeck uses is missing: ${missingFlags[0]}`
        : `Flags AgenticDeck uses are missing: ${missingFlags.join(', ')}`
      : null;

  const isNewer = compat.versionState === 'newer' && Boolean(compat.testedVersion) && Boolean(cli.currentVersion);
  const isDismissed = isNewer && dismissed[cli.provider] === cli.currentVersion;
  const newerNotice =
    isNewer && !isDismissed
      ? `${cli.currentVersion} is newer than the last tested version (${compat.testedVersion}). Chats still work normally.`
      : null;

  const hiddenFlags = compat.hiddenFlags ?? [];
  const hiddenNote =
    hiddenFlags.length > 0 ? `Not listed in help (still supported): ${hiddenFlags.join(', ')}` : null;

  return {
    testedLabel,
    newerNotice,
    missingNotice,
    hiddenNote,
    dismissibleVersion: newerNotice ? cli.currentVersion : null,
  };
}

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
  const compatMissing = cliCompatDisplay(cli).missingNotice;
  if (compatMissing && (!cli.updateAvailable || cli.skipped)) {
    return {
      ...base,
      kind: 'warning',
      title: `${cli.label}: compatibility issue`,
      detail: compatMissing,
      actions: [],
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
