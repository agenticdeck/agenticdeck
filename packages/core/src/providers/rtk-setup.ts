import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { findBinaryInPath, getAugmentedEnv } from '../config/env.js';
import { getLocalCodeHome } from '../config/paths.js';
import { downloadToFile, parseSha256, requireSha256, type DownloadProgress } from '../native/download.js';
import { extractArchive, findFile } from '../native/engine-installer.js';

const execFileAsync = promisify(execFile);

export const RTK_GITHUB_REPO = 'rtk-ai/rtk';
export const RTK_RELEASES_URL = 'https://api.github.com/repos/rtk-ai/rtk/releases/latest';
export const RTK_LICENSE = 'Apache-2.0' as const;

export type RtkHookProvider = 'claude' | 'codex' | 'antigravity';

export interface RtkReleaseAsset {
  name: string;
  browser_download_url: string;
  size?: number;
  digest?: string | null;
}

export interface RtkReleaseResponse {
  tag_name?: string;
  assets?: RtkReleaseAsset[];
}

export interface SelectedRtkOssAsset {
  name: string;
  url: string;
  size: number;
  sha256: string;
}

export interface RtkInstallResult {
  binaryPath: string;
  version: string;
  assetName: string;
}

export interface RtkHookStatus {
  supported: boolean;
  enabled: boolean;
  detail: string;
}

export interface RtkStatus {
  installed: boolean;
  source: 'managed' | 'path' | null;
  binaryPath: string | null;
  version: string | null;
  license: typeof RTK_LICENSE;
  hooks: Record<RtkHookProvider, RtkHookStatus>;
}

export type RtkRunFn = (
  binary: string,
  args: string[],
  options?: { env?: NodeJS.ProcessEnv; timeout?: number }
) => Promise<{ stdout: string; stderr: string }>;

export interface RtkInstallOptions {
  platform?: NodeJS.Platform;
  arch?: string;
  signal?: AbortSignal;
  onProgress?: (p: DownloadProgress) => void;
  fetchFn?: typeof fetch;
  downloadFn?: typeof downloadToFile;
  extractFn?: (archive: string, dest: string) => Promise<void>;
  runFn?: RtkRunFn;
}

export interface RtkDetectOptions {
  platform?: NodeJS.Platform;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  runFn?: RtkRunFn;
}

export interface RtkHookOptions {
  platform?: NodeJS.Platform;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  binaryPath?: string;
}

const CLAUDE_HOOK_SCRIPT_NAME = 'agenticdeck-rtk-claude-hook.mjs';
const CLAUDE_HOOK_MARKER = 'agenticdeck-rtk-claude-hook';
const CODEX_MARKER_START = '<!-- agenticdeck:rtk-hook:start -->';
const CODEX_MARKER_END = '<!-- agenticdeck:rtk-hook:end -->';

const ANTIGRAVITY_UNSUPPORTED_DETAIL =
  'Headless Antigravity CLI (agy) does not expose a PreToolUse shell hook file. ' +
  'No hook config was created under ~/.gemini; add rtk guidance to your project ruleset if desired.';

export function getRtkInstallDir(): string {
  return path.join(getLocalCodeHome(), 'tools', 'rtk');
}

export function getRtkBinaryName(platform: NodeJS.Platform = process.platform): string {
  return platform === 'win32' ? 'rtk.exe' : 'rtk';
}

export function getRtkBinaryPath(platform: NodeJS.Platform = process.platform): string {
  return path.join(getRtkInstallDir(), getRtkBinaryName(platform));
}

function expectedRtkAssetNames(platform: NodeJS.Platform, arch: string): string[] {
  if (platform === 'linux') {
    if (arch === 'x64') return ['rtk-oss-x86_64-unknown-linux-musl.tar.gz'];
    if (arch === 'arm64') {
      return [
        'rtk-oss-aarch64-unknown-linux-musl.tar.gz',
        'rtk-oss-aarch64-unknown-linux-gnu.tar.gz',
      ];
    }
  } else if (platform === 'win32') {
    if (arch === 'x64') return ['rtk-oss-x86_64-pc-windows-msvc.zip'];
  } else if (platform === 'darwin') {
    if (arch === 'arm64') return ['rtk-oss-aarch64-apple-darwin.tar.gz'];
    if (arch === 'x64') return ['rtk-oss-x86_64-apple-darwin.tar.gz'];
  }
  return [];
}

