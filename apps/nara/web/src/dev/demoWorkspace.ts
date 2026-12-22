import type { TurnChangeKind, TurnFileDiff } from '../net/gitReview';
import { parsePatchBody, patchedFile } from '../workspace/lineDiff';
import { DEMO_FILE_TEXT } from './demoFiles';

type DemoRecord = Record<string, unknown>;

const PLAIN_FOLDERS = new Set(['/workspace/runcindy-docs']);

const CINDY_FILES: readonly string[] = [
  'AGENTS.md',
  'README.md',
  'package.json',
  'pnpm-workspace.yaml',
  'apps/nara/package.json',
  'apps/nara/web/index.html',
  'apps/nara/web/src/App.tsx',
  'apps/nara/web/src/main.tsx',
  'apps/nara/web/src/styles.css',
  'apps/nara/web/src/components/NavTabs.tsx',
  'apps/nara/web/src/components/SessionResourceCards.tsx',
  'apps/nara/web/src/components/ThreadSidebar.tsx',
  'apps/nara/web/src/components/ThreadView.tsx',
  'apps/nara/web/src/styles/sidebar.css',
  'apps/nara/web/src/styles/system-cards.css',
  'apps/nara/web/src/styles/tokens.css',
  'apps/nara/web/src/i18n/en.ts',
  'apps/nara/web/src/i18n/zh-CN.ts',
  'apps/nara/web/public/sidebar-empty.png',
  'apps/nara/worker/src/index.ts',
  'apps/nara/worker/src/session.ts',
  'docs/e2ee-architecture.md',
  'docs/release-notes.txt',
  'docs/走查记录.md',
  'data/latency.csv',
  'data/issues.csv',
  'data/relay.log',
  'reports/handshake.html',
  'reports/relay-topology.drawio',
  'scripts/verify-handshake.ts',
  'scripts/release.sh',
];

const OTHER_FILES: readonly string[] = [
  'README.md',
  'index.md',
  'guides/getting-started.md',
  'guides/devices.md',
  'data/issues.csv',
];

const EXTRA_TEXT: Readonly<Record<string, string>> = {
  'README.md': '# Cindy\n\nAn assistant that works across your own devices.\n\n```sh\npnpm install\npnpm dev\n```\n',
  'package.json': '{\n  "name": "cindy",\n  "private": true,\n  "scripts": {\n    "dev": "pnpm --filter desktop dev",\n    "test": "vitest run"\n  }\n}\n',
  'pnpm-workspace.yaml': 'packages:\n  - apps/*\n  - packages/*\n',
  'index.html': '<!doctype html>\n<html lang="en">\n  <body>\n    <div id="root"></div>\n    <script type="module" src="/src/main.tsx"></script>\n  </body>\n</html>\n',
  'App.tsx': "import { ThreadSidebar } from './components/ThreadSidebar';\nimport { ThreadView } from './components/ThreadView';\n\nexport function App() {\n  return (\n    <main className=\"nara-shell\">\n      <ThreadSidebar />\n      <ThreadView />\n    </main>\n  );\n}\n",
  'main.tsx': "import { createRoot } from 'react-dom/client';\nimport { App } from './App';\n\ncreateRoot(document.getElementById('root')!).render(<App />);\n",
  'NavTabs.tsx': "export function NavTabs({ active }: { active: string }) {\n  return <nav className=\"nara-nav-tabs\" data-active={active} />;\n}\n",
  'SessionResourceCards.tsx': "import { useI18n } from '../i18n';\n\nexport function SessionResourceCards() {\n  const { t } = useI18n();\n  return <section aria-label={t('sessionResource.title')} />;\n}\n",
  'ThreadSidebar.tsx': "import { useMemo } from 'react';\nimport { groupThreads } from '../threadGroups';\nimport type { UnifiedThread } from '../types';\n\nexport function ThreadSidebar({ threads }: { threads: UnifiedThread[] }) {\n  const groups = useMemo(() => groupThreads(threads), [threads]);\n  return (\n    <aside className=\"nara-sidebar\">\n      {groups.map((group) => (\n        <section key={group.id}>{group.label}</section>\n      ))}\n    </aside>\n  );\n}\n",
  'sidebar.css': '.nara-sidebar {\n  display: flex;\n  flex-direction: column;\n  gap: 4px;\n}\n\n.nara-sidebar-time {\n  color: var(--nara-fg-secondary);\n}\n',
  'system-cards.css': '.nara-syscard {\n  border: 1px solid var(--nara-border);\n  border-radius: 12px;\n}\n',
  'tokens.css': ':root {\n  --nara-fg: #1c1c1e;\n  --nara-fg-muted: #6e6e73;\n}\n',
  'en.ts': "export const en = {\n  'sidebar.empty': 'Nothing here yet',\n} as const;\n",
  'zh-CN.ts': "export const zhCN = {\n  'sidebar.empty': '这里还没有内容',\n};\n",
  'index.ts': "export default {\n  fetch: () => new Response('ok'),\n};\n",
  'session.ts': 'export interface Session {\n  id: string;\n  expiresAt: number;\n}\n',
  'release.sh': '#!/usr/bin/env bash\nset -euo pipefail\n\npnpm build\npnpm test\n',
  'index.md': '# Docs\n\nStart with [Getting started](guides/getting-started.md).\n',
  'getting-started.md': '# Getting started\n\n1. Install Cindy on a computer.\n2. Sign in here with the same account.\n',
  'devices.md': '# Devices\n\nA device shows up as soon as it is online.\n',
};

