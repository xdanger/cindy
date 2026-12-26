import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveNaraBuildVersion } from './buildVersion.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const naraDir = path.resolve(__dirname, '..');
const distRoot = path.join(naraDir, 'dist');
const outDir = path.join(distRoot, 'web');
const shellHostSourcePath = path.join(naraDir, 'web', 'src', 'shellHost.ts');
const require = createRequire(import.meta.url);
const vitePkgPath = require.resolve('vite/package.json');
const vitePkg = JSON.parse(fs.readFileSync(vitePkgPath, 'utf8'));
const viteBinRel = typeof vitePkg.bin === 'string' ? vitePkg.bin : vitePkg.bin?.vite;
if (!viteBinRel) {
  throw new Error(`Could not locate Vite CLI entry in ${vitePkgPath}`);
}
const viteCliPath = path.resolve(path.dirname(vitePkgPath), viteBinRel);

const localBuild = process.argv.includes('--local');

function resolveBuildVersion() {
  return resolveNaraBuildVersion('production', naraDir);
}

function readShellContractVersion() {
  const source = fs.readFileSync(shellHostSourcePath, 'utf8');
  const match = /export const SHELL_CONTRACT_VERSION\s*=\s*(\d+)\s*;/.exec(source);
  if (!match) {
    throw new Error(`Could not parse SHELL_CONTRACT_VERSION from ${shellHostSourcePath}`);
  }
  return Number(match[1]);
}

function startViteBuild(target, buildVersion, targetOutDir) {
  const child = spawn(process.execPath, [viteCliPath, 'build', '--config', 'web/vite.config.ts'], {
    cwd: naraDir,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      NODE_ENV: 'production',
      NARA_BUILD_TARGET: target,
      NARA_BUILD_VERSION: buildVersion,
      NARA_OUT_DIR: targetOutDir,
      ...(localBuild ? { NARA_LOCAL_BUILD: '1' } : {}),
    },
  });
  const stdoutChunks = [];
  const stderrChunks = [];
  child.stdout.on('data', (chunk) => stdoutChunks.push(chunk));
  child.stderr.on('data', (chunk) => stderrChunks.push(chunk));
  const flush = () => {
    const stdout = Buffer.concat(stdoutChunks);
    const stderr = Buffer.concat(stderrChunks);
    if (stdout.length > 0) process.stdout.write(stdout);
    if (stderr.length > 0) process.stderr.write(stderr);
  };
  const done = new Promise((resolve, reject) => {
    child.once('error', (error) => reject({ target, error, flush }));
    child.once('close', (code, signal) => {
      if (code === 0) {
        resolve({ target, flush });
        return;
      }
      const detail = signal ? `signal ${signal}` : `exit code ${code}`;
      reject({ target, error: new Error(`Vite ${target} build failed with ${detail}`), flush });
    });
  });
  return { child, done };
}

function terminateChild(child) {
  if (child.exitCode === null && child.signalCode === null) {
    child.kill('SIGTERM');
  }
}

