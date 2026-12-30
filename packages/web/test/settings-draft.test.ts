import { describe, expect, it } from 'vitest';
import type { AppSettings } from '../src/types';
import {
  dirtySections,
  draftFromSettings,
  draftToSettingsPatch,
  hasUnsavedChanges,
  resolveInitialSection,
  visibleSettingsSections,
} from '../src/utils/settings-draft';

const BASE_SETTINGS: AppSettings = {
  localProvider: 'native',
  lmStudioUrl: 'http://localhost:1234',
  openaiBaseUrl: 'http://localhost:11434/v1',
  apiKey: '',
  defaultContextLength: 32768,
  repoMapTokens: 1500,
  githubClientId: 'Ov23li_keep_me',
  systemPromptPresets: [
    { id: 'local_code', name: 'AgenticDeck (default)', prompt: 'Be helpful.' },
  ],
  activeSystemPromptPresetId: 'local_code',
  rulesetPresets: [],
  defaultRulesetPresetId: 'localcode',
  workspaceRulesetIds: {},
  nativeEngineVariant: '',
  nativeModelDirs: [],
  nativeContextLength: 16384,
  nativeModelContext: {},
  nativeModelSpeculation: {},
  nativeGpuLayers: -1,
  nativeFlashAttention: 'auto',
  nativeMoeOffload: 'auto',
  nativeUseMmproj: true,
  nativeExtraArgs: '',
  voiceEngineVariant: '',
  voiceModel: '',
  voiceLanguage: 'auto',
  voiceTranslate: false,
  voiceDevice: 'auto',
  chatSyncMachineName: '',
  cliUpdateChecks: true,
  appUpdateChecks: true,
};

describe('settings-draft', () => {
  it('starts clean from settings', () => {
    const initial = draftFromSettings(BASE_SETTINGS);
    const current = draftFromSettings(BASE_SETTINGS);
    expect(dirtySections(initial, current)).toEqual([]);
    expect(hasUnsavedChanges(initial, current)).toBe(false);
  });

  it('tracks dirty state per section and clears when reverted', () => {
    const initial = draftFromSettings(BASE_SETTINGS);
    const current = {
      ...draftFromSettings(BASE_SETTINGS),
      cliUpdateChecks: false,
      repoMapTokens: '2500',
      voiceLanguage: 'pt',
      chatSyncMachineName: 'Desktop',
      appUpdateChecks: false,
    };
    expect(dirtySections(initial, current)).toEqual(['agents', 'local', 'voice', 'sync', 'about']);
    expect(hasUnsavedChanges(initial, current)).toBe(true);

    const reverted = {
      ...current,
      cliUpdateChecks: true,
      repoMapTokens: '1500',
      voiceLanguage: 'auto',
      chatSyncMachineName: '   ',
      appUpdateChecks: true,
    };
    expect(dirtySections(initial, reverted)).toEqual([]);
    expect(hasUnsavedChanges(initial, reverted)).toBe(false);
  });

  it('marks local dirty for OpenAI key input or removal, and ignores whitespace-only key input', () => {
    const initial = draftFromSettings(BASE_SETTINGS);
    expect(dirtySections(initial, { ...initial, openaiKeyInput: '   ' })).toEqual([]);
    expect(dirtySections(initial, { ...initial, openaiKeyInput: 'sk-test' })).toEqual(['local']);
    expect(dirtySections(initial, { ...initial, openaiKeyRemove: true })).toEqual(['local']);
  });

  it('marks prompts dirty when presets or rulesets change', () => {
    const initial = draftFromSettings(BASE_SETTINGS);
    const editedPrompt = {
      ...initial,
      systemPromptPresets: [{ id: 'local_code', name: 'AgenticDeck (default)', prompt: 'Changed.' }],
    };
    expect(dirtySections(initial, editedPrompt)).toEqual(['prompts']);

    const addedRuleset = {
      ...initial,
      rulesetPresets: [
        ...initial.rulesetPresets,
        { id: 'ruleset_custom', name: 'Custom', ruleset: 'Follow rules.' },
      ],
    };
    expect(dirtySections(initial, addedRuleset)).toEqual(['prompts']);
  });

  it('keeps the helper model off by default, and saves it with the local section', () => {
    const initial = draftFromSettings(BASE_SETTINGS);
    expect(initial).toMatchObject({ nativeHelperEnabled: false, nativeHelperModelId: null });
    const on = { ...initial, nativeHelperEnabled: true };
    expect(dirtySections(initial, on)).toEqual(['local']);
    const chosen = { ...on, nativeHelperModelId: 'small' };
    expect(dirtySections(on, chosen)).toEqual(['local']);
    expect(draftToSettingsPatch(chosen)).toMatchObject({ nativeHelperEnabled: true, nativeHelperModelId: 'small' });
  });

  it('builds a normalized settings patch without touching githubClientId', () => {
    const draft = {
      ...draftFromSettings(BASE_SETTINGS),
      lmStudioUrl: '  ',
      defaultContextLength: '1024',
      repoMapTokens: '99999',
      nativeContextLength: 100,
      nativeGpuLayers: -5,
      chatSyncMachineName: '  Steam Deck  ',
    };
    const patch = draftToSettingsPatch(draft);
    expect(patch.lmStudioUrl).toBe('http://localhost:1234');
    expect(patch.defaultContextLength).toBe(4096);
    expect(patch.repoMapTokens).toBe(20000);
    expect(patch.nativeContextLength).toBe(512);
    expect(patch.nativeGpuLayers).toBe(-1);
    expect(patch.chatSyncMachineName).toBe('Steam Deck');
    expect('githubClientId' in patch).toBe(false);
  });

  it('hides Phone & remote when opened remotely and falls back to Agents', () => {
    expect(visibleSettingsSections(true).map((s) => s.id)).toContain('remote');
    expect(visibleSettingsSections(false).map((s) => s.id)).not.toContain('remote');
    expect(resolveInitialSection('remote', true)).toBe('remote');
    expect(resolveInitialSection('remote', false)).toBe('agents');
    expect(resolveInitialSection(undefined, true)).toBe('agents');
  });
});
