// @vitest-environment jsdom
// Basis: Editing a queued prompt in Nara web must immediately withdraw it from Desktop's queue and pre-fill the composer as a normal draft (never leaving it queued behind an edit lock where it could be dispatched mid-edit), while preserving latest queue revisions, managed attachments, and lost-reply recovery.
// Coverage gap: Existing Nara tests cover composerState and browserRuntime in isolation but never mount ThreadView to verify the end-to-end queued-item Edit -> lock/read -> pre-upload -> withdraw + prefill + draft stash + failed-fetch abort + lost-reply receipt recovery flow.
// Minimal failing input: Clicking Edit on a queued row in ThreadView previously left the row locked in Desktop's queue with .nara-editing-queue-bar, lost drafts on lost withdraw replies, or failed to reject non-OK attachment downloads before removing Desktop's copy.
// Tier: unit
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
import { threadDraftSync } from '../draftSync';
import { I18nProvider } from '../i18n';
import type { StreamingState, ThreadInputProjection, UnifiedThread } from '../types';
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
    title: 'Queue edit test',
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

describe('ThreadView queued prompt edit (withdraw + prefill)', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    installJsdomPolyfills();
    localStorage.clear();
    sessionStorage.clear();
    threadDraftSync.updateDraft(
      'user-1',
      'dev-1::s-1',
      { text: '', attachments: [], stashedDrafts: [] },
      { immediatePersist: true },
    );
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
    vi.spyOn(api, 'discardUploadedAttachment').mockResolvedValue(undefined);

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    if (root) {
      act(() => {
        root.unmount();
      });
    }
    container?.remove();
    vi.restoreAllMocks();
  });

  function renderView(opts: {
    inputProjection: ThreadInputProjection;
    onSend?: ReturnType<typeof vi.fn>;
    onWithdrawQueuedInput?: ReturnType<typeof vi.fn>;
    onGetQueuedInputReceipt?: ReturnType<typeof vi.fn>;
    onRemoveQueuedInput?: ReturnType<typeof vi.fn>;
    onSetQueuedInputEditLock?: ReturnType<typeof vi.fn>;
  }) {
    const thread = makeThread();
    const onSend = opts.onSend ?? vi.fn(async () => undefined);
    const onWithdrawQueuedInput =
      opts.onWithdrawQueuedInput ??
      vi.fn(async () => ({
        removed: true,
        inputProjection: {
          pendingQueue: [],
          queuePaused: false,
          turnInProgress: true,
          error: null,
          errorRetryText: null,
        },
      }));
    const onGetQueuedInputReceipt =
      opts.onGetQueuedInputReceipt ??
      vi.fn(async () => ({ state: 'unknown' as const, inputProjection: null }));
    const onRemoveQueuedInput = opts.onRemoveQueuedInput ?? vi.fn(async () => undefined);
    const onSetQueuedInputEditLock =
      opts.onSetQueuedInputEditLock ??
      vi.fn(async (_tid: string, cid: string, locked: boolean) => ({
        ...opts.inputProjection,
        queueEditLocks: locked ? [cid] : [],
      }));

    act(() => {
      root.render(
        <I18nProvider initialLocale="en">
          <ThreadView
            accountScope="user-1"
            featureTabs={[]}
            activeTabId="chat"
            activeThread={thread}
            messages={[]}
            streaming={EMPTY_STREAMING}
            pendingInteractions={[]}
            inputProjection={opts.inputProjection}
            inTurn={true}
            loadingMessages={false}
            shortcuts={{ sendMessage: '⌘↩', closeTab: '⌘W' }}
            onSelectTab={() => undefined}
            onCloseTab={() => undefined}
            onSend={onSend}
            onAbort={async () => undefined}
            onRemoveQueuedInput={onRemoveQueuedInput}
            onWithdrawQueuedInput={onWithdrawQueuedInput}
            onGetQueuedInputReceipt={onGetQueuedInputReceipt}
            onSetQueuedInputEditLock={onSetQueuedInputEditLock}
            onArchiveToggle={async () => undefined}
            onResolveInteraction={async () => undefined}
          />
        </I18nProvider>,
      );
    });
    return {
      onSend,
      onWithdrawQueuedInput,
      onGetQueuedInputReceipt,
      onRemoveQueuedInput,
      onSetQueuedInputEditLock,
    };
  }

  it('reads the authoritative latest revision, withdraws immediately, stashes existing draft, prefills without an edit bar, and sends with a fresh clientId', async () => {
    threadDraftSync.updateDraft(
      'user-1',
      'dev-1::s-1',
      { text: 'existing draft', attachments: [], stashedDrafts: [] },
      { immediatePersist: true },
    );

    const onSetQueuedInputEditLock = vi.fn(async () => ({
      pendingQueue: [{ clientId: 'q-old-1', text: 'queued follow-up v2' }],
      queuePaused: false,
      turnInProgress: true,
      queueEditLocks: ['q-old-1'],
      error: null,
      errorRetryText: null,
    }));

    const { onSend, onWithdrawQueuedInput } = renderView({
      inputProjection: {
        pendingQueue: [{ clientId: 'q-old-1', text: 'queued follow-up v1' }],
        queuePaused: false,
        turnInProgress: true,
        error: null,
        errorRetryText: null,
      },
      onSetQueuedInputEditLock,
    });
    await flushMicrotasks();

    const editBtn = container.querySelector<HTMLButtonElement>('button[title="Edit"]');
    expect(editBtn).not.toBeNull();

    await act(async () => {
      editBtn!.click();
      await Promise.resolve();
    });
    await flushMicrotasks();

    expect(onSetQueuedInputEditLock).toHaveBeenCalledTimes(1);
    expect(onSetQueuedInputEditLock).toHaveBeenCalledWith('dev-1::s-1', 'q-old-1', true);
    expect(onWithdrawQueuedInput).toHaveBeenCalledWith('dev-1::s-1', 'q-old-1', { hadEditLock: true });
    expect(container.querySelector('.nara-editing-queue-bar')).toBeNull();

    const synced = threadDraftSync.getDraft('user-1', 'dev-1::s-1');
    expect(synced.text).toBe('queued follow-up v2');
    expect(synced.stashedDrafts.map((d) => d.text)).toEqual(['existing draft']);
    expect(container.querySelector('.nara-stashed-draft-text')?.textContent).toBe('existing draft');

    const sendBtn = container.querySelector<HTMLButtonElement>('.nara-send-circle');
    expect(sendBtn).not.toBeNull();
    expect(sendBtn!.disabled).toBe(false);

    await act(async () => {
      sendBtn!.click();
      await Promise.resolve();
    });
    await flushMicrotasks();

    expect(onSend).toHaveBeenCalledTimes(1);
    const [sentText, sentMode, , sentOpts] = onSend.mock.calls[0]!;
    expect(sentText).toBe('queued follow-up v2');
    expect(sentMode).toBe('enqueue');
    expect(sentOpts?.clientId).toBeTruthy();
    expect(sentOpts?.clientId).not.toBe('q-old-1');

    // Sending restores the stashed draft automatically.
    expect(threadDraftSync.getDraft('user-1', 'dev-1::s-1').text).toBe('existing draft');
  });

  it('leaves composer untouched when withdraw reports the queued item already started executing', async () => {
    threadDraftSync.updateDraft(
      'user-1',
      'dev-1::s-1',
      { text: 'keep my draft', attachments: [], stashedDrafts: [] },
      { immediatePersist: true },
    );

    const onWithdrawQueuedInput = vi.fn(async () => ({
      removed: false,
      inputProjection: {
        pendingQueue: [],
        queuePaused: false,
        turnInProgress: true,
        error: null,
        errorRetryText: null,
      },
    }));

    renderView({
      inputProjection: {
        pendingQueue: [{ clientId: 'q-raced', text: 'already running' }],
        queuePaused: false,
        turnInProgress: true,
        error: null,
        errorRetryText: null,
      },
      onWithdrawQueuedInput,
    });
    await flushMicrotasks();

    const editBtn = container.querySelector<HTMLButtonElement>('button[title="Edit"]');
    await act(async () => {
      editBtn!.click();
      await Promise.resolve();
    });
    await flushMicrotasks();

    expect(onWithdrawQueuedInput).toHaveBeenCalledWith('dev-1::s-1', 'q-raced', { hadEditLock: true });
    expect(threadDraftSync.getDraft('user-1', 'dev-1::s-1').text).toBe('keep my draft');
    expect(container.querySelector('.nara-stashed-draft-row')).toBeNull();
  });

  it('pre-uploads Desktop-managed attachments before withdrawing so the synced draft immediately owns durable copies', async () => {
    const callOrder: string[] = [];
    const projectionWithManagedFile: ThreadInputProjection = {
      pendingQueue: [
        {
          clientId: 'q-img-1',
          text: 'check screenshot',
          filesCount: 1,
          files: [
            {
              name: 'shot.png',
              originalName: 'shot.png',
              path: '/Users/demo/Library/Application Support/Cindy/blobs/abc.png',
              url: 'cindy-media://sha256/abc.png',
              size: 12,
              category: 'image',
              mimeType: 'image/png',
              sha256: 'abc',
              pathOrigin: 'desktop-host',
            },
          ],
        },
      ],
      queuePaused: false,
      turnInProgress: true,
      error: null,
      errorRetryText: null,
    };

    const onSetQueuedInputEditLock = vi.fn(async (_tid: string, cid: string, locked: boolean) => {
      callOrder.push(`lock:${locked}`);
      return { ...projectionWithManagedFile, queueEditLocks: locked ? [cid] : [] };
    });
    const onWithdrawQueuedInput = vi.fn(async () => {
      callOrder.push('withdraw');
      return {
        removed: true,
        inputProjection: {
          pendingQueue: [],
          queuePaused: false,
          turnInProgress: true,
          error: null,
          errorRetryText: null,
        },
      };
    });
    vi.spyOn(api, 'fetchRemoteMedia').mockImplementation(async () => {
      callOrder.push('fetchMedia');
      return {
        url: 'data:image/png;base64,iVBORw0KGgo=',
        mimeType: 'image/png',
        size: 8,
      };
    });
    vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      status: 200,
      blob: async () => new Blob(['png-bytes'], { type: 'image/png' }),
    } as Response);
    const uploadSpy = vi.spyOn(api, 'uploadAttachment').mockImplementation(async (_dev, file) => {
      callOrder.push(`upload:${file.name}`);
      return {
        name: file.name,
        originalName: file.name,
        path: 'xdt-oss-attach://fresh-key',
        size: file.size,
        category: 'image',
        mimeType: 'image/png',
      };
    });

    renderView({
      inputProjection: projectionWithManagedFile,
      onSetQueuedInputEditLock,
      onWithdrawQueuedInput,
    });
    await flushMicrotasks();

    const editBtn = container.querySelector<HTMLButtonElement>('button[title="Edit"]');
    await act(async () => {
      editBtn!.click();
      await Promise.resolve();
    });
    await flushMicrotasks();

    // Upload completes BEFORE withdrawal so navigating away immediately after removal cannot lose the file.
    expect(callOrder).toEqual(['lock:true', 'fetchMedia', 'upload:shot.png', 'withdraw']);
    expect(uploadSpy).toHaveBeenCalledTimes(1);
    const synced = threadDraftSync.getDraft('user-1', 'dev-1::s-1');
    expect(synced.text).toBe('check screenshot');
    expect(synced.attachments.map((a) => a.path)).toEqual(['xdt-oss-attach://fresh-key']);
  });

  it('aborts withdrawal and releases edit lock when fetching a managed attachment returns HTTP error', async () => {
    const projectionWithManagedFile: ThreadInputProjection = {
      pendingQueue: [
        {
          clientId: 'q-img-403',
          text: 'keep me queued',
          filesCount: 1,
          files: [
            {
              name: 'secret.png',
              originalName: 'secret.png',
              path: '/Users/demo/Library/Application Support/Cindy/blobs/sec.png',
              url: 'cindy-media://sha256/sec.png',
              size: 12,
              category: 'image',
              mimeType: 'image/png',
              pathOrigin: 'desktop-host',
            },
          ],
        },
      ],
      queuePaused: false,
      turnInProgress: true,
      error: null,
      errorRetryText: null,
    };
    const onSetQueuedInputEditLock = vi.fn(async (_tid: string, cid: string, locked: boolean) => ({
      ...projectionWithManagedFile,
      queueEditLocks: locked ? [cid] : [],
    }));
    const onWithdrawQueuedInput = vi.fn();
    vi.spyOn(api, 'fetchRemoteMedia').mockResolvedValue({
      url: 'https://example.test/expired.png',
      mimeType: 'image/png',
      size: 12,
    });
    vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: false,
      status: 403,
      blob: async () => new Blob(['Forbidden']),
    } as Response);

    renderView({
      inputProjection: projectionWithManagedFile,
      onSetQueuedInputEditLock,
      onWithdrawQueuedInput,
    });
    await flushMicrotasks();

    const editBtn = container.querySelector<HTMLButtonElement>('button[title="Edit"]');
    await act(async () => {
      editBtn!.click();
      await Promise.resolve();
    });
    await flushMicrotasks();

    expect(onWithdrawQueuedInput).not.toHaveBeenCalled();
    expect(onSetQueuedInputEditLock).toHaveBeenCalledWith('dev-1::s-1', 'q-img-403', false);
    expect(threadDraftSync.getDraft('user-1', 'dev-1::s-1').text).toBe('');
  });

  it('recovers the prompt via delivery receipt when the withdraw reply times out after Desktop removed it', async () => {
    const onWithdrawQueuedInput = vi.fn(async () => {
      throw Object.assign(new Error('RPC timed out'), { code: 'RPC_TIMEOUT', uncertainDelivery: true });
    });
    const onGetQueuedInputReceipt = vi.fn(async () => ({
      state: 'removed' as const,
      inputProjection: {
        pendingQueue: [],
        queuePaused: false,
        turnInProgress: true,
        error: null,
        errorRetryText: null,
      },
    }));

    renderView({
      inputProjection: {
        pendingQueue: [{ clientId: 'q-lost-reply', text: 'do not lose this prompt' }],
        queuePaused: false,
        turnInProgress: true,
        error: null,
        errorRetryText: null,
      },
      onWithdrawQueuedInput,
      onGetQueuedInputReceipt,
    });
    await flushMicrotasks();

    const editBtn = container.querySelector<HTMLButtonElement>('button[title="Edit"]');
    await act(async () => {
      editBtn!.click();
      await Promise.resolve();
    });
    await flushMicrotasks();

    expect(onGetQueuedInputReceipt).toHaveBeenCalledWith('dev-1::s-1', 'q-lost-reply', {
      hadEditLock: true,
      sinceTimestamp: expect.any(Number),
    });
    expect(threadDraftSync.getDraft('user-1', 'dev-1::s-1').text).toBe('do not lose this prompt');
  });

  it('merges concurrent receipt recoveries including attachment-only prompts without overwriting earlier recovered prompts', async () => {
    const recoveredFile = {
      name: 'diagram.png',
      originalName: 'diagram.png',
      path: 'xdt-oss-attach://recovered-key',
      size: 128,
      category: 'image' as const,
      mimeType: 'image/png',
    };
    sessionStorage.setItem(
      'nara_pending_queue_withdrawals_v1:user-1',
      JSON.stringify([
        {
          threadId: 'dev-1::s-1',
          executorId: 'dev-1',
          clientId: 'q-rec-1',
          text: '',
          attachments: [recoveredFile],
          freshlyUploaded: [recoveredFile],
          hadEditLock: true,
          scope: 'user-1',
          createdAt: 1000,
        },
        {
          threadId: 'dev-1::s-1',
          executorId: 'dev-1',
          clientId: 'q-rec-2',
          text: 'second recovered prompt',
          attachments: [],
          freshlyUploaded: [],
          hadEditLock: true,
          scope: 'user-1',
          createdAt: 2000,
        },
      ]),
    );

    const onGetQueuedInputReceipt = vi.fn(async () => ({
      state: 'removed' as const,
      inputProjection: {
        pendingQueue: [],
        queuePaused: false,
        turnInProgress: true,
        error: null,
        errorRetryText: null,
      },
    }));

    renderView({
      inputProjection: {
        pendingQueue: [],
        queuePaused: false,
        turnInProgress: true,
        error: null,
        errorRetryText: null,
      },
      onGetQueuedInputReceipt,
    });
    await flushMicrotasks();

    const synced = threadDraftSync.getDraft('user-1', 'dev-1::s-1');
    expect(synced.text).toBe('');
    expect(synced.attachments.map((a) => a.path)).toEqual(['xdt-oss-attach://recovered-key']);
    expect(synced.stashedDrafts.map((d) => d.text)).toEqual(['second recovered prompt']);
  });
});