function basename(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1);
}

function textFor(relPath: string): string {
  return DEMO_FILE_TEXT[basename(relPath)] ?? EXTRA_TEXT[basename(relPath)] ?? '';
}

export function demoWorkspaceFileText(url: string): string | null {
  if (!url.startsWith('xdt-file://')) return null;
  try {
    return EXTRA_TEXT[basename(new URL(url).searchParams.get('path') ?? '')] ?? null;
  } catch {
    return null;
  }
}

function textDiff(
  path: string,
  patch: string,
  status: TurnChangeKind = 'modified',
  oldPath: string | null = null,
): TurnFileDiff {
  const file = patchedFile(path, status, parsePatchBody(patch), null);
  return {
    id: path,
    path,
    oldPath,
    status,
    kind: 'text',
    additions: file.additions,
    deletions: file.deletions,
    isBinary: false,
    isTooLarge: false,
    rawPatch: patch,
    hunks: file.hunks,
    error: null,
  };
}

function binaryDiff(path: string): TurnFileDiff {
  return {
    ...textDiff(path, '', 'added'),
    kind: 'binary',
    isBinary: true,
  };
}

const SIDEBAR_CSS = textDiff(
  'apps/nara/web/src/styles/sidebar.css',
  [
    '@@ -118,10 +118,13 @@ .nara-sidebar-row {',
    ' .nara-sidebar-row {',
    '   display: flex;',
    '-  gap: 10px;',
    '-  border-radius: 6px;',
    '+  gap: 8px;',
    '+  border-radius: 9px;',
    ' }',
    ' ',
    ' .nara-sidebar-time {',
    '-  color: var(--nara-fg-muted);',
    '+  color: var(--nara-fg-secondary);',
    '+  font-variant-numeric: tabular-nums;',
    ' }',
    '@@ -204,4 +207,8 @@ .nara-sidebar-divider {',
    ' .nara-sidebar-divider {',
    '   width: 1px;',
    '+  transition: background-color 0.16s ease;',
    ' }',
    '+',
    '+.nara-sidebar-divider:hover {',
    '+  background: var(--nara-border-strong);',
    '+}',
  ].join('\n'),
);

const SIDEBAR_TSX = textDiff(
  'apps/nara/web/src/components/ThreadSidebar.tsx',
  [
    '@@ -41,9 +41,10 @@ export function ThreadSidebar({ threads, onOpen }: ThreadSidebarProps) {',
    '   const groups = useMemo(() => groupThreads(threads), [threads]);',
    '-  const [collapsed, setCollapsed] = useState<string[]>([]);',
    '+  const [collapsed, setCollapsed] = useStoredSet(\'sidebar-collapsed\');',
    ' ',
    '   return (',
    '-    <aside className="nara-sidebar">',
    '+    <aside className="nara-sidebar" aria-label={t(\'sidebar.title\')}>',
    '       {groups.map((group) => (',
    '-        <Group key={group.id} group={group} onOpen={onOpen} />',
    '+        <Group key={group.id} group={group} collapsed={collapsed.has(group.id)} onOpen={onOpen} />',
    '+        /* the count now sits next to the chevron, so a folded group still says how many tasks it holds */',
    '       ))}',
  ].join('\n'),
);

