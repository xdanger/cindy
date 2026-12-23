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
import { listOutbox, putOutboxEntry } from '../outbox';
import { I18nProvider } from '../i18n';
import { resumeOutbox } from '../outboxRunner';
import { SEND_RECEIPT_DELAY_MS } from '../pendingSends';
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
  active: false,
};

let scopeSeq = 0;
let SCOPE = 'user-optimistic-send';
const THREAD_A = 'dev-1::s-1';
const THREAD_B = 'dev-1::s-2';

function makeThread(overrides: Partial<UnifiedThread> = {}): UnifiedThread {
  return {
    id: THREAD_A,
    sessionId: 's-1',
    executorId: 'dev-1',
    executorName: 'Mac Studio',
    executorOnline: true,
    title: 'Optimistic send test',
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
    ...overrides,
  };
}

const T0 = 1_700_000_000_000;

const HISTORY: RawMessage[] = [
  { id: 'm-1', clientId: 'm-1', role: 'user', content: 'first turn', createdAt: T0 + 1_000 },
  { id: 'm-2', role: 'assistant', content: 'first reply', createdAt: T0 + 1_100 },
];

function projection(overrides: Partial<ThreadInputProjection> = {}): ThreadInputProjection {
  return {
    pendingQueue: [],
    queuePaused: false,
    turnInProgress: false,
    error: null,
    errorRetryText: null,
    unsentInputs: [],
    ...overrides,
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

async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
  });
}

