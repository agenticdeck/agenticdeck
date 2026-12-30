import type {
  AntigravityCliStatus,
  ClaudeCliStatus,
  CliAuthProvider,
  CodexCliStatus,
  NativeStatus,
} from '../types';

export const ONBOARDING_DISMISSED_KEY = 'local_code.onboardingDismissed';

export interface OnboardingVisibilityInput {
  dismissed: boolean;
  workspaceCount: number;
  sessionCount: number;
  hasActiveSessionMessages: boolean;
}

/**
 * Shows the first-run welcome card when not dismissed and the user has no messages/chats yet
 * (or only an empty default workspace/chat state).
 */
export function shouldShowOnboarding({
  dismissed,
  workspaceCount,
  sessionCount,
  hasActiveSessionMessages,
}: OnboardingVisibilityInput): boolean {
  if (dismissed || hasActiveSessionMessages) return false;
  if (sessionCount === 0) return true;
  return workspaceCount <= 1 && sessionCount <= 1;
}

export type OnboardingCliState = 'ready' | 'sign-in' | 'not-installed';

export interface OnboardingCliSummary {
  provider: CliAuthProvider;
  name: string;
  installed: boolean;
  signedIn: boolean;
  state: OnboardingCliState;
  accountInfo?: string;
}

export interface OnboardingStatusInput {
  claude?: Pick<ClaudeCliStatus, 'available' | 'authenticated' | 'accountInfo'> | null;
  antigravity?: Pick<AntigravityCliStatus, 'available' | 'authenticated' | 'accountInfo'> | null;
  codex?: Pick<CodexCliStatus, 'available' | 'authenticated' | 'accountInfo'> | null;
  native?: Pick<NativeStatus, 'engines'> | null;
  nativeModelCount?: number;
}

export type OnboardingRecommendedAction =
  | { kind: 'use-cloud'; provider: CliAuthProvider; label: string }
  | { kind: 'sign-in-cloud'; provider: CliAuthProvider; label: string }
  | { kind: 'use-local'; label: string }
  | { kind: 'download-starter-model'; label: string }
  | { kind: 'install-engine-and-model'; label: string };

export interface OnboardingReadySummary {
  clis: OnboardingCliSummary[];
  hasInstalledCli: boolean;
  hasSignedInCli: boolean;
  localEngineInstalled: boolean;
  localModelReady: boolean;
  recommendedAction: OnboardingRecommendedAction;
}

function summarizeCli(
  provider: CliAuthProvider,
  name: string,
  status: Pick<ClaudeCliStatus, 'available' | 'authenticated' | 'accountInfo'> | null | undefined
): OnboardingCliSummary {
  const installed = Boolean(status?.available);
  const signedIn = installed && status?.authenticated === true;
  const state: OnboardingCliState = !installed ? 'not-installed' : signedIn ? 'ready' : 'sign-in';
  return {
    provider,
    name,
    installed,
    signedIn,
    state,
    ...(status?.accountInfo ? { accountInfo: status.accountInfo } : {}),
  };
}

/** Summarizes detected cloud CLIs, local engine readiness, and the best next starter action. */
export function summarizeOnboardingReady(status: OnboardingStatusInput): OnboardingReadySummary {
  const clis: OnboardingCliSummary[] = [
    summarizeCli('claude-code', 'Claude Code', status.claude),
    summarizeCli('antigravity', 'Antigravity', status.antigravity),
    summarizeCli('codex', 'Codex', status.codex),
  ];

  const readyCli = clis.find((c) => c.signedIn);
  const installedCli = clis.find((c) => c.installed);
  const localEngineInstalled = Boolean(status.native && status.native.engines.length > 0);
  const localModelReady = localEngineInstalled && (status.nativeModelCount ?? 0) > 0;

  let recommendedAction: OnboardingRecommendedAction;
  if (readyCli) {
    recommendedAction = { kind: 'use-cloud', provider: readyCli.provider, label: `Use ${readyCli.name}` };
  } else if (localModelReady) {
    recommendedAction = { kind: 'use-local', label: 'Start with local model' };
  } else if (installedCli) {
    recommendedAction = { kind: 'sign-in-cloud', provider: installedCli.provider, label: `Sign in to ${installedCli.name}` };
  } else if (localEngineInstalled) {
    recommendedAction = { kind: 'download-starter-model', label: 'Download starter model' };
  } else {
    recommendedAction = { kind: 'install-engine-and-model', label: 'Install engine & download starter model' };
  }

  return {
    clis,
    hasInstalledCli: Boolean(installedCli),
    hasSignedInCli: Boolean(readyCli),
    localEngineInstalled,
    localModelReady,
    recommendedAction,
  };
}
