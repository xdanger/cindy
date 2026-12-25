import {
  HISTORY_VIEW_VERSION,
  HISTORY_WORK_PATCH_CHANNEL,
  hasVisibleHistoryResult,
  historyDetailRevision,
  isHistoryDetailTool,
  isHistoryViewUnavailable,
  type HistoryDetailPage,
  type HistoryMessageSource,
  type HistoryViewItem,
  type HistoryViewPage,
  type HistoryWorkLine,
  type HistoryWorkPatch,
  type HistoryWorkReference,
  type HistoryWorkSummary,
} from '@cindy/maker-shared/message-window';
import type { ToolUseDescriptor } from '@cindy/maker-shared/tool-use-descriptor';
import { parseMessageTimestamp } from './messageOrder';
import { isPluginCallToolName, pluginDisplayName, prettifyPluginId, type PluginNames } from './pluginCalls';
import type { ActivityCategory, ActivityStep, ActivityVerbKey } from './activityTypes';
import type { RawMessage } from './types';

export {
  HISTORY_VIEW_VERSION,
  HISTORY_WORK_PATCH_CHANNEL,
  historyDetailRevision,
  isHistoryViewUnavailable,
  type HistoryDetailPage,
  type HistoryViewItem,
  type HistoryViewPage,
  type HistoryWorkLine,
  type HistoryWorkPatch,
  type HistoryWorkReference,
  type HistoryWorkSummary,
};

export const HISTORY_VIEW_CHANGED_CHANNEL = 'maker:history-view-changed';
export const HISTORY_WORK_ROLE = 'nara_history_work';

export interface HistoryWorkMessagePayload {
  kind: 'history_work';
  key: string;
  summary: HistoryWorkSummary;
}

/**
 * Returns true when an error indicates the remote host does not expose the
 * `local-db:messages:view` channel at all (as opposed to a transient per-call
 * scan budget overflow, which also uses `UNSUPPORTED_CAPABILITY`).
 */
export function isHistoryViewPermanentlyUnsupported(error: unknown): boolean {
  return /CHANNEL_NOT_ALLOWED|not registered|No handler/i.test(String(error));
}

export function isHistoryViewPage(value: unknown): value is HistoryViewPage<HistoryMessageSource> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const page = value as Record<string, unknown>;
  if (page.version !== HISTORY_VIEW_VERSION) return false;
  if (!Array.isArray(page.items)) return false;
  if (typeof page.hasMore !== 'boolean') return false;
  if (page.nextCursor !== null && typeof page.nextCursor !== 'string') return false;
  return true;
}

export function isHistoryDetailPage(
  value: unknown,
): value is HistoryDetailPage<HistoryMessageSource> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const page = value as Record<string, unknown>;
  if (page.version !== HISTORY_VIEW_VERSION) return false;
  if (!Array.isArray(page.messages)) return false;
  if (typeof page.hasMore !== 'boolean') return false;
  if (page.nextCursor !== null && typeof page.nextCursor !== 'string') return false;
  return true;
}

function makeHistoryWorkMessage(
  key: string,
  summary: HistoryWorkSummary,
  orderTimestampMs?: number,
): RawMessage {
  const effectiveOrderMs =
    typeof orderTimestampMs === 'number' && Number.isFinite(orderTimestampMs)
      ? orderTimestampMs
      : typeof summary.startedAtMs === 'number' && Number.isFinite(summary.startedAtMs)
        ? summary.startedAtMs
        : undefined;
  const createdAt =
    effectiveOrderMs !== undefined ? new Date(effectiveOrderMs).toISOString() : undefined;
  return {
    id: summary.firstMessageId,
    clientId: `nara-history-work:${key}`,
    role: HISTORY_WORK_ROLE,
    ...(createdAt ? { createdAt } : {}),
    content: {
      kind: 'history_work',
      key,
      summary,
    } satisfies HistoryWorkMessagePayload,
  };
}

