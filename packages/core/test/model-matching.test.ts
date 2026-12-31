import { describe, expect, it } from 'vitest';
import {
  classifyModel,
  resolveAntigravityEffortVariant,
  resolveJobProposalSettings,
  resolveModelForBackend,
  type CliModelOption,
  type ModelInfo,
} from '../src/index.js';

const CLAUDE_MODELS: CliModelOption[] = [
  { id: 'opus', label: 'Opus (latest)' },
  { id: 'sonnet', label: 'Sonnet (latest)' },
  { id: 'haiku', label: 'Haiku (latest)' },
  { id: 'claude-opus-5-5', label: 'Claude Opus 5.5' },
];

const AGY_MODELS: CliModelOption[] = [
  { id: 'gemini-4-neon-high', label: 'Gemini Neon (High)' },
  { id: 'gemini-4-neon-xhigh', label: 'Gemini Neon (XHigh)' },
  { id: 'gemini-4-neon-low', label: 'Gemini Neon (Low)' },
  { id: 'gemini-helium-medium', label: 'Gemini Helium (Medium)' },
  { id: 'gemini-4-hydrogen-low', label: 'Gemini Hydrogen (Low)' },
  { id: 'claude-opus-5-5-high', label: 'Claude Opus 5.5 (High)' },
  { id: 'claude-opus-5-5-low', label: 'Claude Opus 5.5 (Low)' },
];

const CODEX_MODELS: CliModelOption[] = [
  { id: 'gpt-5-codex', label: 'GPT-5 Codex' },
  { id: 'gpt-5-terra', label: 'GPT-5 Terra' },
  { id: 'gpt-5-luna', label: 'GPT-5 Luna' },
];

const LOCAL_MODELS = [
  { id: 'qwen3-coder-30b' },
  { id: 'llama-3.3-70b' },
] as ModelInfo[];

describe('core model matching', () => {
  it('classifies model family, tier, and embedded effort', () => {
    expect(classifyModel('Opus')).toEqual({ family: 'claude', tier: 'high', embeddedEffort: null });
    expect(classifyModel('gemini-4-hydrogen-low')).toEqual({
      family: 'google',
      tier: 'low',
      embeddedEffort: 'low',
    });
    expect(classifyModel('gpt-5-terra')).toEqual({ family: 'openai', tier: 'high', embeddedEffort: null });
  });

  it('resolves models across providers and switches Antigravity effort variants', () => {
    expect(
      resolveModelForBackend({
        backend: 'antigravity',
        proposedModel: 'Opus',
        effort: 'xhigh',
        antigravityModels: AGY_MODELS,
      }),
    ).toBe('gemini-4-neon-xhigh');

    expect(
      resolveModelForBackend({
        backend: 'claude-code',
        proposedModel: 'Gemini Helium (Medium)',
        effort: 'medium',
        claudeModels: CLAUDE_MODELS,
      }),
    ).toBe('sonnet');

    expect(
      resolveModelForBackend({
        backend: 'codex',
        proposedModel: 'Haiku',
        effort: 'low',
        codexModels: CODEX_MODELS,
      }),
    ).toBe('gpt-5-luna');

    expect(
      resolveModelForBackend({
        backend: 'lmstudio',
        proposedModel: 'Opus',
        effort: 'high',
        localModels: LOCAL_MODELS,
      }),
    ).toBeNull();

    expect(resolveAntigravityEffortVariant('gemini-4-neon-high', 'low', AGY_MODELS)).toBe(
      'gemini-4-neon-low',
    );
    expect(resolveAntigravityEffortVariant('claude-opus-5-5-high', 'low', AGY_MODELS)).toBe(
      'claude-opus-5-5-low',
    );
  });

  it('applies proposed model and effort consistently via resolveJobProposalSettings', () => {
    const base = {
      backend: 'antigravity' as const,
      modelId: null,
      claudeModel: 'sonnet',
      antigravityModel: 'gemini-4-neon-high',
      codexModel: null,
      thinkingMode: 'default' as const,
    };

    // Effort-only proposal switches sibling Antigravity effort variant
    expect(
      resolveJobProposalSettings(
        base,
        { proposedEffort: 'low' },
        { antigravityModels: AGY_MODELS },
      ),
    ).toMatchObject({
      antigravityModel: 'gemini-4-neon-low',
      thinkingMode: 'low',
    });

    // Cross-provider model + effort proposal resolves onto target backend
    expect(
      resolveJobProposalSettings(
        base,
        { proposedModel: 'Sonnet', proposedEffort: 'medium' },
        { antigravityModels: AGY_MODELS },
      ),
    ).toMatchObject({
      antigravityModel: 'gemini-helium-medium',
      thinkingMode: 'medium',
    });

    // Unknown proposal on local backend preserves modelId while applying effort
    const localBase = {
      ...base,
      backend: 'lmstudio' as const,
      modelId: 'qwen3-coder-30b',
    };
    expect(
      resolveJobProposalSettings(
        localBase,
        { proposedModel: 'Opus', proposedEffort: 'high' },
        { localModels: LOCAL_MODELS },
      ),
    ).toMatchObject({
      modelId: 'qwen3-coder-30b',
      thinkingMode: 'high',
    });
  });
});