const RENAMED = textDiff(
  'apps/nara/web/src/components/NavTabs.tsx',
  [
    '@@ -1,3 +1,3 @@',
    '-export function TopTabs({ active }: { active: string }) {',
    '+export function NavTabs({ active }: { active: string }) {',
    '   return <nav className="nara-nav-tabs" data-active={active} />;',
    ' }',
  ].join('\n'),
  'renamed',
  'apps/nara/web/src/components/TopTabs.tsx',
);

const UNTRACKED = textDiff(
  'docs/走查记录.md',
  ['@@ -0,0 +1,4 @@', '+# 走查记录', '+', '+- 登录页主按钮对比度不足', '+- 设置页分组间距不一致'].join('\n'),
  'untracked',
);

const REMOVED = textDiff(
  'apps/nara/web/src/styles/legacy-tabs.css',
  ['@@ -1,4 +0,0 @@', '-.nara-top-tabs {', '-  display: grid;', '-  gap: 12px;', '-}'].join('\n'),
  'deleted',
);

const TOKENS = textDiff(
  'apps/nara/web/src/styles/tokens.css',
  [
    '@@ -58,5 +58,5 @@ [data-theme="dark"] {',
    '   --nara-fg: #f2f2f4;',
    '-  --nara-fg-muted: #6f6f78;',
    '+  --nara-fg-muted: #8b8b95;',
    '   --nara-border: #2b2b31;',
  ].join('\n'),
);

const LONG_TABLE = textDiff(
  'apps/nara/web/src/i18n/en.ts',
  [
    '@@ -0,0 +1,520 @@',
    ...Array.from({ length: 520 }, (_, index) => `+  'sidebar.label.${index + 1}': 'Label ${index + 1}',`),
  ].join('\n'),
  'modified',
);

const RELEASE_SCRIPT = textDiff(
  'scripts/release.sh',
  ['@@ -2,4 +2,5 @@', ' set -euo pipefail', ' ', ' pnpm build', '+pnpm check:i18n', ' pnpm test'].join('\n'),
);

const ALL_DIFFS = [SIDEBAR_CSS, SIDEBAR_TSX, RENAMED, UNTRACKED, REMOVED, TOKENS, LONG_TABLE, RELEASE_SCRIPT];
const PICTURE = binaryDiff('apps/nara/web/public/sidebar-empty.png');

function summaryOf(diff: TurnFileDiff): DemoRecord {
  const { path, oldPath, status, additions, deletions } = diff;
  return { path, oldPath, status, additions, deletions };
}

const COMMITS: ReadonlyArray<{ oid: string; title: string; age: number; diffs: TurnFileDiff[] }> = [
  { oid: '9f3c1d7ab2', title: 'Raise muted text contrast in dark mode', age: 52 * 60, diffs: [TOKENS] },
  { oid: '41be0c8e55', title: 'Rename TopTabs to NavTabs and drop its old styles', age: 3 * 3600, diffs: [RENAMED, REMOVED] },
  { oid: 'c07a92f310', title: 'Check translations before a release', age: 26 * 3600, diffs: [RELEASE_SCRIPT] },
];

function scopeFor(workingDir: string): DemoRecord {
  const main = workingDir === '/workspace/cindy';
  return {
    repoRoot: workingDir,
    branch: main ? 'main' : `cindy/${basename(workingDir)}`,
    headOid: `${COMMITS[0]!.oid}0000`,
    aheadBehind: main
      ? { ahead: 0, behind: 2, upstream: 'origin/main' }
      : { ahead: COMMITS.length, behind: 1, upstream: 'origin/main' },
    disabledReason: null,
  };
}

