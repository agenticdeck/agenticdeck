import type { SecretProtector } from '@local-code/core';

/** The part of Electron's `safeStorage` used here. */
export interface SafeStorageLike {
  isEncryptionAvailable(): boolean;
  encryptString(plainText: string): Buffer;
  decryptString(encrypted: Buffer): string;
  /** Linux only. */
  getSelectedStorageBackend?(): string;
}

/**
 * The system keychain through Electron's safeStorage: DPAPI on Windows, Keychain on macOS, KWallet or
 * GNOME Keyring on Linux. Only works after `app.whenReady()`.
 */
export function keychainProtector(safeStorage: SafeStorageLike, platform: NodeJS.Platform = process.platform): SecretProtector {
  return {
    isAvailable: () => {
      if (!safeStorage.isEncryptionAvailable()) return false;
      if (platform !== 'linux') return true;
      // Without a keyring Chromium uses a fixed password (`basic_text`), which protects nothing
      const backend = safeStorage.getSelectedStorageBackend?.() ?? 'unknown';
      return backend !== 'basic_text' && backend !== 'unknown';
    },
    protect: (secret) => safeStorage.encryptString(secret).toString('base64'),
    unprotect: (value) => safeStorage.decryptString(Buffer.from(value, 'base64')),
  };
}
