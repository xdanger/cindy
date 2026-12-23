import { asRecord } from '../record';

export type TurnChangeKind =
  | 'added'
  | 'modified'
  | 'deleted'
  | 'renamed'
  | 'copied'
  | 'typechange'
  | 'untracked'
  | 'unknown';

export interface TurnChangeFileSummary {
  id: string;
  path: string;
  oldPath: string | null;
  status: TurnChangeKind;
  additions: number;
  deletions: number;
}

export interface TurnChangeSetSummary {
  id: string;
  sessionId: string;
  anchorClientId: string;
  provider: string;
  providerTurnId: string | null;
  cwd: string;
  state: 'complete' | 'partial';
  workspaceState: 'applied' | 'undone';
  isReversible: boolean;
  incompleteReasons: string[];
  createdAt: number;
  completedAt: number;
  files: TurnChangeFileSummary[];
  fileCount: number;
  additions: number;
  deletions: number;
}

export interface TurnDiffLine {
  index: number;
  type: 'context' | 'add' | 'delete';
  content: string;
  raw: string;
  oldLineNumber: number | null;
  newLineNumber: number | null;
}

export interface TurnDiffHunk {
  index: number;
  header: string;
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  section: string;
  lines: TurnDiffLine[];
}

export interface TurnFileDiff {
  id: string;
  path: string;
  oldPath: string | null;
  status: TurnChangeKind;
  kind: string;
  additions: number;
  deletions: number;
  isBinary: boolean;
  isTooLarge: boolean;
  rawPatch: string;
  hunks: TurnDiffHunk[];
  error: string | null;
}

export interface TurnChangeSetDetail extends TurnChangeSetSummary {
  diffs: TurnFileDiff[];
}

const VALID_CHANGE_KINDS = new Set<TurnChangeKind>([
  'added',
  'modified',
  'deleted',
  'renamed',
  'copied',
  'typechange',
  'untracked',
  'unknown',
]);

export function readChangeKind(value: unknown): TurnChangeKind {
  return typeof value === 'string' && VALID_CHANGE_KINDS.has(value as TurnChangeKind)
    ? (value as TurnChangeKind)
    : 'modified';
}

function readNonNegativeInt(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : 0;
}

function parseFileSummary(raw: unknown): TurnChangeFileSummary | null {
  const rec = asRecord(raw);
  if (!rec || typeof rec.path !== 'string' || !rec.path.trim()) return null;
  const path = rec.path.trim();
  const id = typeof rec.id === 'string' && rec.id.trim() ? rec.id.trim() : path;
  return {
    id,
    path,
    oldPath: typeof rec.oldPath === 'string' && rec.oldPath.trim() ? rec.oldPath.trim() : null,
    status: readChangeKind(rec.status),
    additions: readNonNegativeInt(rec.additions),
    deletions: readNonNegativeInt(rec.deletions),
  };
}

export function parseTurnChangeSetSummary(raw: unknown): TurnChangeSetSummary | null {
  const rec = asRecord(raw);
  if (!rec) return null;
  const id = typeof rec.id === 'string' ? rec.id.trim() : '';
  const sessionId = typeof rec.sessionId === 'string' ? rec.sessionId.trim() : '';
  const anchorClientId = typeof rec.anchorClientId === 'string' ? rec.anchorClientId.trim() : '';
  if (!id || !sessionId || !anchorClientId) return null;
  const files = Array.isArray(rec.files)
    ? rec.files.map(parseFileSummary).filter((item): item is TurnChangeFileSummary => item !== null)
    : [];
  const fileCount = typeof rec.fileCount === 'number' && Number.isFinite(rec.fileCount)
    ? Math.max(0, Math.floor(rec.fileCount))
    : files.length;
  const additions = typeof rec.additions === 'number' && Number.isFinite(rec.additions)
    ? Math.max(0, Math.floor(rec.additions))
    : files.reduce((sum, file) => sum + file.additions, 0);
  const deletions = typeof rec.deletions === 'number' && Number.isFinite(rec.deletions)
    ? Math.max(0, Math.floor(rec.deletions))
    : files.reduce((sum, file) => sum + file.deletions, 0);
  const incompleteReasons = Array.isArray(rec.incompleteReasons)
    ? rec.incompleteReasons.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    : [];
  return {
    id,
    sessionId,
    anchorClientId,
    provider: typeof rec.provider === 'string' ? rec.provider : 'claude-code',
    providerTurnId: typeof rec.providerTurnId === 'string' ? rec.providerTurnId : null,
    cwd: typeof rec.cwd === 'string' ? rec.cwd : '',
    state: rec.state === 'partial' ? 'partial' : 'complete',
    workspaceState: rec.workspaceState === 'undone' ? 'undone' : 'applied',
    isReversible: rec.isReversible === true,
    incompleteReasons,
    createdAt: typeof rec.createdAt === 'number' && Number.isFinite(rec.createdAt) ? rec.createdAt : 0,
    completedAt: typeof rec.completedAt === 'number' && Number.isFinite(rec.completedAt) ? rec.completedAt : 0,
    files,
    fileCount,
    additions,
    deletions,
  };
}