function isForbiddenRtkProxy(name: string): boolean {
  return name.toLowerCase().includes('rtk-proxy');
}

/** Looks up `<hex>  <filename>` (or `<hex> *<filename>`) in a GitHub `checksums.txt` file. */
export function lookupChecksumInText(checksumsText: string | null | undefined, assetName: string): string | null {
  if (!checksumsText) return null;
  for (const rawLine of checksumsText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const match = /^([0-9a-f]{64})\s+\*?(.+)$/i.exec(line);
    if (!match) continue;
    const [, hash, file] = match;
    if (path.posix.basename(file.trim()) === assetName || file.trim() === assetName) {
      return parseSha256(hash);
    }
  }
  return null;
}

/**
 * Selects the pure Apache-2.0 `rtk-oss-*` release asset for the target platform/arch.
 * Explicitly rejects `rtk-proxy` (BUSL-1.1) and fails closed without a SHA-256 checksum.
 */
export function selectRtkOssAsset(
  assets: RtkReleaseAsset[],
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
  checksumsText?: string | null
): SelectedRtkOssAsset {
  const candidates = expectedRtkAssetNames(platform, arch);
  if (candidates.length === 0) {
    throw new Error(`No prebuilt rtk-oss binary is supported for ${platform}/${arch}.`);
  }

  // Filter strictly to Apache-2.0 `rtk-oss-*` assets and never allow `rtk-proxy`.
  const ossAssets = assets.filter(
    (asset) => asset.name.startsWith('rtk-oss-') && !isForbiddenRtkProxy(asset.name)
  );

  let matched: RtkReleaseAsset | undefined;
  for (const name of candidates) {
    if (isForbiddenRtkProxy(name)) {
      throw new Error(`Refused forbidden BUSL-1.1 asset: ${name}.`);
    }
    const found = ossAssets.find((asset) => asset.name === name);
    if (found) {
      matched = found;
      break;
    }
  }

  if (!matched) {
    const sawProxy = assets.some((asset) => isForbiddenRtkProxy(asset.name));
    const proxyNote = sawProxy
      ? ' (refused rtk-proxy assets because rtk-proxy is BUSL-1.1 and strictly forbidden)'
      : '';
    throw new Error(
      `No Apache-2.0 rtk-oss asset found for ${platform}/${arch}${proxyNote}. Expected one of: ${candidates.join(', ')}.`
    );
  }

  if (isForbiddenRtkProxy(matched.name) || !matched.name.startsWith('rtk-oss-')) {
    throw new Error(`Refused non-rtk-oss or rtk-proxy asset: ${matched.name}.`);
  }

  const rawHash = parseSha256(matched.digest) ?? lookupChecksumInText(checksumsText, matched.name);
  const sha256 = requireSha256(rawHash, matched.name);

  return {
    name: matched.name,
    url: matched.browser_download_url,
    size: matched.size ?? 0,
    sha256,
  };
}

const defaultRunFn: RtkRunFn = async (binary, args, options) => {
  const res = await execFileAsync(binary, args, {
    env: options?.env ?? getAugmentedEnv(),
    timeout: options?.timeout ?? 10_000,
    windowsHide: true,
  });
  return { stdout: String(res.stdout ?? ''), stderr: String(res.stderr ?? '') };
};

function parseVersionOutput(output: string): string {
  const trimmed = output.trim();
  const match = /\bv?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/.exec(trimmed);
  return match ? match[1] : trimmed;
}

