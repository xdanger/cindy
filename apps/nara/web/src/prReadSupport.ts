import { api } from './api';
import type { NaraRuntimeEvent } from './net/browserRuntime';
import { parseThreadKey } from './net/threads';
import { isPrReadUnsupportedError } from './prStatus';
import { threadPrCache } from './threadPrStatusCache';

export type PrReadKind = 'status' | 'details';

const { unsupportedReads: unsupported } = threadPrCache;
const linkEpochs = new Map<string, number>();
const resetListeners = new Set<(executorId: string) => void>();
let watching = false;

function executorOf(threadId: string): string | null {
  return parseThreadKey(threadId)?.executorId ?? null;
}

function forgetOnRelink(event: NaraRuntimeEvent): void {
  if (event.type !== 'link-closed' && event.type !== 'presence') return;
  const data = event.data as {
    deviceId?: unknown;
    online?: unknown;
    remoteControlEnabled?: unknown;
    becameConnectable?: unknown;
  } | null;
  if (!data || typeof data.deviceId !== 'string') return;
  if (event.type === 'presence' && data.online && data.remoteControlEnabled && !data.becameConnectable) return;
  linkEpochs.set(data.deviceId, (linkEpochs.get(data.deviceId) ?? 0) + 1);
  if (!unsupported.delete(data.deviceId)) return;
  for (const listener of [...resetListeners]) listener(data.deviceId);
}

export function prReadLinkEpoch(threadId: string): number {
  if (!watching) {
    api.subscribeEvents(forgetOnRelink);
    watching = true;
  }
  return linkEpochs.get(executorOf(threadId) ?? '') ?? 0;
}

export function arePrReadsUnsupported(threadId: string, kind: PrReadKind): boolean {
  const executorId = executorOf(threadId);
  return executorId !== null && unsupported.get(executorId)?.has(kind) === true;
}

export function notePrReadFailure(threadId: string, kind: PrReadKind, error: unknown, linkEpoch: number): void {
  const executorId = executorOf(threadId);
  if (executorId === null || linkEpoch !== (linkEpochs.get(executorId) ?? 0) || !isPrReadUnsupportedError(error)) return;
  const kinds = unsupported.get(executorId) ?? new Set<PrReadKind>();
  kinds.add(kind);
  unsupported.set(executorId, kinds);
}

export function onPrReadSupportReset(threadId: string, listener: () => void): () => void {
  const executorId = executorOf(threadId);
  const forThread = (reset: string) => {
    if (reset === executorId) listener();
  };
  resetListeners.add(forThread);
  return () => resetListeners.delete(forThread);
}
