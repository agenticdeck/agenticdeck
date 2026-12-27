import { describe, expect, it } from 'vitest';
import {
  activeAgentRow,
  buildAgentMenuRows,
  runAgentRefresh,
  shortCliVersion,
  type AgentMenuStatusInput,
} from '../src/utils/agent-menu';

const healthyInput: AgentMenuStatusInput = {
  local: { provider: 'native', connected: true },
  claude: {
    available: true,
    binaryPath: '/usr/bin/claude',
    version: '2.1.3 (Claude Code)',
    authenticated: true,
    accountInfo: 'alice@example.com',
  },
  antigravity: {
    available: true,
    binaryPath: '/usr/bin/agy',
    version: 'agy 1.4.2',
    authenticated: true,
    accountInfo: null,
  },
  codex: {
    available: true,
    binaryPath: '/usr/bin/codex',
    version: 'codex-cli 0.180.0',
    authenticated: null,
    accountInfo: null,
  },
};

describe('shortCliVersion', () => {
  it('extracts compact semver strings from CLI output', () => {
    expect(shortCliVersion('2.1.3 (Claude Code)')).toBe('v2.1.3');
    expect(shortCliVersion('codex-cli 0.180.0')).toBe('v0.180.0');
    expect(shortCliVersion('agy 1.4.2-beta.1')).toBe('v1.4.2-beta.1');
    expect(shortCliVersion('v3.0')).toBe('v3.0');
  });

  it('handles missing or non-semver versions safely', () => {
    expect(shortCliVersion(null)).toBeNull();
    expect(shortCliVersion('   ')).toBeNull();
    expect(shortCliVersion('nightly-build')).toBe('nightly-build');
    expect(shortCliVersion('a-very-long-custom-build-identifier')).toBe('a-very-long-custom-…');
  });
});

describe('buildAgentMenuRows', () => {
  it('builds all four rows in order with healthy statuses and existing ids', () => {
    const rows = buildAgentMenuRows(healthyInput);
    expect(rows.map((r) => r.backend)).toEqual(['lmstudio', 'claude-code', 'antigravity', 'codex']);
    expect(rows.map((r) => r.buttonId)).toEqual([
      'btn-backend-lmstudio',
      'btn-backend-claude',
      'btn-backend-antigravity',
      'btn-backend-codex',
    ]);

    expect(rows[0]).toMatchObject({
      name: 'Local Model',
      tone: 'online',
      problemLabel: null,
      shortVersion: 'Built-in engine',
      accountState: 'Ready',
      authAction: null,
    });
    expect(rows[1]).toMatchObject({
      name: 'Claude Code',
      tone: 'online',
      problemLabel: null,
      shortVersion: 'v2.1.3',
      accountState: 'alice@example.com',
      authAction: { provider: 'claude-code', id: 'btn-claude-signin', label: 'Account', subtle: true },
    });
    expect(rows[2]).toMatchObject({
      name: 'Antigravity',
      tone: 'online',
      problemLabel: null,
      shortVersion: 'v1.4.2',
      accountState: 'Signed in',
      authAction: { provider: 'antigravity', id: 'btn-antigravity-signin', label: 'Account', subtle: true },
    });
    expect(rows[3]).toMatchObject({
      name: 'Codex',
      tone: 'online',
      problemLabel: null,
      shortVersion: 'v0.180.0',
      accountState: 'Installed',
      authAction: { provider: 'codex', id: 'btn-codex-signin', label: 'Sign in', subtle: false },
    });
  });

  it('surfaces problems on both the row and closed-button problemLabel', () => {
    const rows = buildAgentMenuRows({
      local: { provider: 'lmstudio', connected: false, error: 'Connection refused' },
      claude: { available: false, binaryPath: null, version: null },
      antigravity: { available: true, binaryPath: '/usr/bin/agy', version: '1.0.0', authenticated: false },
      codex: { available: true, binaryPath: '/usr/bin/codex', version: '0.180.0', authenticated: false },
    });

    expect(rows[0]).toMatchObject({
      tone: 'warn',
      problemLabel: 'Offline',
      shortVersion: 'LM Studio',
      accountState: 'Offline',
      tooltip: 'Connection refused',
    });
    expect(rows[1]).toMatchObject({
      tone: 'error',
      problemLabel: 'Not found',
      shortVersion: null,
      accountState: 'CLI not found',
      authAction: { id: 'btn-claude-signin', label: 'Setup', subtle: false },
    });
    expect(rows[2]).toMatchObject({
      tone: 'warn',
      problemLabel: 'Not signed in',
      shortVersion: 'v1.0.0',
      accountState: 'Not signed in',
      authAction: { id: 'btn-antigravity-signin', label: 'Sign in', subtle: false },
    });
    expect(rows[3]).toMatchObject({
      tone: 'warn',
      problemLabel: 'Not signed in',
      authAction: { id: 'btn-codex-signin', label: 'Sign in', subtle: false },
    });
  });

  it('shows Loading… for local engine without marking it as an offline problem', () => {
    const rows = buildAgentMenuRows({
      ...healthyInput,
      local: { provider: 'native', connected: false, loadingModel: 'qwen-32b' },
    });
    expect(rows[0]).toMatchObject({
      tone: 'warn',
      problemLabel: null,
      accountState: 'Loading…',
      tooltip: 'Loading qwen-32b…',
    });
  });

  it('resolves the active agent row', () => {
    const rows = buildAgentMenuRows(healthyInput);
    expect(activeAgentRow(rows, 'codex').name).toBe('Codex');
    expect(activeAgentRow(rows, 'lmstudio').name).toBe('Local Model');
  });
});

describe('runAgentRefresh', () => {
  it('runs every task even when some fail and reports each error in order', async () => {
    const ran: string[] = [];
    const errors = await runAgentRefresh([
      {
        id: 'claude',
        label: 'Claude Code',
        run: async () => {
          ran.push('claude');
          throw new Error('claude timeout');
        },
      },
      {
        id: 'antigravity',
        label: 'Antigravity',
        run: async () => {
          ran.push('antigravity');
        },
      },
      {
        id: 'models',
        label: 'Model list',
        run: async () => {
          ran.push('models');
          throw new Error('503 unavailable');
        },
      },
      {
        id: 'updates',
        label: 'CLI updates',
        run: async () => {
          ran.push('updates');
        },
      },
    ]);

    expect(ran).toEqual(['claude', 'antigravity', 'models', 'updates']);
    expect(errors).toEqual([
      { id: 'claude', label: 'Claude Code', message: 'claude timeout' },
      { id: 'models', label: 'Model list', message: '503 unavailable' },
    ]);
  });

  it('returns an empty list when all tasks succeed', async () => {
    const errors = await runAgentRefresh([
      { id: 'a', label: 'A', run: async () => {} },
      { id: 'b', label: 'B', run: async () => {} },
    ]);
    expect(errors).toEqual([]);
  });
});
