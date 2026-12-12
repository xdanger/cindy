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
import { en } from '../i18n/en';
import type { StreamingState, ThreadInputProjection, UnifiedThread } from '../types';
import { useAutoContinueWait } from './AutoContinueWaitLabel';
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

describe('ThreadView auto-continue wait', () => {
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

  function renderView(
    inputProjection: ThreadInputProjection,
    onCancelAutoContinue = vi.fn(async () => undefined),
    onRetryInputError?: (
      confirmedRecoveryClientId: string | null,
      expectedTailRecoveryId?: string,
    ) => Promise<void>,
    onClearInputError: (expectedTailRecoveryId?: string) => Promise<void> = async () => undefined,
  ) {
    act(() => {
      root.render(
        <I18nProvider initialLocale="en">
          <ThreadView
            accountScope="user-1"
            featureTabs={[]}
            activeTabId="chat"
            activeThread={makeThread()}
            messages={[]}
            streaming={{ ...EMPTY_STREAMING, active: false }}
            pendingInteractions={[]}
            inputProjection={inputProjection}
            inTurn={false}
            loadingMessages={false}
            shortcuts={{ sendMessage: '⌘↩', closeTab: '⌘W' }}
            onSelectTab={() => undefined}
            onCloseTab={() => undefined}
            onSend={async () => undefined}
            onAbort={async () => undefined}
            onClearInputError={onClearInputError}
            onRetryInputError={onRetryInputError}
            onCancelAutoContinue={onCancelAutoContinue}
            onArchiveToggle={async () => undefined}
            onResolveInteraction={async () => undefined}
            modelSwitchIntent={null}
          />
        </I18nProvider>,
      );
    });
    return onCancelAutoContinue;
  }

  function errorBar(): HTMLElement {
    const bar = container.querySelector<HTMLElement>('.nara-input-error-bar');
    if (!bar) throw new Error('missing input error bar');
    return bar;
  }

  const base: ThreadInputProjection = {
    pendingQueue: [],
    queuePaused: false,
    turnInProgress: false,
    error: 'fetch failed: ECONNRESET',
    errorRetryText: null,
  };

  it.each([
    [{ expiresAt: Date.now() + 60_000, reason: 'network' as const }, 'network', 'Continues automatically when network returns'],
    [{ expiresAt: Date.now() + 60_000, reason: 'remote-device' as const }, 'remote-device', 'Continues automatically when device reconnects'],
  ])('shows a waiting status instead of an error for %j', (networkRecoveryWait, kind, copy) => {
    renderView({ ...base, networkRecoveryWait });
    const bar = errorBar();
    expect(bar.getAttribute('role')).toBe('status');
    expect(bar.dataset.autoContinue).toBe(kind);
    expect(bar.classList.contains('is-auto-continue')).toBe(true);
    expect(bar.textContent).toContain(copy);
    expect(bar.textContent).not.toContain('ECONNRESET');
  });

  it('reveals the underlying error on demand', () => {
    renderView({ ...base, networkRecoveryWait: { expiresAt: Date.now() + 60_000 } });
    const toggle = container.querySelector<HTMLButtonElement>('.nara-auto-continue-toggle');
    expect(toggle?.getAttribute('aria-expanded')).toBe('false');
    act(() => {
      toggle!.click();
    });
    expect(toggle?.getAttribute('aria-expanded')).toBe('true');
    expect(errorBar().textContent).toContain('ECONNRESET');
    expect(errorBar().querySelector('.nara-auto-continue-detail')?.getAttribute('tabindex')).toBe('0');
  });

  it('falls back to the error once the network wait expires', () => {
    vi.useFakeTimers();
    try {
      renderView({ ...base, networkRecoveryWait: { expiresAt: Date.now() + 5_000 } });
      expect(errorBar().getAttribute('role')).toBe('status');
      act(() => {
        vi.advanceTimersByTime(5_001);
      });
      expect(errorBar().getAttribute('role')).toBe('alert');
      expect(errorBar().textContent).toContain('ECONNRESET');
    } finally {
      vi.useRealTimers();
    }
  });

  it('shows the resume time for a usage limit wait', () => {
    renderView({ ...base, error: 'usage limit reached', usageLimitWait: { resumeAt: Date.now() + 3_600_000 } });
    const bar = errorBar();
    expect(bar.dataset.autoContinue).toBe('usage-limit');
    expect(bar.textContent).toContain('Continues automatically at');
    expect(bar.querySelector('.nara-auto-continue-time')?.textContent).toMatch(/\d{2}:\d{2}/);
  });

  it('cancels the auto-continue through its own action', async () => {
    const onCancel = renderView({ ...base, networkRecoveryWait: { expiresAt: Date.now() + 60_000 } });
    const button = container.querySelector<HTMLButtonElement>('button[aria-label="Cancel auto-continue"]');
    expect(button).not.toBeNull();
    await act(async () => {
      button!.click();
    });
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it('shows the paused queue alongside the waiting status', () => {
    renderView({
      ...base,
      queuePaused: true,
      pendingQueue: [{ clientId: 'q-1', text: 'follow-up' }],
      networkRecoveryWait: { expiresAt: Date.now() + 60_000, reason: 'network' },
    });
    expect(errorBar().getAttribute('role')).toBe('status');
    expect(container.querySelector('.nara-input-queue-strip.is-paused')?.textContent).toContain('Queue paused');
  });

  it('keeps the plain error when nothing is waiting', () => {
    renderView(base);
    const bar = errorBar();
    expect(bar.getAttribute('role')).toBe('alert');
    expect(bar.classList.contains('is-auto-continue')).toBe(false);
    expect(bar.textContent).toContain('ECONNRESET');
    expect(container.querySelector('button[aria-label="Cancel auto-continue"]')).toBeNull();
  });

  it('localizes the buddy-model refusal in the plain error bar', () => {
    renderView({ ...base, error: '[IPC_ERROR] [PRECONDITION_FAILED] 请先选择已开启的伙伴模型' });
    const bar = errorBar();
    expect(bar.getAttribute('role')).toBe('alert');
    expect(bar.textContent).toContain(en['thread.companionModelRequired']);
    expect(bar.textContent).not.toContain('PRECONDITION_FAILED');
  });

  it('localizes queue-head Pi restore timeout in the input error bar using recoveryKind', () => {
    renderView({
      ...base,
      pendingQueue: [{ clientId: 'cid-head', text: 'queued prompt' }],
      recoveryKind: 'queue-head',
      recoveryClientId: 'cid-head',
      error: 'LAZY_CREATE_FAILED: pi rpc timeout after 30000ms: switch_session',
    });
    expect(errorBar().textContent).toContain(en['thread.error.piRestoreTimeoutQueued']);
  });

  it('lets an active wait take over a buddy-model refusal and reveals only localized detail', () => {
    renderView({
      ...base,
      error: '[PRECONDITION_FAILED] 请先选择已开启的伙伴模型',
      networkRecoveryWait: { expiresAt: Date.now() + 60_000, reason: 'network' },
    });
    const bar = errorBar();
    expect(bar.getAttribute('role')).toBe('status');
    expect(bar.textContent).toContain('Continues automatically when network returns');
    expect(bar.querySelector('button[aria-label="Select a model and provider"]')).toBeNull();
    act(() => {
      container.querySelector<HTMLButtonElement>('.nara-auto-continue-toggle')!.click();
    });
    expect(errorBar().textContent).toContain(en['thread.companionModelRequired']);
    expect(errorBar().textContent).not.toContain('伙伴模型');
  });

  it('confirms the recovery item shown when the user clicks retry', async () => {
    const onRetry = vi.fn(async (_confirmed: string | null, _tailRecoveryId?: string) => undefined);
    renderView({ ...base, errorRetryText: 'Try again', recoveryClientId: 'cid-recovery' }, undefined, onRetry);
    const button = container.querySelector<HTMLButtonElement>(`button[aria-label="${en['thread.inputRetry']}"]`);
    expect(button).not.toBeNull();
    await act(async () => {
      button!.click();
    });
    expect(onRetry).toHaveBeenCalledWith('cid-recovery', undefined);
  });

  it('retries without confirming ownership when no recovery item is known', async () => {
    const onRetry = vi.fn(async (_confirmed: string | null, _tailRecoveryId?: string) => undefined);
    const onClear = vi.fn(async (_tailRecoveryId?: string) => undefined);
    renderView({ ...base, errorRetryText: 'Try again' }, undefined, onRetry, onClear);
    await act(async () => {
      container.querySelector<HTMLButtonElement>(`button[aria-label="${en['thread.inputRetry']}"]`)!.click();
      container.querySelector<HTMLButtonElement>(`button[aria-label="${en['thread.inputDismiss']}"]`)!.click();
    });
    expect(onRetry).toHaveBeenCalledWith(null, undefined);
    expect(onClear).toHaveBeenCalledWith(undefined);
  });

  it('captures tailRecovery.id at click time even when a newer projection arrives immediately', async () => {
    let releaseRetry!: () => void;
    let releaseClear!: () => void;
    const dispatched: Array<{ kind: 'retry' | 'clear'; confirmed?: string | null; tailId?: string }> = [];
    const onRetry = vi.fn(
      (confirmed: string | null, tailId?: string) =>
        new Promise<void>((resolve) => {
          releaseRetry = () => {
            dispatched.push({ kind: 'retry', confirmed, tailId });
            resolve();
          };
        }),
    );
    const onClear = vi.fn(
      (tailId?: string) =>
        new Promise<void>((resolve) => {
          releaseClear = () => {
            dispatched.push({ kind: 'clear', tailId });
            resolve();
          };
        }),
    );
    const first: ThreadInputProjection = {
      ...base,
      errorRetryText: 'First attempt',
      recoveryClientId: 'cid-1',
      tailRecovery: { id: 'tr-1', action: 'retry', targetClientId: 'cid-1' },
    };
    const second: ThreadInputProjection = {
      ...base,
      error: 'Newer failure',
      errorRetryText: 'Second attempt',
      recoveryClientId: 'cid-2',
      tailRecovery: { id: 'tr-2', action: 'retry', targetClientId: 'cid-2' },
    };
    renderView(first, undefined, onRetry, onClear);
    act(() => {
      container.querySelector<HTMLButtonElement>(`button[aria-label="${en['thread.inputRetry']}"]`)!.click();
      container.querySelector<HTMLButtonElement>(`button[aria-label="${en['thread.inputDismiss']}"]`)!.click();
    });
    renderView(second, undefined, onRetry, onClear);
    await act(async () => {
      releaseRetry();
      releaseClear();
    });
    expect(dispatched).toEqual([
      { kind: 'retry', confirmed: 'cid-1', tailId: 'tr-1' },
      { kind: 'clear', tailId: 'tr-1' },
    ]);
  });

  it('shows a localized reload hint when mixed-version cross-tab RPC rejects retry or dismiss', async () => {
    const rpcErr = () =>
      Promise.reject(
        Object.assign(new Error('Unknown cross-tab RPC method: retryThreadInputErrorGuarded'), {
          code: 'UNKNOWN_RPC',
        }),
      );
    renderView(
      {
        ...base,
        errorRetryText: 'Try again',
        tailRecovery: { id: 'tr-1', action: 'retry', targetClientId: 'cid-1' },
      },
      undefined,
      rpcErr,
      rpcErr,
    );
    await act(async () => {
      container.querySelector<HTMLButtonElement>(`button[aria-label="${en['thread.inputRetry']}"]`)!.click();
    });
    expect(container.textContent).toContain(en['account.signOutReloadOtherTabs']);
    expect(container.textContent).not.toContain('retryThreadInputErrorGuarded');
  });

  it('pauses auto-continue countdown while hidden and updates immediately on visibility return', () => {
    vi.useFakeTimers();
    const start = new Date('2026-12-12T00:00:00.000Z').getTime();
    vi.setSystemTime(start);
    const prevVis = Object.getOwnPropertyDescriptor(document, 'visibilityState');
    const prevHidden = Object.getOwnPropertyDescriptor(document, 'hidden');
    const setVis = (state: DocumentVisibilityState) => {
      Object.defineProperty(document, 'visibilityState', { value: state, configurable: true });
      Object.defineProperty(document, 'hidden', { value: state === 'hidden', configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
    };
    try {
      renderView({
        ...base,
        error: JSON.stringify({
          error: {
            code: 429,
            status: 'RESOURCE_EXHAUSTED',
            message:
              'Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_paid_tier_input_token_count. Generate content input tokens per minute limit exceeded. Please retry in 5.4s.',
          },
        }),
        usageLimitWait: { resumeAt: start + 5_400 },
      });
      expect(errorBar().textContent).toContain('6 s');

      act(() => {
        vi.advanceTimersByTime(400);
      });
      expect(errorBar().textContent).toContain('5 s');

      act(() => setVis('hidden'));
      act(() => {
        vi.advanceTimersByTime(10_000);
      });
      expect(errorBar().textContent).toContain('5 s');

      act(() => setVis('visible'));
      expect(errorBar().textContent).toContain('0 s');

      renderView({ ...base, networkRecoveryWait: { expiresAt: Date.now() + 5_000 } });
      expect(errorBar().getAttribute('role')).toBe('status');

      act(() => setVis('hidden'));
      act(() => {
        vi.advanceTimersByTime(6_000);
      });
      expect(errorBar().getAttribute('role')).toBe('status');

      act(() => setVis('visible'));
      expect(errorBar().getAttribute('role')).toBe('alert');
      expect(errorBar().textContent).toContain('ECONNRESET');
    } finally {
      if (prevVis) Object.defineProperty(document, 'visibilityState', prevVis);
      else delete (document as { visibilityState?: unknown }).visibilityState;
      if (prevHidden) Object.defineProperty(document, 'hidden', prevHidden);
      else delete (document as { hidden?: unknown }).hidden;
      document.dispatchEvent(new Event('visibilitychange'));
      vi.useRealTimers();
    }
  });

  it('still transitions to the error when a network wait expires between render and effect', () => {
    vi.useFakeTimers();
    const start = new Date('2026-12-12T00:00:00.000Z').getTime();
    vi.setSystemTime(start);
    const expiresAt = start + 100;
    const nowSpy = vi.spyOn(Date, 'now');
    let calls = 0;
    nowSpy.mockImplementation(() => {
      calls += 1;
      return calls === 1 ? expiresAt - 1 : expiresAt + 5;
    });
    function Probe({ projection }: { projection: ThreadInputProjection }) {
      const wait = useAutoContinueWait(projection);
      return <span data-wait-state={wait ? wait.kind : 'expired'} />;
    }
    try {
      act(() => {
        root.render(<Probe projection={{ ...base, networkRecoveryWait: { expiresAt } }} />);
      });
      expect(container.querySelector('[data-wait-state]')?.getAttribute('data-wait-state')).toBe(
        'network',
      );

      act(() => {
        vi.advanceTimersByTime(0);
      });
      expect(container.querySelector('[data-wait-state]')?.getAttribute('data-wait-state')).toBe(
        'expired',
      );
    } finally {
      nowSpy.mockRestore();
      vi.useRealTimers();
    }
  });
});
