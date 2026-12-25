import {
  hasBlockingQueueInteractionLock,
  isAnsweredAsyncQuestionClientId,
  isAsyncQuestionReplyClientId,
  isAutoSentQueueItem,
  isOrcaQueueItem,
  isRemoteExecBackgroundWakeupClientId,
  isSyntheticTriggerText,
  mapVisibleQueueTargetIndex,
  queueItemVisibleText,
} from '@cindy/maker-shared';
import { readAgentInputTailRecovery } from '@cindy/maker-shared/agent-input-projection';
import { readQueueMoveAnchor, type QueueMoveAnchor } from '@cindy/maker-shared/queue';
import {
  categorizeAttachment,
  getManagedDesktopAttachmentUrl,
  MAX_ATTACHMENTS,
  type NaraSerializedAttachment,
} from './attachments';
import { readNetworkRecoveryWait, readUsageLimitWait } from './autoContinueWait';
import { readPendingAutoResume } from './autoResume';
import { readAutoResumeRecovery } from './modelRetry';
import { asRecord } from './record';
import { messageSenderDisplay, readMessageSender } from '@cindy/maker-shared/message-sender';
import { extractMessageAutomationOrigin } from './schedules';
import { readSharedAuthor } from './sharedAuthor';
import type { SlashCommandRange } from './slashCommandTypes';
import type {
  QueuedInputItem,
  ThreadInputProjection,
  ThreadInputRecoveryKind,
  UnsentQueuedInput,
} from './types';

const MAX_RECAPTURE_MANAGED_ATTACHMENT_BYTES = 25 * 1024 * 1024;

function normalizeTrimmedIdList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((id) => (typeof id === 'string' ? id.trim() : ''))
    .filter((id) => id.length > 0);
}

function normalizeQueuedFileRef(raw: unknown, idx: number): NaraSerializedAttachment | null {
  const f = asRecord(raw);
  if (!f) return null;
  const path = typeof f.path === 'string' ? f.path.trim() : '';
  if (!path) return null;
  const originalName =
    (typeof f.originalName === 'string' && f.originalName.trim()) ||
    (typeof f.name === 'string' && f.name.trim()) ||
    path.split(/[\\/]/).pop() ||
    `file-${idx + 1}`;
  const name = (typeof f.name === 'string' && f.name.trim()) || originalName;
  const mimeType =
    (typeof f.mimeType === 'string' && f.mimeType.trim()) || 'application/octet-stream';
  const size = typeof f.size === 'number' && Number.isFinite(f.size) && f.size >= 0 ? f.size : 0;
  const sha256 = typeof f.sha256 === 'string' ? f.sha256.trim() : '';
  const dotIdx = name.lastIndexOf('.');
  const ext =
    typeof f.ext === 'string' && f.ext.trim()
      ? f.ext.trim()
      : dotIdx > 0
        ? name.slice(dotIdx).toLowerCase()
        : '';
  const rawCategory = f.category;
  const category =
    rawCategory === 'image' ||
    rawCategory === 'pdf' ||
    rawCategory === 'text' ||
    rawCategory === 'office' ||
    rawCategory === 'file'
      ? rawCategory
      : categorizeAttachment(name, mimeType);
  const id = (typeof f.id === 'string' && f.id.trim()) || `queued-file-${idx}-${name}`;
  const url = typeof f.url === 'string' && f.url.trim() ? f.url.trim() : undefined;
  const isRemoteRef = path.startsWith('xdt-oss-attach://') || path.startsWith('xdt-peer-attach://');
  return {
    id,
    name,
    path,
    ext,
    size,
    sha256,
    category,
    mimeType,
    ...(url ? { url } : {}),
    originalName,
    ...(!isRemoteRef ? { pathOrigin: 'desktop-host' as const } : {}),
  };
}

function senderBody(item: Record<string, unknown>): string | undefined {
  const origin = asRecord(item.origin);
  const displayText = nonBlankText(origin?.displayText);
  if (displayText || origin?.kind !== 'orca') return displayText;
  if (typeof item.persistedContent !== 'string' || !item.persistedContent.startsWith('{')) return undefined;
  try {
    return nonBlankText(asRecord(JSON.parse(item.persistedContent))?.content);
  } catch {
    return undefined;
  }
}

