import { readExplicitToolResultIsError } from '@cindy/maker-shared/message-normalize';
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
import { isUserTurnBoundaryMessage } from './turnUsage';
import type { TranscriptItem } from './types';

export interface GeneratedFileEntry {
  path: string;
  name: string;
  ext: string;
  category: NaraAttachmentCategory;
}

type ArtifactOp =
  | { kind: 'create'; path: string }
  | { kind: 'delete'; path: string; moveTo?: string };

interface ExtractedMessageArtifacts {
  msg: RawMessage;
  msgKey: string;
  msgClientId?: string;
  isTurnBoundary: boolean;
  ops: readonly ArtifactOp[];
  sources: readonly string[];
}

interface CachedExtractedMessages {
  length: number;
  first: RawMessage | undefined;
  last: RawMessage | undefined;
  entries: readonly ExtractedMessageArtifacts[];
}

const EXCLUDED_PATH_RE = /(?:^|[/\\])(?:\.git|node_modules|__pycache__|dist|\.next)(?:[/\\]|$)/i;
const INITIAL_TURN_KEY = '__initial__';
const extractedMessagesCache = new WeakMap<readonly RawMessage[], CachedExtractedMessages>();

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

interface ExtractedToolCall {
  callIndex: number;
  toolName: string;
  input: unknown;
  toolUseId?: string;
  mcpToolName?: string;
}

interface ExtractedToolResult {
  id: string;
  failed: boolean;
}

function extractMessageToolUses(msg: RawMessage, parsed: unknown): Omit<ExtractedToolCall, 'callIndex'>[] {
  const calls: Omit<ExtractedToolCall, 'callIndex'>[] = [];
  if (msg.role === 'tool_use') {
    const obj = asRecord(parsed);
    const toolName = readString(obj?.toolName) ?? readString(obj?.name) ?? '';
    const toolUseId =
      readString(msg.toolUseId) ?? readString(obj?.toolUseId) ?? readString(obj?.id) ?? undefined;
    if (toolName) {
      calls.push({
        toolName,
        input: obj?.input ?? obj?.arguments ?? obj?.args ?? null,
        toolUseId,
        mcpToolName: readString(obj?.mcpToolName) ?? undefined,
      });
    }
    return calls;
  }
  if (msg.role !== 'assistant') return calls;
  if (Array.isArray(parsed)) {
    for (const block of parsed) {
      const obj = asRecord(block);
      if (obj?.type !== 'tool_use') continue;
      const toolName = readString(obj.name) ?? readString(obj.toolName) ?? '';
      const toolUseId =
        readString(obj.id) ?? readString(obj.toolUseId) ?? readString(msg.toolUseId) ?? undefined;
      if (toolName) {
        calls.push({
          toolName,
          input: obj.input ?? null,
          toolUseId,
          mcpToolName: readString(obj.mcpToolName) ?? undefined,
        });
      }
    }
    return calls;
  }
  const obj = asRecord(parsed);
  if (obj && (obj.toolName || (obj.name && obj.input !== undefined))) {
    const toolName = readString(obj.toolName) ?? readString(obj.name) ?? '';
    const toolUseId =
      readString(msg.toolUseId) ?? readString(obj.toolUseId) ?? readString(obj.id) ?? undefined;
    if (toolName) {
      calls.push({
        toolName,
        input: obj.input ?? null,
        toolUseId,
        mcpToolName: readString(obj.mcpToolName) ?? undefined,
      });
    }
  }
  return calls;
}

function extractMessageToolResults(msg: RawMessage, parsed: unknown): ExtractedToolResult[] {
  const results: ExtractedToolResult[] = [];
  if (msg.role === 'tool_result') {
    const obj = asRecord(parsed);
    const id =
      readString(msg.toolUseId) ??
      readString(obj?.toolUseId) ??
      readString(obj?.tool_use_id) ??
      readString(obj?.id);
    if (id) {
      results.push({
        id,
        failed: readExplicitToolResultIsError(msg.agentMeta) ?? isFailedToolResult(msg.content, parsed),
      });
    }
    return results;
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
        results.push({ id, failed: isFailedToolResult(obj.content ?? obj, obj) });
      }
    }
  }
  return results;
}