function gitReview(op: string, payload: DemoRecord, workingDir: string | null): unknown {
  if (!workingDir || PLAIN_FOLDERS.has(workingDir)) {
    return op === 'summary'
      ? { totalFiles: 0, disabledReason: 'non-git' }
      : { scope: { repoRoot: null, disabledReason: 'non-git' } };
  }
  const scope = scopeFor(workingDir);
  const busy = workingDir.startsWith('/workspace/cindy/');
  const unstaged = busy ? [SIDEBAR_CSS, SIDEBAR_TSX, PICTURE, UNTRACKED] : [];
  const staged = busy ? [RENAMED] : [];
  switch (op) {
    case 'summary':
      return { totalFiles: busy ? unstaged.length + staged.length + 1 : 0, disabledReason: null };
    case 'get':
      return {
        scope,
        status: { files: [] },
        diffs: {
          unstaged,
          staged,
          capped: busy ? { unstaged: { files: [summaryOf(LONG_TABLE)] } } : undefined,
        },
      };
    case 'branch-diff': {
      const diffs = busy ? [TOKENS, RENAMED, REMOVED, RELEASE_SCRIPT] : [];
      return {
        scope,
        baseRef: typeof payload.baseRef === 'string' ? payload.baseRef : 'origin/main',
        candidates: [
          { refName: 'origin/main', shortName: 'main' },
          { refName: 'origin/nara', shortName: 'nara' },
        ],
        diffs: payload.baseRef === 'origin/nara' ? diffs.slice(0, 1) : diffs,
        warning: null,
      };
    }
    case 'commits':
      return {
        scope,
        baseRef: 'origin/main',
        commits: busy
          ? COMMITS.map(({ oid, title, age }) => ({
              oid,
              shortOid: oid.slice(0, 7),
              title,
              authorTime: Math.floor(Date.now() / 1000) - age,
            }))
          : [],
      };
    case 'commit-diff':
      return { scope, diffs: COMMITS.find((commit) => commit.oid === payload.oid)?.diffs ?? [] };
    case 'file-diff':
      return { scope, diff: ALL_DIFFS.find((diff) => diff.path === payload.path) ?? null };
    default:
      return null;
  }
}

const settle = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export function demoWorkspaceFiles(workdir: string): readonly string[] {
  return workdir.startsWith('/workspace/cindy') ? CINDY_FILES : OTHER_FILES;
}

export async function invokeDemoGitReview(
  op: string,
  payload: DemoRecord,
  workingDir: string | null,
): Promise<unknown> {
  await settle(op === 'file-diff' ? 320 : 140);
  return { ok: true, result: gitReview(op, payload, workingDir) };
}

export async function invokeDemoFileBrowser(request: DemoRecord): Promise<unknown> {
  const workdir = typeof request.workdir === 'string' ? request.workdir : '';
  await settle(110);
  const files = workdir.startsWith('/workspace/cindy') ? CINDY_FILES : OTHER_FILES;
  switch (request.op) {
    case 'caps':
      return { ok: true, readOnly: false };
    case 'listDir': {
      const relPath = typeof request.relPath === 'string' ? request.relPath : '';
      const prefix = relPath ? `${relPath}/` : '';
      const entries = new Map<string, DemoRecord>();
      for (const path of files) {
        if (!path.startsWith(prefix)) continue;
        const [name = '', ...rest] = path.slice(prefix.length).split('/');
        entries.set(name, {
          name,
          relPath: `${prefix}${name}`,
          type: rest.length > 0 ? 'directory' : 'file',
          size: 1024,
          mtimeMs: 0,
        });
      }
      return [...entries.values()];
    }
    case 'listAllFiles':
      return { files, truncated: false, elapsedMs: 4 };
    case 'searchCollect': {
      const query = String(request.query ?? '').toLowerCase();
      const matches = files.flatMap((relPath) =>
        textFor(relPath)
          .split('\n')
          .flatMap((lineText, index) =>
            lineText.toLowerCase().includes(query)
              ? [{ relPath, lineNumber: index + 1, lineText, submatches: [] }]
              : [],
          ),
      );
      const cap = typeof request.maxMatches === 'number' ? request.maxMatches : 300;
      return {
        matches: matches.slice(0, cap),
        truncated: matches.length > cap,
        totalMatches: matches.length,
        totalFiles: new Set(matches.map((match) => match.relPath)).size,
      };
    }
    default:
      return { ok: false, message: `unknown op ${String(request.op)}` };
  }
}