function collectFlattenedItems(
  items: readonly HistoryViewItem<HistoryMessageSource>[],
  out: RawMessage[],
  state: { floorOrderMs?: number },
): void {
  const advanceFloor = (ts: number | null) => {
    if (ts === null || !Number.isFinite(ts)) return;
    state.floorOrderMs = state.floorOrderMs === undefined ? ts : Math.max(state.floorOrderMs, ts);
  };

  const emitWork = (key: string, summary: HistoryWorkSummary) => {
    const startMs =
      typeof summary.startedAtMs === 'number' && Number.isFinite(summary.startedAtMs)
        ? summary.startedAtMs
        : undefined;
    const orderMs =
      state.floorOrderMs !== undefined && startMs !== undefined
        ? Math.max(startMs, state.floorOrderMs)
        : (startMs ?? state.floorOrderMs);
    if (orderMs !== undefined) {
      state.floorOrderMs = orderMs;
    }
    out.push(makeHistoryWorkMessage(key, summary, orderMs));
  };

  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    if (item.type === 'messages') {
      if (Array.isArray(item.messages)) {
        for (const msg of item.messages) {
          if (msg && typeof msg === 'object') {
            const rawMsg = msg as RawMessage;
            advanceFloor(parseMessageTimestamp(rawMsg.createdAt));
            out.push(rawMsg);
          }
        }
      }
      // Preserve lazy subagent detail ranges (`parentToolUseId`) attached to parent message items.
      if (item.deferred && typeof item.deferred === 'object') {
        emitWork(item.deferred.key, item.deferred);
      }
      continue;
    }
    if (item.type === 'work') {
      if (Array.isArray(item.children) && item.children.length > 0) {
        collectFlattenedItems(item.children, out, state);
      } else if (item.summary && typeof item.summary === 'object') {
        emitWork(item.key, item.summary);
      }
    }
  }
}

export function flattenHistoryViewPage(page: HistoryViewPage<HistoryMessageSource>): {
  messages: RawMessage[];
  hasMoreOlder: boolean;
  nextCursor: string | null;
} {
  const messages: RawMessage[] = [];
  collectFlattenedItems(page.items, messages, {});
  return {
    messages,
    hasMoreOlder: page.hasMore,
    nextCursor: page.nextCursor,
  };
}

export function parseHistoryWorkMessage(msg: RawMessage): HistoryWorkMessagePayload | null {
  if (msg.role !== HISTORY_WORK_ROLE) return null;
  const content = msg.content;
  if (!content || typeof content !== 'object' || Array.isArray(content)) return null;
  const obj = content as Record<string, unknown>;
  if (obj.kind !== 'history_work') return null;
  if (typeof obj.key !== 'string' || !obj.key) return null;
  const summary = obj.summary as Record<string, unknown> | null | undefined;
  if (
    !summary ||
    typeof summary !== 'object' ||
    typeof summary.firstMessageId !== 'string' ||
    typeof summary.lastMessageId !== 'string' ||
    typeof summary.revision !== 'string'
  ) {
    return null;
  }
  return {
    kind: 'history_work',
    key: obj.key,
    summary: summary as unknown as HistoryWorkSummary,
  };
}

export function isHistoryWorkPatch(value: unknown): value is HistoryWorkPatch {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const patch = value as Record<string, unknown>;
  if (patch.version !== HISTORY_VIEW_VERSION) return false;
  if (typeof patch.sessionId !== 'string' || !patch.sessionId) return false;
  if (typeof patch.baseRevision !== 'string') return false;
  const item = patch.item as Record<string, unknown> | null | undefined;
  if (!item || typeof item !== 'object' || item.type !== 'work') return false;
  if (typeof item.key !== 'string' || !item.key) return false;
  const summary = item.summary as Record<string, unknown> | null | undefined;
  return Boolean(
    summary &&
      typeof summary === 'object' &&
      typeof summary.firstMessageId === 'string' &&
      typeof summary.lastMessageId === 'string' &&
      typeof summary.revision === 'string',
  );
}

/**
 * Applies a host `maker:history-work-patch` in place when the running work item
 * matches `patch.item.key` and `patch.baseRevision`. Returns `matched: false`
 * when the client should fall back to a silent page refresh.
 */