function extractToolArtifactsForMessage(
  msg: RawMessage,
  calls: readonly ExtractedToolCall[],
  resolvedResults: ReadonlyMap<number, { failed: boolean }>,
): { ops: ArtifactOp[]; sources: string[] } {
  const ops: ArtifactOp[] = [];
  const sources: string[] = [];

  const historyWork = parseHistoryWorkMessage(msg);
  if (historyWork?.summary.artifacts) {
    for (const artifact of historyWork.summary.artifacts) {
      if (artifact.ready === false) continue;
      const normalized = normalizeCandidatePath(artifact.path);
      if (!normalized) continue;
      if (artifact.exclude === 'all') {
        ops.push({ kind: 'delete', path: normalized });
        continue;
      }
      if (artifact.exclude === 'command') continue;
      if (artifact.source === 'tool') {
        ops.push({ kind: 'create', path: normalized });
      }
    }
    return { ops, sources };
  }

  for (const call of calls) {
    const desc = describeToolUse(call.mcpToolName ?? call.toolName, call.input);
    for (const path of sourcePathCandidatesFromDescriptor(desc)) {
      const normalized = normalizeCandidatePath(path);
      if (normalized) sources.push(normalized);
    }
    if (call.toolUseId) {
      const result = resolvedResults.get(call.callIndex);
      if (!result || result.failed) continue;
    }
    for (const path of createdPathsFromDescriptor(desc)) {
      const normalized = normalizeCandidatePath(path);
      if (normalized) ops.push({ kind: 'create', path: normalized });
    }
    if (desc.kind === 'fileChange') {
      for (const change of desc.changes) {
        if ((change.action === 'delete' || change.action === 'move') && change.path) {
          const normalized = normalizeCandidatePath(change.path);
          if (normalized) {
            const moveTo =
              change.action === 'move' && change.movePath
                ? normalizeCandidatePath(change.movePath)
                : null;
            ops.push(
              moveTo
                ? { kind: 'delete', path: normalized, moveTo }
                : { kind: 'delete', path: normalized },
            );
          }
        }
      }
    }
  }

  return { ops, sources };
}

function isToolResultBoundaryMessage(
  msg: RawMessage,
  pairedReplies: ReadonlySet<RawMessage>,
): boolean {
  if (pairedReplies.has(msg)) return true;
  const meta = asRecord(msg.agentMeta);
  if (meta?.autoResume === true || readString(meta?.systemCardType) === 'auto-resume') {
    return true;
  }
  return isUserTurnBoundaryMessage(msg);
}

