// @vitest-environment jsdom
import React, { StrictMode, act } from 'react';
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

vi.mock('./RemoteDesktopPane', () => ({
  get RemoteDesktopPane(): never {
    throw new Error('Failed to fetch dynamically imported module');
  },
}));

vi.mock('../moduleLoadRecovery', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../moduleLoadRecovery')>();
  return {
    ...actual,
    swapToLiveUiBundle: vi.fn((...args: Parameters<typeof actual.swapToLiveUiBundle>) =>
      actual.swapToLiveUiBundle(...args),
    ),
  };
});

import { api } from '../api';
import { diagnosticsReporter } from '../diagnosticsReporter';
import { I18nProvider } from '../i18n';
import { lazyView } from '../lazyView';
import * as moduleLoadRecovery from '../moduleLoadRecovery';
import { EMPTY_STREAMING } from '../streamingReconcile';
import type { UnifiedThread } from '../types';
import { ErrorBoundary } from './ErrorBoundary';
import { RemoteDesktopPanelBoundary } from './RemoteDesktopPanelBoundary';
import { ThreadView } from './ThreadView';

const originalConsoleError = console.error;
let container: HTMLDivElement | null = null;
let root: Root | null = null;

beforeEach(() => {
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  console.error = vi.fn();
});

afterEach(() => {
  if (root) {
    act(() => {
      root?.unmount();
    });
    root = null;
  }
  container?.remove();
  container = null;
  console.error = originalConsoleError;
  vi.restoreAllMocks();
});

function renderTree(node: React.ReactNode): void {
  act(() => {
    root!.render(<I18nProvider>{node}</I18nProvider>);
  });
}

