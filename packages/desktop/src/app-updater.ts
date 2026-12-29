import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import {
  downloadToFile,
  parseSha256,
  type AppUpdateProgress,
  type AppUpdateRelease,
  type AppUpdateState,
} from '@local-code/core';
import type { RunningTurn } from '@local-code/daemon';
import { stagingPathFor } from './app-update-apply';

export const GITHUB_REPO = 'agenticdeck/agenticdeck';
export const LATEST_RELEASE_API = `https://api.github.com/repos/${GITHUB_REPO}/releases/latest`;
export const RELEASES_PAGE_URL = `https://github.com/${GITHUB_REPO}/releases`;
export const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000; // 6 hours
export const INITIAL_CHECK_DELAY_MS = 15_000;

export interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: string | null;
}

/** Parses a `vX.Y.Z[-pre][+build]` version string. Returns null for non-semver tags. */
export function parseSemver(raw: string): ParsedSemver | null {
  const trimmed = raw.trim().replace(/^v/i, '');
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(trimmed);
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ?? null,
  };
}

/** Returns true strictly when `candidate` is a newer semver version than `current`. */
export function isNewerVersion(candidate: string, current: string): boolean {
  const a = parseSemver(candidate);
  const b = parseSemver(current);
  if (!a || !b) return false;
  if (a.major !== b.major) return a.major > b.major;
  if (a.minor !== b.minor) return a.minor > b.minor;
  if (a.patch !== b.patch) return a.patch > b.patch;
  // A stable release beats a prerelease of the same version
  if (!a.prerelease && b.prerelease) return true;
  if (a.prerelease && !b.prerelease) return false;
  if (a.prerelease && b.prerelease) return a.prerelease > b.prerelease;
  return false;
}

/** Official release asset filename for this OS and CPU architecture. */
export function platformAssetName(platform: NodeJS.Platform, arch: string): string | null {
  if (arch !== 'x64') return null;
  if (platform === 'win32') return 'AgenticDeck-win-x64.exe';
  if (platform === 'linux') return 'AgenticDeck-x86_64.AppImage';
  return null;
}

/** Allows only official HTTPS GitHub release URLs for this repository. */
export function isAllowedReleaseUrl(rawUrl: string): boolean {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:') return false;
  const host = url.hostname.toLowerCase();
  if (host === 'github.com') {
    return url.pathname.toLowerCase().startsWith(`/${GITHUB_REPO}/`);
  }
  return (
    host === 'objects.githubusercontent.com' ||
    host === 'release-assets.githubusercontent.com' ||
    host === 'github-releases.githubusercontent.com'
  );
}

/** Extracts the expected lowercase 64-hex SHA-256 for `filename` from `SHA256SUMS.txt`. */
export function parseSha256Sums(content: string, filename: string): string | null {
  const target = filename.trim();
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const match = /^([0-9a-f]{64})\s+\*?(.+)$/i.exec(line);
    if (!match) continue;
    const entryName = match[2]!.trim().replace(/^\.\//, '');
    if (entryName === target) return match[1]!.toLowerCase();
  }
  return null;
}

