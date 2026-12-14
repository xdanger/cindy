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
import type { StreamingState, ThreadInputProjection, UnifiedThread } from '../types';
import { ThreadView } from './ThreadView';

const IDLE: StreamingState = { text: '', thinking: '', tools: [], segments: [], active: false };

function makeThread(overrides: Partial<UnifiedThread> = {}): UnifiedThread {
  return {
    id: 'dev-1::s-1',
    sessionId: 's-1',
    executorId: 'dev-1',
    executorName: 'Mac Studio',
    executorOnline: true,
    title: 'Queue move test',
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

function projection(...ids: string[]): ThreadInputProjection {
  return {
    pendingQueue: ids.map((clientId) =>
      clientId === 'auto'
        ? { clientId, text: '', synthetic: true }
        : { clientId, text: `message ${clientId}` },
    ),
    queuePaused: false,
    turnInProgress: true,
    error: null,
    errorRetryText: null,
  };
}

function deferred() {
  let resolve!: () => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('ThreadView queued message reorder', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    if (!Element.prototype.getClientRects) {
      Element.prototype.getClientRects = () =>
        ({ length: 0, item: () => null, [Symbol.iterator]: function* () {} }) as unknown as DOMRectList;
    }
    HTMLElement.prototype.scrollIntoView = () => {};
    if (typeof globalThis.ResizeObserver === 'undefined') {
      globalThis.ResizeObserver = class {
        observe() {}
        unobserve() {}
        disconnect() {}
      };
    }
    localStorage.clear();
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
      meta: { agents: [{ id: 'codex', name: 'Codex' }], providers: [], workdirs: ['/work/cindy'] },
    } as ReturnType<typeof api.getDeviceConfigSnapshot>);
    vi.spyOn(api, 'subscribeEvents').mockReturnValue(() => undefined);
    vi.spyOn(api, 'listSlashCommands').mockResolvedValue({ commands: [] });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.restoreAllMocks();
  });

  function render(opts: {
    thread?: UnifiedThread;
    inputProjection: ThreadInputProjection;
    onMove?: (clientId: string, anchorId: string, direction: 'up' | 'down') => Promise<void>;
    onRemove?: (clientId: string) => Promise<void>;
    onWithdraw?: React.ComponentProps<typeof ThreadView>['onWithdrawQueuedInput'];
    onSteer?: React.ComponentProps<typeof ThreadView>['onSteerQueuedInput'];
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
            streaming={IDLE}
            pendingInteractions={[]}
            inputProjection={opts.inputProjection}
            inTurn
            loadingMessages={false}
            shortcuts={{ sendMessage: '⌘↩', closeTab: '⌘W' }}
            onSelectTab={() => undefined}
            onCloseTab={() => undefined}
            onSend={async () => undefined}
            onAbort={async () => undefined}
            onRemoveQueuedInput={opts.onRemove ?? (async () => undefined)}
            onMoveQueuedInput={opts.onMove}
            onWithdrawQueuedInput={opts.onWithdraw}
            onSteerQueuedInput={opts.onSteer}
            onArchiveToggle={async () => undefined}
            onResolveInteraction={async () => undefined}
            modelSwitchIntent={null}
          />
        </I18nProvider>,
      );
    });
  }

  function useTouchMenu() {
    vi.spyOn(window, 'matchMedia').mockImplementation(
      (query: string) =>
        ({
          matches: true,
          media: query,
          addEventListener: () => undefined,
          removeEventListener: () => undefined,
          addListener: () => undefined,
          removeListener: () => undefined,
        }) as unknown as MediaQueryList,
    );
  }

  const rowButton = (clientId: string, label: string) =>
    moveButton(clientId, 'up')
      ?.closest('[role="listitem"]')
      ?.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
  const menuItem = (label: string) =>
    [...document.querySelectorAll<HTMLButtonElement>('.nara-queue-item-menu [role="menuitem"]')].find(
      (el) => el.textContent === label,
    );
  const moveButton = (clientId: string, direction: 'up' | 'down') =>
    container.querySelector<HTMLButtonElement>(
      `[data-queue-move="${direction}"][data-queue-move-id="${clientId}"]`,
    );
  const errorText = () => container.querySelector('.nara-msg-error')?.textContent ?? null;

  it('moves a row one step and disables the edges and other moves while pending', async () => {
    const pending = deferred();
    const onMove = vi.fn(() => pending.promise);
    render({ inputProjection: projection('a', 'b', 'c'), onMove });

    expect(moveButton('a', 'up')?.disabled).toBe(true);
    expect(moveButton('a', 'down')?.disabled).toBe(false);
    expect(moveButton('c', 'down')?.disabled).toBe(true);
    expect(moveButton('a', 'down')?.getAttribute('aria-label')).toBe('Move later');

    act(() => moveButton('b', 'up')!.click());
    expect(onMove).toHaveBeenCalledWith('b', 'a', 'up');
    expect(moveButton('b', 'up')?.getAttribute('aria-busy')).toBe('true');
    expect(moveButton('b', 'up')?.classList.contains('is-pending')).toBe(true);
    expect(moveButton('c', 'up')?.disabled).toBe(true);
    act(() => moveButton('c', 'up')!.click());
    expect(onMove).toHaveBeenCalledTimes(1);

    render({ inputProjection: projection('b', 'a', 'c'), onMove });
    await act(async () => pending.resolve());
    expect(moveButton('b', 'up')?.disabled).toBe(true);
    expect(moveButton('c', 'up')?.disabled).toBe(false);
    expect(errorText()).toBeNull();
  });

  it('keeps working when the host drops the moving row before replying', async () => {
    const pending = deferred();
    const onMove = vi.fn(() => pending.promise);
    render({ inputProjection: projection('a', 'b', 'c'), onMove });
    act(() => moveButton('b', 'down')!.click());

    render({ inputProjection: projection('a', 'c'), onMove });
    expect(moveButton('b', 'down')).toBeNull();
    expect(moveButton('c', 'up')?.disabled).toBe(true);

    await act(async () => pending.resolve());
    expect(moveButton('c', 'up')?.disabled).toBe(false);
  });

  it('does not offer reorder for a single row, the auto-continue row, offline hosts, or without the runtime method', () => {
    render({ inputProjection: projection('a'), onMove: vi.fn(async () => undefined) });
    expect(moveButton('a', 'up')).toBeNull();

    render({ inputProjection: projection('a', 'auto'), onMove: vi.fn(async () => undefined) });
    expect(moveButton('a', 'down')).not.toBeNull();
    expect(moveButton('auto', 'up')).toBeNull();

    render({
      thread: makeThread({ executorOnline: false }),
      inputProjection: projection('a', 'b'),
      onMove: vi.fn(async () => undefined),
    });
    expect(moveButton('a', 'down')).toBeNull();

    render({ inputProjection: projection('a', 'b') });
    expect(moveButton('a', 'down')).toBeNull();
  });

  it('keeps rows at and after the held stop point in place', () => {
    const held = projection('a', 'b', 'h', 'c');
    held.pendingQueue[2] = { ...held.pendingQueue[2]!, held: true };
    render({ inputProjection: held, onMove: vi.fn(async () => undefined) });
    expect(moveButton('a', 'down')?.disabled).toBe(false);
    expect(moveButton('b', 'down')?.disabled).toBe(true);
    expect(moveButton('b', 'up')?.disabled).toBe(false);
    expect(moveButton('h', 'up')).toBeNull();
    expect(moveButton('c', 'up')).toBeNull();
  });

  it('shows a localized failure when the host rejects a move and clears it on retry', async () => {
    const onMove = vi
      .fn<(clientId: string, anchorId: string, direction: 'up' | 'down') => Promise<void>>()
      .mockRejectedValueOnce(Object.assign(new Error('Target device is offline'), { code: 'PEER_OFFLINE' }))
      .mockResolvedValueOnce(undefined);
    render({ inputProjection: projection('a', 'b'), onMove });
    await act(async () => moveButton('a', 'down')!.click());
    expect(errorText()).toBe("Couldn't reorder");
    expect(moveButton('a', 'down')?.disabled).toBe(false);
    await act(async () => moveButton('a', 'down')!.click());
    expect(errorText()).toBeNull();
  });

  it('hides reorder silently on a host without the channel until it reconnects', async () => {
    const onMove = vi.fn(async () => {
      throw Object.assign(new Error('[CHANNEL_NOT_ALLOWED] maker:input:move'), {
        code: 'QUEUE_MOVE_UNSUPPORTED',
      });
    });
    render({ inputProjection: projection('a', 'b'), onMove });
    await act(async () => moveButton('a', 'down')!.click());
    expect(moveButton('a', 'down')).toBeNull();
    expect(errorText()).toBeNull();

    render({ thread: makeThread({ id: 'dev-1::s-2', sessionId: 's-2' }), inputProjection: projection('a', 'b'), onMove });
    expect(moveButton('a', 'down')).toBeNull();

    render({ thread: makeThread({ id: 'dev-2::s-3', executorId: 'dev-2' }), inputProjection: projection('a', 'b'), onMove });
    expect(moveButton('a', 'down')).not.toBeNull();

    render({
      thread: makeThread({ id: 'dev-2::s-3', executorId: 'dev-2', executorOnline: false }),
      inputProjection: projection('a', 'b'),
      onMove,
    });
    render({ inputProjection: projection('a', 'b'), onMove });
    expect(moveButton('a', 'down')).toBeNull();
    render({ thread: makeThread({ executorOnline: false }), inputProjection: projection('a', 'b'), onMove });
    render({ inputProjection: projection('a', 'b'), onMove });
    expect(moveButton('a', 'down')).not.toBeNull();
  });

  it('drops a late failure after the user switches to another task', async () => {
    const pending = deferred();
    const onMove = vi.fn(() => pending.promise);
    render({ inputProjection: projection('a', 'b'), onMove });
    act(() => moveButton('a', 'down')!.click());

    const other = makeThread({ id: 'dev-1::s-2', sessionId: 's-2' });
    render({ thread: other, inputProjection: projection('x', 'y'), onMove });
    expect(moveButton('x', 'down')?.disabled).toBe(false);

    await act(async () => pending.reject(new Error('late failure')));
    expect(errorText()).toBeNull();
  });

  it('returns keyboard focus to the moved row after the host reorders it', async () => {
    const pending = deferred();
    const onMove = vi.fn(() => pending.promise);
    render({ inputProjection: projection('a', 'b'), onMove });
    moveButton('a', 'down')!.focus();
    act(() => moveButton('a', 'down')!.click());
    (document.activeElement as HTMLElement | null)?.blur();
    render({ inputProjection: projection('b', 'a'), onMove });
    await act(async () => pending.resolve());
    expect(document.activeElement).toBe(moveButton('a', 'up'));
  });

  it('keeps keyboard focus on the row when it lands next to the held stop point', async () => {
    const pending = deferred();
    const onMove = vi.fn(() => pending.promise);
    const withHeld = (...ids: string[]) => {
      const next = projection(...ids);
      next.pendingQueue = next.pendingQueue.map((item) => (item.clientId === 'h' ? { ...item, held: true } : item));
      return next;
    };
    render({ inputProjection: withHeld('a', 'b', 'h'), onMove });
    moveButton('a', 'down')!.focus();
    act(() => moveButton('a', 'down')!.click());
    render({ inputProjection: withHeld('b', 'a', 'h'), onMove });
    await act(async () => pending.resolve());
    expect(moveButton('a', 'down')?.disabled).toBe(true);
    expect(document.activeElement).toBe(moveButton('a', 'up'));
  });

  it('shows the full text of a truncated row on hover only', () => {
    render({ inputProjection: projection('a', 'b'), onMove: vi.fn(async () => undefined) });
    const [first, second] = [...container.querySelectorAll<HTMLElement>('.nara-input-queue-item-text')];
    Object.defineProperty(first!, 'scrollWidth', { configurable: true, value: 400 });
    Object.defineProperty(first!, 'clientWidth', { configurable: true, value: 120 });
    act(() => {
      first!.dispatchEvent(new MouseEvent('pointerover', { bubbles: true }));
      second!.dispatchEvent(new MouseEvent('pointerover', { bubbles: true }));
    });
    expect(first!.title).toBe('message a');
    expect(second!.hasAttribute('title')).toBe(false);
  });

  it('offers move earlier and later in the touch menu', async () => {
    useTouchMenu();
    const onMove = vi.fn(async () => undefined);
    render({ inputProjection: projection('a', 'b', 'c'), onMove });
    const trigger = container.querySelector<HTMLButtonElement>('[data-queue-menu-trigger="a"]');
    act(() => trigger!.click());
    const labels = () =>
      [...document.querySelectorAll('.nara-queue-item-menu [role="menuitem"]')].map((el) => el.textContent);
    expect(labels()).toContain('Move later');
    expect(labels()).not.toContain('Move earlier');

    const later = [...document.querySelectorAll<HTMLButtonElement>('.nara-queue-item-menu [role="menuitem"]')].find(
      (el) => el.textContent === 'Move later',
    );
    const pending = deferred();
    onMove.mockImplementationOnce(() => pending.promise);
    act(() => later!.click());
    expect(onMove).toHaveBeenCalledWith('a', 'b', 'down');
    expect(document.querySelector('.nara-queue-item-menu')).toBeNull();
    expect(trigger!.classList.contains('is-moving')).toBe(true);
    await act(async () => pending.resolve());
    expect(trigger!.classList.contains('is-moving')).toBe(false);

    act(() => container.querySelector<HTMLButtonElement>('[data-queue-menu-trigger="b"]')!.click());
    render({ inputProjection: { ...projection('a', 'b', 'c'), queueEditLocks: ['b'] }, onMove });
    const lockedItems = [...document.querySelectorAll<HTMLButtonElement>('.nara-queue-item-menu [role="menuitem"]')];
    const lockedMove = lockedItems.find((el) => el.textContent === 'Move earlier');
    expect(lockedMove?.disabled).toBe(true);
  });

  it('still removes a message another client left locked for editing', async () => {
    const onMove = vi.fn(async () => undefined);
    const onRemove = vi.fn(async () => undefined);
    const onWithdraw = vi.fn(async () => undefined);
    const onSteer = vi.fn(async () => undefined);
    const locked = { ...projection('a', 'b'), queueEditLocks: ['a'] };
    render({ inputProjection: locked, onMove, onRemove, onWithdraw, onSteer });

    expect(rowButton('a', 'Edit')?.disabled).toBe(true);
    expect(rowButton('a', 'Steer')?.disabled).toBe(true);
    expect(moveButton('a', 'down')?.disabled).toBe(true);
    expect(rowButton('a', 'Delete queued message')?.disabled).toBe(false);
    await act(async () => rowButton('a', 'Delete queued message')!.click());
    expect(onRemove).toHaveBeenCalledExactlyOnceWith('a');

    render({
      inputProjection: { ...locked, steeringQueueClientIds: ['a'] },
      onMove,
      onRemove,
      onWithdraw,
      onSteer,
    });
    expect(rowButton('a', 'Delete queued message')?.disabled).toBe(true);
  });

  it('offers only removal in the touch menu of a message locked for editing', async () => {
    useTouchMenu();
    const onRemove = vi.fn(async () => undefined);
    render({
      inputProjection: { ...projection('a', 'b'), queueEditLocks: ['a'] },
      onMove: vi.fn(async () => undefined),
      onRemove,
      onWithdraw: vi.fn(async () => undefined),
      onSteer: vi.fn(async () => undefined),
    });
    const trigger = container.querySelector<HTMLButtonElement>('[data-queue-menu-trigger="a"]')!;
    expect(trigger.disabled).toBe(false);
    act(() => trigger.click());
    expect(menuItem('Edit')?.disabled).toBe(true);
    expect(menuItem('Steer')?.disabled).toBe(true);
    expect(menuItem('Move later')?.disabled).toBe(true);
    await act(async () => menuItem('Delete queued message')!.click());
    expect(onRemove).toHaveBeenCalledExactlyOnceWith('a');
  });
});
