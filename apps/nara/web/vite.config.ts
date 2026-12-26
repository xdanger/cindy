import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, type Plugin, type Rollup } from 'vite';
import react from '@vitejs/plugin-react';
import { naraReleaseArtifactsPlugin, resolveNaraBuildVersion } from './buildPlugins';
import { readDeploymentFromWranglerConfig } from './deploymentConfig';
import { resolveWranglerConfigPath } from '../scripts/wranglerConfig.mjs';
import { mirrorDarkThemeCss } from './mirrorDarkThemeCss';
import { SHELL_RUNTIME_MODULE_EXPORTS } from './shellRuntimeExports';
import { handleSandboxRequest, isStrictSandboxHost } from '../worker/routes/sandbox';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const naraDir = path.resolve(__dirname, '..');
const distRoot = path.resolve(naraDir, 'dist');
const explicitOutDir = process.env.NARA_OUT_DIR?.trim();
const outDir = explicitOutDir ? path.resolve(naraDir, explicitOutDir) : path.join(distRoot, 'web');
if (explicitOutDir && !outDir.startsWith(`${distRoot}${path.sep}`)) {
  throw new Error(`NARA_OUT_DIR must stay inside ${distRoot}: received "${explicitOutDir}"`);
}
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

function resolveExportedCoreWasmPath(): string | null {
  try {
    const prebuilt = require.resolve('@cindy/agent-net-core/prebuilt/core.wasm');
    return fs.existsSync(prebuilt) ? prebuilt : null;
  } catch {
    return null;
  }
}

function resolveCoreWasmPath(): string {
  const exported = resolveExportedCoreWasmPath();
  if (exported) return exported;
  const nodeEntry = require.resolve('@cindy/agent-net-core/node');
  const pkgRoot = path.resolve(path.dirname(nodeEntry), '..');
  const prebuilt = path.join(pkgRoot, 'prebuilt', 'core.wasm');
  if (fs.existsSync(prebuilt)) return prebuilt;
  const dist = path.join(pkgRoot, 'dist', 'core.wasm');
  if (fs.existsSync(dist)) return dist;
  throw new Error(`Missing agent-net core.wasm in ${pkgRoot}`);
}

function resolveCoreWasmAssetInfo(mode: string): { sourcePath: string; hash: string; url: string; fileName: string } {
  const sourcePath = resolveCoreWasmPath();
  const hash = createHash('sha256').update(fs.readFileSync(sourcePath)).digest('hex').slice(0, 12);
  const fileName = `core-${hash}.wasm`;
  const url = mode === 'development' ? '/core.wasm' : `/assets/${fileName}`;
  return { sourcePath, hash, url, fileName };
}

const PDFJS_ASSET_SUBDIRS = ['cmaps', 'standard_fonts', 'iccs', 'wasm'] as const;
type PdfjsAssetSubdir = (typeof PDFJS_ASSET_SUBDIRS)[number];

function isAllowedPdfjsAssetFile(subdir: PdfjsAssetSubdir, fileName: string): boolean {
  if (!fileName) return false;
  if (subdir === 'wasm') {
    if (fileName.startsWith('LICENSE')) return !fileName.includes('QUICKJS');
    return /^(?:jbig2|openjpeg|qcms).*\.(?:wasm|js)$/.test(fileName);
  }
  return true;
}

function mimeTypeForPdfjsAsset(fileName: string): string {
  if (fileName.endsWith('.wasm')) return 'application/wasm';
  if (fileName.endsWith('.js') || fileName.endsWith('.mjs')) return 'text/javascript; charset=utf-8';
  if (fileName.endsWith('.ttf')) return 'font/ttf';
  return 'application/octet-stream';
}

function resolvePdfjsAssetInfo(): { pkgDir: string; version: string; assetBase: string } {
  const pkgJsonPath = require.resolve('pdfjs-dist/package.json');
  const pkgDir = path.dirname(pkgJsonPath);
  const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8')) as { version?: string };
  const version = (pkg.version ?? '0').trim() || '0';
  return { pkgDir, version, assetBase: `/assets/pdfjs-${version}/` };
}

