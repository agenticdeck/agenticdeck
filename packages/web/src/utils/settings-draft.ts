import type { AppSettings, RulesetPreset, SystemPromptPreset } from '../types';
import { listRulesets, rulesetsToStore } from './rulesets';

export type SettingsSection = 'agents' | 'local' | 'prompts' | 'voice' | 'sync' | 'remote' | 'about';

export interface SettingsSectionMeta {
  id: SettingsSection;
  label: string;
  /** Shown only when AgenticDeck is opened on the PC itself (localhost / 127.0.0.1). */
  pcOnly?: boolean;
}

export const SETTINGS_SECTIONS: readonly SettingsSectionMeta[] = [
  { id: 'agents', label: 'Agents' },
  { id: 'local', label: 'Local models' },
  { id: 'prompts', label: 'Prompts & rulesets' },
  { id: 'voice', label: 'Voice' },
  { id: 'sync', label: 'Chat sync' },
  { id: 'remote', label: 'Phone & remote', pcOnly: true },
  { id: 'about', label: 'About' },
];

/** Quick-fill URLs for the generic OpenAI-compatible runner. */
export const OPENAI_COMPATIBLE_PRESETS = [
  { id: 'ollama', label: 'Ollama', url: 'http://localhost:11434/v1' },
  { id: 'openrouter', label: 'OpenRouter', url: 'https://openrouter.ai/api/v1' },
  { id: 'vllm', label: 'vLLM', url: 'http://localhost:8000/v1' },
] as const;

export function visibleSettingsSections(isLocalHost: boolean): SettingsSectionMeta[] {
  return SETTINGS_SECTIONS.filter((s) => !s.pcOnly || isLocalHost);
}

export function resolveInitialSection(
  requested: SettingsSection | undefined,
  isLocalHost: boolean,
): SettingsSection {
  const visible = visibleSettingsSections(isLocalHost);
  if (requested && visible.some((s) => s.id === requested)) return requested;
  return 'agents';
}

/**
 * Editable fields in Settings that wait for Save (as opposed to immediate daemon actions
 * like installing an engine, saving the chat sync passphrase, or pairing a phone).
 */
export interface SettingsDraft {
  // Agents
  cliUpdateChecks: boolean;

  // About / updates
  appUpdateChecks: boolean;

  // Local models
  localProvider: AppSettings['localProvider'];
  nativeEngineVariant: AppSettings['nativeEngineVariant'];
  nativeModelDirs: string[];
  nativeContextLength: number;
  nativeModelContext: Record<string, number>;
  nativeModelSpeculation: AppSettings['nativeModelSpeculation'];
  nativeGpuLayers: number;
  nativeFlashAttention: AppSettings['nativeFlashAttention'];
  kvCacheQuant: NonNullable<AppSettings['kvCacheQuant']>;
  nativeMoeOffload: AppSettings['nativeMoeOffload'];
  nativeHelperEnabled: boolean;
  nativeHelperModelId: string | null;
  nativeUseMmproj: boolean;
  nativeExtraArgs: string;
  lmStudioUrl: string;
  apiKey: string;
  openaiBaseUrl: string;
  openaiKeyInput: string;
  openaiKeyRemove: boolean;
  defaultContextLength: string;
  repoMapTokens: string;

  // Prompts & rulesets
  systemPromptPresets: SystemPromptPreset[];
  activeSystemPromptPresetId: string;
  rulesetPresets: RulesetPreset[];
  defaultRulesetPresetId: string;

  // Voice
  voiceEngineVariant: AppSettings['voiceEngineVariant'];
  voiceModel: string;
  voiceLanguage: string;
  voiceTranslate: boolean;
  voiceDevice: AppSettings['voiceDevice'];

  // Chat sync
  chatSyncMachineName: string;
}

