import { registerCodexMcpServer } from '../providers/codex-files.js';
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { findBinaryInPath, getAugmentedEnv } from '../config/env.js';
import { getLocalCodeHome } from '../config/paths.js';
import type {
  BlenderMcpSetupResult,
  BlenderMcpSetupStep,
  McpServerConfig,
} from '../types/index.js';

const execFileAsync = promisify(execFile);

const ADDON_DOWNLOAD_URLS = [
  'https://raw.githubusercontent.com/ahujasid/blender-mcp/main/addon.py',
  'https://raw.githubusercontent.com/ahujasid/mcp-for-blender/main/addon.py',
];

export interface SetupBlenderMcpOptions {
  homeDir?: string;
  appDataDir?: string;
  platform?: NodeJS.Platform;
  /** Test hook: skip installing uv / running external uvx commands */
  skipInstallUv?: boolean;
  /** Test hook: provide uvx path directly */
  uvxPathOverride?: string;
  /** Test hook: skip downloading addon over network */
  addonSourceOverride?: string;
}

/**
 * Finds all Blender user `scripts/addons` directories on Windows, Linux/Steam Deck
 * (including Flatpak Blender from Discover), and macOS.
 */
export async function findBlenderAddonsDirs(options?: {
  homeDir?: string;
  appDataDir?: string;
  platform?: NodeJS.Platform;
}): Promise<string[]> {
  const home = options?.homeDir ?? os.homedir();
  const platform = options?.platform ?? process.platform;
  const appData =
    options?.appDataDir ?? process.env.APPDATA ?? path.join(home, 'AppData', 'Roaming');

  const baseCandidates =
    platform === 'win32'
      ? [path.join(appData, 'Blender Foundation', 'Blender')]
      : platform === 'darwin'
        ? [path.join(home, 'Library', 'Application Support', 'Blender')]
        : [
            path.join(home, '.config', 'blender'),
            path.join(home, '.var', 'app', 'org.blender.Blender', 'config', 'blender'),
          ];

  const found: string[] = [];
  for (const base of baseCandidates) {
    try {
      const entries = await fs.readdir(base, { withFileTypes: true });
      const versionDirs = entries
        .filter((e) => e.isDirectory() && /^\d+\.\d+/.test(e.name))
        .map((e) => e.name)
        .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
      for (const ver of versionDirs) {
        found.push(path.join(base, ver, 'scripts', 'addons'));
      }
    } catch {
      // Base directory does not exist
    }
  }
  return found;
}

export async function mergeMcpServerIntoJsonFile(
  filePath: string,
  serverName: string,
  entry: { command: string; args: string[]; env?: Record<string, string> }
): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  let existing: Record<string, unknown> = {};
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    if (raw.trim()) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        existing = parsed as Record<string, unknown>;
      }
    }
  } catch {
    // File does not exist yet or empty — start fresh
  }

  const prevServers =
    existing.mcpServers &&
    typeof existing.mcpServers === 'object' &&
    !Array.isArray(existing.mcpServers)
      ? (existing.mcpServers as Record<string, unknown>)
      : {};

  existing.mcpServers = {
    ...prevServers,
    [serverName]: entry,
  };

  await fs.writeFile(filePath, `${JSON.stringify(existing, null, 2)}\n`, 'utf8');
}

async function fetchBlenderAddonSource(override?: string): Promise<string | null> {
  if (override !== undefined) return override;
  for (const url of ADDON_DOWNLOAD_URLS) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(15_000) });
      if (res.ok) {
        const text = await res.text();
        if (text.includes('bl_info') && text.length > 200) {
          return text;
        }
      }
    } catch {
      // Try next mirror URL
    }
  }
  return null;
}

async function findUvxBinary(home: string, platform: NodeJS.Platform): Promise<string | null> {
  const env = getAugmentedEnv();
  const fromPath = findBinaryInPath('uvx', env);
  if (fromPath) return fromPath;

  const binName = platform === 'win32' ? 'uvx.exe' : 'uvx';
  const directCandidates = [
    path.join(home, '.local', 'bin', binName),
    path.join(home, '.cargo', 'bin', binName),
  ];
  for (const candidate of directCandidates) {
    try {
      const st = await fs.stat(candidate);
      if (st.isFile()) return candidate;
    } catch {
      // Keep checking
    }
  }
  return null;
}