function parseDiffLine(raw: unknown, fallbackIndex: number): TurnDiffLine | null {
  const rec = asRecord(raw);
  if (!rec) return null;
  const type = rec.type === 'add' || rec.type === 'delete' || rec.type === 'context' ? rec.type : 'context';
  const content = typeof rec.content === 'string' ? rec.content : typeof rec.raw === 'string' ? rec.raw : '';
  const rawText = typeof rec.raw === 'string' ? rec.raw : content;
  return {
    index: typeof rec.index === 'number' ? rec.index : fallbackIndex,
    type,
    content,
    raw: rawText,
    oldLineNumber: typeof rec.oldLineNumber === 'number' ? rec.oldLineNumber : null,
    newLineNumber: typeof rec.newLineNumber === 'number' ? rec.newLineNumber : null,
  };
}

function parseDiffHunk(raw: unknown, fallbackIndex: number): TurnDiffHunk | null {
  const rec = asRecord(raw);
  if (!rec) return null;
  const lines = Array.isArray(rec.lines)
    ? rec.lines.map((line, i) => parseDiffLine(line, i)).filter((l): l is TurnDiffLine => l !== null)
    : [];
  return {
    index: typeof rec.index === 'number' ? rec.index : fallbackIndex,
    header: typeof rec.header === 'string' ? rec.header : '',
    oldStart: readNonNegativeInt(rec.oldStart),
    oldLines: readNonNegativeInt(rec.oldLines),
    newStart: readNonNegativeInt(rec.newStart),
    newLines: readNonNegativeInt(rec.newLines),
    section: typeof rec.section === 'string' ? rec.section : '',
    lines,
  };
}

export function parseFileDiff(raw: unknown): TurnFileDiff | null {
  const rec = asRecord(raw);
  if (!rec || typeof rec.path !== 'string' || !rec.path.trim()) return null;
  const path = rec.path.trim();
  const hunks = Array.isArray(rec.hunks)
    ? rec.hunks.map((hunk, i) => parseDiffHunk(hunk, i)).filter((h): h is TurnDiffHunk => h !== null)
    : [];
  return {
    id: typeof rec.id === 'string' && rec.id.trim() ? rec.id.trim() : path,
    path,
    oldPath: typeof rec.oldPath === 'string' && rec.oldPath.trim() ? rec.oldPath.trim() : null,
    status: readChangeKind(rec.status),
    kind: typeof rec.kind === 'string' ? rec.kind : 'text',
    additions: readNonNegativeInt(rec.additions),
    deletions: readNonNegativeInt(rec.deletions),
    isBinary: rec.isBinary === true,
    isTooLarge: rec.isTooLarge === true,
    rawPatch: typeof rec.rawPatch === 'string' ? rec.rawPatch : '',
    hunks,
    error: typeof rec.error === 'string' && rec.error.trim() ? rec.error.trim() : null,
  };
}

export function parseTurnChangeSetDetail(raw: unknown): TurnChangeSetDetail | null {
  const summary = parseTurnChangeSetSummary(raw);
  if (!summary) return null;
  const rec = asRecord(raw);
  const diffs = Array.isArray(rec?.diffs)
    ? rec.diffs.map(parseFileDiff).filter((item): item is TurnFileDiff => item !== null)
    : [];
  return { ...summary, diffs };
}

export function hasReviewableTurnChanges(summary: TurnChangeSetSummary): boolean {
  return summary.fileCount > 0 || summary.files.length > 0;
}

export class GitReviewError extends Error {
  readonly code: string | null;

  constructor(message: string, code: string | null) {
    super(message);
    this.name = 'GitReviewError';
    this.code = code;
  }
}

function readFailure(rec: Record<string, unknown>): GitReviewError {
  const text = [rec.message, rec.error].find(
    (value): value is string => typeof value === 'string' && value.trim().length > 0,
  );
  const code = typeof rec.code === 'string' && rec.code ? rec.code : null;
  return new GitReviewError(text ?? code ?? 'git-review remote op failed', code);
}

async function gunzipBase64ToJson<T>(base64: string): Promise<T | null> {
  if (typeof DecompressionStream === 'undefined' || typeof atob !== 'function') return null;
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
  const text = await new Response(stream).text();
  return JSON.parse(text) as T;
}

export async function unwrapGitReviewRemoteResponse<T>(raw: unknown): Promise<T | null> {
  const rec = asRecord(raw);
  if (!rec) return null;
  if (rec.ok === false) {
    throw readFailure(rec);
  }
  if (rec.ok === true) {
    if (typeof rec.resultGz === 'string' && rec.resultGz) {
      return await gunzipBase64ToJson<T>(rec.resultGz);
    }
    return (rec.result ?? null) as T | null;
  }
  return raw as T;
}
