import { createHash } from 'node:crypto';
import { execFileSync, execSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const naraDir = path.resolve(__dirname, '..');
const repoRoot = path.resolve(naraDir, '..', '..');
const outDir = path.join(naraDir, 'dist', 'web');
const shellHostSourcePath = path.join(naraDir, 'web', 'src', 'shellHost.ts');
const require = createRequire(import.meta.url);
const vitePkgPath = require.resolve('vite/package.json');
const vitePkg = JSON.parse(fs.readFileSync(vitePkgPath, 'utf8'));
const viteBinRel = typeof vitePkg.bin === 'string' ? vitePkg.bin : vitePkg.bin?.vite;
if (!viteBinRel) {
  throw new Error(`Could not locate Vite CLI entry in ${vitePkgPath}`);
}
const viteCliPath = path.resolve(path.dirname(vitePkgPath), viteBinRel);

function resolveBuildVersion() {
  const override = process.env.NARA_BUILD_VERSION?.trim();
  if (override) return override;
  const stamp = String(Date.now());
  try {
    const sha = execSync('git rev-parse --short=10 HEAD', {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (sha) return `${sha}-${stamp}`;
  } catch {
    // Fallback to timestamp when git metadata is unavailable.
  }
  return stamp;
}

function readShellContractVersion() {
  const source = fs.readFileSync(shellHostSourcePath, 'utf8');
  const match = /export const SHELL_CONTRACT_VERSION\s*=\s*(\d+)\s*;/.exec(source);
  if (!match) {
    throw new Error(`Could not parse SHELL_CONTRACT_VERSION from ${shellHostSourcePath}`);
  }
  return Number(match[1]);
}

function runViteBuild(target, buildVersion) {
  execFileSync(process.execPath, [viteCliPath, 'build', '--config', 'web/vite.config.ts'], {
    cwd: naraDir,
    stdio: 'inherit',
    env: {
      ...process.env,
      // A shell that exports NODE_ENV=development would otherwise ship development React and
      // the dev-only demo runtime in this production bundle.
      NODE_ENV: 'production',
      NARA_BUILD_TARGET: target,
      NARA_BUILD_VERSION: buildVersion,
    },
  });
}

function toPublicPath(relPath) {
  return relPath.startsWith('/') ? relPath : `/${relPath}`;
}

function collectTransitiveManifestAssets(manifest, rootKey) {
  const visitedKeys = new Set();
  const jsFiles = [];
  const cssFiles = [];
  const assetFiles = [];

  const visit = (key) => {
    if (!key || visitedKeys.has(key)) return;
    visitedKeys.add(key);
    const chunk = manifest[key];
    if (!chunk) return;
    if (chunk.file) jsFiles.push(chunk.file);
    if (Array.isArray(chunk.css)) {
      for (const css of chunk.css) {
        if (!cssFiles.includes(css)) cssFiles.push(css);
      }
    }
    if (Array.isArray(chunk.assets)) {
      for (const asset of chunk.assets) {
        if (!assetFiles.includes(asset)) assetFiles.push(asset);
      }
    }
    if (Array.isArray(chunk.imports)) {
      for (const imp of chunk.imports) visit(imp);
    }
    if (Array.isArray(chunk.dynamicImports)) {
      for (const dyn of chunk.dynamicImports) visit(dyn);
    }
  };

  visit(rootKey);
  return { jsFiles, cssFiles, assetFiles };
}

/** Chunks the entry needs before it can run: its static imports, transitively. */
function collectStaticImportFiles(manifest, rootKey) {
  const visitedKeys = new Set();
  const files = [];
  const visit = (key) => {
    if (!key || visitedKeys.has(key)) return;
    visitedKeys.add(key);
    const chunk = manifest[key];
    if (!chunk) return;
    if (chunk.file) files.push(chunk.file);
    if (Array.isArray(chunk.imports)) {
      for (const imp of chunk.imports) visit(imp);
    }
  };
  visit(rootKey);
  return files;
}

const VENDOR_CHUNK_RE = /(^|\/)vendor-[^/]*\.js$/;

/**
 * Vendor chunks stay cached across app-only deploys because their content hash is stable, and a
 * chunk's hash covers the file names of everything it imports. A vendor chunk that imported an
 * app chunk would therefore get a new hash on every UI edit.
 */
function assertVendorChunksAreSelfContained(manifest) {
  for (const chunk of Object.values(manifest)) {
    if (!chunk?.file || !VENDOR_CHUNK_RE.test(chunk.file)) continue;
    for (const impKey of chunk.imports ?? []) {
      const impFile = manifest[impKey]?.file;
      if (impFile && !VENDOR_CHUNK_RE.test(impFile)) {
        throw new Error(
          `UI vendor chunk ${chunk.file} imports app chunk ${impFile}; vendor chunks may only import other vendor chunks (see createUiVendorChunks in web/vite.config.ts).`,
        );
      }
    }
  }
}

function findEntryKey(manifest, predicate, label) {
  const match = Object.entries(manifest).find(([key, chunk]) => chunk?.isEntry && predicate(key, chunk));
  if (!match) {
    throw new Error(`Could not locate ${label} entry in Vite manifest`);
  }
  return match[0];
}

function hashFiles(prefix, relPaths) {
  const hash = createHash('sha256');
  hash.update(prefix);
  const sorted = [...new Set(relPaths)].sort();
  for (const rel of sorted) {
    const abs = path.join(outDir, rel);
    hash.update(rel);
    hash.update('\0');
    hash.update(fs.readFileSync(abs));
    hash.update('\n');
  }
  return hash.digest('hex').slice(0, 16);
}

function findHashedCoreWasmRelPath() {
  const assetsDir = path.join(outDir, 'assets');
  if (!fs.existsSync(assetsDir)) {
    throw new Error(`Missing assets directory at ${assetsDir}`);
  }
  const matches = fs
    .readdirSync(assetsDir)
    .filter((name) => /^core-[0-9a-f]+\.wasm$/i.test(name))
    .sort();
  if (matches.length === 0) {
    throw new Error(`Missing hashed core-<hash>.wasm in ${assetsDir}`);
  }
  return path.posix.join('assets', matches[0]);
}

function escapeHtmlAttr(value) {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function main() {
  const buildVersion = resolveBuildVersion();
  const contractVersion = readShellContractVersion();

  console.log(`[nara-build] Building UI bundle (version=${buildVersion})...`);
  runViteBuild('ui', buildVersion);

  console.log(`[nara-build] Building Thin Shell bundle (version=${buildVersion})...`);
  runViteBuild('shell', buildVersion);

  const uiManifestPath = path.join(outDir, '.ui-manifest.json');
  const shellManifestPath = path.join(outDir, '.shell-manifest.json');
  const uiManifest = JSON.parse(fs.readFileSync(uiManifestPath, 'utf8'));
  const shellManifest = JSON.parse(fs.readFileSync(shellManifestPath, 'utf8'));

  const uiEntryKey = findEntryKey(uiManifest, (key) => key.endsWith('ui-entry.tsx'), 'UI');
  const shellEntryKey = findEntryKey(shellManifest, (key) => key.endsWith('index.html'), 'Shell');

  // Guard: shell bundle must not pull in React UI entry, App.tsx, or React runtime.
  for (const [key, chunk] of Object.entries(shellManifest)) {
    if (key.includes('ui-entry') || key.includes('App.tsx') || chunk?.src?.includes('ui-entry')) {
      throw new Error(`Thin Shell build unexpectedly pulled in UI module: ${key}`);
    }
  }

  assertVendorChunksAreSelfContained(uiManifest);

  const uiEntryChunk = uiManifest[uiEntryKey];
  const uiAssets = collectTransitiveManifestAssets(uiManifest, uiEntryKey);
  const shellAssets = collectTransitiveManifestAssets(shellManifest, shellEntryKey);
  for (const rel of shellAssets.jsFiles) {
    const js = fs.readFileSync(path.join(outDir, rel), 'utf8');
    if (js.includes('createRoot') || js.includes('useSyncExternalStore')) {
      throw new Error(`Thin Shell chunk unexpectedly bundled React runtime: ${rel}`);
    }
  }
  const coreWasmRelPath = findHashedCoreWasmRelPath();

  // Hash shell HTML BEFORE injecting per-build __NARA_BOOT__ / UI preload tags so HTML-only
  // deploys (meta tags, inline boot script, boot skeleton CSS) bump runtimeVersion and trigger a
  // full reload, while UI-only deploys keep runtimeVersion byte-identical.
  const indexHtmlPath = path.join(outDir, 'index.html');
  const indexHtml = fs.readFileSync(indexHtmlPath, 'utf8');
  if (!indexHtml.includes('</head>')) {
    throw new Error(`Unexpected dist/web/index.html: missing </head>`);
  }

  const runtimeVersion = hashFiles(
    `nara-shell-contract:${contractVersion}\n`,
    ['index.html', ...shellAssets.jsFiles, ...shellAssets.cssFiles, coreWasmRelPath],
  );
  const uiVersion = hashFiles(
    `nara-ui-bundle:\n`,
    [...uiAssets.jsFiles, ...uiAssets.cssFiles, ...uiAssets.assetFiles],
  );

  const uiBundleManifest = {
    entry: toPublicPath(uiEntryChunk.file),
    css: uiAssets.cssFiles.map(toPublicPath),
  };

  const bootConfig = {
    version: buildVersion,
    runtimeVersion,
    uiVersion,
    ui: uiBundleManifest,
  };

  // Inject boot config + preload hints + active UI stylesheets into dist/web/index.html.

  // Preload exactly what first paint needs: the entry and the chunks it statically imports
  // (main UI chunk and vendor chunks). Lazily loaded views and diagram libraries are left out.
  const preloadChunks = collectStaticImportFiles(uiManifest, uiEntryKey).map(toPublicPath);

  const safeBootJson = JSON.stringify(bootConfig).replace(/</g, '\\u003c');
  const injectedHeadTags = [
    `<script>window.__NARA_BOOT__=${safeBootJson};</script>`,
    ...preloadChunks.map(
      (href) => `<link rel="modulepreload" crossorigin href="${escapeHtmlAttr(href)}" />`,
    ),
    ...uiBundleManifest.css.map(
      (href) =>
        `<link rel="stylesheet" crossorigin href="${escapeHtmlAttr(href)}" data-nara-ui-css="active" />`,
    ),
  ].join('\n    ');

  const updatedHtml = indexHtml.replace('</head>', `    ${injectedHeadTags}\n  </head>`);
  fs.writeFileSync(indexHtmlPath, updatedHtml, 'utf8');

  // Emit complete /version.json for passive + active update checks and UI hot-swap.
  const versionPayload = {
    version: buildVersion,
    runtimeVersion,
    uiVersion,
    ui: uiBundleManifest,
    builtAt: new Date().toISOString(),
  };
  fs.writeFileSync(
    path.join(outDir, 'version.json'),
    JSON.stringify(versionPayload, null, 2) + '\n',
    'utf8',
  );

  // Clean up internal Vite manifests so they are not published as public static assets.
  fs.rmSync(uiManifestPath, { force: true });
  fs.rmSync(shellManifestPath, { force: true });

  console.log(
    `[nara-build] Ready: version=${buildVersion} runtimeVersion=${runtimeVersion} uiVersion=${uiVersion} entry=${uiBundleManifest.entry} css=${uiBundleManifest.css.join(',')}`,
  );
}

main();
