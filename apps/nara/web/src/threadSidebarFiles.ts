import { categorizeAttachment, type NaraAttachmentCategory } from './attachments';
import {
  hasReviewableTurnChanges,
  type TurnChangeKind,
  type TurnChangeSetDetail,
  type TurnChangeSetSummary,
} from './net/gitReview';
import {
  canonicalThreadFileKey,
  resolveThreadFilePath,
  type GeneratedFileEntry,
} from './transcript/turnSummaries';

export interface ThreadSidebarFile {
  key: string;
  openPath: string;
  displayPath: string;
  fileName: string;
  dirPath: string;
  ext: string;
  source: 'git' | 'generated';
  status: TurnChangeKind;
  additions: number;
  deletions: number;
  category: NaraAttachmentCategory;
}

export interface ThreadSidebarFilesResult {
  files: ThreadSidebarFile[];
  omittedCount: number;
}

function toDisplayPath(openPath: string, workingDir: string | null | undefined): string {
  const normalizedPath = resolveThreadFilePath(null, openPath);
  const cleanBase = workingDir ? resolveThreadFilePath(null, workingDir).replace(/\/+$/, '') : '';
  if (!cleanBase) return normalizedPath;
  const isWin = /^[A-Za-z]:\//.test(cleanBase);
  const pathCmp = isWin ? normalizedPath.toLowerCase() : normalizedPath;
  const baseCmp = isWin ? cleanBase.toLowerCase() : cleanBase;
  if (pathCmp.startsWith(`${baseCmp}/`)) {
    return normalizedPath.slice(cleanBase.length + 1);
  }
  return normalizedPath;
}

function splitPathParts(displayPath: string): { fileName: string; dirPath: string; ext: string } {
  const clean = displayPath.replace(/\/+$/, '');
  const slashIdx = clean.lastIndexOf('/');
  const fileName = slashIdx >= 0 ? clean.slice(slashIdx + 1) : clean;
  const dirPath = slashIdx > 0 ? clean.slice(0, slashIdx) : '';
  const dotIdx = fileName.lastIndexOf('.');
  const ext = dotIdx > 0 && dotIdx < fileName.length - 1 ? fileName.slice(dotIdx + 1).toLowerCase() : '';
  return { fileName, dirPath, ext };
}

function mergeGitStatus(previous: TurnChangeKind, next: TurnChangeKind): TurnChangeKind {
  if (next === 'deleted') return 'deleted';
  if (previous === 'added' || previous === 'untracked') {
    return next === 'renamed' ? 'added' : previous;
  }
  if (previous === 'deleted' && (next === 'added' || next === 'untracked')) {
    return 'modified';
  }
  return next;
}

interface AccumulatedEntry {
  key: string;
  openPath: string;
  source: 'git' | 'generated';
  status: TurnChangeKind;
  additions: number;
  deletions: number;
  category: NaraAttachmentCategory;
  order: number;
}

export function aggregateThreadFiles(
  summaries: readonly TurnChangeSetSummary[],
  detailsById: Readonly<Record<string, TurnChangeSetDetail>>,
  generatedFiles: readonly GeneratedFileEntry[],
  workingDir?: string | null,
): ThreadSidebarFilesResult {
  const byKey = new Map<string, AccumulatedEntry>();
  const supersededKeys = new Set<string>();
  let orderCounter = 0;
  let omittedCount = 0;

  const chronological = [...summaries]
    .filter((summary) => hasReviewableTurnChanges(summary))
    .sort((a, b) => (a.createdAt || a.completedAt || 0) - (b.createdAt || b.completedAt || 0));

  for (const summary of chronological) {
    const baseDir = summary.cwd || workingDir || '';
    const detail = detailsById[summary.id];
    const files = [...summary.files];
    if (detail && detail.diffs.length > 0) {
      const seen = new Set(files.map((item) => item.path));
      for (const diff of detail.diffs) {
        if (seen.has(diff.path)) continue;
        seen.add(diff.path);
        files.push({
          id: diff.id,
          path: diff.path,
          oldPath: diff.oldPath,
          status: diff.status,
          additions: diff.additions,
          deletions: diff.deletions,
        });
      }
    }

    if (summary.workspaceState === 'undone') {
      for (const file of files) {
        const openPath = resolveThreadFilePath(baseDir, file.path);
        if (openPath) supersededKeys.add(canonicalThreadFileKey(openPath, baseDir));
      }
      continue;
    }

    if (summary.fileCount > files.length) {
      omittedCount += summary.fileCount - files.length;
    }

    for (const file of files) {
      const openPath = resolveThreadFilePath(baseDir, file.path);
      if (!openPath) continue;
      const key = canonicalThreadFileKey(openPath, baseDir);
      supersededKeys.delete(key);

      let inherited: AccumulatedEntry | undefined;
      if (file.status === 'renamed' && file.oldPath) {
        const oldKey = canonicalThreadFileKey(resolveThreadFilePath(baseDir, file.oldPath), baseDir);
        supersededKeys.add(oldKey);
        inherited = byKey.get(oldKey);
        if (inherited) byKey.delete(oldKey);
      }

      const existing = byKey.get(key) ?? inherited;
      const { fileName } = splitPathParts(openPath);
      const category = categorizeAttachment(fileName);
      if (existing) {
        byKey.set(key, {
          key,
          openPath,
          source: 'git',
          status: mergeGitStatus(existing.status, file.status),
          additions: existing.additions + file.additions,
          deletions: existing.deletions + file.deletions,
          category,
          order: ++orderCounter,
        });
      } else {
        byKey.set(key, {
          key,
          openPath,
          source: 'git',
          status: file.status,
          additions: file.additions,
          deletions: file.deletions,
          category,
          order: ++orderCounter,
        });
      }
    }
  }

  for (const entry of generatedFiles) {
    const openPath = resolveThreadFilePath(workingDir, entry.path);
    if (!openPath) continue;
    const key = canonicalThreadFileKey(openPath, workingDir);
    if (byKey.has(key) || supersededKeys.has(key)) continue;
    byKey.set(key, {
      key,
      openPath,
      source: 'generated',
      status: 'added',
      additions: 0,
      deletions: 0,
      category: entry.category,
      order: ++orderCounter,
    });
  }

  const files = [...byKey.values()]
    .sort((a, b) => b.order - a.order)
    .map((entry) => {
      const displayPath = toDisplayPath(entry.openPath, workingDir);
      const { fileName, dirPath, ext } = splitPathParts(displayPath);
      return {
        key: entry.key,
        openPath: entry.openPath,
        displayPath,
        fileName: fileName || displayPath,
        dirPath,
        ext,
        source: entry.source,
        status: entry.status,
        additions: entry.additions,
        deletions: entry.deletions,
        category: entry.category,
      };
    });

  return { files, omittedCount };
}
