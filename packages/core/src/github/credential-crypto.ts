import crypto from 'node:crypto';

/**
 * Something only this user on this computer can open, e.g. Electron's safeStorage (Windows DPAPI,
 * macOS Keychain, KWallet or GNOME Keyring). Core has no Electron: the desktop app passes one in.
 */
export interface SecretProtector {
  /** False when there is no real keychain (then the key file is used). */
  isAvailable(): boolean;
  /** Returns base64. */
  protect(secret: string): string;
  /** Throws when it can't be opened here. */
  unprotect(protectedSecret: string): string;
}

/**
 * Where the key of `credentials.enc.json` is:
 * - `os-keychain`: inside the file, wrapped by the system keychain.
 * - `key-file`: in `.key` beside the file, because no keychain is available. Hides the secrets from
 *   a casual look or a copy of the one file, not from anyone who can read the folder.
 * - `portable`: the same, chosen by the user so the data folder works on other computers.
 */
export type CredentialProtection = 'os-keychain' | 'key-file' | 'portable';

export interface CredentialPayload {
  /** Missing in files from older versions (then the key is in `.key`). */
  keyProtection?: CredentialProtection;
  /** `os-keychain` only: the wrapped key. In this file, so key and data are always replaced together. */
  wrappedKey?: string;
  iv: string;
  tag: string;
  data: string;
}

export function encryptJson(value: unknown, key: Buffer): Pick<CredentialPayload, 'iv' | 'tag' | 'data'> {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
  return { iv: iv.toString('hex'), tag: cipher.getAuthTag().toString('hex'), data: data.toString('hex') };
}

export function decryptJson<T>(payload: CredentialPayload, key: Buffer): T {
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(payload.iv, 'hex'), { authTagLength: 16 });
  decipher.setAuthTag(Buffer.from(payload.tag, 'hex'));
  const plain = Buffer.concat([decipher.update(Buffer.from(payload.data, 'hex')), decipher.final()]);
  return JSON.parse(plain.toString('utf8')) as T;
}

/** A 32-byte key from its hex form, or null when it isn't one. */
export function parseKey(hex: string): Buffer | null {
  const clean = hex.trim();
  return /^[0-9a-f]{64}$/i.test(clean) ? Buffer.from(clean, 'hex') : null;
}
