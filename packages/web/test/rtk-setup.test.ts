import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { RtkSetupPanel } from '../src/components/RtkSetupPanel';
import type { RtkStatus } from '../src/types';

function makeStatus(overrides: Partial<RtkStatus> = {}): RtkStatus {
  return {
    installed: false,
    source: null,
    binaryPath: null,
    version: null,
    license: 'Apache-2.0',
    canInstallHere: true,
    hooks: {
      claude: { supported: true, enabled: false, detail: 'Not configured.' },
      codex: { supported: true, enabled: false, detail: 'Not configured.' },
      antigravity: {
        supported: false,
        enabled: false,
        detail: 'Headless Antigravity CLI (agy) does not expose a PreToolUse shell hook file.',
      },
    },
    ...overrides,
  };
}

describe('RtkSetupPanel', () => {
  it('renders not-installed state with Install rtk-oss button and Learn more toggle', () => {
    const html = renderToStaticMarkup(
      React.createElement(RtkSetupPanel, { initialStatus: makeStatus() })
    );
    expect(html).toContain('Shell output compression for Cloud CLIs');
    expect(html).toContain('Apache-2.0');
    expect(html).toContain('checksum-verified');
    expect(html).toContain('Learn more');
    expect(html).toContain('Install rtk-oss');
    expect(html).not.toContain('disabled=""');
  });

  it('renders installed state with hooks off and on, and Antigravity as Not supported', () => {
    const html = renderToStaticMarkup(
      React.createElement(RtkSetupPanel, {
        initialStatus: makeStatus({
          installed: true,
          source: 'managed',
          binaryPath: '/home/user/.local_code/tools/rtk/rtk',
          version: '0.9.0',
          hooks: {
            claude: { supported: true, enabled: true, detail: 'Enabled in ~/.claude/settings.json.' },
            codex: { supported: true, enabled: false, detail: 'Not configured.' },
            antigravity: { supported: false, enabled: false, detail: 'Not supported.' },
          },
        }),
      })
    );
    expect(html).toContain('rtk-oss v0.9.0');
    expect(html).toContain('managed');
    expect(html).toContain('Claude Code');
    expect(html).toContain('Disable');
    expect(html).toContain('Codex');
    expect(html).toContain('Enable');
    expect(html).toContain('Antigravity');
    expect(html).toContain('Not supported');
  });

  it('disables install and hook toggles on phone remote with a read-only note', () => {
    const notInstalledHtml = renderToStaticMarkup(
      React.createElement(RtkSetupPanel, {
        initialStatus: makeStatus({ canInstallHere: false }),
      })
    );
    expect(notInstalledHtml).toContain('Install rtk-oss');
    expect(notInstalledHtml).toContain('disabled=""');
    expect(notInstalledHtml).toContain('remote devices are read-only');

    const installedHtml = renderToStaticMarkup(
      React.createElement(RtkSetupPanel, {
        initialStatus: makeStatus({
          installed: true,
          source: 'path',
          version: '0.9.0',
          canInstallHere: false,
        }),
      })
    );
    expect(installedHtml).toContain('Hook changes are disabled on phone remote');
    expect(installedHtml).toContain('disabled=""');
  });
});