function naraPdfjsAssetsPlugin(
  pdfjsAssets: { pkgDir: string; version: string; assetBase: string },
  targetOutDir: string,
): Plugin {
  return {
    name: 'nara-pdfjs-assets',
    configureServer(server) {
      server.middlewares.use(pdfjsAssets.assetBase, (req, res, next) => {
        const rawPath = (req.url ?? '').split('?')[0] ?? '';
        const segments = rawPath.replace(/^\/+/, '').split('/').filter(Boolean);
        if (segments.length !== 2) {
          next();
          return;
        }
        const [subdir, fileName] = segments as [string, string];
        if (
          !(PDFJS_ASSET_SUBDIRS as readonly string[]).includes(subdir) ||
          fileName.includes('..') ||
          !isAllowedPdfjsAssetFile(subdir as PdfjsAssetSubdir, fileName)
        ) {
          next();
          return;
        }
        const filePath = path.join(pdfjsAssets.pkgDir, subdir, fileName);
        if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
          next();
          return;
        }
        res.statusCode = 200;
        res.setHeader('content-type', mimeTypeForPdfjsAsset(fileName));
        res.setHeader('cache-control', 'no-cache');
        res.end(fs.readFileSync(filePath));
      });
    },
    closeBundle() {
      if (!fs.existsSync(targetOutDir)) return;
      const destRoot = path.join(targetOutDir, 'assets', `pdfjs-${pdfjsAssets.version}`);
      for (const subdir of PDFJS_ASSET_SUBDIRS) {
        const srcDir = path.join(pdfjsAssets.pkgDir, subdir);
        if (!fs.existsSync(srcDir)) continue;
        const destDir = path.join(destRoot, subdir);
        fs.mkdirSync(destDir, { recursive: true });
        for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
          if (!entry.isFile() || !isAllowedPdfjsAssetFile(subdir, entry.name)) continue;
          fs.copyFileSync(path.join(srcDir, entry.name), path.join(destDir, entry.name));
        }
      }
    },
  };
}

function naraSandboxDevPlugin(): Plugin {
  return {
    name: 'nara-sandbox-dev',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const rawUrl = req.url ?? '';
        const pathname = rawUrl.split('?', 1)[0] ?? '';
        const host = req.headers.host || '127.0.0.1';
        const url = new URL(rawUrl, `http://${host}`);
        if (!pathname.startsWith('/sandbox/') && !isStrictSandboxHost(url.hostname, null)) {
          next();
          return;
        }
        const webRequest = new Request(url.toString(), { method: req.method ?? 'GET' });
        const webResponse = handleSandboxRequest(webRequest, url, null);
        res.statusCode = webResponse.status;
        webResponse.headers.forEach((value, key) => {
          res.setHeader(key, value);
        });
        void webResponse.arrayBuffer().then(
          (buf) => res.end(Buffer.from(buf)),
          () => {
            res.statusCode = 500;
            res.end();
          },
        );
      });
    },
  };
}

function agentNetCoreWasmPlugin(
  coreWasm: { sourcePath: string; url: string; fileName: string },
  targetOutDir: string,
): Plugin {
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
    transformIndexHtml() {
      return [
        {
          tag: 'link',
          attrs: {
            rel: 'preload',
            href: coreWasm.url,
            as: 'fetch',
            crossorigin: 'anonymous',
          },
          injectTo: 'head-prepend',
        },
      ];
    },
    closeBundle() {
      if (!fs.existsSync(targetOutDir)) return;
      const assetsDir = path.join(targetOutDir, 'assets');
      fs.mkdirSync(assetsDir, { recursive: true });
      fs.copyFileSync(coreWasm.sourcePath, path.join(assetsDir, coreWasm.fileName));
      // Keep unhashed /core.wasm for backwards compatibility with older cached clients.
      fs.copyFileSync(coreWasm.sourcePath, path.join(targetOutDir, 'core.wasm'));
    },
  };
}

/**
 * Proxies persistent Thin Shell runtime modules (`browserRuntime`, `browserMedia`,
 * `draftCloudSocket`, `newThreadDraftStore`, `draftSync`, `diagnosticsReporter`) through
 * `globalThis.__NARA_SHELL__.modules` during `NARA_BUILD_TARGET=ui` builds so the UI bundle
 * never ships a duplicate copy of the network/WASM/auth runtime.
 */
