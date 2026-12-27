import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CredentialsLockedError, CredentialStore, encryptJson, type SecretProtector } from '@local-code/core';

let dir: string;
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agenticdeck-creds-'));
});
afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

const credFile = () => path.join(dir, 'credentials.enc.json');
const keyFile = () => path.join(dir, '.key');
const exists = (file: string) => fs.access(file).then(() => true, () => false);
const payload = async () => JSON.parse(await fs.readFile(credFile(), 'utf8')) as Record<string, string>;

/** A keychain of one computer: only opens what the same `computer` protected. */
function keychain(computer = 'pc', available = () => true): SecretProtector & { opened: number } {
  return {
    opened: 0,
    isAvailable: available,
    protect: (s) => Buffer.from(`${computer}:${[...s].reverse().join('')}`).toString('base64'),
    unprotect(v) {
      this.opened++;
      const text = Buffer.from(v, 'base64').toString('utf8');
      if (!text.startsWith(`${computer}:`)) throw new Error('not from this computer');
      return [...text.slice(computer.length + 1)].reverse().join('');
    },
  };
}

/** What versions before the keychain wrote: no `keyProtection`, key in `.key`. */
async function writeOldFiles(creds: object): Promise<string> {
  const key = Buffer.alloc(32, 7);
  await fs.writeFile(keyFile(), key.toString('hex'));
  await fs.writeFile(credFile(), JSON.stringify(encryptJson(creds, key)));
  return key.toString('hex');
}

describe('credential store', () => {
  it('without a keychain keeps the key in .key and says so', async () => {
    const store = new CredentialStore(dir);
    await store.setGitHubToken('gho_secret');
    expect((await payload()).keyProtection).toBe('key-file');
    expect(await store.getProtection()).toEqual({ protection: 'key-file', keychainAvailable: false, locked: false });
    expect(await new CredentialStore(dir).getGitHubToken()).toBe('gho_secret');
    if (process.platform !== 'win32') expect((await fs.stat(keyFile())).mode & 0o777).toBe(0o600);
  });

  it('with a keychain leaves nothing in the folder that opens the tokens', async () => {
    const store = new CredentialStore(dir, keychain());
    await store.setGitHubToken('gho_secret');
    expect((await payload()).keyProtection).toBe('os-keychain');
    expect(await exists(keyFile())).toBe(false);
    expect(await new CredentialStore(dir, keychain()).getGitHubToken()).toBe('gho_secret');
  });

  it('moves old files to the keychain on the first read, with a new key and every value kept', async () => {
    const oldKey = await writeOldFiles({ githubToken: 'gho_old', githubLogin: 'token', chatSyncPassphrase: 'pass phrase' });
    const store = new CredentialStore(dir, keychain());
    expect(await store.getGitHubToken()).toBe('gho_old');
    const file = await payload();
    expect(file.keyProtection).toBe('os-keychain');
    expect(keychain().unprotect(file.wrappedKey!)).not.toBe(oldKey);
    expect(await exists(keyFile())).toBe(false);
    expect(await new CredentialStore(dir, keychain()).getChatSyncPassphrase()).toBe('pass phrase');
  });

  it('keeps old files usable when the keychain fails during the move', async () => {
    await writeOldFiles({ githubToken: 'gho_old', githubLogin: 'token' });
    const broken: SecretProtector = {
      isAvailable: () => true,
      protect: () => {
        throw new Error('wallet closed');
      },
      unprotect: () => '',
    };
    expect(await new CredentialStore(dir, broken).getGitHubToken()).toBe('gho_old');
    expect(await new CredentialStore(dir).getGitHubToken()).toBe('gho_old');
  });

  it('removes a .key left behind by an interrupted move', async () => {
    await new CredentialStore(dir, keychain()).setGitHubToken('gho_secret');
    await fs.writeFile(keyFile(), 'ab'.repeat(32));
    expect(await new CredentialStore(dir, keychain()).getGitHubToken()).toBe('gho_secret');
    expect(await exists(keyFile())).toBe(false);
  });

  it('is locked, and never overwritten, where the keychain is not available', async () => {
    await new CredentialStore(dir, keychain()).setGitHubToken('gho_secret');
    const before = await fs.readFile(credFile(), 'utf8');
    for (const store of [new CredentialStore(dir), new CredentialStore(dir, keychain('pc', () => false))]) {
      let askedGh = false;
      store.setGitHubLoginHooks({
        ghToken: async () => {
          askedGh = true;
          return 'gho_from_gh';
        },
        renew: async () => {
          throw new Error('unused');
        },
      });
      expect(await store.getGitHubToken()).toBeNull();
      expect(askedGh).toBe(false);
      expect((await store.getProtection()).locked).toBe(true);
      await expect(store.setGitHubToken('gho_new')).rejects.toBeInstanceOf(CredentialsLockedError);
    }
    expect(await fs.readFile(credFile(), 'utf8')).toBe(before);
  });

  it('on another computer starts empty and keeps the unreadable file', async () => {
    await new CredentialStore(dir, keychain('pc')).setGitHubToken('gho_secret');
    const before = await fs.readFile(credFile(), 'utf8');
    const other = new CredentialStore(dir, keychain('laptop'));
    expect(await other.getOpenAICompatibleKey()).toBeNull();
    await other.setOpenAICompatibleKey('sk-new');
    expect(await other.getOpenAICompatibleKey()).toBe('sk-new');
    const kept = (await fs.readdir(dir)).find((f) => f.startsWith('credentials.enc.json.unreadable-'));
    expect(await fs.readFile(path.join(dir, kept!), 'utf8')).toBe(before);
  });

  it('portable: the user can put the key in the folder, it stays there, and can go back', async () => {
    const store = new CredentialStore(dir, keychain('pc'));
    await store.setGitHubToken('gho_secret');
    await store.setPortable(true);
    expect(await new CredentialStore(dir, keychain('laptop')).getGitHubToken()).toBe('gho_secret');
    await store.setOpenAICompatibleKey('sk-1');
    expect((await store.getProtection()).protection).toBe('portable');
    await store.setPortable(false);
    expect((await store.getProtection()).protection).toBe('os-keychain');
    expect(await exists(keyFile())).toBe(false);
    expect(await store.getGitHubToken()).toBe('gho_secret');
  });

  it('asks the keychain once, not on every read', async () => {
    await new CredentialStore(dir, keychain()).setGitHubToken('gho_secret');
    const chain = keychain();
    const store = new CredentialStore(dir, chain);
    for (let i = 0; i < 5; i++) await store.getGitHubToken();
    expect(chain.opened).toBe(1);
  });
});
