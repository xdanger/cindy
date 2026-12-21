// @vitest-environment jsdom
import { act, useSyncExternalStore } from 'react';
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
import { I18nProvider } from '../i18n';
import { decodeRemotePush } from '../net/remoteEvents';
import { ThreadLiveStateStore } from '../net/threadLiveState';
import {
  EMPTY_STREAMING,
  reconcileStreamingWithMessages,
  type StreamingState,
} from '../streamingReconcile';
import { ThreadSessionStore, type ThreadSessionRemotePushCallbacks } from '../threadSessionStore';
import { buildTranscriptItems } from '../transcriptModel';
import type { RawMessage, UnifiedThread } from '../types';
import { ThreadView } from './ThreadView';

const THREAD: UnifiedThread = {
  id: 'dev-1::sess-settle',
  sessionId: 'sess-settle',
  executorId: 'dev-1',
  executorName: 'Mac Studio',
  executorOnline: true,
  title: 'Long summary settle test',
  preview: null,
  workingDir: '/work/cindy',
  projectDir: '/work/cindy',
  projectName: 'cindy',
  agentKind: 'codex',
  model: 'gpt-5',
  status: 'active',
  pinned: false,
  running: false,
  needsYou: false,
  waitingOn: 'none',
  pendingInteractionCount: 0,
  createdAt: 1_000,
  updatedAt: 2_000,
};

const LONG_SUMMARY_CHUNKS = [
  '## Root Cause Summary\n\nFirst paragraph explaining the streaming handoff.\n\n',
  'Second paragraph covering React key reconciliation and markdown block preservation.\n\n',
  '```ts\nexport function keepStable() {\n  return true;\n}\n```\n\n',
  'Final conclusion confirming zero flicker and stable scroll offset.',
];

const LONG_SUMMARY_TEXT = LONG_SUMMARY_CHUNKS.join('');

function makeBaseHistory(): RawMessage[] {
  return [
    {
      id: 'u-1',
      clientId: 'u-1',
      role: 'user',
      content: 'Investigate the bug and summarize the findings.',
      createdAt: 1_000,
    },
    {
      id: 'a-work-1',
      clientId: 'a-work-1',
      role: 'assistant',
      content: 'Inspecting the transcript store first.',
      createdAt: 2_000,
    },
    {
      id: 'tu-1',
      clientId: 'tu-1',
      toolUseId: 'call-1',
      role: 'tool_use',
      content: { toolName: 'Read', input: { file_path: '/work/cindy/apps/nara/web/src/threadSessionStore.ts' } },
      createdAt: 2_500,
    },
    {
      id: 'tr-1',
      clientId: 'tr-1',
      toolUseId: 'call-1',
      role: 'tool_result',
      content: 'ok',
      createdAt: 3_000,
    },
    {
      id: 'tu-2',
      clientId: 'tu-2',
      toolUseId: 'call-2',
      role: 'tool_use',
      content: { toolName: 'Grep', input: { pattern: 'markSettled' } },
      createdAt: 3_500,
    },
    {
      id: 'tr-2',
      clientId: 'tr-2',
      toolUseId: 'call-2',
      role: 'tool_result',
      content: '1 match',
      createdAt: 4_000,
    },
  ];
}

function makePushCallbacks(overrides: Partial<ThreadSessionRemotePushCallbacks> = {}): ThreadSessionRemotePushCallbacks {
  return {
    markIdleOnTurnStop: true,
    onReloadMessages: vi.fn(),
    onScheduleCoalescedRefresh: vi.fn(),
    onTurnSettled: vi.fn(),
    onClearAwaitingTurnStart: vi.fn(),
    ...overrides,
  };
}

function StoreBackedThreadView({ store }: { store: ThreadSessionStore }) {
  const snap = useSyncExternalStore(store.subscribe, store.getSnapshot);
  return (
    <I18nProvider initialLocale="en">
      <ThreadView
        activeThread={THREAD}
        featureTabs={[]}
        activeTabId="chat"
        messages={snap.messages}
        streaming={snap.streaming}
        pendingInteractions={snap.pendingInteractions}
        inputProjection={snap.inputProjection}
        inTurn={snap.inTurn}
        loadingMessages={false}
        shortcuts={{ sendMessage: 'Enter', closeTab: 'Mod+W' }}
        onSelectTab={() => undefined}
        onCloseTab={() => undefined}
        onSend={async () => undefined}
        onAbort={async () => undefined}
      />
    </I18nProvider>
  );
}