function getExtractedMessageArtifacts(
  messages: readonly RawMessage[],
): readonly ExtractedMessageArtifacts[] {
  const cached = extractedMessagesCache.get(messages);
  if (
    cached &&
    cached.length === messages.length &&
    cached.first === messages[0] &&
    cached.last === messages[messages.length - 1]
  ) {
    return cached.entries;
  }
  const { ordered, pairedReplies } = placeAnsweredQuestionsAtReplies(messages);
  const parsedMessages: Array<{
    msg: RawMessage;
    segmentIndex: number;
    calls: ExtractedToolCall[];
    results: ExtractedToolResult[];
  }> = [];
  const toolUseIdsBySegment = new Map<number, Set<string>>();
  let segmentIndex = 0;
  let nextCallIndex = 0;

  for (let idx = 0; idx < ordered.length; idx += 1) {
    const msg = ordered[idx]!;
    if (idx > 0 && isToolResultBoundaryMessage(msg, pairedReplies)) {
      segmentIndex += 1;
    }
    const parsed = parseContent(msg.content);
    const rawCalls = extractMessageToolUses(msg, parsed);
    const calls: ExtractedToolCall[] = rawCalls.map((call) => {
      const callIndex = nextCallIndex;
      nextCallIndex += 1;
      if (call.toolUseId) {
        let segmentIds = toolUseIdsBySegment.get(segmentIndex);
        if (!segmentIds) {
          segmentIds = new Set();
          toolUseIdsBySegment.set(segmentIndex, segmentIds);
        }
        segmentIds.add(call.toolUseId);
      }
      return { callIndex, ...call };
    });
    const results = extractMessageToolResults(msg, parsed);
    parsedMessages.push({ msg, segmentIndex, calls, results });
  }

  const activeCallById = new Map<string, { callIndex: number; segmentIndex: number }>();
  const resolvedResults = new Map<number, { failed: boolean }>();
  const pendingResultsById = new Map<string, { failed: boolean }>();
  let currentSegment = 0;

  for (const item of parsedMessages) {
    if (item.segmentIndex !== currentSegment) {
      currentSegment = item.segmentIndex;
      pendingResultsById.clear();
    }
    for (const call of item.calls) {
      if (!call.toolUseId) continue;
      activeCallById.set(call.toolUseId, {
        callIndex: call.callIndex,
        segmentIndex: item.segmentIndex,
      });
      const pending = pendingResultsById.get(call.toolUseId);
      if (pending) {
        pendingResultsById.delete(call.toolUseId);
        resolvedResults.set(call.callIndex, pending);
      }
    }
    for (const result of item.results) {
      const active = activeCallById.get(result.id);
      if (
        (!active || active.segmentIndex !== item.segmentIndex) &&
        toolUseIdsBySegment.get(item.segmentIndex)?.has(result.id)
      ) {
        pendingResultsById.set(result.id, { failed: result.failed });
        continue;
      }
      if (active) {
        resolvedResults.set(active.callIndex, { failed: result.failed });
      }
    }
  }

  const entries: ExtractedMessageArtifacts[] = parsedMessages.map((item, idx) => {
    const msgKey = item.msg.id || item.msg.clientId || `msg-${idx}`;
    const msgClientId =
      typeof item.msg.clientId === 'string' && item.msg.clientId.trim()
        ? item.msg.clientId.trim()
        : undefined;
    const { ops, sources } = extractToolArtifactsForMessage(item.msg, item.calls, resolvedResults);
    return {
      msg: item.msg,
      msgKey,
      ...(msgClientId ? { msgClientId } : {}),
      isTurnBoundary: isUserTurnBoundaryMessage(item.msg),
      ops,
      sources,
    };
  });
  extractedMessagesCache.set(messages, {
    length: messages.length,
    first: messages[0],
    last: messages[messages.length - 1],
    entries,
  });
  return entries;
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
  const currentTurnKeys = new Set<string>([INITIAL_TURN_KEY]);
  const currentAnchorClientIds = new Set<string>();
  let replyKey: string | null = null;
  let lastKey: string | null = null;

  const commit = () => {
    const anchor = replyKey ?? lastKey;
    if (anchor) {
      for (const turnKey of currentTurnKeys) {
        byTurnKey.set(turnKey, anchor);
      }
      for (const clientId of currentAnchorClientIds) {
        byUserClientId.set(clientId, anchor);
      }
      currentTurnKeys.clear();
      currentAnchorClientIds.clear();
    }
    replyKey = null;
    lastKey = null;
  };

  for (const row of rows) {
    if (row.kind === 'item' && isTurnBoundary(row.item)) {
      if (replyKey !== null || lastKey !== null) {
        commit();
      } else {
        currentTurnKeys.delete(INITIAL_TURN_KEY);
      }
      currentTurnKeys.add(row.item.key);
      visibleBoundaryKeys.add(row.item.key);
      if (row.item.kind === 'user' || row.item.kind === 'system_card') {
        if (row.item.clientId) {
          currentAnchorClientIds.add(row.item.clientId);
          boundaryKeyByClientId.set(row.item.clientId, row.item.key);
        }
        if (row.item.queuedBatchHeadClientId) {
          currentAnchorClientIds.add(row.item.queuedBatchHeadClientId);
        }
      }
      continue;
    }
    if (row.kind === 'item' && row.item.kind === 'auto_resume') {
      if (row.item.clientId) {
        currentAnchorClientIds.add(row.item.clientId);
      }
      replyKey = null;
      lastKey = row.item.key;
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
  const entries = getExtractedMessageArtifacts(messages);
  const { byTurnKey, visibleBoundaryKeys, boundaryKeyByClientId } = resolveTurnTailRowKeys(rows);
  const filesByTurn = new Map<string, { created: Map<string, string>; sources: Set<string> }>();
  let currentTurnKey = INITIAL_TURN_KEY;

  for (const entry of entries) {
    const matchedBoundary = visibleBoundaryKeys.has(entry.msgKey)
      ? entry.msgKey
      : entry.msgClientId
        ? boundaryKeyByClientId.get(entry.msgClientId)
        : undefined;
    if (matchedBoundary) {
      currentTurnKey = matchedBoundary;
      continue;
    }
    if (entry.ops.length === 0 && entry.sources.length === 0) continue;
    let bucket = filesByTurn.get(currentTurnKey);
    if (!bucket) {
      bucket = { created: new Map(), sources: new Set() };
      filesByTurn.set(currentTurnKey, bucket);
    }
    for (const s of entry.sources) bucket.sources.add(s);
    for (const op of entry.ops) {
      if (op.kind === 'delete') {
        bucket.created.delete(op.path);
      } else {
        bucket.created.set(op.path, op.path);
      }
    }
  }

  const placed = new Map<string, GeneratedFileEntry[]>();
  if (filesByTurn.size === 0) return placed;

  for (const [turnKey, bucket] of filesByTurn) {
    const targetRowKey = byTurnKey.get(turnKey);
    if (!targetRowKey) continue;
    const files: GeneratedFileEntry[] = [];
    for (const path of bucket.created.values()) {
      if (bucket.sources.has(path)) continue;
      files.push(toGeneratedFileEntry(path));
    }
    if (files.length > 0) {
      placed.set(targetRowKey, files);
    }
  }
  return placed;
}

function normalizePathSlashes(value: string): string {
  return value.replace(/\\/g, '/').replace(/\/{2,}/g, '/');
}

function collapseDotSegments(pathValue: string): string {
  const winMatch = /^([A-Za-z]:)\//.exec(pathValue);
  if (winMatch) {
    const prefix = `${winMatch[1]}/`;
    const stack: string[] = [];
    for (const part of pathValue.slice(prefix.length).split('/')) {
      if (!part || part === '.') continue;
      if (part === '..') {
        if (stack.length > 0) stack.pop();
        continue;
      }
      stack.push(part);
    }
    return `${prefix}${stack.join('/')}`;
  }
  if (pathValue.startsWith('/')) {
    const stack: string[] = [];
    for (const part of pathValue.slice(1).split('/')) {
      if (!part || part === '.') continue;
      if (part === '..') {
        if (stack.length > 0) stack.pop();
        continue;
      }
      stack.push(part);
    }
    return `/${stack.join('/')}`;
  }
  if (pathValue === '~' || pathValue.startsWith('~/')) {
    const stack: string[] = [];
    for (const part of pathValue.slice(2).split('/')) {
      if (!part || part === '.') continue;
      if (part === '..') {
        if (stack.length > 0) stack.pop();
        continue;
      }
      stack.push(part);
    }
    return stack.length > 0 ? `~/${stack.join('/')}` : '~';
  }
  const stack: string[] = [];
  for (const part of pathValue.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (stack.length > 0 && stack[stack.length - 1] !== '..') {
        stack.pop();
      } else {
        stack.push('..');
      }
      continue;
    }
    stack.push(part);
  }
  return stack.join('/');
}

function isStandaloneThreadPath(value: string): boolean {
  return (
    value.startsWith('/') ||
    value === '~' ||
    value.startsWith('~/') ||
    /^[A-Za-z]:\//.test(value)
  );
}

export function resolveThreadFilePath(
  baseDir: string | null | undefined,
  filePath: string,
): string {
  const cleanBase = baseDir
    ? collapseDotSegments(normalizePathSlashes(baseDir.trim())).replace(/\/+$/, '')
    : '';
  let normalized = normalizePathSlashes(filePath.trim());
  if (!normalized) return '';
  if (cleanBase && /^[A-Za-z]:\//.test(cleanBase)) {
    const msys = /^\/([A-Za-z])\/(.*)$/.exec(normalized);
    if (msys) {
      normalized = `${msys[1]!.toUpperCase()}:/${msys[2]!}`;
    }
  }
  if (isStandaloneThreadPath(normalized)) {
    return collapseDotSegments(normalized);
  }
  if (!cleanBase) {
    return collapseDotSegments(normalized);
  }
  return collapseDotSegments(`${cleanBase}/${normalized.replace(/^\/+/, '')}`);
}

const HOME_DIR_FROM_BASE_RE = /^(\/Users\/[^/]+|\/home\/[^/]+|[A-Za-z]:\/Users\/[^/]+)/i;

function inferHomeDirFromBase(baseDir: string | null | undefined): string | null {
  if (!baseDir) return null;
  const normalized = collapseDotSegments(normalizePathSlashes(baseDir.trim()));
  const match = HOME_DIR_FROM_BASE_RE.exec(normalized);
  return match?.[1] ?? null;
}

export function canonicalThreadFileKey(
  resolvedPath: string,
  baseDir?: string | null,
): string {
  let normalized = collapseDotSegments(normalizePathSlashes(resolvedPath.trim()));
  if (normalized === '~' || normalized.startsWith('~/')) {
    const homeDir = inferHomeDirFromBase(baseDir);
    if (homeDir) {
      normalized =
        normalized === '~'
          ? homeDir
          : collapseDotSegments(`${homeDir}/${normalized.slice(2)}`);
    }
  }
  const clean = normalized.replace(/\/+$/, '');
  return /^[A-Za-z]:\//.test(clean) ? clean.toLowerCase() : clean;
}

function replayThreadGeneratedEntries(
  entries: readonly ExtractedMessageArtifacts[],
  workingDir?: string | null,
  initialRetained?: readonly GeneratedFileEntry[],
  includedMessages?: ReadonlySet<RawMessage>,
): GeneratedFileEntry[] {
  const turns: Array<{ ops: ArtifactOp[]; sources: Set<string> }> = [];
  let currentTurn: { ops: ArtifactOp[]; sources: Set<string> } | null = null;

  for (const entry of entries) {
    if (entry.isTurnBoundary) {
      currentTurn = null;
      continue;
    }
    const includeOps = !includedMessages || includedMessages.has(entry.msg);
    if ((!includeOps || entry.ops.length === 0) && entry.sources.length === 0) continue;
    if (!currentTurn) {
      currentTurn = { ops: [], sources: new Set() };
      turns.push(currentTurn);
    }
    for (const s of entry.sources) {
      const resolved = resolveThreadFilePath(workingDir, s);
      if (resolved) currentTurn.sources.add(canonicalThreadFileKey(resolved, workingDir));
    }
    if (includeOps) {
      for (const op of entry.ops) {
        currentTurn.ops.push(op);
      }
    }
  }

  const live = new Map<string, string>();
  if (initialRetained) {
    for (const entry of initialRetained) {
      const resolved = resolveThreadFilePath(workingDir, entry.path);
      const key = resolved ? canonicalThreadFileKey(resolved, workingDir) : '';
      if (key) live.set(key, entry.path);
    }
  }
  for (const turn of turns) {
    for (const op of turn.ops) {
      const resolved = resolveThreadFilePath(workingDir, op.path);
      const key = resolved ? canonicalThreadFileKey(resolved, workingDir) : '';
      if (!key) continue;
      if (op.kind === 'delete') {
        const existed = live.delete(key);
        if (existed && op.moveTo) {
          const destResolved = resolveThreadFilePath(workingDir, op.moveTo);
          const destKey = destResolved ? canonicalThreadFileKey(destResolved, workingDir) : '';
          if (destKey) {
            live.delete(destKey);
            live.set(destKey, op.moveTo);
          }
        }
      } else {
        if (!live.has(key) && turn.sources.has(key)) continue;
        live.delete(key);
        live.set(key, op.path);
      }
    }
  }

  return [...live.values()].map(toGeneratedFileEntry);
}

export function collectThreadGeneratedFiles(
  messages: readonly RawMessage[],
  workingDir?: string | null,
  initialRetained?: readonly GeneratedFileEntry[],
): GeneratedFileEntry[] {
  return replayThreadGeneratedEntries(
    getExtractedMessageArtifacts(messages),
    workingDir,
    initialRetained,
  );
}

export function collectTrimmedPrefixGeneratedFiles(
  fullMessages: readonly RawMessage[],
  prefixCount: number,
  workingDir?: string | null,
  initialRetained?: readonly GeneratedFileEntry[],
): GeneratedFileEntry[] {
  if (prefixCount <= 0) return initialRetained ? [...initialRetained] : [];
  const prefixMessages = new Set(fullMessages.slice(0, prefixCount));
  return replayThreadGeneratedEntries(
    getExtractedMessageArtifacts(fullMessages),
    workingDir,
    initialRetained,
    prefixMessages,
  );
}

export function placeTurnChangeSets(
  rows: readonly TranscriptRow[],
  summaries: readonly TurnChangeSetSummary[],
): Map<string, TurnChangeSetSummary[]> {
  const placed = new Map<string, TurnChangeSetSummary[]>();
  if (summaries.length === 0) return placed;
  const { byUserClientId } = resolveTurnTailRowKeys(rows);
  for (const summary of summaries) {
    if (!hasReviewableTurnChanges(summary)) continue;
    const targetKey = byUserClientId.get(summary.anchorClientId);
    if (!targetKey) continue;
    const list = placed.get(targetKey);
    if (!list) {
      placed.set(targetKey, [summary]);
      continue;
    }
    const existingIdx = list.findIndex((item) => item.id === summary.id);
    if (existingIdx >= 0) {
      if (summary.completedAt >= list[existingIdx]!.completedAt) {
        list[existingIdx] = summary;
      }
    } else {
      list.push(summary);
    }
  }
  for (const list of placed.values()) {
    if (list.length > 1) {
      list.sort(
        (a, b) =>
          a.createdAt - b.createdAt || a.completedAt - b.completedAt || a.id.localeCompare(b.id),
      );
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
