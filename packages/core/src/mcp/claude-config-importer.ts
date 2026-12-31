import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { McpServerConfig } from '../types/index.js';

interface RawClaudeMcpEntry {
  type?: string;
  command?: string;
  args?: unknown;
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
}

function parseServerEntries(
  rawMap: unknown,
  sourceLabel: string
): Array<{ config: McpServerConfig; source: string }> {
  if (!rawMap || typeof rawMap !== 'object' || Array.isArray(rawMap)) return [];
  const results: Array<{ config: McpServerConfig; source: string }> = [];

  for (const [name, val] of Object.entries(rawMap as Record<string, unknown>)) {
    if (!val || typeof val !== 'object') continue;
    const entry = val as RawClaudeMcpEntry;
    const id = `mcp_${crypto.createHash('sha1').update(`${name}:${entry.command ?? entry.url ?? ''}`).digest('hex').slice(0, 10)}`;

    if (typeof entry.url === 'string' && entry.url.trim()) {
      results.push({
        source: sourceLabel,
        config: {
          id,
          name,
          transport: 'http',
          url: entry.url.trim(),
          headers: entry.headers,
          enabled: true,
          runsOutsideSandbox: false,
        },
      });
    } else if (typeof entry.command === 'string' && entry.command.trim()) {
      results.push({
        source: sourceLabel,
        config: {
          id,
          name,
          transport: 'stdio',
          command: entry.command.trim(),
          args: Array.isArray(entry.args) ? entry.args.map(String) : [],
          env: entry.env,
          enabled: true,
          runsOutsideSandbox: false,
        },
      });
    }
  }
  return results;
}

/**
 * Discovers MCP server configurations (such as Blender MCP) from Claude Code's
 * standard config files:
 *  - `<workspacePath>/.mcp.json`
 *  - `~/.claude.json` (both global `mcpServers` and `projects[workspacePath].mcpServers`)
 *  - `~/.claude/settings.json` (if `mcpServers` is present)
 */
export async function importClaudeMcpServers(
  workspacePath?: string,
  homeDir = os.homedir()
): Promise<Array<{ config: McpServerConfig; source: string }>> {
  const discovered = new Map<string, { config: McpServerConfig; source: string }>();

  const addAll = (items: Array<{ config: McpServerConfig; source: string }>) => {
    for (const item of items) {
      discovered.set(item.config.name, item);
    }
  };

  // 1. ~/.claude/settings.json
  try {
    const raw = await fs.readFile(path.join(homeDir, '.claude', 'settings.json'), 'utf8');
    const json = JSON.parse(raw) as Record<string, unknown>;
    addAll(parseServerEntries(json.mcpServers, '~/.claude/settings.json'));
  } catch {
    // Not present
  }

  // 2. ~/.claude.json (global + project-scoped)
  try {
    const raw = await fs.readFile(path.join(homeDir, '.claude.json'), 'utf8');
    const json = JSON.parse(raw) as Record<string, unknown>;
    addAll(parseServerEntries(json.mcpServers, '~/.claude.json'));

    if (workspacePath && json.projects && typeof json.projects === 'object') {
      const resolved = path.resolve(workspacePath);
      const projects = json.projects as Record<string, Record<string, unknown>>;
      const direct = projects[resolved] ?? projects[workspacePath];
      if (direct?.mcpServers) {
        addAll(parseServerEntries(direct.mcpServers, `~/.claude.json (${path.basename(resolved)})`));
      }
    }
  } catch {
    // Not present
  }

  // 3. <workspace>/.mcp.json (highest precedence)
  if (workspacePath) {
    try {
      const mcpJsonPath = path.join(workspacePath, '.mcp.json');
      const raw = await fs.readFile(mcpJsonPath, 'utf8');
      const json = JSON.parse(raw) as Record<string, unknown>;
      addAll(parseServerEntries(json.mcpServers ?? json, '.mcp.json'));
    } catch {
      // Not present
    }
  }

  return Array.from(discovered.values());
}
