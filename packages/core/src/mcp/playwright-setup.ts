import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { findBinaryInPath, getAugmentedEnv } from '../config/env.js';
import { getLocalCodeHome } from '../config/paths.js';
import type { BlenderMcpSetupStep, McpServerConfig } from '../types/index.js';
import { registerMcpServerInClis } from './blender-setup.js';
import { ensureNodeRuntime } from './godot-setup.js';

const execFileAsync = promisify(execFile);

/** Official Playwright MCP server (Apache-2.0): drives a real browser, takes screenshots. */
export const PLAYWRIGHT_MCP_PACKAGE = '@playwright/mcp';
export const PLAYWRIGHT_MCP_VERSION = '0.0.88';
export const PLAYWRIGHT_MCP_NAME = 'playwright';

/** `--browser` value Playwright MCP understands, plus the executable we found (if any). */
export interface PlaywrightBrowserChoice {
  kind: 'msedge' | 'chrome' | 'chromium';
  label: string;
  /** null = Playwright's own Chrome for Testing download. */
  executablePath: string | null;
}

export interface PlaywrightMcpSetupResult {
  ok: boolean;
  config: McpServerConfig;
  browser: PlaywrightBrowserChoice | null;
  steps: BlenderMcpSetupStep[];
}

export interface PlaywrightMcpEntry {
  command: string;
  args: string[];
  env: Record<string, string>;
}

type Platform = NodeJS.Platform;

