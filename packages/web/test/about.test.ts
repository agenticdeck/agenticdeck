import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { legalFiles } from '../../../scripts/third-party-notices.mjs';
import { AboutPanel } from '../src/components/AboutPanel';
import { LEGAL_DOCUMENTS, loadLegalDocument } from '../src/utils/about';
import desktopPackage from '../../desktop/package.json';

describe('Settings → About', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('shows the version, license, source link and both documents', () => {
    vi.stubGlobal('window', { location: { host: '127.0.0.1:4111' } });
    const html = renderToStaticMarkup(React.createElement(AboutPanel));
    expect(html).toContain(`v${desktopPackage.version}`);
    expect(html).toContain('AGPL-3.0-or-later');
    expect(html).toContain('href="https://github.com/agenticdeck/agenticdeck"');
    expect(html).toContain('Read license');
    expect(html).toContain('Read third-party notices');
  });

  it('embeds the full text of both files', async () => {
    const files = legalFiles();
    const [license, notices] = await Promise.all(LEGAL_DOCUMENTS.map((doc) => loadLegalDocument(doc.id)));
    expect(license).toBe(fs.readFileSync(files.LICENSE, 'utf8'));
    expect(notices).toBe(fs.readFileSync(files['THIRD_PARTY_NOTICES.md'], 'utf8'));
    expect(path.basename(files.LICENSE)).toBe('LICENSE');
  });
});
