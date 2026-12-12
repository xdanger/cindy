// @vitest-environment jsdom
import React, { act, useSyncExternalStore } from 'react';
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
import type { PendingInteractionEntry, StreamingState, UnifiedThread } from '../types';
import { applyLiveGenerationStatus, type LiveGeneration } from '../liveGeneration';
import { ThreadSessionStore } from '../threadSessionStore';
import { LIVE_METER_EXIT_MS } from './LiveTokenRate';
import { ThreadView } from './ThreadView';

function installJsdomPolyfills(): void {
  if (!Range.prototype.getClientRects) {
    Range.prototype.getClientRects = () =>
      ({
        length: 0,
        item: () => null,
        [Symbol.iterator]: function* () {},
      }) as unknown as DOMRectList;
    Range.prototype.getBoundingClientRect = () =>
      ({ top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0, toJSON() {} }) as DOMRect;
  }
  if (!Element.prototype.getClientRects) {
    Element.prototype.getClientRects = () =>
      ({
        length: 0,
        item: () => null,
        [Symbol.iterator]: function* () {},
      }) as unknown as DOMRectList;
  }
  HTMLElement.prototype.scrollIntoView = () => {};
  if (typeof globalThis.ResizeObserver === 'undefined') {
    globalThis.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
  }
}

const EMPTY_STREAMING: StreamingState = {
  text: '',
  thinking: '',
  tools: [],
  segments: [],
  active: true,
};

function makeThread(overrides: Partial<UnifiedThread> = {}): UnifiedThread {
  return {
    id: 'dev-1::s-1',
    sessionId: 's-1',
    executorId: 'dev-1',
    executorName: 'Mac Studio',
    executorOnline: true,
    title: 'Auto-continue test',
    preview: null,
    workingDir: '/work/cindy',
    projectDir: '/work/cindy',
    projectName: 'cindy',
    agentKind: 'codex',
    model: 'gpt-5',
    status: 'active',
    pinned: false,
    running: true,
    needsYou: false,
    waitingOn: 'none',
    pendingInteractionCount: 0,
    createdAt: 1_000,
    updatedAt: 2_000,
    ...overrides,
  };
}

