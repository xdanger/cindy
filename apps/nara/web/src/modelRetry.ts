import { isRecord } from './record';
import {
  OPEN_CODE_GO_REGION_GUIDANCE,
  formatModelRecoveryAction,
  modelRetryCounts,
  readModelRecoveryAction,
  readModelRequestRetry,
  type ModelRecoveryAction,
} from '@cindy/maker-shared/agent-input-projection';
import { isTurnContinuationBoundaryEvent } from '@cindy/maker-shared/turn-continuation';
import type { MessageKey } from './i18n';

export interface ModelRetryProgress {
  recoveryAction: ModelRecoveryAction;
  attempt?: number;
  maxAttempts?: number;
  providerGuidance?: string;
}

interface MakerEventLike {
  type?: unknown;
  turnScope?: unknown;
  turnContinuationId?: unknown;
  agentMeta?: unknown;
  data?: unknown;
}

export function isTerminalMakerErrorEvent(event: MakerEventLike): boolean {
  if (event.type !== 'error') return false;
  if (!isRecord(event.data)) return true;
  if (typeof event.data.isTerminal === 'boolean') return event.data.isTerminal;
  if (typeof event.data.willRetry === 'boolean') return !event.data.willRetry;
  return true;
}

export function isBackgroundMakerEvent(event: MakerEventLike): boolean {
  return event.turnScope === 'background';
}

export function endsMakerTurn(event: MakerEventLike): boolean {
  if (isBackgroundMakerEvent(event) || isTurnContinuationBoundaryEvent(event)) return false;
  return event.type === 'done' || isTerminalMakerErrorEvent(event);
}

export function settlesMakerTurn(event: MakerEventLike): boolean {
  if (event.type === 'status') {
    return (
      !isBackgroundMakerEvent(event) &&
      !isTurnContinuationBoundaryEvent(event) &&
      isRecord(event.data) &&
      event.data.isRunning === false
    );
  }
  return endsMakerTurn(event);
}

const TAKEOVER_RETRY_SUFFIX = /\((?:auto-retry|rate-limit-retry)\s+(\d+)\s*\/\s*(\d+)\)\s*$/i;

export function readErrorRetryProgress(data: unknown, source?: unknown): ModelRetryProgress | null {
  const retry = readModelRequestRetry(data, source);
  if (!retry) return null;
  if (modelRetryCounts(retry.attempt, retry.maxAttempts)) return { recoveryAction: 'retry', ...retry };
  const message = isRecord(data) && typeof data.message === 'string' ? data.message : '';
  const suffix = TAKEOVER_RETRY_SUFFIX.exec(message);
  const counts = suffix ? modelRetryCounts(Number(suffix[1]), Number(suffix[2])) : null;
  return {
    recoveryAction: 'retry',
    ...(counts ?? {}),
    ...(retry.providerGuidance ? { providerGuidance: retry.providerGuidance } : {}),
  };
}

const CODEX_RECONNECT_STALLED_REASON = 'codex_reconnect_stalled';

export function readAutoResumeRecovery(raw: unknown): ModelRetryProgress | null {
  if (!isRecord(raw)) return null;
  const recoveryAction =
    readModelRecoveryAction(raw.recoveryAction) ??
    (isRecord(raw.groupSwitchPending)
      ? 'switch-source'
      : raw.reason === CODEX_RECONNECT_STALLED_REASON
        ? 'retry'
        : undefined);
  if (!recoveryAction) return null;
  const counts = recoveryAction === 'switch-source' ? null : modelRetryCounts(raw.attempt, raw.maxAttempts);
  return { recoveryAction, ...(counts ?? {}) };
}

function isChildAgentEvent(event: MakerEventLike): boolean {
  return isRecord(event.agentMeta) && typeof event.agentMeta.parentUuid === 'string' && event.agentMeta.parentUuid.length > 0;
}

export function isModelRetryRecoveryOutput(event: MakerEventLike): boolean {
  if (isBackgroundMakerEvent(event) || isChildAgentEvent(event)) return false;
  const data = isRecord(event.data) ? event.data : null;
  if (event.type === 'text' || event.type === 'thinking') {
    const text = data?.text ?? data?.thinking;
    return typeof text === 'string' && text.trim().length > 0;
  }
  if (event.type === 'tool_use') {
    const name = data?.toolName ?? data?.name;
    return !(typeof name === 'string' && name.startsWith('collab:'));
  }
  return event.type === 'compact_boundary';
}

export function sameModelRetryProgress(
  a: ModelRetryProgress | null | undefined,
  b: ModelRetryProgress | null | undefined,
): boolean {
  if (!a || !b) return !a && !b;
  return (
    a.recoveryAction === b.recoveryAction &&
    a.attempt === b.attempt &&
    a.maxAttempts === b.maxAttempts &&
    a.providerGuidance === b.providerGuidance
  );
}

export function formatProviderGuidance(
  guidance: string | undefined,
  t: (key: MessageKey) => string,
): string | undefined {
  return guidance === OPEN_CODE_GO_REGION_GUIDANCE ? t('thread.retry.openCodeGoRegion') : guidance;
}

const RECOVERY_LABEL_KEYS: Record<string, MessageKey> = {
  'chat.routeRecovery.retrying': 'thread.retry.retrying',
  'chat.routeRecovery.retryCurrentSource': 'thread.retry.currentSource',
  'chat.routeRecovery.tryAnotherSource': 'thread.retry.anotherSource',
};

export function formatModelRetryProgress(
  progress: ModelRetryProgress,
  t: (key: MessageKey) => string,
): string | null {
  return formatModelRecoveryAction(progress, true, (key) => {
    const mapped = RECOVERY_LABEL_KEYS[key];
    return mapped ? t(mapped) : t('thread.retry.retrying');
  });
}
