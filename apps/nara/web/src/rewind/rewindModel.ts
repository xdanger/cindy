import type { MessageKey } from '../i18n';
import { isBackgroundCommandChannelMissing } from '../backgroundCommands';
import { extractErrorCode } from '../net/channelErrors';

export const MAX_REWIND_BATCH = 8;

export interface RewindBatchMessage {
  clientId: string;
  content: string;
}

export interface RewindPreview {
  canRewind: boolean;
  conversationOnly: boolean;
  gitSafetyDisabled: boolean;
  error: string | null;
  filesChanged: string[];
  insertions: number;
  deletions: number;
  batch: RewindBatchMessage[];
}

export interface RewindCommitOptions {
  stopIfRunning?: true;
  allowFileRestore?: false;
  requireLatestUser?: true;
  confirmedBatchClientIds?: string[];
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function count(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
}

export function parseRewindPreview(raw: unknown): RewindPreview {
  const rec = asRecord(raw);
  if (!rec || typeof rec.canRewind !== 'boolean') throw new Error('Unexpected rewind preview');
  const batch = (Array.isArray(rec.queuedBatchMessages) ? rec.queuedBatchMessages : []).flatMap(
    (entry): RewindBatchMessage[] => {
      const item = asRecord(entry);
      if (!item || typeof item.clientId !== 'string' || !item.clientId) return [];
      return [
        { clientId: item.clientId, content: typeof item.content === 'string' ? item.content : '' },
      ];
    },
  );
  return {
    canRewind: rec.canRewind,
    conversationOnly: rec.conversationOnly === true,
    gitSafetyDisabled: rec.gitSafetyDisabled === true,
    error: typeof rec.error === 'string' && rec.error ? rec.error : null,
    filesChanged: (Array.isArray(rec.filesChanged) ? rec.filesChanged : []).filter(
      (path): path is string => typeof path === 'string' && path.length > 0,
    ),
    insertions: count(rec.insertions),
    deletions: count(rec.deletions),
    batch,
  };
}

export function rewindRestoresFiles(preview: RewindPreview): boolean {
  return preview.canRewind && !preview.conversationOnly && preview.filesChanged.length > 0;
}

export function buildRewindCommitOptions(
  preview: RewindPreview,
  restoreFiles: boolean,
): RewindCommitOptions {
  return {
    stopIfRunning: true,
    ...(rewindRestoresFiles(preview) && restoreFiles ? {} : { allowFileRestore: false as const }),
    ...(preview.batch.length > 0
      ? { confirmedBatchClientIds: preview.batch.map((entry) => entry.clientId) }
      : {}),
  };
}

const ERROR_CODES = [
  'SESSION_RUNNING',
  'NO_PRIOR_ASSISTANT',
  'NO_LIVE_QUERY',
  'MESSAGE_NOT_FOUND',
  'NOT_USER_MESSAGE',
  'REWIND_GIT_CONFLICT',
  'REWIND_GIT_FAILED',
  'REWIND_UNSUPPORTED_HISTORY',
  'REWIND_TARGET_NOT_LATEST',
] as const;

export type RewindErrorCode = (typeof ERROR_CODES)[number];

export function readRewindErrorCode(error: unknown): RewindErrorCode | null {
  const code = extractErrorCode(error);
  const direct = ERROR_CODES.find((known) => known === code);
  if (direct) return direct;
  const text = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  return ERROR_CODES.find((known) => new RegExp(`\\b${known}\\b`).test(text)) ?? null;
}

const UNCERTAIN_CODES = new Set(['LEADER_CHANGED', 'RPC_TIMEOUT', 'TIMEOUT', 'INVOKE_TIMEOUT']);

export function isUncertainRewindError(error: unknown): boolean {
  if (asRecord(error)?.uncertainDelivery === true) return true;
  if (error instanceof Error && (error as Error & { uncertainDelivery?: unknown }).uncertainDelivery === true) {
    return true;
  }
  const code = extractErrorCode(error);
  if (code && UNCERTAIN_CODES.has(code)) return true;
  return error instanceof Error && /\btim(?:ed? ?out|eout)\b/i.test(error.message);
}

export function rewindErrorKey(error: unknown): MessageKey {
  if (isBackgroundCommandChannelMissing(error)) return 'rewind.error.outdated';
  switch (readRewindErrorCode(error)) {
    case 'SESSION_RUNNING':
      return 'rewind.error.running';
    case 'MESSAGE_NOT_FOUND':
    case 'NOT_USER_MESSAGE':
    case 'REWIND_TARGET_NOT_LATEST':
      return 'rewind.error.moved';
    case 'REWIND_GIT_CONFLICT':
      return 'rewind.error.conflict';
    case 'NO_PRIOR_ASSISTANT':
    case 'NO_LIVE_QUERY':
    case 'REWIND_UNSUPPORTED_HISTORY':
      return 'rewind.error.unsupported';
    default:
      return isUncertainRewindError(error) ? 'rewind.error.uncertain' : 'rewind.error.failed';
  }
}
