// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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

import { api } from './api';
import type { NaraSerializedAttachment } from './attachments';
import {
  ATTACHMENT_LOST,
  listOutbox,
  putOutboxEntry,
  requeueOutboxEntry,
  stageLocalAttachment,
  type OutboxEntry,
} from './outbox';
import {
  kickOutbox,
  onTooLateWithdrawal,
  outboxNotReady,
  pauseOutbox,
  readFilesToRestore,
  registerOutboxRoute,
  resumeOutbox,
  setFallbackOutboxRoute,
  withdrawOutboxEntry,
  type OutboxRoute,
} from './outboxRunner';

let seq = 0;
let SCOPE = '';
const THREAD = 'dev-1::s-1';
const cleanups: (() => void)[] = [];

const waiting = (clientId: string, overrides: Partial<OutboxEntry> = {}): OutboxEntry => ({
  clientId,
  state: 'waiting',
  createdAt: 1_000,
  text: `text ${clientId}`,
  attachments: [],
  deviceId: 'dev-1',
  reason: '',
  ...overrides,
});

const put = (...entries: OutboxEntry[]) => {
  for (const entry of entries) putOutboxEntry(SCOPE, THREAD, entry);
};
const states = () => listOutbox(SCOPE, THREAD).map((entry) => `${entry.clientId}:${entry.state}`);
const flush = () => vi.advanceTimersByTimeAsync(0);
const linkDown = () =>
  Object.assign(new Error('Device is offline'), { code: 'DEVICE_OFFLINE', uncertainDelivery: false });
const noAnswer = () =>
  Object.assign(new Error('RPC timed out'), { code: 'RPC_TIMEOUT', uncertainDelivery: true });

function connect(route: Partial<OutboxRoute> = {}) {
  const sent: string[] = [];
  const send = vi.fn(async (entry: OutboxEntry) => void sent.push(entry.clientId));
  const full: OutboxRoute = { ready: () => true, send, ...route };
  const disconnect = registerOutboxRoute(SCOPE, THREAD, full);
  cleanups.push(disconnect);
  return { sent, send, disconnect };
}

