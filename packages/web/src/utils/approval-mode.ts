import type { ApprovalMode, SessionBackend } from '../types';
import type { CodexTransport } from './codex-transport';

export interface ApprovalModeOption {
  mode: ApprovalMode;
  label: string;
  description: string;
}

export const APPROVAL_MODES: readonly ApprovalMode[] = ['ask', 'auto-edit', 'auto-all'] as const;

export const APPROVAL_MODE_LABELS: Record<ApprovalMode, string> = {
  ask: 'Ask',
  'auto-edit': 'Auto-Edit',
  'auto-all': 'Auto-All',
};

/**
 * Returns the approval mode options with accurate one-line descriptions
 * matching each backend's real runtime behaviour.
 */
export function getApprovalModeOptions(backend: SessionBackend, codexTransport: CodexTransport): ApprovalModeOption[] {
  if (backend === 'codex' && codexTransport === 'auto') {
    return [
      {
        mode: 'ask',
        label: APPROVAL_MODE_LABELS.ask,
        description: 'Ask before editing files or running commands.',
      },
      {
        mode: 'auto-edit',
        label: APPROVAL_MODE_LABELS['auto-edit'],
        description: 'Edit files in the folder automatically; ask before running commands.',
      },
      {
        mode: 'auto-all',
        label: APPROVAL_MODE_LABELS['auto-all'],
        description: 'No sandbox; edit files and run commands without asking.',
      },
    ];
  }

  if (backend === 'codex') {
    return [
      {
        mode: 'ask',
        label: APPROVAL_MODE_LABELS.ask,
        description: 'Read-only sandbox; no file edits or writes.',
      },
      {
        mode: 'auto-edit',
        label: APPROVAL_MODE_LABELS['auto-edit'],
        description: 'Workspace sandbox; edits, folder commands and MCP tools allowed.',
      },
      {
        mode: 'auto-all',
        label: APPROVAL_MODE_LABELS['auto-all'],
        description: 'No sandbox; edit files and run commands without asking.',
      },
    ];
  }

  if (backend === 'antigravity') {
    return [
      {
        mode: 'ask',
        label: APPROVAL_MODE_LABELS.ask,
        description: 'Read-only; unapproved edits and commands are denied.',
      },
      {
        mode: 'auto-edit',
        label: APPROVAL_MODE_LABELS['auto-edit'],
        description: 'Edit files automatically; unapproved commands are denied.',
      },
      {
        mode: 'auto-all',
        label: APPROVAL_MODE_LABELS['auto-all'],
        description: 'Edit files and run commands without asking.',
      },
    ];
  }

  // Local models (lmstudio) and Claude Code support interactive in-chat approvals.
  return [
    {
      mode: 'ask',
      label: APPROVAL_MODE_LABELS.ask,
      description: 'Ask before editing files or running commands.',
    },
    {
      mode: 'auto-edit',
      label: APPROVAL_MODE_LABELS['auto-edit'],
      description: 'Edit files automatically; ask before running commands.',
    },
    {
      mode: 'auto-all',
      label: APPROVAL_MODE_LABELS['auto-all'],
      description: 'Edit files and run commands without asking.',
    },
  ];
}

export function activeApprovalModeOption(
  backend: SessionBackend,
  mode: ApprovalMode,
  codexTransport: CodexTransport
): ApprovalModeOption {
  const options = getApprovalModeOptions(backend, codexTransport);
  return options.find((opt) => opt.mode === mode) ?? options[0];
}
