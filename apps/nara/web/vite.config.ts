import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { naraReleaseArtifactsPlugin, resolveNaraBuildVersion } from './buildPlugins';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..', '..', '..');
const prebuiltCoreWasm = path.join(repoRoot, 'packages', 'agent-net-core', 'prebuilt', 'core.wasm');
const distCoreWasm = path.join(repoRoot, 'packages', 'agent-net-core', 'dist', 'core.wasm');
const outDir = path.resolve(__dirname, '..', 'dist', 'web');
const announcementsDir = path.resolve(__dirname, '..', 'announcements');
const workerOrigin = process.env.NARA_WORKER_ORIGIN || 'http://127.0.0.1:8787';
// Vite allows localhost and raw LAN/Tailscale IP addresses by default without disabling host checks.
// Extra custom hostnames (e.g. Tailscale MagicDNS `.ts.net`) can be opted in via NARA_ALLOWED_HOSTS.
const extraAllowedHosts = (process.env.NARA_ALLOWED_HOSTS ?? '')
  .split(',')
  .map((host) => host.trim())
  .filter(Boolean);

function isLoopbackOrigin(origin: string): boolean {
  try {
    const { hostname } = new URL(origin);
    return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1' || hostname === '[::1]';
  } catch {
    return false;
  }
}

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

export default defineConfig(({ mode }) => {
  const buildVersion = resolveNaraBuildVersion(mode, repoRoot);

  return {
    root: __dirname,
    define: {
      __NARA_BUILD_VERSION__: JSON.stringify(buildVersion),
    },
    plugins: [
      react(),
      agentNetCoreWasmPlugin(),
      naraReleaseArtifactsPlugin({ announcementsDir, outDir, buildVersion }),
    ],
    server: {
      port: 5179,
      host: true,
      ...(extraAllowedHosts.length > 0 ? { allowedHosts: extraAllowedHosts } : {}),
      proxy: {
        '/proxy': {
          target: workerOrigin,
          // Preserve the client Host header for local wrangler dev so worker same-origin checks
          // pass when accessed from remote laptops over Tailscale / LAN IPs or MagicDNS.
          changeOrigin: !isLoopbackOrigin(workerOrigin),
          ws: true,
        },
      },
    },
    build: {
      outDir,
      emptyOutDir: true,
      sourcemap: false,
    },
  };
});
