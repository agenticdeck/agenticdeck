import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { getLocalCodeHome } from '../config/paths.js';
import {
  RENEW_MARGIN_MS,
  RefreshTokenRejectedError,
  type GitHubLoginHooks,
  type GitHubLoginKind,
  type GitHubRenewal,
} from './github-login.js';
import {
  decryptJson,
  encryptJson,
  parseKey,
  type CredentialPayload,
  type CredentialProtection,
  type SecretProtector,
} from './credential-crypto.js';

interface StoredCredentials {
  githubToken?: string;
  /** Missing in files from older versions: then `githubToken` may be a copy of gh's token. */
  githubLogin?: GitHubLoginKind;
  githubRenewal?: GitHubRenewal;
  /** API key for the generic OpenAI-compatible endpoint (Settings → Local models). */
  openaiCompatibleApiKey?: string;
  /** Chat sync passphrase (the same on every computer; the sync key is derived from it). */
  chatSyncPassphrase?: string;
}

/** What the user can be told about how the saved credentials are protected. */
export interface CredentialProtectionState {
  /** How the file is (or, with nothing saved yet, will be) protected. */
  protection: CredentialProtection;
  keychainAvailable: boolean;
  /** Protected by a keychain this process can't use now: nothing can be read or saved. */
  locked: boolean;
}

export class CredentialsLockedError extends Error {
  constructor(file: string) {
    super(
      `Your saved credentials are protected by the system keychain, which is not available here. Open the AgenticDeck desktop app in your normal desktop session (on a Steam Deck: Desktop Mode, not Gaming Mode), or move ${file} away to start with none.`
    );
    this.name = 'CredentialsLockedError';
  }
}

type LoadResult =
  | { state: 'ok'; creds: StoredCredentials; protection: CredentialProtection }
  | { state: 'missing' }
  /** Needs a keychain that isn't available to this process. */
  | { state: 'locked' }
  /** Damaged, or protected on another computer. */
  | { state: 'unreadable' };

/**
 * GitHub tokens, provider API keys and the chat sync passphrase, encrypted with AES-256-GCM in
 * `credentials.enc.json`. The key is wrapped by the system keychain when the app passes a
 * `protector`; otherwise it is in the 0600 file `.key` in the same folder (see `CredentialProtection`).
 * Files from older versions move to the keychain, with a new key, the first time they are read.
 */
export class CredentialStore {
  private readonly dir: string;
  private readonly credPath: string;
  private readonly keyPath: string;
  private readonly protector: SecretProtector | null;
  private githubHooks: GitHubLoginHooks | null = null;
  private renewing: Promise<string | null> | null = null;
  private writes: Promise<unknown> = Promise.resolve();
  /** The last unwrapped key, so the keychain isn't asked on every read. */
  private unwrapped: { wrappedKey: string; key: Buffer } | null = null;
  private upgraded = false;

  constructor(baseDir?: string, protector?: SecretProtector | null) {
    this.dir = baseDir ?? getLocalCodeHome();
    this.credPath = path.join(this.dir, 'credentials.enc.json');
    this.keyPath = path.join(this.dir, '.key');
    this.protector = protector ?? null;
  }

  private keychainAvailable(): boolean {
    try {
      return this.protector?.isAvailable() ?? false;
    } catch {
      return false;
    }
  }

  private async readKeyFile(): Promise<Buffer | null> {
    const hex = await fs.readFile(this.keyPath, 'utf8').catch((err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') return '';
      throw err;
    });
    return parseKey(hex);
  }

  private async load(): Promise<LoadResult> {
    let raw: string;
    try {
      raw = await fs.readFile(this.credPath, 'utf8');
    } catch (err) {
      // Any other error (e.g. no permission) must not look like "nothing saved" and get overwritten
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { state: 'missing' };
      throw err;
    }
    try {
      const payload = JSON.parse(raw) as CredentialPayload;
      if (payload.keyProtection === 'os-keychain') {
        if (!this.keychainAvailable()) return { state: 'locked' };
        const key = this.unwrap(payload.wrappedKey ?? '');
        return { state: 'ok', creds: decryptJson(payload, key), protection: 'os-keychain' };
      }
      const key = await this.readKeyFile();
      if (!key) return { state: 'unreadable' };
      return {
        state: 'ok',
        creds: decryptJson(payload, key),
        protection: payload.keyProtection === 'portable' ? 'portable' : 'key-file',
      };
    } catch {
      return { state: 'unreadable' };
    }
  }

  private unwrap(wrappedKey: string): Buffer {
    if (this.unwrapped?.wrappedKey === wrappedKey) return this.unwrapped.key;
    const key = parseKey(this.protector!.unprotect(wrappedKey));
    if (!key) throw new Error('The keychain returned an invalid key.');
    this.unwrapped = { wrappedKey, key };
    return key;
  }

