import { validProjectIcon } from '@cindy/maker-shared/project-alias-sync';

/**
 * Project display-name resolution aligned with Cindy Desktop (`projectGrouping.ts`
 * and `packages/maker-shared/src/projectAliasSync.ts`).
 *
 * Precedence per runner:
 * 1. Explicit project alias from `sidebar-settings:get-project-aliases` (or legacy
 *    `local-db:project-aliases:list`).
 * 2. Automatic same-basename disambiguation across all projects known to that runner
 *    (sessions + persistent `local-db:recent-workdirs:list`): earliest-created project
 *    keeps pure `basename`, later colliding paths expand to `parent/basename` (or more
 *    segments until unique).
 */

const WORKTREE_CONTAINERS: ReadonlyArray<readonly string[]> = [
  ['.cindy-worktrees'],
  ['.xdt-worktrees'],
  ['.worktrees'],
  ['.claude', 'worktrees'],
];

export function collapseWorktreeDir(rawDir: string | null | undefined): string | null {
  if (typeof rawDir !== 'string') return null;
  const trimmed = rawDir.trim();
  if (!trimmed) return null;
  let value = trimmed;
  if (value.startsWith('\\\\?\\UNC\\')) value = `\\\\${value.slice(8)}`;
  else if (value.startsWith('\\\\?\\')) value = value.slice(4);

  const allowBackslash = /^[A-Za-z]:[\\/]/.test(value) || value.startsWith('\\\\');
  const sepRegex = allowBackslash ? /[\\/]+/ : /\/+/;
  const normalizedSlashes = allowBackslash ? value.replace(/\\+/g, '/') : value;
  const cleaned =
    normalizedSlashes.length > 1 && !/^[A-Za-z]:\/$/.test(normalizedSlashes)
      ? normalizedSlashes.replace(/\/+$/, '')
      : normalizedSlashes;
  if (!cleaned) return null;

  const isPosixAbs = cleaned.startsWith('/') && !cleaned.startsWith('//');
  const isUnc = cleaned.startsWith('//');
  const parts = cleaned.split(sepRegex).filter(Boolean);
  for (let i = 0; i < parts.length; i += 1) {
    for (const container of WORKTREE_CONTAINERS) {
      if (i + container.length >= parts.length) continue;
      const matches = container.every((seg, offset) =>
        allowBackslash
          ? parts[i + offset]!.toLowerCase() === seg.toLowerCase()
          : parts[i + offset] === seg,
      );
      if (matches && i > 0) {
        const baseParts = parts.slice(0, i);
        if (isUnc) return `//${baseParts.join('/')}`;
        if (isPosixAbs) return `/${baseParts.join('/')}`;
        return baseParts.join('/');
      }
    }
  }
  return cleaned;
}

export function splitPathSegments(dir: string): string[] {
  const cleaned = dir.replace(/[\\/]+$/, '');
  if (!cleaned) return [dir];
  const parts = cleaned.split(/[\\/]+/).filter(Boolean);
  return parts.length > 0 ? parts : [cleaned];
}

function tailJoin(parts: readonly string[], segments: number): string {
  if (parts.length === 0) return '';
  const count = Math.min(Math.max(1, segments), parts.length);
  return parts.slice(parts.length - count).join('/');
}

export function extractProjectBasename(projectDir: string | null): string | null {
  if (!projectDir) return null;
  const parts = splitPathSegments(projectDir);
  return parts[parts.length - 1] ?? null;
}

export function buildHostProjectKey(projectDir: string, remoteHostId?: string | null): string {
  const host = typeof remoteHostId === 'string' ? remoteHostId.trim() : '';
  return host ? `remote:${encodeURIComponent(host)}:${projectDir}` : `local:${projectDir}`;
}

