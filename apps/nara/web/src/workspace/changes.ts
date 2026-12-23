import { api } from '../api';
import { isExplicitUnsupportedChannelError } from '../net/channelErrors';
import {
  GitReviewError,
  parseFileDiff,
  readChangeKind,
  unwrapGitReviewRemoteResponse,
  type TurnChangeKind,
  type TurnFileDiff,
} from '../net/gitReview';
import { asRecord } from '../record';

export type ChangeSource = 'unstaged' | 'staged' | 'branch' | 'commit';

export interface ChangedFile {
  key: string;
  source: ChangeSource;
  path: string;
  oldPath: string | null;
  status: TurnChangeKind;
  additions: number;
  deletions: number;
  conflicted: boolean;
  diff: TurnFileDiff | null;
}

export type ChangesUnavailable = 'non-git' | 'no-base' | 'oversize' | 'unsupported' | 'failed';

export interface BranchInfo {
  name: string | null;
  ahead: number;
  behind: number;
  upstream: string | null;
}

export interface CommitEntry {
  oid: string;
  shortOid: string;
  title: string;
  authorTime: number;
}

export interface BaseCandidate {
  refName: string;
  shortName: string;
}

export interface UncommittedChanges {
  root: string | null;
  branch: BranchInfo | null;
  files: ChangedFile[];
  unavailable: ChangesUnavailable | null;
}

export interface BranchChanges extends UncommittedChanges {
  baseRef: string | null;
  candidates: BaseCandidate[];
}

export interface CommitList {
  root: string | null;
  branch: BranchInfo | null;
  baseRef: string | null;
  commits: CommitEntry[];
  unavailable: ChangesUnavailable | null;
}