/** Where Edge, Chrome and Chromium usually live, in the order we prefer them. */
export function browserCandidates(
  platform: Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env
): Array<{ kind: PlaywrightBrowserChoice['kind']; label: string; paths: string[]; commands: string[] }> {
  if (platform === 'win32') {
    // Defaults for when a shell drops these variables (Git Bash can't hold `ProgramFiles(x86)`)
    const roots = [
      ...new Set([env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', env.ProgramFiles || 'C:\\Program Files', env.LOCALAPPDATA]),
    ].filter((r): r is string => Boolean(r));
    const under = (...parts: string[]) => roots.map((r) => path.win32.join(r, ...parts));
    return [
      { kind: 'msedge', label: 'Microsoft Edge', paths: under('Microsoft', 'Edge', 'Application', 'msedge.exe'), commands: [] },
      { kind: 'chrome', label: 'Google Chrome', paths: under('Google', 'Chrome', 'Application', 'chrome.exe'), commands: [] },
      { kind: 'chromium', label: 'Chromium', paths: under('Chromium', 'Application', 'chrome.exe'), commands: [] },
    ];
  }
  if (platform === 'darwin') {
    return [
      { kind: 'msedge', label: 'Microsoft Edge', paths: ['/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'], commands: [] },
      { kind: 'chrome', label: 'Google Chrome', paths: ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'], commands: [] },
      { kind: 'chromium', label: 'Chromium', paths: ['/Applications/Chromium.app/Contents/MacOS/Chromium'], commands: [] },
    ];
  }
  return [
    { kind: 'msedge', label: 'Microsoft Edge', paths: ['/opt/microsoft/msedge/msedge'], commands: ['microsoft-edge-stable', 'microsoft-edge'] },
    { kind: 'chrome', label: 'Google Chrome', paths: ['/opt/google/chrome/chrome'], commands: ['google-chrome-stable', 'google-chrome'] },
    // Flatpak wrappers (Steam Deck) can't be driven by Playwright, so they are not listed
    { kind: 'chromium', label: 'Chromium', paths: ['/usr/lib/chromium/chromium', '/snap/bin/chromium'], commands: ['chromium', 'chromium-browser'] },
  ];
}

async function isFile(p: string): Promise<boolean> {
  try {
    return (await fs.stat(p)).isFile();
  } catch {
    return false;
  }
}

/** First installed Edge / Chrome / Chromium, or null when Playwright must download its own. */
export async function findInstalledBrowser(
  options: {
    platform?: Platform;
    env?: NodeJS.ProcessEnv;
    exists?: (p: string) => Promise<boolean>;
    which?: (cmd: string) => string | null;
  } = {}
): Promise<PlaywrightBrowserChoice | null> {
  const exists = options.exists ?? isFile;
  const which = options.which ?? ((cmd: string) => findBinaryInPath(cmd));
  for (const c of browserCandidates(options.platform, options.env)) {
    for (const p of c.paths) if (await exists(p)) return { kind: c.kind, label: c.label, executablePath: p };
    for (const cmd of c.commands) {
      const found = which(cmd);
      if (found) return { kind: c.kind, label: c.label, executablePath: found };
    }
  }
  return null;
}

/** The command every agent runs for the Playwright MCP server. */
export function buildPlaywrightMcpEntry(opts: {
  node: string;
  cliPath: string;
  browser: PlaywrightBrowserChoice | null;
  browsersPath: string;
}): PlaywrightMcpEntry {
  const args = [opts.cliPath, '--browser', opts.browser?.kind ?? 'chromium'];
  if (opts.browser?.executablePath) args.push('--executable-path', opts.browser.executablePath);
  // Own download lives in AgenticDeck's data folder instead of the shared ms-playwright cache
  const env: Record<string, string> = opts.browser ? {} : { PLAYWRIGHT_BROWSERS_PATH: opts.browsersPath };
  return { command: opts.node, args, env };
}

async function runNpm(node: { node: string; npmCli: string | null }, args: string[]): Promise<void> {
  const env = { ...getAugmentedEnv(), PATH: `${path.dirname(node.node)}${path.delimiter}${getAugmentedEnv().PATH ?? ''}` };
  if (node.npmCli) {
    await execFileAsync(node.node, [node.npmCli, ...args], { timeout: 300_000, windowsHide: true, env });
  } else {
    const npm = findBinaryInPath(process.platform === 'win32' ? 'npm.cmd' : 'npm') ?? 'npm';
    await execFileAsync(npm, args, { timeout: 300_000, windowsHide: true, env, shell: process.platform === 'win32' });
  }
}

export interface PlaywrightSetupHooks {
  ensureNode?: typeof ensureNodeRuntime;
  findBrowser?: () => Promise<PlaywrightBrowserChoice | null>;
  /** Installs the package into `prefix` (default: npm install). */
  installPackage?: (prefix: string, node: { node: string; npmCli: string | null }) => Promise<void>;
  /** Downloads Playwright's Chrome for Testing into `browsersPath`. */
  installBrowser?: (node: string, prefix: string, browsersPath: string) => Promise<void>;
}

/**
 * One-click Playwright MCP setup:
 * 1) makes sure Node.js is available, 2) installs `@playwright/mcp` into `<AgenticDeck home>/mcp/playwright-mcp`,
 * 3) uses installed Edge / Chrome / Chromium, else downloads Playwright's own Chromium,
 * 4) registers it in Claude Code, Antigravity and Codex.
 */
export async function setupPlaywrightMcp(
  options: { homeDir?: string; hooks?: PlaywrightSetupHooks } = {}
): Promise<PlaywrightMcpSetupResult> {
  const hooks = options.hooks ?? {};
  const steps: BlenderMcpSetupStep[] = [];
  const empty = () => playwrightConfig({ command: '', args: [], env: {} });

  // 1) Node runtime
  let node: { node: string; npmCli: string | null; source: 'system' | 'bundled' };
  try {
    node = await (hooks.ensureNode ?? ensureNodeRuntime)();
    steps.push({
      id: 'node',
      label: 'Node.js ready',
      status: 'ok',
      detail: node.source === 'system' ? `Using system Node.js (${node.node}).` : `Using AgenticDeck's private Node.js (${node.node}).`,
    });
  } catch (err) {
    steps.push({ id: 'node', label: 'Node.js', status: 'error', detail: (err as Error).message });
    return { ok: false, browser: null, steps, config: empty() };
  }

  // 2) Package
  const prefix = path.join(getLocalCodeHome(), 'mcp', 'playwright-mcp');
  const cliPath = path.join(prefix, 'node_modules', ...PLAYWRIGHT_MCP_PACKAGE.split('/'), 'cli.js');
  const versionFile = path.join(prefix, 'node_modules', ...PLAYWRIGHT_MCP_PACKAGE.split('/'), 'package.json');
  try {
    const installed = await fs
      .readFile(versionFile, 'utf8')
      .then((raw) => (JSON.parse(raw) as { version?: string }).version)
      .catch(() => undefined);
    if (installed !== PLAYWRIGHT_MCP_VERSION || !(await isFile(cliPath))) {
      await fs.mkdir(prefix, { recursive: true });
      if (hooks.installPackage) await hooks.installPackage(prefix, node);
      else
        await runNpm(node, ['install', '--prefix', prefix, '--no-audit', '--no-fund', '--omit=dev', `${PLAYWRIGHT_MCP_PACKAGE}@${PLAYWRIGHT_MCP_VERSION}`]);
    }
    if (!(await isFile(cliPath))) throw new Error('Package installed but its cli.js is missing.');
    steps.push({ id: 'install', label: 'Playwright MCP server installed', status: 'ok', detail: `${PLAYWRIGHT_MCP_PACKAGE}@${PLAYWRIGHT_MCP_VERSION}` });
  } catch (err) {
    steps.push({ id: 'install', label: 'Playwright MCP server', status: 'error', detail: (err as Error).message.slice(0, 500) });
    return { ok: false, browser: null, steps, config: empty() };
  }

  // 3) Browser
  const browsersPath = path.join(prefix, 'browsers');
  const browser = await (hooks.findBrowser ?? (() => findInstalledBrowser()))();
  if (browser) {
    steps.push({ id: 'browser', label: `Using ${browser.label}`, status: 'ok', detail: browser.executablePath ?? browser.kind });
  } else {
    try {
      if (hooks.installBrowser) await hooks.installBrowser(node.node, prefix, browsersPath);
      else {
        const pwCli = path.join(prefix, 'node_modules', 'playwright-core', 'cli.js');
        await execFileAsync(node.node, [pwCli, 'install', '--no-shell', 'chromium'], {
          timeout: 600_000,
          windowsHide: true,
          env: { ...getAugmentedEnv(), PLAYWRIGHT_BROWSERS_PATH: browsersPath },
        });
      }
      steps.push({ id: 'browser', label: "Downloaded Playwright's Chromium", status: 'ok', detail: 'No Edge, Chrome or Chromium was found.' });
    } catch (err) {
      steps.push({ id: 'browser', label: 'Browser download', status: 'error', detail: (err as Error).message.slice(0, 500) });
      return { ok: false, browser: null, steps, config: empty() };
    }
  }

  // 4) Register everywhere
  const entry = buildPlaywrightMcpEntry({ node: node.node, cliPath, browser, browsersPath });
  const registered = await registerMcpServerInClis(PLAYWRIGHT_MCP_NAME, entry, { homeDir: options.homeDir });
  steps.push({
    id: 'clients',
    label: 'Configured external CLIs',
    status: registered.length ? 'ok' : 'warn',
    detail: registered.length ? `Registered playwright MCP in ${registered.join(' & ')}.` : 'Could not update external CLI MCP configs.',
  });

  return { ok: true, browser, steps, config: playwrightConfig(entry) };
}

function playwrightConfig(entry: PlaywrightMcpEntry): McpServerConfig {
  return {
    id: `mcp_${crypto.createHash('sha1').update('playwright:playwright-mcp').digest('hex').slice(0, 10)}`,
    name: PLAYWRIGHT_MCP_NAME,
    transport: 'stdio',
    command: entry.command,
    args: entry.args,
    env: entry.env,
    enabled: true,
    runsOutsideSandbox: false,
  };
}
