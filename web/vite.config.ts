import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { fileURLToPath } from 'node:url';
import { copyFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Plugin } from 'vite';

// In-browser Kokoro (kokoro-js) runs on onnxruntime-web; serve its wasm files ourselves instead of from a CDN.
const ORT_FILES = ['ort-wasm-simd-threaded.jsep.mjs', 'ort-wasm-simd-threaded.jsep.wasm'];
function ortDir(): string | null {
  for (const rel of ['../node_modules/onnxruntime-web/dist', './node_modules/onnxruntime-web/dist']) {
    const dir = fileURLToPath(new URL(rel, import.meta.url));
    if (existsSync(join(dir, ORT_FILES[0]))) return dir;
  }
  return null;
}
function ortAssets(): Plugin {
  return {
    name: 'ort-assets',
    configureServer(server) {
      server.middlewares.use('/ort/', (req, res, next) => {
        const dir = ortDir(); const name = (req.url ?? '').replace(/^\/+/, '').split('?')[0];
        if (!dir || !ORT_FILES.includes(name)) return next();
        res.setHeader('Content-Type', name.endsWith('.wasm') ? 'application/wasm' : 'text/javascript');
        res.end(readFileSync(join(dir, name)));
      });
    },
    writeBundle(opts) {
      const dir = ortDir(); if (!dir || !opts.dir) return;
      mkdirSync(join(opts.dir, 'ort'), { recursive: true });
      for (const f of ORT_FILES) copyFileSync(join(dir, f), join(opts.dir, 'ort', f));
    },
  };
}

const API = process.env.GROKBOT_API ?? 'http://localhost:8787';

export default defineConfig({
  plugins: [react(), ortAssets()],
  worker: { format: 'es' },
  resolve: {
    alias: { '@shared': fileURLToPath(new URL('../server/src', import.meta.url)) },
  },
  server: {
    port: 5173,
    strictPort: true,
    proxy: {
      '/api': { target: API, changeOrigin: false, ws: true },
    },
  },
  // noVNC uses top-level await, so target ES2022+.
  build: { target: 'es2022', chunkSizeWarningLimit: 1200 },
});
