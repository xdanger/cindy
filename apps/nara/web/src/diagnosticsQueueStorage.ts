import {
  isValidStoredDiagnosticEvent,
  utf8ByteLength,
  type DiagnosticEvent,
} from './diagnosticsRedaction';
import { isRecord } from './record';
import { getDefaultLocalStorage, readStorageItem } from './scopedStorage';

export const DIAGNOSTICS_ENABLED_KEY = 'nara_diagnostics_reporting_v1';
export const DIAGNOSTICS_QUEUE_PREFIX = 'nara_diagnostics_queue_v1:';
export const DIAGNOSTICS_LEGACY_QUEUE_KEY = 'nara_diagnostics_queue_v1';

const MAX_PERSISTED_QUEUE = 40;
const MAX_PERSISTED_BYTES = 24 * 1024;
const STALE_TAB_QUEUE_MS = 60_000;

export interface QueuedDiagnosticEntry {
  id: number;
  buildVersion: string;
  clientSessionId: string;
  accountScope: string | null;
  event: DiagnosticEvent;
}

interface PersistedTabQueue {
  updatedAt: number;
  orphaned: boolean;
  entries: Array<{
    buildVersion: string;
    clientSessionId: string;
    accountScope?: string | null;
    event: DiagnosticEvent;
  }>;
}

function isDiagnosticQueueKey(key: string): boolean {
  return key.startsWith(DIAGNOSTICS_QUEUE_PREFIX) || key === DIAGNOSTICS_LEGACY_QUEUE_KEY;
}

function listDiagnosticQueueKeys(storage: Storage, excludeKey?: string): string[] {
  const keys: string[] = [];
  for (let i = 0; i < storage.length; i += 1) {
    const key = storage.key(i);
    if (key && isDiagnosticQueueKey(key) && key !== excludeKey) {
      keys.push(key);
    }
  }
  return keys;
}

function parseStoredTabEntries(
  rawEntries: readonly unknown[],
  allocateId: () => number,
): QueuedDiagnosticEntry[] {
  const entries: QueuedDiagnosticEntry[] = [];
  for (const item of rawEntries) {
    if (
      isRecord(item) &&
      typeof item.buildVersion === 'string' &&
      typeof item.clientSessionId === 'string' &&
      isValidStoredDiagnosticEvent(item.event)
    ) {
      entries.push({
        id: allocateId(),
        buildVersion: item.buildVersion,
        clientSessionId: item.clientSessionId,
        accountScope: typeof item.accountScope === 'string' ? item.accountScope : null,
        event: item.event,
      });
    }
  }
  return entries;
}

export function readDiagnosticsReportingEnabled(
  storage: Pick<Storage, 'getItem'> | null | undefined = getDefaultLocalStorage(),
): boolean {
  return readStorageItem(storage ?? null, DIAGNOSTICS_ENABLED_KEY) === '1';
}

export function writeDiagnosticsReportingEnabled(
  enabled: boolean,
  storage: Pick<Storage, 'setItem' | 'removeItem'> | null | undefined = getDefaultLocalStorage(),
): void {
  if (!storage) return;
  try {
    if (enabled) storage.setItem(DIAGNOSTICS_ENABLED_KEY, '1');
    else storage.removeItem(DIAGNOSTICS_ENABLED_KEY);
  } catch {
    return;
  }
}

export function hasPersistedTabQueue(storage: Storage, tabQueueKey: string): boolean | null {
  try {
    return storage.getItem(tabQueueKey) !== null;
  } catch {
    return null;
  }
}

export function reclaimPersistedOwnQueue(
  storage: Storage,
  tabQueueKey: string,
  allocateId: () => number,
): QueuedDiagnosticEntry[] {
  const raw = readStorageItem(storage, tabQueueKey);
  if (!raw) return [];
  let parsed: Partial<PersistedTabQueue> | null = null;
  try {
    parsed = JSON.parse(raw) as Partial<PersistedTabQueue> | null;
  } catch {
    return [];
  }
  if (!parsed || !parsed.orphaned || !Array.isArray(parsed.entries) || parsed.entries.length === 0) {
    return [];
  }
  return parseStoredTabEntries(parsed.entries, allocateId);
}

export function adoptPersistedOrphanedQueues(
  storage: Storage,
  tabQueueKey: string,
  nowMs: number,
  maxMemoryQueue: number,
  allocateId: () => number,
): QueuedDiagnosticEntry[] {
  const adopted: QueuedDiagnosticEntry[] = [];
  try {
    for (const key of listDiagnosticQueueKeys(storage, tabQueueKey)) {
      const raw = storage.getItem(key);
      if (!raw) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        storage.removeItem(key);
        continue;
      }
      if (key === DIAGNOSTICS_LEGACY_QUEUE_KEY && Array.isArray(parsed)) {
        storage.removeItem(key);
        for (const item of parsed.slice(-MAX_PERSISTED_QUEUE)) {
          if (isValidStoredDiagnosticEvent(item)) {
            adopted.push({
              id: allocateId(),
              buildVersion: 'unknown',
              clientSessionId: 'legacy',
              accountScope: null,
              event: item,
            });
          }
        }
        continue;
      }
      const record = parsed as Partial<PersistedTabQueue> | null;
      if (!record || !Array.isArray(record.entries)) {
        storage.removeItem(key);
        continue;
      }
      const updatedAt = typeof record.updatedAt === 'number' ? record.updatedAt : 0;
      const isClaimable = Boolean(record.orphaned) || nowMs - updatedAt > STALE_TAB_QUEUE_MS;
      if (!isClaimable) continue;
      storage.removeItem(key);
      adopted.push(...parseStoredTabEntries(record.entries, allocateId));
    }
  } catch {
    return adopted;
  }
  return adopted.slice(-maxMemoryQueue);
}

export function writePersistedTabQueue(
  storage: Storage,
  tabQueueKey: string,
  queue: readonly QueuedDiagnosticEntry[],
  nowMs: number,
  orphaned: boolean,
): Set<number> | null {
  try {
    const candidateEntries = queue.slice(-MAX_PERSISTED_QUEUE);
    if (candidateEntries.length === 0) {
      storage.removeItem(tabQueueKey);
      return new Set();
    }
    const serialize = (entries: readonly QueuedDiagnosticEntry[]): string => {
      const record: PersistedTabQueue = {
        updatedAt: nowMs,
        orphaned,
        entries: entries.map((entry) => ({
          buildVersion: entry.buildVersion,
          clientSessionId: entry.clientSessionId,
          accountScope: entry.accountScope,
          event: entry.event,
        })),
      };
      return JSON.stringify(record);
    };
    let serialized = serialize(candidateEntries);
    while (utf8ByteLength(serialized) > MAX_PERSISTED_BYTES && candidateEntries.length > 1) {
      candidateEntries.shift();
      serialized = serialize(candidateEntries);
    }
    storage.setItem(tabQueueKey, serialized);
    return new Set(candidateEntries.map((entry) => entry.id));
  } catch {
    return null;
  }
}

export function clearAllPersistedDiagnosticQueues(storage: Storage | null): void {
  if (!storage) return;
  try {
    for (const key of listDiagnosticQueueKeys(storage)) {
      storage.removeItem(key);
    }
  } catch {
    return;
  }
}
