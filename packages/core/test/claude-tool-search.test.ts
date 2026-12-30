import { describe, expect, it } from 'vitest';
import { applyClaudeToolSearchEnv } from '../src/providers/claude-code-runner.js';

describe('applyClaudeToolSearchEnv', () => {
  it('sets ENABLE_TOOL_SEARCH=auto when undefined', () => {
    const env: NodeJS.ProcessEnv = { PATH: '/usr/bin' };
    applyClaudeToolSearchEnv(env);
    expect(env.ENABLE_TOOL_SEARCH).toBe('auto');
  });

  it('respects an explicit user override', () => {
    const env: NodeJS.ProcessEnv = { ENABLE_TOOL_SEARCH: 'false' };
    applyClaudeToolSearchEnv(env);
    expect(env.ENABLE_TOOL_SEARCH).toBe('false');

    const emptyOverride: NodeJS.ProcessEnv = { ENABLE_TOOL_SEARCH: '' };
    applyClaudeToolSearchEnv(emptyOverride);
    expect(emptyOverride.ENABLE_TOOL_SEARCH).toBe('');
  });
});
