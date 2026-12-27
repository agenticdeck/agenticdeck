import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  browserCandidates,
  buildPlaywrightMcpEntry,
  findInstalledBrowser,
  PLAYWRIGHT_MCP_VERSION,
  setupPlaywrightMcp,
  type PlaywrightSetupHooks,
} from '../src/mcp/playwright-setup.js';
import { codexToolUses, mcpResultImages } from '../src/providers/codex-runner.js';

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

describe('browser detection', () => {
  const winEnv = { ProgramFiles: 'C:\\PF', 'ProgramFiles(x86)': 'C:\\PF86', LOCALAPPDATA: 'C:\\U\\AppData\\Local' };

  it('prefers Edge, then Chrome, then Chromium', async () => {
    const all = new Set(browserCandidates('win32', winEnv).flatMap((c) => c.paths));
    const pick = await findInstalledBrowser({ platform: 'win32', env: winEnv, exists: async (p) => all.has(p), which: () => null });
    expect(pick).toEqual({ kind: 'msedge', label: 'Microsoft Edge', executablePath: 'C:\\PF86\\Microsoft\\Edge\\Application\\msedge.exe' });

    const chrome = 'C:\\U\\AppData\\Local\\Google\\Chrome\\Application\\chrome.exe';
    const onlyChrome = await findInstalledBrowser({ platform: 'win32', env: winEnv, exists: async (p) => p === chrome, which: () => null });
    expect(onlyChrome).toMatchObject({ kind: 'chrome', executablePath: chrome });
  });

  it('finds Linux browsers on PATH and returns null when there is none', async () => {
    const pick = await findInstalledBrowser({
      platform: 'linux',
      exists: async () => false,
      which: (cmd) => (cmd === 'chromium' ? '/usr/bin/chromium' : null),
    });
    expect(pick).toEqual({ kind: 'chromium', label: 'Chromium', executablePath: '/usr/bin/chromium' });
    expect(await findInstalledBrowser({ platform: 'linux', exists: async () => false, which: () => null })).toBeNull();
  });

  it('builds the server command for a found browser and for its own download', () => {
    const found = buildPlaywrightMcpEntry({
      node: 'node',
      cliPath: '/x/cli.js',
      browser: { kind: 'msedge', label: 'Microsoft Edge', executablePath: '/edge' },
      browsersPath: '/b',
    });
    expect(found).toEqual({ command: 'node', args: ['/x/cli.js', '--browser', 'msedge', '--executable-path', '/edge'], env: {} });
    const own = buildPlaywrightMcpEntry({ node: 'node', cliPath: '/x/cli.js', browser: null, browsersPath: '/b' });
    expect(own).toEqual({ command: 'node', args: ['/x/cli.js', '--browser', 'chromium'], env: { PLAYWRIGHT_BROWSERS_PATH: '/b' } });
  });
});