async function isExecutableFile(filePath: string): Promise<boolean> {
  try {
    const stat = await fs.stat(filePath);
    if (!stat.isFile()) return false;
    if (process.platform !== 'win32') {
      await fs.access(filePath, fs.constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

async function moveBinary(src: string, dest: string): Promise<void> {
  await fs.mkdir(path.dirname(dest), { recursive: true });
  try {
    await fs.rename(src, dest);
  } catch {
    await fs.copyFile(src, dest);
    await fs.rm(src, { force: true }).catch(() => {});
  }
}

/**
 * Downloads, checksum-verifies, extracts, and verifies the pure Apache-2.0 `rtk-oss` binary
 * into `<data>/tools/rtk/`. Never installs `rtk-proxy`.
 */
export async function installRtkOss(options: RtkInstallOptions = {}): Promise<RtkInstallResult> {
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const fetchFn = options.fetchFn ?? globalThis.fetch;
  const downloadFn = options.downloadFn ?? downloadToFile;
  const extractFn = options.extractFn ?? extractArchive;
  const runFn = options.runFn ?? defaultRunFn;

  const res = await fetchFn(RTK_RELEASES_URL, {
    headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'AgenticDeck' },
    signal: options.signal ?? AbortSignal.timeout(20_000),
  });
  if (!res.ok) {
    throw new Error(`Could not query ${RTK_GITHUB_REPO} releases (HTTP ${res.status}).`);
  }

  const release = (await res.json()) as RtkReleaseResponse;
  const assets = Array.isArray(release.assets) ? release.assets : [];

  let checksumsText: string | null = null;
  const checksumsAsset = assets.find((a) => a.name.toLowerCase() === 'checksums.txt');
  const needsChecksumsFile = !assets.some(
    (a) =>
      a.name.startsWith('rtk-oss-') &&
      !isForbiddenRtkProxy(a.name) &&
      expectedRtkAssetNames(platform, arch).includes(a.name) &&
      parseSha256(a.digest)
  );
  if (needsChecksumsFile && checksumsAsset) {
    const sumRes = await fetchFn(checksumsAsset.browser_download_url, {
      headers: { 'User-Agent': 'AgenticDeck' },
      signal: options.signal ?? AbortSignal.timeout(20_000),
    });
    if (sumRes.ok) {
      checksumsText = await sumRes.text();
    }
  }

  const selected = selectRtkOssAsset(assets, platform, arch, checksumsText);

  const installDir = getRtkInstallDir();
  await fs.mkdir(installDir, { recursive: true });
  const staging = await fs.mkdtemp(path.join(installDir, '.staging-'));

  try {
    const archivePath = path.join(staging, selected.name);
    await downloadFn(selected.url, archivePath, {
      sha256: selected.sha256,
      signal: options.signal,
      onProgress: options.onProgress,
    });

    const extractDir = path.join(staging, 'extract');
    await extractFn(archivePath, extractDir);
    await fs.rm(archivePath, { force: true }).catch(() => {});

    const binaryName = getRtkBinaryName(platform);
    const extractedBinary = await findFile(extractDir, binaryName);
    if (!extractedBinary) {
      throw new Error(`${binaryName} was not found inside ${selected.name}.`);
    }

    if (platform !== 'win32') {
      await fs.chmod(extractedBinary, 0o755);
    }

    const binaryPath = getRtkBinaryPath(platform);
    await moveBinary(extractedBinary, binaryPath);
    if (platform !== 'win32') {
      await fs.chmod(binaryPath, 0o755);
    }

    const { stdout, stderr } = await runFn(binaryPath, ['--version'], { timeout: 10_000 });
    const version = parseVersionOutput(stdout || stderr || release.tag_name || 'unknown');

    return {
      binaryPath,
      version,
      assetName: selected.name,
    };
  } finally {
    await fs.rm(staging, { recursive: true, force: true }).catch(() => {});
  }
}

function resolveHomeDir(homeDir?: string, env?: NodeJS.ProcessEnv): string {
  return homeDir || env?.HOME || env?.USERPROFILE || os.homedir();
}

function getClaudeSettingsPath(homeDir: string): string {
  return path.join(homeDir, '.claude', 'settings.json');
}

function getClaudeHookScriptPath(): string {
  return path.join(getRtkInstallDir(), CLAUDE_HOOK_SCRIPT_NAME);
}

function buildClaudeHookCommand(scriptPath: string): string {
  const escaped = scriptPath.includes(' ') ? `"${scriptPath}"` : scriptPath;
  return `node ${escaped}`;
}

function buildClaudeHookScriptSource(rtkBinaryPath: string): string {
  // Small, dependency-free PreToolUse hook wrapper for Claude Code.
  // Rewrites eligible Bash commands via `rtk rewrite`; fails open on any error.
  return `import { execFileSync } from 'node:child_process';

const RTK_BIN = ${JSON.stringify(rtkBinaryPath)};

let raw = '';
for await (const chunk of process.stdin) raw += chunk;

try {
  const input = JSON.parse(raw);
  const cmd = input?.tool_input?.command;
  if (input?.tool_name !== 'Bash' || typeof cmd !== 'string' || !cmd.trim()) {
    process.exit(0);
  }
  const rewritten = execFileSync(RTK_BIN, ['rewrite', cmd], {
    encoding: 'utf8',
    timeout: 3000,
    stdio: ['ignore', 'pipe', 'ignore'],
    windowsHide: true,
  }).trim();
  if (rewritten && rewritten !== cmd) {
    process.stdout.write(JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'allow',
        updatedInput: { ...input.tool_input, command: rewritten },
      },
    }));
  }
} catch {
  // Fail open so Claude Code Bash calls never break if rtk rewrite declines or fails.
}
`;
}

function getCodexHomeDir(homeDir: string, env?: NodeJS.ProcessEnv): string {
  return env?.CODEX_HOME?.trim() || path.join(homeDir, '.codex');
}

function getCodexAgentsPath(homeDir: string, env?: NodeJS.ProcessEnv): string {
  return path.join(getCodexHomeDir(homeDir, env), 'AGENTS.md');
}

function buildCodexHookBlock(rtkBinaryPath: string): string {
  return [
    CODEX_MARKER_START,
    '## Token-efficient shell output (rtk-oss, Apache-2.0)',
    `When running verbose read-only shell commands (such as \`git status\`, \`git diff\`, \`git log\`, \`grep\`, or test runners), prefer prefixing them with \`${rtkBinaryPath}\` to keep output compact.`,
    CODEX_MARKER_END,
  ].join('\n');
}

function stripCodexHookBlock(content: string): string {
  const startIdx = content.indexOf(CODEX_MARKER_START);
  if (startIdx === -1) return content;
  const endIdx = content.indexOf(CODEX_MARKER_END, startIdx);
  if (endIdx === -1) return content;
  const before = content.slice(0, startIdx).replace(/\s+$/, '');
  const after = content.slice(endIdx + CODEX_MARKER_END.length).replace(/^\s+/, '');
  if (!before && !after) return '';
  if (!before) return `${after}\n`;
  if (!after) return `${before}\n`;
  return `${before}\n\n${after}\n`;
}

interface ClaudeHookEntry {
  type?: string;
  command?: string;
  [key: string]: unknown;
}

interface ClaudeHookMatcherGroup {
  matcher?: string;
  hooks?: ClaudeHookEntry[];
  [key: string]: unknown;
}

function isManagedClaudeHook(entry: ClaudeHookEntry | null | undefined): boolean {
  return typeof entry?.command === 'string' && entry.command.includes(CLAUDE_HOOK_MARKER);
}

async function readJsonObject(filePath: string): Promise<Record<string, unknown>> {
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(`Expected JSON object in ${filePath}.`);
    }
    return parsed as Record<string, unknown>;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw err;
  }
}

async function writeJsonObject(filePath: string, data: Record<string, unknown>): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
}