export function projectComparisonKey(rawKey: string, platform: string): string | null {
  if (rawKey.startsWith('device:')) return null;
  if (rawKey.startsWith('local:')) {
    const dir = collapseWorktreeDir(rawKey.slice(6));
    if (!dir) return null;
    const isWinPath = /^[A-Za-z]:\//.test(dir) || dir.startsWith('//');
    return `local:${platform === 'win32' && isWinPath ? dir.toLowerCase() : dir}`;
  }
  if (rawKey.startsWith('remote:')) {
    const sep = rawKey.indexOf(':', 7);
    if (sep < 0) return null;
    try {
      const host = decodeURIComponent(rawKey.slice(7, sep)).trim();
      const dir = collapseWorktreeDir(rawKey.slice(sep + 1));
      if (!host || !dir) return null;
      return `remote:${encodeURIComponent(host)}:${dir}`;
    } catch {
      return null;
    }
  }
  const dir = collapseWorktreeDir(rawKey);
  if (!dir) return null;
  const isWinPath = /^[A-Za-z]:\//.test(dir) || dir.startsWith('//');
  return `local:${platform === 'win32' && isWinPath ? dir.toLowerCase() : dir}`;
}

export interface ParsedHostProjectAliases {
  platform: string;
  aliases: Map<string, string>;
  icons: Map<string, string>;
}

function addProjectIcon(icons: Map<string, string>, rawKey: unknown, icon: unknown, platform: string): void {
  if (typeof rawKey !== 'string' || !validProjectIcon(icon)) return;
  const comparison = projectComparisonKey(rawKey, platform);
  if (comparison && !icons.has(comparison)) icons.set(comparison, icon);
}

export function parseHostProjectAliases(
  raw: unknown,
  fallbackPlatform = 'darwin',
): ParsedHostProjectAliases {
  let platform = fallbackPlatform || 'darwin';
  let rows: unknown[] = [];
  let rawIcons: unknown = null;

  if (Array.isArray(raw)) {
    rows = raw;
  } else if (raw && typeof raw === 'object') {
    const obj = raw as Record<string, unknown>;
    if (typeof obj.platform === 'string' && obj.platform.trim()) {
      platform = obj.platform.trim();
    }
    if (Array.isArray(obj.aliases)) {
      rows = obj.aliases;
    }
    if (obj.settingsSupported === true) rawIcons = obj.icons;
  }

  const aliases = new Map<string, string>();
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const { projectKey, alias } = row as Record<string, unknown>;
    if (typeof projectKey !== 'string' || typeof alias !== 'string') continue;
    const trimmed = alias.trim();
    if (!trimmed || trimmed.length > 80) continue;
    const comparison = projectComparisonKey(projectKey, platform);
    if (comparison && !aliases.has(comparison)) {
      aliases.set(comparison, trimmed);
    }
  }
  const icons = new Map<string, string>();
  if (rawIcons && typeof rawIcons === 'object' && !Array.isArray(rawIcons)) {
    for (const [key, icon] of Object.entries(rawIcons)) addProjectIcon(icons, key, icon, platform);
  }
  return { platform, aliases, icons };
}

export function toProjectAliasMap(
  snapshot:
    | {
        platform?: string;
        aliases?: ReadonlyArray<readonly [string, string]>;
        icons?: ReadonlyArray<readonly [string, string]>;
      }
    | null
    | undefined,
  fallbackPlatform = 'darwin',
): ParsedHostProjectAliases {
  const platform = snapshot?.platform?.trim() || fallbackPlatform || 'darwin';
  const aliases = new Map<string, string>();
  for (const entry of snapshot?.aliases ?? []) {
    if (!Array.isArray(entry) || entry.length < 2) continue;
    const [rawKey, rawAlias] = entry;
    if (typeof rawKey !== 'string' || typeof rawAlias !== 'string') continue;
    const trimmed = rawAlias.trim();
    if (!trimmed || trimmed.length > 80) continue;
    const comparison = projectComparisonKey(rawKey, platform);
    if (comparison && !aliases.has(comparison)) {
      aliases.set(comparison, trimmed);
    }
  }
  const icons = new Map<string, string>();
  for (const entry of snapshot?.icons ?? []) {
    if (Array.isArray(entry)) addProjectIcon(icons, entry[0], entry[1], platform);
  }
  return { platform, aliases, icons };
}

