import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { legalPlugin } from './legal-plugin.mjs';

function readDevAuthToken(): string | null {
  const home = process.env.LOCAL_CODE_HOME?.trim()
    ? path.resolve(process.env.LOCAL_CODE_HOME.trim())
    : path.join(os.homedir(), '.local_code');
  try {
    const raw = fs.readFileSync(path.join(home, 'daemon-auth.json'), 'utf8');
    const parsed = JSON.parse(raw) as { token?: unknown };
    return typeof parsed?.token === 'string' && parsed.token.length > 0 ? parsed.token : null;
  } catch {
    return null;
  }
}

function attachDevAuth(proxyReq: { getHeader: (name: string) => unknown; setHeader: (name: string, value: string) => void }): void {
  if (proxyReq.getHeader('authorization')) return;
  const token = readDevAuthToken();
  if (token) proxyReq.setHeader('Authorization', `Bearer ${token}`);
}

export default defineConfig({
  plugins: [react(), legalPlugin()],
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:4111',
        // The daemon only accepts its own address as Origin: keep Host and Origin the same
        changeOrigin: false,
        configure: (proxy) => {
          proxy.on('proxyReq', (proxyReq) => attachDevAuth(proxyReq));
        },
      },
      '/ws': {
        target: 'ws://127.0.0.1:4111',
        ws: true,
        changeOrigin: false,
        configure: (proxy) => {
          proxy.on('proxyReqWs', (proxyReq) => attachDevAuth(proxyReq));
        },
      },
    },
  },
});
