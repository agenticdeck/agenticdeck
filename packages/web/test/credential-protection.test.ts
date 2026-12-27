import { describe, expect, it } from 'vitest';
import { loadsWithoutNetwork } from '../src/utils/chat-image';
import { protectionText } from '../src/utils/credential-protection';

describe('saved tokens label', () => {
  it('says plainly when the key is in the folder', () => {
    const base = { keychainAvailable: false, locked: false };
    expect(protectionText({ ...base, protection: 'key-file' })).toMatchObject({ label: 'no keychain: key in folder', strong: false });
    expect(protectionText({ ...base, protection: 'portable' }).label).toContain('portable');
    expect(protectionText({ ...base, protection: 'os-keychain', keychainAvailable: true }).strong).toBe(true);
    expect(protectionText({ ...base, protection: 'os-keychain', locked: true }).label).toBe('locked');
  });
});

describe('images in chat text', () => {
  it('loads only what needs no request to another server', () => {
    for (const ok of ['data:image/png;base64,AA', '/logo.png']) expect(loadsWithoutNetwork(ok)).toBe(true);
    for (const bad of ['https://evil.example/?q=secret', '//evil.example/x', '/\\evil.example/x', 'http://127.0.0.1:1/x', 'x.png']) {
      expect(loadsWithoutNetwork(bad), bad).toBe(false);
    }
  });
});
