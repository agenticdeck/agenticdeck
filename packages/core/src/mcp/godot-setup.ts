import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { findBinaryInPath, getAugmentedEnv } from '../config/env.js';
import { getLocalCodeHome } from '../config/paths.js';
import { downloadToFile, requireSha256 } from '../native/download.js';
import { extractArchive } from '../native/engine-installer.js';
import type { BlenderMcpSetupStep, McpServerConfig } from '../types/index.js';
import { registerMcpServerInClis } from './blender-setup.js';

const execFileAsync = promisify(execFile);

/** Godot MCP server (MIT): runs/inspects Godot projects, scenes and debug output. */
export const GODOT_MCP_PACKAGE = '@coding-solo/godot-mcp';
export const GODOT_MCP_VERSION = '0.1.1';

export interface GodotMcpSetupResult {
  ok: boolean;
  config: McpServerConfig;
  godotPath: string | null;
  steps: BlenderMcpSetupStep[];
}

const GODOT_EXE_RE = /^godot[^/\\]*\.(exe|x86_64|x86_32|arm64)$|^godot4?$/i;

async function isFile(p: string): Promise<boolean> {
  try {
    return (await fs.stat(p)).isFile();
  } catch {
    return false;
  }
}

/** Looks for Godot executables in a folder (and one level of sub-folders, e.g. the unzipped release folder). */
async function scanForGodot(dir: string, depth = 1): Promise<string[]> {
  const found: string[] = [];
  let entries: import('node:fs').Dirent[];
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return found;
  }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isFile() && GODOT_EXE_RE.test(e.name)) found.push(full);
    else if (e.isDirectory() && depth > 0 && /godot/i.test(e.name)) found.push(...(await scanForGodot(full, depth - 1)));
  }
  return found;
}

/** Prefers the newest Godot 4 build; on Windows the `_console` variant (prints output for the MCP server). */
function rankGodot(paths: string[]): string | null {
  if (paths.length === 0) return null;
  const score = (p: string) => {
    const name = path.basename(p).toLowerCase();
    const ver = /v?(\d+)\.(\d+)/.exec(name);
    let s = ver ? Number(ver[1]) * 100 + Number(ver[2]) : 0;
    if (/mono/.test(name)) s -= 1;
    if (process.platform === 'win32' && /_console/.test(name)) s += 0.5;
    return s;
  };
  return [...paths].sort((a, b) => score(b) - score(a))[0];
}

/** Finds a Godot 4 executable: GODOT_PATH, PATH, then common install / download folders. */
export async function findGodotBinary(): Promise<string | null> {
  const env = process.env.GODOT_PATH?.trim();
  if (env && (await isFile(env))) return env;
  for (const name of ['godot4', 'godot', 'Godot']) {
    const hit = findBinaryInPath(name);
    if (hit) return hit;
  }
  const home = os.homedir();
  const dirs: string[] = [
    path.join(home, 'Downloads'),
    path.join(home, 'Desktop'),
    path.join(home, 'Applications'),
    path.join(home, '.local', 'bin'),
    path.join(home, '.local', 'share', 'Steam', 'steamapps', 'common', 'Godot Engine'),
    path.join(home, '.steam', 'steam', 'steamapps', 'common', 'Godot Engine'),
    '/Applications/Godot.app/Contents/MacOS',
    '/usr/local/bin',
  ];
  if (process.platform === 'win32') {
    for (const drive of ['C:', 'D:', 'E:', 'F:']) {
      dirs.push(`${drive}\\`, `${drive}\\Godot`, `${drive}\\Program Files\\Godot`, `${drive}\\Program Files (x86)\\Steam\\steamapps\\common\\Godot Engine`);
    }
    if (process.env.LOCALAPPDATA) dirs.push(path.join(process.env.LOCALAPPDATA, 'Programs', 'Godot'));
  }
  const found: string[] = [];
  for (const d of dirs) found.push(...(await scanForGodot(d)));
  return rankGodot(found) ?? (await findFlatpakGodot(home));
}