async function runParallelViteBuilds(buildVersion, uiStageDir, shellStageDir) {
  console.log(`[nara-build] Building UI and Thin Shell bundles in parallel (version=${buildVersion})...`);
  const ui = startViteBuild('ui', buildVersion, uiStageDir);
  const shell = startViteBuild('shell', buildVersion, shellStageDir);
  const terminateBoth = () => {
    terminateChild(ui.child);
    terminateChild(shell.child);
  };
  let interruptedSignal = null;
  const onSignal = (signal) => {
    interruptedSignal = signal;
    terminateBoth();
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  let firstFailure = null;
  const onFailure = (failure, sibling) => {
    if (!firstFailure) {
      firstFailure = failure;
    }
    terminateChild(sibling);
  };
  ui.done.catch((failure) => onFailure(failure, shell.child));
  shell.done.catch((failure) => onFailure(failure, ui.child));
  try {
    const results = await Promise.allSettled([ui.done, shell.done]);
    for (const result of results) {
      if (result.status === 'fulfilled') {
        result.value.flush();
      } else {
        result.reason.flush?.();
      }
    }
    if (interruptedSignal) {
      throw new Error(`Build interrupted by ${interruptedSignal}`);
    }
    if (firstFailure) {
      throw firstFailure.error ?? firstFailure;
    }
  } finally {
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
  }
}

function mergeBuildOutput(sourceDir, targetDir, relPrefix = '') {
  const entries = fs.readdirSync(sourceDir).sort();
  for (const name of entries) {
    const srcPath = path.join(sourceDir, name);
    const destPath = path.join(targetDir, name);
    const relPath = relPrefix ? `${relPrefix}/${name}` : name;
    const srcStat = fs.lstatSync(srcPath);
    if (srcStat.isSymbolicLink()) {
      throw new Error(`Unexpected symlink in build output: ${relPath}`);
    }
    const destExists = fs.existsSync(destPath);
    if (srcStat.isDirectory()) {
      if (destExists) {
        const destStat = fs.lstatSync(destPath);
        if (destStat.isSymbolicLink() || !destStat.isDirectory()) {
          throw new Error(`Build output path collision between directory and file: ${relPath}`);
        }
      } else {
        fs.mkdirSync(destPath, { recursive: true });
      }
      mergeBuildOutput(srcPath, destPath, relPath);
      continue;
    }
    if (!srcStat.isFile()) {
      throw new Error(`Unsupported entry type in build output: ${relPath}`);
    }
    if (!destExists) {
      fs.copyFileSync(srcPath, destPath);
      continue;
    }
    const destStat = fs.lstatSync(destPath);
    if (destStat.isSymbolicLink() || !destStat.isFile()) {
      throw new Error(`Build output path collision between file and directory: ${relPath}`);
    }
    if (Buffer.compare(fs.readFileSync(srcPath), fs.readFileSync(destPath)) !== 0) {
      throw new Error(`Conflicting build output content between UI and Thin Shell: ${relPath}`);
    }
  }
}

function swapDirectoryIntoPlace(stagedDir, destinationDir) {
  const hadExisting = fs.existsSync(destinationDir);
  const backupDir = hadExisting ? `${destinationDir}.prev-${process.pid}-${Date.now()}` : null;
  if (backupDir) {
    fs.renameSync(destinationDir, backupDir);
  }
  try {
    fs.renameSync(stagedDir, destinationDir);
  } catch (error) {
    if (backupDir && fs.existsSync(backupDir) && !fs.existsSync(destinationDir)) {
      fs.renameSync(backupDir, destinationDir);
    }
    throw error;
  }
  if (backupDir) {
    fs.rmSync(backupDir, { recursive: true, force: true });
  }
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

function hashFiles(rootDir, prefix, relPaths) {
  const hash = createHash('sha256');
  hash.update(prefix);
  const sorted = [...new Set(relPaths)].sort();
  for (const rel of sorted) {
    const abs = path.join(rootDir, rel);
    hash.update(rel);
    hash.update('\0');
    hash.update(fs.readFileSync(abs));
    hash.update('\n');
  }
  return hash.digest('hex').slice(0, 16);
}

function findHashedCoreWasmRelPath(rootDir) {
  const assetsDir = path.join(rootDir, 'assets');
  if (!fs.existsSync(assetsDir)) {
    throw new Error(`Missing assets directory at ${assetsDir}`);
  }
  const matches = fs
    .readdirSync(assetsDir)
    .filter((name) => /^core-[0-9a-f]+\.wasm$/i.test(name))
    .sort();
  if (matches.length !== 1) {
    throw new Error(`Expected exactly one hashed core-<hash>.wasm in ${assetsDir}, found ${matches.length}`);
  }
  return path.posix.join('assets', matches[0]);
}

function escapeHtmlAttr(value) {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

async function main() {
  const buildVersion = resolveBuildVersion();
  const contractVersion = readShellContractVersion();
  fs.mkdirSync(distRoot, { recursive: true });
  const uiStageDir = fs.mkdtempSync(path.join(distRoot, '.stage-ui-'));
  const shellStageDir = fs.mkdtempSync(path.join(distRoot, '.stage-shell-'));
  const mergedStageDir = fs.mkdtempSync(path.join(distRoot, '.stage-web-'));

  try {
    await runParallelViteBuilds(buildVersion, uiStageDir, shellStageDir);
    mergeBuildOutput(uiStageDir, mergedStageDir);
    mergeBuildOutput(shellStageDir, mergedStageDir);

    const uiManifestPath = path.join(mergedStageDir, '.ui-manifest.json');
    const shellManifestPath = path.join(mergedStageDir, '.shell-manifest.json');
    const uiManifest = JSON.parse(fs.readFileSync(uiManifestPath, 'utf8'));
    const shellManifest = JSON.parse(fs.readFileSync(shellManifestPath, 'utf8'));

    const uiEntryKey = findEntryKey(uiManifest, (key) => key.endsWith('ui-entry.tsx'), 'UI');
    const shellEntryKey = findEntryKey(shellManifest, (key) => key.endsWith('index.html'), 'Shell');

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
      const js = fs.readFileSync(path.join(mergedStageDir, rel), 'utf8');
      if (js.includes('createRoot') || js.includes('useSyncExternalStore')) {
        throw new Error(`Thin Shell chunk unexpectedly bundled React runtime: ${rel}`);
      }
    }
    const coreWasmRelPath = findHashedCoreWasmRelPath(mergedStageDir);

    const indexHtmlPath = path.join(mergedStageDir, 'index.html');
    const indexHtml = fs.readFileSync(indexHtmlPath, 'utf8');
    if (!indexHtml.includes('</head>')) {
      throw new Error(`Unexpected dist/web/index.html: missing </head>`);
    }

    const runtimeVersion = hashFiles(
      mergedStageDir,
      `nara-shell-contract:${contractVersion}\n`,
      ['index.html', '_headers', ...shellAssets.jsFiles, ...shellAssets.cssFiles, coreWasmRelPath],
    );
    const uiVersion = hashFiles(
      mergedStageDir,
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

    const versionPayload = {
      version: buildVersion,
      runtimeVersion,
      uiVersion,
      ui: uiBundleManifest,
      builtAt: new Date().toISOString(),
    };
    fs.writeFileSync(
      path.join(mergedStageDir, 'version.json'),
      JSON.stringify(versionPayload, null, 2) + '\n',
      'utf8',
    );

    fs.rmSync(uiManifestPath, { force: true });
    fs.rmSync(shellManifestPath, { force: true });
    fs.chmodSync(mergedStageDir, 0o755);

    swapDirectoryIntoPlace(mergedStageDir, outDir);

    console.log(
      `[nara-build] Ready: version=${buildVersion} runtimeVersion=${runtimeVersion} uiVersion=${uiVersion} entry=${uiBundleManifest.entry} css=${uiBundleManifest.css.join(',')}`,
    );
  } finally {
    fs.rmSync(uiStageDir, { recursive: true, force: true });
    fs.rmSync(shellStageDir, { recursive: true, force: true });
    fs.rmSync(mergedStageDir, { recursive: true, force: true });
  }
}

await main();
