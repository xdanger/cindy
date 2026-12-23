import {
  decodeScopedSubStorageKey,
  encodeScopedStorageKey,
  matchesAccountScopePrefix,
} from './draftStorage';
import type { PendingThreadCreation } from './pendingThreadCreation';
import { isRecord } from './record';
import {
  createScopedStore,
  extractCacheScope,
  getDefaultLocalStorage,
  listStorageKeys,
} from './scopedStorage';

const STORAGE_PREFIX = 'nara_pending_tasks_v1::';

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

interface CreationAddress {
  scope: string;
  threadId: string;
}

const readAddress = (key: string): CreationAddress | null => {
  const address = decodeScopedSubStorageKey(STORAGE_PREFIX, key);
  return address && { scope: address.scope, threadId: address.subKey };
};

const store = createScopedStore<PendingThreadCreation | null, CreationAddress>({
  key: ({ scope, threadId }) =>
    scope && threadId ? encodeScopedStorageKey(STORAGE_PREFIX, scope, threadId) : null,
  prefix: STORAGE_PREFIX,
  scopeOf: ({ scope }) => scope,
  scopeFromKey: (key) => readAddress(key)?.scope ?? null,
  keyMatchesScope: (key, scope) => {
    const owner = readAddress(key)?.scope;
    return Boolean(owner && matchesAccountScopePrefix(scope, owner));
  },
  accountScoped: true,
  fallbackToMemory: true,
  defaultValue: null,
  versioned: true,
  decode: (data) => (isCreation(data) ? data : null),
  encode: (creation) => creation,
});

const writtenHere = new Set<string>();
const unsaved = new Set<string>();

export const hasUnsavedCreations = (): boolean =>
  [...unsaved].some((key) => {
    const address = readAddress(key);
    return address !== null && store.get(address, { fresh: true }) !== null;
  });

export function readStoredCreations(accountScope: string): PendingCreations {
  const scope = extractCacheScope(accountScope);
  if (!scope) return EMPTY;
  const keys = new Set([
    ...listStorageKeys(getDefaultLocalStorage(), (key) => key.startsWith(STORAGE_PREFIX)),
    ...writtenHere,
  ]);
  return Object.fromEntries(
    [...keys].flatMap((key) => {
      const address = readAddress(key);
      if (address?.scope !== scope) return [];
      const creation = store.get(address, { fresh: true });
      return creation ? [[address.threadId, creation]] : [];
    }),
  );
}

export function storeCreationsPatch(
  accountScope: string,
  patch: Readonly<Record<string, PendingThreadCreation | null>>,
): void {
  const scope = extractCacheScope(accountScope);
  if (!scope) return;
  for (const [threadId, creation] of Object.entries(patch)) {
    const address = { scope, threadId };
    const key = store.keyOf(address);
    if (!key) continue;
    if (!creation) {
      store.remove(address);
      writtenHere.delete(key);
      unsaved.delete(key);
      continue;
    }
    const { draftFiles, ...rest } = creation;
    const record = {
      ...rest,
      ...(draftFiles
        ? { draftFiles: draftFiles.map(({ uploaded }) => ({ file: null, uploaded })) }
        : {}),
    };
    store.set(address, record);
    writtenHere.add(key);
    const saved = getDefaultLocalStorage()?.getItem(key)?.includes(JSON.stringify(record));
    if (saved) unsaved.delete(key);
    else unsaved.add(key);
  }
}

export function settledStoredCreations(scope: string): Record<string, PendingThreadCreation> {
  return Object.fromEntries(
    Object.entries(readStoredCreations(scope)).filter(
      ([, creation]) => creation.status === 'waiting' || creation.status === 'error',
    ),
  );
}