/** Flatpak (the usual install on SteamOS) exports a launcher named after the app id. */
async function findFlatpakGodot(home: string): Promise<string | null> {
  if (process.platform !== 'linux') return null;
  for (const root of [path.join(home, '.local', 'share', 'flatpak'), '/var/lib/flatpak']) {
    for (const id of ['org.godotengine.Godot', 'org.godotengine.GodotSharp']) {
      const launcher = path.join(root, 'exports', 'bin', id);
      if (await isFile(launcher)) return launcher;
    }
  }
  return null;
}

async function nodeMajor(nodeBin: string): Promise<number> {
  try {
    const { stdout } = await execFileAsync(nodeBin, ['--version'], { timeout: 10_000, windowsHide: true });
    return Number(/v(\d+)/.exec(stdout)?.[1] ?? 0);
  } catch {
    return 0;
  }
}

function nodeAssetName(version: string): string | null {
  const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
  if (process.platform === 'win32') return `node-${version}-win-${arch}.zip`;
  if (process.platform === 'linux') return `node-${version}-linux-${arch}.tar.gz`;
  if (process.platform === 'darwin') return `node-${version}-darwin-${arch}.tar.gz`;
  return null;
}

/**
 * Returns a Node.js >= 18 binary for running Node-based MCP servers: the system one,
 * else a private LTS copy downloaded once into `<AgenticDeck home>/runtimes/node`.
 */
