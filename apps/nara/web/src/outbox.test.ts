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
  deliveredOutboxEntries,
  outboxFiles,
  listOutbox,
  keepPlanChoice,
  moveFailedSends,
  putOutboxEntry,
  removeOutboxEntries,
  turnsPlanOff,
  subscribeOutbox,
  type OutboxEntry,
} from './outbox';
import { invalidateAccountStores } from './scopedStorage';

const SCOPE = 'host:user-1';
const THREAD = 'dev-1::s-1';

const failed = (clientId: string, overrides: Partial<OutboxEntry> = {}): OutboxEntry => ({
  clientId,
  state: 'failed',
  createdAt: 1_000,
  text: `text ${clientId}`,
  attachments: [],
  deviceId: 'dev-1',
  reason: 'Device busy',
  ...overrides,
});

describe('outbox', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('keeps each conversation and account apart', () => {
    putOutboxEntry(SCOPE, THREAD, failed('a'));
    putOutboxEntry(SCOPE, 'dev-1::s-2', failed('b'));
    putOutboxEntry('host:user-2', THREAD, failed('c'));
    expect(listOutbox(SCOPE, THREAD).map((send) => send.clientId)).toEqual(['a']);
    invalidateAccountStores(SCOPE);
    expect(listOutbox(SCOPE, THREAD)).toEqual([]);
    expect(listOutbox('host:user-2', THREAD).map((send) => send.clientId)).toEqual(['c']);
  });

  it('replaces a send that fails again instead of listing it twice', () => {
    putOutboxEntry(SCOPE, THREAD, failed('a'));
    putOutboxEntry(SCOPE, THREAD, failed('b'));
    putOutboxEntry(SCOPE, THREAD, failed('a', { createdAt: 2_000 }));
    expect(listOutbox(SCOPE, THREAD).map((send) => [send.clientId, send.createdAt])).toEqual([
      ['b', 1_000],
      ['a', 2_000],
    ]);
    removeOutboxEntries(SCOPE, THREAD, new Set(['a', 'b']));
    expect(listOutbox(SCOPE, THREAD)).toEqual([]);
  });

  it('keeps messages written by two tabs at once', () => {
    putOutboxEntry(SCOPE, THREAD, failed('accepted'));
    putOutboxEntry(SCOPE, THREAD, failed('new'));
    removeOutboxEntries(SCOPE, THREAD, new Set(['accepted']));
    const keys = Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i)!);
    expect(keys.filter((key) => key.startsWith('nara_outbox_v1::'))).toHaveLength(1);
    expect(listOutbox(SCOPE, THREAD).map((send) => send.clientId)).toEqual(['new']);
  });

  it('carries over messages the previous version kept as failed', () => {
    const { state: _state, ...old } = failed('old');
    localStorage.setItem(
      `nara_failed_sends_v1::${encodeURIComponent(SCOPE)}::${encodeURIComponent(THREAD)}`,
      JSON.stringify({ v: 1, data: [old, { ...old, clientId: 'older-tie' }], scopeGen: 0, globalGen: 0 }),
    );
    moveFailedSends();
    expect(listOutbox(SCOPE, THREAD)).toMatchObject([
      { clientId: 'old', state: 'failed', reason: 'Device busy' },
      { clientId: 'older-tie', state: 'failed' },
    ]);
    expect(localStorage.length).toBe(2);
  });

  it('leaves behind the older messages it has no room to carry over', () => {
    const { state: _state, ...old } = failed('old');
    const source = `nara_failed_sends_v1::${encodeURIComponent(SCOPE)}::${encodeURIComponent(THREAD)}`;
    localStorage.setItem(
      source,
      JSON.stringify({ v: 1, data: [old, { ...old, clientId: 'no-room' }], scopeGen: 0, globalGen: 0 }),
    );
    const setItem = localStorage.setItem.bind(localStorage);
    const full = vi.spyOn(localStorage, 'setItem').mockImplementation((key, value) => {
      if (key.startsWith('nara_outbox_v1::') && key.endsWith('no-room')) throw new Error('QuotaExceededError');
      setItem(key, value);
    });
    moveFailedSends();
    expect(listOutbox(SCOPE, THREAD).map((send) => send.clientId)).toEqual(['old', 'no-room']);
    expect(JSON.parse(localStorage.getItem(source)!).data).toMatchObject([{ clientId: 'no-room' }]);
    full.mockRestore();
    moveFailedSends();
    expect(localStorage.getItem(source)).toBeNull();
    const saved = Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i)!);
    expect(saved.filter((key) => key.startsWith('nara_outbox_v1::'))).toHaveLength(2);
    expect(listOutbox(SCOPE, THREAD).map((send) => send.clientId)).toEqual(['old', 'no-room']);
  });

  it('leaves Plan alone when it was chosen again after the message was queued', () => {
    const plan = failed('plan', { state: 'waiting', planMode: true });
    putOutboxEntry(SCOPE, THREAD, plan);
    putOutboxEntry(SCOPE, THREAD, failed('plain', { state: 'waiting' }));
    expect(turnsPlanOff(SCOPE, THREAD, plan)).toBe(true);
    expect(turnsPlanOff(SCOPE, THREAD, failed('plain'))).toBe(false);
    keepPlanChoice(SCOPE, THREAD);
    expect(turnsPlanOff(SCOPE, THREAD, plan)).toBe(false);
  });

  it('hands back local files while they are in memory and forgets them once removed', () => {
    const uploaded = {
      id: 'f', name: 'a.txt', originalName: 'a.txt', ext: 'txt', mimeType: 'text/plain',
      category: 'text' as const, path: '/a.txt', sha256: 'x', size: 1,
    };
    const send = failed('a', { attachments: [uploaded] });
    const file = new File(['x'], 'a.txt');
    putOutboxEntry(SCOPE, THREAD, send, { files: [{ file, uploaded }] });
    expect(outboxFiles(send)).toEqual([{ file, uploaded }]);
    removeOutboxEntries(SCOPE, THREAD, new Set(['a']));
    expect(outboxFiles(send)).toEqual([{ file: null, uploaded }]);
    putOutboxEntry(SCOPE, THREAD, send, { files: [{ file, uploaded }] });
    invalidateAccountStores(SCOPE);
    expect(outboxFiles(send)).toEqual([{ file: null, uploaded }]);
  });

  it('warns before leaving only while a message exists nowhere but in this page', () => {
    const leave = () => {
      const event = new Event('beforeunload', { cancelable: true });
      window.dispatchEvent(event);
      return event.defaultPrevented;
    };
    const unsubscribe = subscribeOutbox(() => undefined);
    putOutboxEntry(SCOPE, THREAD, failed('saved'));
    expect(leave()).toBe(false);
    const full = vi.spyOn(localStorage, 'setItem').mockImplementation(() => {
      throw new DOMException('full', 'QuotaExceededError');
    });
    expect(putOutboxEntry(SCOPE, THREAD, failed('unsaved'))).toBe(true);
    full.mockRestore();
    expect(leave()).toBe(true);
    removeOutboxEntries(SCOPE, THREAD, new Set(['unsaved']));
    expect(leave()).toBe(false);
    unsubscribe();
  });

  it('treats a send as delivered once history or the computer has it', () => {
    const sends = ['history', 'queued', 'kept', 'missing'].map((clientId) => failed(clientId));
    const delivered = deliveredOutboxEntries(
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