export function applyHistoryWorkPatchToMessages(
  messages: readonly RawMessage[],
  patch: HistoryWorkPatch,
): { matched: boolean; messages: RawMessage[] } {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const parsed = parseHistoryWorkMessage(messages[i]!);
    if (!parsed) continue;
    if (
      parsed.key === patch.item.key ||
      parsed.summary.firstMessageId === patch.item.summary.firstMessageId
    ) {
      if (parsed.summary.revision !== patch.baseRevision) {
        return { matched: false, messages: messages as RawMessage[] };
      }
      const existingOrderMs = parseMessageTimestamp(messages[i]!.createdAt) ?? undefined;
      const next = [...messages];
      next[i] = makeHistoryWorkMessage(patch.item.key, patch.item.summary, existingOrderMs);
      return { matched: true, messages: next };
    }
  }
  return { matched: false, messages: messages as RawMessage[] };
}

/**
 * Returns true if a pushed `local-db:messages:created` message is already folded
 * inside an existing `HISTORY_WORK_ROLE` item in `existing`.
 */
export function isMessageCoveredByHistoryWork(
  msg: RawMessage,
  existing: readonly RawMessage[],
): boolean {
  const msgId = typeof msg.id === 'string' && msg.id.trim() ? msg.id.trim() : null;
  const msgClientId =
    typeof msg.clientId === 'string' && msg.clientId.trim() ? msg.clientId.trim() : null;
  if (!msgId && !msgClientId) return false;

  const liveId = msgClientId ? `history-live:${msgClientId}` : null;
  for (const item of existing) {
    const parsed = parseHistoryWorkMessage(item);
    if (!parsed) continue;
    const { summary } = parsed;
    if (msgId) {
      if (
        msgId === summary.firstMessageId ||
        msgId === summary.lastMessageId ||
        msgId === summary.firstStoredMessageId ||
        msgId === summary.lastStoredMessageId ||
        (Array.isArray(summary.liveMessageIds) && summary.liveMessageIds.includes(msgId))
      ) {
        return true;
      }
    }
    if (liveId) {
      if (
        liveId === summary.firstMessageId ||
        liveId === summary.lastMessageId ||
        (Array.isArray(summary.liveMessageIds) && summary.liveMessageIds.includes(liveId))
      ) {
        return true;
      }
    }
  }
  return false;
}

function extractRawToolName(msg: RawMessage): string {
  const content = msg.content;
  if (content && typeof content === 'object' && !Array.isArray(content)) {
    const obj = content as Record<string, unknown>;
    if (typeof obj.toolName === 'string') return obj.toolName;
    if (typeof obj.name === 'string') return obj.name;
    return '';
  }
  if (typeof content === 'string' && content.trim().startsWith('{')) {
    try {
      const parsed = JSON.parse(content) as Record<string, unknown> | null;
      if (parsed && typeof parsed === 'object') {
        if (typeof parsed.toolName === 'string') return parsed.toolName;
        if (typeof parsed.name === 'string') return parsed.name;
      }
    } catch {
      return '';
    }
  }
  return '';
}

/**
 * Reconciles raw pushes buffered while the initial `local-db:messages:view` request was
 * still in flight (before the host switched this peer into folded-push mode). Deduplicates
 * non-visible work rows already covered by a returned work range while always preserving
 * visible tool results (images, files, cards) and non-detail tools.
 */
export function isBufferedPushCoveredByHistoryWork(
  msg: RawMessage,
  snapshot: readonly RawMessage[],
): boolean {
  if (isMessageCoveredByHistoryWork(msg, snapshot)) return true;
  const foldable =
    msg.role === 'thinking' ||
    (msg.role === 'tool_use' && isHistoryDetailTool(extractRawToolName(msg))) ||
    (msg.role === 'tool_result' && !hasVisibleHistoryResult(msg.content));
  if (!foldable) return false;
  const msgTs = parseMessageTimestamp(msg.createdAt);
  if (msgTs === null) return false;
  for (const item of snapshot) {
    const parsed = parseHistoryWorkMessage(item);
    if (!parsed) continue;
    const { summary } = parsed;
    if (
      Number.isFinite(summary.startedAtMs) &&
      Number.isFinite(summary.endedAtMs) &&
      msgTs >= summary.startedAtMs &&
      msgTs <= summary.endedAtMs
    ) {
      return true;
    }
  }
  return false;
}

