import { defineConfig } from 'vitest/config';
import path from 'node:path';
import { legalPlugin } from './packages/web/legal-plugin.mjs';

export default defineConfig({
  plugins: [legalPlugin()],
  resolve: {
    alias: {
      '@local-code/core': path.resolve(__dirname, 'packages/core/src/index.ts'),
      '@local-code/daemon': path.resolve(__dirname, 'packages/daemon/src/index.ts'),
    },
  },
  ssr: {
    external: ['node:sqlite'],
  },
  test: {
    environment: 'node',
    include: ['packages/**/test/**/*.test.ts', 'scripts/**/test/**/*.test.ts'],
    testTimeout: 15000,
    // Adds the per-launch daemon token to tests' loopback /api fetches (see the file)
    setupFiles: ['./scripts/test-setup/local-auth-fetch.ts'],
    // Run samples must not read the real Antigravity / Codex plan usage
    env: { LOCAL_CODE_SKIP_USAGE_PROBE: '1' },
    server: {
      deps: {
        external: ['node:sqlite'],
      },
    },
  },
});