export function resolveWorkdirDisplayName(
  dir: string | null | undefined,
  opts: {
    resolvedNames?: ReadonlyMap<string, string>;
    aliases?: ReadonlyMap<string, string>;
    platform?: string;
    remoteHostId?: string | null;
  } = {},
): string | null {
  const collapsed = collapseWorktreeDir(dir);
  if (!collapsed) return null;
  const platform = opts.platform || 'darwin';
  const compKey = projectComparisonKey(
    buildHostProjectKey(collapsed, opts.remoteHostId ?? null),
    platform,
  );
  if (compKey) {
    const resolved = opts.resolvedNames?.get(compKey);
    if (resolved) return resolved;
    const alias = opts.aliases?.get(compKey);
    if (alias) return alias;
  }
  return extractProjectBasename(collapsed);
}

export function extractRecentWorkdirPaths(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    const rawPath =
      typeof item === 'string'
        ? item
        : item && typeof item === 'object'
          ? (item as Record<string, unknown>).path ?? (item as Record<string, unknown>).workingDir
          : null;
    if (typeof rawPath === 'string') {
      const normalized = collapseWorktreeDir(rawPath);
      if (normalized) out.push(normalized);
    }
  }
  return out;
}

export interface RunnerProjectSessionInput {
  projectDir: string | null;
  remoteHostId?: string | null;
  createdAt: number;
}

interface DisplayNameIndex {
  tailCounts: Map<number, Map<string, number>>;
  workingDirCounts: Map<string, number>;
}

function buildDisplayNameIndex(workingDirs: readonly string[]): DisplayNameIndex {
  const tailCounts = new Map<number, Map<string, number>>();
  const workingDirCounts = new Map<string, number>();
  let maxSegments = 1;

  for (const dir of workingDirs) {
    workingDirCounts.set(dir, (workingDirCounts.get(dir) ?? 0) + 1);
    maxSegments = Math.max(maxSegments, splitPathSegments(dir).length);
  }

  for (let n = 1; n <= maxSegments; n += 1) {
    tailCounts.set(n, new Map());
  }

  for (const dir of workingDirs) {
    const parts = splitPathSegments(dir);
    for (let n = 1; n <= maxSegments; n += 1) {
      const tail = tailJoin(parts, n);
      const bucket = tailCounts.get(n)!;
      bucket.set(tail, (bucket.get(tail) ?? 0) + 1);
    }
  }

  return { tailCounts, workingDirCounts };
}

function extractDisplayNameFromIndex(
  workingDir: string,
  index: DisplayNameIndex,
  minSegments: number,
): string {
  const parts = splitPathSegments(workingDir);
  const ownBasename = parts[parts.length - 1] ?? workingDir;
  const sameWorkingDirCount = index.workingDirCounts.get(workingDir) ?? 0;
  const maxSegments = Math.max(...index.tailCounts.keys(), minSegments, 1);

  for (let n = minSegments; n <= maxSegments; n += 1) {
    const myTail = tailJoin(parts, n);
    const counts = index.tailCounts.get(n);
    const collisionCount = (counts?.get(myTail) ?? 0) - sameWorkingDirCount;
    if (collisionCount <= 0) {
      return myTail || ownBasename;
    }
  }

  return tailJoin(parts, maxSegments) || ownBasename;
}

/**
 * Resolves project display names for a single runner, keyed by `projectComparisonKey(...)`.
 */
