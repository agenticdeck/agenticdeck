import type { LocalCodeDatabase } from '../db/database.js';

/**
 * The workspaces that share a repository with `workspaceId`, itself included: queued messages and
 * queued chains wait for work anywhere in this group, not only in their own folder.
 */
export function repoWorkspaceIds(
  db: Pick<LocalCodeDatabase, 'getWorkspace' | 'listWorkspaces'>,
  workspaceId: string
): Set<string> {
  const ids = new Set([workspaceId]);
  const repo = db.getWorkspace(workspaceId)?.repoFullName?.toLowerCase();
  if (!repo) return ids;
  for (const w of db.listWorkspaces()) if (w.repoFullName?.toLowerCase() === repo) ids.add(w.id);
  return ids;
}
