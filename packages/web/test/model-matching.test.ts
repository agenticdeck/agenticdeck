import { describe, expect, it } from 'vitest';
import type { CliModelOption, ModelInfo } from '../src/types';
import { classifyModel, resolveAntigravityEffortVariant, resolveModelForBackend } from '../src/utils/model-matching';

const CLAUDE_MODELS: CliModelOption[] = [
  { id: 'fable', label: 'Fable (latest)' },
  { id: 'opus', label: 'Opus (latest)' },
  { id: 'sonnet', label: 'Sonnet (latest)' },
  { id: 'haiku', label: 'Haiku (latest)' },
  { id: 'claude-opus-5-5', label: 'Claude Opus 5.5' },
  { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5' },
  { id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5' },
];

const AGY_CODENAME_MODELS: CliModelOption[] = [
  { id: 'gemini-4-neon-high', label: 'Gemini Neon (High)' },
  { id: 'gemini-4-neon-xhigh', label: 'Gemini Neon (XHigh)' },
  { id: 'gemini-4-neon-medium', label: 'Gemini Neon (Medium)' },
  { id: 'gemini-4-neon-low', label: 'Gemini Neon (Low)' },
  { id: 'gemini-4-carbon-medium', label: 'Gemini Carbon (Medium)' },
  { id: 'gemini-4-carbon-high', label: 'Gemini Carbon (High)' },
  { id: 'gemini-4-carbon-low', label: 'Gemini Carbon (Low)' },
  { id: 'gemini-helium-high', label: 'Gemini Helium (High)' },
  { id: 'gemini-helium-medium', label: 'Gemini Helium (Medium)' },
  { id: 'gemini-helium-low', label: 'Gemini Helium (Low)' },
  { id: 'gemini-4-hydrogen-high', label: 'Gemini Hydrogen (High)' },
  { id: 'gemini-4-hydrogen-medium', label: 'Gemini Hydrogen (Medium)' },
  { id: 'gemini-4-hydrogen-low', label: 'Gemini Hydrogen (Low)' },
  { id: 'gemini-pro-orchestrator-neon', label: 'Orchestrator (Neon)' },
  { id: 'claude-opus-5-5-high', label: 'Claude Opus 5.5 (High)' },
  { id: 'claude-sonnet-5-5-medium', label: 'Claude Sonnet 5.5 (Medium)' },
];

const AGY_PUBLIC_MODELS: CliModelOption[] = [
  { id: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro' },
  { id: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash' },
  { id: 'gemini-2.5-flash-lite', label: 'Gemini 2.5 Flash Lite' },
];

describe('classifyModel', () => {
  it('classifies Claude, Google and generic models with embedded effort stripped', () => {
    expect(classifyModel('Opus')).toEqual({ family: 'claude', tier: 'high', embeddedEffort: null });
    expect(classifyModel('claude-sonnet-5-5')).toEqual({ family: 'claude', tier: 'medium', embeddedEffort: null });
    expect(classifyModel('Haiku')).toEqual({ family: 'claude', tier: 'low', embeddedEffort: null });
    expect(classifyModel('gemini-4-carbon-high')).toEqual({ family: 'google', tier: 'high', embeddedEffort: 'high' });
    expect(classifyModel('gemini-helium-medium')).toEqual({ family: 'google', tier: 'medium', embeddedEffort: 'medium' });
    expect(classifyModel('gemini-4-hydrogen-high')).toEqual({ family: 'google', tier: 'low', embeddedEffort: 'high' });
    expect(classifyModel('gemini-2.5-flash-lite')).toEqual({ family: 'google', tier: 'low', embeddedEffort: null });
    expect(classifyModel('high')).toEqual({ family: 'generic', tier: 'high', embeddedEffort: null });
  });
});

describe('resolveModelForBackend', () => {
  it('maps proposed Claude models to matching Google/Gemini models when Antigravity runs the chain', () => {
    expect(
      resolveModelForBackend({
        backend: 'antigravity',
        proposedModel: 'Opus',
        effort: 'high',
        antigravityModels: AGY_CODENAME_MODELS,
      })
    ).toBe('gemini-4-neon-high');

    expect(
      resolveModelForBackend({
        backend: 'antigravity',
        proposedModel: 'Claude Opus 5.5',
        effort: 'xhigh',
        antigravityModels: AGY_CODENAME_MODELS,
      })
    ).toBe('gemini-4-neon-xhigh');

    expect(
      resolveModelForBackend({
        backend: 'antigravity',
        proposedModel: 'Sonnet',
        effort: 'medium',
        antigravityModels: AGY_CODENAME_MODELS,
      })
    ).toBe('gemini-helium-medium');

    expect(
      resolveModelForBackend({
        backend: 'antigravity',
        proposedModel: 'Haiku',
        effort: 'low',
        antigravityModels: AGY_CODENAME_MODELS,
      })
    ).toBe('gemini-4-hydrogen-low');

    // Explicit Gemini Carbon proposals still match Carbon directly
    expect(
      resolveModelForBackend({
        backend: 'antigravity',
        proposedModel: 'Gemini Carbon',
        effort: 'high',
        antigravityModels: AGY_CODENAME_MODELS,
      })
    ).toBe('gemini-4-carbon-high');
  });

  it('uses online-verified tier and preferred metadata for unknown future codenames', () => {
    const futureModels: CliModelOption[] = [
      { id: 'gemini-5-titanium-high', label: 'Gemini Titanium (High)', tier: 'high', preferred: true },
      { id: 'gemini-5-titanium-low', label: 'Gemini Titanium (Low)', tier: 'high', preferred: true },
      { id: 'gemini-5-cobalt-high', label: 'Gemini Cobalt (High)', tier: 'high' },
      { id: 'gemini-5-lithium-medium', label: 'Gemini Lithium (Medium)', tier: 'medium', preferred: true },
      { id: 'gemini-5-boron-low', label: 'Gemini Boron (Low)', tier: 'low' },
    ];
    expect(
      resolveModelForBackend({
        backend: 'antigravity',
        proposedModel: 'Opus',
        effort: 'high',
        antigravityModels: futureModels,
      })
    ).toBe('gemini-5-titanium-high');
    expect(
      resolveModelForBackend({
        backend: 'antigravity',
        proposedModel: 'Sonnet',
        effort: 'medium',
        antigravityModels: futureModels,
      })
    ).toBe('gemini-5-lithium-medium');
    expect(
      resolveModelForBackend({
        backend: 'antigravity',
        proposedModel: 'Haiku',
        effort: 'low',
        antigravityModels: futureModels,
      })
    ).toBe('gemini-5-boron-low');
    expect(
      resolveModelForBackend({
        backend: 'antigravity',
        proposedModel: 'Gemini Titanium',
        effort: 'low',
        antigravityModels: futureModels,
      })
    ).toBe('gemini-5-titanium-low');
  });

  it('maps proposed Claude models onto public Gemini Pro / Flash / Flash Lite lists', () => {
    expect(
      resolveModelForBackend({
        backend: 'antigravity',
        proposedModel: 'Opus',
        effort: 'high',
        antigravityModels: AGY_PUBLIC_MODELS,
      })
    ).toBe('gemini-2.5-pro');

    expect(
      resolveModelForBackend({
        backend: 'antigravity',
        proposedModel: 'Sonnet',
        effort: 'medium',
        antigravityModels: AGY_PUBLIC_MODELS,
      })
    ).toBe('gemini-2.5-flash');

    expect(
      resolveModelForBackend({
        backend: 'antigravity',
        proposedModel: 'Haiku',
        effort: 'low',
        antigravityModels: AGY_PUBLIC_MODELS,
      })
    ).toBe('gemini-2.5-flash-lite');
  });

  it('maps proposed Google models and generic tiers to matching Claude Code models', () => {
    expect(
      resolveModelForBackend({
        backend: 'claude-code',
        proposedModel: 'Gemini Neon (High)',
        effort: 'high',
        claudeModels: CLAUDE_MODELS,
      })
    ).toBe('opus');

    expect(
      resolveModelForBackend({
        backend: 'claude-code',
        proposedModel: 'Gemini 2.5 Flash',
        effort: 'medium',
        claudeModels: CLAUDE_MODELS,
      })
    ).toBe('sonnet');

    expect(
      resolveModelForBackend({
        backend: 'claude-code',
        proposedModel: 'Gemini Hydrogen',
        effort: 'low',
        claudeModels: CLAUDE_MODELS,
      })
    ).toBe('haiku');

    expect(
      resolveModelForBackend({
        backend: 'claude-code',
        proposedModel: 'claude-opus-5-5',
        effort: 'high',
        claudeModels: CLAUDE_MODELS,
      })
    ).toBe('claude-opus-5-5');
  });

  it('matches explicit local models by name without fuzzy-matching cloud model names', () => {
    const localModels = [{ id: 'qwen3-coder-30b' }, { id: 'llama-3.3-70b' }] as ModelInfo[];
    expect(
      resolveModelForBackend({
        backend: 'lmstudio',
        proposedModel: 'qwen3-coder',
        effort: 'medium',
        localModels,
      })
    ).toBe('qwen3-coder-30b');

    expect(
      resolveModelForBackend({
        backend: 'lmstudio',
        proposedModel: 'Opus',
        effort: 'high',
        localModels,
      })
    ).toBeNull();
  });

  it('switches an Antigravity model to its sibling effort variant without changing model family', () => {
    const models: CliModelOption[] = [
      ...AGY_CODENAME_MODELS,
      { id: 'gemini-pro-orchestrator-neon', label: 'Orchestrator (Neon)' },
      { id: 'claude-opus-5-5-high', label: 'Claude Opus 5.5 (High)' },
      { id: 'claude-opus-5-5-low', label: 'Claude Opus 5.5 (Low)' },
    ];
    expect(resolveAntigravityEffortVariant('gemini-4-neon-high', 'low', models)).toBe('gemini-4-neon-low');
    expect(resolveAntigravityEffortVariant('gemini-4-neon-high', 'xhigh', models)).toBe('gemini-4-neon-xhigh');
    expect(resolveAntigravityEffortVariant('claude-opus-5-5-high', 'low', models)).toBe('claude-opus-5-5-low');
    expect(resolveAntigravityEffortVariant('gemini-pro-orchestrator-neon', 'low', models)).toBeNull();
    expect(resolveAntigravityEffortVariant('gemini-4-neon-high', 'default', models)).toBeNull();
  });
});
