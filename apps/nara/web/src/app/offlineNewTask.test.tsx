// @vitest-environment jsdom
import { act, useRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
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

import { api } from '../api';
import {
  enqueueCoordinatedModelSwitch,
  flushCoordinatedModelSwitch,
} from '../components/thread/modelSwitchCoordinator';
import { leavingLosesOutbox, listOutbox, putOutboxEntry, removeOutboxEntries, type OutboxEntry } from '../outbox';
import { kickOutbox, withdrawOutboxEntry } from '../outboxRunner';
import { readStoredCreations, storeCreationsPatch } from '../pendingCreationStore';
import type { NewThreadDraftSubmission, PendingThreadCreation } from '../pendingThreadCreation';
import { ThreadNotificationTracker } from '../pwa';
import { ThreadSessionStore } from '../threadSessionStore';
import type { RunnerDevice, UnifiedThread } from '../types';
import type { AppSharedState } from './types';
import { useOutboxDelivery } from './useOutboxDelivery';
import {
  usePendingCreationsState,
  usePendingThreadCreations,
  type UsePendingThreadCreationsParams,
} from './usePendingThreadCreations';

let seq = 0;
let AUTH = '';
let SCOPE = '';
const ONLINE: ReadonlySet<string> = new Set(['dev-1']);
const NONE: ReadonlySet<string> = new Set();

const runner = (online: boolean) =>
  ({ deviceId: 'dev-1', name: 'Studio', platform: 'darwin', online, remoteControlEnabled: true }) as RunnerDevice;

const DRAFT: NewThreadDraftSubmission = {
  executorId: 'dev-1',
  runnerName: 'Studio',
  agentKind: 'codex',
  model: 'gpt-5',
  workingDir: '/work/cindy',
  prompt: 'first ask',
  clientId: 'c-first',
};

describe('new task without a connection', () => {
  let container: HTMLDivElement;
  let root: Root;
  let store: ThreadSessionStore;
  let state: ReturnType<typeof usePendingCreationsState>;
  let actions: ReturnType<typeof usePendingThreadCreations>;
  let threads: UnifiedThread[];
  const toast = vi.fn();
  const createThread = vi.spyOn(api, 'createThread');
  const sendMessage = vi.spyOn(api, 'sendMessage');

  function Harness({ online }: { online: boolean }) {
    const refs = useRef({
      authScopeKeyRef: { current: AUTH },
      controllerStatusRef: { current: 'online' },
      runnersRef: { current: [] as RunnerDevice[] },
      statusModeRef: { current: 'active' },
      threadsRef: { current: [] as UnifiedThread[] },
      setThreads: (update: (prev: UnifiedThread[]) => UnifiedThread[]) => {
        threads = update(threads);
      },
      setStatusMode: () => undefined,
      setDeepLinkUnavailableId: () => undefined,
    });
    refs.current.controllerStatusRef.current = online ? 'online' : 'connecting';
    refs.current.runnersRef.current = [runner(online)];
    const shared = refs.current as unknown as AppSharedState;
    state = usePendingCreationsState(shared);
    const ref = <T,>(current: T) => useRef(current);
    actions = usePendingThreadCreations({
      shared,
      store,
      state,
      session: {
        messageLoadSeqRef: ref(0),
        threadOpenEpochRef: ref(0),
        pendingSubscribeThreadIdRef: ref(null),
        subscribedThreadIdRef: ref(null),
        resetOlderMessagesState: () => undefined,
        resetInputProjection: () => undefined,
        subscribeActiveThread: async () => undefined,
        loadMessagesForThread: async () => undefined,
      },
      sync: { scheduleThreadsSync: () => undefined },
      routing: { navigate: () => undefined },
      routeActions: { leaveActiveThread: () => store.setThreadId(null) },
      t: (key: string) => key,
      notificationTrackerRef: ref(new ThreadNotificationTracker()),
    } as unknown as UsePendingThreadCreationsParams);
    useOutboxDelivery({
      threadScope: SCOPE,
      groupScope: AUTH,
      controllerOnline: online,
      onlineRunnerIds: online ? ONLINE : NONE,
      threadById: new Map(threads.map((thread) => [thread.id, thread])),
      pendingState: state,
      createFromOutbox: actions.createFromOutbox,
      dismissCreation: actions.handleDismissPendingCreation,
      groups: [],
      unarchiveAfterSend: {
        revisionOf: () => 0,
        afterSendAccepted: async () => undefined,
        noteUserArchiveChange: async () => undefined,
      },
      locale: 'en',
      showToast: toast,
      t: (key) => key,
    });
    return null;
  }

  const flush = () =>
    act(async () => {
      for (let i = 0; i < 20; i += 1) await Promise.resolve();
    });
  const render = async (online: boolean) => {
    act(() => root.render(<Harness online={online} />));
    await flush();
  };
  const submit = async (draft: Partial<NewThreadDraftSubmission> = {}) => {
    act(() => actions.handleSubmitNewThreadDraft({ ...DRAFT, ...draft }));
    await flush();
    return store.getTargetThreadId()!;
  };
  const followUp = (threadId: string, clientId: string, text: string) => {
    const entry: OutboxEntry = {
      clientId, state: 'waiting', createdAt: Date.now(), text, attachments: [], deviceId: 'dev-1', reason: '',
    };
    putOutboxEntry(SCOPE, threadId, entry);
    kickOutbox(SCOPE, threadId);
  };
  const mount = () => {
    container = document.createElement('div');
    root = createRoot(container);
    store = new ThreadSessionStore(true);
    threads = [];
  };

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    localStorage.clear();
    SCOPE = `global:u${(seq += 1)}`;
    AUTH = `${SCOPE}:org`;
    toast.mockReset();
    createThread.mockReset().mockImplementation(
      async (payload) =>
        ({
          threadId: `${payload.executorId}::${payload.sessionId}`,
          executorId: payload.executorId,
          sessionId: payload.sessionId!,
        }) as Awaited<ReturnType<typeof api.createThread>>,
    );
    sendMessage.mockReset().mockResolvedValue({ inputProjection: null } as never);
    vi.spyOn(api, 'publishPendingCreationsPatch').mockReturnValue(undefined);
    vi.spyOn(api, 'peekPendingCreations').mockReturnValue({});
    vi.spyOn(api, 'unsubscribeThread').mockResolvedValue(undefined as never);
    vi.spyOn(api, 'flushCache').mockResolvedValue(undefined as never);
    mount();
  });

  afterEach(() => act(() => root.unmount()));

  it('waits offline, survives a reload with its follow-ups and starts once, in order', async () => {
    await render(false);
    const threadId = await submit();
    expect(createThread).not.toHaveBeenCalled();
    expect(state.pendingCreationsById[threadId]).toMatchObject({ status: 'waiting', optimisticMessage: null });
    expect(listOutbox(SCOPE, threadId)).toMatchObject([{ text: 'first ask', state: 'waiting' }]);
    followUp(threadId, 'c-second', 'and then this');

    act(() => root.unmount());
    mount();
    await render(false);
    act(() => state.restoreCreations(AUTH));
    await flush();
    expect(state.pendingCreationsById[threadId]?.status).toBe('waiting');

    await render(true);
    await flush();
    expect(createThread).toHaveBeenCalledTimes(1);
    expect(createThread.mock.calls[0]![0]).toMatchObject({
      prompt: 'first ask',
      clientId: 'c-first',
      workingDir: '/work/cindy',
      model: 'gpt-5',
      sessionId: threadId.split('::')[1],
    });
    expect(sendMessage.mock.calls.map(([id, text]) => [id, text])).toEqual([[threadId, 'and then this']]);
    expect(state.pendingCreationsById).toEqual({});
    expect(listOutbox(SCOPE, threadId)).toEqual([]);
    expect(threads.map((thread) => thread.id)).toEqual([threadId]);
  });

  it('turns a lost connection during creation into waiting and retries under the same ids', async () => {
    await render(true);
    createThread.mockRejectedValueOnce(
      Object.assign(new Error('RPC timed out'), { code: 'RPC_TIMEOUT', uncertainDelivery: true }),
    );
    createThread.mockRejectedValueOnce(Object.assign(new Error('offline'), { code: 'DEVICE_OFFLINE' }));
    const threadId = await submit();
    expect(state.pendingCreationsById[threadId]?.status).toBe('waiting');
    expect(listOutbox(SCOPE, threadId)).toMatchObject([{ clientId: 'c-first', uncertain: true }]);
    await render(false);
    await render(true);
    const ids = createThread.mock.calls.map(([payload]) => [payload.sessionId, payload.clientId]);
    expect(ids.length).toBeGreaterThan(1);
    expect(new Set(ids.map((id) => id.join())).size).toBe(1);
    expect(state.pendingCreationsById).toEqual({});
  });

  it('keeps every task that tabs create at the same time', () => {
    const creation = (threadId: string) =>
      ({
        threadId, executorId: 'dev-1', sessionId: threadId, clientId: `c-${threadId}`,
        payload: {}, optimisticThread: {}, status: 'waiting',
      }) as unknown as PendingThreadCreation;
    storeCreationsPatch(AUTH, { a: creation('a') });
    const otherTab = { ...creation('b') };
    const [key] = Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i)!).filter(
      (name) => name.startsWith('nara_pending_tasks_v1::'),
    );
    localStorage.setItem(
      key!.replace(/::a$/, '::b'),
      localStorage.getItem(key!)!.replace(/"data":\{.*\}(?=,|\}$)/, `"data":${JSON.stringify(otherTab)}`),
    );
    storeCreationsPatch(AUTH, { a: { ...creation('a'), sessionCreated: true } });
    expect(Object.keys(readStoredCreations(AUTH)).sort()).toEqual(['a', 'b']);
    storeCreationsPatch(AUTH, { a: null });
    expect(Object.keys(readStoredCreations(AUTH))).toEqual(['b']);
  });

  it('starts a stored task this tab has not been told about', async () => {
    await render(false);
    const threadId = await submit();
    state.pendingCreationsRef.current = {};
    await render(true);
    await flush();
    expect(createThread).toHaveBeenCalledTimes(1);
    expect(listOutbox(SCOPE, threadId)).toEqual([]);
    expect(readStoredCreations(AUTH)).toEqual({});
  });

  it('warns before leaving when a task could not be saved', async () => {
    const setItem = localStorage.setItem.bind(localStorage);
    const full = vi.spyOn(localStorage, 'setItem').mockImplementation((key, value) => {
      if (key.startsWith('nara_pending_tasks_v1::')) throw new Error('QuotaExceededError');
      setItem(key, value);
    });
    await render(false);
    const threadId = await submit();
    expect(leavingLosesOutbox()).toBe(true);
    full.mockRestore();
    act(() => actions.handleDismissPendingCreation(threadId));
    expect(leavingLosesOutbox()).toBe(false);
  });

  it('sends what another tab left behind, but never into a task that moved away', async () => {
    const left = (threadId: string, clientId: string) =>
      act(() => {
        putOutboxEntry(SCOPE, threadId, {
          clientId, state: 'waiting', createdAt: 1, text: clientId, attachments: [], deviceId: 'dev-1', reason: '',
        });
      });
    threads = [
      { id: 'dev-1::here', executorId: 'dev-1' },
      { id: 'dev-1::gone', executorId: 'dev-1', taskMove: { state: 'moved', deviceId: 'dev-2', sessionId: 'x' } },
    ] as UnifiedThread[];
    await render(true);
    left('dev-1::here', 'c-here');
    left('dev-1::gone', 'c-gone');
    await flush();
    expect(sendMessage.mock.calls.map(([id]) => id)).toEqual(['dev-1::here']);
    expect(listOutbox(SCOPE, 'dev-1::gone')).toMatchObject([{ state: 'waiting' }]);
  });

  it('asks before retrying a separate copy that may already exist', async () => {
    await render(true);
    createThread.mockRejectedValueOnce(
      Object.assign(new Error('RPC timed out'), { code: 'RPC_TIMEOUT', uncertainDelivery: true }),
    );
    const threadId = await submit({ worktree: { baseBranch: 'main' } as never });
    followUp(threadId, 'c-second', 'and then this');
    await render(false);
    await render(true);
    expect(createThread).toHaveBeenCalledTimes(1);
    expect(listOutbox(SCOPE, threadId)).toMatchObject([
      { state: 'failed', uncertain: true },
      { state: 'failed', held: true },
    ]);
  });

  it('waits for a pending model switch before sending to a task that is off screen', async () => {
    await render(true);
    let finish!: () => void;
    act(() =>
      enqueueCoordinatedModelSwitch({
        accountScope: SCOPE,
        threadId: 'dev-1::s-7',
        execute: () => new Promise<void>((resolve) => (finish = resolve)),
      } as unknown as Parameters<typeof enqueueCoordinatedModelSwitch>[0]),
    );
    act(() => flushCoordinatedModelSwitch(SCOPE, 'dev-1::s-7'));
    followUp('dev-1::s-7', 'c-switch', 'with the new model');
    await flush();
    expect(sendMessage).not.toHaveBeenCalled();
    finish();
    await flush();
    expect(sendMessage).toHaveBeenCalledTimes(1);
  });

  it('keeps the task when its message shows up before the computer answers', async () => {
    await render(false);
    const threadId = await submit();
    createThread.mockReturnValueOnce(new Promise(() => undefined));
    await render(true);
    act(() => {
      actions.confirmWaitingCreation(threadId);
      removeOutboxEntries(SCOPE, threadId, new Set(['c-first']));
    });
    await flush();
    expect(state.pendingCreationsById).toEqual({});
    expect(threads.map((thread) => thread.id)).toEqual([threadId]);
    expect(store.getTargetThreadId()).toBe(threadId);
  });

  it('asks before repeating a separate copy started from the outbox', async () => {
    await render(false);
    const threadId = await submit({ worktree: { baseBranch: 'main' } as never });
    createThread.mockRejectedValue(
      Object.assign(new Error('RPC timed out'), { code: 'RPC_TIMEOUT', uncertainDelivery: true }),
    );
    await render(true);
    await render(false);
    await render(true);
    expect(createThread).toHaveBeenCalledTimes(1);
    expect(listOutbox(SCOPE, threadId)).toMatchObject([{ state: 'failed', uncertain: true }]);
  });

  it('keeps the error card when the computer refuses the task', async () => {
    await render(true);
    createThread.mockRejectedValueOnce(new Error('Folder not found'));
    const threadId = await submit();
    expect(state.pendingCreationsById[threadId]).toMatchObject({ status: 'error', error: 'Folder not found' });
    expect(listOutbox(SCOPE, threadId)).toEqual([]);
  });

  it('brings the whole task back to the form when its only message is withdrawn', async () => {
    await render(false);
    const threadId = await submit();
    act(() => actions.handleEditPendingCreation(threadId));
    expect(state.newThreadRestoreDraft).toMatchObject({
      executorId: 'dev-1', workingDir: '/work/cindy', prompt: 'first ask',
    });
    expect(state.pendingCreationsById).toEqual({});
    await render(true);
    expect(createThread).not.toHaveBeenCalled();
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it('starts the task with the next message when the first is deleted, and drops an emptied task', async () => {
    await render(false);
    const kept = await submit();
    followUp(kept, 'c-second', 'start with me');
    act(() => void withdrawOutboxEntry(SCOPE, kept, 'c-first', { discard: true }));
    await flush();
    const emptied = await submit({ clientId: 'c-other', prompt: 'never mind' });
    act(() => void withdrawOutboxEntry(SCOPE, emptied, 'c-other', { discard: true }));
    await flush();
    expect(Object.keys(state.pendingCreationsById)).toEqual([kept]);
    await render(true);
    expect(createThread.mock.calls.map(([payload]) => payload.prompt)).toEqual(['start with me']);
  });

  it('recovers a task that was being created when the page closed', async () => {
    await render(true);
    createThread.mockReturnValueOnce(new Promise(() => undefined));
    const threadId = await submit();
    expect(state.pendingCreationsById[threadId]?.status).toBe('creating');
    act(() => root.unmount());
    mount();
    await render(true);
    act(() => state.restoreCreations(AUTH));
    await flush();
    expect(createThread).toHaveBeenCalledTimes(2);
    expect(createThread.mock.calls[1]![0]).toMatchObject({
      prompt: 'first ask', clientId: 'c-first', sessionId: threadId.split('::')[1],
    });
    expect(state.pendingCreationsById).toEqual({});
  });

  it('delivers to a task that is not on screen and reports a withdrawal that came too late', async () => {
    const withdraw = vi.spyOn(api, 'withdrawQueuedInput').mockResolvedValue({ removed: false } as never);
    await render(false);
    followUp('dev-1::s-9', 'c-bg', 'background words');
    putOutboxEntry(SCOPE, 'dev-1::s-8', {
      clientId: 'c-late', state: 'withdrawn', createdAt: 1, text: 'too late', attachments: [],
      deviceId: 'dev-1', reason: '', uncertain: true,
    });
    await render(true);
    expect(sendMessage).toHaveBeenCalledExactlyOnceWith(
      'dev-1::s-9', 'background words', 'enqueue', [], { clientId: 'c-bg' },
    );
    expect(withdraw).toHaveBeenCalledExactlyOnceWith('dev-1::s-8', 'c-late');
    expect(toast).toHaveBeenCalledExactlyOnceWith('outbox.tooLate');
  });
});
