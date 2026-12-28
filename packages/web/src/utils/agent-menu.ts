import type {
  AntigravityCliStatus,
  ClaudeCliStatus,
  CliAuthProvider,
  CodexCliStatus,
  SessionBackend,
} from '../types';
import { lockedLoginText } from './keychain-lock';

export type AgentStatusTone = 'online' | 'warn' | 'error';

export interface LocalAgentStatus {
  provider: 'native' | 'lmstudio' | 'openai';
  connected: boolean;
  error?: string;
  loadingModel?: string | null;
  openaiBaseUrl?: string;
}

export interface AgentMenuStatusInput {
  local: LocalAgentStatus;
  claude: ClaudeCliStatus;
  antigravity: AntigravityCliStatus;
  codex: CodexCliStatus;
  /** Steam Deck Gaming Mode: a login agy can't reach is shown as locked, not as signed out. */
  gamingMode?: boolean;
}

export interface AgentAuthAction {
  provider: CliAuthProvider;
  id: string;
  label: 'Setup' | 'Sign in' | 'Account';
  subtle: boolean;
}

export interface AgentRowView {
  backend: SessionBackend;
  buttonId: string;
  name: string;
  tone: AgentStatusTone;
  /** Short problem label shown on the closed top-bar button; null when healthy. */
  problemLabel: string | null;
  /** Short version (CLIs) or engine name (Local Model) shown in the popover row. */
  shortVersion: string | null;
  /** Concise account / connection state shown in the popover row. */
  accountState: string;
  /** Detailed tooltip for the row and closed button. */
  tooltip: string;
  authAction: AgentAuthAction | null;
}

export interface AgentRefreshTask {
  id: string;
  label: string;
  run: () => Promise<void>;
}

export interface AgentRefreshError {
  id: string;
  label: string;
  message: string;
}

export const AGENT_ORDER: readonly SessionBackend[] = ['lmstudio', 'claude-code', 'antigravity', 'codex'];

const CLI_META: Record<
  CliAuthProvider,
  { name: string; buttonId: string; authButtonId: string; notFoundHint: string }
> = {
  'claude-code': {
    name: 'Claude Code',
    buttonId: 'btn-backend-claude',
    authButtonId: 'btn-claude-signin',
    notFoundHint: 'Claude Code CLI not found on PATH. Click Setup for install instructions.',
  },
  antigravity: {
    name: 'Antigravity',
    buttonId: 'btn-backend-antigravity',
    authButtonId: 'btn-antigravity-signin',
    notFoundHint: 'Antigravity CLI (agy) not found on PATH. Click Setup for install instructions.',
  },
  codex: {
    name: 'Codex',
    buttonId: 'btn-backend-codex',
    authButtonId: 'btn-codex-signin',
    notFoundHint: 'Codex CLI not found on PATH. Click Setup for install instructions.',
  },
};

/**
 * Extracts a compact version label (e.g. "v2.1.3") from CLI `--version` output
 * such as "2.1.3 (Claude Code)" or "codex-cli 0.180.0".
 */
export function shortCliVersion(version: string | null | undefined): string | null {
  const trimmed = version?.trim();
  if (!trimmed) return null;
  const match = trimmed.match(/\bv?(\d+\.\d+(?:\.\d+)?(?:-[0-9A-Za-z.-]+)?)\b/);
  if (match) return `v${match[1]}`;
  return trimmed.length > 20 ? `${trimmed.slice(0, 19)}…` : trimmed;
}

function localProviderLabel(provider: LocalAgentStatus['provider']): string {
  if (provider === 'native') return 'Built-in engine';
  if (provider === 'openai') return 'OpenAI-compatible';
  return 'LM Studio';
}

