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

import { REMOTE_RESOURCE_CHANGED_CHANNEL } from '@cindy/device-link';
import { api, type NaraRuntimeEvent } from '../api';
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
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function renderView(opts: {
    activeThread?: UnifiedThread;
    inputProjection?: ThreadInputProjection;
    inTurn?: boolean;
    isMobile?: boolean;
    modelSwitchIntent?: import('../types').ThreadModelSwitchIntent | null;
    defaultPermissionMode?: 'ask' | 'acceptEdits' | 'auto' | 'bypassPermissions';
    onSetPermissionMode?: ReturnType<typeof vi.fn>;
    onSend?: ReturnType<typeof vi.fn>;
    onWithdrawQueuedInput?: ReturnType<typeof vi.fn>;
    onGetQueuedInputReceipt?: ReturnType<typeof vi.fn>;
    onRemoveQueuedInput?: ReturnType<typeof vi.fn>;
    onSetQueuedInputEditLock?: ReturnType<typeof vi.fn>;
    onSteerQueuedInput?: ReturnType<typeof vi.fn>;
    onResumeQueue?: ReturnType<typeof vi.fn>;
  }) {
    const thread = opts.activeThread ?? makeThread();
    const inputProjection = opts.inputProjection ?? {
      pendingQueue: [],
      queuePaused: false,
      turnInProgress: false,
      error: null,
      errorRetryText: null,
    };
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
        ...inputProjection,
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
            streaming={opts.inTurn === false ? { ...EMPTY_STREAMING, active: false } : EMPTY_STREAMING}
            pendingInteractions={[]}
            inputProjection={inputProjection}
            inTurn={opts.inTurn ?? true}
            isMobile={opts.isMobile}
            loadingMessages={false}
            shortcuts={{ sendMessage: '⌘↩', closeTab: '⌘W' }}
            defaultPermissionMode={opts.defaultPermissionMode}
            onSetPermissionMode={opts.onSetPermissionMode}
            onSelectTab={() => undefined}
            onCloseTab={() => undefined}
            onSend={onSend}
            onAbort={async () => undefined}
            onRemoveQueuedInput={onRemoveQueuedInput}
            onWithdrawQueuedInput={onWithdrawQueuedInput}
            onGetQueuedInputReceipt={onGetQueuedInputReceipt}
            onSetQueuedInputEditLock={onSetQueuedInputEditLock}
            onSteerQueuedInput={opts.onSteerQueuedInput}
            onResumeQueue={opts.onResumeQueue}
            onArchiveToggle={async () => undefined}
            onResolveInteraction={async () => undefined}
            modelSwitchIntent={opts.modelSwitchIntent ?? null}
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

    const editBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Edit"]');
    expect(editBtn).not.toBeNull();

    await act(async () => {
      editBtn!.click();
      await Promise.resolve();
    });
    await flushMicrotasks();

    expect(onSetQueuedInputEditLock).toHaveBeenCalledTimes(1);
    expect(onSetQueuedInputEditLock).toHaveBeenCalledWith('dev-1::s-1', 'q-old-1', true, {
      editLockId: expect.any(String),
    });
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

  it('surfaces an execution pause as a paused queue with resume and keeps rows editable but not steerable', async () => {
    const executionPaused: ThreadInputProjection = {
      pendingQueue: [{ clientId: 'q-held', text: 'held follow-up' }],
      queuePaused: false,
      turnInProgress: false,
      queueInteractionLocks: ['execution-pause'],
      error: null,
      errorRetryText: null,
    };
    const onResumeQueue = vi.fn(async () => undefined);
    const onSteerQueuedInput = vi.fn(async () => true);
    renderView({ inputProjection: executionPaused, inTurn: false, onResumeQueue, onSteerQueuedInput });
    await flushMicrotasks();

    expect(container.querySelector('.nara-input-queue-strip.is-paused')).not.toBeNull();
    expect(container.querySelector('.nara-input-queue-label')?.textContent).toBe('Queue paused');
    const resumeBtn = () => container.querySelector<HTMLButtonElement>('button[aria-label="Resume"]');
    const steerBtn = () => container.querySelector<HTMLButtonElement>('.nara-queue-action-btn.is-steer');
    const editBtn = () => container.querySelector<HTMLButtonElement>('button[aria-label="Edit"]');
    const removeBtn = () => container.querySelector<HTMLButtonElement>('button[aria-label="Delete queued message"]');
    expect(resumeBtn()?.disabled).toBe(false);
    expect(steerBtn()?.disabled).toBe(true);
    expect(steerBtn()?.title).toBe('Queue paused');
    expect(editBtn()?.disabled).toBe(false);
    expect(removeBtn()?.disabled).toBe(false);

    await act(async () => {
      resumeBtn()!.click();
      await Promise.resolve();
    });
    expect(onResumeQueue).toHaveBeenCalledTimes(1);

    renderView({
      inputProjection: { ...executionPaused, queueInteractionLocks: ['execution-pause', 'profile-coexistence'] },
      inTurn: false,
      onResumeQueue,
      onSteerQueuedInput,
    });
    await flushMicrotasks();

    expect(resumeBtn()?.disabled).toBe(true);
    expect(steerBtn()?.disabled).toBe(true);
    expect(editBtn()?.disabled).toBe(true);
    expect(removeBtn()?.disabled).toBe(true);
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

    const editBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Edit"]');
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

    const editBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Edit"]');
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

  it.each([true, false])('recovers an interrupted unlock after leaving the view only with host acknowledgement (%s)', async (acknowledged) => {
    let online = false;
    const listeners = new Set<(event: NaraRuntimeEvent) => void>();
    vi.spyOn(api, 'subscribeEvents').mockImplementation((callback) => {
      listeners.add(callback);
      return () => { listeners.delete(callback); };
    });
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
    const onSetQueuedInputEditLock = vi.fn(
      async (_tid: string, cid: string, locked: boolean, opts?: { editLockId?: string }) => {
        if (!locked && !online) throw Object.assign(new Error('offline'), { code: 'DEVICE_OFFLINE' });
        return {
          ...projectionWithManagedFile,
          ...(locked && acknowledged && opts?.editLockId ? { editLockId: opts.editLockId } : {}),
          queueEditLocks: locked ? [cid] : [],
        };
      },
    );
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

    const editBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Edit"]');
    await act(async () => {
      editBtn!.click();
      await Promise.resolve();
    });
    await flushMicrotasks();

    expect(onWithdrawQueuedInput).not.toHaveBeenCalled();
    expect(onSetQueuedInputEditLock).toHaveBeenCalledWith('dev-1::s-1', 'q-img-403', false, {
      editLockId: expect.any(String),
    });
    act(() => root.render(null));
    online = true;
    for (const listener of listeners) listener({ type: 'link-accept', data: { deviceId: 'another-device' } });
    expect(onSetQueuedInputEditLock).toHaveBeenCalledTimes(2);
    for (const listener of listeners) listener({ type: 'link-accept', data: { deviceId: 'dev-1' } });
    await flushMicrotasks();
    expect(onSetQueuedInputEditLock).toHaveBeenCalledTimes(acknowledged ? 3 : 2);
    expect(onSetQueuedInputEditLock.mock.calls.at(-1)?.[3]).toEqual(onSetQueuedInputEditLock.mock.calls[0]?.[3]);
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

    const editBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Edit"]');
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

  it('releases the persisted holder after reload and retries a timeout on the same connection', async () => {
    vi.useFakeTimers();
    sessionStorage.setItem('nara_pending_queue_withdrawals_v1:user-1', JSON.stringify([{
      threadId: 'dev-1::s-1', executorId: 'dev-1', clientId: 'q-old', editLockId: 'original-lock',
      text: 'queued', attachments: [], freshlyUploaded: [], scope: 'user-1', createdAt: 1000,
    }]));
    const onSetQueuedInputEditLock = vi.fn()
      .mockRejectedValueOnce(Object.assign(new Error('timed out'), { code: 'INVOKE_TIMEOUT' }))
      .mockResolvedValue(null);
    renderView({
      onSetQueuedInputEditLock,
      onGetQueuedInputReceipt: vi.fn().mockResolvedValue({ state: 'pending', inputProjection: null }),
    });
    await flushMicrotasks();
    expect(onSetQueuedInputEditLock).toHaveBeenCalledExactlyOnceWith('dev-1::s-1', 'q-old', false, {
      editLockId: 'original-lock',
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(onSetQueuedInputEditLock).toHaveBeenCalledTimes(2);
    expect(onSetQueuedInputEditLock.mock.calls[1]).toEqual(onSetQueuedInputEditLock.mock.calls[0]);
  });

  it('bounds retries when unlock itself emits link-accept before failing with PEER_RESET', async () => {
    vi.useFakeTimers();
    const listeners = new Set<(event: NaraRuntimeEvent) => void>();
    vi.spyOn(api, 'subscribeEvents').mockImplementation((callback) => {
      listeners.add(callback);
      return () => { listeners.delete(callback); };
    });
    sessionStorage.setItem('nara_pending_queue_withdrawals_v1:user-1', JSON.stringify([{
      threadId: 'dev-1::s-1', executorId: 'dev-1', clientId: 'q-loop', editLockId: 'loop-lock',
      text: 'queued', attachments: [], freshlyUploaded: [], scope: 'user-1', createdAt: 1000,
    }]));
    const onSetQueuedInputEditLock = vi.fn(async () => {
      for (const listener of listeners) listener({ type: 'link-accept', data: { deviceId: 'dev-1' } });
      throw Object.assign(new Error('peer reset'), { code: 'PEER_RESET' });
    });
    renderView({
      onSetQueuedInputEditLock,
      onGetQueuedInputReceipt: vi.fn().mockResolvedValue({ state: 'pending', inputProjection: null }),
    });
    await flushMicrotasks();
    expect(onSetQueuedInputEditLock).toHaveBeenCalledTimes(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(onSetQueuedInputEditLock).toHaveBeenCalledTimes(2);
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(onSetQueuedInputEditLock).toHaveBeenCalledTimes(3);
    await act(async () => { await vi.advanceTimersByTimeAsync(4000); });
    expect(onSetQueuedInputEditLock).toHaveBeenCalledTimes(4);
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(onSetQueuedInputEditLock).toHaveBeenCalledTimes(4);
  });

  it('retains an acknowledged unlock across CONTROLLER_NOT_STARTED until controller becomes online', async () => {
    const listeners = new Set<(event: NaraRuntimeEvent) => void>();
    vi.spyOn(api, 'subscribeEvents').mockImplementation((callback) => {
      listeners.add(callback);
      return () => { listeners.delete(callback); };
    });
    sessionStorage.setItem('nara_pending_queue_withdrawals_v1:user-1', JSON.stringify([{
      threadId: 'dev-1::s-1', executorId: 'dev-1', clientId: 'q-restart', editLockId: 'restart-lock',
      text: 'queued', attachments: [], freshlyUploaded: [], scope: 'user-1', createdAt: 1000,
    }]));
    const onSetQueuedInputEditLock = vi.fn()
      .mockRejectedValueOnce(Object.assign(new Error('controller stopped'), { code: 'CONTROLLER_NOT_STARTED' }))
      .mockResolvedValue(null);
    renderView({
      onSetQueuedInputEditLock,
      onGetQueuedInputReceipt: vi.fn().mockResolvedValue({ state: 'pending', inputProjection: null }),
    });
    await flushMicrotasks();
    expect(onSetQueuedInputEditLock).toHaveBeenCalledTimes(1);
    act(() => root.render(null));
    for (const listener of listeners) listener({ type: 'status', data: { status: 'online' } });
    await flushMicrotasks();
    expect(onSetQueuedInputEditLock).toHaveBeenCalledTimes(2);
    expect(onSetQueuedInputEditLock).toHaveBeenLastCalledWith('dev-1::s-1', 'q-restart', false, {
      editLockId: 'restart-lock',
    });
  });

  it('retains pre-dispatch leader handoff failures and releases when tab leadership stabilizes', async () => {
    const listeners = new Set<(event: NaraRuntimeEvent) => void>();
    vi.spyOn(api, 'subscribeEvents').mockImplementation((callback) => {
      listeners.add(callback);
      return () => { listeners.delete(callback); };
    });
    sessionStorage.setItem('nara_pending_queue_withdrawals_v1:user-1', JSON.stringify([{
      threadId: 'dev-1::s-1', executorId: 'dev-1', clientId: 'q-handoff', editLockId: 'handoff-lock',
      text: 'queued', attachments: [], freshlyUploaded: [], scope: 'user-1', createdAt: 1000,
    }]));
    const onSetQueuedInputEditLock = vi.fn()
      .mockRejectedValueOnce(
        Object.assign(new Error('Tab leader changed before dispatch'), {
          code: 'LEADER_CHANGED_BEFORE_DISPATCH',
          uncertainDelivery: false,
        }),
      )
      .mockResolvedValue(null);
    renderView({
      onSetQueuedInputEditLock,
      onGetQueuedInputReceipt: vi.fn().mockResolvedValue({ state: 'pending', inputProjection: null }),
    });
    await flushMicrotasks();
    expect(onSetQueuedInputEditLock).toHaveBeenCalledTimes(1);
    for (const listener of listeners) listener({ type: 'tab-leadership', data: 'standby' });
    await flushMicrotasks();
    expect(onSetQueuedInputEditLock).toHaveBeenCalledTimes(2);
    expect(onSetQueuedInputEditLock).toHaveBeenLastCalledWith('dev-1::s-1', 'q-handoff', false, {
      editLockId: 'handoff-lock',
    });
  });

  it('resumes exhausted backpressure unlock retries when a live projection still shows the lock', async () => {
    vi.useFakeTimers();
    const listeners = new Set<(event: NaraRuntimeEvent) => void>();
    vi.spyOn(api, 'subscribeEvents').mockImplementation((callback) => {
      listeners.add(callback);
      return () => { listeners.delete(callback); };
    });
    sessionStorage.setItem('nara_pending_queue_withdrawals_v1:user-1', JSON.stringify([{
      threadId: 'dev-1::s-1', executorId: 'dev-1', clientId: 'q-bp', editLockId: 'bp-lock',
      text: 'queued', attachments: [], freshlyUploaded: [], scope: 'user-1', createdAt: 1000,
    }]));
    let failCount = 0;
    const onSetQueuedInputEditLock = vi.fn(async () => {
      if (failCount++ < 4) throw Object.assign(new Error('backpressure'), { code: 'BACKPRESSURE' });
      return null;
    });
    renderView({
      onSetQueuedInputEditLock,
      onGetQueuedInputReceipt: vi.fn().mockResolvedValue({ state: 'pending', inputProjection: null }),
    });
    await flushMicrotasks();
    await act(async () => { await vi.advanceTimersByTimeAsync(7000); });
    expect(onSetQueuedInputEditLock).toHaveBeenCalledTimes(4);
    for (const listener of listeners) {
      listener({
        type: 'thread-live-state',
        data: {
          threadId: 'dev-1::s-1',
          streaming: EMPTY_STREAMING,
          inTurn: true,
          pendingInteractions: [],
          inputProjection: {
            pendingQueue: [{ clientId: 'q-bp', text: 'queued' }],
            queuePaused: false,
            turnInProgress: true,
            queueEditLocks: ['q-bp'],
            error: null,
            errorRetryText: null,
          },
          updatedAt: 2000,
        },
      });
    }
    await flushMicrotasks();
    expect(onSetQueuedInputEditLock).toHaveBeenCalledTimes(5);
  });

  it('deduplicates pending unlock jobs for the same edit holder across remounts', async () => {
    const listeners = new Set<(event: NaraRuntimeEvent) => void>();
    vi.spyOn(api, 'subscribeEvents').mockImplementation((callback) => {
      listeners.add(callback);
      return () => { listeners.delete(callback); };
    });
    sessionStorage.setItem('nara_pending_queue_withdrawals_v1:user-1', JSON.stringify([{
      threadId: 'dev-1::s-1', executorId: 'dev-1', clientId: 'q-dedup', editLockId: 'dedup-lock',
      text: 'queued', attachments: [], freshlyUploaded: [], scope: 'user-1', createdAt: 1000,
    }]));
    let online = false;
    const onSetQueuedInputEditLock = vi.fn(async () => {
      if (!online) throw Object.assign(new Error('offline'), { code: 'DEVICE_OFFLINE' });
      return null;
    });
    const receipt = vi.fn().mockResolvedValue({ state: 'pending', inputProjection: null });
    renderView({ onSetQueuedInputEditLock, onGetQueuedInputReceipt: receipt });
    await flushMicrotasks();
    expect(onSetQueuedInputEditLock).toHaveBeenCalledTimes(1);

    act(() => root.unmount());
    root = createRoot(container);
    renderView({ onSetQueuedInputEditLock, onGetQueuedInputReceipt: receipt });
    await flushMicrotasks();
    expect(onSetQueuedInputEditLock).toHaveBeenCalledTimes(1);

    online = true;
    for (const listener of listeners) listener({ type: 'link-accept', data: { deviceId: 'dev-1' } });
    await flushMicrotasks();
    expect(onSetQueuedInputEditLock).toHaveBeenCalledTimes(2);
  });

  it('treats host PRECONDITION_FAILED on edit-lock acquisition as a stale row without showing an error or unlocking', async () => {
    const onSetQueuedInputEditLock = vi.fn().mockRejectedValue(
      Object.assign(new Error('Queued message is no longer editable'), { code: 'PRECONDITION_FAILED' }),
    );
    const onWithdrawQueuedInput = vi.fn();
    renderView({
      inputProjection: {
        pendingQueue: [{ clientId: 'q-stale', text: 'already dispatched' }],
        queuePaused: false,
        turnInProgress: true,
        error: null,
        errorRetryText: null,
      },
      onSetQueuedInputEditLock,
      onWithdrawQueuedInput,
    });
    await flushMicrotasks();

    const editBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Edit"]');
    await act(async () => {
      editBtn!.click();
      await Promise.resolve();
    });
    await flushMicrotasks();

    expect(onSetQueuedInputEditLock).toHaveBeenCalledTimes(1);
    expect(onWithdrawQueuedInput).not.toHaveBeenCalled();
    expect(container.textContent).not.toContain('Queued message is no longer editable');
  });

  it('performs a single legacy unlock without background retries for pre-upgrade records lacking editLockId', async () => {
    const listeners = new Set<(event: NaraRuntimeEvent) => void>();
    vi.spyOn(api, 'subscribeEvents').mockImplementation((callback) => {
      listeners.add(callback);
      return () => { listeners.delete(callback); };
    });
    sessionStorage.setItem('nara_pending_queue_withdrawals_v1:user-1', JSON.stringify([
      {
        threadId: 'dev-1::s-1', executorId: 'dev-1', clientId: 'q-legacy',
        text: 'legacy queued', attachments: [], freshlyUploaded: [], hadEditLock: true,
        scope: 'user-1', createdAt: 1000,
      },
      {
        threadId: 'dev-1::s-1', executorId: 'dev-1', clientId: 'q-unlocked',
        text: 'never locked', attachments: [], freshlyUploaded: [], hadEditLock: false,
        scope: 'user-1', createdAt: 1001,
      },
    ]));
    const onSetQueuedInputEditLock = vi.fn().mockRejectedValue(
      Object.assign(new Error('offline'), { code: 'DEVICE_OFFLINE' }),
    );
    const receipt = vi.fn().mockResolvedValue({ state: 'pending', inputProjection: null });
    renderView({
      onSetQueuedInputEditLock,
      onGetQueuedInputReceipt: receipt,
    });
    await flushMicrotasks();
    expect(onSetQueuedInputEditLock).toHaveBeenCalledExactlyOnceWith('dev-1::s-1', 'q-legacy', false);
    act(() => root.unmount());
    for (const listener of listeners) listener({ type: 'link-accept', data: { deviceId: 'dev-1' } });
    await flushMicrotasks();
    expect(onSetQueuedInputEditLock).toHaveBeenCalledTimes(1);

    root = createRoot(container);
    renderView({
      onSetQueuedInputEditLock,
      onGetQueuedInputReceipt: receipt,
    });
    await flushMicrotasks();
    expect(onSetQueuedInputEditLock).toHaveBeenCalledTimes(1);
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

  // Test value:
  // - Production entry & observable result: `ThreadView` composer `PermissionPicker` visibility, `onSetPermissionMode` invocation, and per-directory permission persistence via `api.saveExecutorComposerPrefs`.
  // - Rule basis: Conversation composer always shows the permission icon, including for auto-approve threads, remembering mid-session switches per working directory.
  // - Coverage gap: ThreadView composer permission menu and directory persistence had no DOM integration test.
  // - Minimal failing input: Rendering ThreadView for an `auto` thread missing the trigger or failing to persist `lastPermissionModeForDir` after switching.
  // - Tier: unit
  it('shows the permission icon on auto-approve threads and switches + remembers directory permission', async () => {
    const savePrefsSpy = vi.spyOn(api, 'saveExecutorComposerPrefs').mockResolvedValue(undefined);
    const onSetPermissionMode = vi.fn(async () => {});

    // 1. Auto-approve thread: the icon shows the current mode and can switch it
    renderView({
      activeThread: makeThread({ agentKind: 'claude-code', permissionMode: 'auto' }),
      onSetPermissionMode,
    });
    await flushMicrotasks();
    const autoTrigger = container.querySelector<HTMLButtonElement>(
      '[data-testid="nara-permission-trigger"]',
    );
    expect(autoTrigger?.disabled).toBe(false);
    expect(autoTrigger?.getAttribute('aria-label')).toContain('Auto');
    act(() => autoTrigger!.click());
    await flushMicrotasks();
    expect(
      container
        .querySelector('[data-permission-mode="auto"]')
        ?.getAttribute('aria-selected'),
    ).toBe('true');
    act(() => container.querySelector<HTMLButtonElement>('[data-permission-mode="ask"]')!.click());
    await flushMicrotasks();
    expect(onSetPermissionMode).toHaveBeenCalledWith(expect.any(String), 'ask');
    savePrefsSpy.mockClear();

    // 2. Thread in `ask`: permission icon menu is rendered next to attach,
    //    blocks sends while a permission change is in flight, and saves under `projectDir` for worktrees.
    let resolveSwitch!: () => void;
    const pendingSwitch = new Promise<void>((resolve) => {
      resolveSwitch = resolve;
    });
    const slowSetPermission = vi.fn(() => pendingSwitch);
    const onSend = vi.fn(async () => undefined);
    threadDraftSync.updateDraft('user-1', 'dev-1::s-perm', { text: 'hello' });
    renderView({
      activeThread: makeThread({
        id: 'dev-1::s-perm',
        sessionId: 's-perm',
        agentKind: 'claude-code',
        workingDir: '/work/.worktrees/cindy-wt',
        projectDir: '/work/cindy',
        permissionMode: 'ask',
        running: false,
      }),
      inTurn: false,
      onSetPermissionMode: slowSetPermission,
      onSend,
    });
    await flushMicrotasks();
    // Before switching permission, send button is enabled with the seeded draft.
    expect(container.querySelector<HTMLButtonElement>('.nara-send-circle')?.disabled).toBe(false);
    const trigger = container.querySelector<HTMLButtonElement>(
      '[data-testid="nara-permission-trigger"]',
    );
    expect(trigger).not.toBeNull();
    expect(trigger!.getAttribute('aria-label')).toContain('Default permissions');

    act(() => {
      trigger!.click();
    });
    await flushMicrotasks();
    const fullAccessBtn = container.querySelector<HTMLButtonElement>(
      '[data-permission-mode="bypassPermissions"]',
    );
    expect(fullAccessBtn).not.toBeNull();
    act(() => {
      fullAccessBtn!.click();
    });
    await flushMicrotasks();

    // Send circle must stay disabled while permission switch is in flight.
    const sendBtn = container.querySelector<HTMLButtonElement>('.nara-send-circle');
    expect(sendBtn).not.toBeNull();
    expect(sendBtn!.disabled).toBe(true);

    await act(async () => {
      resolveSwitch();
      await pendingSwitch;
    });
    await flushMicrotasks();

    expect(container.querySelector<HTMLButtonElement>('.nara-send-circle')?.disabled).toBe(false);

    expect(slowSetPermission).toHaveBeenCalledWith('dev-1::s-perm', 'bypassPermissions');
    expect(savePrefsSpy).toHaveBeenCalledWith('dev-1', {
      lastPermissionMode: 'bypassPermissions',
      lastPermissionModeForDir: {
        workingDir: '/work/cindy',
        permissionMode: 'bypassPermissions',
      },
    });
  });

  // Test value:
  // - Production entry & observable result: `ThreadView` permission visibility for non-auto threads, truthful display on unverified remote ACP catalogs, and skipping plugin refreshes for built-in permission menus.
  // - Rule basis: User-control rule (Full access threads remain inspectable/reducible), ACP degradation rule (missing remote catalog disables switching without mislabeling Full access), and server-channel rule (built-in permission menu skips `refreshRunnerPluginsForPicker`).
  // - Coverage gap: Existing ThreadView permission test did not cover non-auto thread under `auto` default, missing remote ACP catalog, or plugin refresh gating.
  // - Minimal failing input: Full access thread hiding the trigger, or remote ACP Full access thread displaying `Default permissions` while catalog is missing, or built-in permission menu triggering `refreshRunnerPluginsForPicker`.
  // - Tier: unit
  it('shows non-auto thread permission, displays actual remote ACP mode while catalog is missing, and skips plugin refresh for built-in permission menus', async () => {
    const refreshPluginsSpy = vi
      .spyOn(api, 'refreshRunnerPluginsForPicker')
      .mockResolvedValue(undefined);
    const onSetPermissionMode = vi.fn(async () => {});

    // 1. Existing Full access thread shows trigger, and opening it
    //    on a built-in Claude Code thread does NOT refresh plugin catalogs.
    renderView({
      activeThread: makeThread({
        id: 'dev-1::s-full-under-auto',
        sessionId: 's-full-under-auto',
        agentKind: 'claude-code',
        permissionMode: 'bypassPermissions',
      }),
      onSetPermissionMode,
    });
    await flushMicrotasks();
    const trigger = container.querySelector<HTMLButtonElement>(
      '[data-testid="nara-permission-trigger"]',
    );
    expect(trigger).not.toBeNull();
    expect(trigger!.disabled).toBe(false);
    expect(trigger!.getAttribute('aria-label')).toContain('Full access');

    refreshPluginsSpy.mockClear();
    act(() => {
      trigger!.click();
    });
    await flushMicrotasks();
    expect(refreshPluginsSpy).not.toHaveBeenCalled();

    // 2. Remote ACP thread with missing remote catalog: displays actual `Full access` mode
    //    on the trigger (not mislabeled as Default permissions) and disables switching.
    renderView({
      activeThread: makeThread({
        id: 'dev-1::s-remote-acp',
        sessionId: 's-remote-acp',
        agentKind: 'acp',
        providerId: 'plugin-engine:antigravity',
        agentDeviceId: 'remote-dev-9',
        permissionMode: 'bypassPermissions',
      }),
      onSetPermissionMode,
    });
    await flushMicrotasks();
    const remoteTrigger = container.querySelector<HTMLButtonElement>(
      '[data-testid="nara-permission-trigger"]',
    );
    expect(remoteTrigger).not.toBeNull();
    expect(remoteTrigger!.getAttribute('aria-label')).toContain('Full access');
    expect(remoteTrigger!.disabled).toBe(true);

    // 3. Fallback rule: a legacy/unset thread (permissionMode undefined -> effective Default permissions)
    //    is NOT auto approve, so the permission icon must say so.
    renderView({
      activeThread: makeThread({
        id: 'dev-1::s-legacy-unset',
        sessionId: 's-legacy-unset',
        agentKind: 'claude-code',
        permissionMode: undefined,
      }),
      onSetPermissionMode,
    });
    await flushMicrotasks();
    const legacyTrigger = container.querySelector<HTMLButtonElement>(
      '[data-testid="nara-permission-trigger"]',
    );
    expect(legacyTrigger).not.toBeNull();
    expect(legacyTrigger!.getAttribute('aria-label')).toContain('Default permissions');

    // 4. While a model/ACP engine switch is pending (modelSwitchIntent), permission switching
    //    is disabled so an ACP admission snapshot cannot overwrite a narrowed permission mode.
    renderView({
      activeThread: makeThread({
        id: 'dev-1::s-acp-switching',
        sessionId: 's-acp-switching',
        agentKind: 'claude-code',
        permissionMode: 'bypassPermissions',
      }),
      modelSwitchIntent: {
        targetAgentKind: 'acp',
        model: 'gemini-4-neon',
        providerId: 'acp-plugin:antigravity:acp',
        agentDeviceId: null,
        effort: null,
        fastMode: false,
      },
      onSetPermissionMode,
    });
    await flushMicrotasks();
    const lockedTrigger = container.querySelector<HTMLButtonElement>(
      '[data-testid="nara-permission-trigger"]',
    );
    expect(lockedTrigger).not.toBeNull();
    expect(lockedTrigger!.disabled).toBe(true);
  });

  it('dismisses mobile queue menu and blocks steering when session resource controls block input', async () => {
    vi.useFakeTimers();
    const listeners = new Set<(event: { type: string; data: unknown }) => void>();
    vi.spyOn(api, 'subscribeEvents').mockImplementation((cb) => {
      listeners.add(cb as (event: { type: string; data: unknown }) => void);
      return () => {
        listeners.delete(cb as (event: { type: string; data: unknown }) => void);
      };
    });
    vi.spyOn(api, 'remoteResourceManifest').mockResolvedValue({
      protocolVersion: 1,
      collections: [
        { id: 'make-col', resourceKind: 'make-session', placement: 'session:cindy-make' },
      ],
    });
    const resourceGet = vi.spyOn(api, 'remoteResourceGet').mockResolvedValue({
      ref: { collectionId: 'make-col', kind: 'make-session', id: 's-make' },
      revision: 'rev-1',
      display: { title: 'Preview workspace' },
      blocks: [
        {
          id: 'controls',
          primitive: 'session-controls',
          fallbackMarkdown: 'Ready.',
          data: { input: 'available', busy: false },
        },
      ],
      links: [],
      actions: [],
    });

    const onSteerQueuedInput = vi.fn(async () => true);
    renderView({
      activeThread: makeThread({
        id: 'dev-1::s-make',
        sessionId: 's-make',
        source: 'cindy-make',
      }),
      inputProjection: {
        pendingQueue: [{ clientId: 'q-steer', text: 'Send now' }],
        queuePaused: false,
        turnInProgress: true,
        error: null,
        errorRetryText: null,
      },
      inTurn: true,
      isMobile: true,
      onSteerQueuedInput,
    });
    await flushMicrotasks();

    const trigger = container.querySelector<HTMLButtonElement>(
      '[data-queue-menu-trigger="q-steer"]',
    );
    expect(trigger).not.toBeNull();
    act(() => trigger!.click());
    expect(container.querySelector('.nara-queue-item-menu')).not.toBeNull();

    resourceGet.mockResolvedValue({
      ref: { collectionId: 'make-col', kind: 'make-session', id: 's-make' },
      revision: 'rev-2',
      display: { title: 'Preview workspace' },
      blocks: [
        {
          id: 'controls',
          primitive: 'session-controls',
          fallbackMarkdown: 'Building preview.',
          data: { input: 'busy', busy: true },
        },
      ],
      links: [],
      actions: [],
    });
    act(() => {
      for (const listener of listeners) {
        listener({
          type: 'remote-push',
          data: {
            deviceId: 'dev-1',
            channel: REMOTE_RESOURCE_CHANGED_CHANNEL,
            payload: {
              collectionId: 'make-col',
              resourceRefs: [{ collectionId: 'make-col', kind: 'make-session', id: 's-make' }],
            },
          },
        });
      }
    });
    await act(async () => {
      vi.advanceTimersByTime(200);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.querySelector('.nara-queue-item-menu')).toBeNull();
    expect(container.querySelector('[data-queue-menu-trigger="q-steer"]')).toBeNull();
    expect(onSteerQueuedInput).not.toHaveBeenCalled();
    vi.useRealTimers();
  });
});
