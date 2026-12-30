import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { OnboardingCard } from '../src/components/OnboardingCard';
import {
  ONBOARDING_DISMISSED_KEY,
  shouldShowOnboarding,
  summarizeOnboardingReady,
} from '../src/utils/onboarding';

const noop = () => {};

describe('onboarding helpers', () => {
  it('exposes the expected dismissal storage key', () => {
    expect(ONBOARDING_DISMISSED_KEY).toBe('local_code.onboardingDismissed');
  });

  it('decides visibility based on dismissal and empty state', () => {
    expect(
      shouldShowOnboarding({
        dismissed: false,
        workspaceCount: 0,
        sessionCount: 0,
        hasActiveSessionMessages: false,
      })
    ).toBe(true);

    expect(
      shouldShowOnboarding({
        dismissed: false,
        workspaceCount: 1,
        sessionCount: 1,
        hasActiveSessionMessages: false,
      })
    ).toBe(true);

    expect(
      shouldShowOnboarding({
        dismissed: true,
        workspaceCount: 0,
        sessionCount: 0,
        hasActiveSessionMessages: false,
      })
    ).toBe(false);

    expect(
      shouldShowOnboarding({
        dismissed: false,
        workspaceCount: 1,
        sessionCount: 1,
        hasActiveSessionMessages: true,
      })
    ).toBe(false);

    expect(
      shouldShowOnboarding({
        dismissed: false,
        workspaceCount: 2,
        sessionCount: 3,
        hasActiveSessionMessages: false,
      })
    ).toBe(false);
  });

  it('summarizes ready cloud CLI, sign-in fallback, and local engine states', () => {
    const withSignedIn = summarizeOnboardingReady({
      claude: { available: true, authenticated: true, accountInfo: 'user@example.com' },
      antigravity: { available: true, authenticated: false },
      codex: { available: false, authenticated: null },
      native: { engines: [] },
      nativeModelCount: 0,
    });
    expect(withSignedIn.hasSignedInCli).toBe(true);
    expect(withSignedIn.hasInstalledCli).toBe(true);
    expect(withSignedIn.localEngineInstalled).toBe(false);
    expect(withSignedIn.localModelReady).toBe(false);
    expect(withSignedIn.clis.map((c) => c.state)).toEqual(['ready', 'sign-in', 'not-installed']);
    expect(withSignedIn.recommendedAction).toEqual({
      kind: 'use-cloud',
      provider: 'claude-code',
      label: 'Use Claude Code',
    });

    const withLocalReady = summarizeOnboardingReady({
      claude: { available: false, authenticated: null },
      native: { engines: [{ variant: 'vulkan', version: 'b1', path: '/bin/llama-server' }] },
      nativeModelCount: 1,
    });
    expect(withLocalReady.localEngineInstalled).toBe(true);
    expect(withLocalReady.localModelReady).toBe(true);
    expect(withLocalReady.recommendedAction.kind).toBe('use-local');

    const withEngineOnly = summarizeOnboardingReady({
      native: { engines: [{ variant: 'cuda', version: 'b1', path: '/bin/llama-server' }] },
      nativeModelCount: 0,
    });
    expect(withEngineOnly.recommendedAction.kind).toBe('download-starter-model');

    const withNothing = summarizeOnboardingReady({});
    expect(withNothing.recommendedAction.kind).toBe('install-engine-and-model');
  });
});

describe('OnboardingCard', () => {
  it('renders both steps, CLI status pills, local recommendation, and progress text', () => {
    const summary = summarizeOnboardingReady({
      claude: { available: true, authenticated: true },
      antigravity: { available: true, authenticated: false },
      codex: { available: false, authenticated: null },
      native: { engines: [] },
      nativeModelCount: 0,
    });

    const html = renderToStaticMarkup(
      React.createElement(OnboardingCard, {
        summary,
        recommendation: {
          label: 'Qwen3.5 4B (Q4_K_M)',
          approxBytes: 2_740_000_000,
          fit: 'gpu',
          reason: 'Picked the compact model to leave safe headroom on shared-memory hardware (prevents OOM).',
        },
        progressText: 'Downloading Qwen3.5 4B (42%)…',
        busy: true,
        onDismiss: noop,
        onOpenFolder: noop,
        onStartDefault: noop,
        onSelectCloudCli: noop,
        onOpenCliAuth: noop,
        onSetupLocalStarter: noop,
      })
    );

    expect(html).toContain('Welcome to AgenticDeck');
    expect(html).toContain('Dismiss welcome card');
    expect(html).toContain('Step 1 — Pick a project folder');
    expect(html).toContain('Open a folder');
    expect(html).toContain('Start in default workspace');
    expect(html).toContain('Step 2 — Choose how you code');
    expect(html).toContain('Claude Code');
    expect(html).toContain('Ready');
    expect(html).toContain('Antigravity');
    expect(html).toContain('Sign in');
    expect(html).toContain('Codex');
    expect(html).toContain('Not installed');
    expect(html).toContain('Run locally (no account needed)');
    expect(html).toContain('Qwen3.5 4B (Q4_K_M) (2.7 GB)');
    expect(html).toContain('Install engine &amp; download starter model');
    expect(html).toContain('Downloading Qwen3.5 4B (42%)…');
  });

  it('switches CTA copy to download starter model when engine is already installed', () => {
    const summary = summarizeOnboardingReady({
      native: { engines: [{ variant: 'vulkan', version: 'b1', path: '/bin/llama-server' }] },
      nativeModelCount: 0,
    });
    const onSetupLocalStarter = vi.fn();

    const html = renderToStaticMarkup(
      React.createElement(OnboardingCard, {
        summary,
        recommendation: null,
        onDismiss: noop,
        onOpenFolder: noop,
        onStartDefault: noop,
        onSelectCloudCli: noop,
        onOpenCliAuth: noop,
        onSetupLocalStarter,
      })
    );

    expect(html).toContain('Engine installed');
    expect(html).toContain('Download starter model');
    expect(html).not.toContain('Install engine &amp; download starter model');
  });
});