function buildLocalRow(local: LocalAgentStatus): AgentRowView {
  const engine = localProviderLabel(local.provider);
  const loading = Boolean(local.loadingModel);
  const tone: AgentStatusTone = local.connected ? 'online' : 'warn';
  const problemLabel = !local.connected && !loading ? 'Offline' : null;
  const accountState = loading ? 'Loading…' : local.connected ? 'Ready' : 'Offline';
  const tooltip = loading
    ? `Loading ${local.loadingModel}…`
    : local.connected
      ? local.provider === 'openai' && local.openaiBaseUrl
        ? `${engine} ready (${local.openaiBaseUrl})`
        : `${engine} ready`
      : local.error || `${engine} offline`;

  return {
    backend: 'lmstudio',
    buttonId: 'btn-backend-lmstudio',
    name: 'Local Model',
    tone,
    problemLabel,
    shortVersion: engine,
    accountState,
    tooltip,
    authAction: null,
  };
}

function buildCliRow(
  provider: CliAuthProvider,
  status: ClaudeCliStatus | AntigravityCliStatus | CodexCliStatus
): AgentRowView {
  const meta = CLI_META[provider];
  const tone: AgentStatusTone = !status.available
    ? 'error'
    : status.authenticated === false
      ? 'warn'
      : 'online';

  const problemLabel = !status.available
    ? 'Not found'
    : status.authenticated === false
      ? 'Not signed in'
      : null;

  const accountInfo = status.accountInfo?.trim();
  const accountState = !status.available
    ? 'CLI not found'
    : status.authenticated === false
      ? 'Not signed in'
      : status.authenticated === true
        ? accountInfo || 'Signed in'
        : 'Installed';

  const tooltip = status.available
    ? `${status.binaryPath ?? meta.name} (${status.version ?? 'installed'})${
        status.authenticated === true
          ? accountInfo
            ? ` · Signed in: ${accountInfo}`
            : ' · Signed in'
          : status.authenticated === false
            ? ' · Not signed in'
            : ''
      }`
    : meta.notFoundHint;

  const authAction: AgentAuthAction = {
    provider,
    id: meta.authButtonId,
    label: !status.available ? 'Setup' : status.authenticated === true ? 'Account' : 'Sign in',
    subtle: status.available && status.authenticated === true,
  };

  return {
    backend: provider,
    buttonId: meta.buttonId,
    name: meta.name,
    tone,
    problemLabel,
    shortVersion: status.available ? shortCliVersion(status.version) : null,
    accountState,
    tooltip,
    authAction,
  };
}

function buildAntigravityRow(status: AntigravityCliStatus, gamingMode: boolean): AgentRowView {
  const row = buildCliRow('antigravity', status);
  if (!antigravityLocked(status, gamingMode)) return row;
  const { label, detail } = lockedLoginText('Antigravity', true);
  // No sign-in here: without the keychain agy would keep the new login in a plain file
  return { ...row, problemLabel: 'Locked', accountState: label, tooltip: detail, authAction: null };
}

/** Only in Gaming Mode: on a Linux without any keychain, signing in is the right thing to offer. */
export function antigravityLocked(status: AntigravityCliStatus, gamingMode: boolean): boolean {
  return gamingMode && status.available && status.authenticated === false && Boolean(status.keychainUnavailable);
}

/** Builds the ordered list of rows for the top-bar AgentMenu popover. */
export function buildAgentMenuRows(input: AgentMenuStatusInput): AgentRowView[] {
  return [
    buildLocalRow(input.local),
    buildCliRow('claude-code', input.claude),
    buildAntigravityRow(input.antigravity, input.gamingMode ?? false),
    buildCliRow('codex', input.codex),
  ];
}

/** Finds the row view for the active backend (falls back to Local Model). */
export function activeAgentRow(rows: AgentRowView[], activeBackend: SessionBackend): AgentRowView {
  return rows.find((r) => r.backend === activeBackend) ?? rows[0];
}

/**
 * Runs every refresh task independently so one failure never stops the others.
 * Returns one error entry per failed task in input order.
 */
export async function runAgentRefresh(tasks: AgentRefreshTask[]): Promise<AgentRefreshError[]> {
  const results = await Promise.allSettled(tasks.map((t) => t.run()));
  const errors: AgentRefreshError[] = [];
  for (let i = 0; i < results.length; i++) {
    const res = results[i];
    if (res.status === 'rejected') {
      const reason = res.reason;
      const message = reason instanceof Error ? reason.message : String(reason ?? 'Unknown error');
      errors.push({ id: tasks[i].id, label: tasks[i].label, message });
    }
  }
  return errors;
}
