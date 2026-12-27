import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { findBinaryInPath, getAugmentedEnv } from '../config/env.js';
import { downloadToFile, requireSha256 } from '../native/download.js';
import type { GitHubCliSetupResult, GitHubCliSetupStep, GitHubUser } from '../types/index.js';

const execFileAsync = promisify(execFile);

const GH_RELEASES_API = 'https://api.github.com/repos/cli/cli/releases/latest';

export interface SetupGitHubCliOptions {
  /** Token already stored by AgenticDeck (PAT / device flow / imported gh login). */
  token?: string | null;
  /** `token` expires within hours and AgenticDeck renews it. */
  tokenRenews?: boolean;
  /** Signed-in GitHub user, used to fill in a missing git identity. */
  user?: GitHubUser | null;
  homeDir?: string;
  platform?: NodeJS.Platform;
  arch?: string;
  /** Test hook: never download/install gh. */
  skipInstall?: boolean;
  /** Test hook: use this gh path instead of searching. */
  ghPathOverride?: string;
}

function errMsg(err: unknown): string {
  if (err && typeof err === 'object' && 'stderr' in err) {
    const stderr = String((err as { stderr?: unknown }).stderr ?? '').trim();
    if (stderr) return stderr;
  }
  return err instanceof Error ? err.message : String(err);
}

/**
 * Finds the GitHub CLI binary on PATH (augmented for GUI launches) or in the
 * usual install locations (MSI, winget, Homebrew, our own portable install).
 */
export async function findGhBinary(options?: {
  homeDir?: string;
  platform?: NodeJS.Platform;
}): Promise<string | null> {
  const home = options?.homeDir ?? os.homedir();
  const platform = options?.platform ?? process.platform;
  const fromPath = findBinaryInPath('gh', getAugmentedEnv());
  if (fromPath) return fromPath;

  const localAppData = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  const candidates =
    platform === 'win32'
      ? [
          path.join(home, '.local', 'bin', 'gh.exe'),
          path.join(process.env.ProgramFiles || 'C:\\Program Files', 'GitHub CLI', 'gh.exe'),
          path.join(localAppData, 'Programs', 'GitHub CLI', 'gh.exe'),
          path.join(localAppData, 'Microsoft', 'WinGet', 'Links', 'gh.exe'),
        ]
      : [
          path.join(home, '.local', 'bin', 'gh'),
          '/opt/homebrew/bin/gh',
          '/usr/local/bin/gh',
          '/home/linuxbrew/.linuxbrew/bin/gh',
          '/usr/bin/gh',
        ];
  for (const candidate of candidates) {
    try {
      if ((await fs.stat(candidate)).isFile()) return candidate;
    } catch {
      // Keep checking
    }
  }
  return null;
}

function releaseAssetPattern(platform: NodeJS.Platform, arch: string): RegExp | null {
  const cpu = arch === 'arm64' ? 'arm64' : arch === 'x64' ? 'amd64' : null;
  if (!cpu) return null;
  if (platform === 'win32') return new RegExp(`^gh_[\\d.]+_windows_${cpu}\\.zip$`);
  if (platform === 'linux') return new RegExp(`^gh_[\\d.]+_linux_${cpu}\\.tar\\.gz$`);
  if (platform === 'darwin') return /^gh_[\d.]+_macOS_(universal|amd64|arm64)\.zip$/;
  return null;
}

async function findFileRecursive(dir: string, name: string): Promise<string | null> {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isFile() && entry.name === name) return full;
    if (entry.isDirectory()) {
      const nested = await findFileRecursive(full, name);
      if (nested) return nested;
    }
  }
  return null;
}

/**
 * Installs the official portable GitHub CLI build into `~/.local/bin` — no admin
 * rights, UAC prompt, package manager or writable root filesystem needed
 * (works on Steam Deck's read-only rootfs too). `~/.local/bin` is already part
 * of the augmented PATH used for every child process AgenticDeck spawns.
 */
