import type { McpServerConfig, SessionBackend, Workspace } from '../types';

export type HostMcpPresetId = 'godot' | 'blender' | 'playwright';

export interface HostMcpPresetInfo {
  id: HostMcpPresetId;
  label: string;
  reason: string;
  confirmMessage: (serverName: string) => string;
}

const HOST_PRESETS: Record<HostMcpPresetId, HostMcpPresetInfo> = {
  godot: {
    id: 'godot',
    label: 'Godot MCP',
    reason:
      'Godot MCP launches the Godot 4 editor and game window on your host computer, which cannot run inside a folder sandbox.',
    confirmMessage: (name) =>
      `Godot MCP launches the Godot 4 editor and game window on your host computer, which cannot run inside a folder's OS sandbox.\n\nAllow "${name}" to run outside the sandbox? (Applies only to servers started by AgenticDeck; servers started by an agent CLI still run inside that CLI's sandbox.)`,
  },
  blender: {
    id: 'blender',
    label: 'Blender MCP',
    reason:
      'Blender MCP talks to the Blender desktop app on your host over localhost, which is blocked inside a folder sandbox.',
    confirmMessage: (name) =>
      `Blender MCP connects to the Blender desktop app on your host over localhost, which is blocked inside a folder's OS sandbox.\n\nAllow "${name}" to run outside the sandbox? (Applies only to servers started by AgenticDeck; servers started by an agent CLI still run inside that CLI's sandbox.)`,
  },
  playwright: {
    id: 'playwright',
    label: 'Playwright MCP',
    reason:
      'Playwright MCP launches a host browser (Edge, Chrome, or Chromium) and opens local dev servers, which is blocked inside a folder sandbox.',
    confirmMessage: (name) =>
      `Playwright MCP launches a desktop browser (Edge, Chrome, or Chromium) and opens local dev servers on your host, which is blocked inside a folder's OS sandbox.\n\nAllow "${name}" to run outside the sandbox? (Applies only to servers started by AgenticDeck; servers started by an agent CLI still run inside that CLI's sandbox.)`,
  },
};

export function getHostMcpPreset(id: HostMcpPresetId): HostMcpPresetInfo {
  return HOST_PRESETS[id];
}

/**
 * Identifies stdio servers that match one of the host-needing presets (Godot, Blender, Playwright)
 * so the UI can explain why they need the host exception without ever enabling it silently.
 */
export function hostPresetForServer(config: McpServerConfig): HostMcpPresetInfo | null {
  if (config.transport !== 'stdio') return null;
  const name = config.name.toLowerCase();
  const cmdAndArgs = `${config.command ?? ''} ${(config.args ?? []).join(' ')}`.toLowerCase();
  if (name === 'godot' || cmdAndArgs.includes('godot-mcp')) {
    return HOST_PRESETS.godot;
  }
  if (name.includes('blender') || cmdAndArgs.includes('blender-mcp')) {
    return HOST_PRESETS.blender;
  }
  if (name === 'playwright' || cmdAndArgs.includes('playwright')) {
    return HOST_PRESETS.playwright;
  }
  return null;
}

/** Explains how Connect / test runs stdio MCP servers in the current folder or when no folder is open. */
export function mcpConnectScopeNote(workspace: Workspace | null): string {
  if (!workspace) {
    return 'No folder is open — Connect / test starts stdio servers outside any sandbox (on the host). Sandboxed folders never reuse that connection and always start their own isolated server.';
  }
  const mode = workspace.sandboxMode ?? 'off';
  if (mode !== 'off') {
    const label = mode === 'bwrap' ? 'bubblewrap (bwrap)' : 'container';
    return `Active folder (${workspace.name}) uses the ${label} sandbox — Connect / test runs stdio servers inside this folder's sandbox unless "Runs outside the sandbox" is turned on.`;
  }
  return `Active folder (${workspace.name}) has its sandbox off — Connect / test runs stdio servers on the host.`;
}

/** Explains that CLI-started MCP servers stay inside the CLI's own sandbox. */
export function cliSandboxMcpNote(backend: SessionBackend | undefined): string | null {
  if (backend === 'claude-code') {
    return 'Claude Code starts its own MCP servers inside its own sandbox when the folder is sandboxed, so the "Runs outside the sandbox" switch below cannot free them.';
  }
  if (backend === 'antigravity') {
    return 'Antigravity CLI starts its own MCP servers inside its own sandbox when the folder is sandboxed, so the "Runs outside the sandbox" switch below cannot free them.';
  }
  if (backend === 'codex') {
    return 'Codex CLI starts its own MCP servers inside its own sandbox when the folder is sandboxed, so the "Runs outside the sandbox" switch below cannot free them.';
  }
  return null;
}
