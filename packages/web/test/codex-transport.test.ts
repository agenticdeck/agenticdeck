import { describe, expect, it } from 'vitest';
import {
  codexExecTurnText,
  codexModeLabel,
  codexTransportOf,
  permissionRulesAgentsText,
} from '../src/utils/codex-transport';

describe('Codex approval cards setting', () => {
  it('defaults to auto (older daemons send nothing)', () => {
    expect(codexTransportOf({})).toBe('auto');
    expect(codexTransportOf({ codexTransport: 'exec' })).toBe('exec');
  });

  it('names the modes by what they do', () => {
    expect(codexModeLabel('ask', 'auto')).toBe('Ask in Chat');
    expect(codexModeLabel('ask', 'exec')).toBe('Read-only');
    expect(codexModeLabel('auto-edit', 'exec')).toMatch(/sandbox/);
  });

  it('says who follows the permission rules', () => {
    expect(permissionRulesAgentsText('auto')).toMatch(/Local models, Claude Code and Codex follow/);
    expect(permissionRulesAgentsText('exec')).toMatch(/Antigravity and Codex don't/);
  });

  it('explains a turn without approval cards', () => {
    const text = codexExecTurnText({ turnId: 't', readOnly: false, reason: 'unsupported' });
    expect(text).toMatch(/no approval cards/);
    expect(text).toMatch(/rules did not apply/);
    expect(codexExecTurnText({ turnId: 't', readOnly: true, reason: 'unsupported' })).toMatch(/read-only/);
    expect(codexExecTurnText({ turnId: 't', readOnly: false, reason: 'schedule' })).toMatch(/Scheduled/);
  });
});