async function installGhPortable(home: string, platform: NodeJS.Platform, arch: string): Promise<string> {
  const pattern = releaseAssetPattern(platform, arch);
  if (!pattern) throw new Error(`No prebuilt GitHub CLI for ${platform}/${arch}.`);

  const res = await fetch(GH_RELEASES_API, {
    headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'local_code' },
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`Could not query GitHub CLI releases (${res.status}).`);
  const release = (await res.json()) as {
    tag_name?: string;
    assets?: Array<{ name: string; browser_download_url: string; digest?: string | null }>;
  };
  const asset = release.assets?.find((a) => pattern.test(a.name));
  if (!asset) throw new Error(`No matching GitHub CLI download in release ${release.tag_name ?? ''}.`);

  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'local_code-gh-'));
  try {
    const archive = path.join(tmp, asset.name);
    await downloadToFile(asset.browser_download_url, archive, {
      sha256: requireSha256(asset.digest, asset.name),
      signal: AbortSignal.timeout(180_000),
    });
    const extractDir = path.join(tmp, 'x');
    await fs.mkdir(extractDir);
    if (platform === 'darwin' && asset.name.endsWith('.zip')) {
      await execFileAsync('unzip', ['-q', archive, '-d', extractDir], { timeout: 60_000 });
    } else if (platform === 'win32') {
      // Pin Windows' own bsdtar: a GNU tar from Git for Windows on PATH parses "C:\..." as a remote host.
      const sysTar = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
      try {
        await execFileAsync(sysTar, ['-xf', archive, '-C', extractDir], { timeout: 60_000, windowsHide: true });
      } catch {
        await execFileAsync(
          'powershell',
          [
            '-NoProfile',
            '-Command',
            `Expand-Archive -LiteralPath '${archive.replace(/'/g, "''")}' -DestinationPath '${extractDir.replace(/'/g, "''")}' -Force`,
          ],
          { timeout: 120_000, windowsHide: true }
        );
      }
    } else {
      await execFileAsync('tar', ['-xf', archive, '-C', extractDir], {
        timeout: 60_000,
        windowsHide: true,
      });
    }

    const binName = platform === 'win32' ? 'gh.exe' : 'gh';
    const extracted = await findFileRecursive(extractDir, binName);
    if (!extracted) throw new Error(`${binName} not found inside ${asset.name}.`);

    const binDir = path.join(home, '.local', 'bin');
    await fs.mkdir(binDir, { recursive: true });
    const target = path.join(binDir, binName);
    await fs.copyFile(extracted, target);
    if (platform !== 'win32') await fs.chmod(target, 0o755);
    return target;
  } finally {
    await fs.rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
}

/** Runs gh with stdin input (used for `auth login --with-token` so the token never hits argv). */
function runWithStdin(bin: string, args: string[], input: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { env: getAugmentedEnv(), windowsHide: true });
    let stderr = '';
    child.stderr.on('data', (d) => (stderr += String(d)));
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error('Timed out.'));
    }, 30_000);
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(stderr.trim() || `exited with code ${code}`));
    });
    child.stdin.end(input);
  });
}

const ghReads = new Map<string, Promise<string | null>>();

/**
 * gh's current token for github.com, or null when gh is missing or signed out. gh renews an
 * expiring login while answering, and killing it mid-renewal can lose that login: so a slow gh
 * is left running (shared by later calls) and only the wait is limited.
 */
export async function readGhToken(ghPath?: string, waitMs = 20_000): Promise<string | null> {
  const gh = ghPath ?? (await findGhBinary());
  if (!gh) return null;
  let read = ghReads.get(gh);
  if (!read) {
    read = new Promise<string | null>((resolve) => {
      execFile(
        gh,
        ['auth', 'token', '--hostname', 'github.com'],
        { env: getAugmentedEnv(), windowsHide: true },
        (err, stdout) => {
          const token = err ? '' : stdout.trim();
          resolve(token.length > 10 ? token : null);
        }
      );
    }).finally(() => ghReads.delete(gh));
    ghReads.set(gh, read);
  }
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), waitMs);
  });
  return Promise.race([read, timeout]).finally(() => clearTimeout(timer));
}

/** Signs gh in with a token (it replaces gh's active login for github.com). */
export async function pushTokenToGh(token: string, ghPath?: string): Promise<void> {
  const gh = ghPath ?? (await findGhBinary());
  if (!gh) return;
  await runWithStdin(gh, ['auth', 'login', '--hostname', 'github.com', '--git-protocol', 'https', '--with-token'], token);
}

async function ghLoginWorks(gh: string): Promise<boolean> {
  try {
    await execFileAsync(gh, ['api', '--hostname', 'github.com', 'user', '--silent'], {
      env: getAugmentedEnv(),
      timeout: 15_000,
      windowsHide: true,
    });
    return true;
  } catch {
    return false;
  }
}

async function gitConfigGet(key: string): Promise<string> {
  try {
    const { stdout } = await execFileAsync('git', ['config', '--global', '--get', key], {
      env: getAugmentedEnv(),
      timeout: 5_000,
      windowsHide: true,
    });
    return stdout.trim();
  } catch {
    return '';
  }
}

/**
 * One-click GitHub setup, mirroring the Blender MCP auto-installer:
 * 1) Ensures the GitHub CLI (`gh`) is installed (portable download if missing)
 * 2) Logs `gh` in with the token AgenticDeck already holds (or reports gh's own login for import)
 * 3) Runs `gh auth setup-git` so plain `git push/pull` (used by Claude Code & Antigravity) authenticates
 * 4) Fills in a missing global git identity from the GitHub account (noreply email)
 */
