// @vitest-environment jsdom
import { act } from 'react';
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
import { threadDraftSync } from '../draftSync';
import { I18nProvider } from '../i18n';
import type { PendingThreadCreation } from '../pendingThreadCreation';
import type { RawMessage, StreamingState, ThreadInputProjection, UnifiedThread } from '../types';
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
    title: 'Unsent input test',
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

async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

const T0 = 1_700_000_000_000;

const HISTORY: RawMessage[] = [
  { id: 'm-1', clientId: 'm-1', role: 'user', content: 'first turn', createdAt: T0 + 1_000 },
  { id: 'm-2', role: 'assistant', content: 'first reply', createdAt: T0 + 1_100 },
  { id: 'm-3', clientId: 'm-3', role: 'user', content: 'second turn', createdAt: T0 + 3_000 },
  { id: 'm-4', role: 'assistant', content: 'second reply', createdAt: T0 + 3_100 },
];

function projection(overrides: Partial<ThreadInputProjection> = {}): ThreadInputProjection {
  return {
    pendingQueue: [],
    queuePaused: false,
    turnInProgress: false,
    error: null,
    errorRetryText: null,
    unsentInputs: [
      { generation: 'gen-1', receivedAt: T0 + 2_000, item: { clientId: 'u-1', text: 'lost follow-up' } },
    ],
    ...overrides,
  };
}

