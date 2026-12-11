import { api } from './api';
import { parseThreadKey } from './threadKey';
import type { PrReadKind } from './prStatus';
import {
  addPrReadSupportResetListener,
  devicePrReadLinkEpoch,
  isDevicePrReadUnsupported,
  noteDevicePrReadFailure,
  noteDevicePrReadSuccess,
  observePrReadRuntimeEvent,
  observePrReadSubscribedEvent,
  prReadRefusalError,
  setDevicePrStatusUnsupportedObservation,
} from './threadPrStatusCache';

export type { PrReadKind };
export {
  devicePrReadLinkEpoch,
  isDevicePrReadUnsupported,
  noteDevicePrReadFailure,
  noteDevicePrReadSuccess,
  observePrReadRuntimeEvent,
  prReadRefusalError,
};

let watching = false;

function ensureWatching(): void {
  if (watching) return;
  api.subscribeEvents(observePrReadSubscribedEvent);
  watching = true;
}

function executorOf(threadId: string): string | null {
  return parseThreadKey(threadId)?.executorId ?? null;
}

export function prReadLinkEpoch(threadId: string): string {
  ensureWatching();
  return devicePrReadLinkEpoch(executorOf(threadId) ?? '');
}

export function arePrReadsUnsupported(threadId: string, kind: PrReadKind): boolean {
  const executorId = executorOf(threadId);
  return executorId !== null && isDevicePrReadUnsupported(executorId, kind);
}

export function notePrReadFailure(
  threadId: string,
  kind: PrReadKind,
  error: unknown,
  linkEpoch: string,
): void {
  const executorId = executorOf(threadId);
  if (executorId !== null) noteDevicePrReadFailure(executorId, kind, error, linkEpoch);
}

export function notePrStatusUnsupportedResult(
  threadId: string,
  hasUnsupported: boolean,
  linkEpoch: string,
): void {
  const executorId = executorOf(threadId);
  if (executorId !== null) setDevicePrStatusUnsupportedObservation(executorId, threadId, hasUnsupported, linkEpoch);
}

export function onPrReadSupportReset(threadId: string, listener: () => void): () => void {
  ensureWatching();
  const executorId = executorOf(threadId);
  return addPrReadSupportResetListener((reset) => {
    if (reset === executorId) listener();
  });
}