export function draftFromSettings(settings: AppSettings): SettingsDraft {
  return {
    cliUpdateChecks: settings.cliUpdateChecks !== false,
    appUpdateChecks: settings.appUpdateChecks !== false,
    localProvider: settings.localProvider ?? 'native',
    nativeEngineVariant: settings.nativeEngineVariant ?? '',
    nativeModelDirs: [...(settings.nativeModelDirs ?? [])],
    nativeContextLength: settings.nativeContextLength ?? 16384,
    nativeModelContext: { ...(settings.nativeModelContext ?? {}) },
    nativeModelSpeculation: { ...(settings.nativeModelSpeculation ?? {}) },
    nativeGpuLayers: settings.nativeGpuLayers ?? -1,
    nativeFlashAttention: settings.nativeFlashAttention ?? 'auto',
    kvCacheQuant: settings.kvCacheQuant ?? 'auto',
    nativeMoeOffload: settings.nativeMoeOffload ?? 'auto',
    nativeHelperEnabled: settings.nativeHelperEnabled ?? false,
    nativeHelperModelId: settings.nativeHelperModelId ?? null,
    nativeUseMmproj: settings.nativeUseMmproj ?? true,
    nativeExtraArgs: settings.nativeExtraArgs ?? '',
    lmStudioUrl: settings.lmStudioUrl,
    apiKey: settings.apiKey,
    openaiBaseUrl: settings.openaiBaseUrl ?? OPENAI_COMPATIBLE_PRESETS[0].url,
    openaiKeyInput: '',
    openaiKeyRemove: false,
    defaultContextLength: String(settings.defaultContextLength),
    repoMapTokens: String(settings.repoMapTokens ?? 1500),
    systemPromptPresets: (settings.systemPromptPresets ?? []).map((p) => ({ ...p })),
    activeSystemPromptPresetId: settings.activeSystemPromptPresetId || 'local_code',
    rulesetPresets: listRulesets(settings).map((r) => ({ ...r })),
    defaultRulesetPresetId: settings.defaultRulesetPresetId || 'localcode',
    voiceEngineVariant: settings.voiceEngineVariant ?? '',
    voiceModel: settings.voiceModel ?? '',
    voiceLanguage: settings.voiceLanguage ?? 'auto',
    voiceTranslate: settings.voiceTranslate ?? false,
    voiceDevice: settings.voiceDevice ?? 'auto',
    chatSyncMachineName: settings.chatSyncMachineName ?? '',
  };
}

function sameStringArray(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function sameNumberRecord(a: Record<string, number>, b: Record<string, number>): boolean {
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (const k of keysA) {
    if (a[k] !== b[k]) return false;
  }
  return true;
}

/** A missing entry means off. */
function sameModes(a: SettingsDraft['nativeModelSpeculation'], b: SettingsDraft['nativeModelSpeculation']): boolean {
  return Object.keys({ ...a, ...b }).every((id) => (a[id] ?? 'off') === (b[id] ?? 'off'));
}

function samePromptPresets(a: SystemPromptPreset[], b: SystemPromptPreset[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i].id !== b[i].id || a[i].name !== b[i].name || a[i].prompt !== b[i].prompt) return false;
  }
  return true;
}

function sameRulesetPresets(a: RulesetPreset[], b: RulesetPreset[]): boolean {
  const storedA = rulesetsToStore(a);
  const storedB = rulesetsToStore(b);
  if (storedA.length !== storedB.length) return false;
  for (let i = 0; i < storedA.length; i++) {
    if (
      storedA[i].id !== storedB[i].id ||
      storedA[i].name !== storedB[i].name ||
      storedA[i].ruleset !== storedB[i].ruleset
    ) {
      return false;
    }
  }
  return true;
}