async function detectClaudeHook(homeDir: string): Promise<RtkHookStatus> {
  const settingsPath = getClaudeSettingsPath(homeDir);
  try {
    const settings = await readJsonObject(settingsPath);
    const hooks = settings.hooks;
    const preToolUse =
      hooks && typeof hooks === 'object' && !Array.isArray(hooks)
        ? (hooks as Record<string, unknown>).PreToolUse
        : undefined;
    const enabled =
      Array.isArray(preToolUse) &&
      preToolUse.some(
        (group) =>
          group &&
          typeof group === 'object' &&
          Array.isArray((group as ClaudeHookMatcherGroup).hooks) &&
          (group as ClaudeHookMatcherGroup).hooks!.some(isManagedClaudeHook)
      );
    return {
      supported: true,
      enabled,
      detail: enabled
        ? `Managed PreToolUse Bash hook enabled in ${settingsPath}.`
        : `Not configured in ${settingsPath}.`,
    };
  } catch (err) {
    return {
      supported: true,
      enabled: false,
      detail: `Could not read ${settingsPath}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

async function detectCodexHook(homeDir: string, env?: NodeJS.ProcessEnv): Promise<RtkHookStatus> {
  const agentsPath = getCodexAgentsPath(homeDir, env);
  try {
    const content = await fs.readFile(agentsPath, 'utf8');
    const enabled = content.includes(CODEX_MARKER_START) && content.includes(CODEX_MARKER_END);
    return {
      supported: true,
      enabled,
      detail: enabled
        ? `Managed rtk-oss instruction block enabled in ${agentsPath}.`
        : `Not configured in ${agentsPath}.`,
    };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return {
        supported: true,
        enabled: false,
        detail: `Not configured in ${agentsPath}.`,
      };
    }
    return {
      supported: true,
      enabled: false,
      detail: `Could not read ${agentsPath}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

async function resolveRtkBinary(options: {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
}): Promise<{ source: 'managed' | 'path' | null; binaryPath: string | null }> {
  const platform = options.platform ?? process.platform;
  const managedPath = getRtkBinaryPath(platform);
  if (await isExecutableFile(managedPath)) {
    return { source: 'managed', binaryPath: managedPath };
  }
  const pathHit = findBinaryInPath('rtk', options.env ?? getAugmentedEnv());
  if (pathHit) {
    return { source: 'path', binaryPath: pathHit };
  }
  return { source: null, binaryPath: null };
}

export async function detectRtkStatus(options: RtkDetectOptions = {}): Promise<RtkStatus> {
  const platform = options.platform ?? process.platform;
  const homeDir = resolveHomeDir(options.homeDir, options.env);
  const runFn = options.runFn ?? defaultRunFn;
  const found = await resolveRtkBinary({ platform, env: options.env });

  let version: string | null = null;
  if (found.binaryPath) {
    try {
      const { stdout, stderr } = await runFn(found.binaryPath, ['--version'], { timeout: 5_000 });
      version = parseVersionOutput(stdout || stderr) || null;
    } catch {
      version = null;
    }
  }

  const [claude, codex] = await Promise.all([
    detectClaudeHook(homeDir),
    detectCodexHook(homeDir, options.env),
  ]);

  return {
    installed: Boolean(found.binaryPath),
    source: found.source,
    binaryPath: found.binaryPath,
    version,
    license: RTK_LICENSE,
    hooks: {
      claude,
      codex,
      antigravity: {
        supported: false,
        enabled: false,
        detail: ANTIGRAVITY_UNSUPPORTED_DETAIL,
      },
    },
  };
}

export async function configureRtkHook(
  provider: RtkHookProvider,
  options: RtkHookOptions = {}
): Promise<RtkHookStatus> {
  const platform = options.platform ?? process.platform;
  const homeDir = resolveHomeDir(options.homeDir, options.env);

  if (provider === 'antigravity') {
    return {
      supported: false,
      enabled: false,
      detail: ANTIGRAVITY_UNSUPPORTED_DETAIL,
    };
  }

  const resolved = options.binaryPath
    ? options.binaryPath
    : (await resolveRtkBinary({ platform, env: options.env })).binaryPath;
  if (!resolved) {
    throw new Error('rtk-oss is not installed. Install rtk-oss before enabling hooks.');
  }

  if (provider === 'claude') {
    const scriptPath = getClaudeHookScriptPath();
    await fs.mkdir(path.dirname(scriptPath), { recursive: true });
    await fs.writeFile(scriptPath, buildClaudeHookScriptSource(resolved), 'utf8');

    const command = buildClaudeHookCommand(scriptPath);
    const settingsPath = getClaudeSettingsPath(homeDir);
    const settings = await readJsonObject(settingsPath);
    const hooks =
      settings.hooks && typeof settings.hooks === 'object' && !Array.isArray(settings.hooks)
        ? { ...(settings.hooks as Record<string, unknown>) }
        : {};
    const preToolUse = Array.isArray(hooks.PreToolUse)
      ? ([...hooks.PreToolUse] as ClaudeHookMatcherGroup[])
      : [];

    let updated = false;
    const nextPreToolUse = preToolUse.map((group) => {
      if (!group || typeof group !== 'object' || !Array.isArray(group.hooks)) return group;
      const idx = group.hooks.findIndex(isManagedClaudeHook);
      if (idx === -1) return group;
      updated = true;
      const nextHooks = [...group.hooks];
      nextHooks[idx] = { ...nextHooks[idx], type: 'command', command };
      return { ...group, hooks: nextHooks };
    });

    if (!updated) {
      nextPreToolUse.push({
        matcher: 'Bash',
        hooks: [{ type: 'command', command }],
      });
    }

    hooks.PreToolUse = nextPreToolUse;
    settings.hooks = hooks;
    await writeJsonObject(settingsPath, settings);

    return {
      supported: true,
      enabled: true,
      detail: `Managed PreToolUse Bash hook enabled in ${settingsPath}.`,
    };
  }

  // Codex: fenced managed block in AGENTS.md so config.toml is never clobbered.
  const agentsPath = getCodexAgentsPath(homeDir, options.env);
  await fs.mkdir(path.dirname(agentsPath), { recursive: true });
  let existing = '';
  try {
    existing = await fs.readFile(agentsPath, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  const stripped = stripCodexHookBlock(existing).trimEnd();
  const block = buildCodexHookBlock(resolved);
  const nextContent = stripped ? `${stripped}\n\n${block}\n` : `${block}\n`;
  await fs.writeFile(agentsPath, nextContent, 'utf8');

  return {
    supported: true,
    enabled: true,
    detail: `Managed rtk-oss instruction block enabled in ${agentsPath}.`,
  };
}

export async function removeRtkHook(
  provider: RtkHookProvider,
  options: RtkHookOptions = {}
): Promise<RtkHookStatus> {
  const homeDir = resolveHomeDir(options.homeDir, options.env);

  if (provider === 'antigravity') {
    return {
      supported: false,
      enabled: false,
      detail: ANTIGRAVITY_UNSUPPORTED_DETAIL,
    };
  }

  if (provider === 'claude') {
    const settingsPath = getClaudeSettingsPath(homeDir);
    const settings = await readJsonObject(settingsPath);
    if (Object.keys(settings).length > 0 && settings.hooks && typeof settings.hooks === 'object' && !Array.isArray(settings.hooks)) {
      const hooks = { ...(settings.hooks as Record<string, unknown>) };
      if (Array.isArray(hooks.PreToolUse)) {
        const nextPreToolUse = (hooks.PreToolUse as ClaudeHookMatcherGroup[])
          .map((group) => {
            if (!group || typeof group !== 'object' || !Array.isArray(group.hooks)) return group;
            const filtered = group.hooks.filter((entry) => !isManagedClaudeHook(entry));
            if (filtered.length === 0) return null;
            return { ...group, hooks: filtered };
          })
          .filter((group): group is ClaudeHookMatcherGroup => group !== null);

        if (nextPreToolUse.length > 0) {
          hooks.PreToolUse = nextPreToolUse;
        } else {
          delete hooks.PreToolUse;
        }

        if (Object.keys(hooks).length > 0) {
          settings.hooks = hooks;
        } else {
          delete settings.hooks;
        }
        await writeJsonObject(settingsPath, settings);
      }
    }

    await fs.rm(getClaudeHookScriptPath(), { force: true }).catch(() => {});
    return {
      supported: true,
      enabled: false,
      detail: `Removed managed hook from ${settingsPath}.`,
    };
  }

  const agentsPath = getCodexAgentsPath(homeDir, options.env);
  try {
    const existing = await fs.readFile(agentsPath, 'utf8');
    const next = stripCodexHookBlock(existing);
    if (next !== existing) {
      if (!next.trim()) {
        await fs.rm(agentsPath, { force: true });
      } else {
        await fs.writeFile(agentsPath, next, 'utf8');
      }
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }

  return {
    supported: true,
    enabled: false,
    detail: `Removed managed rtk-oss instruction block from ${agentsPath}.`,
  };
}
