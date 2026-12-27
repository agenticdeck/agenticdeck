import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { legalPlugin } from './legal-plugin.mjs';

export default defineConfig({
  plugins: [react(), legalPlugin()],
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:4111',
        // The daemon only accepts its own address as Origin: keep Host and Origin the same
        changeOrigin: false,
      },
      '/ws': {
        target: 'ws://127.0.0.1:4111',
        ws: true,
      },
    },
  },
});
