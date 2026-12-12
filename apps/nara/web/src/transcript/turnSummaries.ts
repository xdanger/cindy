import {
  createdPathsFromDescriptor,
  describeToolUse,
  sourcePathCandidatesFromDescriptor,
} from '@cindy/maker-shared/tool-use-descriptor';
import { categorizeAttachment, type NaraAttachmentCategory } from '../attachments';
import { parseHistoryWorkMessage } from '../historyView';
import type { TurnChangeSetSummary } from '../net/gitReview';
import { hasReviewableTurnChanges } from '../net/gitReview';
import { asRecord } from '../record';
import { isTurnBoundary, type TranscriptRow } from '../turnFold';
import type { RawMessage } from '../types';
import {
  basenameOf,
  extractToolOutputText,
  parseContent,
  readString,
  resultSaysFailed,
} from './contentParsing';
import { placeAnsweredQuestionsAtReplies } from './flatten';
import type { TranscriptItem } from './types';

export interface GeneratedFileEntry {
  path: string;
  name: string;
  ext: string;
  category: NaraAttachmentCategory;
}

const EXCLUDED_PATH_RE = /(?:^|[/\\])(?:\.git|node_modules|__pycache__|dist|\.next)(?:[/\\]|$)/i;
const INITIAL_TURN_KEY = '__initial__';

