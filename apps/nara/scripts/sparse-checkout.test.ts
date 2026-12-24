import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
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

function parseSparseEntries(rawLines: string[], startIndex: number, baseIndent: number): string[] {
  const entries: string[] = [];
  for (let j = startIndex + 1; j < rawLines.length; j += 1) {
    const line = rawLines[j]!;
    if (line.trim() === '') continue;
    const indent = line.length - line.trimStart().length;
    if (indent <= baseIndent) break;
    entries.push(line.trim());
  }
  return entries;
}

function readWorkflowSparseBlocks(relWorkflowPath: string): string[][] {
  const lines = fs.readFileSync(path.join(repoRoot, relWorkflowPath), 'utf8').replace(/\r\n/g, '\n').split('\n');
  let envSparseBlock: string[] | null = null;
  for (let i = 0; i < lines.length; i += 1) {
    const match = /^(\s*)NARA_SPARSE_PATHS:\s*\|\s*$/.exec(lines[i]!);
    if (!match) continue;
    expect(envSparseBlock, `${relWorkflowPath} must declare at most one NARA_SPARSE_PATHS block`).toBeNull();
    envSparseBlock = parseSparseEntries(lines, i, match[1]!.length);
  }
  const blocks: string[][] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const checkoutMatch = /^(\s*)(?:-\s+)?uses:\s*actions\/checkout@/.exec(lines[i]!);
    if (!checkoutMatch) continue;
    const usesLine = lines[i]!;
    const itemIndent = /^\s*-\s+uses:/.test(usesLine)
      ? usesLine.indexOf('-')
      : checkoutMatch[1]!.length - 2;
    let stepSparse: string[] | null = null;
    for (let j = i + 1; j < lines.length; j += 1) {
      const line = lines[j]!;
      const trimmed = line.trim();
      if (trimmed === '' || trimmed.startsWith('#')) continue;
      const indent = line.length - line.trimStart().length;
      if (indent <= itemIndent) break;
      const literalMatch = /^(\s*)sparse-checkout:\s*\|\s*$/.exec(line);
      if (literalMatch) {
        stepSparse = parseSparseEntries(lines, j, literalMatch[1]!.length);
        break;
      }
      if (/^\s*sparse-checkout:\s*\$\{\{\s*env\.NARA_SPARSE_PATHS\s*\}\}\s*$/.test(line)) {
        expect(envSparseBlock, `${relWorkflowPath}:${j + 1} references missing NARA_SPARSE_PATHS`).not.toBeNull();
        stepSparse = envSparseBlock;
        break;
      }
    }
    expect(stepSparse, `${relWorkflowPath}:${i + 1} checkout step is missing active sparse-checkout`).not.toBeNull();
    blocks.push(stepSparse!);
  }
  expect(blocks.length, `${relWorkflowPath} must contain at least one checkout step`).toBeGreaterThan(0);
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

function collectWorkerRuntimeFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectWorkerRuntimeFiles(fullPath));
      continue;
    }
    if (!entry.isFile() || !entry.name.endsWith('.ts')) continue;
    if (entry.name.endsWith('.test.ts') || entry.name === 'draftSyncTestHarness.ts') continue;
    files.push(fullPath);
  }
  return files.sort();
}

function collectNonRelativeSpecifiers(filePath: string, source: string): string[] {
  const sourceFile = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true);
  const specifiers: string[] = [];
  const record = (specifier: string) => {
    if (!specifier.startsWith('./') && !specifier.startsWith('../')) {
      specifiers.push(specifier);
    }
  };
  const visit = (node: ts.Node) => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      record(node.moduleSpecifier.text);
    } else if (ts.isCallExpression(node) && node.arguments.length > 0) {
      const firstArg = node.arguments[0]!;
      const isDynamicImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
      const isRequire = ts.isIdentifier(node.expression) && node.expression.text === 'require';
      if ((isDynamicImport || isRequire) && ts.isStringLiteral(firstArg)) {
        record(firstArg.text);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return specifiers;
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

  it('keeps worker runtime free of external imports while nara-deploy skips dependency installation', () => {
    const deployWorkflow = fs.readFileSync(path.join(repoRoot, '.github/workflows/nara-deploy.yml'), 'utf8');
    if (!/install-deps:\s*['"]?false['"]?/.test(deployWorkflow)) return;
    const workerDir = path.join(repoRoot, 'apps/nara/worker');
    const files = collectWorkerRuntimeFiles(workerDir);
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const rel = path.relative(repoRoot, file);
      const source = fs.readFileSync(file, 'utf8');
      expect(
        collectNonRelativeSpecifiers(file, source),
        `${rel} imports external packages; set install-deps: 'true' on nara-deploy deploy job`,
      ).toEqual([]);
    }
  });
});
