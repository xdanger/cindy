import { matchesSearchText, normalizeSearchText } from '@cindy/maker-shared/search-text';

export interface WorktreeRepo {
  repoRoot: string;
  currentBranch: string | null;
}

export interface WorktreeBranches {
  branches: string[];
  current: string | null;
  defaultBranch: string | null;
}

export interface WorktreeLaunchRequest {
  baseRepo: string;
  sourceBranch: string;
}

export type ThreadWorkspaceKind = 'worktree' | 'folder';

const EMPTY_BRANCHES: WorktreeBranches = { branches: [], current: null, defaultBranch: null };

function readText(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function readRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function parseWorktreeRepo(raw: unknown): WorktreeRepo | null {
  const row = readRecord(raw);
  if (!row) return null;
  if (row.isGitRepo !== true || row.supportsOnDemand !== true) return null;
  if (row.isInsideWorktree === true || row.gitInstalled === false) return null;
  const repoRoot = readText(row.repoRoot);
  if (!repoRoot) return null;
  return { repoRoot, currentBranch: readText(row.currentBranch) };
}

function localNameOf(branch: string): string {
  return branch.replace(/^(?:refs\/heads\/|refs\/remotes\/[^/]+\/|origin\/)/, '');
}

export function parseWorktreeBranches(raw: unknown): WorktreeBranches {
  const row = readRecord(raw);
  if (!row || !Array.isArray(row.branches)) return EMPTY_BRANCHES;
  const listed = row.branches.map(readText).filter((name): name is string => name !== null);
  const branches = [...new Set(listed)].filter((name) => !name.endsWith('/HEAD'));
  const current = readText(row.current);
  const remoteDefault = readText(row.remoteDefaultBranch);
  const defaultBranch = remoteDefault
    ? (branches.find((name) => name === remoteDefault) ??
      branches.find((name) => localNameOf(name) === localNameOf(remoteDefault)) ??
      null)
    : null;
  const rank = (name: string) => (name === defaultBranch ? 0 : name === current ? 1 : 2);
  return {
    branches: branches
      .map((name, index) => ({ name, index }))
      .sort((a, b) => rank(a.name) - rank(b.name) || a.index - b.index)
      .map((entry) => entry.name),
    current,
    defaultBranch,
  };
}

export function filterBranches(branches: readonly string[], query: string): string[] {
  const rawWords = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (rawWords.length === 0) return [...branches];
  const words = rawWords.map((raw) => ({ raw, normalized: normalizeSearchText(raw) }));
  const literal: string[] = [];
  const canonical: string[] = [];
  for (const name of branches) {
    const lower = name.toLowerCase();
    if (words.every((word) => lower.includes(word.raw))) {
      literal.push(name);
    } else if (
      words.every((word) => lower.includes(word.raw) || matchesSearchText(name, word.normalized))
    ) {
      canonical.push(name);
    }
  }
  return [...literal, ...canonical];
}

export function isWorktreeUnavailableError(err: unknown): boolean {
  return err instanceof Error && err.message.includes('[WORKTREE_UNAVAILABLE]');
}

export function supportsWorktreeLaunch(
  item: { kind?: string; agentDeviceId?: string | null } | null | undefined,
  model: string | null | undefined,
): boolean {
  return Boolean(item && model && item.kind !== 'plugin' && !item.agentDeviceId);
}
