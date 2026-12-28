import { expect, it } from 'vitest';
import { antigravityLocked, buildAgentMenuRows } from '../src/utils/agent-menu';
import { inGamingMode, lockedLoginText } from '../src/utils/keychain-lock';
import type { AntigravityCliStatus } from '../src/types';

const unreachable: AntigravityCliStatus = {
  available: true,
  binaryPath: '/usr/bin/agy',
  version: '1.6.4',
  authenticated: false,
  keychainUnavailable: true,
};
const row = (antigravity: AntigravityCliStatus, gamingMode?: boolean) => {
  const none = { available: false, binaryPath: null, version: null };
  const local = { provider: 'native' as const, connected: true };
  return buildAgentMenuRows({ local, claude: none, codex: none, antigravity, gamingMode }).find((r) => r.backend === 'antigravity')!;
};

it('shows Antigravity as locked in Gaming Mode, without offering a sign-in', () => {
  expect(row(unreachable, true)).toMatchObject({
    tone: 'warn',
    problemLabel: 'Locked',
    accountState: 'Locked in Gaming Mode',
    authAction: null,
  });
  expect(row(unreachable, true).tooltip).toContain('Desktop Mode');
});

it('keeps "Not signed in" outside Gaming Mode and when agy did reach the keychain', () => {
  for (const r of [row(unreachable), row({ ...unreachable, keychainUnavailable: undefined }, true)]) {
    expect(r).toMatchObject({ accountState: 'Not signed in', authAction: { label: 'Sign in' } });
  }
  expect(antigravityLocked({ ...unreachable, authenticated: true }, true)).toBe(false);
});

it('only blames Gaming Mode in Gaming Mode', () => {
  expect(lockedLoginText('GitHub', true).label).toBe('Locked in Gaming Mode');
  expect(lockedLoginText('GitHub', false).label).toBe('Locked');
  expect(lockedLoginText('GitHub', false).detail).not.toContain('Gaming Mode');
  expect(inGamingMode()).toBe(false);
});