export function resolveRunnerProjectNames(opts: {
  sessions: readonly RunnerProjectSessionInput[];
  persistentDirs?: readonly string[];
  aliases?: ReadonlyMap<string, string>;
  platform?: string;
}): Map<string, string> {
  const platform = opts.platform || 'darwin';
  const aliases = opts.aliases ?? new Map<string, string>();

  // Collect all distinct project identities on this runner (sessions + persistent local workdirs).
  const projects = new Map<
    string,
    { projectKey: string; workingDir: string; earliestCreatedAt: number }
  >();

  for (const rawDir of opts.persistentDirs ?? []) {
    const dir = collapseWorktreeDir(rawDir);
    if (!dir) continue;
    const projectKey = buildHostProjectKey(dir, null);
    const compKey = projectComparisonKey(projectKey, platform);
    if (!compKey) continue;
    if (!projects.has(compKey)) {
      projects.set(compKey, {
        projectKey,
        workingDir: dir,
        earliestCreatedAt: Number.POSITIVE_INFINITY,
      });
    }
  }

  for (const session of opts.sessions) {
    const dir = collapseWorktreeDir(session.projectDir);
    if (!dir) continue;
    const projectKey = buildHostProjectKey(dir, session.remoteHostId);
    const compKey = projectComparisonKey(projectKey, platform);
    if (!compKey) continue;
    const existing = projects.get(compKey);
    const ts = Number.isFinite(session.createdAt) && session.createdAt > 0
      ? session.createdAt
      : Number.POSITIVE_INFINITY;
    if (existing) {
      if (ts < existing.earliestCreatedAt) {
        existing.earliestCreatedAt = ts;
      }
    } else {
      projects.set(compKey, {
        projectKey,
        workingDir: dir,
        earliestCreatedAt: ts,
      });
    }
  }

  // Bucket project keys by basename and award `minSeg=1` to the earliest-created project,
  // matching Cindy Desktop's `projectGrouping.ts` step 5.
  const buckets = new Map<string, string[]>();
  for (const [compKey, entry] of projects) {
    const parts = splitPathSegments(entry.workingDir);
    const base = parts[parts.length - 1] ?? entry.workingDir;
    const arr = buckets.get(base);
    if (arr) arr.push(compKey);
    else buckets.set(base, [compKey]);
  }

  const minSegByCompKey = new Map<string, number>();
  for (const [, compKeys] of buckets) {
    if (compKeys.length === 1) {
      minSegByCompKey.set(compKeys[0]!, 1);
      continue;
    }
    const sorted = compKeys.slice().sort((a, b) => {
      const ea = projects.get(a)!.earliestCreatedAt;
      const eb = projects.get(b)!.earliestCreatedAt;
      if (ea !== eb) return ea - eb;
      const ka = projects.get(a)!.projectKey;
      const kb = projects.get(b)!.projectKey;
      return ka < kb ? -1 : ka > kb ? 1 : 0;
    });
    minSegByCompKey.set(sorted[0]!, 1);
    for (let i = 1; i < sorted.length; i += 1) {
      minSegByCompKey.set(sorted[i]!, 2);
    }
  }

  const allDirs = Array.from(projects.values(), (p) => p.workingDir);
  const displayNameIndex = buildDisplayNameIndex(allDirs);

  const result = new Map<string, string>();
  for (const [compKey, entry] of projects) {
    const alias = aliases.get(compKey);
    if (alias) {
      result.set(compKey, alias);
      continue;
    }
    const parts = splitPathSegments(entry.workingDir);
    const ownBasename = parts[parts.length - 1] ?? entry.workingDir;
    const bucketSize = buckets.get(ownBasename)?.length ?? 1;
    const minSeg = minSegByCompKey.get(compKey) ?? 1;
    if (bucketSize > 1 && minSeg === 1) {
      result.set(compKey, ownBasename);
    } else {
      result.set(compKey, extractDisplayNameFromIndex(entry.workingDir, displayNameIndex, minSeg));
    }
  }

  return result;
}