function normalizeCandidatePath(raw: string): string | null {
  const trimmed = raw.trim().replace(/^["'`]+|["'`]+$/g, '');
  if (!trimmed || trimmed.length > 512) return null;
  if (/[\r\n\0]/.test(trimmed)) return null;
  if (trimmed === '.' || trimmed === '..') return null;
  if (/^(?:https?:|data:|blob:|mailto:|javascript:)/i.test(trimmed)) return null;
  if (EXCLUDED_PATH_RE.test(trimmed)) return null;
  return trimmed;
}

function extensionOf(name: string): string {
  const idx = name.lastIndexOf('.');
  return idx > 0 && idx < name.length - 1 ? name.slice(idx + 1).toLowerCase() : '';
}

function toGeneratedFileEntry(filePath: string): GeneratedFileEntry {
  const name = basenameOf(filePath);
  return {
    path: filePath,
    name,
    ext: extensionOf(name),
    category: categorizeAttachment(name),
  };
}

function isExplicitFailedResultRecord(rec: Record<string, unknown> | null): boolean {
  if (!rec) return false;
  if (rec.isError === true || rec.is_error === true) return true;
  if (rec.ok === false || rec.success === false) return true;
  const status = typeof rec.status === 'string' ? rec.status.toLowerCase() : '';
  return status === 'error' || status === 'failed' || status === 'failure';
}

function isFailedToolResult(rawContent: unknown, parsed: unknown): boolean {
  const rec = asRecord(parsed);
  if (isExplicitFailedResultRecord(rec)) return true;
  const extracted = extractToolOutputText(rawContent);
  if (extracted.isError) return true;
  const text = extracted.text;
  if (!text) return false;
  if (text.includes('<tool_use_error>')) return true;
  if (resultSaysFailed({ outputText: text })) return true;
  try {
    const inner = asRecord(JSON.parse(text));
    if (isExplicitFailedResultRecord(inner)) return true;
  } catch {
    return false;
  }
  return false;
}

function collectToolResultsById(messages: readonly RawMessage[]): Map<string, { failed: boolean }> {
  const results = new Map<string, { failed: boolean }>();
  for (const msg of messages) {
    const parsed = parseContent(msg.content);
    if (msg.role === 'tool_result') {
      const obj = asRecord(parsed);
      const id =
        readString(msg.toolUseId) ??
        readString(obj?.toolUseId) ??
        readString(obj?.tool_use_id) ??
        readString(obj?.id);
      if (id) {
        results.set(id, { failed: isFailedToolResult(msg.content, parsed) });
      }
      continue;
    }
    if (Array.isArray(parsed)) {
      for (const block of parsed) {
        const obj = asRecord(block);
        if (obj?.type !== 'tool_result') continue;
        const id =
          readString(obj.tool_use_id) ??
          readString(obj.toolUseId) ??
          readString(obj.id);
        if (id) {
          results.set(id, { failed: isFailedToolResult(obj.content ?? obj, obj) });
        }
      }
    }
  }
  return results;
}

function extractToolPathsFromMessage(
  msg: RawMessage,
  resultsById: ReadonlyMap<string, { failed: boolean }>,
): { created: string[]; sources: string[] } {
  const created: string[] = [];
  const sources: string[] = [];

  const historyWork = parseHistoryWorkMessage(msg);
  if (historyWork?.summary.artifacts) {
    for (const artifact of historyWork.summary.artifacts) {
      if (artifact.exclude) continue;
      if (artifact.ready === false) continue;
      if (artifact.source !== 'tool') continue;
      const normalized = normalizeCandidatePath(artifact.path);
      if (normalized) created.push(normalized);
    }
    return { created, sources };
  }

  const parsed = parseContent(msg.content);
  const processTool = (
    toolName: string,
    input: unknown,
    toolUseId: string | undefined,
    mcpToolName?: string,
  ) => {
    const desc = describeToolUse(mcpToolName ?? toolName, input);
    for (const path of sourcePathCandidatesFromDescriptor(desc)) {
      const normalized = normalizeCandidatePath(path);
      if (normalized) sources.push(normalized);
    }
    if (toolUseId) {
      const result = resultsById.get(toolUseId);
      if (!result || result.failed) return;
    }
    for (const path of createdPathsFromDescriptor(desc)) {
      const normalized = normalizeCandidatePath(path);
      if (normalized) created.push(normalized);
    }
  };

  if (msg.role === 'tool_use') {
    const obj = asRecord(parsed);
    const toolName = readString(obj?.toolName) ?? readString(obj?.name) ?? '';
    const toolUseId =
      readString(msg.toolUseId) ?? readString(obj?.toolUseId) ?? readString(obj?.id) ?? undefined;
    if (toolName) {
      processTool(
        toolName,
        obj?.input ?? obj?.arguments ?? obj?.args ?? null,
        toolUseId,
        readString(obj?.mcpToolName) ?? undefined,
      );
    }
  } else if (msg.role === 'assistant') {
    if (Array.isArray(parsed)) {
      for (const block of parsed) {
        const obj = asRecord(block);
        if (obj?.type !== 'tool_use') continue;
        const toolName = readString(obj.name) ?? readString(obj.toolName) ?? '';
        const toolUseId =
          readString(obj.id) ?? readString(obj.toolUseId) ?? readString(msg.toolUseId) ?? undefined;
        if (toolName) {
          processTool(
            toolName,
            obj.input ?? null,
            toolUseId,
            readString(obj.mcpToolName) ?? undefined,
          );
        }
      }
    } else {
      const obj = asRecord(parsed);
      if (obj && (obj.toolName || (obj.name && obj.input !== undefined))) {
        const toolName = readString(obj.toolName) ?? readString(obj.name) ?? '';
        const toolUseId =
          readString(msg.toolUseId) ?? readString(obj.toolUseId) ?? readString(obj.id) ?? undefined;
        if (toolName) {
          processTool(
            toolName,
            obj.input ?? null,
            toolUseId,
            readString(obj.mcpToolName) ?? undefined,
          );
        }
      }
    }
  }

  return { created, sources };
}

function rowAnchorKey(row: TranscriptRow): string {
  return row.kind === 'work' ? row.key : row.item.key;
}

function isReplyItem(item: TranscriptItem): boolean {
  return item.kind === 'assistant' && !item.failedAttempt && item.text.trim().length > 0;
}

function resolveTurnTailRowKeys(rows: readonly TranscriptRow[]): {
  byTurnKey: Map<string, string>;
  byUserClientId: Map<string, string>;
  visibleBoundaryKeys: Set<string>;
  boundaryKeyByClientId: Map<string, string>;
} {
  const byTurnKey = new Map<string, string>();
  const byUserClientId = new Map<string, string>();
  const visibleBoundaryKeys = new Set<string>();
  const boundaryKeyByClientId = new Map<string, string>();
  let currentTurnKey = INITIAL_TURN_KEY;
  let currentUserClientId: string | null = null;
  let replyKey: string | null = null;
  let lastKey: string | null = null;

  const commit = () => {
    const anchor = replyKey ?? lastKey;
    if (anchor) {
      byTurnKey.set(currentTurnKey, anchor);
      if (currentUserClientId) {
        byUserClientId.set(currentUserClientId, anchor);
      }
    }
    replyKey = null;
    lastKey = null;
  };

  for (const row of rows) {
    if (row.kind === 'item' && isTurnBoundary(row.item)) {
      commit();
      currentTurnKey = row.item.key;
      visibleBoundaryKeys.add(row.item.key);
      currentUserClientId = row.item.kind === 'user' ? (row.item.clientId ?? null) : null;
      if (currentUserClientId) {
        boundaryKeyByClientId.set(currentUserClientId, row.item.key);
      }
      continue;
    }
    const key = rowAnchorKey(row);
    lastKey = key;
    if (row.kind === 'item' && isReplyItem(row.item)) {
      replyKey = key;
    }
  }
  commit();
  return { byTurnKey, byUserClientId, visibleBoundaryKeys, boundaryKeyByClientId };
}

export function collectGeneratedFilesByTurn(
  messages: readonly RawMessage[],
  rows: readonly TranscriptRow[],
): Map<string, GeneratedFileEntry[]> {
  const { byTurnKey, visibleBoundaryKeys, boundaryKeyByClientId } = resolveTurnTailRowKeys(rows);
  const { ordered } = placeAnsweredQuestionsAtReplies(messages);
  const resultsById = collectToolResultsById(ordered);
  const filesByTurn = new Map<string, { created: string[]; sources: Set<string> }>();
  let currentTurnKey = INITIAL_TURN_KEY;

  ordered.forEach((msg, idx) => {
    const msgKey = msg.id || msg.clientId || `msg-${idx}`;
    const msgClientId =
      typeof msg.clientId === 'string' && msg.clientId.trim() ? msg.clientId.trim() : undefined;
    const matchedBoundary = visibleBoundaryKeys.has(msgKey)
      ? msgKey
      : msgClientId
        ? boundaryKeyByClientId.get(msgClientId)
        : undefined;
    if (matchedBoundary) {
      currentTurnKey = matchedBoundary;
      return;
    }
    const { created, sources } = extractToolPathsFromMessage(msg, resultsById);
    if (created.length === 0 && sources.length === 0) return;
    let bucket = filesByTurn.get(currentTurnKey);
    if (!bucket) {
      bucket = { created: [], sources: new Set() };
      filesByTurn.set(currentTurnKey, bucket);
    }
    for (const s of sources) bucket.sources.add(s);
    for (const c of created) bucket.created.push(c);
  });

  const placed = new Map<string, GeneratedFileEntry[]>();
  if (filesByTurn.size === 0) return placed;

  for (const [turnKey, bucket] of filesByTurn) {
    const targetRowKey = byTurnKey.get(turnKey);
    if (!targetRowKey) continue;
    const seen = new Set<string>();
    const entries: GeneratedFileEntry[] = [];
    for (const path of bucket.created) {
      if (bucket.sources.has(path) || seen.has(path)) continue;
      seen.add(path);
      entries.push(toGeneratedFileEntry(path));
    }
    if (entries.length > 0) {
      placed.set(targetRowKey, entries);
    }
  }
  return placed;
}

export function placeTurnChangeSets(
  rows: readonly TranscriptRow[],
  summaries: readonly TurnChangeSetSummary[],
): Map<string, TurnChangeSetSummary> {
  const placed = new Map<string, TurnChangeSetSummary>();
  if (summaries.length === 0) return placed;
  const { byUserClientId } = resolveTurnTailRowKeys(rows);
  for (const summary of summaries) {
    if (!hasReviewableTurnChanges(summary)) continue;
    const targetKey = byUserClientId.get(summary.anchorClientId);
    if (!targetKey) continue;
    const prev = placed.get(targetKey);
    if (!prev || summary.completedAt >= prev.completedAt) {
      placed.set(targetKey, summary);
    }
  }
  return placed;
}

export function generatedFilesEqual(
  a: readonly GeneratedFileEntry[] | undefined,
  b: readonly GeneratedFileEntry[] | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  return a.every((entry, idx) => entry.path === b[idx]!.path);
}
