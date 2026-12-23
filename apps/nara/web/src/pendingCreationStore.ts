import type { PendingThreadCreation } from './pendingThreadCreation';
import { isRecord } from './record';
import { createScopedStore, extractCacheScope } from './scopedStorage';

const STORAGE_PREFIX = 'nara_pending_tasks_v1:';

type PendingCreations = Readonly<Record<string, PendingThreadCreation>>;

const EMPTY: PendingCreations = {};

const isCreation = (raw: unknown): raw is PendingThreadCreation =>
  isRecord(raw) &&
  typeof raw.threadId === 'string' &&
  typeof raw.executorId === 'string' &&
  typeof raw.sessionId === 'string' &&
  typeof raw.clientId === 'string' &&
  isRecord(raw.payload) &&
  isRecord(raw.optimisticThread) &&
  (raw.status === 'waiting' ||
    raw.status === 'creating' ||
    raw.status === 'sending' ||
    raw.status === 'error');

const store = createScopedStore<PendingCreations, string>({
  key: (scope) => (extractCacheScope(scope) ? `${STORAGE_PREFIX}${extractCacheScope(scope)}` : null),
  prefix: STORAGE_PREFIX,
  scopeOf: (scope) => extractCacheScope(scope),
  scopeFromKey: (key) => extractCacheScope(key.slice(STORAGE_PREFIX.length)),
  keyMatchesScope: (key, scope) => key === `${STORAGE_PREFIX}${scope}`,
  accountScoped: true,
  fallbackToMemory: true,
  defaultValue: EMPTY,
  versioned: true,
  decode: (data) =>
    isRecord(data)
      ? Object.fromEntries(
          Object.entries(data).flatMap(([id, raw]) => (isCreation(raw) ? [[id, raw]] : [])),
        )
      : EMPTY,
  encode: (creations) => (Object.keys(creations).length > 0 ? creations : null),
});

export const readStoredCreations = (scope: string): PendingCreations =>
  store.get(scope, { fresh: true });

export function storeCreationsPatch(
  scope: string,
  patch: Readonly<Record<string, PendingThreadCreation | null>>,
): void {
  if (!extractCacheScope(scope) || Object.keys(patch).length === 0) return;
  const next: Record<string, PendingThreadCreation> = { ...readStoredCreations(scope) };
  for (const [id, creation] of Object.entries(patch)) {
    if (!creation) {
      delete next[id];
      continue;
    }
    const { draftFiles, ...rest } = creation;
    next[id] = {
      ...rest,
      ...(draftFiles
        ? { draftFiles: draftFiles.map(({ uploaded }) => ({ file: null, uploaded })) }
        : {}),
    };
  }
  store.set(scope, next);
}

export function settledStoredCreations(scope: string): Record<string, PendingThreadCreation> {
  return Object.fromEntries(
    Object.entries(readStoredCreations(scope)).filter(
      ([, creation]) => creation.status === 'waiting' || creation.status === 'error',
    ),
  );
}
