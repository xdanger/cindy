import type { ApplyWithdrawnPromptArgs, PendingQueueWithdrawalRecord } from './types';

const PENDING_WITHDRAWAL_STORAGE_PREFIX = 'nara_pending_queue_withdrawals_v1:';
const consumedWithdrawalIds = new Set<string>();

type ActiveApplyWithdrawnHandler = (opts: ApplyWithdrawnPromptArgs) => boolean;

let activeThreadViewApplyWithdrawn: ActiveApplyWithdrawnHandler | null = null;

export function registerActiveApplyWithdrawn(handler: ActiveApplyWithdrawnHandler): () => void {
  activeThreadViewApplyWithdrawn = handler;
  return () => {
    if (activeThreadViewApplyWithdrawn === handler) {
      activeThreadViewApplyWithdrawn = null;
    }
  };
}

export function dispatchToActiveApplyWithdrawn(opts: ApplyWithdrawnPromptArgs): boolean {
  return Boolean(activeThreadViewApplyWithdrawn?.(opts));
}

function pendingWithdrawalStorageKey(scope: string): string {
  return `${PENDING_WITHDRAWAL_STORAGE_PREFIX}${scope}`;
}

export function loadPendingWithdrawals(scope: string | undefined): PendingQueueWithdrawalRecord[] {
  if (!scope || typeof sessionStorage === 'undefined') return [];
  try {
    const raw = sessionStorage.getItem(pendingWithdrawalStorageKey(scope));
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (item): item is PendingQueueWithdrawalRecord =>
          Boolean(item) &&
          typeof item === 'object' &&
          typeof (item as PendingQueueWithdrawalRecord).threadId === 'string' &&
          typeof (item as PendingQueueWithdrawalRecord).clientId === 'string' &&
          typeof (item as PendingQueueWithdrawalRecord).text === 'string' &&
          Array.isArray((item as PendingQueueWithdrawalRecord).attachments) &&
          Array.isArray((item as PendingQueueWithdrawalRecord).freshlyUploaded),
      )
      .map((item) => ({
        ...item,
        withdrawalId:
          typeof item.withdrawalId === 'string' && item.withdrawalId
            ? item.withdrawalId
            : `${item.threadId}::${item.clientId}::${item.createdAt}`,
      }));
  } catch {
    return [];
  }
}

export function savePendingWithdrawal(record: PendingQueueWithdrawalRecord): void {
  if (!record.scope || typeof sessionStorage === 'undefined') return;
  try {
    const existing = loadPendingWithdrawals(record.scope).filter(
      (entry) => !(entry.threadId === record.threadId && entry.clientId === record.clientId),
    );
    existing.push(record);
    sessionStorage.setItem(pendingWithdrawalStorageKey(record.scope), JSON.stringify(existing));
  } catch {
    return;
  }
}

export function clearPendingWithdrawal(
  scope: string | undefined,
  threadId: string,
  clientId: string,
): void {
  if (!scope || typeof sessionStorage === 'undefined') return;
  try {
    const remaining = loadPendingWithdrawals(scope).filter(
      (entry) => !(entry.threadId === threadId && entry.clientId === clientId),
    );
    if (remaining.length === 0) {
      sessionStorage.removeItem(pendingWithdrawalStorageKey(scope));
    } else {
      sessionStorage.setItem(pendingWithdrawalStorageKey(scope), JSON.stringify(remaining));
    }
  } catch {
    return;
  }
}

export function claimWithdrawalConsumption(
  scope: string | undefined,
  threadId: string,
  clientId: string,
  withdrawalId: string,
): boolean {
  if (consumedWithdrawalIds.has(withdrawalId)) return false;
  consumedWithdrawalIds.add(withdrawalId);
  clearPendingWithdrawal(scope, threadId, clientId);
  return true;
}