  /** The key for a file about to be written, with the fields that say where it is. */
  private async keyForWrite(
    protection: CredentialProtection
  ): Promise<{ key: Buffer; fields: Pick<CredentialPayload, 'keyProtection' | 'wrappedKey'> }> {
    if (protection === 'os-keychain') {
      if (this.unwrapped) {
        return { key: this.unwrapped.key, fields: { keyProtection: protection, wrappedKey: this.unwrapped.wrappedKey } };
      }
      // Always a new key: the old one was readable in `.key` and may be in a backup
      const key = crypto.randomBytes(32);
      const wrappedKey = this.protector!.protect(key.toString('hex'));
      if (!parseKey(this.protector!.unprotect(wrappedKey))?.equals(key)) throw new Error('The keychain check failed.');
      this.unwrapped = { wrappedKey, key };
      return { key, fields: { keyProtection: protection, wrappedKey } };
    }
    let key = await this.readKeyFile();
    if (!key) {
      key = crypto.randomBytes(32);
      await fs.writeFile(this.keyPath, key.toString('hex'), { mode: 0o600 });
    }
    return { key, fields: { keyProtection: protection } };
  }

  private async save(creds: StoredCredentials, protection: CredentialProtection): Promise<void> {
    await fs.mkdir(this.dir, { recursive: true, mode: 0o700 });
    const { key, fields } = await this.keyForWrite(protection);
    const payload: CredentialPayload = { ...fields, ...encryptJson(creds, key) };
    // Write then rename, so a crash or a concurrent read never sees half a file
    const tmp = `${this.credPath}.${process.pid}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(payload, null, 2), { mode: 0o600 });
    await fs.rename(tmp, this.credPath);
    // Only after the new file is in place: until then the old one still needs it
    if (protection === 'os-keychain') await fs.rm(this.keyPath, { force: true });
  }

  /** The keychain when there is one, unless the user chose a portable folder. A failing keychain falls back. */
  private async writeAll(creds: StoredCredentials, current: CredentialProtection | null): Promise<void> {
    if (current !== 'portable' && this.keychainAvailable()) {
      try {
        return await this.save(creds, 'os-keychain');
      } catch (err) {
        // Already in the keychain: going back to a readable key must be the user's choice
        if (current === 'os-keychain') throw err;
        this.unwrapped = null;
      }
    }
    await this.save(creds, current === 'portable' ? 'portable' : 'key-file');
  }

  private async readAll(): Promise<StoredCredentials> {
    const loaded = await this.load().catch(() => null);
    if (loaded?.state !== 'ok') return {};
    if (!this.upgraded && loaded.protection !== 'portable' && this.keychainAvailable()) {
      this.upgraded = true;
      if (loaded.protection === 'key-file') await this.update(() => undefined).catch(() => undefined);
      // Left behind if the app closed right after an upgrade
      else await fs.rm(this.keyPath, { force: true }).catch(() => undefined);
    }
    return loaded.creds;
  }

  /** Keeps files that can't be read here (damaged, or from another computer) instead of overwriting them. */
  private async setAside(): Promise<void> {
    const suffix = `unreadable-${Date.now()}`;
    await fs.rename(this.credPath, `${this.credPath}.${suffix}`);
    await fs.rename(this.keyPath, `${this.keyPath}.${suffix}`).catch(() => undefined);
    this.unwrapped = null;
  }

  private async loadForUpdate(): Promise<{ creds: StoredCredentials; protection: CredentialProtection | null }> {
    const loaded = await this.load();
    if (loaded.state === 'locked') throw new CredentialsLockedError(this.credPath);
    if (loaded.state === 'unreadable') await this.setAside();
    if (loaded.state !== 'ok') return { creds: {}, protection: null };
    return { creds: loaded.creds, protection: loaded.protection };
  }

  async getProtection(): Promise<CredentialProtectionState> {
    const keychainAvailable = this.keychainAvailable();
    await this.readAll();
    const loaded = await this.load();
    if (loaded.state === 'locked') return { protection: 'os-keychain', keychainAvailable, locked: true };
    const next: CredentialProtection = keychainAvailable ? 'os-keychain' : 'key-file';
    return { protection: loaded.state === 'ok' ? loaded.protection : next, keychainAvailable, locked: false };
  }

  /**
   * `portable: true` puts the key back in `.key`, so the data folder can be used on other computers
   * (and by the terminal app); false returns to the keychain.
   */
  async setPortable(portable: boolean): Promise<void> {
    await this.exclusive(async () => {
      const { creds } = await this.loadForUpdate();
      if (portable) {
        await this.save(creds, 'portable');
        this.unwrapped = null;
      } else {
        await this.writeAll(creds, null);
      }
    });
  }

  private exclusive<T>(run: () => Promise<T>): Promise<T> {
    const next = this.writes.then(run);
    this.writes = next.catch(() => undefined);
    return next;
  }

  /** Read, change and write back, one at a time (a background renewal must not undo another change). */
  private update(change: (creds: StoredCredentials) => void): Promise<void> {
    return this.exclusive(async () => {
      const { creds, protection } = await this.loadForUpdate();
      change(creds);
      await this.writeAll(creds, protection);
    });
  }

  /** Throws when nothing can be saved here. Call it before a sign-in, whose result would be lost. */
  async assertUnlocked(): Promise<void> {
    if ((await this.load()).state === 'locked') throw new CredentialsLockedError(this.credPath);
  }

  setGitHubLoginHooks(hooks: GitHubLoginHooks): void {
    this.githubHooks = hooks;
  }

  /**
   * The token to use right now. Ask again for each use instead of keeping it: gh's login and
   * browser sign-ins may expire after hours and are renewed here.
   */
  async getGitHubToken(): Promise<string | null> {
    // Locked: a "disconnected" choice may be in there, so don't fall back to gh's login
    if ((await this.load().catch(() => null))?.state === 'locked') return null;
    const creds = await this.readAll();
    if (creds.githubLogin === 'signed-out') return null;
    if (!creds.githubToken) return (await this.githubHooks?.ghToken()) ?? null;
    if (creds.githubRenewal && this.githubHooks) {
      if (creds.githubRenewal.expiresAt - Date.now() > RENEW_MARGIN_MS) return creds.githubToken;
      this.renewing ??= this.renewGitHubToken().finally(() => {
        this.renewing = null;
      });
      return this.renewing;
    }
    return creds.githubToken;
  }

  private async renewGitHubToken(): Promise<string | null> {
    const hooks = this.githubHooks;
    // Read again: a renewal that just finished already replaced the token the caller saw
    const { githubToken: oldToken, githubRenewal: renewal } = await this.readAll();
    if (!hooks || !oldToken || !renewal) return oldToken ?? null;
    if (renewal.expiresAt - Date.now() > RENEW_MARGIN_MS) return oldToken;
    try {
      const next = await hooks.renew(renewal.clientId, renewal.refreshToken);
      let current = true;
      await this.update((creds) => {
        // Disconnected or signed in again meanwhile: keep that
        current = creds.githubRenewal?.refreshToken === renewal.refreshToken;
        if (!current) return;
        creds.githubToken = next.accessToken;
        creds.githubRenewal = {
          clientId: renewal.clientId,
          refreshToken: next.refreshToken,
          expiresAt: Date.now() + next.expiresIn * 1000,
        };
      });
      if (!current) return (await this.readAll()).githubToken ?? null;
      await hooks.onRenewed?.(oldToken, next.accessToken).catch(() => undefined);
      return next.accessToken;
    } catch (err) {
      if (err instanceof RefreshTokenRejectedError) {
        await this.update((creds) => {
          if (creds.githubRenewal?.refreshToken !== renewal.refreshToken) return;
          delete creds.githubToken;
          delete creds.githubRenewal;
          delete creds.githubLogin;
        });
        const after = await this.readAll();
        if (after.githubLogin === 'signed-out') return null;
        return after.githubToken ?? (await hooks.ghToken());
      }
      // GitHub unreachable: the token may still have a few minutes; the next call tries again
      return renewal.expiresAt > Date.now() ? oldToken : null;
    }
  }

  /** Stores a token the user gave (`renewal` for browser sign-ins whose token expires). */
  async setGitHubToken(token: string, renewal?: GitHubRenewal): Promise<void> {
    await this.update((creds) => {
      creds.githubToken = token;
      creds.githubLogin = 'token';
      if (renewal) creds.githubRenewal = renewal;
      else delete creds.githubRenewal;
    });
  }

  /** Uses gh's login from now on. Without hooks (tests) gh can't be asked again, so `token` is stored. */
  async useGhLogin(token: string): Promise<void> {
    if (!this.githubHooks) return this.setGitHubToken(token);
    await this.update((creds) => {
      delete creds.githubToken;
      delete creds.githubRenewal;
      creds.githubLogin = 'gh';
    });
  }

  async getGitHubLogin(): Promise<{ viaGh: boolean; renews: boolean; legacy: boolean }> {
    const creds = await this.readAll();
    return {
      viaGh: creds.githubLogin !== 'signed-out' && !creds.githubToken && Boolean(this.githubHooks),
      renews: Boolean(creds.githubToken && creds.githubRenewal),
      legacy: Boolean(creds.githubToken && !creds.githubLogin),
    };
  }

  /** Disconnect: remembered, so gh's login isn't picked up again by itself. */
  async clearGitHubToken(): Promise<void> {
    await this.update((creds) => {
      delete creds.githubToken;
      delete creds.githubRenewal;
      creds.githubLogin = 'signed-out';
    });
  }

  async getOpenAICompatibleKey(): Promise<string | null> {
    const creds = await this.readAll();
    return creds.openaiCompatibleApiKey || null;
  }

  async setOpenAICompatibleKey(key: string): Promise<void> {
    await this.update((creds) => {
      creds.openaiCompatibleApiKey = key;
    });
  }

  async clearOpenAICompatibleKey(): Promise<void> {
    await this.update((creds) => {
      delete creds.openaiCompatibleApiKey;
    });
  }

  async getChatSyncPassphrase(): Promise<string | null> {
    const creds = await this.readAll();
    return creds.chatSyncPassphrase || null;
  }

  async setChatSyncPassphrase(passphrase: string): Promise<void> {
    await this.update((creds) => {
      creds.chatSyncPassphrase = passphrase;
    });
  }

  async clearChatSyncPassphrase(): Promise<void> {
    await this.update((creds) => {
      delete creds.chatSyncPassphrase;
    });
  }
}
