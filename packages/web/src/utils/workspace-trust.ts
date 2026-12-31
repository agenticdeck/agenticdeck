import type { SandboxAvailability, SandboxMode, Workspace } from '../types';

/** Untrusted unless the folder says otherwise; older daemons without the field count as trusted. */
export function isWorkspaceUntrusted(workspace: Pick<Workspace, 'trusted'> | null | undefined): boolean {
  return Boolean(workspace) && workspace!.trusted === false;
}

/** Sandbox picker label, with whether the runtime was detected on this computer. */
export function sandboxOptionLabel(mode: SandboxMode, availability: SandboxAvailability | null): string {
  if (mode === 'off') return 'Off';
  const name = mode === 'bwrap' ? 'Bubblewrap (bwrap)' : 'Container (Docker / Podman)';
  if (!availability) return name;
  const info = mode === 'bwrap' ? availability.bwrap : availability.container;
  if (!info.available) return `${name}: not available`;
  const runtime = mode === 'container' && availability.container.runtime ? ` (${availability.container.runtime})` : '';
  return `${name}: detected${runtime}`;
}

/** Appends a trimmed folder path if non-empty and not already present. */
export function addExtraReadOnlyPath(current: readonly string[], raw: string): string[] | null {
  const trimmed = raw.trim();
  if (!trimmed || current.includes(trimmed)) return null;
  return [...current, trimmed];
}

/** Removes a folder path from the read-only tool folders list. */
export function removeExtraReadOnlyPath(current: readonly string[], target: string): string[] {
  return current.filter((item) => item !== target);
}
