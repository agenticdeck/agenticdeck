import { describe, expect, it } from 'vitest';
import type { Session } from '../src/types';
import { needsSettingsPatch, newChatSettingsFrom } from '../src/utils/new-chat-from';

const base: Session = {
  id: 's1',
  workspaceId: 'w1',
  title: 'Chat',
  backend: 'lmstudio',
  modelId: null,
  approvalMode: 'ask',
  plan: [],
  compactedSummary: null,
  createdAt: 0,
  updatedAt: 0,
};

describe('newChatSettingsFrom', () => {
  it('copies agent, models, effort, approval mode and MCP servers', () => {
    const source: Session = {
      ...base,
      backend: 'claude-code',
      modelId: 'local-x',
      approvalMode: 'auto-edit',
      enabledMcpServers: ['blender'],
      claudeModel: 'opus',
      antigravityModel: null, codexModel: null,
      thinkingMode: 'high',
    };
    expect(newChatSettingsFrom(source)).toEqual({
      create: { backend: 'claude-code', modelId: 'local-x', approvalMode: 'auto-edit', enabledMcpServers: ['blender'] },
      patch: { claudeModel: 'opus', antigravityModel: null, codexModel: null, thinkingMode: 'high' },
    });
  });

  it('falls back to defaults without a source chat', () => {
    const s = newChatSettingsFrom(null);
    expect(s.create).toEqual({ backend: 'lmstudio', modelId: null, approvalMode: 'ask', enabledMcpServers: [] });
    expect(s.patch).toEqual({ claudeModel: null, antigravityModel: null, codexModel: null, thinkingMode: 'default' });
  });

  it('patches only when the created chat differs', () => {
    const { patch } = newChatSettingsFrom({ ...base, claudeModel: 'opus' });
    expect(needsSettingsPatch(base, patch)).toBe(true);
    expect(needsSettingsPatch({ ...base, claudeModel: 'opus' }, patch)).toBe(false);
    expect(needsSettingsPatch(base, newChatSettingsFrom(base).patch)).toBe(false);
  });
});