export async function ensureNodeRuntime(): Promise<{ node: string; npmCli: string | null; source: 'system' | 'bundled' }> {
  const system = findBinaryInPath('node');
  if (system && (await nodeMajor(system)) >= 18) return { node: system, npmCli: null, source: 'system' };

  const root = path.join(getLocalCodeHome(), 'runtimes', 'node');
  const binOf = (dir: string) => (process.platform === 'win32' ? path.join(dir, 'node.exe') : path.join(dir, 'bin', 'node'));
  const npmOf = (dir: string) =>
    process.platform === 'win32'
      ? path.join(dir, 'node_modules', 'npm', 'bin', 'npm-cli.js')
      : path.join(dir, 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js');
  for (const e of await fs.readdir(root, { withFileTypes: true }).catch(() => [])) {
    const dir = path.join(root, e.name);
    if (e.isDirectory() && (await isFile(binOf(dir)))) return { node: binOf(dir), npmCli: npmOf(dir), source: 'bundled' };
  }

  const res = await fetch('https://nodejs.org/dist/index.json', { signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`Could not query Node.js releases (HTTP ${res.status}).`);
  const lts = ((await res.json()) as Array<{ version: string; lts: string | false }>).find((r) => r.lts);
  if (!lts) throw new Error('No Node.js LTS release found.');
  const asset = nodeAssetName(lts.version);
  if (!asset) throw new Error(`No Node.js build for ${process.platform}.`);
  await fs.mkdir(root, { recursive: true });
  const archive = path.join(root, asset);
  const sums = await fetch(`https://nodejs.org/dist/${lts.version}/SHASUMS256.txt`, { signal: AbortSignal.timeout(20_000) });
  if (!sums.ok) throw new Error(`Could not read the Node.js checksums (HTTP ${sums.status}).`);
  const line = (await sums.text()).split('\n').find((l) => l.trim().split(/\s+/)[1] === asset);
  await downloadToFile(`https://nodejs.org/dist/${lts.version}/${asset}`, archive, {
    sha256: requireSha256(line?.trim().split(/\s+/)[0], asset),
  });
  await extractArchive(archive, root);
  await fs.rm(archive, { force: true });
  const dir = path.join(root, asset.replace(/\.(zip|tar\.gz)$/, ''));
  if (!(await isFile(binOf(dir)))) throw new Error('Node.js download did not contain a node binary.');
  return { node: binOf(dir), npmCli: npmOf(dir), source: 'bundled' };
}

/**
 * One-click Godot MCP setup:
 * 1) finds Godot 4, 2) makes sure Node.js is available, 3) installs the Godot MCP server
 * into `<AgenticDeck home>/mcp/godot-mcp`, 4) registers it in Claude Code, Antigravity and Codex.
 */
export async function setupGodotMcp(options: { godotPath?: string; homeDir?: string } = {}): Promise<GodotMcpSetupResult> {
  const steps: BlenderMcpSetupStep[] = [];

  // 1) Godot
  const godotPath = options.godotPath?.trim() || (await findGodotBinary());
  if (godotPath && (await isFile(godotPath))) {
    steps.push({ id: 'godot', label: 'Found Godot', status: 'ok', detail: godotPath });
  } else {
    steps.push({
      id: 'godot',
      label: 'Godot not found',
      status: 'warn',
      detail: 'Install Godot 4 (godotengine.org) or enter the path to the Godot executable, then run setup again.',
    });
  }

  // 2) Node runtime
  let node: { node: string; npmCli: string | null; source: 'system' | 'bundled' };
  try {
    node = await ensureNodeRuntime();
    steps.push({
      id: 'node',
      label: 'Node.js ready',
      status: 'ok',
      detail: node.source === 'system' ? `Using system Node.js (${node.node}).` : `Using AgenticDeck's private Node.js (${node.node}).`,
    });
  } catch (err) {
    steps.push({ id: 'node', label: 'Node.js', status: 'error', detail: (err as Error).message });
    return { ok: false, godotPath: godotPath ?? null, steps, config: godotConfig('', [], {}) };
  }

  // 3) Install the MCP server package
  const prefix = path.join(getLocalCodeHome(), 'mcp', 'godot-mcp');
  const entry = path.join(prefix, 'node_modules', ...GODOT_MCP_PACKAGE.split('/'), 'build', 'index.js');
  try {
    if (!(await isFile(entry))) {
      await fs.mkdir(prefix, { recursive: true });
      const npmArgs = ['install', '--prefix', prefix, '--no-audit', '--no-fund', '--omit=dev', `${GODOT_MCP_PACKAGE}@${GODOT_MCP_VERSION}`];
      const env = { ...getAugmentedEnv(), PATH: `${path.dirname(node.node)}${path.delimiter}${getAugmentedEnv().PATH ?? ''}` };
      if (node.npmCli) {
        await execFileAsync(node.node, [node.npmCli, ...npmArgs], { timeout: 300_000, windowsHide: true, env });
      } else {
        const npm = findBinaryInPath(process.platform === 'win32' ? 'npm.cmd' : 'npm') ?? 'npm';
        await execFileAsync(npm, npmArgs, { timeout: 300_000, windowsHide: true, env, shell: process.platform === 'win32' });
      }
    }
    if (!(await isFile(entry))) throw new Error('Package installed but its entry file is missing.');
    steps.push({ id: 'install', label: 'Godot MCP server installed', status: 'ok', detail: `${GODOT_MCP_PACKAGE}@${GODOT_MCP_VERSION}` });
  } catch (err) {
    steps.push({ id: 'install', label: 'Godot MCP server', status: 'error', detail: (err as Error).message.slice(0, 500) });
    return { ok: false, godotPath: godotPath ?? null, steps, config: godotConfig('', [], {}) };
  }

  // 4) Register with AgenticDeck + external CLIs
  const env: Record<string, string> = godotPath ? { GODOT_PATH: godotPath } : {};
  const mcpEntry = { command: node.node, args: [entry], env };
  const registered = await registerMcpServerInClis('godot', mcpEntry, { homeDir: options.homeDir });
  steps.push({
    id: 'clients',
    label: 'Configured external CLIs',
    status: registered.length ? 'ok' : 'warn',
    detail: registered.length ? `Registered godot MCP in ${registered.join(' & ')}.` : 'Could not update external CLI MCP configs.',
  });

  return { ok: Boolean(godotPath), godotPath: godotPath ?? null, steps, config: godotConfig(node.node, [entry], env) };
}

function godotConfig(command: string, args: string[], env: Record<string, string>): McpServerConfig {
  return {
    id: `mcp_${crypto.createHash('sha1').update('godot:godot-mcp').digest('hex').slice(0, 10)}`,
    name: 'godot',
    transport: 'stdio',
    command,
    args,
    env,
    enabled: true,
    runsOutsideSandbox: false,
  };
}