/**
 * True when a pre-text live tool event is represented by a trailing running `history_work`
 * summary with Host-projected `workLines`, so rendering it separately would duplicate the preview.
 * Non-detail tools not present in `summary.lines` (e.g. a new `Agent` call sent outside the fold)
 * return `false` and remain visible.
 */
export function isLiveToolCoveredByWorkLines(
  toolName: string,
  target: string,
  summary: HistoryWorkSummary,
): boolean {
  if (isHistoryDetailTool(toolName)) return true;
  if (!Array.isArray(summary.lines) || summary.lines.length === 0) return false;
  const normalizedName = toolName.trim().toLowerCase();
  const normalizedTarget = target.trim();
  for (const line of summary.lines) {
    if (!line || line.kind !== 'tool') continue;
    if (line.toolName.trim().toLowerCase() === normalizedName) return true;
    if (normalizedTarget) {
      const summarized = summarizeLineDescriptor(line.descriptor, line.toolName);
      if (summarized.target.trim() === normalizedTarget) return true;
    }
  }
  return false;
}

function summarizeLineDescriptor(
  descriptor: ToolUseDescriptor,
  fallbackToolName: string,
): {
  category: ActivityCategory;
  verb: string;
  verbKey?: ActivityVerbKey;
  target: string;
  targetFileCount?: number;
  filePath?: string;
  changedFiles?: string[];
  monoTarget: boolean;
} {
  switch (descriptor.kind) {
    case 'command': {
      const target = (descriptor.description?.trim() || descriptor.command?.trim() || '').slice(0, 140);
      return {
        category: 'command',
        verb: 'Ran',
        verbKey: 'ran',
        target,
        monoTarget: !descriptor.description?.trim() && Boolean(target),
      };
    }
    case 'file': {
      const target = (descriptor.fileName || descriptor.filePath || '').slice(0, 140);
      const filePath = descriptor.filePath?.trim() || undefined;
      if (descriptor.action === 'read') {
        return { category: 'read', verb: 'Read', verbKey: 'read', target, filePath, monoTarget: true };
      }
      if (descriptor.action === 'create') {
        return { category: 'edit', verb: 'Wrote', verbKey: 'wrote', target, filePath, monoTarget: true };
      }
      return { category: 'edit', verb: 'Edited', verbKey: 'edited', target, filePath, monoTarget: true };
    }
    case 'fileChange': {
      const count = descriptor.changes.length;
      const first = descriptor.changes[0];
      const target =
        count === 1 && first ? (first.fileName || first.path || '').slice(0, 140) : '';
      // A moved file now lives at its destination, and a deleted one has nothing left to open.
      const filePath =
        count === 1 && first && first.action !== 'delete'
          ? (first.movePath ?? first.path)?.trim() || undefined
          : undefined;
      // Past the first few, a line's changes are empty shells that only keep the count.
      const changedFiles =
        count > 1
          ? descriptor.changes
              .filter((change) => change.action !== 'delete')
              .map((change) => (change.movePath ?? change.path)?.trim() ?? '')
              .filter(Boolean)
          : [];
      return {
        category: 'edit',
        verb: 'Edited',
        verbKey: 'edited',
        target,
        ...(count > 1 ? { targetFileCount: count } : {}),
        ...(filePath ? { filePath } : {}),
        ...(changedFiles.length > 0 ? { changedFiles } : {}),
        monoTarget: count === 1 && Boolean(target),
      };
    }
    case 'search': {
      const target = (descriptor.pattern || descriptor.path || descriptor.glob || '').slice(0, 140);
      return {
        category: 'search',
        verb: descriptor.mode === 'glob' ? 'Glob' : 'Grep',
        verbKey: descriptor.mode === 'glob' ? 'glob' : 'grep',
        target,
        monoTarget: Boolean(target),
      };
    }
    case 'web': {
      const target = (descriptor.target || '').slice(0, 140);
      if (descriptor.mode === 'fetch') {
        return { category: 'read', verb: 'Fetched', verbKey: 'fetched', target, monoTarget: false };
      }
      return { category: 'search', verb: 'Search', verbKey: 'search', target, monoTarget: false };
    }
    case 'mcp': {
      const label = descriptor.toolLabel || descriptor.tool || fallbackToolName;
      const target = (descriptor.detail || '').slice(0, 140);
      return { category: 'other', verb: label, target, monoTarget: false };
    }
    case 'dynamic': {
      const label = descriptor.toolLabel || descriptor.tool || fallbackToolName;
      const target = (descriptor.detail || '').slice(0, 140);
      return { category: 'other', verb: label, target, monoTarget: false };
    }
    case 'collab': {
      const label = descriptor.toolLabel || descriptor.tool || fallbackToolName;
      const target = (descriptor.detail || descriptor.prompt || '').slice(0, 140);
      return { category: 'other', verb: label, target, monoTarget: false };
    }
    case 'task': {
      const label = descriptor.subagentType || fallbackToolName || 'Task';
      const target = (descriptor.description || '').slice(0, 140);
      return { category: 'other', verb: label, target, monoTarget: false };
    }
    case 'todo':
      return { category: 'other', verb: fallbackToolName || 'Todo', target: '', monoTarget: false };
    default: {
      const rec = descriptor as { toolName?: string; detail?: string };
      return {
        category: 'other',
        verb: rec.toolName || fallbackToolName || 'Tool',
        target: (rec.detail || '').slice(0, 140),
        monoTarget: false,
      };
    }
  }
}

