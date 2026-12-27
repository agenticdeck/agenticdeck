import { describe, expect, it } from 'vitest';
import { keychainProtector, type SafeStorageLike } from '../src/keychain';

const storage = (available: boolean, backend?: string): SafeStorageLike => ({
  isEncryptionAvailable: () => available,
  encryptString: (s) => Buffer.from(`enc:${s}`),
  decryptString: (b) => b.toString('utf8').slice(4),
  ...(backend ? { getSelectedStorageBackend: () => backend } : {}),
});

describe('keychain', () => {
  it('counts only real keychains as available', () => {
    expect(keychainProtector(storage(true), 'win32').isAvailable()).toBe(true);
    expect(keychainProtector(storage(false), 'darwin').isAvailable()).toBe(false);
    for (const real of ['kwallet6', 'gnome_libsecret']) expect(keychainProtector(storage(true, real), 'linux').isAvailable()).toBe(true);
    for (const none of ['basic_text', 'unknown']) expect(keychainProtector(storage(true, none), 'linux').isAvailable()).toBe(false);
  });

  it('round-trips a secret as base64', () => {
    const chain = keychainProtector(storage(true), 'win32');
    expect(chain.unprotect(chain.protect('abc'))).toBe('abc');
  });
});