function naraMirrorDarkThemePlugin(): Plugin {
  const themesCssFile = path.resolve(__dirname, 'src', 'themes.css');
  return {
    name: 'nara-mirror-dark-theme',
    enforce: 'pre',
    transform(code, id) {
      const [rawPath, query = ''] = id.split('?');
      if (/(?:^|&)raw(?:=|&|$)/.test(query)) return null;
      if (path.resolve(rawPath ?? id) !== themesCssFile) return null;
      return {
        code: mirrorDarkThemeCss(code),
        map: null,
      };
    },
  };
}

function naraUiShellRuntimeProxyPlugin(): Plugin {
  const srcRoot = path.resolve(__dirname, 'src');
  const normalizedSrcRoot = `${srcRoot.replace(/\\/g, '/')}/`;
  const demoRuntimeFile = path.resolve(srcRoot, 'dev', 'demoRuntime.ts');
  const keyByResolvedFile = new Map<string, string>();
  for (const key of Object.keys(SHELL_RUNTIME_MODULE_EXPORTS)) {
    keyByResolvedFile.set(path.resolve(srcRoot, `${key}.ts`), key);
  }
  const VIRTUAL_PREFIX = '\0nara-shell-runtime:';
  const VIRTUAL_DEMO_STUB = '\0nara-ui-demo-stub';
  const allExports: Record<string, readonly string[]> = SHELL_RUNTIME_MODULE_EXPORTS;

  return {
    name: 'nara-ui-shell-runtime-proxy',
    enforce: 'pre',
    async resolveId(source, importer, options) {
      if (!importer || source.startsWith('\0')) return null;
      const normalizedImporter = importer.replace(/\\/g, '/');
      const normalizedSource = source.replace(/\\/g, '/');
      if (normalizedImporter.includes('/node_modules/')) return null;
      if (!normalizedSource.startsWith('.') && !normalizedSource.startsWith(normalizedSrcRoot)) return null;
      const resolved = await this.resolve(source, importer, { ...options, skipSelf: true });
      if (!resolved) return null;
      const cleanId = path.resolve(resolved.id.split('?')[0] ?? resolved.id);
      if (cleanId === demoRuntimeFile) {
        return VIRTUAL_DEMO_STUB;
      }
      const key = keyByResolvedFile.get(cleanId);
      if (key) {
        return `${VIRTUAL_PREFIX}${key}`;
      }
      return null;
    },
    load(id) {
      if (id === VIRTUAL_DEMO_STUB) {
        return 'export const parseDemoScenario = () => null; export const createDemoRuntime = () => null;';
      }
      if (!id.startsWith(VIRTUAL_PREFIX)) return null;
      const key = id.slice(VIRTUAL_PREFIX.length);
      const exportsList = allExports[key];
      if (!exportsList) return null;
      const lines = [
        `const __mod = globalThis.__NARA_SHELL__ && globalThis.__NARA_SHELL__.modules && globalThis.__NARA_SHELL__.modules[${JSON.stringify(key)}];`,
        `if (!__mod) { throw new Error(${JSON.stringify(`Missing Nara Thin Shell runtime module: ${key}`)}); }`,
        ...exportsList.map((name) => `export const ${name} = __mod[${JSON.stringify(name)}];`),
      ];
      return lines.join('\n');
    },
  };
}

function resolveModelProvidersDirs(): { catalogDirs: string[]; pkgRoots: string[] } {
  const catalogResolved = path.dirname(require.resolve('@cindy/model-providers/catalog'));
  const catalogReal = fs.realpathSync(catalogResolved);
  const catalogDirs = [...new Set([catalogResolved, catalogReal])].map((dir) => dir + path.sep);
  const pkgRoots = [...new Set([path.resolve(catalogResolved, '..'), path.resolve(catalogReal, '..')])].map(
    (dir) => dir.replace(/\\/g, '/') + '/',
  );
  return { catalogDirs, pkgRoots };
}

const MODEL_PROVIDERS_DIRS = resolveModelProvidersDirs();

/**
 * Fails the Thin Shell build when the model catalog JSON is bundled into it. Any runtime import
 * from the `@cindy/model-providers` package index does that (the package is not tree-shakeable),
 * which would add ~1.6 MB to `index-*.js` and make every catalog update change `runtimeVersion`.
 */