export interface ChangesSummary {
  fileCount: number;
  unavailable: ChangesUnavailable | null;
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function count(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

function readBranch(rawScope: unknown): BranchInfo | null {
  const scope = asRecord(rawScope);
  if (!scope) return null;
  const divergence = asRecord(scope.aheadBehind);
  const name = text(scope.branch) ?? text(scope.headOid)?.slice(0, 7) ?? null;
  if (!name) return null;
  return {
    name,
    ahead: count(divergence?.ahead),
    behind: count(divergence?.behind),
    upstream: text(divergence?.upstream),
  };
}

function readDisabled(rawScope: unknown): ChangesUnavailable | null {
  const reason = text(asRecord(rawScope)?.disabledReason);
  if (!reason) return null;
  return reason === 'non-git' ? 'non-git' : 'failed';
}

function fileFromDiff(raw: unknown, source: ChangeSource): ChangedFile | null {
  const diff = parseFileDiff(raw);
  if (!diff) return null;
  return {
    key: `${source}:${diff.path}`,
    source,
    path: diff.path,
    oldPath: diff.oldPath,
    status: diff.status,
    additions: diff.additions,
    deletions: diff.deletions,
    conflicted: false,
    diff,
  };
}

function fileFromSummary(raw: unknown, source: ChangeSource): ChangedFile | null {
  const entry = asRecord(raw);
  const path = text(entry?.path);
  if (!entry || !path) return null;
  return {
    key: `${source}:${path}`,
    source,
    path,
    oldPath: text(entry.oldPath),
    status: readChangeKind(entry.status),
    additions: count(entry.additions),
    deletions: count(entry.deletions),
    conflicted: false,
    diff: null,
  };
}

function readFiles(diffs: unknown, capped: unknown, source: ChangeSource): ChangedFile[] {
  const files = new Map<string, ChangedFile>();
  const summaries = asRecord(capped)?.files;
  for (const raw of Array.isArray(summaries) ? summaries : []) {
    const file = fileFromSummary(raw, source);
    if (file) files.set(file.key, file);
  }
  for (const raw of Array.isArray(diffs) ? diffs : []) {
    const file = fileFromDiff(raw, source);
    if (file) files.set(file.key, file);
  }
  return [...files.values()].sort((a, b) => a.path.localeCompare(b.path));
}

export function parseUncommittedChanges(raw: unknown): UncommittedChanges {
  const data = asRecord(raw);
  const buckets = asRecord(data?.diffs);
  const capped = asRecord(buckets?.capped);
  const statusRows = asRecord(data?.status)?.files;
  const conflicted = new Set(
    (Array.isArray(statusRows) ? statusRows : [])
      .map(asRecord)
      .filter((row) => row?.isUnmerged === true)
      .map((row) => text(row?.path)),
  );
  const files = [
    ...readFiles(buckets?.unstaged, capped?.unstaged, 'unstaged'),
    ...readFiles(buckets?.staged, capped?.staged, 'staged'),
  ].map((file) => (conflicted.has(file.path) ? { ...file, conflicted: true } : file));
  return {
    root: text(asRecord(data?.scope)?.repoRoot),
    branch: readBranch(data?.scope),
    files,
    unavailable: data ? readDisabled(data.scope) : 'failed',
  };
}

export function parseBranchChanges(raw: unknown): BranchChanges {
  const data = asRecord(raw);
  const warning = text(asRecord(data?.warning)?.code);
  const candidates = (Array.isArray(data?.candidates) ? data.candidates : [])
    .map(asRecord)
    .flatMap((row) => {
      const refName = text(row?.refName);
      return refName ? [{ refName, shortName: text(row?.shortName) ?? refName }] : [];
    });
  const files = readFiles(data?.diffs, data?.capped, 'branch');
  const missingBase =
    warning === 'base-missing' ||
    warning === 'no-base-candidates' ||
    warning === 'merge-base-missing' ||
    warning === 'unborn';
  return {
    root: text(asRecord(data?.scope)?.repoRoot),
    branch: readBranch(data?.scope),
    baseRef: text(data?.baseRef),
    candidates,
    files,
    unavailable: !data
      ? 'failed'
      : (readDisabled(data.scope) ??
        (missingBase ? 'no-base' : warning === 'too-many-files' && files.length === 0 ? 'oversize' : null)),
  };
}

export function parseCommitList(raw: unknown): CommitList {
  const data = asRecord(raw);
  const commits = (Array.isArray(data?.commits) ? data.commits : []).map(asRecord).flatMap((row) => {
    const oid = text(row?.oid);
    if (!row || !oid) return [];
    const authorTime = count(row.authorTime);
    return [
      {
        oid,
        shortOid: text(row.shortOid) ?? oid.slice(0, 7),
        title: text(row.title) ?? oid.slice(0, 7),
        authorTime: authorTime > 0 && authorTime < 100_000_000_000 ? authorTime * 1000 : authorTime,
      },
    ];
  });
  return {
    root: text(asRecord(data?.scope)?.repoRoot),
    branch: readBranch(data?.scope),
    baseRef: text(data?.baseRef),
    commits,
    unavailable: data
      ? (readDisabled(data.scope) ??
        (commits.length === 0 && text(asRecord(data.warning)?.code) ? 'no-base' : null))
      : 'failed',
  };
}

export function parseCommitFiles(raw: unknown): ChangedFile[] {
  const data = asRecord(raw);
  return readFiles(data?.diffs, data?.capped, 'commit');
}

export function classifyChangesError(error: unknown): ChangesUnavailable {
  if (error instanceof GitReviewError) {
    if (error.code === 'OVERSIZE') return 'oversize';
    if (/^unknown op/.test(error.message)) return 'unsupported';
    return 'failed';
  }
  return isExplicitUnsupportedChannelError(error) ? 'unsupported' : 'failed';
}

async function readOp(
  deviceId: string,
  op: string,
  payload: Record<string, unknown>,
): Promise<unknown> {
  return unwrapGitReviewRemoteResponse<unknown>(
    await api.gitReviewRemoteOp(deviceId, { op, payload }),
  );
}

export async function readUncommittedChanges(
  deviceId: string,
  sessionId: string,
): Promise<UncommittedChanges> {
  return parseUncommittedChanges(await readOp(deviceId, 'get', { sessionId }));
}

export async function readBranchChanges(
  deviceId: string,
  sessionId: string,
  baseRef: string | null,
): Promise<BranchChanges> {
  return parseBranchChanges(
    await readOp(deviceId, 'branch-diff', { sessionId, ...(baseRef ? { baseRef } : {}) }),
  );
}

export async function readCommits(deviceId: string, sessionId: string): Promise<CommitList> {
  return parseCommitList(await readOp(deviceId, 'commits', { sessionId }));
}

export async function readCommitFiles(
  deviceId: string,
  sessionId: string,
  oid: string,
): Promise<ChangedFile[]> {
  return parseCommitFiles(await readOp(deviceId, 'commit-diff', { sessionId, oid }));
}

export async function readFileDiff(
  deviceId: string,
  sessionId: string,
  file: ChangedFile,
  refs: { commitOid?: string; branchBaseRef?: string | null },
): Promise<TurnFileDiff | null> {
  const raw = await readOp(deviceId, 'file-diff', {
    sessionId,
    source: file.source,
    path: file.path,
    ...(file.oldPath ? { oldPath: file.oldPath } : {}),
    ...(refs.commitOid ? { commitOid: refs.commitOid } : {}),
    ...(refs.branchBaseRef ? { branchBaseRef: refs.branchBaseRef } : {}),
  });
  return parseFileDiff(asRecord(raw)?.diff);
}

export async function readChangesSummary(
  deviceId: string,
  sessionId: string,
): Promise<ChangesSummary> {
  const data = asRecord(await readOp(deviceId, 'summary', { sessionId }));
  const reason = text(data?.disabledReason);
  return {
    fileCount: count(data?.totalFiles),
    unavailable: !data ? 'failed' : reason === 'non-git' ? 'non-git' : reason ? 'failed' : null,
  };
}