describe('setupPlaywrightMcp', () => {
  let tmp: string;
  let home: string;
  let prevHome: string | undefined;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-playwright-'));
    home = path.join(tmp, 'home');
    fs.mkdirSync(path.join(home, '.gemini'), { recursive: true });
    fs.writeFileSync(path.join(home, '.claude.json'), '{"numStartups":3}');
    prevHome = process.env.LOCAL_CODE_HOME;
    process.env.LOCAL_CODE_HOME = path.join(tmp, 'data');
  });

  afterEach(() => {
    if (prevHome === undefined) delete process.env.LOCAL_CODE_HOME;
    else process.env.LOCAL_CODE_HOME = prevHome;
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const fakeInstall: PlaywrightSetupHooks['installPackage'] = async (prefix) => {
    const dir = path.join(prefix, 'node_modules', '@playwright', 'mcp');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'cli.js'), '');
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ version: PLAYWRIGHT_MCP_VERSION }));
  };
  const hooks = (extra: PlaywrightSetupHooks = {}): PlaywrightSetupHooks => ({
    ensureNode: async () => ({ node: '/n/node', npmCli: null, source: 'system' }),
    installPackage: fakeInstall,
    ...extra,
  });

  it('writes the server into AgenticDeck, Claude Code, Antigravity (and Codex when installed)', async () => {
    const res = await setupPlaywrightMcp({
      homeDir: home,
      hooks: hooks({ findBrowser: async () => ({ kind: 'chrome', label: 'Google Chrome', executablePath: '/c/chrome' }) }),
    });
    expect(res.ok).toBe(true);
    const cli = path.join(process.env.LOCAL_CODE_HOME!, 'mcp', 'playwright-mcp', 'node_modules', '@playwright', 'mcp', 'cli.js');
    const entry = { command: '/n/node', args: [cli, '--browser', 'chrome', '--executable-path', '/c/chrome'], env: {} };
    expect(res.config).toMatchObject({ name: 'playwright', transport: 'stdio', ...entry, enabled: true });

    const claude = JSON.parse(fs.readFileSync(path.join(home, '.claude.json'), 'utf8'));
    expect(claude.numStartups).toBe(3);
    expect(claude.mcpServers.playwright).toMatchObject({ command: '/n/node', args: entry.args });
    const agy = JSON.parse(fs.readFileSync(path.join(home, '.gemini', 'config', 'mcp_config.json'), 'utf8'));
    expect(agy.mcpServers.playwright).toMatchObject({ command: '/n/node', args: entry.args });

    const clients = res.steps.find((s) => s.id === 'clients')!;
    expect(clients.detail).toContain('Claude Code');
    expect(clients.detail).toContain('Antigravity');
    if (clients.detail!.includes('Codex')) {
      // `codex mcp add` ran against the temp CODEX_HOME
      expect(fs.readFileSync(path.join(home, '.codex', 'config.toml'), 'utf8')).toContain('[mcp_servers.playwright]');
    }
  });

  it('downloads its own Chromium into the data folder when no browser is installed', async () => {
    const downloads: string[] = [];
    const res = await setupPlaywrightMcp({
      homeDir: home,
      hooks: hooks({
        findBrowser: async () => null,
        installBrowser: async (_node, _prefix, browsersPath) => {
          downloads.push(browsersPath);
        },
      }),
    });
    const browsersPath = path.join(process.env.LOCAL_CODE_HOME!, 'mcp', 'playwright-mcp', 'browsers');
    expect(res.ok).toBe(true);
    expect(downloads).toEqual([browsersPath]);
    expect(res.config.args.slice(1)).toEqual(['--browser', 'chromium']);
    expect(res.config.env).toEqual({ PLAYWRIGHT_BROWSERS_PATH: browsersPath });
  });

  it('skips the install when the pinned version is present and stops on install errors', async () => {
    await setupPlaywrightMcp({ homeDir: home, hooks: hooks({ findBrowser: async () => null, installBrowser: async () => {} }) });
    let installs = 0;
    await setupPlaywrightMcp({
      homeDir: home,
      hooks: hooks({ findBrowser: async () => null, installBrowser: async () => {}, installPackage: async () => void installs++ }),
    });
    expect(installs).toBe(0);

    fs.rmSync(path.join(process.env.LOCAL_CODE_HOME!, 'mcp'), { recursive: true, force: true });
    const failed = await setupPlaywrightMcp({
      homeDir: home,
      hooks: hooks({ installPackage: async () => Promise.reject(new Error('offline')) }),
    });
    expect(failed.ok).toBe(false);
    expect(failed.config.command).toBe('');
    expect(failed.steps.at(-1)).toMatchObject({ id: 'install', status: 'error', detail: 'offline' });
  });
});

describe('MCP image results from Codex', () => {
  it('keeps screenshots from an mcp_tool_call result', () => {
    const result = { content: [{ type: 'image', data: PNG, mimeType: 'image/png' }] };
    expect(mcpResultImages(result)).toEqual([{ mimeType: 'image/png', data: PNG }]);
    const [use] = codexToolUses(
      { id: 'item_1', type: 'mcp_tool_call', server: 'playwright', tool: 'browser_take_screenshot', arguments: {}, result, status: 'completed' },
      't'
    );
    expect(use.call.name).toBe('mcp__playwright__browser_take_screenshot');
    expect(use.images).toEqual([{ mimeType: 'image/png', data: PNG }]);
    // No base64 dump in the text when the result is only an image
    expect(use.output).toBe('(image)');
  });

  it('reads mime_type and leaves text-only results without images', () => {
    expect(mcpResultImages({ content: [{ type: 'image', data: 'AA', mime_type: 'image/jpeg' }, { type: 'text', text: 'hi' }] })).toEqual([
      { mimeType: 'image/jpeg', data: 'AA' },
    ]);
    const [use] = codexToolUses({ id: 'i', type: 'mcp_tool_call', result: { content: [{ type: 'text', text: 'ok' }] } }, 't');
    expect(use.images).toEqual([]);
    expect(use.output).toBe('ok');
  });
});
