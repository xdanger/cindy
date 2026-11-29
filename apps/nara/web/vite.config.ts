import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..', '..', '..');
const prebuiltCoreWasm = path.join(repoRoot, 'packages', 'agent-net-core', 'prebuilt', 'core.wasm');
const distCoreWasm = path.join(repoRoot, 'packages', 'agent-net-core', 'dist', 'core.wasm');
const outDir = path.resolve(__dirname, '..', 'dist', 'web');
const workerOrigin = process.env.NARA_WORKER_ORIGIN || 'http://127.0.0.1:8787';

function resolveCoreWasmPath(): string {
  if (fs.existsSync(prebuiltCoreWasm)) return prebuiltCoreWasm;
  if (fs.existsSync(distCoreWasm)) return distCoreWasm;
  throw new Error(`Missing agent-net core.wasm at ${prebuiltCoreWasm}`);
}

function agentNetCoreWasmPlugin(): Plugin {
  return {
    name: 'nara-agent-net-core-wasm',
    configureServer(server) {
      server.middlewares.use('/core.wasm', (_req, res) => {
        const bytes = fs.readFileSync(resolveCoreWasmPath());
        res.statusCode = 200;
        res.setHeader('content-type', 'application/wasm');
        res.setHeader('cache-control', 'no-cache');
        res.end(bytes);
      });
    },
    closeBundle() {
      if (!fs.existsSync(outDir)) return;
      fs.copyFileSync(resolveCoreWasmPath(), path.join(outDir, 'core.wasm'));
    },
  };
}

export default defineConfig({
  root: __dirname,
  plugins: [react(), agentNetCoreWasmPlugin()],
  server: {
    port: 5179,
    host: true,
    proxy: {
      '/proxy': {
        target: workerOrigin,
        changeOrigin: true,
        ws: true,
      },
    },
  },
  build: {
    outDir,
    emptyOutDir: true,
    sourcemap: false,
  },
});