describe('ThreadView optimistic send', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    installJsdomPolyfills();
    SCOPE = `user-optimistic-send-${(scopeSeq += 1)}`;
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
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function renderView(opts: {
    onSend: (...args: unknown[]) => Promise<void>;
    messages?: RawMessage[];
    inputProjection?: ThreadInputProjection;
    thread?: UnifiedThread;
    inTurn?: boolean;
    accountScope?: string;
    receipt?: typeof api.getQueuedInputReceipt;
  }) {
    act(() => {
      root.render(
        <I18nProvider initialLocale="en">
          <ThreadView
            accountScope={opts.accountScope ?? SCOPE}
            featureTabs={[]}
            activeTabId="chat"
            activeThread={opts.thread ?? makeThread()}
            messages={opts.messages ?? HISTORY}
            streaming={EMPTY_STREAMING}
            pendingInteractions={[]}
            inputProjection={opts.inputProjection ?? projection()}
            inTurn={opts.inTurn ?? false}
            loadingMessages={false}
            shortcuts={{ sendMessage: '⌘↩', closeTab: '⌘W' }}
            onSelectTab={() => undefined}
            onCloseTab={() => undefined}
            onSend={opts.onSend}
            onGetQueuedInputReceipt={opts.receipt}
            onAbort={async () => undefined}
            onRemoveQueuedInput={async () => undefined}
            pendingCreation={null}
            onArchiveToggle={async () => undefined}
            onResolveInteraction={async () => undefined}
            modelSwitchIntent={null}
          />
        </I18nProvider>,
      );
    });
  }

  const seedDraft = (text: string, threadId = THREAD_A) =>
    threadDraftSync.updateDraft(SCOPE, threadId, { text, attachments: [], stashedDrafts: [] }, { immediatePersist: true });
  const editor = () =>
    container.querySelector('.ProseMirror') as (HTMLElement & { editor?: { getText: () => string; commands: { insertContent: (v: string) => void } } }) | null;
  const pendingRow = () => container.querySelector<HTMLElement>('.nara-pending-send-row');
  const clickSend = async () => {
    await act(async () => {
      container.querySelector<HTMLButtonElement>('.nara-send-circle')!.click();
    });
  };
  const failedRows = () =>
    [...container.querySelectorAll<HTMLElement>('.nara-unsent-row:not(.nara-pending-send-row)')].map(
      (row) => row.querySelector('.nara-msg-user-bubble')!.textContent,
    );
  const menuItem = (label: string) =>
    [...document.querySelectorAll<HTMLButtonElement>('.nara-outbox-menu [role="menuitem"]')].find(
      (item) => item.textContent === label,
    );
  const openMenu = async (index = 0) => {
    await act(async () => {
      container.querySelectorAll<HTMLButtonElement>('.nara-outbox-marker.is-failed')[index]!.click();
    });
  };
  const choose = async (label: string, index = 0) => {
    await openMenu(index);
    await act(async () => {
      menuItem(label)!.click();
    });
    await flushMicrotasks();
  };
  const waitingMarkers = () => [
    ...container.querySelectorAll<HTMLButtonElement>('.nara-outbox-marker.is-waiting'),
  ];
  const pendingTexts = () =>
    [...container.querySelectorAll('.nara-pending-send-row .nara-msg-user-bubble')].map(
      (bubble) => bubble.textContent,
    );
  const typeText = async (text: string) => {
    act(() => void editor()!.editor!.commands.insertContent(text));
    await flushMicrotasks();
  };
  const sentIds = (onSend: { mock: { calls: unknown[][] } }) =>
    onSend.mock.calls.map((call) => (call[3] as { clientId: string }).clientId);
  const occurrences = (text: string) => container.textContent!.split(text).length - 1;

  it('clears the composer and shows the message as pending before the computer replies', async () => {
    seedDraft('hello there');
    const send = deferred();
    const onSend = vi.fn(() => send.promise);
    renderView({ onSend });
    await flushMicrotasks();
    await clickSend();
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(threadDraftSync.getDraft(SCOPE, THREAD_A).text).toBe('');
    expect(editor()!.editor!.getText()).toBe('');
    expect(editor()!.getAttribute('contenteditable')).toBe('true');
    expect(listOutbox(SCOPE, THREAD_A)).toMatchObject([{ text: 'hello there', uncertain: true }]);
    expect(pendingRow()!.textContent).toContain('hello there');
    expect(pendingRow()!.getAttribute('aria-busy')).toBe('true');
    await act(async () => {
      send.resolve();
    });
    await flushMicrotasks();
    expect(pendingRow()!.classList.contains('is-acked')).toBe(true);
    expect(pendingRow()!.hasAttribute('aria-busy')).toBe(false);
    expect(threadDraftSync.getDraft(SCOPE, THREAD_A).text).toBe('');
    expect(editor()!.getAttribute('contenteditable')).toBe('true');
  });

  it('hands the bubble to the history row without showing it twice', async () => {
    seedDraft('hello there');
    const onSend = vi.fn(async () => undefined);
    renderView({ onSend });
    await flushMicrotasks();
    await clickSend();
    await flushMicrotasks();
    const clientId = (onSend.mock.calls[0]![3] as { clientId: string }).clientId;
    expect(occurrences('hello there')).toBe(1);
    renderView({
      onSend,
      messages: [...HISTORY, { id: 'm-3', clientId, role: 'user', content: 'hello there', createdAt: T0 + 2_000 }],
    });
    await flushMicrotasks();
    expect(pendingRow()).toBeNull();
    expect(container.querySelector(`[data-message-client-id="${clientId}"]`)).not.toBeNull();
    expect(occurrences('hello there')).toBe(1);
  });

  it('keeps the history copy when the computer echoes the message before it acknowledges', async () => {
    seedDraft('echo first');
    const send = deferred();
    const onSend = vi.fn(() => send.promise);
    renderView({ onSend });
    await flushMicrotasks();
    await clickSend();
    const clientId = (onSend.mock.calls[0]![3] as { clientId: string }).clientId;
    const echoed = [...HISTORY, { id: 'm-3', clientId, role: 'user', content: 'echo first', createdAt: T0 + 2_000 }];
    renderView({ onSend, messages: echoed });
    await flushMicrotasks();
    expect(pendingRow()).toBeNull();
    expect(occurrences('echo first')).toBe(1);
    await act(async () => {
      send.reject(Object.assign(new Error('RPC timed out'), { code: 'RPC_TIMEOUT', uncertainDelivery: true }));
    });
    await flushMicrotasks();
    expect(threadDraftSync.getDraft(SCOPE, THREAD_A).text).toBe('');
    expect(editor()!.editor!.getText()).toBe('');
    expect(container.textContent).not.toContain('RPC timed out');
    expect(occurrences('echo first')).toBe(1);
  });

  it('leaves a failed message in the stream and resends it under the same id', async () => {
    seedDraft('try again');
    const onSend = vi.fn(async (..._args: unknown[]) => {
      throw new Error('Device busy');
    });
    renderView({ onSend });
    await flushMicrotasks();
    await clickSend();
    await flushMicrotasks();
    expect(pendingRow()).toBeNull();
    expect(failedRows()).toEqual(['try again']);
    expect(threadDraftSync.getDraft(SCOPE, THREAD_A).text).toBe('');
    expect(editor()!.editor!.getText()).toBe('');
    expect(container.textContent).not.toContain('Device busy');
    await openMenu();
    expect(document.querySelector('.nara-outbox-menu')!.textContent).toBe('Device busyResendEditDelete');
    await openMenu();
    const retry = deferred();
    onSend.mockImplementation(() => retry.promise as Promise<never>);
    await choose('Resend');
    expect(failedRows()).toEqual([]);
    expect(pendingRow()!.textContent).toContain('try again');
    await act(async () => {
      retry.resolve();
    });
    await flushMicrotasks();
    expect(pendingRow()!.classList.contains('is-acked')).toBe(true);
    expect(failedRows()).toEqual([]);
    expect(new Set(sentIds(onSend)).size).toBe(1);
    expect(listOutbox(SCOPE, THREAD_A)).toEqual([]);
  });

  it('keeps several failures in order and moves a resend that fails again to the end', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: T0 + 10_000 });
    const onSend = vi.fn(async (..._args: unknown[]) => {
      throw new Error('Device busy');
    });
    renderView({ onSend });
    for (const text of ['one', 'two', 'three']) {
      await typeText(text);
      await clickSend();
      await flushMicrotasks();
      vi.setSystemTime(Date.now() + 1_000);
    }
    expect(failedRows()).toEqual(['one', 'two', 'three']);
    await choose('Resend');
    expect(failedRows()).toEqual(['two', 'three', 'one']);
    await choose('Delete', 1);
    expect(failedRows()).toEqual(['two', 'one']);
    expect(onSend).toHaveBeenCalledTimes(4);
  });

  it('moves a failed message into the composer and sets the current draft aside', async () => {
    seedDraft('first try');
    const onSend = vi.fn(async (..._args: unknown[]) => {
      throw new Error('Device busy');
    });
    renderView({ onSend });
    await flushMicrotasks();
    await clickSend();
    await flushMicrotasks();
    await typeText('newer words');
    await choose('Edit');
    expect(failedRows()).toEqual([]);
    expect(editor()!.editor!.getText()).toBe('first try');
    const synced = threadDraftSync.getDraft(SCOPE, THREAD_A);
    expect(synced.text).toBe('first try');
    expect(synced.stashedDrafts.map((entry) => entry.text)).toEqual(['newer words']);
    onSend.mockImplementation(async () => undefined as never);
    await clickSend();
    await flushMicrotasks();
    expect(new Set(sentIds(onSend)).size).toBe(2);
    expect(editor()!.editor!.getText()).toBe('newer words');
  });

  it('keeps a failed message with its attachment after a reload and uploads nothing twice', async () => {
    const photo = {
      id: 'att-1', name: 'photo.png', originalName: 'photo.png', ext: 'png', mimeType: 'image/png',
      category: 'image' as const, path: '/uploads/photo.png', sha256: 'abc', size: 5,
    };
    const upload = vi.spyOn(api, 'uploadAttachment');
    const discard = vi.spyOn(api, 'discardUploadedAttachment').mockResolvedValue(undefined);
    putOutboxEntry(SCOPE, THREAD_A, {
      clientId: 'c-photo', state: 'failed', createdAt: T0 + 5_000, text: 'see photo', attachments: [photo],
      deviceId: 'dev-1', reason: 'Device busy',
    });
    const onSend = vi.fn(async (..._args: unknown[]) => {
      throw new Error('Device busy');
    });
    renderView({ onSend });
    await flushMicrotasks();
    expect(container.querySelector('.nara-unsent-row')!.textContent).toContain('see photo');
    await choose('Resend');
    expect(onSend.mock.calls[0]![2]).toEqual([expect.objectContaining({ path: '/uploads/photo.png' })]);
    expect(sentIds(onSend)).toEqual(['c-photo']);
    expect(upload).not.toHaveBeenCalled();
    expect(discard).not.toHaveBeenCalled();
    await choose('Delete');
    expect(container.querySelector('.nara-unsent-row')).toBeNull();
    expect(discard).toHaveBeenCalledTimes(1);
  });

  it('keeps the upload of an uncertain send when its attachment is removed while editing', async () => {
    const discard = vi.spyOn(api, 'discardUploadedAttachment').mockResolvedValue(undefined);
    const file = {
      id: 'att-2', name: 'notes.txt', originalName: 'notes.txt', ext: 'txt', mimeType: 'text/plain',
      category: 'text' as const, path: '/uploads/notes.txt', sha256: 'def', size: 5,
    };
    putOutboxEntry(SCOPE, THREAD_A, {
      clientId: 'c-notes', state: 'failed', createdAt: T0 + 5_000, text: 'see notes', attachments: [file],
      deviceId: 'dev-1', reason: '', uncertain: true,
    });
    renderView({ onSend: vi.fn(async () => undefined) });
    await flushMicrotasks();
    await choose('Edit');
    const remove = container.querySelector<HTMLButtonElement>('button[aria-label*="notes.txt"]:last-of-type')!;
    await act(async () => {
      remove.click();
    });
    await flushMicrotasks();
    expect(threadDraftSync.getDraft(SCOPE, THREAD_A).attachments).toEqual([]);
    expect(discard).not.toHaveBeenCalled();
  });

  it('keeps the bubble on its own task and shows its failure only there', async () => {
    seedDraft('for task a');
    seedDraft('', THREAD_B);
    const send = deferred();
    const onSend = vi.fn(() => send.promise);
    renderView({ onSend });
    await flushMicrotasks();
    await clickSend();
    const threadB = makeThread({ id: THREAD_B, sessionId: 's-2' });
    renderView({ onSend, thread: threadB, messages: [] });
    await flushMicrotasks();
    expect(pendingRow()).toBeNull();
    renderView({ onSend });
    await flushMicrotasks();
    expect(pendingRow()!.textContent).toContain('for task a');
    expect(editor()!.editor!.getText()).toBe('');
    renderView({ onSend, thread: threadB, messages: [] });
    await flushMicrotasks();
    await act(async () => {
      send.reject(new Error('Device busy'));
    });
    await flushMicrotasks();
    expect(failedRows()).toEqual([]);
    expect(threadDraftSync.getDraft(SCOPE, THREAD_B).text).toBe('');
    renderView({ onSend });
    await flushMicrotasks();
    expect(pendingRow()).toBeNull();
    expect(failedRows()).toEqual(['for task a']);
    expect(editor()!.editor!.getText()).toBe('');
  });

  it('leaves a newer draft from another window alone when the send fails', async () => {
    seedDraft('original ask');
    seedDraft('', THREAD_B);
    const send = deferred();
    const onSend = vi.fn(() => send.promise);
    renderView({ onSend });
    await flushMicrotasks();
    await clickSend();
    renderView({ onSend, thread: makeThread({ id: THREAD_B, sessionId: 's-2' }), messages: [] });
    await flushMicrotasks();
    threadDraftSync.updateDraft(SCOPE, THREAD_A, { text: 'written elsewhere' }, { immediatePersist: true });
    await act(async () => {
      send.reject(new Error('Device busy'));
    });
    await flushMicrotasks();
    const synced = threadDraftSync.getDraft(SCOPE, THREAD_A);
    expect(synced.text).toBe('written elsewhere');
    expect(synced.stashedDrafts).toEqual([]);
    renderView({ onSend });
    await flushMicrotasks();
    expect(failedRows()).toEqual(['original ask']);
    expect(editor()!.editor!.getText()).toBe('written elsewhere');
  });

  it('does not duplicate a failed send when only the stash changed meanwhile', async () => {
    threadDraftSync.updateDraft(
      SCOPE,
      THREAD_A,
      { text: 'same ask', attachments: [], stashedDrafts: [{ id: 'st-1', text: 'old idea', attachments: [], createdAt: T0 }] },
      { immediatePersist: true },
    );
    const send = deferred();
    const onSend = vi.fn(() => send.promise);
    renderView({ onSend });
    await flushMicrotasks();
    await clickSend();
    threadDraftSync.updateDraft(SCOPE, THREAD_A, { stashedDrafts: [] }, { immediatePersist: true });
    renderView({ onSend, thread: makeThread({ id: THREAD_B, sessionId: 's-2' }), messages: [] });
    await flushMicrotasks();
    renderView({ onSend });
    await flushMicrotasks();
    expect(editor()!.editor!.getText()).toBe('old idea');
    await act(async () => {
      send.reject(new Error('Device busy'));
    });
    await flushMicrotasks();
    const synced = threadDraftSync.getDraft(SCOPE, THREAD_A);
    expect(synced.text).toBe('old idea');
    expect(synced.stashedDrafts).toEqual([]);
    expect(failedRows()).toEqual(['same ask']);
    expect(editor()!.editor!.getText()).toBe('old idea');
  });

  it('settles a send history confirmed even if the reply is lost after switching tasks', async () => {
    seedDraft('confirmed ask');
    seedDraft('', THREAD_B);
    const send = deferred();
    const onSend = vi.fn(() => send.promise);
    renderView({ onSend });
    await flushMicrotasks();
    await clickSend();
    const clientId = (onSend.mock.calls[0]![3] as { clientId: string }).clientId;
    renderView({
      onSend,
      messages: [...HISTORY, { id: 'm-3', clientId, role: 'user', content: 'confirmed ask', createdAt: T0 + 2_000 }],
    });
    await flushMicrotasks();
    renderView({ onSend, thread: makeThread({ id: THREAD_B, sessionId: 's-2' }), messages: [] });
    await flushMicrotasks();
    await act(async () => {
      send.reject(Object.assign(new Error('RPC timed out'), { code: 'RPC_TIMEOUT', uncertainDelivery: true }));
    });
    await flushMicrotasks();
    expect(container.textContent).not.toContain('RPC timed out');
    expect(threadDraftSync.getDraft(SCOPE, THREAD_A).text).toBe('');
  });

  it('settles a send whose history arrived after its queue row, even after switching tasks', async () => {
    seedDraft('queued then saved');
    seedDraft('', THREAD_B);
    const send = deferred();
    const onSend = vi.fn(() => send.promise);
    renderView({ onSend });
    await flushMicrotasks();
    await clickSend();
    const clientId = (onSend.mock.calls[0]![3] as { clientId: string }).clientId;
    renderView({ onSend, inputProjection: projection({ pendingQueue: [{ clientId, text: 'queued then saved' }] }) });
    await flushMicrotasks();
    expect(pendingRow()?.textContent).toContain('queued then saved');
    expect(occurrences('queued then saved')).toBe(1);
    expect(container.querySelector('.nara-input-queue-item')).toBeNull();
    renderView({
      onSend,
      messages: [...HISTORY, { id: 'm-3', clientId, role: 'user', content: 'queued then saved', createdAt: T0 + 2_000 }],
    });
    await flushMicrotasks();
    renderView({ onSend, thread: makeThread({ id: THREAD_B, sessionId: 's-2' }), messages: [] });
    await flushMicrotasks();
    await act(async () => {
      send.reject(Object.assign(new Error('RPC timed out'), { code: 'RPC_TIMEOUT', uncertainDelivery: true }));
    });
    await flushMicrotasks();
    expect(threadDraftSync.getDraft(SCOPE, THREAD_A).text).toBe('');
  });

  it('does not carry a failed send into another account', async () => {
    seedDraft('account one prompt');
    const send = deferred();
    const onSend = vi.fn(() => send.promise);
    renderView({ onSend });
    await flushMicrotasks();
    await clickSend();
    renderView({ onSend, accountScope: 'another-account' });
    await flushMicrotasks();
    expect(pendingRow()).toBeNull();
    await act(async () => {
      send.reject(new Error('Device busy'));
    });
    await flushMicrotasks();
    expect(editor()!.editor!.getText()).toBe('');
    expect(threadDraftSync.getDraft('another-account', THREAD_A).text).toBe('');
    expect(listOutbox('another-account', THREAD_A)).toEqual([]);
    expect(listOutbox(SCOPE, THREAD_A)).toMatchObject([{ text: 'account one prompt', state: 'failed' }]);
  });

  it('keeps a message waiting when the computer goes offline mid-send and resends the same id once back', async () => {
    seedDraft('offline prompt');
    const send = deferred();
    const onSend = vi.fn(() => send.promise);
    renderView({ onSend });
    await flushMicrotasks();
    await clickSend();
    renderView({ onSend, thread: makeThread({ executorOnline: false }) });
    await flushMicrotasks();
    await act(async () => {
      send.reject(Object.assign(new Error('Device offline'), { code: 'RPC_TIMEOUT', uncertainDelivery: true }));
    });
    await flushMicrotasks();
    expect(failedRows()).toEqual([]);
    expect(pendingRow()!.textContent).toContain('offline prompt');
    expect(waitingMarkers()).toHaveLength(1);
    onSend.mockImplementation(async () => undefined);
    renderView({ onSend });
    act(() => resumeOutbox(SCOPE));
    await flushMicrotasks();
    expect(onSend).toHaveBeenCalledTimes(2);
    expect(new Set(sentIds(onSend)).size).toBe(1);
    expect(listOutbox(SCOPE, THREAD_A)).toEqual([]);
    expect(pendingRow()!.classList.contains('is-acked')).toBe(true);
  });

  it('takes several messages offline, survives a reload and sends them in order after reconnecting', async () => {
    const offline = makeThread({ executorOnline: false });
    const onSend = vi.fn(async (..._args: unknown[]) => undefined);
    renderView({ onSend, thread: offline });
    for (const text of ['one', 'two', 'three']) {
      expect(editor()!.getAttribute('contenteditable')).toBe('true');
      await typeText(text);
      await clickSend();
      expect(editor()!.editor!.getText()).toBe('');
    }
    expect(waitingMarkers()).toHaveLength(3);
    expect(onSend).not.toHaveBeenCalled();
    act(() => root.unmount());
    root = createRoot(container);
    renderView({ onSend, thread: offline });
    await flushMicrotasks();
    expect(pendingTexts()).toEqual(['one', 'two', 'three']);
    renderView({ onSend });
    await flushMicrotasks();
    await flushMicrotasks();
    expect(onSend.mock.calls.map((call) => call[0])).toEqual(['one', 'two', 'three']);
    expect(listOutbox(SCOPE, THREAD_A)).toEqual([]);
    expect(waitingMarkers()).toHaveLength(0);
  });

  it('withdraws a waiting message into the composer and never sends it', async () => {
    const offline = makeThread({ executorOnline: false });
    const onSend = vi.fn(async (..._args: unknown[]) => undefined);
    renderView({ onSend, thread: offline });
    for (const text of ['keep me', 'take me back', 'drop me']) {
      await typeText(text);
      await clickSend();
    }
    const chooseWaiting = async (index: number, label: string) => {
      await act(async () => waitingMarkers()[index]!.click());
      expect(document.querySelector('.nara-outbox-reason')!.textContent).toBe(
        'Sends when Mac Studio is back online',
      );
      await act(async () => menuItem(label)!.click());
      await flushMicrotasks();
    };
    await chooseWaiting(1, 'Withdraw');
    expect(editor()!.editor!.getText()).toBe('take me back');
    await chooseWaiting(1, 'Delete');
    expect(pendingTexts()).toEqual(['keep me']);
    renderView({ onSend });
    await flushMicrotasks();
    expect(onSend.mock.calls.map((call) => call[0])).toEqual(['keep me']);
  });

  it('shows a message sent during a turn in the queue, then hands it to the real queue row', async () => {
    seedDraft('queued follow-up');
    const send = deferred();
    const onSend = vi.fn(() => send.promise);
    renderView({ onSend, inTurn: true, inputProjection: projection({ turnInProgress: true }) });
    await flushMicrotasks();
    await clickSend();
    expect(onSend.mock.calls[0]![1]).toBe('enqueue');
    const clientId = (onSend.mock.calls[0]![3] as { clientId: string }).clientId;
    expect(pendingRow()).toBeNull();
    const trayPending = container.querySelector('.nara-input-queue-item.is-pending');
    expect(trayPending!.textContent).toContain('queued follow-up');
    renderView({
      onSend,
      inTurn: true,
      inputProjection: projection({ turnInProgress: true, pendingQueue: [{ clientId, text: 'queued follow-up' }] }),
    });
    await flushMicrotasks();
    expect(container.querySelector('.nara-input-queue-item.is-pending')).toBeNull();
    expect(occurrences('queued follow-up')).toBe(1);
  });

  it('does not resurrect a deleted queue item after the queue empties', async () => {
    seedDraft('discard queued');
    const onSend = vi.fn(async () => undefined);
    renderView({ onSend, inTurn: true, inputProjection: projection({ turnInProgress: true }) });
    await flushMicrotasks();
    await clickSend();
    const clientId = (onSend.mock.calls[0]![3] as { clientId: string }).clientId;
    renderView({
      onSend,
      inTurn: true,
      inputProjection: projection({ turnInProgress: true, pendingQueue: [{ clientId, text: 'discard queued' }] }),
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[aria-label="Delete queued message"]')!.click();
    });
    renderView({ onSend });
    expect(occurrences('discard queued')).toBe(0);
  });

  it('shows a message the computer kept as unsent once, in its Not sent row', async () => {
    seedDraft('kept back');
    const send = deferred();
    const onSend = vi.fn(() => send.promise);
    renderView({ onSend });
    await flushMicrotasks();
    await clickSend();
    const clientId = (onSend.mock.calls[0]![3] as { clientId: string }).clientId;
    const retained = projection({
      unsentInputs: [{ generation: 'gen-1', receivedAt: T0 + 2_000, item: { clientId, text: 'kept back' } }],
    });
    renderView({ onSend, inputProjection: retained });
    await flushMicrotasks();
    expect(pendingRow()).toBeNull();
    expect(container.querySelector(`[data-unsent-client-id="${clientId}"]`)).not.toBeNull();
    await act(async () => {
      send.reject(Object.assign(new Error('kept'), { code: 'INPUT_RETAINED_UNSENT', uncertainDelivery: false }));
    });
    await flushMicrotasks();
    expect(pendingRow()).toBeNull();
    expect(failedRows()).toEqual(['kept back']);
    expect(threadDraftSync.getDraft(SCOPE, THREAD_A).text).toBe('');
  });

  it('restores the next stashed draft once history confirms a send whose reply was lost', async () => {
    threadDraftSync.updateDraft(
      SCOPE,
      THREAD_A,
      {
        text: 'edited queue item',
        attachments: [],
        stashedDrafts: [{ id: 'st-1', text: 'older draft', attachments: [], createdAt: T0 }],
      },
      { immediatePersist: true },
    );
    const send = deferred();
    const onSend = vi.fn(() => send.promise);
    renderView({ onSend });
    await flushMicrotasks();
    await clickSend();
    const clientId = (onSend.mock.calls[0]![3] as { clientId: string }).clientId;
    renderView({
      onSend,
      messages: [...HISTORY, { id: 'm-3', clientId, role: 'user', content: 'edited queue item', createdAt: T0 + 2_000 }],
    });
    await flushMicrotasks();
    await act(async () => {
      send.reject(Object.assign(new Error('RPC timed out'), { code: 'RPC_TIMEOUT', uncertainDelivery: true }));
    });
    await flushMicrotasks();
    expect(editor()!.editor!.getText()).toBe('older draft');
    expect(threadDraftSync.getDraft(SCOPE, THREAD_A).stashedDrafts).toEqual([]);
  });

  it('recovers after a temporary receipt failure without resending', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    seedDraft('delayed echo');
    const onSend = vi.fn(async () => undefined);
    const receipt = vi.fn().mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ state: 'removed', inputProjection: null });
    renderView({ onSend, receipt });
    await flushMicrotasks();
    await clickSend();
    await act(async () => { await vi.advanceTimersByTimeAsync(SEND_RECEIPT_DELAY_MS); });
    expect(pendingRow()).not.toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(2 * SEND_RECEIPT_DELAY_MS); });
    expect(pendingRow()).toBeNull();
    expect(onSend).toHaveBeenCalledOnce();
  });

  it('rechecks after reconnecting without a new queue projection', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    seedDraft('offline for a while');
    const onSend = vi.fn(async () => undefined);
    const receipt = vi.fn().mockRejectedValue(new Error('offline'));
    renderView({ onSend, receipt });
    await flushMicrotasks();
    await clickSend();
    await act(async () => { await vi.advanceTimersByTimeAsync(8 * SEND_RECEIPT_DELAY_MS); });
    expect(receipt).toHaveBeenCalledTimes(3);
    expect(pendingRow()).not.toBeNull();
    receipt.mockResolvedValue({ state: 'removed', inputProjection: null });
    await act(async () => {
      window.dispatchEvent(new Event('online'));
      await vi.advanceTimersByTimeAsync(SEND_RECEIPT_DELAY_MS);
    });
    expect(receipt).toHaveBeenCalledTimes(4);
    expect(pendingRow()).toBeNull();
    expect(onSend).toHaveBeenCalledOnce();
  });

  it.each(['removed', 'accepted', 'pending', 'unknown'] as const)('checks the %s receipt before retiring an acknowledged bubble', async (state) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    seedDraft('never echoed');
    const onSend = vi.fn(async () => undefined);
    const receipt = vi.fn(async () => ({ state, inputProjection: null }));
    renderView({ onSend, receipt });
    await flushMicrotasks();
    await clickSend();
    await flushMicrotasks();
    const clientId = pendingRow()!.dataset.pendingClientId;
    await act(async () => {
      vi.advanceTimersByTime(SEND_RECEIPT_DELAY_MS + 15_000);
    });
    expect(receipt).toHaveBeenCalledExactlyOnceWith(THREAD_A, clientId);
    expect(Boolean(pendingRow())).toBe(state !== 'removed');
  });
});
