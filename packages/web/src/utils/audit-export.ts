import { api } from '../api';
import { copyTextToClipboard } from './clipboard';

export type AuditScope = { sessionId: string; chainId?: never } | { chainId: string; sessionId?: never };

/** Downloads the JSON audit bundle (events, Markdown summary and SHA-256 manifest). */
export async function downloadAuditBundle(scope: AuditScope): Promise<void> {
  const bundle = await api.exportAuditBundle(scope);
  const url = URL.createObjectURL(new Blob([JSON.stringify(bundle, null, 2)], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = `agenticdeck-audit-${scope.chainId ?? scope.sessionId}.json`;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** Copies the PR-ready Markdown summary of the audit bundle. */
export async function copyAuditSummary(scope: AuditScope): Promise<void> {
  const { summaryMarkdown } = await api.exportAuditBundle(scope);
  if (!(await copyTextToClipboard(summaryMarkdown))) throw new Error("Couldn't copy to the clipboard.");
}