describe('RemoteDesktopPanelBoundary', () => {
  it('isolates lazy chunk load failures inside the panel and recovers immediately on Retry once preload succeeds', async () => {
    const recordSpy = vi.spyOn(diagnosticsReporter, 'record');
    const flushSpy = vi.spyOn(diagnosticsReporter, 'flush').mockResolvedValue();
    let shouldFail = true;
    const FakePane = () => <div data-testid="rd-ready">Remote Desktop Ready</div>;
    const LazyFakePane = lazyView(
      async () => {
        if (shouldFail) {
          throw new Error('Failed to fetch dynamically imported module');
        }
        return { FakePane };
      },
      (mod) => mod.FakePane,
    );

    vi.useFakeTimers();
    try {
      renderTree(
        <StrictMode>
          <ErrorBoundary>
            <div data-testid="app-shell">Chat Still Mounted</div>
            <RemoteDesktopPanelBoundary
              resetKey="t1:remote-desktop"
              active={true}
              onPreloadRetry={LazyFakePane.preload}
              isChunkLoaded={LazyFakePane.isLoaded}
            >
              <LazyFakePane />
            </RemoteDesktopPanelBoundary>
          </ErrorBoundary>
        </StrictMode>,
      );

      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_000);
      });

      expect(container!.querySelector('[data-testid="app-shell"]')?.textContent).toBe(
        'Chat Still Mounted',
      );
      const alert = container!.querySelector('[role="alert"]');
      expect(alert).not.toBeNull();
      expect(alert?.textContent).toContain("Couldn't load remote desktop");
      expect(recordSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          level: 'warn',
          category: 'react-error',
          code: 'REMOTE_DESKTOP_CHUNK_ERROR',
        }),
      );
      expect(flushSpy).not.toHaveBeenCalled();

      const retryBtn = container!.querySelector('button.nara-btn-primary') as HTMLButtonElement;
      expect(retryBtn).not.toBeNull();
      const recordedBeforeRetry = recordSpy.mock.calls.length;
      await act(async () => {
        retryBtn.click();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(container!.querySelector('[role="alert"]')).not.toBeNull();
      expect(retryBtn.disabled).toBe(false);
      expect(recordSpy).toHaveBeenCalledTimes(recordedBeforeRetry);

      shouldFail = false;
      await act(async () => {
        retryBtn.click();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(container!.querySelector('[data-testid="rd-ready"]')?.textContent).toBe(
        'Remote Desktop Ready',
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('falls back to live UI bundle swap when chunk preload stays unavailable on Retry', async () => {
    const onPreloadRetry = vi.fn().mockResolvedValue(undefined);
    const onSwapUiBundle = vi.fn().mockResolvedValue(true);
    function ChunkCrash() {
      throw new Error('Failed to fetch dynamically imported module');
    }

    renderTree(
      <RemoteDesktopPanelBoundary
        resetKey="t-swap:remote-desktop"
        active={true}
        onPreloadRetry={onPreloadRetry}
        isChunkLoaded={() => false}
        onSwapUiBundle={onSwapUiBundle}
      >
        <ChunkCrash />
      </RemoteDesktopPanelBoundary>,
    );

    const retryBtn = container!.querySelector('button.nara-btn-primary') as HTMLButtonElement;
    await act(async () => {
      retryBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onPreloadRetry).toHaveBeenCalledTimes(1);
    expect(onSwapUiBundle).toHaveBeenCalledTimes(1);
    expect(retryBtn.disabled).toBe(true);
  });

  it('cancels a pending bundle swap and re-enables Retry when the panel is covered', async () => {
    function ChunkCrash() {
      throw new Error('Failed to fetch dynamically imported module');
    }

    renderTree(
      <RemoteDesktopPanelBoundary
        resetKey="t-cover:remote-desktop"
        active={true}
        onPreloadRetry={async () => undefined}
        isChunkLoaded={() => false}
      >
        <ChunkCrash />
      </RemoteDesktopPanelBoundary>,
    );
    let sharedSwapOpts: { isCancelled?: () => boolean; shouldCommit?: () => boolean } | null = null;
    let resolveSharedSwap: ((swapped: boolean) => void) | null = null;
    vi.mocked(moduleLoadRecovery.swapToLiveUiBundle).mockImplementationOnce((_host, opts) => {
      sharedSwapOpts = opts ?? null;
      return new Promise<boolean>((resolve) => {
        resolveSharedSwap = resolve;
      });
    });
    const retryBtn = container!.querySelector('button.nara-btn-primary') as HTMLButtonElement;
    await act(async () => {
      retryBtn.click();
      await Promise.resolve();
    });
    expect(sharedSwapOpts).not.toBeNull();
    expect(sharedSwapOpts!.isCancelled?.()).toBe(false);
    expect(sharedSwapOpts!.shouldCommit?.()).toBe(true);
    expect(retryBtn.disabled).toBe(true);

    renderTree(
      <RemoteDesktopPanelBoundary
        resetKey="t-cover:remote-desktop"
        active={false}
        onPreloadRetry={async () => undefined}
        isChunkLoaded={() => false}
      >
        <ChunkCrash />
      </RemoteDesktopPanelBoundary>,
    );
    expect(sharedSwapOpts!.isCancelled?.()).toBe(true);
    expect(sharedSwapOpts!.shouldCommit?.()).toBe(false);
    expect(
      (container!.querySelector('button.nara-btn-primary') as HTMLButtonElement).disabled,
    ).toBe(false);

    renderTree(
      <RemoteDesktopPanelBoundary
        resetKey="t-cover:remote-desktop"
        active={true}
        onPreloadRetry={async () => undefined}
        isChunkLoaded={() => false}
      >
        <ChunkCrash />
      </RemoteDesktopPanelBoundary>,
    );
    let secondSharedOpts: { isCancelled?: () => boolean; shouldCommit?: () => boolean } | null =
      null;
    let resolveSecondShared: ((swapped: boolean) => void) | null = null;
    vi.mocked(moduleLoadRecovery.swapToLiveUiBundle).mockImplementationOnce((_host, opts) => {
      secondSharedOpts = opts ?? null;
      return new Promise<boolean>((resolve) => {
        resolveSecondShared = resolve;
      });
    });
    const secondRetryBtn = container!.querySelector('button.nara-btn-primary') as HTMLButtonElement;
    await act(async () => {
      secondRetryBtn.click();
      await Promise.resolve();
    });
    expect(secondSharedOpts).toBeNull();
    expect(sharedSwapOpts!.shouldCommit?.()).toBe(true);

    await act(async () => {
      resolveSharedSwap?.(false);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(secondSharedOpts).not.toBeNull();
    expect(secondSharedOpts!.isCancelled?.()).toBe(false);
    expect(secondSharedOpts!.shouldCommit?.()).toBe(true);

    await act(async () => {
      resolveSecondShared?.(true);
      await Promise.resolve();
    });
    expect(container!.querySelector('[role="alert"]')).not.toBeNull();
  });

  it('coordinates retries with other lazy views and across remounts, and cancels initial lazyView recovery when hidden', async () => {
    let firstSwapOpts: { isCancelled?: () => boolean; shouldCommit?: () => boolean } | null = null;
    let resolveFirstSwap: ((swapped: boolean) => void) | null = null;
    let secondSwapOpts: { isCancelled?: () => boolean; shouldCommit?: () => boolean } | null = null;
    let resolveSecondSwap: ((swapped: boolean) => void) | null = null;
    const swapMock = vi.mocked(moduleLoadRecovery.swapToLiveUiBundle);
    swapMock
      .mockImplementationOnce((_host, opts) => {
        firstSwapOpts = opts ?? null;
        return new Promise<boolean>((resolve) => {
          resolveFirstSwap = resolve;
        });
      })
      .mockImplementationOnce((_host, opts) => {
        secondSwapOpts = opts ?? null;
        return new Promise<boolean>((resolve) => {
          resolveSecondSwap = resolve;
        });
      });
    function ChunkCrash() {
      throw new Error('Failed to fetch dynamically imported module');
    }

    renderTree(
      <RemoteDesktopPanelBoundary
        key="mount-1"
        resetKey="t-remount:remote-desktop"
        active={true}
        onPreloadRetry={async () => undefined}
        isChunkLoaded={() => false}
      >
        <ChunkCrash />
      </RemoteDesktopPanelBoundary>,
    );
    const firstBtn = container!.querySelector('button.nara-btn-primary') as HTMLButtonElement;
    await act(async () => {
      firstBtn.click();
      await Promise.resolve();
    });
    expect(firstSwapOpts!.shouldCommit?.()).toBe(true);

    renderTree(<div data-testid="chat-tab">Chat</div>);
    expect(firstSwapOpts!.isCancelled?.()).toBe(true);
    expect(firstSwapOpts!.shouldCommit?.()).toBe(false);

    renderTree(
      <RemoteDesktopPanelBoundary
        key="mount-2"
        resetKey="t-remount:remote-desktop"
        active={true}
        onPreloadRetry={async () => undefined}
        isChunkLoaded={() => false}
      >
        <ChunkCrash />
      </RemoteDesktopPanelBoundary>,
    );
    const secondBtn = container!.querySelector('button.nara-btn-primary') as HTMLButtonElement;
    await act(async () => {
      secondBtn.click();
      await Promise.resolve();
    });
    expect(secondSwapOpts).toBeNull();
    expect(firstSwapOpts!.shouldCommit?.()).toBe(true);

    await act(async () => {
      resolveFirstSwap?.(false);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(secondSwapOpts).not.toBeNull();
    expect(secondSwapOpts!.isCancelled?.()).toBe(false);
    expect(secondSwapOpts!.shouldCommit?.()).toBe(true);
    await act(async () => {
      resolveSecondSwap?.(true);
      await Promise.resolve();
    });

    let otherViewSwapOpts: { isCancelled?: () => boolean; shouldCommit?: () => boolean } | null =
      null;
    let resolveOtherSwap: ((swapped: boolean) => void) | null = null;
    let retryAfterOtherOpts: { isCancelled?: () => boolean; shouldCommit?: () => boolean } | null =
      null;
    let resolveRetryAfterOther: ((swapped: boolean) => void) | null = null;
    swapMock
      .mockImplementationOnce((_host, opts) => {
        otherViewSwapOpts = opts ?? null;
        return new Promise<boolean>((resolve) => {
          resolveOtherSwap = resolve;
        });
      })
      .mockImplementationOnce((_host, opts) => {
        retryAfterOtherOpts = opts ?? null;
        return new Promise<boolean>((resolve) => {
          resolveRetryAfterOther = resolve;
        });
      });

    const OtherLazyView = lazyView(
      () => Promise.reject(new Error('Failed to fetch dynamically imported module')),
      () => () => <div />,
      { isWanted: (props: { active: boolean }) => props.active },
    );
    renderTree(
      <RemoteDesktopPanelBoundary resetKey="t-other:remote-desktop" active={true}>
        <OtherLazyView active={true} />
      </RemoteDesktopPanelBoundary>,
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(otherViewSwapOpts).not.toBeNull();
    expect(otherViewSwapOpts!.isCancelled?.()).toBe(false);

    renderTree(
      <RemoteDesktopPanelBoundary
        resetKey="t-other-rd:remote-desktop"
        active={true}
        onPreloadRetry={async () => undefined}
        isChunkLoaded={() => false}
      >
        <ChunkCrash />
      </RemoteDesktopPanelBoundary>,
    );
    expect(otherViewSwapOpts!.isCancelled?.()).toBe(true);

    const rdRetryBtn = container!.querySelector('button.nara-btn-primary') as HTMLButtonElement;
    await act(async () => {
      rdRetryBtn.click();
      await Promise.resolve();
    });
    expect(otherViewSwapOpts!.shouldCommit?.()).toBe(true);

    await act(async () => {
      resolveOtherSwap?.(false);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(retryAfterOtherOpts).not.toBeNull();
    expect(retryAfterOtherOpts!.isCancelled?.()).toBe(false);
    expect(retryAfterOtherOpts!.shouldCommit?.()).toBe(true);
    await act(async () => {
      resolveRetryAfterOther?.(true);
      await Promise.resolve();
    });

    let initialSwapOpts: { isCancelled?: () => boolean; shouldCommit?: () => boolean } | null = null;
    let resolveInitialSwap: ((swapped: boolean) => void) | null = null;
    swapMock.mockImplementationOnce((_host, opts) => {
      initialSwapOpts = opts ?? null;
      return new Promise<boolean>((resolve) => {
        resolveInitialSwap = resolve;
      });
    });
    const LazyImportRejectPane = lazyView(
      () => Promise.reject(new Error('Failed to fetch dynamically imported module')),
      () => () => <div />,
      { isWanted: (props: { active: boolean }) => props.active },
    );
    renderTree(
      <RemoteDesktopPanelBoundary resetKey="t-initial:remote-desktop" active={true}>
        <LazyImportRejectPane active={true} />
      </RemoteDesktopPanelBoundary>,
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(initialSwapOpts).not.toBeNull();
    expect(initialSwapOpts!.isCancelled?.()).toBe(false);
    expect(initialSwapOpts!.shouldCommit?.()).toBe(true);

    renderTree(
      <RemoteDesktopPanelBoundary resetKey="t-initial:remote-desktop" active={false}>
        <LazyImportRejectPane active={false} />
      </RemoteDesktopPanelBoundary>,
    );
    expect(initialSwapOpts!.isCancelled?.()).toBe(true);
    expect(initialSwapOpts!.shouldCommit?.()).toBe(false);
    await act(async () => {
      resolveInitialSwap?.(false);
      await Promise.resolve();
    });

    let hiddenSwapOpts: { isCancelled?: () => boolean; shouldCommit?: () => boolean } | null = null;
    let resolveHiddenSwap: ((swapped: boolean) => void) | null = null;
    swapMock.mockImplementationOnce((_host, opts) => {
      hiddenSwapOpts = opts ?? null;
      return new Promise<boolean>((resolve) => {
        resolveHiddenSwap = resolve;
      });
    });
    renderTree(
      <RemoteDesktopPanelBoundary
        resetKey="t-hidden-tab:remote-desktop"
        active={true}
        onPreloadRetry={async () => undefined}
        isChunkLoaded={() => false}
      >
        <ChunkCrash />
      </RemoteDesktopPanelBoundary>,
    );
    const hiddenBtn = container!.querySelector('button.nara-btn-primary') as HTMLButtonElement;
    await act(async () => {
      hiddenBtn.click();
      await Promise.resolve();
    });
    expect(hiddenSwapOpts!.isCancelled?.()).toBe(false);
    expect(hiddenSwapOpts!.shouldCommit?.()).toBe(true);

    const visibilityDescriptor = Object.getOwnPropertyDescriptor(document, 'visibilityState');
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => 'hidden',
    });
    try {
      act(() => {
        document.dispatchEvent(new Event('visibilitychange'));
      });
      expect(hiddenSwapOpts!.isCancelled?.()).toBe(true);
      expect(hiddenSwapOpts!.shouldCommit?.()).toBe(false);
      expect(hiddenBtn.disabled).toBe(false);
    } finally {
      if (visibilityDescriptor) {
        Object.defineProperty(document, 'visibilityState', visibilityDescriptor);
      } else {
        delete (document as unknown as { visibilityState?: string }).visibilityState;
      }
      await act(async () => {
        resolveHiddenSwap?.(false);
        await Promise.resolve();
      });
    }
  });

  it('exposes only Retry without a full-page reload, isolates runtime render errors, and resets when resetKey changes', () => {
    const recordSpy = vi.spyOn(diagnosticsReporter, 'record');
    let explode = true;
    function CrashingPane() {
      if (explode) {
        throw new Error('Canvas init exploded');
      }
      return <div data-testid="rd-recovered">Recovered</div>;
    }

    renderTree(
      <RemoteDesktopPanelBoundary resetKey="t1:remote-desktop">
        <CrashingPane />
      </RemoteDesktopPanelBoundary>,
    );

    const alert = container!.querySelector('[role="alert"]');
    expect(alert).not.toBeNull();
    expect(alert!.querySelectorAll('button')).toHaveLength(1);
    expect(alert!.querySelector('button.nara-btn-primary')).not.toBeNull();
    expect(recordSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        level: 'warn',
        category: 'react-error',
        code: 'REMOTE_DESKTOP_RENDER_ERROR',
        message: 'Error: Canvas init exploded',
      }),
    );

    explode = false;
    renderTree(
      <RemoteDesktopPanelBoundary resetKey="t2:remote-desktop">
        <CrashingPane />
      </RemoteDesktopPanelBoundary>,
    );
    expect(container!.querySelector('[data-testid="rd-recovered"]')?.textContent).toBe('Recovered');
  });

  it('cancels pending remote desktop recovery through ThreadView when chatHidden flips true', async () => {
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
      meta: { agents: [{ id: 'codex', name: 'Codex' }], providers: [], workdirs: ['/work'] },
    } as ReturnType<typeof api.getDeviceConfigSnapshot>);
    vi.spyOn(api, 'subscribeEvents').mockReturnValue(() => undefined);
    vi.spyOn(api, 'listSlashCommands').mockResolvedValue({ commands: [] });

    let swapOpts: { isCancelled?: () => boolean; shouldCommit?: () => boolean } | null = null;
    let resolveSwap: ((swapped: boolean) => void) | null = null;

    const thread: UnifiedThread = {
      id: 'dev-1::s-rd',
      sessionId: 's-rd',
      executorId: 'dev-1',
      executorName: 'Mac Studio',
      executorOnline: true,
      title: 'Remote Desktop Test',
      preview: null,
      workingDir: '/work',
      projectDir: '/work',
      projectName: 'work',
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
    const renderThread = (opts: { chatHidden?: boolean; panelCovered?: boolean }) => {
      renderTree(
        <ThreadView
          accountScope="user-1"
          featureTabs={[{ id: 'remote-desktop', kind: 'remote-desktop' }]}
          activeTabId="remote-desktop"
          activeThread={thread}
          messages={[]}
          streaming={EMPTY_STREAMING}
          pendingInteractions={[]}
          inputProjection={null}
          inTurn={false}
          loadingMessages={false}
          shortcuts={{ sendMessage: '⌘↩', closeTab: '⌘W' }}
          chatHidden={opts.chatHidden ?? false}
          panelCovered={opts.panelCovered ?? false}
          onSelectTab={() => undefined}
          onCloseTab={() => undefined}
          onSend={async () => undefined}
          onAbort={async () => undefined}
          onArchiveToggle={async () => undefined}
          onResolveInteraction={async () => undefined}
          modelSwitchIntent={null}
        />,
      );
    };

    vi.useFakeTimers();
    try {
      renderThread({ chatHidden: true, panelCovered: false });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_000);
      });
      const retryBtn = container!.querySelector(
        '[role="alert"] button.nara-btn-primary',
      ) as HTMLButtonElement;
      expect(retryBtn).not.toBeNull();

      vi.mocked(moduleLoadRecovery.swapToLiveUiBundle).mockImplementationOnce((_host, opts) => {
        swapOpts = opts ?? null;
        return new Promise<boolean>((resolve) => {
          resolveSwap = resolve;
        });
      });

      await act(async () => {
        retryBtn.click();
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(swapOpts).not.toBeNull();
      expect(swapOpts!.isCancelled?.()).toBe(false);
      expect(swapOpts!.shouldCommit?.()).toBe(true);

      renderThread({ chatHidden: true, panelCovered: true });
      expect(swapOpts!.isCancelled?.()).toBe(true);
      expect(swapOpts!.shouldCommit?.()).toBe(false);
      expect(
        (container!.querySelector('[role="alert"] button.nara-btn-primary') as HTMLButtonElement)
          .disabled,
      ).toBe(false);

      await act(async () => {
        resolveSwap?.(false);
        await Promise.resolve();
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('remounts cleanly on Retry for non-chunk errors and ignores stale retries after resetKey changes', async () => {
    let explode = true;
    function FlakyPane() {
      if (explode) {
        throw new Error('Transient render error');
      }
      return <div data-testid="rd-retried">Retried OK</div>;
    }

    renderTree(
      <RemoteDesktopPanelBoundary resetKey="t1:remote-desktop">
        <FlakyPane />
      </RemoteDesktopPanelBoundary>,
    );
    expect(container!.querySelector('[role="alert"]')).not.toBeNull();

    explode = false;
    const retryBtn = container!.querySelector('button.nara-btn-primary') as HTMLButtonElement;
    act(() => {
      retryBtn.click();
    });
    expect(container!.querySelector('[data-testid="rd-retried"]')?.textContent).toBe('Retried OK');

    let resolveRetry: (() => void) | null = null;
    function ChunkCrash() {
      throw new Error('Failed to fetch dynamically imported module');
    }
    renderTree(
      <RemoteDesktopPanelBoundary
        resetKey="t3:remote-desktop"
        onPreloadRetry={() =>
          new Promise<void>((resolve) => {
            resolveRetry = resolve;
          })
        }
        isChunkLoaded={() => false}
      >
        <ChunkCrash />
      </RemoteDesktopPanelBoundary>,
    );
    const retryChunkBtn = container!.querySelector('button.nara-btn-primary') as HTMLButtonElement;
    act(() => {
      retryChunkBtn.click();
    });
    expect(retryChunkBtn.disabled).toBe(true);

    renderTree(
      <RemoteDesktopPanelBoundary
        resetKey="t4:remote-desktop"
        onPreloadRetry={async () => undefined}
        isChunkLoaded={() => true}
      >
        <div data-testid="rd-next-thread">Next Thread</div>
      </RemoteDesktopPanelBoundary>,
    );
    await act(async () => {
      resolveRetry?.();
      await Promise.resolve();
    });
    expect(container!.querySelector('[data-testid="rd-next-thread"]')?.textContent).toBe(
      'Next Thread',
    );
  });
});