/** Trims the GitHub release body down to the user-facing "What's changed" highlights. */
export function extractWhatsChanged(body: string): string {
  let text = body.replace(/\r\n/g, '\n').trim();
  if (!text) return '';
  text = text.replace(/^##\s+What['’]s changed\s*\n+/i, '');
  const cutPatterns = [
    /\n+##\s+Downloads\b/i,
    /\n+##\s+Portable storage\b/i,
    /\n+##\s+VirusTotal\b/i,
    /\n+Portable \*\*native desktop GUI\*\* builds for \*\*AgenticDeck/i,
  ];
  for (const re of cutPatterns) {
    const idx = text.search(re);
    if (idx !== -1) {
      text = text.slice(0, idx);
    }
  }
  text = text.trim();
  if (text.length > 4000) {
    text = `${text.slice(0, 3997).trimEnd()}...`;
  }
  return text;
}

export interface SelfUpdateCapability {
  canSelfUpdate: boolean;
  targetPath: string | null;
  assetName: string | null;
  reason?: string;
}

/**
 * Checks whether the current process is a packaged portable `.exe` or `.AppImage`
 * living in a writable folder so it can safely replace itself in place.
 */
export function detectSelfUpdateCapability(opts: {
  platform?: NodeJS.Platform;
  arch?: string;
  env?: NodeJS.ProcessEnv;
  probeWritable?: (dir: string) => boolean;
  fileExists?: (filePath: string) => boolean;
} = {}): SelfUpdateCapability {
  const platform = opts.platform ?? process.platform;
  const arch = opts.arch ?? process.arch;
  const env = opts.env ?? process.env;
  const assetName = platformAssetName(platform, arch);

  if (!assetName) {
    return {
      canSelfUpdate: false,
      targetPath: null,
      assetName: null,
      reason: `Prebuilt updates are only published for Windows (x64) and Linux (x64), not ${platform}/${arch}.`,
    };
  }

  let targetPath: string | null = null;
  if (platform === 'win32') {
    targetPath = env.PORTABLE_EXECUTABLE_FILE?.trim() || null;
  } else if (platform === 'linux') {
    targetPath = env.APPIMAGE?.trim() || null;
  }

  if (!targetPath) {
    return {
      canSelfUpdate: false,
      targetPath: null,
      assetName,
      reason:
        platform === 'win32'
          ? 'In-place updates only run from the packaged portable .exe (unavailable in development mode).'
          : 'In-place updates only run from the packaged AppImage (unavailable in development mode).',
    };
  }

  const exists = opts.fileExists ?? ((p: string) => fs.existsSync(p));
  if (!exists(targetPath)) {
    return {
      canSelfUpdate: false,
      targetPath: null,
      assetName,
      reason: 'The running executable file could not be found at its launch path.',
    };
  }

  const dir = path.dirname(targetPath);
  const isWritable =
    opts.probeWritable ??
    ((d: string) => {
      const probe = path.join(d, `.AgenticDeck-write-test-${process.pid}-${Date.now()}`);
      try {
        fs.writeFileSync(probe, '');
        fs.rmSync(probe, { force: true });
        return true;
      } catch {
        return false;
      }
    });

  if (!isWritable(dir)) {
    return {
      canSelfUpdate: false,
      targetPath,
      assetName,
      reason: `Cannot replace the executable because "${dir}" is not writable. Download the new build from GitHub instead.`,
    };
  }

  return { canSelfUpdate: true, targetPath, assetName };
}

interface GitHubReleaseAsset {
  name?: string;
  browser_download_url?: string;
  size?: number;
  digest?: string | null;
}

interface GitHubReleasePayload {
  tag_name?: string;
  html_url?: string;
  body?: string;
  published_at?: string;
  draft?: boolean;
  prerelease?: boolean;
  assets?: GitHubReleaseAsset[];
}

interface ResolvedReleaseMeta {
  release: AppUpdateRelease;
  assetUrl: string | null;
  assetDigest: string | null;
  checksumsUrl: string | null;
}

export interface AppUpdaterOptions {
  currentVersion: string;
  platform?: NodeJS.Platform;
  arch?: string;
  env?: NodeJS.ProcessEnv;
  apiUrl?: string;
  checkIntervalMs?: number;
  initialDelayMs?: number;
  isEnabled: () => boolean;
  getSkippedVersion: () => string | null;
  setSkippedVersion: (version: string | null) => void;
  getRunningTurns: () => RunningTurn[];
  confirmRestart: (turns: RunningTurn[]) => Promise<boolean>;
  applyAndRestart: (args: { targetPath: string; stagedPath: string }) => Promise<void>;
  capability?: SelfUpdateCapability;
  fetchImpl?: typeof fetch;
  downloadImpl?: typeof downloadToFile;
  now?: () => number;
}

export class AppUpdater {
  private readonly opts: AppUpdaterOptions;
  private readonly platform: NodeJS.Platform;
  private readonly arch: string;
  private readonly apiUrl: string;
  private readonly checkIntervalMs: number;
  private readonly initialDelayMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly downloadImpl: typeof downloadToFile;
  private readonly now: () => number;
  private readonly capability: SelfUpdateCapability;

  private listeners = new Set<(state: AppUpdateState) => void>();
  private initialTimer: ReturnType<typeof setTimeout> | null = null;
  private intervalTimer: ReturnType<typeof setInterval> | null = null;
  private started = false;

  private etag: string | null = null;
  private lastReleaseMeta: ResolvedReleaseMeta | null = null;
  private downloadAbort: AbortController | null = null;
  private checkInFlight: Promise<AppUpdateState> | null = null;

  private phase: AppUpdateState['phase'] = 'idle';
  private checkedAt: number | null = null;
  private available: AppUpdateRelease | null = null;
  private progress: AppUpdateProgress | null = null;
  private error: string | null = null;
  private dismissedForSession = false;

  constructor(opts: AppUpdaterOptions) {
    this.opts = opts;
    this.platform = opts.platform ?? process.platform;
    this.arch = opts.arch ?? process.arch;
    this.apiUrl = opts.apiUrl ?? LATEST_RELEASE_API;
    this.checkIntervalMs = opts.checkIntervalMs ?? CHECK_INTERVAL_MS;
    this.initialDelayMs = opts.initialDelayMs ?? INITIAL_CHECK_DELAY_MS;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.downloadImpl = opts.downloadImpl ?? downloadToFile;
    this.now = opts.now ?? (() => Date.now());
    this.capability =
      opts.capability ??
      detectSelfUpdateCapability({
        platform: this.platform,
        arch: this.arch,
        env: opts.env,
      });
  }

  getState(): AppUpdateState {
    const skippedVersion = this.opts.getSkippedVersion();
    const notify =
      this.phase === 'available' &&
      this.available !== null &&
      this.available.version !== skippedVersion &&
      !this.dismissedForSession;

    return {
      currentVersion: this.opts.currentVersion,
      phase: this.phase,
      checkedAt: this.checkedAt,
      available: this.available,
      canSelfUpdate:
        this.capability.canSelfUpdate && (!this.available || Boolean(this.lastReleaseMeta?.assetUrl)),
      selfUpdateReason: !this.capability.canSelfUpdate
        ? this.capability.reason
        : this.available && !this.lastReleaseMeta?.assetUrl
          ? `This release does not include ${this.capability.assetName ?? 'a build for this OS'}.`
          : undefined,
      progress: this.progress,
      error: this.error,
      skippedVersion,
      dismissedForSession: this.dismissedForSession,
      notify,
    };
  }

  subscribe(listener: (state: AppUpdateState) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(): void {
    const snap = this.getState();
    for (const fn of this.listeners) {
      try {
        fn(snap);
      } catch {
        // Ignore listener errors
      }
    }
  }

  start(): void {
    this.started = true;
    this.scheduleTimers();
  }

  stop(): void {
    this.started = false;
    this.clearTimers();
    this.downloadAbort?.abort();
    this.downloadAbort = null;
  }

  settingsChanged(): void {
    if (!this.started) return;
    this.scheduleTimers();
  }

  private clearTimers(): void {
    if (this.initialTimer) {
      clearTimeout(this.initialTimer);
      this.initialTimer = null;
    }
    if (this.intervalTimer) {
      clearInterval(this.intervalTimer);
      this.intervalTimer = null;
    }
  }

  private scheduleTimers(): void {
    this.clearTimers();
    if (!this.opts.isEnabled()) return;

    if (this.checkedAt === null) {
      this.initialTimer = setTimeout(() => {
        this.initialTimer = null;
        if (this.started && this.opts.isEnabled()) {
          void this.checkForUpdates({ manual: false });
        }
      }, this.initialDelayMs);
      this.initialTimer.unref?.();
    }

    this.intervalTimer = setInterval(() => {
      if (this.started && this.opts.isEnabled()) {
        void this.checkForUpdates({ manual: false });
      }
    }, this.checkIntervalMs);
    this.intervalTimer.unref?.();
  }

  async checkForUpdates(opts: { manual?: boolean } = {}): Promise<AppUpdateState> {
    if (this.phase === 'downloading' || this.phase === 'verifying' || this.phase === 'installing') {
      return this.getState();
    }
    if (this.checkInFlight) return this.checkInFlight;

    const run = this.doCheck(Boolean(opts.manual)).finally(() => {
      this.checkInFlight = null;
    });
    this.checkInFlight = run;
    return run;
  }

  private async doCheck(manual: boolean): Promise<AppUpdateState> {
    const prevPhase = this.phase;
    this.phase = 'checking';
    this.error = null;
    if (manual) this.dismissedForSession = false;
    this.emit();

    try {
      const headers: Record<string, string> = {
        Accept: 'application/vnd.github+json',
        'User-Agent': `AgenticDeck/${this.opts.currentVersion}`,
      };
      if (this.etag) headers['If-None-Match'] = this.etag;

      const res = await this.fetchImpl(this.apiUrl, { headers });
      this.checkedAt = this.now();

      if (res.status === 304) {
        if (this.available && isNewerVersion(this.available.version, this.opts.currentVersion)) {
          this.phase = 'available';
        } else {
          this.phase = 'up-to-date';
        }
        this.emit();
        return this.getState();
      }

      if (res.status === 404) {
        // Repo has no published releases yet
        this.available = null;
        this.lastReleaseMeta = null;
        this.phase = 'up-to-date';
        this.emit();
        return this.getState();
      }

      if (!res.ok) {
        const rateLimitRemaining = res.headers.get('x-ratelimit-remaining');
        if (res.status === 403 && rateLimitRemaining === '0') {
          throw new Error('GitHub rate limit reached. Try checking again in a few minutes.');
        }
        throw new Error(`Could not check for updates (HTTP ${res.status}).`);
      }

      const nextEtag = res.headers.get('etag');
      if (nextEtag) this.etag = nextEtag;

      const payload = (await res.json()) as GitHubReleasePayload;
      if (payload.draft || payload.prerelease || !payload.tag_name) {
        this.available = null;
        this.lastReleaseMeta = null;
        this.phase = 'up-to-date';
        this.emit();
        return this.getState();
      }

      const parsed = parseSemver(payload.tag_name);
      if (!parsed) {
        this.available = null;
        this.lastReleaseMeta = null;
        this.phase = 'up-to-date';
        this.emit();
        return this.getState();
      }

      const cleanVersion = `${parsed.major}.${parsed.minor}.${parsed.patch}${parsed.prerelease ? `-${parsed.prerelease}` : ''}`;
      if (!isNewerVersion(cleanVersion, this.opts.currentVersion)) {
        this.available = null;
        this.lastReleaseMeta = null;
        this.phase = 'up-to-date';
        this.emit();
        return this.getState();
      }

      const assets = Array.isArray(payload.assets) ? payload.assets : [];
      const wantedName = this.capability.assetName;
      const binaryAsset = wantedName ? assets.find((a) => a.name === wantedName) : undefined;
      const checksumsAsset = assets.find((a) => a.name === 'SHA256SUMS.txt');

      const releaseUrl =
        payload.html_url && isAllowedReleaseUrl(payload.html_url)
          ? payload.html_url
          : `${RELEASES_PAGE_URL}/tag/${encodeURIComponent(payload.tag_name)}`;

      const assetUrl =
        binaryAsset?.browser_download_url && isAllowedReleaseUrl(binaryAsset.browser_download_url)
          ? binaryAsset.browser_download_url
          : null;
      const checksumsUrl =
        checksumsAsset?.browser_download_url && isAllowedReleaseUrl(checksumsAsset.browser_download_url)
          ? checksumsAsset.browser_download_url
          : null;

      const release: AppUpdateRelease = {
        version: cleanVersion,
        tagName: payload.tag_name,
        releaseUrl,
        notes: extractWhatsChanged(payload.body ?? ''),
        publishedAt: payload.published_at ?? null,
        assetName: binaryAsset?.name ?? wantedName,
        assetSize: typeof binaryAsset?.size === 'number' ? binaryAsset.size : null,
      };

      this.available = release;
      this.lastReleaseMeta = {
        release,
        assetUrl,
        assetDigest: parseSha256(binaryAsset?.digest),
        checksumsUrl,
      };
      this.phase = 'available';
      this.emit();
      return this.getState();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (manual) {
        this.phase = 'error';
        this.error = message;
      } else {
        // Automatic background check failures stay quiet and keep previous state
        this.phase = prevPhase === 'checking' ? 'idle' : prevPhase;
      }
      this.emit();
      return this.getState();
    }
  }

  async installUpdate(): Promise<AppUpdateState> {
    if (this.phase === 'downloading' || this.phase === 'verifying' || this.phase === 'installing') {
      return this.getState();
    }

    const meta = this.lastReleaseMeta;
    if (!meta || !this.available) {
      this.phase = 'error';
      this.error = 'No update is available to install.';
      this.emit();
      return this.getState();
    }
    if (!this.capability.canSelfUpdate || !this.capability.targetPath || !this.capability.assetName) {
      this.phase = 'error';
      this.error = this.capability.reason ?? 'In-place updates are not available in this build.';
      this.emit();
      return this.getState();
    }
    if (!meta.assetUrl) {
      this.phase = 'error';
      this.error = `No download asset found for ${this.capability.assetName} in ${meta.release.tagName}.`;
      this.emit();
      return this.getState();
    }
    if (!meta.checksumsUrl) {
      this.phase = 'error';
      this.error = `No SHA256SUMS.txt file was found in ${meta.release.tagName}, so the update was not downloaded.`;
      this.emit();
      return this.getState();
    }

    const abort = new AbortController();
    this.downloadAbort = abort;
    this.error = null;
    this.progress = { received: 0, total: meta.release.assetSize };
    this.phase = 'downloading';
    this.emit();

    const stagedPath = stagingPathFor(this.capability.targetPath, meta.release.version, this.platform);

    try {
      // 1. Fetch and parse SHA256SUMS.txt first (refuse to install without a verified checksum)
      const sumsRes = await this.fetchImpl(meta.checksumsUrl, {
        headers: { 'User-Agent': `AgenticDeck/${this.opts.currentVersion}` },
        signal: abort.signal,
        redirect: 'follow',
      });
      if (!sumsRes.ok) {
        throw new Error(`Could not download SHA256SUMS.txt (HTTP ${sumsRes.status}).`);
      }
      const sumsText = await sumsRes.text();
      const expectedSha = parseSha256Sums(sumsText, this.capability.assetName);
      if (!expectedSha) {
        throw new Error(`No SHA-256 checksum for ${this.capability.assetName} was found in SHA256SUMS.txt.`);
      }
      if (meta.assetDigest && meta.assetDigest !== expectedSha) {
        throw new Error('The checksum in SHA256SUMS.txt does not match the GitHub release digest. Update aborted.');
      }

      // 2. Stream download to staging file in the same directory with mandatory SHA-256 verification
      await this.downloadImpl(meta.assetUrl, stagedPath, {
        sha256: expectedSha,
        signal: abort.signal,
        headers: { 'User-Agent': `AgenticDeck/${this.opts.currentVersion}` },
        onProgress: (p) => {
          this.progress = { received: p.received, total: p.total ?? meta.release.assetSize };
          this.emit();
        },
      });

      this.downloadAbort = null;
      this.phase = 'verifying';
      this.emit();

      // 3. Confirm before closing if any chats or job chains are running
      const turns = this.opts.getRunningTurns();
      if (turns.length > 0) {
        const proceed = await this.opts.confirmRestart(turns);
        if (!proceed) {
          await fsp.rm(stagedPath, { force: true }).catch(() => {});
          this.phase = 'available';
          this.progress = null;
          this.emit();
          return this.getState();
        }
      }

      // 4. Replace executable and restart
      this.phase = 'installing';
      this.emit();
      await this.opts.applyAndRestart({
        targetPath: this.capability.targetPath,
        stagedPath,
      });
      return this.getState();
    } catch (err) {
      this.downloadAbort = null;
      await fsp.rm(stagedPath, { force: true }).catch(() => {});
      await fsp.rm(`${stagedPath}.part`, { force: true }).catch(() => {});
      this.progress = null;

      if (abort.signal.aborted) {
        this.phase = 'available';
        this.error = null;
      } else {
        this.phase = 'error';
        this.error = err instanceof Error ? err.message : String(err);
      }
      this.emit();
      return this.getState();
    }
  }

  cancelDownload(): AppUpdateState {
    if (this.downloadAbort) {
      this.downloadAbort.abort();
      this.downloadAbort = null;
    }
    return this.getState();
  }

  dismissForSession(): AppUpdateState {
    this.dismissedForSession = true;
    this.emit();
    return this.getState();
  }

  skipVersion(version: string): AppUpdateState {
    const clean = version.trim().replace(/^v/i, '');
    if (clean) {
      this.opts.setSkippedVersion(clean);
    }
    this.emit();
    return this.getState();
  }
}
