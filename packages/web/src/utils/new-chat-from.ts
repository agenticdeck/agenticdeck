import type { Session } from '../types';

/**
 * Settings a new chat copies from the chat it was started from (code block "New chat" button).
 * Job chains use the same rules in the daemon (`jobSettingsFrom`, `daemon/src/runtime/job-chains.ts`),
 * except `approvalMode` defaults to `auto-all` for job chains: keep both in sync.
 */
export function newChatSettingsFrom(source: Session | null | undefined) {
  return {
    create: {
      backend: source?.backend ?? ('lmstudio' as const),
      modelId: source?.modelId ?? null,
      approvalMode: source?.approvalMode ?? ('ask' as const),
      enabledMcpServers: source?.enabledMcpServers ?? [],
    },
    patch: {
      claudeModel: source?.claudeModel ?? null,
      antigravityModel: source?.antigravityModel ?? null,
      codexModel: source?.codexModel ?? null,
      thinkingMode: source?.thinkingMode ?? ('default' as const),
    },
  };
}

/** True when the freshly created chat still differs from the wanted CLI models or effort. */
export function needsSettingsPatch(
  created: Session,
  patch: ReturnType<typeof newChatSettingsFrom>['patch']
): boolean {
  return (
    patch.claudeModel !== (created.claudeModel ?? null) ||
    patch.antigravityModel !== (created.antigravityModel ?? null) ||
    patch.codexModel !== (created.codexModel ?? null) ||
    patch.thinkingMode !== (created.thinkingMode ?? 'default')
  );
}
