import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';

// RiftDesk client build config.
// `npm run dev` proxies /api and /ws to a host on the default port so the
// same-origin flow works without rebuilding the host's wwwroot.
export default defineConfig({
  base: '/',
  plugins: [react()],
  server: {
    port: 5173,
    strictPort: false,
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:47800',
        changeOrigin: false,
      },
      '/ws': {
        target: 'http://127.0.0.1:47800',
        ws: true,
        changeOrigin: false,
      },
    },
  },
  build: {
    outDir: 'dist',
    target: 'es2020',
    sourcemap: false,
    chunkSizeWarningLimit: 900,
  },
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts'],
    reporters: ['default'],
  },
});
