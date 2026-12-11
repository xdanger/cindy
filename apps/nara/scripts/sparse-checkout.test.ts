import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const workflowPaths = [
  '.github/workflows/nara-ci.yml',
  '.github/workflows/nara-deploy.yml',
];
const requiredSupportEntries = [
  '/package.json',
  '/pnpm-lock.yaml',
  '/pnpm-workspace.yaml',
  '/.npmrc',
  '/.github/actions/nara-setup/',
  '/.github/workflows/nara-ci.yml',
  '/.github/workflows/nara-deploy.yml',
  '/apps/*/package.json',
  '/apps/mobile/modules/*/package.json',
  '/packages/*/package.json',
  '/dependency-patches/',
  '/i18n/glossary.json',
  '/scripts/shared/glossary-rules.mjs',
];

function extractYamlBlockScalars(source: string, keyPattern: RegExp): string[][] {
  const lines = source.replace(/\r\n/g, '\n').split('\n');
  const blocks: string[][] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const match = keyPattern.exec(lines[i]!);
    if (!match) continue;
    const baseIndent = match[1]!.length;
    const entries: string[] = [];
    for (let j = i + 1; j < lines.length; j += 1) {
      const line = lines[j]!;
      if (line.trim() === '') continue;
      const indent = line.length - line.trimStart().length;
      if (indent <= baseIndent) break;
      entries.push(line.trim());
    }
    blocks.push(entries);
  }
  return blocks;
}

function readWorkflowSparseBlocks(relWorkflowPath: string): string[][] {
  const content = fs.readFileSync(path.join(repoRoot, relWorkflowPath), 'utf8');
  const literalBlocks = extractYamlBlockScalars(content, /^(\s*)sparse-checkout:\s*\|\s*$/);
  const envBlocks = extractYamlBlockScalars(content, /^(\s*)NARA_SPARSE_PATHS:\s*\|\s*$/);
  const blocks = [...literalBlocks, ...envBlocks];
  expect(blocks.length, `${relWorkflowPath} must declare a sparse-checkout block`).toBeGreaterThan(0);
  if (envBlocks.length === 0) {
    const checkoutSteps = content.match(/uses:\s*actions\/checkout@/g) ?? [];
    expect(literalBlocks.length, `${relWorkflowPath} checkout steps must each define sparse-checkout`).toBe(
      checkoutSteps.length,
    );
  }
  return blocks;
}

function collectNaraWorkspaceClosure(): string[] {
  const manifests = new Map<string, { relDir: string; json: Record<string, unknown> }>();
  for (const parent of ['apps', 'packages']) {
    const parentDir = path.join(repoRoot, parent);
    for (const entry of fs.readdirSync(parentDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const pkgPath = path.join(parentDir, entry.name, 'package.json');
      if (!fs.existsSync(pkgPath)) continue;
      const json = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as Record<string, unknown>;
      if (typeof json.name === 'string') {
        manifests.set(json.name, { relDir: `${parent}/${entry.name}`, json });
      }
    }
  }
  const visited = new Set<string>();
  const visit = (pkgName: string) => {
    if (visited.has(pkgName)) return;
    const pkg = manifests.get(pkgName);
    if (!pkg) return;
    visited.add(pkgName);
    for (const field of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
      const deps = pkg.json[field];
      if (!deps || typeof deps !== 'object') continue;
      for (const [depName, specifier] of Object.entries(deps as Record<string, unknown>)) {
        if (typeof specifier === 'string' && specifier.startsWith('workspace:')) {
          visit(depName);
        }
      }
    }
  };
  visit('@cindy/nara');
  return [...visited].map((name) => manifests.get(name)!.relDir).sort();
}

function collectLocalFileDependencyManifests(): string[] {
  const results = new Set<string>();
  for (const parent of ['apps', 'packages']) {
    const parentDir = path.join(repoRoot, parent);
    for (const entry of fs.readdirSync(parentDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const pkgPath = path.join(parentDir, entry.name, 'package.json');
      if (!fs.existsSync(pkgPath)) continue;
      const json = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as Record<string, unknown>;
      for (const field of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
        const deps = json[field];
        if (!deps || typeof deps !== 'object') continue;
        for (const specifier of Object.values(deps as Record<string, unknown>)) {
          if (typeof specifier !== 'string' || !specifier.startsWith('file:')) continue;
          const rawTarget = specifier.slice('file:'.length);
          if (/\.(?:tgz|tar\.gz|tar)$/i.test(rawTarget)) continue;
          const targetDir = path.posix.normalize(path.posix.join(parent, entry.name, rawTarget));
          results.add(`/${targetDir}/package.json`);
        }
      }
    }
  }
  return [...results].sort();
}

function sparseEntryCoversFile(entry: string, anchoredFilePath: string): boolean {
  if (entry.startsWith('!')) return false;
  if (entry === anchoredFilePath) return true;
  if (entry.endsWith('/') && anchoredFilePath.startsWith(entry)) return true;
  if (!entry.includes('*')) return false;
  const escaped = entry.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]+');
  return new RegExp(`^${escaped}$`).test(anchoredFilePath);
}

describe('Nara CI sparse-checkout closure', () => {
  it('stays synchronized across nara workflows and covers every transitive workspace package', () => {
    const allBlocks = workflowPaths.flatMap((workflowPath) =>
      readWorkflowSparseBlocks(workflowPath).map((entries) => ({ workflowPath, entries })),
    );
    const baseline = allBlocks[0]!.entries;
    for (const block of allBlocks.slice(1)) {
      expect(block.entries, `${block.workflowPath} sparse-checkout drifted from ${allBlocks[0]!.workflowPath}`).toEqual(
        baseline,
      );
    }
    for (const entry of requiredSupportEntries) {
      expect(baseline).toContain(entry);
    }
    const closure = collectNaraWorkspaceClosure();
    expect(closure).toContain('apps/nara');
    for (const relDir of closure) {
      expect(baseline, `missing workspace directory /${relDir}/`).toContain(`/${relDir}/`);
      expect(baseline).not.toContain(`!/${relDir}/`);
    }
    for (const manifestPath of collectLocalFileDependencyManifests()) {
      expect(
        baseline.some((entry) => sparseEntryCoversFile(entry, manifestPath)),
        `missing local file dependency manifest ${manifestPath}`,
      ).toBe(true);
    }
  });
});