function naraShellCatalogGuardPlugin(): Plugin {
  const { catalogDirs } = MODEL_PROVIDERS_DIRS;
  return {
    name: 'nara-shell-catalog-guard',
    generateBundle(_options, bundle) {
      for (const chunk of Object.values(bundle)) {
        if (chunk.type !== 'chunk') continue;
        for (const [id, info] of Object.entries(chunk.modules)) {
          if (info.renderedLength === 0) continue;
          const file = path.resolve(id.replace(/^\0/, '').split('?')[0] ?? id);
          const matchedDir = catalogDirs.find((dir) => file.startsWith(dir));
          if (!matchedDir) continue;
          this.error(
            `Thin Shell chunk ${chunk.fileName} bundles the model catalog (${path.relative(matchedDir, file)}). ` +
              'Shell modules must not import from the "@cindy/model-providers" package index at runtime: ' +
              'use type imports, a catalog-free subpath, or helpers the UI bundle installs (see web/src/modelPickerPure.ts).',
          );
        }
      }
    },
  };
}

// Vite's dynamic-import helper. Every chunk that lazy-loads another one imports it, including
// the Mermaid diagram chunks, so it must live in a stable chunk: left in the main UI chunk it
// makes ~2 MB of diagram code change hash on every UI deploy.
const VITE_PRELOAD_HELPER_ID = '\0vite/preload-helper.js';

/** Third-party code that changes far less often than the app, split out so it stays cached. */
const UI_VENDOR_GROUPS: readonly { name: string; isRoot: (id: string, npmPackage: string | null) => boolean }[] = [
  {
    name: 'vendor-react',
    isRoot: (id, pkg) =>
      pkg === 'react' || pkg === 'react-dom' || pkg === 'scheduler' || id === VITE_PRELOAD_HELPER_ID,
  },
  {
    name: 'vendor-tiptap',
    isRoot: (_id, pkg) => pkg !== null && (pkg.startsWith('@tiptap/') || pkg.startsWith('prosemirror-')),
  },
  {
    name: 'vendor-markdown',
    isRoot: (_id, pkg) => pkg === 'react-markdown' || pkg === 'remark-gfm' || pkg === 'remark-cjk-friendly',
  },
  {
    name: 'vendor-models',
    isRoot: (id, pkg) =>
      pkg === '@cindy/model-providers' ||
      MODEL_PROVIDERS_DIRS.pkgRoots.some((root) => id.startsWith(root)) ||
      id.includes('/packages/model-providers/'),
  },
  {
    name: 'vendor-pdfjs',
    isRoot: (_id, pkg) => pkg === 'pdfjs-dist',
  },
];

function npmPackageOf(id: string): string | null {
  const marker = '/node_modules/';
  const at = id.lastIndexOf(marker);
  if (at < 0) return null;
  const [scopeOrName, name] = id.slice(at + marker.length).split('/');
  if (!scopeOrName) return null;
  return scopeOrName.startsWith('@') && name ? `${scopeOrName}/${name}` : scopeOrName;
}

/**
 * Assigns each vendor group its root packages plus everything they statically import, so a
 * vendor chunk never imports an app chunk. That closure is what keeps vendor chunk hashes
 * identical across app-only edits: a chunk's hash covers the file names of its imports.
 * `build-web.mjs` verifies the invariant on the emitted manifest.
 */
function createUiVendorChunks(): Rollup.GetManualChunk {
  let assignment: Map<string, string> | null = null;
  return (id, { getModuleIds, getModuleInfo }) => {
    if (!assignment) {
      const assigned = new Map<string, string>();
      const allIds = [...getModuleIds()];
      for (const group of UI_VENDOR_GROUPS) {
        const queue = allIds.filter((moduleId) => {
          // Rollup ids use forward slashes on every platform except for a few plugin-made ones.
          const normalizedId = moduleId.replace(/\\/g, '/');
          return group.isRoot(normalizedId, npmPackageOf(normalizedId));
        });
        while (queue.length > 0) {
          const moduleId = queue.pop()!;
          if (assigned.has(moduleId)) continue;
          assigned.set(moduleId, group.name);
          queue.push(...(getModuleInfo(moduleId)?.importedIds ?? []));
        }
      }
      assignment = assigned;
    }
    return assignment.get(id);
  };
}