/** Writes the server into Claude Code, Antigravity, Codex configs; returns the clients it reached. */
export async function registerMcpServerInClis(
  name: string,
  entry: { command: string; args: string[]; env?: Record<string, string> },
  options: { homeDir?: string } = {}
): Promise<string[]> {
  const home = options.homeDir ?? os.homedir();
  const registered: string[] = [];
  for (const [file, label] of [
    [path.join(home, '.claude.json'), 'Claude Code'],
    [path.join(home, '.gemini', 'config', 'mcp_config.json'), 'Antigravity'],
  ] as const) {
    try {
      await mergeMcpServerIntoJsonFile(file, name, entry);
      registered.push(label);
    } catch {
      // config not writable
    }
  }
  try {
    if (await registerCodexMcpServer(name, entry, { homeDir: options.homeDir })) registered.push('Codex');
  } catch {
    // Codex could not write its config
  }
  return registered;
}

/**
 * Automates the full Blender MCP setup across Windows & Linux / Steam Deck:
 * 1) Ensures `uv` / `uvx` is installed (runs official Astral installer automatically if missing)
 * 2) Installs the Blender MCP addon (`blender_mcp.py`) into detected Blender addons folders
 * 3) Registers `blender` MCP server (with absolute `uvx` path) in `~/.claude.json` & `~/.gemini/config/mcp_config.json`
 * 4) Returns the `McpServerConfig` for `AgenticDeck` to save and connect.
 */
