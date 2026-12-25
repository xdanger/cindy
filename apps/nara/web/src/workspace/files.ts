import { normalizeSearchText } from '@cindy/maker-shared/search-text';
import { api } from '../api';
import { isExplicitUnsupportedChannelError } from '../net/channelErrors';
import { asRecord } from '../record';

export interface FileEntry {
  name: string;
  relPath: string;
  directory: boolean;
}

export interface FileIndex {
  files: string[];
  truncated: boolean;
}

export interface ContentMatch {
  lineNumber: number;
  lineText: string;
}

export interface ContentMatchGroup {
  relPath: string;
  matches: ContentMatch[];
}

export interface ContentSearchResult {
  groups: ContentMatchGroup[];
  totalMatches: number;
  truncated: boolean;
}

export const DIRECTORY_ENTRY_LIMIT = 2_000;
export const FILE_INDEX_LIMIT = 20_000;
export const CONTENT_MATCH_LIMIT = 300;
export const FILE_RESULT_LIMIT = 100;
const MATCHES_PER_FILE = 6;

export class FileBrowserError extends Error {
  readonly unsupported: boolean;

  constructor(message: string, unsupported: boolean) {
    super(message);
    this.name = 'FileBrowserError';
    this.unsupported = unsupported;
  }
}

async function readOp(
  deviceId: string,
  workdir: string,
  op: string,
  extra: Record<string, unknown> = {},
): Promise<unknown> {
  let raw: unknown;
  try {
    raw = await api.fileBrowserRemoteOp(deviceId, { op, workdir, ...extra });
  } catch (error) {
    const unsupported = isExplicitUnsupportedChannelError(error);
    throw new FileBrowserError(error instanceof Error ? error.message : String(error), unsupported);
  }
  const rec = asRecord(raw);
  if (rec && rec.ok === false) {
    const message = typeof rec.message === 'string' ? rec.message : String(rec.code ?? op);
    throw new FileBrowserError(message, /^unknown op|REMOTE_UNSUPPORTED/.test(message));
  }
  return raw;
}

export function parseDirectory(raw: unknown): FileEntry[] {
  if (!Array.isArray(raw)) throw new FileBrowserError('Unexpected directory listing', false);
  return raw
    .map(asRecord)
    .flatMap((row) =>
      row && typeof row.name === 'string' && typeof row.relPath === 'string' && row.relPath
        ? [{ name: row.name, relPath: row.relPath, directory: row.type === 'directory' }]
        : [],
    )
    .sort((a, b) =>
      a.directory === b.directory
        ? a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' })
        : a.directory
          ? -1
          : 1,
    );
}

export function parseFileIndex(raw: unknown): FileIndex {
  const rec = asRecord(raw);
  if (typeof rec?.error === 'string' && rec.error) throw new FileBrowserError(rec.error, false);
  const files = Array.isArray(rec?.files)
    ? rec.files.filter((path): path is string => typeof path === 'string' && path.length > 0)
    : [];
  return { files, truncated: rec?.truncated === true };
}

export function parseContentSearch(raw: unknown): ContentSearchResult {
  const rec = asRecord(raw);
  const groups = new Map<string, ContentMatchGroup>();
  let shown = 0;
  for (const item of Array.isArray(rec?.matches) ? rec.matches : []) {
    const row = asRecord(item);
    if (!row || typeof row.relPath !== 'string' || typeof row.lineNumber !== 'number') continue;
    const group = groups.get(row.relPath) ?? { relPath: row.relPath, matches: [] };
    groups.set(row.relPath, group);
    if (group.matches.length >= MATCHES_PER_FILE) continue;
    shown += 1;
    group.matches.push({
      lineNumber: row.lineNumber,
      lineText: typeof row.lineText === 'string' ? row.lineText.replace(/\r?\n$/, '') : '',
    });
  }
  return {
    groups: [...groups.values()],
    totalMatches: typeof rec?.totalMatches === 'number' ? rec.totalMatches : shown,
    truncated: rec?.truncated === true,
  };
}

function rankFileName(path: string, term: string): number {
  const name = path.slice(path.lastIndexOf('/') + 1);
  return name === term ? 0 : name.startsWith(term) ? 1 : name.includes(term) ? 2 : 3;
}

const HAS_NON_ASCII = /[\u0080-\uffff]/;
const OTHER_SPELLING_PENALTY = 0.5;

export function rankFiles(files: readonly string[], query: string, limit = FILE_RESULT_LIMIT): string[] {
  const typed = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (typed.length === 0) return [];
  const terms = typed.map((term) => ({
    typed: term,
    normalized: HAS_NON_ASCII.test(term) ? normalizeSearchText(term) : term,
  }));
  const allSameTerms = terms.every((term) => term.typed === term.normalized);
  const first = terms[0]!;
  const scored: Array<{ path: string; score: number }> = [];
  for (const path of files) {
    const stored = path.toLowerCase();
    const normalized = HAS_NON_ASCII.test(stored) ? normalizeSearchText(stored) : stored;
    const sameSpelling = stored === normalized && allSameTerms;
    if (
      sameSpelling
        ? !terms.every((term) => stored.includes(term.typed))
        : !terms.every((term) => normalized.includes(term.normalized) || stored.includes(term.typed))
    ) {
      continue;
    }
    const rank = sameSpelling
      ? rankFileName(stored, first.typed)
      : Math.min(
          rankFileName(stored, first.typed),
          rankFileName(normalized, first.normalized) + OTHER_SPELLING_PENALTY,
        );
    scored.push({ path, score: rank * 1_000 + Math.min(path.length, 499) });
  }
  scored.sort((a, b) => a.score - b.score || a.path.localeCompare(b.path));
  return scored.slice(0, limit).map((item) => item.path);
}

export function joinWorkdir(workdir: string, relPath: string): string {
  const separator = /^[A-Za-z]:\\/.test(workdir) ? '\\' : '/';
  const base = workdir.replace(/[\\/]+$/, '');
  return `${base}${separator}${separator === '\\' ? relPath.replace(/\//g, '\\') : relPath}`;
}

export async function readDirectory(
  deviceId: string,
  workdir: string,
  relPath: string,
): Promise<FileEntry[]> {
  return parseDirectory(
    await readOp(deviceId, workdir, 'listDir', {
      relPath,
      showIgnoredDirs: false,
      maxEntries: DIRECTORY_ENTRY_LIMIT,
    }),
  );
}

export async function readFileIndex(deviceId: string, workdir: string): Promise<FileIndex> {
  return parseFileIndex(await readOp(deviceId, workdir, 'listAllFiles', { cap: FILE_INDEX_LIMIT }));
}

export async function searchFileContents(
  deviceId: string,
  workdir: string,
  query: string,
): Promise<ContentSearchResult> {
  return parseContentSearch(
    await readOp(deviceId, workdir, 'searchCollect', { query, maxMatches: CONTENT_MATCH_LIMIT }),
  );
}