describe('outbox runner', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    localStorage.clear();
    SCOPE = `host:runner-${(seq += 1)}`;
  });

  afterEach(() => {
    for (const cleanup of cleanups.splice(0)) cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('sends one message at a time in the order they were written', async () => {
    const releases: (() => void)[] = [];
    const order: string[] = [];
    put(waiting('a'), waiting('b'), waiting('c'));
    connect({
      send: (entry) => {
        order.push(entry.clientId);
        return new Promise((resolve) => releases.push(resolve));
      },
    });
    await flush();
    expect(order).toEqual(['a']);
    kickOutbox(SCOPE, THREAD);
    await flush();
    expect(order).toEqual(['a']);
    releases[0]!();
    await flush();
    releases[1]!();
    await flush();
    expect(order).toEqual(['a', 'b', 'c']);
    releases[2]!();
    await flush();
    expect(states()).toEqual([]);
  });

  it('records that an attempt may have arrived before anything goes on the wire', async () => {
    let seen: boolean | undefined;
    put(waiting('a'));
    connect({ send: async () => void (seen = listOutbox(SCOPE, THREAD)[0]!.uncertain) });
    await flush();
    expect(seen).toBe(true);
  });

  it('keeps everything waiting while the link is down and never gives up on it', async () => {
    const send = vi.fn(async (_entry: OutboxEntry): Promise<void> => {
      throw linkDown();
    });
    put(waiting('a'), waiting('b'));
    connect({ send });
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(states()).toEqual(['a:waiting', 'b:waiting']);
    expect(new Set(send.mock.calls.map(([entry]) => entry.clientId))).toEqual(new Set(['a']));
    expect(listOutbox(SCOPE, THREAD)[0]!.uncertain).toBe(false);
    const before = send.mock.calls.length;
    send.mockImplementation(async () => undefined);
    resumeOutbox(SCOPE);
    await flush();
    expect(send.mock.calls.slice(before).map(([entry]) => entry.clientId)).toEqual(['a', 'b']);
    expect(states()).toEqual([]);
  });

  it('retries an unanswered send under the same id and then asks the person', async () => {
    const send = vi.fn(async (_entry: OutboxEntry): Promise<void> => {
      throw noAnswer();
    });
    put(waiting('a'), waiting('b'));
    connect({ send });
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(send).toHaveBeenCalledTimes(5);
    expect(new Set(send.mock.calls.map(([entry]) => entry.clientId))).toEqual(new Set(['a']));
    expect(listOutbox(SCOPE, THREAD)).toMatchObject([
      { clientId: 'a', state: 'failed', uncertain: true },
      { clientId: 'b', state: 'failed', held: true },
    ]);
  });

  it('holds later messages behind a rejected one and resends them together in order', async () => {
    const order: string[] = [];
    let reject = true;
    put(waiting('a'), waiting('b'), waiting('c'));
    connect({
      send: async (entry) => {
        if (reject) throw new Error('Device busy');
        order.push(entry.clientId);
      },
    });
    await flush();
    expect(listOutbox(SCOPE, THREAD)).toMatchObject([
      { clientId: 'a', state: 'failed', reason: 'Device busy' },
      { clientId: 'b', state: 'failed', held: true, reason: '' },
      { clientId: 'c', state: 'failed', held: true, reason: '' },
    ]);
    reject = false;
    requeueOutboxEntry(SCOPE, THREAD, 'a');
    kickOutbox(SCOPE, THREAD);
    await flush();
    expect(order).toEqual(['a', 'b', 'c']);
  });

  it('withdraws a message that never left without asking the computer', async () => {
    const withdraw = vi.fn(async () => true);
    put(waiting('a'), waiting('b'));
    expect(withdrawOutboxEntry(SCOPE, THREAD, 'a')).toMatchObject({ text: 'text a' });
    const { sent } = connect({ withdraw });
    await flush();
    expect(sent).toEqual(['b']);
    expect(withdraw).not.toHaveBeenCalled();
  });

  it('asks the computer to drop a withdrawn message that may have arrived, before anything newer', async () => {
    const log: string[] = [];
    put(waiting('a', { uncertain: true }), waiting('b'));
    withdrawOutboxEntry(SCOPE, THREAD, 'a');
    expect(states()).toEqual(['a:withdrawn', 'b:waiting']);
    connect({
      withdraw: async (entry) => {
        log.push(`withdraw ${entry.clientId}`);
        return true;
      },
      send: async (entry) => void log.push(`send ${entry.clientId}`),
    });
    await flush();
    expect(log).toEqual(['withdraw a', 'send b']);
    expect(states()).toEqual([]);
  });

  it('says so and holds newer messages when a withdrawal came too late', async () => {
    const late = vi.fn();
    cleanups.push(onTooLateWithdrawal(late));
    put(waiting('a', { uncertain: true }), waiting('b'));
    withdrawOutboxEntry(SCOPE, THREAD, 'a');
    const { sent } = connect({ withdraw: async () => false });
    await flush();
    expect(late).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ id: THREAD, entry: expect.objectContaining({ clientId: 'a' }) }),
    );
    expect(sent).toEqual([]);
    expect(listOutbox(SCOPE, THREAD)).toMatchObject([{ clientId: 'b', state: 'failed', held: true }]);
  });

  it('drops a message withdrawn mid-send only after the computer confirms', async () => {
    let fail!: (error: unknown) => void;
    const withdraw = vi.fn(async () => true);
    put(waiting('a'));
    connect({ send: () => new Promise((_resolve, reject) => (fail = reject)), withdraw });
    await flush();
    withdrawOutboxEntry(SCOPE, THREAD, 'a');
    fail(noAnswer());
    await vi.advanceTimersByTimeAsync(1_000);
    expect(withdraw).toHaveBeenCalledTimes(1);
    expect(states()).toEqual([]);
  });

  it('hands a stopped message back instead of resending it', async () => {
    const onStopped = vi.fn();
    put(waiting('a'));
    connect({
      send: async () => {
        throw Object.assign(new Error('stopped'), { code: 'CANCELLED_BY_STOP' });
      },
      onStopped,
    });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(onStopped).toHaveBeenCalledTimes(1);
    expect(states()).toEqual(['a:failed']);
  });

  it('uploads files picked offline before sending the message that carries them', async () => {
    const uploaded = { id: 'u', name: 'a.txt', path: '/up/a.txt' } as NaraSerializedAttachment;
    const local = stageLocalAttachment(
      SCOPE,
      new File(['x'], 'a.txt', { type: 'text/plain' }),
      Promise.resolve(uploaded),
    );
    const upload = vi.spyOn(api, 'uploadAttachment');
    put(waiting('a', { attachments: [local] }));
    const { send } = connect();
    await flush();
    expect(send.mock.calls[0]![0].attachments).toEqual([uploaded]);
    expect(upload).not.toHaveBeenCalled();
    expect(states()).toEqual([]);
  });

  it('does not dispatch a message withdrawn while its command was still being resolved', async () => {
    const dispatched = vi.fn();
    let resolved!: () => void;
    put(waiting('a'));
    connect({
      send: async (_entry, stillWanted) => {
        await new Promise<void>((resolve) => (resolved = resolve));
        if (!stillWanted()) throw outboxNotReady();
        dispatched();
      },
    });
    await flush();
    withdrawOutboxEntry(SCOPE, THREAD, 'a');
    resolved();
    await flush();
    expect(dispatched).not.toHaveBeenCalled();
    expect(states()).toEqual([]);
  });

  it('asks before repeating an unanswered send the route cannot safely repeat', async () => {
    const send = vi.fn(async () => {
      throw noAnswer();
    });
    put(waiting('a'), waiting('b'));
    connect({ send, asksBeforeRetry: () => true });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(send).toHaveBeenCalledTimes(1);
    expect(states()).toEqual(['a:failed', 'b:failed']);
  });

  it('asks before repeating an unsafe send that a closed page left unanswered', async () => {
    put(waiting('a', { uncertain: true }), waiting('b'));
    const { sent } = connect({ asksBeforeRetry: () => true });
    await flush();
    expect(sent).toEqual([]);
    expect(states()).toEqual(['a:failed', 'b:failed']);
    requeueOutboxEntry(SCOPE, THREAD, 'a');
    kickOutbox(SCOPE, THREAD);
    await flush();
    expect(states()).toEqual([]);
  });

  it('holds everything while a setting is still changing, on screen or not', async () => {
    const resume = pauseOutbox(SCOPE, THREAD);
    put(waiting('a'));
    const { sent } = connect();
    await flush();
    expect(sent).toEqual([]);
    resume();
    await flush();
    expect(sent).toEqual(['a']);
  });

  it('checks again that it may send once an upload has finished', async () => {
    let finish!: (file: NaraSerializedAttachment) => void;
    let ready = true;
    const local = stageLocalAttachment(
      SCOPE,
      new File(['x'], 'a.txt', { type: 'text/plain' }),
      new Promise((resolve) => (finish = resolve)),
    );
    put(waiting('a', { attachments: [local] }));
    const send = vi.fn(async () => undefined);
    connect({ ready: () => ready, send });
    await flush();
    ready = false;
    finish({ id: 'u', name: 'a.txt', path: '/up/a.txt' } as NaraSerializedAttachment);
    await flush();
    expect(send).not.toHaveBeenCalled();
    ready = true;
    resumeOutbox(SCOPE);
    await flush();
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('keeps a message whose file cannot be read, and gives back the words on a second try', async () => {
    const lost = {
      id: 'l', name: 'a.txt', originalName: 'a.txt', ext: 'txt', mimeType: 'text/plain',
      category: 'text' as const, path: 'nara-local:gone', sha256: '', size: 1,
    };
    put(waiting('a', { attachments: [lost] }), waiting('b'));
    const entry = () => listOutbox(SCOPE, THREAD)[0]!;
    expect(await readFilesToRestore(SCOPE, THREAD, entry())).toBeNull();
    expect(entry()).toMatchObject({ state: 'failed', reason: ATTACHMENT_LOST, attachments: [{ id: 'l' }] });
    expect(states()).toEqual(['a:failed', 'b:failed']);
    expect(await readFilesToRestore(SCOPE, THREAD, entry())).toEqual([]);
  });

  it('remembers which host a message went to before it goes out', async () => {
    put(waiting('a'));
    connect({
      target: () => 'host-b',
      send: async () => {
        throw noAnswer();
      },
    });
    await flush();
    expect(listOutbox(SCOPE, THREAD)[0]).toMatchObject({ deviceId: 'host-b', uncertain: true });
  });

  it('warns without holding newer messages when nobody can confirm a withdrawal', async () => {
    const late = vi.fn();
    cleanups.push(onTooLateWithdrawal(late));
    put(waiting('a', { uncertain: true }), waiting('b'));
    withdrawOutboxEntry(SCOPE, THREAD, 'a');
    const { sent } = connect({ withdraw: async () => 'unconfirmed' });
    await flush();
    expect(late).toHaveBeenCalledTimes(1);
    expect(sent).toEqual(['b']);
  });

  it('falls back to the app route once the conversation is off screen', async () => {
    const sent: string[] = [];
    cleanups.push(
      setFallbackOutboxRoute((scope, id) =>
        scope === SCOPE && id === THREAD
          ? { ready: () => true, send: async (entry) => void sent.push(entry.clientId) }
          : null,
      ),
    );
    const view = connect({ ready: () => false });
    put(waiting('a'));
    kickOutbox(SCOPE, THREAD);
    await flush();
    expect(sent).toEqual([]);
    view.disconnect();
    await flush();
    expect(sent).toEqual(['a']);
  });
});