/** Returns the sections that have unsaved edits compared to `initial`. */
export function dirtySections(initial: SettingsDraft, current: SettingsDraft): SettingsSection[] {
  const dirty: SettingsSection[] = [];

  if (initial.cliUpdateChecks !== current.cliUpdateChecks) {
    dirty.push('agents');
  }

  const localDirty =
    initial.localProvider !== current.localProvider ||
    initial.nativeEngineVariant !== current.nativeEngineVariant ||
    !sameStringArray(initial.nativeModelDirs, current.nativeModelDirs) ||
    initial.nativeContextLength !== current.nativeContextLength ||
    !sameNumberRecord(initial.nativeModelContext, current.nativeModelContext) ||
    !sameModes(initial.nativeModelSpeculation, current.nativeModelSpeculation) ||
    initial.nativeGpuLayers !== current.nativeGpuLayers ||
    initial.nativeFlashAttention !== current.nativeFlashAttention ||
    initial.kvCacheQuant !== current.kvCacheQuant ||
    initial.nativeMoeOffload !== current.nativeMoeOffload ||
    initial.nativeHelperEnabled !== current.nativeHelperEnabled ||
    initial.nativeHelperModelId !== current.nativeHelperModelId ||
    initial.nativeUseMmproj !== current.nativeUseMmproj ||
    initial.nativeExtraArgs !== current.nativeExtraArgs ||
    initial.lmStudioUrl !== current.lmStudioUrl ||
    initial.apiKey !== current.apiKey ||
    initial.openaiBaseUrl !== current.openaiBaseUrl ||
    current.openaiKeyInput.trim().length > 0 ||
    current.openaiKeyRemove ||
    initial.defaultContextLength !== current.defaultContextLength ||
    initial.repoMapTokens !== current.repoMapTokens;
  if (localDirty) {
    dirty.push('local');
  }

  const promptsDirty =
    initial.activeSystemPromptPresetId !== current.activeSystemPromptPresetId ||
    !samePromptPresets(initial.systemPromptPresets, current.systemPromptPresets) ||
    initial.defaultRulesetPresetId !== current.defaultRulesetPresetId ||
    !sameRulesetPresets(initial.rulesetPresets, current.rulesetPresets);
  if (promptsDirty) {
    dirty.push('prompts');
  }

  const voiceDirty =
    initial.voiceEngineVariant !== current.voiceEngineVariant ||
    initial.voiceModel !== current.voiceModel ||
    initial.voiceLanguage !== current.voiceLanguage ||
    initial.voiceTranslate !== current.voiceTranslate ||
    initial.voiceDevice !== current.voiceDevice;
  if (voiceDirty) {
    dirty.push('voice');
  }

  if (initial.chatSyncMachineName.trim() !== current.chatSyncMachineName.trim()) {
    dirty.push('sync');
  }

  if (initial.appUpdateChecks !== current.appUpdateChecks) {
    dirty.push('about');
  }

  return dirty;
}

export function hasUnsavedChanges(initial: SettingsDraft, current: SettingsDraft): boolean {
  return dirtySections(initial, current).length > 0;
}

/** Builds the `AppSettings` patch sent to `onSave`. Never touches `githubClientId`. */
export function draftToSettingsPatch(draft: SettingsDraft): Partial<AppSettings> {
  return {
    lmStudioUrl: draft.lmStudioUrl.trim() || 'http://localhost:1234',
    openaiBaseUrl: draft.openaiBaseUrl.trim() || OPENAI_COMPATIBLE_PRESETS[0].url,
    apiKey: draft.apiKey.trim(),
    defaultContextLength: Math.max(4096, Number(draft.defaultContextLength) || 32768),
    repoMapTokens: Math.max(0, Math.min(20000, Math.round(Number(draft.repoMapTokens)) || 0)),
    systemPromptPresets: draft.systemPromptPresets.map((p) => ({
      ...p,
      name: p.name.trim() || 'Untitled preset',
    })),
    activeSystemPromptPresetId: draft.activeSystemPromptPresetId,
    rulesetPresets: rulesetsToStore(draft.rulesetPresets),
    defaultRulesetPresetId: draft.defaultRulesetPresetId,
    chatSyncMachineName: draft.chatSyncMachineName.trim(),
    cliUpdateChecks: draft.cliUpdateChecks,
    appUpdateChecks: draft.appUpdateChecks,
    localProvider: draft.localProvider,
    nativeEngineVariant: draft.nativeEngineVariant,
    nativeModelDirs: draft.nativeModelDirs,
    nativeContextLength: Math.max(512, Math.round(draft.nativeContextLength) || 16384),
    nativeModelContext: draft.nativeModelContext,
    nativeModelSpeculation: draft.nativeModelSpeculation,
    nativeGpuLayers: Math.max(-1, Math.round(draft.nativeGpuLayers)),
    nativeFlashAttention: draft.nativeFlashAttention,
    kvCacheQuant: draft.kvCacheQuant,
    nativeMoeOffload: draft.nativeMoeOffload,
    nativeHelperEnabled: draft.nativeHelperEnabled,
    nativeHelperModelId: draft.nativeHelperModelId,
    nativeUseMmproj: draft.nativeUseMmproj,
    nativeExtraArgs: draft.nativeExtraArgs,
    voiceEngineVariant: draft.voiceEngineVariant,
    voiceModel: draft.voiceModel,
    voiceLanguage: draft.voiceLanguage,
    voiceTranslate: draft.voiceTranslate,
    voiceDevice: draft.voiceDevice,
  };
}
