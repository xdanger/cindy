// @vitest-environment jsdom
import React, { act } from 'react';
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
import type { PendingThreadCreation } from '../pendingThreadCreation';
import { resetSlashCommandCache } from '../slashCommands';
import { clearThreadPrStatusCache } from '../threadPrStatusCache';
import { resetThreadUsageCache } from '../threadUsageCache';
import type { StreamingState, UnifiedThread } from '../types';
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
  active: false,
};

function makeThread(sessionId: string): UnifiedThread {
  return {
    id: `dev-1::${sessionId}`,
    sessionId,
    executorId: 'dev-1',
    executorName: 'Mac Studio',
    executorOnline: true,
    source: 'cindy-make',
    title: 'Provisional task',
    preview: 'Hello',
    workingDir: '/work/cindy',
    projectDir: '/work/cindy',
    projectName: 'cindy',
    agentKind: 'claude-code',
    model: 'claude-sonnet-4-5',
    providerId: 'anthropic',
    effort: 'medium',
    fastMode: false,
    status: 'active',
    pinned: false,
    running: true,
    needsYou: false,
    waitingOn: 'none',
    pendingInteractionCount: 0,
    createdAt: 1_000,
    updatedAt: 1_000,
  };
}

function makePendingCreation(thread: UnifiedThread): PendingThreadCreation {
  return {
    threadId: thread.id,
    executorId: thread.executorId,
    sessionId: thread.sessionId,
    clientId: 'client-1',
    payload: {
      executorId: thread.executorId,
      workingDir: thread.workingDir ?? undefined,
      agentKind: 'claude-code',
      model: 'claude-sonnet-4-5',
      providerId: 'anthropic',
      prompt: 'Hello',
    },
    optimisticThread: thread,
    optimisticMessage: {
      clientId: 'client-1',
      role: 'user',
      content: 'Hello',
      createdAt: new Date(1_000).toISOString(),
    },
    status: 'creating',
    sessionCreated: false,
    uncertainTimeout: false,
    error: null,
    createdAt: 1_000,
  };
}

describe('ThreadView creationPending remote RPC gate', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    installJsdomPolyfills();
    localStorage.clear();
    resetSlashCommandCache();
    resetThreadUsageCache();
    clearThreadPrStatusCache();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    vi.spyOn(api, 'getDeviceConfigSnapshot').mockReturnValue(null);
    vi.spyOn(api, 'peekCachedRunnerMeta').mockReturnValue(null);
    vi.spyOn(api, 'getCachedRunnerMeta').mockResolvedValue(null);
    vi.spyOn(api, 'retainDeviceConfig').mockReturnValue(() => undefined);
    vi.spyOn(api, 'subscribeEvents').mockReturnValue(() => undefined);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    vi.useRealTimers();
    vi.restoreAllMocks();
    resetSlashCommandCache();
    resetThreadUsageCache();
    clearThreadPrStatusCache();
    localStorage.clear();
  });

  it('defers resource cards, turn change sets, PR status, slash commands, context limit, and Claude route probes until creationPending clears even when retaining the session ID', async () => {
    vi.useFakeTimers();
    const manifestSpy = vi.spyOn(api, 'remoteResourceManifest').mockResolvedValue({
      protocolVersion: 1,
      collections: [],
    });
    const gitReviewSpy = vi.spyOn(api, 'gitReviewRemoteOp').mockResolvedValue([]);
    const prSpy = vi.spyOn(api, 'getThreadPrStatus').mockResolvedValue([]);
    const slashSpy = vi.spyOn(api, 'listSlashCommands').mockResolvedValue({
      commands: [],
      builtinOk: true,
      skillOk: true,
    });
    const limitSpy = vi.spyOn(api, 'getModelContextLimit').mockResolvedValue({
      limit: 200_000,
      compactionPct: 90,
    });
    const routeSpy = vi.spyOn(api, 'getClaudeSessionRoute').mockResolvedValue('subscription');

    const provisionalThread = makeThread('s-provisional');
    const pending = makePendingCreation(provisionalThread);
    const rightSidebar = {
      open: true,
      setOpen: () => undefined,
      width: 320,
      resizing: false,
      startResize: () => undefined,
      resetWidth: () => undefined,
      handleResizerKeyDown: () => undefined,
    };

    const renderView = (thread: UnifiedThread, pendingCreation: PendingThreadCreation | null) => {
      act(() => {
        root.render(
          <I18nProvider initialLocale="en">
            <ThreadView
              accountScope="cn:user-gate"
              featureTabs={[]}
              activeTabId="chat"
              activeThread={thread}
              pendingCreation={pendingCreation}
              messages={pending.optimisticMessage ? [pending.optimisticMessage] : []}
              streaming={EMPTY_STREAMING}
              pendingInteractions={[]}
              sessionUsage={{
                contextTokens: 1_000,
                contextWindow: 200_000,
                totalTokenUsage: 1_000,
                totalMoney: null,
                totalCostUsd: 0,
                compacting: false,
              }}
              inTurn={true}
              loadingMessages={false}
              canLoadOlderRemote={true}
              rightSidebar={rightSidebar}
              shortcuts={{ sendMessage: '⌘↩', closeTab: '⌘W' }}
              onSelectTab={() => undefined}
              onCloseTab={() => undefined}
              onSend={async () => undefined}
              onAbort={async () => undefined}
            />
          </I18nProvider>,
        );
      });
    };

    renderView(provisionalThread, pending);
    await act(async () => {
      vi.advanceTimersByTime(1_500);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(manifestSpy).not.toHaveBeenCalled();
    expect(gitReviewSpy).not.toHaveBeenCalled();
    expect(prSpy).not.toHaveBeenCalled();
    expect(slashSpy).not.toHaveBeenCalled();
    expect(limitSpy).not.toHaveBeenCalled();
    expect(routeSpy).not.toHaveBeenCalled();

    renderView(provisionalThread, null);
    await act(async () => {
      vi.advanceTimersByTime(1_500);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(manifestSpy).toHaveBeenCalledTimes(1);
    expect(gitReviewSpy).toHaveBeenCalledTimes(1);
    expect(prSpy).toHaveBeenCalledTimes(1);
    expect(slashSpy).toHaveBeenCalledTimes(1);
    expect(limitSpy).toHaveBeenCalledTimes(1);
    expect(routeSpy).toHaveBeenCalledTimes(1);
    expect(routeSpy).toHaveBeenCalledWith('dev-1::s-provisional');
  });
});