function nonBlankText(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

export function normalizeQueuedInputItems(rawQueue: readonly unknown[]): QueuedInputItem[] {
  return rawQueue
    .map((entry) => {
      const item = asRecord(entry);
      if (!item) return null;
      const clientId = typeof item.clientId === 'string' ? item.clientId.trim() : '';
      if (!clientId) return null;
      const visible = queueItemVisibleText(item as Parameters<typeof queueItemVisibleText>[0]).trim();
      const synthetic =
        item.autoResume === true ||
        item.isSyntheticTrigger === true ||
        isSyntheticTriggerText(visible) ||
        (typeof item.text === 'string' && isSyntheticTriggerText(item.text));
      const answeredQuestion = isAsyncQuestionReplyClientId(clientId);
      const orcaOrigin = isOrcaQueueItem(item);
      const autoSent = !orcaOrigin && isAutoSentQueueItem(item);
      const hasStructuredRefs =
        (Array.isArray(item.sessionRefs) && item.sessionRefs.length > 0) ||
        (Array.isArray(item.agentReferences) && item.agentReferences.length > 0) ||
        (Array.isArray(item.mentions) && item.mentions.length > 0);
      const rawFiles = Array.isArray(item.files) ? item.files : [];
      const filesCount = rawFiles.length;
      const files = rawFiles
        .map((f, idx) => normalizeQueuedFileRef(f, idx))
        .filter((f): f is NaraSerializedAttachment => f !== null);
      const hasNonRoundTripAttachments =
        filesCount > MAX_ATTACHMENTS ||
        files.length !== filesCount ||
        files.some(
          (file) =>
            getManagedDesktopAttachmentUrl(file) !== null &&
            file.size > MAX_RECAPTURE_MANAGED_ATTACHMENT_BYTES,
        ) ||
        rawFiles.some((f) => {
          const rec = asRecord(f);
          if (!rec) return true;
          return (
            Boolean(rec.base64) ||
            rec.annotated === true ||
            (Array.isArray(rec.annotationRegions) && rec.annotationRegions.length > 0) ||
            rec.mimeType === 'application/x-cindy-folder-tar' ||
            (typeof rec.path === 'string' && rec.path.endsWith('.contents')) ||
            (typeof rec.url === 'string' && rec.url.endsWith('.contents'))
          );
        });
      const chatMessage = asRecord(item.chatMessage);
      const rawSlashRanges = Array.isArray(item.slashCommandRanges)
        ? item.slashCommandRanges
        : chatMessage && Array.isArray(chatMessage.slashCommandRanges)
          ? chatMessage.slashCommandRanges
          : null;
      const slashCommandRanges = rawSlashRanges
        ? rawSlashRanges
            .map((r) => {
              const rec = asRecord(r);
              if (!rec) return null;
              return typeof rec.start === 'number' &&
                typeof rec.end === 'number' &&
                Number.isInteger(rec.start) &&
                Number.isInteger(rec.end)
                ? { start: rec.start, end: rec.end }
                : null;
            })
            .filter((r): r is SlashCommandRange => r !== null)
        : undefined;
      const nonEditable =
        synthetic ||
        answeredQuestion ||
        autoSent ||
        orcaOrigin ||
        hasStructuredRefs ||
        hasNonRoundTripAttachments;
      const nonSteerable = synthetic || answeredQuestion || autoSent;
      const sharedAuthor = readSharedAuthor(item);
      const sender = readMessageSender(item.persistedContent, item);
      const senderDisplay = sender ? messageSenderDisplay(sender, senderBody(item) ?? visible) : null;
      const automation = extractMessageAutomationOrigin(item);
      return {
        clientId,
        text: synthetic ? '' : (senderDisplay?.text ?? visible),
        ...(filesCount > 0 ? { filesCount } : {}),
        ...(files.length > 0 ? { files } : {}),
        ...(slashCommandRanges !== undefined ? { slashCommandRanges } : {}),
        ...(synthetic ? { synthetic: true } : {}),
        ...(nonEditable && !synthetic ? { nonEditable: true } : {}),
        ...(nonSteerable && !synthetic ? { nonSteerable: true } : {}),
        ...(item.held === true ? { held: true } : {}),
        ...(sharedAuthor ? { sharedAuthor } : {}),
        ...(sender ? { sender } : {}),
        ...(senderDisplay?.autoReport === 'failed' ? { reportFailed: true } : {}),
        ...(automation
          ? { automation: automation.scheduleName ? { name: automation.scheduleName } : {} }
          : {}),
      };
    })
    .filter((entry): entry is NonNullable<typeof entry> => entry !== null)
    .filter((entry) => !isRemoteExecBackgroundWakeupClientId(entry.clientId));
}

function normalizeUnsentInputs(raw: unknown): UnsentQueuedInput[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((value): UnsentQueuedInput[] => {
    const entry = asRecord(value);
    if (!entry) return [];
    const generation = typeof entry.generation === 'string' ? entry.generation : '';
    if (!generation || generation.length > 64) return [];
    const [item] = normalizeQueuedInputItems([entry.item]);
    if (!item || isAnsweredAsyncQuestionClientId(item.clientId)) return [];
    const rawItem = entry.item as Record<string, unknown>;
    const persistedContent =
      typeof rawItem.persistedContent === 'string' && rawItem.persistedContent
        ? rawItem.persistedContent
        : undefined;
    const receivedAt =
      typeof entry.receivedAt === 'number' && Number.isFinite(entry.receivedAt)
        ? entry.receivedAt
        : undefined;
    return [
      {
        generation,
        item,
        ...(persistedContent ? { persistedContent } : {}),
        ...(receivedAt !== undefined ? { receivedAt } : {}),
      },
    ];
  });
}

function readRecovery(raw: unknown): { kind: ThreadInputRecoveryKind; clientId: string } | null {
  const rec = asRecord(raw);
  if (!rec || (rec.kind !== 'active-turn' && rec.kind !== 'queue-head')) return null;
  const item = asRecord(rec.item);
  const candidate = rec.kind === 'active-turn' ? item?.clientId : rec.clientId;
  const clientId = typeof candidate === 'string' && candidate.trim() ? candidate.trim() : null;
  return clientId ? { kind: rec.kind, clientId } : null;
}

export function normalizeInputProjection(raw: unknown): ThreadInputProjection | null {
  const rec = asRecord(raw);
  if (!rec) return null;
  const rawQueue = Array.isArray(rec.pendingQueue) ? rec.pendingQueue : [];
  const pendingQueue = normalizeQueuedInputItems(rawQueue);
  const hasHiddenQueuedInput = rawQueue.some(
    (entry) =>
      Boolean(entry) &&
      typeof entry === 'object' &&
      isRemoteExecBackgroundWakeupClientId((entry as { clientId?: unknown }).clientId),
  );
  const unsentInputs = normalizeUnsentInputs(rec.unsentInputs);
  const queuePaused = rec.queuePaused === true;
  const hasTurnInProgress = typeof rec.turnInProgress === 'boolean';
  const turnInProgress = rec.turnInProgress === true;
  const steerUnsupported = rec.steerUnsupported === true;
  const steeringQueueClientIds = normalizeTrimmedIdList(rec.steeringQueueClientIds);
  const queueEditLocks = normalizeTrimmedIdList(rec.queueEditLocks);
  const queueInteractionLocks = normalizeTrimmedIdList(rec.queueInteractionLocks);
  const queueHoldPerMessage = rec.queueHoldPerMessage === true;
  const error = typeof rec.error === 'string' && rec.error.trim() ? rec.error.trim() : null;
  const errorReason =
    typeof rec.errorReason === 'string' && rec.errorReason.trim() ? rec.errorReason.trim() : null;
  const errorRetryText =
    typeof rec.errorRetryText === 'string' && rec.errorRetryText.trim()
      ? rec.errorRetryText.trim()
      : null;
  const errorPersistId =
    typeof rec.errorPersistId === 'string' && rec.errorPersistId.trim()
      ? rec.errorPersistId.trim()
      : null;
  const errorInstanceId =
    typeof rec.errorInstanceId === 'string' && rec.errorInstanceId.trim()
      ? rec.errorInstanceId.trim()
      : null;
  const rawSnapshot = asRecord(rec.queueSnapshot);
  const queueSnapshot =
    rawSnapshot &&
    typeof rawSnapshot.host === 'string' &&
    rawSnapshot.host.trim() &&
    typeof rawSnapshot.sequence === 'number' &&
    Number.isFinite(rawSnapshot.sequence)
      ? {
          host: rawSnapshot.host.trim(),
          sequence: rawSnapshot.sequence,
          ...(typeof rawSnapshot.dispatchClientId === 'string' && rawSnapshot.dispatchClientId.trim()
            ? { dispatchClientId: rawSnapshot.dispatchClientId.trim() }
            : {}),
        }
      : null;
  const autoResumeRecovery = readAutoResumeRecovery(rec.autoResumePending);
  const autoResumePending = readPendingAutoResume(rec.autoResumePending);
  const usageLimitWait = readUsageLimitWait(rec.usageLimitWait);
  const networkRecoveryWait = readNetworkRecoveryWait(rec.networkRecoveryWait);
  const recovery = readRecovery(rec.recovery);
  const tailRecovery = readAgentInputTailRecovery(rec.tailRecovery);
  return {
    pendingQueue,
    ...(unsentInputs.length > 0 ? { unsentInputs } : {}),
    ...(hasHiddenQueuedInput ? { hasHiddenQueuedInput: true } : {}),
    queuePaused,
    ...(hasTurnInProgress ? { turnInProgress } : {}),
    ...(steerUnsupported ? { steerUnsupported: true } : {}),
    ...(steeringQueueClientIds.length > 0 ? { steeringQueueClientIds } : {}),
    ...(queueEditLocks.length > 0 ? { queueEditLocks } : {}),
    ...(queueInteractionLocks.length > 0 ? { queueInteractionLocks } : {}),
    ...(queueHoldPerMessage ? { queueHoldPerMessage: true } : {}),
    error,
    ...(errorReason ? { errorReason } : {}),
    errorRetryText,
    ...(errorPersistId ? { errorPersistId } : {}),
    ...(errorInstanceId ? { errorInstanceId } : {}),
    ...(queueSnapshot ? { queueSnapshot } : {}),
    ...(autoResumeRecovery ? { autoResumeRecovery } : {}),
    ...(autoResumePending ? { autoResumePending } : {}),
    ...(usageLimitWait ? { usageLimitWait } : {}),
    ...(networkRecoveryWait ? { networkRecoveryWait } : {}),
    ...(recovery ? { recoveryClientId: recovery.clientId, recoveryKind: recovery.kind } : {}),
    ...(tailRecovery ? { tailRecovery } : {}),
  };
}

export type QueuedInputMoveDirection = 'up' | 'down';

export const QUEUE_MOVE_UNSUPPORTED_ERROR_CODE = 'QUEUE_MOVE_UNSUPPORTED';

export function readQueueMoveView(rawProjection: unknown) {
  const rec = asRecord(rawProjection);
  const rawQueue: unknown[] = Array.isArray(rec?.pendingQueue) ? rec.pendingQueue : [];
  const full = rawQueue.map((entry) => {
    const id = asRecord(entry)?.clientId;
    return { clientId: typeof id === 'string' ? id.trim() : '' };
  });
  const visible = normalizeQueuedInputItems(rawQueue);
  const locked = new Set(
    [rec?.steeringQueueClientIds, rec?.queueEditLocks].flatMap((ids) =>
      Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string') : [],
    ),
  );
  const blocked = hasBlockingQueueInteractionLock(
    Array.isArray(rec?.queueInteractionLocks)
      ? rec.queueInteractionLocks.filter((id): id is string => typeof id === 'string')
      : null,
  );
  const stop =
    rec?.queueHoldPerMessage === true ? -1 : visible.findIndex((item) => item.held);
  return { full, visible, locked, blocked, stop };
}

function movableQueueIndex(view: ReturnType<typeof readQueueMoveView>, clientId: string): number {
  const index = view.visible.findIndex((item) => item.clientId === clientId);
  if (index < 0 || view.blocked || view.visible[index]?.synthetic || view.locked.has(clientId)) return -1;
  return view.stop >= 0 && index >= view.stop ? -1 : index;
}

export interface ResolvedQueuedInputMove {
  targetIndex: number;
  anchor?: QueueMoveAnchor;
}

export function resolveQueuedInputMove(
  rawProjection: unknown,
  clientId: string,
  anchorId: string,
  direction: QueuedInputMoveDirection,
): ResolvedQueuedInputMove | null {
  const view = readQueueMoveView(rawProjection);
  const from = movableQueueIndex(view, clientId);
  const anchorIndex = view.visible.findIndex((item) => item.clientId === anchorId);
  if (from < 0 || anchorIndex < 0 || from === anchorIndex) return null;
  if (from === (direction === 'up' ? anchorIndex - 1 : anchorIndex + 1)) return null;
  const target = direction === 'up' ? anchorIndex : anchorIndex + 1;
  if (view.stop >= 0 && target > view.stop) return null;
  const targetIndex = mapVisibleQueueTargetIndex(view.full, view.visible, target);
  const rawQueue = asRecord(rawProjection)?.pendingQueue;
  const rawAnchorIndex = view.full.findIndex((item) => item.clientId === anchorId);
  const rawAnchorId =
    Array.isArray(rawQueue) && rawAnchorIndex >= 0
      ? asRecord(rawQueue[rawAnchorIndex])?.clientId
      : undefined;
  if (rawAnchorId !== anchorId) return { targetIndex };
  const anchor = readQueueMoveAnchor(
    direction === 'up' ? { beforeClientId: anchorId } : { afterClientId: anchorId },
  );
  if (!anchor || anchor === 'invalid') return { targetIndex };
  return { targetIndex, anchor };
}

export function resolveQueuedInputMoveTarget(
  rawProjection: unknown,
  clientId: string,
  anchorId: string,
  direction: QueuedInputMoveDirection,
): number | null {
  return resolveQueuedInputMove(rawProjection, clientId, anchorId, direction)?.targetIndex ?? null;
}