describe('ThreadView streaming-to-settled continuity and scroll stability', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    HTMLElement.prototype.scrollIntoView = () => {};
    if (typeof globalThis.ResizeObserver === 'undefined') {
      globalThis.ResizeObserver = class {
        observe() {}
        unobserve() {}
        disconnect() {}
      };
    }
    vi.spyOn(api, 'retainDeviceConfig').mockReturnValue(() => undefined);
    vi.spyOn(api, 'getDeviceConfigSnapshot').mockReturnValue({
      primaryLoaded: true,
      coreReady: true,
      hasStalePrimary: false,
      remoteCatalogsFresh: true,
      hasStaleWorkdirs: false,
      meta: { agents: [{ id: 'codex', name: 'Codex' }], providers: [], workdirs: ['/work/cindy'] },
    } as ReturnType<typeof api.getDeviceConfigSnapshot>);
    vi.spyOn(api, 'subscribeEvents').mockReturnValue(() => undefined);
    vi.spyOn(api, 'listSlashCommands').mockResolvedValue({ commands: [] });
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      cb(16);
      return 1;
    });
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => undefined);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.restoreAllMocks();
  });

  function mountStoreView(store: ThreadSessionStore) {
    act(() => {
      root.render(<StoreBackedThreadView store={store} />);
    });
    return container.querySelector<HTMLDivElement>('.nara-thread-scroll')!;
  }

  function pushThroughRuntime(
    liveStore: ThreadLiveStateStore,
    sessionStore: ThreadSessionStore,
    callbacks: ThreadSessionRemotePushCallbacks,
    channel: string,
    payload: unknown,
  ) {
    const push = decodeRemotePush('dev-1', channel, payload);
    const { snapshot: liveSnap } = liveStore.applyRemotePushResult(push);
    if (liveSnap) {
      sessionStore.applyLiveStateSnapshot(liveSnap, {
        setInteractionsKnown: false,
        onClearAwaitingTurnStart: callbacks.onClearAwaitingTurnStart,
      });
    }
    sessionStore.applyRemotePush(push, callbacks);
  }

  it('keeps the streamed summary mounted with identical DOM nodes when done arrives before persisted message', () => {
    const liveStore = new ThreadLiveStateStore();
    const sessionStore = new ThreadSessionStore(true);
    sessionStore.setThreadId(THREAD.id);
    sessionStore.setMessages(makeBaseHistory());
    const callbacks = makePushCallbacks();

    mountStoreView(sessionStore);

    for (const chunk of LONG_SUMMARY_CHUNKS) {
      act(() => {
        pushThroughRuntime(liveStore, sessionStore, callbacks, 'maker:event', {
          sessionId: THREAD.sessionId,
          persistId: 'client-summary-1',
          event: { type: 'text', data: { text: chunk, isFinal: false } },
        });
      });
    }

    const streamingAssistantEl = container.querySelector<HTMLElement>('.nara-msg-assistant');
    const streamingProseEl = streamingAssistantEl?.querySelector<HTMLElement>('.nara-prose');
    const streamingHeadingEl = streamingProseEl?.querySelector<HTMLElement>('h2');
    expect(streamingAssistantEl).not.toBeNull();
    expect(streamingProseEl).not.toBeNull();
    expect(streamingHeadingEl?.textContent).toBe('Root Cause Summary');
    expect(container.querySelector('.nara-fold-section[data-tail="true"]')).toBeNull();
    expect(container.querySelector('button[aria-label="Stop"]')).not.toBeNull();

    act(() => {
      pushThroughRuntime(liveStore, sessionStore, callbacks, 'maker:event', {
        sessionId: THREAD.sessionId,
        persistId: 'client-summary-1',
        event: { type: 'done', data: {} },
      });
    });

    const settlingAssistantEl = container.querySelector<HTMLElement>('.nara-msg-assistant');
    const settlingProseEl = settlingAssistantEl?.querySelector<HTMLElement>('.nara-prose');
    const settlingHeadingEl = settlingProseEl?.querySelector<HTMLElement>('h2');
    expect(settlingAssistantEl).toBe(streamingAssistantEl);
    expect(settlingProseEl).toBe(streamingProseEl);
    expect(settlingHeadingEl).toBe(streamingHeadingEl);
    expect(settlingAssistantEl?.textContent).toContain('Final conclusion confirming zero flicker');
    expect(container.querySelector('.nara-fold-section[data-tail="true"]')).toBeNull();
    expect(sessionStore.getSnapshot().inTurn).toBe(false);
    expect(sessionStore.getSnapshot().streaming.settling).toBe(true);
    expect(container.querySelector('button[aria-label="Stop"]')).toBeNull();
    expect(callbacks.onTurnSettled).toHaveBeenCalledWith(THREAD.id, 'maker:done');

    act(() => {
      pushThroughRuntime(liveStore, sessionStore, callbacks, 'local-db:messages:created', {
        sessionId: THREAD.sessionId,
        message: {
          id: 'db-row-999',
          clientId: 'client-summary-1',
          role: 'assistant',
          content: LONG_SUMMARY_TEXT,
          createdAt: 10_000,
          agentMeta: { turnCompleted: true },
        },
      });
    });

    const persistedAssistantEl = container.querySelector<HTMLElement>('.nara-msg-assistant');
    const persistedProseEl = persistedAssistantEl?.querySelector<HTMLElement>('.nara-prose');
    const persistedHeadingEl = persistedProseEl?.querySelector<HTMLElement>('h2');
    expect(persistedAssistantEl).toBe(streamingAssistantEl);
    expect(persistedProseEl).toBe(streamingProseEl);
    expect(persistedHeadingEl).toBe(streamingHeadingEl);
    expect(persistedAssistantEl?.dataset.messageClientId).toBe('client-summary-1');
    expect(sessionStore.getSnapshot().streaming).toEqual(EMPTY_STREAMING);
    expect(persistedAssistantEl?.querySelector('.nara-msg-action-bar')).not.toBeNull();
  });

  it('keeps identical DOM nodes across live-to-persisted handoff even without persistId', () => {
    const liveStore = new ThreadLiveStateStore();
    const sessionStore = new ThreadSessionStore(true);
    sessionStore.setThreadId(THREAD.id);
    sessionStore.setMessages(makeBaseHistory());
    const callbacks = makePushCallbacks();

    mountStoreView(sessionStore);

    for (const chunk of LONG_SUMMARY_CHUNKS) {
      act(() => {
        pushThroughRuntime(liveStore, sessionStore, callbacks, 'maker:event', {
          sessionId: THREAD.sessionId,
          event: { type: 'text', data: { text: chunk, isFinal: false } },
        });
      });
    }

    const streamingAssistantEl = container.querySelector<HTMLElement>('.nara-msg-assistant');
    const streamingProseEl = streamingAssistantEl?.querySelector<HTMLElement>('.nara-prose');
    expect(streamingAssistantEl).not.toBeNull();

    act(() => {
      pushThroughRuntime(liveStore, sessionStore, callbacks, 'maker:event', {
        sessionId: THREAD.sessionId,
        event: { type: 'done', data: {} },
      });
    });
    expect(container.querySelector<HTMLElement>('.nara-msg-assistant')).toBe(streamingAssistantEl);

    act(() => {
      pushThroughRuntime(liveStore, sessionStore, callbacks, 'local-db:messages:created', {
        sessionId: THREAD.sessionId,
        message: {
          id: 'db-legacy-77',
          clientId: 'client-legacy-77',
          role: 'assistant',
          content: LONG_SUMMARY_TEXT,
          createdAt: 10_000,
        },
      });
    });

    expect(container.querySelector<HTMLElement>('.nara-msg-assistant')).toBe(streamingAssistantEl);
    expect(container.querySelector<HTMLElement>('.nara-msg-assistant .nara-prose')).toBe(
      streamingProseEl,
    );
  });

  it('preserves mid-summary reading scrollTop without jumping to summary top or bottom on settle', () => {
    const liveStore = new ThreadLiveStateStore();
    const sessionStore = new ThreadSessionStore(true);
    sessionStore.setThreadId(THREAD.id);
    sessionStore.setMessages(makeBaseHistory());
    const callbacks = makePushCallbacks();

    const scrollEl = mountStoreView(sessionStore);
    let scrollHeight = 2_600;
    let scrollTop = 1_900;
    Object.defineProperty(scrollEl, 'clientHeight', { value: 700, configurable: true });
    Object.defineProperty(scrollEl, 'scrollHeight', {
      get: () => scrollHeight,
      configurable: true,
    });
    Object.defineProperty(scrollEl, 'scrollTop', {
      get: () => scrollTop,
      set: (value: number) => {
        scrollTop = Math.max(0, Math.min(value, Math.max(0, scrollHeight - 700)));
      },
      configurable: true,
    });

    for (const chunk of LONG_SUMMARY_CHUNKS) {
      act(() => {
        pushThroughRuntime(liveStore, sessionStore, callbacks, 'maker:event', {
          sessionId: THREAD.sessionId,
          persistId: 'client-scroll-mid',
          event: { type: 'text', data: { text: chunk, isFinal: false } },
        });
      });
    }

    act(() => {
      scrollTop = 1_420;
      scrollEl.dispatchEvent(new Event('scroll'));
    });
    expect(scrollTop).toBe(1_420);

    act(() => {
      pushThroughRuntime(liveStore, sessionStore, callbacks, 'maker:event', {
        sessionId: THREAD.sessionId,
        persistId: 'client-scroll-mid',
        event: { type: 'done', data: {} },
      });
    });
    expect(scrollTop).toBe(1_420);

    scrollHeight = 2_632;
    act(() => {
      pushThroughRuntime(liveStore, sessionStore, callbacks, 'local-db:messages:created', {
        sessionId: THREAD.sessionId,
        message: {
          id: 'db-scroll-mid',
          clientId: 'client-scroll-mid',
          role: 'assistant',
          content: LONG_SUMMARY_TEXT,
          createdAt: 10_000,
          agentMeta: { turnCompleted: true },
        },
      });
    });

    expect(scrollTop).toBe(1_420);
  });

  it('stays pinned to bottom when trailing pulse shrinks and action bar mounts after done', () => {
    const rafQueue: FrameRequestCallback[] = [];
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });

    const liveStore = new ThreadLiveStateStore();
    const sessionStore = new ThreadSessionStore(true);
    sessionStore.setThreadId(THREAD.id);
    sessionStore.setMessages(makeBaseHistory());
    const callbacks = makePushCallbacks();

    const scrollEl = mountStoreView(sessionStore);
    let scrollHeight = 2_624;
    let scrollTop = 1_924;
    Object.defineProperty(scrollEl, 'clientHeight', { value: 700, configurable: true });
    Object.defineProperty(scrollEl, 'scrollHeight', {
      get: () => scrollHeight,
      configurable: true,
    });
    Object.defineProperty(scrollEl, 'scrollTop', {
      get: () => scrollTop,
      set: (value: number) => {
        scrollTop = Math.max(0, Math.min(value, Math.max(0, scrollHeight - 700)));
      },
      configurable: true,
    });

    for (const chunk of LONG_SUMMARY_CHUNKS) {
      act(() => {
        pushThroughRuntime(liveStore, sessionStore, callbacks, 'maker:event', {
          sessionId: THREAD.sessionId,
          persistId: 'client-scroll-bottom',
          event: { type: 'text', data: { text: chunk, isFinal: false } },
        });
      });
    }
    expect(scrollTop).toBe(1_924);

    scrollHeight = 2_600;
    scrollTop = 1_900;
    act(() => {
      pushThroughRuntime(liveStore, sessionStore, callbacks, 'maker:event', {
        sessionId: THREAD.sessionId,
        persistId: 'client-scroll-bottom',
        event: { type: 'done', data: {} },
      });
    });

    scrollHeight = 2_760;
    act(() => {
      scrollEl.dispatchEvent(new Event('scroll'));
    });

    act(() => {
      pushThroughRuntime(liveStore, sessionStore, callbacks, 'local-db:messages:created', {
        sessionId: THREAD.sessionId,
        message: {
          id: 'db-scroll-bottom',
          clientId: 'client-scroll-bottom',
          role: 'assistant',
          content: LONG_SUMMARY_TEXT,
          createdAt: 10_000,
          agentMeta: { turnCompleted: true },
        },
      });
    });

    expect(scrollTop).toBe(2_060);
    expect(container.querySelector('.nara-scroll-bottom-btn')).toBeNull();
  });

  it('clears settling streaming when authoritative history reload finishes without a persisted reply or when a new turn begins', () => {
    const liveStore = new ThreadLiveStateStore();
    const sessionStore = new ThreadSessionStore(true);
    sessionStore.setThreadId(THREAD.id);
    const history = makeBaseHistory();
    sessionStore.setMessages(history);
    const callbacks = makePushCallbacks();

    pushThroughRuntime(liveStore, sessionStore, callbacks, 'maker:event', {
      sessionId: THREAD.sessionId,
      persistId: 'client-aborted',
      event: { type: 'text', data: { text: 'Partial before abort', isFinal: false } },
    });
    pushThroughRuntime(liveStore, sessionStore, callbacks, 'maker:event', {
      sessionId: THREAD.sessionId,
      persistId: 'client-aborted',
      event: { type: 'done', data: {} },
    });

    expect(sessionStore.getSnapshot().inTurn).toBe(false);
    expect(sessionStore.getSnapshot().streaming.settling).toBe(true);
    expect(sessionStore.getSnapshot().streaming.text).toBe('Partial before abort');

    sessionStore.batch(() => {
      sessionStore.patch({ messages: history, inTurn: false });
      sessionStore.updateStreaming((prev) => reconcileStreamingWithMessages(prev, history, false));
    });
    expect(sessionStore.getSnapshot().streaming).toEqual(EMPTY_STREAMING);

    pushThroughRuntime(liveStore, sessionStore, callbacks, 'maker:event', {
      sessionId: THREAD.sessionId,
      persistId: 'client-aborted-2',
      event: { type: 'text', data: { text: 'Old partial', isFinal: false } },
    });
    pushThroughRuntime(liveStore, sessionStore, callbacks, 'maker:event', {
      sessionId: THREAD.sessionId,
      persistId: 'client-aborted-2',
      event: { type: 'done', data: {} },
    });
    expect(sessionStore.getSnapshot().streaming.settling).toBe(true);

    pushThroughRuntime(liveStore, sessionStore, callbacks, 'maker:event', {
      sessionId: THREAD.sessionId,
      event: { type: 'status', data: { isRunning: true } },
    });
    expect(sessionStore.getSnapshot().inTurn).toBe(true);
    expect(sessionStore.getSnapshot().streaming).toEqual(EMPTY_STREAMING);
  });

  it('keeps trailing live tools in ThreadLiveStateStore when an intermediate assistant message persists mid-turn', () => {
    const liveStore = new ThreadLiveStateStore();
    liveStore.applyRemotePush('dev-1', 'maker:event', {
      sessionId: THREAD.sessionId,
      persistId: 'progress-1',
      event: { type: 'text', data: { text: 'Checking files first.', isFinal: false } },
    });
    liveStore.applyRemotePush('dev-1', 'maker:event', {
      sessionId: THREAD.sessionId,
      event: { type: 'tool_use', data: { name: 'Read', toolUseId: 'tu-next', input: { file_path: '/a.ts' } } },
    });

    const afterProgressPersist = liveStore.applyRemotePush('dev-1', 'local-db:messages:created', {
      sessionId: THREAD.sessionId,
      message: {
        id: 'db-progress-1',
        clientId: 'progress-1',
        role: 'assistant',
        content: 'Checking files first.',
        createdAt: 5_000,
      },
    });

    expect(afterProgressPersist?.streaming.text).toBe('');
    expect(afterProgressPersist?.streaming.tools).toHaveLength(1);
    expect(afterProgressPersist?.streaming.tools[0]?.toolUseId).toBe('tu-next');
  });

  it('retains live streaming across a message-created live-state snapshot until remote-push inserts the row', () => {
    const sessionStore = new ThreadSessionStore(true);
    sessionStore.setThreadId(THREAD.id);
    sessionStore.setMessages(makeBaseHistory());

    const liveStreaming: StreamingState = {
      text: LONG_SUMMARY_TEXT,
      thinking: '',
      tools: [],
      timeline: [
        {
          kind: 'text',
          key: 'live-text-0',
          text: LONG_SUMMARY_TEXT,
          persistId: 'client-atomic',
          atMs: 9_000,
        },
      ],
      nextTimelineSeq: 1,
      persistId: 'client-atomic',
      textStartedAtMs: 9_000,
    };
    sessionStore.patch({ inTurn: true, streaming: liveStreaming });

    sessionStore.applyLiveStateSnapshot(
      {
        threadId: THREAD.id,
        streaming: EMPTY_STREAMING,
        inTurn: true,
        pendingInteractions: [],
        inputProjection: null,
        updatedAt: 9_500,
      },
      { setInteractionsKnown: false, onClearAwaitingTurnStart: () => undefined },
    );

    expect(sessionStore.getSnapshot().streaming.text).toBe(LONG_SUMMARY_TEXT);

    sessionStore.applyRemotePush(
      {
        deviceId: 'dev-1',
        channel: 'local-db:messages:created',
        payload: {
          sessionId: THREAD.sessionId,
          message: {
            id: 'db-atomic',
            clientId: 'client-atomic',
            role: 'assistant',
            content: LONG_SUMMARY_TEXT,
            createdAt: 9_600,
          },
        },
      },
      makePushCallbacks(),
    );

    expect(sessionStore.getSnapshot().streaming).toEqual(EMPTY_STREAMING);
    expect(sessionStore.getSnapshot().messages.some((m) => m.clientId === 'client-atomic')).toBe(
      true,
    );
  });

  it('preserves settling summary across an early maker:done history reload until persisted or fallback clears it', () => {
    const baseHistory = makeBaseHistory();
    const settlingWithPersistId: StreamingState = {
      text: LONG_SUMMARY_TEXT,
      thinking: '',
      tools: [],
      timeline: [
        {
          kind: 'text',
          key: 'live-text-0',
          text: LONG_SUMMARY_TEXT,
          persistId: 'client-race-1',
          atMs: 9_000,
        },
      ],
      nextTimelineSeq: 1,
      persistId: 'client-race-1',
      textStartedAtMs: 9_000,
      settling: true,
    };

    const retained = reconcileStreamingWithMessages(settlingWithPersistId, baseHistory, false, {
      preserveUnpersistedSettling: true,
    });
    expect(retained).toBe(settlingWithPersistId);

    const historyWithPersisted: RawMessage[] = [
      ...baseHistory,
      {
        id: 'db-race-1',
        clientId: 'client-race-1',
        role: 'assistant',
        content: LONG_SUMMARY_TEXT,
        createdAt: 9_600,
      },
    ];
    expect(
      reconcileStreamingWithMessages(settlingWithPersistId, historyWithPersisted, false, {
        preserveUnpersistedSettling: true,
      }),
    ).toEqual(EMPTY_STREAMING);

    expect(
      reconcileStreamingWithMessages(settlingWithPersistId, baseHistory, false, {
        preserveUnpersistedSettling: false,
      }),
    ).toEqual(EMPTY_STREAMING);

    const legacySettling: StreamingState = {
      text: 'OK, here is the complete final summary covering every changed module.',
      thinking: '',
      tools: [],
      timeline: [
        {
          kind: 'text',
          key: 'live-text-0',
          text: 'OK, here is the complete final summary covering every changed module.',
          persistId: null,
          atMs: 9_000,
        },
      ],
      nextTimelineSeq: 1,
      persistId: null,
      textStartedAtMs: 9_000,
      settling: true,
    };
    const historyWithShortProgress: RawMessage[] = [
      ...baseHistory,
      {
        id: 'db-short-progress',
        role: 'assistant',
        content: 'OK',
        createdAt: 9_100,
      },
    ];
    expect(
      reconcileStreamingWithMessages(legacySettling, historyWithShortProgress, false, {
        preserveUnpersistedSettling: true,
      }),
    ).toBe(legacySettling);

    const historyWithLegacyFinal: RawMessage[] = [
      ...historyWithShortProgress,
      {
        id: 'db-legacy-final',
        role: 'assistant',
        content: 'OK, here is the complete final summary covering every changed module.',
        createdAt: 9_600,
      },
    ];
    expect(
      reconcileStreamingWithMessages(legacySettling, historyWithLegacyFinal, false, {
        preserveUnpersistedSettling: true,
      }),
    ).toEqual(EMPTY_STREAMING);
  });

  it('does not retain completed background output as settling text on an idle thread', () => {
    const liveStore = new ThreadLiveStateStore();
    const sessionStore = new ThreadSessionStore(true);
    const callbacks = makePushCallbacks();
    sessionStore.setThreadId(THREAD.id);
    sessionStore.setMessages(makeBaseHistory());

    pushThroughRuntime(liveStore, sessionStore, callbacks, 'maker:event', {
      sessionId: THREAD.sessionId,
      persistId: 'fg-1',
      event: { type: 'text', data: { text: 'Foreground answer', isFinal: false } },
    });
    pushThroughRuntime(liveStore, sessionStore, callbacks, 'maker:event', {
      sessionId: THREAD.sessionId,
      persistId: 'fg-1',
      event: { type: 'done', data: {} },
    });
    pushThroughRuntime(liveStore, sessionStore, callbacks, 'local-db:messages:created', {
      sessionId: THREAD.sessionId,
      message: {
        id: 'db-fg-1',
        clientId: 'fg-1',
        role: 'assistant',
        content: 'Foreground answer',
        createdAt: 4_000,
      },
    });
    expect(sessionStore.getSnapshot().streaming).toEqual(EMPTY_STREAMING);

    pushThroughRuntime(liveStore, sessionStore, callbacks, 'maker:event', {
      sessionId: THREAD.sessionId,
      persistId: 'bg-1',
      event: {
        type: 'text',
        turnScope: 'background',
        data: { text: 'Background summary text', isFinal: false },
      },
    });
    expect(sessionStore.getSnapshot().inTurn).toBe(false);
    expect(sessionStore.getSnapshot().streaming.text).toBe('Background summary text');

    pushThroughRuntime(liveStore, sessionStore, callbacks, 'maker:event', {
      sessionId: THREAD.sessionId,
      persistId: 'bg-1',
      event: { type: 'done', turnScope: 'background', data: {} },
    });
    expect(sessionStore.getSnapshot().inTurn).toBe(false);
    expect(sessionStore.getSnapshot().streaming).toEqual(EMPTY_STREAMING);
    expect(liveStore.getSnapshot(THREAD.id)?.turnSettled).toBe(true);

    const lateRetry = liveStore.applyRemotePushResult(
      decodeRemotePush('dev-1', 'maker:event', {
        sessionId: THREAD.sessionId,
        event: {
          type: 'error',
          data: { willRetry: true, attempt: 1, maxAttempts: 3, message: 'stale retry' },
        },
      }),
    );
    expect(lateRetry.snapshot).toBeNull();
    expect(liveStore.getSnapshot(THREAD.id)?.inTurn).toBe(false);
  });

  it('retires settling output when a new user message boundary arrives before the next turn starts', () => {
    const liveStore = new ThreadLiveStateStore();
    const sessionStore = new ThreadSessionStore(true);
    const callbacks = makePushCallbacks();
    sessionStore.setThreadId(THREAD.id);
    sessionStore.setMessages(makeBaseHistory());

    pushThroughRuntime(liveStore, sessionStore, callbacks, 'maker:event', {
      sessionId: THREAD.sessionId,
      persistId: 'turn-1-unpersisted',
      event: { type: 'text', data: { text: 'Previous turn settling reply', isFinal: false } },
    });
    pushThroughRuntime(liveStore, sessionStore, callbacks, 'maker:event', {
      sessionId: THREAD.sessionId,
      persistId: 'turn-1-unpersisted',
      event: { type: 'done', data: {} },
    });
    expect(sessionStore.getSnapshot().streaming.settling).toBe(true);

    pushThroughRuntime(liveStore, sessionStore, callbacks, 'local-db:messages:created', {
      sessionId: THREAD.sessionId,
      message: {
        id: 'u-next-turn',
        clientId: 'u-next-turn',
        role: 'user',
        content: 'Next question',
        createdAt: 10_000,
      },
    });
    expect(sessionStore.getSnapshot().streaming).toEqual(EMPTY_STREAMING);
  });

  it('keeps trailing live tools across the full two-store message-created handoff', () => {
    const liveStore = new ThreadLiveStateStore();
    const sessionStore = new ThreadSessionStore(true);
    const callbacks = makePushCallbacks();
    sessionStore.setThreadId(THREAD.id);
    sessionStore.setMessages(makeBaseHistory());

    pushThroughRuntime(liveStore, sessionStore, callbacks, 'maker:event', {
      sessionId: THREAD.sessionId,
      persistId: 'progress-two-store',
      event: { type: 'text', data: { text: 'Checking files first.', isFinal: false } },
    });
    pushThroughRuntime(liveStore, sessionStore, callbacks, 'maker:event', {
      sessionId: THREAD.sessionId,
      event: {
        type: 'tool_use',
        data: { name: 'Read', toolUseId: 'tu-two-store', input: { file_path: '/a.ts' } },
      },
    });
    pushThroughRuntime(liveStore, sessionStore, callbacks, 'local-db:messages:created', {
      sessionId: THREAD.sessionId,
      message: {
        id: 'db-progress-two-store',
        clientId: 'progress-two-store',
        role: 'assistant',
        content: 'Checking files first.',
        createdAt: 5_000,
      },
    });

    expect(sessionStore.getSnapshot().streaming.text).toBe('');
    expect(sessionStore.getSnapshot().streaming.tools).toHaveLength(1);
    expect(sessionStore.getSnapshot().streaming.tools[0]?.toolUseId).toBe('tu-two-store');
  });

  it('reconciles persisted entries in partially settled timelines, matches structured legacy content, and honors known persistIds', () => {
    const baseHistory = makeBaseHistory();
    const partialSettling: StreamingState = {
      text: 'Reply B',
      thinking: '',
      tools: [],
      timeline: [
        {
          kind: 'text',
          key: 'live-text-0',
          text: 'Prefix A',
          persistId: 'persist-a',
          atMs: 9_000,
        },
        {
          kind: 'text',
          key: 'live-text-1',
          text: 'Reply B',
          persistId: 'persist-b',
          atMs: 9_100,
        },
      ],
      nextTimelineSeq: 2,
      persistId: 'persist-b',
      textStartedAtMs: 9_100,
      settling: true,
    };
    const historyWithA: RawMessage[] = [
      ...baseHistory,
      {
        id: 'db-a',
        clientId: 'persist-a',
        role: 'assistant',
        content: 'Complete A from history',
        createdAt: 9_200,
      },
    ];

    const reconciledPartial = reconcileStreamingWithMessages(partialSettling, historyWithA, false, {
      preserveUnpersistedSettling: true,
    });
    expect(reconciledPartial.settling).toBe(true);
    expect(reconciledPartial.text).toBe('Reply B');
    expect(reconciledPartial.timeline?.filter((e) => e.kind === 'text' && !e.reconciled)).toHaveLength(1);

    const items = buildTranscriptItems(historyWithA, reconciledPartial, false);
    const assistantTexts = items
      .filter((item): item is Extract<(typeof items)[number], { kind: 'assistant' }> => item.kind === 'assistant')
      .map((item) => item.text);
    expect(assistantTexts).toContain('Complete A from history');
    expect(assistantTexts).toContain('Reply B');
    expect(assistantTexts).not.toContain('Prefix A');

    const structuredLegacySettling: StreamingState = {
      text: 'Structured summary output',
      thinking: '',
      tools: [],
      timeline: [
        {
          kind: 'text',
          key: 'live-text-0',
          text: 'Structured summary output',
          persistId: null,
          atMs: 9_000,
        },
      ],
      nextTimelineSeq: 1,
      persistId: null,
      textStartedAtMs: 9_000,
      settling: true,
    };
    const historyWithStructuredAssistant: RawMessage[] = [
      ...baseHistory,
      {
        id: 'db-structured',
        role: 'assistant',
        content: JSON.stringify([{ type: 'text', text: 'Structured summary output' }]),
        createdAt: 9_300,
      },
    ];
    expect(
      reconcileStreamingWithMessages(structuredLegacySettling, historyWithStructuredAssistant, false, {
        preserveUnpersistedSettling: true,
      }),
    ).toEqual(EMPTY_STREAMING);

    const knownIdSettling: StreamingState = {
      text: 'I have completed the first step and the final step.',
      thinking: '',
      tools: [],
      timeline: [
        {
          kind: 'text',
          key: 'live-text-0',
          text: 'I have completed the first step and the final step.',
          persistId: 'reply-x',
          atMs: 9_000,
        },
      ],
      nextTimelineSeq: 1,
      persistId: 'reply-x',
      textStartedAtMs: 9_000,
      settling: true,
    };
    const historyWithPrefixDifferentId: RawMessage[] = [
      ...baseHistory,
      {
        id: 'reply-prev',
        clientId: 'reply-prev',
        role: 'assistant',
        content: 'I have completed the first step and the final',
        createdAt: 9_100,
      },
    ];
    const keptKnownId = reconcileStreamingWithMessages(
      knownIdSettling,
      historyWithPrefixDifferentId,
      false,
      { preserveUnpersistedSettling: true },
    );
    expect(keptKnownId).toBe(knownIdSettling);
  });
});