describe('ThreadView unsent inputs', () => {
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
    inputProjection?: ThreadInputProjection;
    messages?: RawMessage[];
    thread?: UnifiedThread;
    onMutateUnsentInput?: (mutation: unknown) => Promise<void>;
    pendingCreation?: PendingThreadCreation;
    onGetQueuedInputReceipt?: ReturnType<typeof vi.fn>;
    onSend?: ReturnType<typeof vi.fn>;
  }) {
    act(() => {
      root.render(
        <I18nProvider initialLocale="en">
          <ThreadView
            accountScope="user-1"
            featureTabs={[]}
            activeTabId="chat"
            activeThread={opts.thread ?? makeThread({ running: false })}
            messages={opts.messages ?? HISTORY}
            streaming={{ ...EMPTY_STREAMING, active: false }}
            pendingInteractions={[]}
            inputProjection={opts.inputProjection ?? projection()}
            inTurn={false}
            loadingMessages={false}
            shortcuts={{ sendMessage: '⌘↩', closeTab: '⌘W' }}
            onSelectTab={() => undefined}
            onCloseTab={() => undefined}
            onSend={opts.onSend ?? (async () => undefined)}
            onAbort={async () => undefined}
            onRemoveQueuedInput={async () => undefined}
            onMutateUnsentInput={opts.onMutateUnsentInput}
            onGetQueuedInputReceipt={opts.onGetQueuedInputReceipt}
            pendingCreation={opts.pendingCreation ?? null}
            onArchiveToggle={async () => undefined}
            onResolveInteraction={async () => undefined}
            modelSwitchIntent={null}
          />
        </I18nProvider>,
      );
    });
  }

  const timelineOrder = () =>
    [...container.querySelectorAll('[data-message-client-id], [data-unsent-client-id]')]
      .filter((el) => !el.closest('[data-unsent-client-id]') || el.hasAttribute('data-unsent-client-id'))
      .map((el) => el.getAttribute('data-unsent-client-id') ?? el.getAttribute('data-message-client-id'));

  const button = (label: string) =>
    container.querySelector<HTMLButtonElement>(`[data-unsent-client-id="u-1"] button[aria-label="${label}"]`);

  it('shows the unsent input between the turns around the time the computer received it', async () => {
    renderView({ onMutateUnsentInput: vi.fn(async () => undefined) });
    await flushMicrotasks();
    expect(timelineOrder()).toEqual(['m-1', 'u-1', 'm-3']);
    const row = container.querySelector('[data-unsent-client-id="u-1"]');
    expect(row?.textContent).toContain('lost follow-up');
    expect(row?.textContent).toContain('Not sent');
    expect(button('Retry')).not.toBeNull();
    expect(button('Delete')).not.toBeNull();
  });

  it('sends the retained generation for retry and delete', async () => {
    const onMutateUnsentInput = vi.fn(async () => undefined);
    renderView({ onMutateUnsentInput });
    await flushMicrotasks();
    await act(async () => {
      button('Retry')!.click();
    });
    await flushMicrotasks();
    await act(async () => {
      button('Delete')!.click();
    });
    await flushMicrotasks();
    expect(onMutateUnsentInput.mock.calls).toEqual([
      [{ action: 'retry', clientId: 'u-1', generation: 'gen-1' }],
      [{ action: 'delete', clientId: 'u-1', generation: 'gen-1' }],
    ]);
  });

  it('allows one action at a time and re-enables when a newer generation arrives', async () => {
    let release!: () => void;
    const onMutateUnsentInput = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    renderView({ onMutateUnsentInput });
    await flushMicrotasks();
    await act(async () => {
      button('Retry')!.click();
    });
    expect(button('Retry')!.disabled).toBe(true);
    expect(button('Retry')!.getAttribute('aria-busy')).toBe('true');
    expect(button('Delete')!.disabled).toBe(true);
    button('Delete')!.click();
    expect(onMutateUnsentInput).toHaveBeenCalledTimes(1);

    renderView({
      onMutateUnsentInput,
      inputProjection: projection({
        unsentInputs: [{ generation: 'gen-2', receivedAt: T0 + 2_000, item: { clientId: 'u-1', text: 'lost follow-up' } }],
      }),
    });
    await flushMicrotasks();
    expect(button('Retry')!.getAttribute('aria-busy')).toBeNull();
    expect(button('Retry')!.disabled).toBe(false);
    expect(button('Delete')!.disabled).toBe(false);
    const releaseFirst = release;
    await act(async () => {
      button('Delete')!.click();
    });
    expect(onMutateUnsentInput).toHaveBeenLastCalledWith({ action: 'delete', clientId: 'u-1', generation: 'gen-2' });
    await act(async () => {
      releaseFirst();
      release();
    });
    await flushMicrotasks();
    expect(button('Retry')!.disabled).toBe(false);
  });

  it('shows the failure and lets the person try again', async () => {
    const onMutateUnsentInput = vi.fn(async () => {
      throw new Error('Input is no longer available on this computer');
    });
    renderView({ onMutateUnsentInput });
    await flushMicrotasks();
    await act(async () => {
      button('Retry')!.click();
    });
    await flushMicrotasks();
    expect(container.textContent).toContain('Input is no longer available on this computer');
    expect(button('Retry')!.disabled).toBe(false);
  });

  it('keeps the row but disables its actions while the computer is offline', async () => {
    renderView({
      onMutateUnsentInput: vi.fn(async () => undefined),
      thread: makeThread({ running: false, executorOnline: false }),
    });
    await flushMicrotasks();
    expect(container.querySelector('[data-unsent-client-id="u-1"]')?.textContent).toContain('Not sent');
    expect(button('Retry')!.disabled).toBe(true);
    expect(button('Delete')!.disabled).toBe(true);
  });

  it('drops the row once history or the queue has the input', async () => {
    renderView({
      onMutateUnsentInput: vi.fn(async () => undefined),
      messages: [...HISTORY, { id: 'm-5', clientId: 'u-1', role: 'user', content: 'lost follow-up', createdAt: T0 + 4_000 }],
    });
    await flushMicrotasks();
    expect(container.querySelector('[data-unsent-client-id]')).toBeNull();

    renderView({
      onMutateUnsentInput: vi.fn(async () => undefined),
      inputProjection: projection({ pendingQueue: [{ clientId: 'u-1', text: 'lost follow-up' }] }),
    });
    await flushMicrotasks();
    expect(container.querySelector('[data-unsent-client-id]')).toBeNull();
  });

  it('shows the row without actions when the view cannot act on it', async () => {
    renderView({});
    await flushMicrotasks();
    expect(container.querySelector('[data-unsent-client-id="u-1"]')?.textContent).toContain('Not sent');
    expect(button('Retry')).toBeNull();
  });

  it('shows the row in a task with no loaded history', async () => {
    renderView({ onMutateUnsentInput: vi.fn(async () => undefined), messages: [] });
    await flushMicrotasks();
    expect(timelineOrder()).toEqual(['u-1']);
  });

  it('replaces the local first message of a new task with the unsent row', async () => {
    const optimisticMessage: RawMessage = {
      clientId: 'u-1',
      role: 'user',
      content: 'lost follow-up',
      createdAt: T0 + 2_000,
    };
    renderView({
      onMutateUnsentInput: vi.fn(async () => undefined),
      messages: [optimisticMessage],
      pendingCreation: {
        threadId: 'dev-1::s-1',
        executorId: 'dev-1',
        sessionId: 's-1',
        clientId: 'u-1',
        payload: { executorId: 'dev-1', prompt: 'lost follow-up' },
        optimisticThread: makeThread(),
        optimisticMessage,
        status: 'sending',
        sessionCreated: true,
        uncertainTimeout: true,
        error: null,
        createdAt: T0,
      } as PendingThreadCreation,
    });
    await flushMicrotasks();
    expect(timelineOrder()).toEqual(['u-1']);
    expect(button('Retry')).not.toBeNull();
  });

  it('retires a stale edit withdrawal once the computer keeps the input as unsent', async () => {
    const storageKey = 'nara_pending_queue_withdrawals_v1:user-1';
    sessionStorage.setItem(
      storageKey,
      JSON.stringify([
        {
          withdrawalId: 'w-1',
          threadId: 'dev-1::s-1',
          executorId: 'dev-1',
          clientId: 'u-1',
          text: 'lost follow-up',
          attachments: [],
          freshlyUploaded: [],
          scope: 'user-1',
          createdAt: T0,
        },
      ]),
    );
    const onGetQueuedInputReceipt = vi.fn(async () => ({ state: 'removed' as const, inputProjection: null }));
    renderView({ onMutateUnsentInput: vi.fn(async () => undefined), onGetQueuedInputReceipt });
    await flushMicrotasks();
    expect(onGetQueuedInputReceipt).not.toHaveBeenCalled();
    expect(sessionStorage.getItem(storageKey)).toBeNull();

    renderView({
      onMutateUnsentInput: vi.fn(async () => undefined),
      onGetQueuedInputReceipt,
      inputProjection: projection({ unsentInputs: [] }),
    });
    await flushMicrotasks();
    expect(onGetQueuedInputReceipt).not.toHaveBeenCalled();
    expect(threadDraftSync.getDraft('user-1', 'dev-1::s-1').text).toBe('');
  });

  it('does not restore a withdrawal whose receipt lands after the input became unsent', async () => {
    const storageKey = 'nara_pending_queue_withdrawals_v1:user-1';
    sessionStorage.setItem(
      storageKey,
      JSON.stringify([
        {
          withdrawalId: 'w-2',
          threadId: 'dev-1::s-1',
          executorId: 'dev-1',
          clientId: 'u-1',
          text: 'lost follow-up',
          attachments: [],
          freshlyUploaded: [],
          scope: 'user-1',
          createdAt: T0,
        },
      ]),
    );
    let resolveReceipt!: (value: { state: 'removed'; inputProjection: null }) => void;
    const onGetQueuedInputReceipt = vi.fn(
      () =>
        new Promise<{ state: 'removed'; inputProjection: null }>((resolve) => {
          resolveReceipt = resolve;
        }),
    );
    renderView({
      onMutateUnsentInput: vi.fn(async () => undefined),
      onGetQueuedInputReceipt,
      inputProjection: projection({ unsentInputs: [] }),
    });
    await flushMicrotasks();
    expect(onGetQueuedInputReceipt).toHaveBeenCalledTimes(1);

    renderView({ onMutateUnsentInput: vi.fn(async () => undefined), onGetQueuedInputReceipt });
    await flushMicrotasks();
    expect(sessionStorage.getItem(storageKey)).toBeNull();
    await act(async () => {
      resolveReceipt({ state: 'removed', inputProjection: null });
    });
    await flushMicrotasks();
    expect(threadDraftSync.getDraft('user-1', 'dev-1::s-1').text).toBe('');
  });

  it('keeps a remounted view from restoring a withdrawal another view retired', async () => {
    const storageKey = 'nara_pending_queue_withdrawals_v1:user-1';
    sessionStorage.setItem(
      storageKey,
      JSON.stringify([
        {
          withdrawalId: 'w-3',
          threadId: 'dev-1::s-1',
          executorId: 'dev-1',
          clientId: 'u-1',
          text: 'lost follow-up',
          attachments: [],
          freshlyUploaded: [],
          scope: 'user-1',
          createdAt: T0,
        },
      ]),
    );
    let resolveReceipt!: (value: { state: 'removed'; inputProjection: null }) => void;
    const onGetQueuedInputReceipt = vi.fn(
      () =>
        new Promise<{ state: 'removed'; inputProjection: null }>((resolve) => {
          resolveReceipt = resolve;
        }),
    );
    renderView({
      onMutateUnsentInput: vi.fn(async () => undefined),
      onGetQueuedInputReceipt,
      inputProjection: projection({ unsentInputs: [] }),
    });
    await flushMicrotasks();
    expect(onGetQueuedInputReceipt).toHaveBeenCalledTimes(1);
    act(() => {
      root.unmount();
    });
    root = createRoot(container);

    renderView({ onMutateUnsentInput: vi.fn(async () => undefined), onGetQueuedInputReceipt });
    await flushMicrotasks();
    expect(sessionStorage.getItem(storageKey)).toBeNull();
    await act(async () => {
      resolveReceipt({ state: 'removed', inputProjection: null });
    });
    await flushMicrotasks();
    expect(threadDraftSync.getDraft('user-1', 'dev-1::s-1').text).toBe('');
  });

  async function timeOutSend(
    text: string,
    onMutateUnsentInput: ReturnType<typeof vi.fn>,
    retainedText = text,
  ) {
    threadDraftSync.updateDraft('user-1', 'dev-1::s-1', { text, attachments: [], stashedDrafts: [] }, { immediatePersist: true });
    const onSend = vi.fn(async (..._args: unknown[]) => {
      throw Object.assign(new Error('RPC timed out'), { code: 'RPC_TIMEOUT', uncertainDelivery: true });
    });
    renderView({ onMutateUnsentInput, onSend, inputProjection: projection({ unsentInputs: [] }) });
    await flushMicrotasks();
    await act(async () => {
      container.querySelector<HTMLButtonElement>('.nara-send-circle')!.click();
    });
    await flushMicrotasks();
    expect(container.textContent).toContain('RPC timed out');
    const clientId = (onSend.mock.calls[0]![3] as { clientId: string }).clientId;
    onSend.mockImplementation(async () => undefined);
    renderView({
      onMutateUnsentInput,
      onSend,
      inputProjection: projection({
        unsentInputs: [{ generation: 'gen-t', receivedAt: T0 + 5_000, item: { clientId, text: retainedText } }],
      }),
    });
    await flushMicrotasks();
    return { onSend, clientId };
  }

  it('sends a timed-out prompt as a new message once the computer keeps the first try as unsent', async () => {
    const onMutateUnsentInput = vi.fn(async () => undefined);
    const { onSend, clientId } = await timeOutSend('timed out prompt', onMutateUnsentInput);
    expect(container.querySelector(`[data-unsent-client-id="${clientId}"]`)).not.toBeNull();
    await act(async () => {
      container.querySelector<HTMLButtonElement>('.nara-send-circle')!.click();
    });
    await flushMicrotasks();
    expect(onMutateUnsentInput).not.toHaveBeenCalled();
    expect(onSend).toHaveBeenCalledTimes(2);
    expect(onSend.mock.calls[1]![0]).toBe('timed out prompt');
    expect((onSend.mock.calls[1]![3] as { clientId: string }).clientId).not.toBe(clientId);
  });

  it('keeps a slow action on one task busy while another task acts', async () => {
    const releases: Array<() => void> = [];
    const onMutateUnsentInput = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          releases.push(resolve);
        }),
    );
    const threadB = makeThread({ id: 'dev-1::s-2', sessionId: 's-2', running: false });
    const projectionB = projection({
      unsentInputs: [{ generation: 'gen-b', receivedAt: T0 + 2_000, item: { clientId: 'u-b', text: 'other task' } }],
    });
    renderView({ onMutateUnsentInput });
    await flushMicrotasks();
    await act(async () => {
      button('Retry')!.click();
    });
    renderView({ onMutateUnsentInput, thread: threadB, inputProjection: projectionB });
    await flushMicrotasks();
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-unsent-client-id="u-b"] button[aria-label="Delete"]')!.click();
    });
    await act(async () => {
      releases[1]!();
    });
    await flushMicrotasks();
    renderView({ onMutateUnsentInput });
    await flushMicrotasks();
    expect(button('Retry')!.disabled).toBe(true);
    expect(onMutateUnsentInput).toHaveBeenCalledTimes(2);
    await act(async () => {
      releases[0]!();
    });
    await flushMicrotasks();
    expect(button('Retry')!.disabled).toBe(false);
  });

  it('retires a send id the computer kept as unsent while the send was still waiting', async () => {
    threadDraftSync.updateDraft('user-1', 'dev-1::s-1', { text: 'slow prompt', attachments: [], stashedDrafts: [] }, { immediatePersist: true });
    let rejectSend!: (err: unknown) => void;
    const onSend = vi.fn(
      (..._args: unknown[]) =>
        new Promise<void>((_resolve, reject) => {
          rejectSend = reject;
        }),
    );
    const onMutateUnsentInput = vi.fn(async () => undefined);
    renderView({ onMutateUnsentInput, onSend, inputProjection: projection({ unsentInputs: [] }) });
    await flushMicrotasks();
    await act(async () => {
      container.querySelector<HTMLButtonElement>('.nara-send-circle')!.click();
    });
    const clientId = (onSend.mock.calls[0]![3] as { clientId: string }).clientId;
    renderView({
      onMutateUnsentInput,
      onSend,
      inputProjection: projection({
        unsentInputs: [{ generation: 'gen-s', receivedAt: T0 + 5_000, item: { clientId, text: 'slow prompt' } }],
      }),
    });
    await flushMicrotasks();
    renderView({ onMutateUnsentInput, onSend, inputProjection: projection({ unsentInputs: [] }) });
    await flushMicrotasks();
    await act(async () => {
      rejectSend(Object.assign(new Error('RPC timed out'), { code: 'RPC_TIMEOUT', uncertainDelivery: true }));
    });
    await flushMicrotasks();
    onSend.mockImplementation(async () => undefined);
    await act(async () => {
      container.querySelector<HTMLButtonElement>('.nara-send-circle')!.click();
    });
    await flushMicrotasks();
    expect(onSend).toHaveBeenCalledTimes(2);
    expect((onSend.mock.calls[1]![3] as { clientId: string }).clientId).not.toBe(clientId);
  });

  it('trusts a later edit withdrawal of an input that was unsent before being retried', async () => {
    renderView({ onMutateUnsentInput: vi.fn(async () => undefined) });
    await flushMicrotasks();
    const storageKey = 'nara_pending_queue_withdrawals_v1:user-1';
    sessionStorage.setItem(
      storageKey,
      JSON.stringify([
        {
          withdrawalId: 'w-later',
          threadId: 'dev-1::s-1',
          executorId: 'dev-1',
          clientId: 'u-1',
          text: 'edited after retry',
          attachments: [],
          freshlyUploaded: [],
          scope: 'user-1',
          createdAt: Date.now() + 60_000,
        },
      ]),
    );
    const onGetQueuedInputReceipt = vi.fn(async () => ({ state: 'removed' as const, inputProjection: null }));
    renderView({
      onMutateUnsentInput: vi.fn(async () => undefined),
      onGetQueuedInputReceipt,
      inputProjection: projection({ unsentInputs: [], pendingQueue: [{ clientId: 'u-1', text: 'lost follow-up' }] }),
    });
    await flushMicrotasks();
    renderView({
      onMutateUnsentInput: vi.fn(async () => undefined),
      onGetQueuedInputReceipt,
      inputProjection: projection({ unsentInputs: [] }),
    });
    await flushMicrotasks();
    expect(onGetQueuedInputReceipt).toHaveBeenCalled();
    expect(threadDraftSync.getDraft('user-1', 'dev-1::s-1').text).toBe('edited after retry');
  });

  it('does not report a lost reply once the computer has applied the retry', async () => {
    let rejectRetry!: (err: unknown) => void;
    const onMutateUnsentInput = vi.fn(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectRetry = reject;
        }),
    );
    renderView({ onMutateUnsentInput });
    await flushMicrotasks();
    await act(async () => {
      button('Retry')!.click();
    });
    renderView({
      onMutateUnsentInput,
      inputProjection: projection({ unsentInputs: [], pendingQueue: [{ clientId: 'u-1', text: 'lost follow-up' }] }),
    });
    await flushMicrotasks();
    await act(async () => {
      rejectRetry(Object.assign(new Error('RPC timed out'), { code: 'RPC_TIMEOUT', uncertainDelivery: true }));
    });
    await flushMicrotasks();
    expect(container.textContent).not.toContain('RPC timed out');
  });

  it('clears a retry timeout once a later projection shows the retry went through', async () => {
    const onMutateUnsentInput = vi.fn(async () => {
      throw Object.assign(new Error('RPC timed out'), { code: 'RPC_TIMEOUT', uncertainDelivery: true });
    });
    renderView({ onMutateUnsentInput });
    await flushMicrotasks();
    await act(async () => {
      button('Retry')!.click();
    });
    await flushMicrotasks();
    expect(container.textContent).toContain('RPC timed out');
    renderView({
      onMutateUnsentInput,
      inputProjection: projection({ unsentInputs: [], pendingQueue: [{ clientId: 'u-1', text: 'lost follow-up' }] }),
    });
    await flushMicrotasks();
    expect(container.textContent).not.toContain('RPC timed out');
  });

  it('keeps the draft and drops the old send id when the computer kept a timed-out send as unsent', async () => {
    threadDraftSync.updateDraft('user-1', 'dev-1::s-1', { text: 'kept prompt', attachments: [], stashedDrafts: [] }, { immediatePersist: true });
    const onSend = vi.fn(async (..._args: unknown[]) => {
      throw Object.assign(new Error('Input kept as unsent'), { code: 'INPUT_RETAINED_UNSENT', uncertainDelivery: false });
    });
    renderView({ onMutateUnsentInput: vi.fn(async () => undefined), onSend, inputProjection: projection({ unsentInputs: [] }) });
    await flushMicrotasks();
    await act(async () => {
      container.querySelector<HTMLButtonElement>('.nara-send-circle')!.click();
    });
    await flushMicrotasks();
    expect(threadDraftSync.getDraft('user-1', 'dev-1::s-1').text).toBe('kept prompt');
    expect(container.textContent).toContain('Not sent');
    expect(container.textContent).not.toContain('Input kept as unsent');
    const firstId = (onSend.mock.calls[0]![3] as { clientId: string }).clientId;
    onSend.mockImplementation(async () => undefined);
    await act(async () => {
      container.querySelector<HTMLButtonElement>('.nara-send-circle')!.click();
    });
    await flushMicrotasks();
    expect((onSend.mock.calls[1]![3] as { clientId: string }).clientId).not.toBe(firstId);
  });

  it('still reports a retry timeout while the computer is saving the retry', async () => {
    let rejectRetry!: (err: unknown) => void;
    const onMutateUnsentInput = vi.fn(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectRetry = reject;
        }),
    );
    renderView({ onMutateUnsentInput });
    await flushMicrotasks();
    await act(async () => {
      button('Retry')!.click();
    });
    renderView({
      onMutateUnsentInput,
      inputProjection: projection({
        unsentInputs: [],
        pendingQueue: [{ clientId: 'u-1', text: 'lost follow-up' }],
        queueInteractionLocks: ['unsent-retry:gen-1'],
      }),
    });
    await flushMicrotasks();
    await act(async () => {
      rejectRetry(Object.assign(new Error('RPC timed out'), { code: 'RPC_TIMEOUT', uncertainDelivery: true }));
    });
    await flushMicrotasks();
    expect(container.textContent).toContain('RPC timed out');
  });

  it('keeps unsent actions locked while the computer is still saving a retry', async () => {
    const onMutateUnsentInput = vi.fn(() => new Promise<void>(() => undefined));
    const twoRows = projection({
      unsentInputs: [
        { generation: 'gen-1', receivedAt: T0 + 2_000, item: { clientId: 'u-1', text: 'lost follow-up' } },
        { generation: 'gen-x', receivedAt: T0 + 2_500, item: { clientId: 'u-2', text: 'second' } },
      ],
    });
    renderView({ onMutateUnsentInput, inputProjection: twoRows });
    await flushMicrotasks();
    await act(async () => {
      button('Retry')!.click();
    });
    renderView({
      onMutateUnsentInput,
      inputProjection: projection({
        unsentInputs: [{ generation: 'gen-x', receivedAt: T0 + 2_500, item: { clientId: 'u-2', text: 'second' } }],
        pendingQueue: [{ clientId: 'u-1', text: 'lost follow-up' }],
        queueInteractionLocks: ['unsent-retry:gen-1'],
      }),
    });
    await flushMicrotasks();
    expect(
      container.querySelector<HTMLButtonElement>('[data-unsent-client-id="u-2"] button[aria-label="Delete"]')!.disabled,
    ).toBe(true);
  });

  it('disables unsent actions while another tab is saving a retry', async () => {
    renderView({
      onMutateUnsentInput: vi.fn(async () => undefined),
      inputProjection: projection({ queueInteractionLocks: ['unsent-retry:gen-other'] }),
    });
    await flushMicrotasks();
    expect(button('Retry')!.disabled).toBe(true);
    expect(button('Delete')!.disabled).toBe(true);
  });

  it('keeps the send id when another tab already retried the kept input', async () => {
    threadDraftSync.updateDraft('user-1', 'dev-1::s-1', { text: 'slow prompt', attachments: [], stashedDrafts: [] }, { immediatePersist: true });
    let rejectSend!: (err: unknown) => void;
    const onSend = vi.fn(
      (..._args: unknown[]) =>
        new Promise<void>((_resolve, reject) => {
          rejectSend = reject;
        }),
    );
    const onMutateUnsentInput = vi.fn(async () => undefined);
    renderView({ onMutateUnsentInput, onSend, inputProjection: projection({ unsentInputs: [] }) });
    await flushMicrotasks();
    await act(async () => {
      container.querySelector<HTMLButtonElement>('.nara-send-circle')!.click();
    });
    const clientId = (onSend.mock.calls[0]![3] as { clientId: string }).clientId;
    renderView({
      onMutateUnsentInput,
      onSend,
      inputProjection: projection({
        unsentInputs: [{ generation: 'gen-s', receivedAt: T0 + 5_000, item: { clientId, text: 'slow prompt' } }],
      }),
    });
    await flushMicrotasks();
    renderView({
      onMutateUnsentInput,
      onSend,
      inputProjection: projection({ unsentInputs: [], pendingQueue: [{ clientId, text: 'slow prompt' }] }),
    });
    await flushMicrotasks();
    await act(async () => {
      rejectSend(Object.assign(new Error('RPC timed out'), { code: 'RPC_TIMEOUT', uncertainDelivery: true }));
    });
    await flushMicrotasks();
    onSend.mockImplementation(async () => undefined);
    await act(async () => {
      container.querySelector<HTMLButtonElement>('.nara-send-circle')!.click();
    });
    await flushMicrotasks();
    expect((onSend.mock.calls[1]![3] as { clientId: string }).clientId).toBe(clientId);
  });
});