export default defineConfig(({ command, mode }) => {
  const deployment =
    command === 'build'
      ? readDeploymentFromWranglerConfig(resolveWranglerConfigPath(), {
          allowMissing: process.env.NARA_LOCAL_BUILD === '1',
        })
      : null;
  const deploymentDefine = JSON.stringify(
    deployment && { publicHost: deployment.publicHost, sandboxOrigin: deployment.sandboxOrigin },
  );
  const buildTarget = process.env.NARA_BUILD_TARGET?.trim() || 'default';
  const buildVersion = resolveNaraBuildVersion(mode, naraDir);
  const coreWasm = resolveCoreWasmAssetInfo(mode);
  const pdfjsAssets = resolvePdfjsAssetInfo();

  if (buildTarget === 'ui') {
    // Step 1 of two-step build: compile the hot-swappable React UI bundle (`ui-entry.tsx` + CSS).
    // Leave `__NARA_BUILD_VERSION__` empty so UI chunk hashes stay deterministic (runtime reads
    // `window.__NARA_SHELL__.currentUiVersion` / `window.__NARA_BOOT__.version`).
    return {
      root: __dirname,
      define: {
        __NARA_BUILD_VERSION__: JSON.stringify(''),
        __NARA_CORE_WASM_URL__: JSON.stringify(coreWasm.url),
        __NARA_PDFJS_ASSET_BASE__: JSON.stringify(pdfjsAssets.assetBase),
        __NARA_DEPLOYMENT__: deploymentDefine,
      },
      plugins: [
        naraMirrorDarkThemePlugin(),
        naraUiShellRuntimeProxyPlugin(),
        react(),
        naraPdfjsAssetsPlugin(pdfjsAssets, outDir),
      ],
      build: {
        outDir,
        emptyOutDir: !explicitOutDir,
        copyPublicDir: false,
        manifest: '.ui-manifest.json',
        reportCompressedSize: false,
        sourcemap: false,
        rollupOptions: {
          input: {
            ui: path.resolve(__dirname, 'src/ui-entry.tsx'),
          },
          preserveEntrySignatures: 'exports-only',
          output: { manualChunks: createUiVendorChunks() },
        },
      },
    };
  }

  if (buildTarget === 'shell') {
    // Step 2 of two-step build: compile the persistent Thin Shell (`index.html` -> `src/shell.ts`),
    // preserving Step 1's UI assets in `dist/web/`. Never bake timestamped `__NARA_BUILD_VERSION__`
    // into shell JS so `runtimeVersion` stays byte-identical across UI-only deploys.
    return {
      root: __dirname,
      define: {
        __NARA_BUILD_VERSION__: JSON.stringify(''),
        __NARA_CORE_WASM_URL__: JSON.stringify(coreWasm.url),
      },
      plugins: [
        naraShellCatalogGuardPlugin(),
        agentNetCoreWasmPlugin(coreWasm, outDir),
        naraReleaseArtifactsPlugin({
          announcementsDir,
          outDir,
          buildVersion,
          deployment,
          writeVersionJson: false,
        }),
      ],
      build: {
        outDir,
        emptyOutDir: false,
        manifest: '.shell-manifest.json',
        reportCompressedSize: false,
        sourcemap: false,
      },
    };
  }

  return {
    root: __dirname,
    define: {
      __NARA_BUILD_VERSION__: JSON.stringify(buildVersion),
      __NARA_CORE_WASM_URL__: JSON.stringify(coreWasm.url),
      __NARA_PDFJS_ASSET_BASE__: JSON.stringify(pdfjsAssets.assetBase),
      __NARA_DEPLOYMENT__: deploymentDefine,
    },
    plugins: [
      naraMirrorDarkThemePlugin(),
      naraSandboxDevPlugin(),
      react(),
      agentNetCoreWasmPlugin(coreWasm, outDir),
      naraPdfjsAssetsPlugin(pdfjsAssets, outDir),
      naraReleaseArtifactsPlugin({ announcementsDir, outDir, buildVersion, deployment }),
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
      emptyOutDir: !explicitOutDir,
      sourcemap: false,
    },
  };
});