export async function setupBlenderMcp(
  options: SetupBlenderMcpOptions = {}
): Promise<BlenderMcpSetupResult> {
  const home = options.homeDir ?? os.homedir();
  const platform = options.platform ?? process.platform;
  const steps: BlenderMcpSetupStep[] = [];
  const addonPaths: string[] = [];
  const registeredClients: string[] = [];

  // Step 1: Ensure uv / uvx is installed
  let uvxPath = options.uvxPathOverride ?? (await findUvxBinary(home, platform));
  if (uvxPath) {
    steps.push({
      id: 'uv',
      label: 'uv / uvx package runner',
      status: 'ok',
      detail: `Found at ${uvxPath}`,
    });
  } else if (!options.skipInstallUv) {
    try {
      const env = getAugmentedEnv();
      if (platform === 'win32') {
        await execFileAsync(
          'powershell',
          [
            '-NoProfile',
            '-ExecutionPolicy',
            'Bypass',
            '-Command',
            'irm https://astral.sh/uv/install.ps1 | iex',
          ],
          { env, timeout: 120_000, windowsHide: true }
        );
      } else {
        await execFileAsync('sh', ['-c', 'curl -LsSf https://astral.sh/uv/install.sh | sh'], {
          env,
          timeout: 120_000,
        });
      }
      uvxPath = await findUvxBinary(home, platform);
      if (uvxPath) {
        steps.push({
          id: 'uv',
          label: 'Installed uv / uvx',
          status: 'ok',
          detail: `Installed automatically to ${uvxPath}`,
        });
      } else {
        steps.push({
          id: 'uv',
          label: 'Installed uv / uvx',
          status: 'warn',
          detail: 'Installer finished, using `uvx` from PATH.',
        });
      }
    } catch (err) {
      steps.push({
        id: 'uv',
        label: 'Install uv / uvx',
        status: 'error',
        detail: `Automatic uv install failed: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  } else {
    steps.push({
      id: 'uv',
      label: 'uv / uvx package runner',
      status: 'warn',
      detail: 'uvx not found; using bare `uvx`.',
    });
  }

  const effectiveUvx = uvxPath || 'uvx';

  // Step 2: Install Blender MCP addon (`uvx blender-mcp install-addon` + direct copy into all detected Blender addons dirs)
  let cliAddonInstalled = false;
  if (uvxPath && !options.skipInstallUv) {
    try {
      const env = getAugmentedEnv();
      const { stdout } = await execFileAsync(uvxPath, ['blender-mcp', 'install-addon'], {
        env,
        timeout: 90_000,
        windowsHide: true,
      });
      if (stdout.trim()) {
        cliAddonInstalled = true;
      }
    } catch {
      // Fallback to direct download + copy below
    }
  }

  const detectedAddonsDirs = await findBlenderAddonsDirs({
    homeDir: home,
    appDataDir: options.appDataDir,
    platform,
  });

  const addonSource = await fetchBlenderAddonSource(options.addonSourceOverride);
  if (addonSource) {
    for (const dir of detectedAddonsDirs) {
      try {
        await fs.mkdir(dir, { recursive: true });
        const targetFile = path.join(dir, 'blender_mcp.py');
        await fs.writeFile(targetFile, addonSource, 'utf8');
        addonPaths.push(targetFile);
      } catch {
        // Skip unwritable dir
      }
    }
    // Always keep a copy in local_code_data for easy manual selection if Blender was never opened yet
    try {
      const backupFile = path.join(getLocalCodeHome(), 'blender_mcp_addon.py');
      await fs.mkdir(path.dirname(backupFile), { recursive: true });
      await fs.writeFile(backupFile, addonSource, 'utf8');
      if (addonPaths.length === 0) {
        addonPaths.push(backupFile);
      }
    } catch {
      // Ignore fallback write failure
    }
  }

  if (addonPaths.length > 0 && detectedAddonsDirs.length > 0) {
    steps.push({
      id: 'addon',
      label: 'Installed Blender MCP addon',
      status: 'ok',
      detail: `Copied blender_mcp.py to ${addonPaths.join(', ')}`,
    });
  } else if (cliAddonInstalled) {
    steps.push({
      id: 'addon',
      label: 'Installed Blender MCP addon',
      status: 'ok',
      detail: 'Installed via `uvx blender-mcp install-addon`.',
    });
  } else if (addonPaths.length > 0) {
    steps.push({
      id: 'addon',
      label: 'Downloaded Blender MCP addon',
      status: 'warn',
      detail: `Blender config folder not created yet — saved addon to ${addonPaths[0]} (open Blender → Edit → Preferences → Add-ons → Install from Disk).`,
    });
  } else {
    steps.push({
      id: 'addon',
      label: 'Blender MCP addon',
      status: 'warn',
      detail: 'Could not auto-install addon.py. Download addon.py from github.com/ahujasid/blender-mcp.',
    });
  }

  // Step 3: Register `blender` in Claude Code (~/.claude.json), Antigravity CLI (~/.gemini/config/mcp_config.json), Codex
  const mcpEntry = {
    command: effectiveUvx,
    args: ['blender-mcp'],
  };

  try {
    await mergeMcpServerIntoJsonFile(path.join(home, '.claude.json'), 'blender', mcpEntry);
    registeredClients.push('Claude Code (~/.claude.json)');
  } catch {
    // Ignore if home config unwritable
  }

  try {
    await mergeMcpServerIntoJsonFile(
      path.join(home, '.gemini', 'config', 'mcp_config.json'),
      'blender',
      mcpEntry
    );
    registeredClients.push('Antigravity CLI (~/.gemini/config/mcp_config.json)');
  } catch {
    // Ignore if home config unwritable
  }

  try {
    if (await registerCodexMcpServer('blender', mcpEntry, { homeDir: options.homeDir })) {
      registeredClients.push('Codex CLI (~/.codex/config.toml)');
    }
  } catch {
    // Ignore if Codex can't write its config
  }

  steps.push({
    id: 'clients',
    label: 'Configured external CLIs',
    status: registeredClients.length > 0 ? 'ok' : 'warn',
    detail:
      registeredClients.length > 0
        ? `Registered blender MCP in ${registeredClients.join(' & ')}`
        : 'Could not update external CLI MCP configs.',
  });

  const config: McpServerConfig = {
    id: `mcp_${crypto.createHash('sha1').update('blender:blender-mcp').digest('hex').slice(0, 10)}`,
    name: 'blender',
    transport: 'stdio',
    command: effectiveUvx,
    args: ['blender-mcp'],
    enabled: true,
    runsOutsideSandbox: false,
  };

  return {
    ok: steps.every((s) => s.status !== 'error'),
    uvxPath: effectiveUvx,
    addonPaths,
    registeredClients,
    config,
    steps,
  };
}
