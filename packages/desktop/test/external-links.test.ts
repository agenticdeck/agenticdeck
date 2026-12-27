import { describe, expect, it } from 'vitest';
import { isAppUrl, isLocalPage, isSafeExternalUrl } from '../src/external-links';

describe('links from chats', () => {
  it('opens only web and mail links in the system', () => {
    for (const ok of ['https://github.com', 'http://example.com', 'mailto:a@example.com']) expect(isSafeExternalUrl(ok)).toBe(true);
    for (const bad of ['file:///C:/Windows/System32/calc.exe', 'ms-msdt:/id', 'smb://host/x', 'javascript:alert(1)', '\\\\host\\x', '']) {
      expect(isSafeExternalUrl(bad), bad).toBe(false);
    }
  });

  it('is not fooled by addresses that start like the app', () => {
    const app = 'http://127.0.0.1:4111';
    expect(isAppUrl(`${app}/x`, app)).toBe(true);
    for (const other of ['http://127.0.0.1:41110/', 'http://127.0.0.1:4111@evil.example/', 'http://localhost:4111/']) {
      expect(isAppUrl(other, app), other).toBe(false);
    }
    expect(isLocalPage('http://localhost:5173/')).toBe(true);
    for (const other of ['http://localhost:1@evil.example/', 'http://127.0.0.1:80@evil.example', 'http://localhost.evil.example']) {
      expect(isLocalPage(other), other).toBe(false);
    }
  });
});
