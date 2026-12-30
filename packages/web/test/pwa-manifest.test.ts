import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const webRoot = resolve(import.meta.dirname, '..');

describe('PWA manifest and mobile meta tags', () => {
  it('provides a valid manifest.webmanifest with an existing icon', () => {
    const raw = readFileSync(resolve(webRoot, 'public/manifest.webmanifest'), 'utf8');
    const manifest = JSON.parse(raw) as {
      name: string;
      short_name: string;
      display: string;
      start_url: string;
      icons: Array<{ src: string; type: string }>;
    };

    expect(manifest.name).toBe('AgenticDeck');
    expect(manifest.short_name).toBe('AgenticDeck');
    expect(manifest.display).toBe('standalone');
    expect(manifest.start_url).toBe('/');
    expect(manifest.icons.length).toBeGreaterThan(0);

    for (const icon of manifest.icons) {
      const iconPath = resolve(webRoot, 'public', icon.src.replace(/^\//, ''));
      expect(existsSync(iconPath)).toBe(true);
    }
  });

  it('links the manifest and includes mobile meta tags in index.html', () => {
    const html = readFileSync(resolve(webRoot, 'index.html'), 'utf8');
    expect(html).toContain('rel="manifest" href="/manifest.webmanifest"');
    expect(html).toContain('name="theme-color"');
    expect(html).toContain('name="apple-mobile-web-app-capable" content="yes"');
    expect(html).toContain('name="apple-mobile-web-app-status-bar-style"');
    expect(html).toContain('viewport-fit=cover');
  });
});