export async function setupGitHubCli(
  options: SetupGitHubCliOptions = {}
): Promise<GitHubCliSetupResult> {
  const home = options.homeDir ?? os.homedir();
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const env = getAugmentedEnv();
  const steps: GitHubCliSetupStep[] = [];
  let importedToken: string | null = null;

  // Step 1: GitHub CLI binary
  let gh = options.ghPathOverride ?? (await findGhBinary({ homeDir: home, platform }));
  if (gh) {
    steps.push({ id: 'gh', label: 'GitHub CLI (gh)', status: 'ok', detail: `Found at ${gh}` });
  } else if (options.skipInstall) {
    steps.push({ id: 'gh', label: 'GitHub CLI (gh)', status: 'error', detail: 'gh not found.' });
  } else {
    try {
      gh = await installGhPortable(home, platform, arch);
      steps.push({
        id: 'gh',
        label: 'Installed GitHub CLI (gh)',
        status: 'ok',
        detail: `Installed automatically to ${gh}`,
      });
    } catch (err) {
      steps.push({
        id: 'gh',
        label: 'Install GitHub CLI (gh)',
        status: 'error',
        detail: `Automatic install failed: ${errMsg(err)} — install manually from https://cli.github.com`,
      });
    }
  }

  if (!gh) {
    return { ok: false, ghPath: null, importedToken: null, steps };
  }

  // Step 2: Authenticate gh
  const existingGhToken = await readGhToken(gh);
  let authed = false;
  if (options.token) {
    if (existingGhToken === options.token) {
      authed = true;
      steps.push({ id: 'auth', label: 'gh signed in', status: 'ok', detail: 'gh already uses your AgenticDeck GitHub login.' });
    } else if (options.tokenRenews && existingGhToken && (await ghLoginWorks(gh))) {
      // gh renews its own login; replacing it with a token that expires in hours would be worse
      authed = true;
      steps.push({ id: 'auth', label: 'gh signed in', status: 'ok', detail: "Kept gh's own login." });
    } else {
      try {
        await pushTokenToGh(options.token, gh);
        authed = true;
        steps.push({
          id: 'auth',
          label: 'Signed gh in',
          status: 'ok',
          detail: `gh now uses your AgenticDeck GitHub login${options.user ? ` (@${options.user.login})` : ''}.`,
        });
      } catch (err) {
        if (existingGhToken) {
          authed = true;
          steps.push({
            id: 'auth',
            label: 'gh signed in (own login)',
            status: 'warn',
            detail: `Kept gh's existing login; could not switch it to the AgenticDeck token: ${errMsg(err)}`,
          });
        } else {
          steps.push({
            id: 'auth',
            label: 'Sign gh in',
            status: 'error',
            detail: `gh rejected the token: ${errMsg(err)}. Personal access tokens need the "repo", "read:org" and "workflow" scopes — create a new one with the link below and reconnect.`,
          });
        }
      }
    }
  } else if (existingGhToken) {
    authed = true;
    importedToken = existingGhToken;
    steps.push({ id: 'auth', label: 'gh signed in', status: 'ok', detail: 'Imported your existing gh login into AgenticDeck.' });
  } else {
    steps.push({
      id: 'auth',
      label: 'Sign in to GitHub',
      status: 'warn',
      detail: 'gh is installed but not signed in. Connect GitHub below (token or browser sign-in); setup finishes automatically afterwards.',
    });
  }

  // Step 3: git credential helper
  if (authed) {
    try {
      await execFileAsync(gh, ['auth', 'setup-git', '--hostname', 'github.com'], {
        env,
        timeout: 15_000,
        windowsHide: true,
      });
      steps.push({
        id: 'git',
        label: 'Configured git credentials',
        status: 'ok',
        detail: 'git push/pull to github.com now authenticate through gh (used by Claude Code & Antigravity too).',
      });
    } catch (err) {
      steps.push({ id: 'git', label: 'Configure git credentials', status: 'warn', detail: errMsg(err) });
    }
  }

  // Step 4: git identity (only fills in what is missing; never overwrites)
  if (options.user) {
    const changed: string[] = [];
    try {
      if (!(await gitConfigGet('user.name'))) {
        const name = options.user.name || options.user.login;
        await execFileAsync('git', ['config', '--global', 'user.name', name], { env, windowsHide: true });
        changed.push(`user.name = ${name}`);
      }
      if (!(await gitConfigGet('user.email'))) {
        const email = options.user.id
          ? `${options.user.id}+${options.user.login}@users.noreply.github.com`
          : `${options.user.login}@users.noreply.github.com`;
        await execFileAsync('git', ['config', '--global', 'user.email', email], { env, windowsHide: true });
        changed.push(`user.email = ${email}`);
      }
      steps.push({
        id: 'identity',
        label: 'git commit identity',
        status: 'ok',
        detail: changed.length ? `Set ${changed.join(', ')}` : 'Already configured.',
      });
    } catch (err) {
      steps.push({ id: 'identity', label: 'git commit identity', status: 'warn', detail: errMsg(err) });
    }
  }

  return {
    ok: steps.every((s) => s.status === 'ok'),
    ghPath: gh,
    importedToken,
    steps,
  };
}
