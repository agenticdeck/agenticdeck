import { describe, expect, it } from 'vitest';
import {
  cliSandboxMcpNote,
  getHostMcpPreset,
  hostPresetForServer,
  mcpConnectScopeNote,
} from '../src/utils/mcp-sandbox';
import type { McpServerConfig, Workspace } from '../src/types';

function makeWorkspace(overrides: Partial<Workspace> = {}): Workspace {
  return {
    id: 'ws_1',
    name: 'my-app',
    path: '/tmp/my-app',
    lastOpenedAt: 0,
    trusted: true,
    allowAutonomousAutoAll: false,
    baselineSafetyEnabled: true,
    sandboxMode: 'off',
    sandboxAllowNetwork: false,
    sandboxContainerImage: null,
    sandboxExtraReadOnlyPaths: [],
    ...overrides,
  };
}

describe('mcp-sandbox web helpers', () => {
  it('identifies Godot, Blender, and Playwright presets for stdio servers only and explains why they need the host', () => {
    const godot: McpServerConfig = {
      id: '1',
      name: 'godot',
      transport: 'stdio',
      command: 'node',
      args: ['godot-mcp/index.js'],
      enabled: true,
    };
    const blender: McpServerConfig = {
      id: '2',
      name: 'blender',
      transport: 'stdio',
      command: 'uvx',
      args: ['blender-mcp'],
      enabled: true,
    };
    const playwright: McpServerConfig = {
      id: '3',
      name: 'playwright',
      transport: 'stdio',
      command: 'node',
      args: ['@playwright/mcp/cli.js'],
      enabled: true,
    };
    const httpDocs: McpServerConfig = {
      id: '4',
      name: 'context7',
      transport: 'http',
      url: 'https://mcp.context7.com/mcp',
      enabled: true,
    };

    expect(hostPresetForServer(godot)?.id).toBe('godot');
    expect(hostPresetForServer(blender)?.id).toBe('blender');
    expect(hostPresetForServer(playwright)?.id).toBe('playwright');
    expect(hostPresetForServer(httpDocs)).toBeNull();

    for (const id of ['godot', 'blender', 'playwright'] as const) {
      const preset = getHostMcpPreset(id);
      const msg = preset.confirmMessage(id);
      expect(msg).toContain('outside the sandbox');
      expect(msg).toContain('agent CLI');
    }
  });

  it('explains Connect/test scope with and without an active folder', () => {
    expect(mcpConnectScopeNote(null)).toMatch(/No folder is open.*outside any sandbox/i);
    expect(mcpConnectScopeNote(makeWorkspace({ sandboxMode: 'off' }))).toMatch(/has its sandbox off/i);
    expect(mcpConnectScopeNote(makeWorkspace({ sandboxMode: 'bwrap' }))).toMatch(/bubblewrap \(bwrap\) sandbox/i);
    expect(mcpConnectScopeNote(makeWorkspace({ sandboxMode: 'container' }))).toMatch(/container sandbox/i);
  });

  it('notes that CLI-started MCP servers cannot be freed by the switch', () => {
    expect(cliSandboxMcpNote('lmstudio')).toBeNull();
    expect(cliSandboxMcpNote('claude-code')).toMatch(/cannot free/i);
    expect(cliSandboxMcpNote('antigravity')).toMatch(/cannot free/i);
    expect(cliSandboxMcpNote('codex')).toMatch(/cannot free/i);
  });
});