describe('ThreadView live token rate', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    installJsdomPolyfills();
    localStorage.clear();
    sessionStorage.clear();
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      cb(0);
      return 1;
    });
    vi.spyOn(api, 'retainDeviceConfig').mockReturnValue(() => undefined);
    vi.spyOn(api, 'getDeviceConfigSnapshot').mockReturnValue({
      primaryLoaded: true,
      coreReady: true,
      hasStalePrimary: false,
      remoteCatalogsFresh: true,
      hasStaleWorkdirs: false,
      meta: {
        agents: [{ id: 'codex', name: 'Codex' }],
        providers: [],
        workdirs: ['/work/cindy'],
      },
    } as ReturnType<typeof api.getDeviceConfigSnapshot>);
    vi.spyOn(api, 'subscribeEvents').mockReturnValue(() => undefined);
    vi.spyOn(api, 'listSlashCommands').mockResolvedValue({ commands: [] });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    vi.restoreAllMocks();
  });

  function renderView(opts: {
    thread?: UnifiedThread;
    inTurn: boolean;
    generation: LiveGeneration | null;
    pendingInteractions?: PendingInteractionEntry[];
  }) {
    act(() => {
      root.render(
        <I18nProvider initialLocale="en">
          <ThreadView
            accountScope="user-1"
            featureTabs={[]}
            activeTabId="chat"
            activeThread={opts.thread ?? makeThread()}
            messages={[]}
            streaming={{ ...EMPTY_STREAMING, active: false }}
            pendingInteractions={opts.pendingInteractions ?? []}
            inputProjection={null}
            inTurn={opts.inTurn}
            liveGeneration={opts.generation}
            loadingMessages={false}
            shortcuts={{ sendMessage: '⌘↩', closeTab: '⌘W' }}
            onSelectTab={() => undefined}
            onCloseTab={() => undefined}
            onSend={async () => undefined}
            onAbort={async () => undefined}
            onArchiveToggle={async () => undefined}
            onResolveInteraction={async () => undefined}
            modelSwitchIntent={null}
          />
        </I18nProvider>,
      );
    });
  }

  const pill = () => container.querySelector('[data-live-rate]');
  const usage = (tokenUsage: number, at = Date.now()) => applyLiveGenerationStatus(null, { tokenUsage }, at);

  it('shows the running count beside the composer action and fades it out when the turn ends', () => {
    vi.useFakeTimers();
    try {
      renderView({ inTurn: true, generation: usage(2_400) });
      expect(pill()?.textContent).toBe('2.4k');
      expect(pill()?.parentElement?.classList.contains('nara-dock-tools')).toBe(true);
      expect(pill()?.nextElementSibling?.classList.contains('nara-dock-action')).toBe(true);
      renderView({ inTurn: false, generation: null });
      expect(pill()?.getAttribute('data-state')).toBe('leaving');
      act(() => {
        vi.advanceTimersByTime(LIVE_METER_EXIT_MS);
      });
      expect(pill()).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('shows nothing while the turn has no usage yet', () => {
    renderView({ inTurn: true, generation: null });
    expect(pill()).toBeNull();
  });

  it('hides the count while the computer is offline', () => {
    renderView({ thread: makeThread({ executorOnline: false }), inTurn: true, generation: usage(2_400) });
    expect(pill()).toBeNull();
  });

  it('steps aside while an interaction waits above the composer', () => {
    const pendingInteractions: PendingInteractionEntry[] = [
      {
        request: {
          kind: 'ask_user_question',
          requestId: 'ask-1',
          questions: [{ id: 'q1', question: 'Pick one?', options: [{ label: 'A' }, { label: 'B' }] }],
        },
      } as PendingInteractionEntry,
    ];
    renderView({ inTurn: true, generation: usage(2_400), pendingInteractions });
    expect(pill()).toBeNull();
  });

  it('updates live token rate through telemetrySource without re-rendering ThreadView on 250ms telemetry ticks and pauses while covered', () => {
    const store = new ThreadSessionStore(true);
    const thread = makeThread();
    store.setThreadId(thread.id);
    const clearAwaiting = vi.fn();

    const makeStreaming = (text: string) => ({
      text,
      thinking: '',
      tools: [],
      timeline: text ? [{ kind: 'text' as const, key: 'live-text-0', text, persistId: 'p-1', atMs: 1_000 }] : [],
      nextTimelineSeq: text ? 1 : 0,
      persistId: text ? 'p-1' : null,
      startedAtMs: null,
      textStartedAtMs: text ? 1_000 : null,
      thinkingAtTail: false,
    });

    store.applyLiveStateSnapshot(
      {
        threadId: thread.id,
        streaming: makeStreaming('Draft reply'),
        inTurn: true,
        pendingInteractions: [],
        inputProjection: null,
        generation: usage(1_000, 1_000),
        updatedAt: 1_000,
      },
      { setInteractionsKnown: true, onClearAwaitingTurnStart: clearAwaiting },
    );

    let wrapperRenders = 0;
    const seenStreamingRefs: unknown[] = [];

    function SubscribedHarness({ covered }: { covered: boolean }) {
      const live = useSyncExternalStore(store.subscribe, store.getSnapshot);
      wrapperRenders += 1;
      seenStreamingRefs.push(live.streaming);
      return (
        <I18nProvider initialLocale="en">
          <ThreadView
            accountScope="user-1"
            featureTabs={[]}
            activeTabId="chat"
            activeThread={thread}
            messages={[]}
            streaming={live.streaming}
            pendingInteractions={live.pendingInteractions}
            inputProjection={live.inputProjection}
            inTurn={live.inTurn}
            telemetrySource={store.telemetrySource}
            covered={covered}
            loadingMessages={false}
            shortcuts={{ sendMessage: '⌘↩', closeTab: '⌘W' }}
            onSelectTab={() => undefined}
            onCloseTab={() => undefined}
            onSend={async () => undefined}
            onAbort={async () => undefined}
            onArchiveToggle={async () => undefined}
            onResolveInteraction={async () => undefined}
            modelSwitchIntent={null}
          />
        </I18nProvider>
      );
    }

    act(() => {
      root.render(<SubscribedHarness covered={false} />);
    });

    expect(pill()?.textContent).toBe('1.0k');
    const rendersBeforeTicks = wrapperRenders;
    const initialStreamingRef = seenStreamingRefs[seenStreamingRefs.length - 1];

    for (let tick = 2; tick <= 6; tick += 1) {
      act(() => {
        store.applyLiveStateSnapshot(
          {
            threadId: thread.id,
            streaming: makeStreaming('Draft reply'),
            inTurn: true,
            pendingInteractions: [],
            inputProjection: null,
            generation: usage(tick * 1_000, 1_000 + tick * 250),
            updatedAt: 1_000 + tick * 250,
          },
          { setInteractionsKnown: true, onClearAwaitingTurnStart: clearAwaiting },
        );
      });
    }

    expect(wrapperRenders).toBe(rendersBeforeTicks);
    expect(store.getSnapshot().streaming).toBe(initialStreamingRef);
    expect(pill()?.textContent).toBe('6.0k');

    act(() => {
      root.render(<SubscribedHarness covered={true} />);
    });
    const rendersWhileCovered = wrapperRenders;

    act(() => {
      store.applyLiveStateSnapshot(
        {
          threadId: thread.id,
          streaming: makeStreaming('Draft reply'),
          inTurn: true,
          pendingInteractions: [],
          inputProjection: null,
          generation: usage(9_000, 3_000),
          updatedAt: 3_000,
        },
        { setInteractionsKnown: true, onClearAwaitingTurnStart: clearAwaiting },
      );
    });
    expect(wrapperRenders).toBe(rendersWhileCovered);
    expect(pill()?.textContent).toBe('6.0k');

    act(() => {
      root.render(<SubscribedHarness covered={false} />);
    });
    expect(pill()?.textContent).toBe('9.0k');

    const rendersBeforeDelta = wrapperRenders;
    act(() => {
      store.applyLiveStateSnapshot(
        {
          threadId: thread.id,
          streaming: makeStreaming('Draft reply extended'),
          inTurn: true,
          pendingInteractions: [],
          inputProjection: null,
          generation: usage(9_000, 3_000),
          updatedAt: 3_100,
        },
        { setInteractionsKnown: true, onClearAwaitingTurnStart: clearAwaiting },
      );
    });
    expect(wrapperRenders).toBe(rendersBeforeDelta + 1);
    expect(store.getSnapshot().streaming).not.toBe(initialStreamingRef);
    expect(container.textContent).toContain('Draft reply extended');
  });
});
