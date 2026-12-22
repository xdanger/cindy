// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  const store = new Map<string, string>();
  const storage: Storage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, String(v)),
    removeItem: (k: string) => void store.delete(k),
    clear: () => store.clear(),
    key: (i: number) => [...store.keys()][i] ?? null,
    get length() {
      return store.size;
    },
  };
  Object.defineProperty(globalThis, 'localStorage', { value: storage, configurable: true });
});

import {
  deliveredFailedSends,
  failedSendFiles,
  failedSendGenerations,
  listFailedSends,
  putFailedSend,
  removeFailedSends,
  type FailedSend,
} from './failedSends';
import {
  CACHE_INVALIDATION_STORAGE_KEY,
  bumpInvalidationGeneration,
  invalidateAccountStores,
} from './scopedStorage';

const SCOPE = 'host:user-1';
const THREAD = 'dev-1::s-1';

const failed = (clientId: string, overrides: Partial<FailedSend> = {}): FailedSend => ({
  clientId,
  createdAt: 1_000,
  text: `text ${clientId}`,
  attachments: [],
  deviceId: 'dev-1',
  reason: 'Device busy',
  ...overrides,
});

describe('failedSends', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('keeps each conversation and account apart', () => {
    putFailedSend(SCOPE, THREAD, failed('a'));
    putFailedSend(SCOPE, 'dev-1::s-2', failed('b'));
    putFailedSend('host:user-2', THREAD, failed('c'));
    expect(listFailedSends(SCOPE, THREAD).map((send) => send.clientId)).toEqual(['a']);
    invalidateAccountStores(SCOPE);
    expect(listFailedSends(SCOPE, THREAD)).toEqual([]);
    expect(listFailedSends('host:user-2', THREAD).map((send) => send.clientId)).toEqual(['c']);
  });

  it('replaces a send that fails again instead of listing it twice', () => {
    putFailedSend(SCOPE, THREAD, failed('a'));
    putFailedSend(SCOPE, THREAD, failed('b'));
    putFailedSend(SCOPE, THREAD, failed('a', { createdAt: 2_000 }));
    expect(listFailedSends(SCOPE, THREAD).map((send) => [send.clientId, send.createdAt])).toEqual([
      ['b', 1_000],
      ['a', 2_000],
    ]);
    removeFailedSends(SCOPE, THREAD, new Set(['a', 'b']));
    expect(listFailedSends(SCOPE, THREAD)).toEqual([]);
  });

  it('does not store a failure that arrives after the account signed out', () => {
    const expectedGenerations = failedSendGenerations(SCOPE);
    bumpInvalidationGeneration(SCOPE, CACHE_INVALIDATION_STORAGE_KEY);
    expect(putFailedSend(SCOPE, THREAD, failed('a'), { expectedGenerations })).toBe(false);
    expect(listFailedSends(SCOPE, THREAD)).toEqual([]);
  });

  it('hands back local files while they are in memory and forgets them once removed', () => {
    const uploaded = {
      id: 'f', name: 'a.txt', originalName: 'a.txt', ext: 'txt', mimeType: 'text/plain',
      category: 'text' as const, path: '/a.txt', sha256: 'x', size: 1,
    };
    const send = failed('a', { attachments: [uploaded] });
    const file = new File(['x'], 'a.txt');
    putFailedSend(SCOPE, THREAD, send, { files: [{ file, uploaded }] });
    expect(failedSendFiles(send)).toEqual([{ file, uploaded }]);
    removeFailedSends(SCOPE, THREAD, new Set(['a']));
    expect(failedSendFiles(send)).toEqual([{ file: null, uploaded }]);
    putFailedSend(SCOPE, THREAD, send, { files: [{ file, uploaded }] });
    invalidateAccountStores(SCOPE);
    expect(failedSendFiles(send)).toEqual([{ file: null, uploaded }]);
  });

  it('treats a send as delivered once history or the computer has it', () => {
    const sends = ['history', 'queued', 'kept', 'missing'].map((clientId) => failed(clientId));
    const delivered = deliveredFailedSends(
      sends,
      {
        pendingQueue: [{ clientId: 'queued', text: '' }],
        queuePaused: false,
        turnInProgress: false,
        error: null,
        errorRetryText: null,
        unsentInputs: [{ generation: 'g', receivedAt: 1, item: { clientId: 'kept', text: '' } }],
      },
      new Set(['history']),
    );
    expect([...delivered]).toEqual(['history', 'queued', 'kept']);
  });
});