/**
 * Projects Host-provided `HistoryWorkLine[]` (from `local-db:messages:view` with
 * `workLines: true`) into Nara `ActivityStep[]` for live rolling previews.
 */
export function historyWorkLinesToActivitySteps(
  lines: readonly HistoryWorkLine[] | undefined,
  keyPrefix: string,
  pluginNames?: PluginNames,
  pluginCalls?: HistoryWorkSummary['pluginCalls'],
): ActivityStep[] {
  if (!Array.isArray(lines) || lines.length === 0) return [];
  const steps: ActivityStep[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line || typeof line !== 'object') continue;
    // A line is keyed by the saved message it came from; a call shown as several lines adds a suffix.
    const source = typeof line.key === 'string' ? line.key.replace(/:action:\d+$/, '') : '';
    if (line.kind === 'thinking') {
      const text = typeof line.text === 'string' ? line.text.trim() : '';
      if (!text) continue;
      steps.push({
        id: `${keyPrefix}:line:${line.key || i}`,
        ...(source ? { sourceKey: source } : {}),
        category: 'thinking',
        verb: 'Thought',
        verbKey: 'thought',
        target: text.slice(0, 160),
        monoTarget: false,
        running: false,
      });
      continue;
    }
    if (line.kind === 'tool') {
      const ghost =
        line.ghost &&
        isPluginCallToolName(line.toolName) &&
        typeof line.ghost.id === 'string' &&
        line.ghost.id &&
        typeof line.ghost.tool === 'string' &&
        line.ghost.tool
          ? line.ghost
          : null;
      const call = ghost && source ? pluginCalls?.find((entry) => entry.clientId === source) : undefined;
      const summary = ghost
        ? {
            ...summarizeLineDescriptor(line.descriptor, line.toolName),
            verb: call
              ? pluginDisplayName({ id: call.ghostId, namespace: call.namespace }, pluginNames)
              : prettifyPluginId(ghost.id),
            verbKey: undefined,
            target: ghost.tool,
          }
        : summarizeLineDescriptor(line.descriptor, line.toolName);
      const repeatSuffix =
        typeof line.repeatCount === 'number' && line.repeatCount > 1 ? ` ×${line.repeatCount}` : '';
      steps.push({
        id: `${keyPrefix}:line:${line.key || i}`,
        category: summary.category,
        verb: summary.verb,
        ...(summary.verbKey ? { verbKey: summary.verbKey } : {}),
        target: `${summary.target}${repeatSuffix}`.trim(),
        ...(summary.targetFileCount !== undefined ? { targetFileCount: summary.targetFileCount } : {}),
        ...(summary.filePath ? { filePath: summary.filePath } : {}),
        ...(summary.changedFiles ? { changedFiles: summary.changedFiles } : {}),
        ...(source ? { sourceKey: source } : {}),
        monoTarget: summary.monoTarget,
        running: line.status === 'running',
        ...(line.hasError ? { isError: true } : {}),
        ...(line.status === 'done' ? { outputText: '' } : {}),
      });
    }
  }
  return steps;
}
