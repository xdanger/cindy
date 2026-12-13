// @vitest-environment jsdom
import { act, useRef, useState } from 'react';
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

import { api } from '../../api';
import { useActiveThreadCommands } from '../../app/useActiveThreadCommands';
import type { MessageKey } from '../../i18n';
import type { ModelSelectionState } from '../../modelPicker';
import type { NaraRuntimeEvent } from '../../net/runtimeContract';
import { clearRichAnswerViewState } from '../../richAnswerHost';
import { ThreadSessionStore } from '../../threadSessionStore';
import type {
  RunnerMetaResponse,
  SwitchThreadModelPayload,
  SwitchThreadModelResult,
  ThreadModelSwitchIntent,
  UnifiedThread,
} from '../../types';
import { createUnsentRetryTracker } from '../../unsentRetryTracker';
import { useWorkerThreadSession } from '../../useWorkerThreadSession';
import {
  beginScopedSendDispatch,
  endScopedSendDispatch,
  isScopedSendDispatchInFlight,
  resetModelSwitchCoordinatorForTests,
} from './modelSwitchCoordinator';
import { useQueuedItemEditor } from './useQueuedItemEditor';
import { useThreadModelSwitchQueue } from './useThreadModelSwitchQueue';
import { useThreadSubmit } from './useThreadSubmit';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeThread(overrides: Partial<UnifiedThread> = {}): UnifiedThread {
  return {
    id: 'dev-1::s-1',
    sessionId: 's-1',
    executorId: 'dev-1',
    executorName: 'Mac Studio',
    executorOnline: true,
    title: 'Model switch race test',
    preview: null,
    workingDir: '/work/cindy',
    projectDir: '/work/cindy',
    projectName: 'cindy',
    agentKind: 'cc',
    model: 'claude-sonnet-4-5',
    providerId: 'anthropic',
    agentDeviceId: null,
    effort: 'medium',
    fastMode: false,
    permissionMode: 'ask',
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

const RUNNER_META: RunnerMetaResponse = {
  deviceId: 'dev-1',
  workdirs: ['/work/cindy'],
  agents: [
    { id: 'claude-code', name: 'Claude Code' },
    { id: 'codex', name: 'Codex' },
  ],
  providers: [
    {
      id: 'anthropic',
      name: 'Claude',
      connected: true,
      agents: ['claude-code'],
      routing: { 'claude-code': { wireProtocol: 'anthropic-messages' } },
      models: {
        'claude-code': [
          {
            id: 'claude-sonnet-4-5',
            name: 'Sonnet 4.5',
            efforts: ['low', 'medium', 'high'],
            defaultEffort: 'medium',
            supportsFastMode: true,
          },
          {
            id: 'claude-opus-5-5',
            name: 'Opus 5.5',
            efforts: ['low', 'medium', 'high', 'max'],
            defaultEffort: 'high',
            supportsFastMode: true,
          },
        ],
      },
    },
    {
      id: 'openai',
      name: 'Codex',
      connected: true,
      agents: ['codex'],
      routing: { codex: { wireProtocol: 'openai-responses' } },
      models: {
        codex: [
          {
            id: 'gpt-6.3-astra',
            name: 'GPT-6.3 Astra',
            efforts: ['low', 'medium', 'high'],
            defaultEffort: 'high',
            supportsFastMode: false,
          },
        ],
      },
    },
  ],
};

async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe('MU-1 model-switch race hardening (queue, submit, retry, commands, worker)', () => {
  const roots: Root[] = [];
  const containers: HTMLElement[] = [];

  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    resetModelSwitchCoordinatorForTests();
    vi.spyOn(api, 'retainDeviceConfig').mockReturnValue(() => undefined);
    vi.spyOn(api, 'getDeviceConfigSnapshot').mockReturnValue({
      deviceId: 'dev-1',
      meta: RUNNER_META,
      primaryLoaded: true,
      coreReady: true,
      primaryLoading: false,
      workdirsLoading: false,
      remoteLoading: false,
      remoteCatalogsFresh: true,
      hasStalePrimary: false,
      hasStaleWorkdirs: false,
      hasStaleProjectAliases: false,
    });
    vi.spyOn(api, 'subscribeEvents').mockReturnValue(() => undefined);
    vi.spyOn(api, 'autoRefreshRunnerModels').mockResolvedValue(undefined);
    vi.spyOn(api, 'saveExecutorComposerPrefs').mockResolvedValue(undefined);
  });

  afterEach(() => {
    while (roots.length > 0) {
      const root = roots.pop()!;
      act(() => root.unmount());
    }
    while (containers.length > 0) {
      containers.pop()!.remove();
    }
    vi.restoreAllMocks();
  });

  function mount(element: JSX.Element) {
    const container = document.createElement('div');
    document.body.appendChild(container);
    containers.push(container);
    const root = createRoot(container);
    roots.push(root);
    act(() => root.render(element));
    return {
      rerender: (next: JSX.Element) => act(() => root.render(next)),
    };
  }

  it('surfaces localized superseded notice, suppresses stale notice when newer switch is queued, and serializes switches with in-flight sends', async () => {
    const firstSwitch = createDeferred<SwitchThreadModelResult>();
    const secondSwitch = createDeferred<SwitchThreadModelResult>();
    const onSwitchModel = vi
      .fn<(threadId: string, payload: SwitchThreadModelPayload) => Promise<SwitchThreadModelResult>>()
      .mockReturnValueOnce(firstSwitch.promise)
      .mockReturnValueOnce(secondSwitch.promise)
      .mockResolvedValueOnce({
        deferred: false,
        superseded: false,
        kind: 'set-model',
        intent: null,
      });

    let sendInFlight = false;
    let latestQueue!: ReturnType<typeof useThreadModelSwitchQueue>;
    let latestSendError: string | null = null;
    const t = (key: MessageKey) => `i18n:${key}`;

    function Harness() {
      const thread = makeThread();
      const [sendError, setSendError] = useState<string | null>(null);
      latestSendError = sendError;
      const activeThreadIdRef = useRef(thread.id);
      const mountedRef = useRef(true);
      const tRef = useRef(t);
      const queue = useThreadModelSwitchQueue({
        accountScope: 'global:u1',
        activeThread: thread,
        activeThreadIdRef,
        mountedRef,
        acceptsInput: true,
        creationPending: false,
        covered: false,
        isChatTabActive: true,
        defaultPermissionMode: 'ask',
        modelSwitchIntent: null,
        onSwitchModel,
        isSendDispatchInFlight: () => sendInFlight,
        setSendError,
        tRef,
      });
      latestQueue = queue;
      return null;
    }

    mount(<Harness />);

    const opusSelection: ModelSelectionState = {
      itemId: 'model:anthropic:claude-opus-5-5',
      harness: 'claude-code',
      effort: 'high',
      speed: false,
    };
    const codexSelection: ModelSelectionState = {
      itemId: 'model:openai:gpt-6.3-astra',
      harness: 'codex',
      effort: 'high',
      speed: false,
    };

    act(() => {
      latestQueue.handleSelectModel(opusSelection);
    });
    expect(latestQueue.switchingModel).toBe(true);
    await flushMicrotasks();
    expect(onSwitchModel).toHaveBeenCalledTimes(1);

    await act(async () => {
      firstSwitch.resolve({
        deferred: false,
        superseded: true,
        kind: 'set-model',
        intent: null,
      });
      await Promise.resolve();
    });
    await flushMicrotasks();
    expect(latestSendError).toBe('i18n:thread.modelSwitchSuperseded');

    act(() => {
      latestQueue.handleSelectModel(opusSelection);
    });
    await flushMicrotasks();
    expect(onSwitchModel).toHaveBeenCalledTimes(2);

    act(() => {
      latestQueue.handleSelectModel(codexSelection);
    });
    expect(latestQueue.queuedModelSwitchesRef.current.has('dev-1::s-1')).toBe(true);

    await act(async () => {
      secondSwitch.resolve({
        deferred: false,
        superseded: true,
        kind: 'set-model',
        intent: null,
      });
      await Promise.resolve();
    });
    await flushMicrotasks();
    expect(onSwitchModel).toHaveBeenCalledTimes(3);
    expect(onSwitchModel.mock.calls[2]?.[1]).toMatchObject({
      targetAgentKind: 'codex',
      model: 'gpt-6.3-astra',
    });

    sendInFlight = true;
    act(() => {
      latestQueue.handleSelectModel(opusSelection);
      latestQueue.handleSelectModel(codexSelection);
    });
    await flushMicrotasks();
    expect(latestQueue.switchingModel).toBe(true);
    expect(latestQueue.queuedModelSwitchesRef.current.get('dev-1::s-1')?.selection).toEqual(
      codexSelection,
    );
    expect(onSwitchModel).toHaveBeenCalledTimes(3);

    sendInFlight = false;
    act(() => {
      latestQueue.flushQueuedModelSwitch('dev-1::s-1');
    });
    await flushMicrotasks();
    expect(onSwitchModel).toHaveBeenCalledTimes(4);
    expect(onSwitchModel.mock.calls[3]?.[1]).toMatchObject({
      targetAgentKind: 'codex',
      model: 'gpt-6.3-astra',
    });
    expect(latestQueue.switchingModel).toBe(false);
  });

  it('preserves failed send errors on delayed flush and dispatches queued selections even after view unmount', async () => {
    const onSwitchModel = vi.fn(
      async (_threadId: string, _payload: SwitchThreadModelPayload): Promise<SwitchThreadModelResult> => ({
        deferred: false,
        superseded: false,
        kind: 'set-model',
        intent: null,
      }),
    );

    let sendInFlight = true;
    let latestQueue!: ReturnType<typeof useThreadModelSwitchQueue>;
    let latestSendError: string | null = null;
    let triggerSendError!: (message: string | null) => void;
    let mountedFlagRef!: { current: boolean };
    const t = (key: MessageKey) => `i18n:${key}`;

    function Harness() {
      const thread = makeThread();
      const [sendError, setSendError] = useState<string | null>(null);
      latestSendError = sendError;
      triggerSendError = setSendError;
      const activeThreadIdRef = useRef(thread.id);
      const mountedRef = useRef(true);
      mountedFlagRef = mountedRef;
      const tRef = useRef(t);
      const queue = useThreadModelSwitchQueue({
        accountScope: 'global:u1',
        activeThread: thread,
        activeThreadIdRef,
        mountedRef,
        acceptsInput: true,
        creationPending: false,
        covered: false,
        isChatTabActive: true,
        defaultPermissionMode: 'ask',
        modelSwitchIntent: null,
        onSwitchModel,
        isSendDispatchInFlight: () => sendInFlight,
        setSendError,
        tRef,
      });
      latestQueue = queue;
      return null;
    }

    mount(<Harness />);

    const opusSelection: ModelSelectionState = {
      itemId: 'model:anthropic:claude-opus-5-5',
      harness: 'claude-code',
      effort: 'high',
      speed: false,
    };
    const codexSelection: ModelSelectionState = {
      itemId: 'model:openai:gpt-6.3-astra',
      harness: 'codex',
      effort: 'high',
      speed: false,
    };

    act(() => {
      latestQueue.handleSelectModel(opusSelection);
    });
    act(() => {
      triggerSendError('Send failed: uncertain delivery');
    });
    sendInFlight = false;
    act(() => {
      latestQueue.flushQueuedModelSwitch('dev-1::s-1');
    });
    await flushMicrotasks();

    expect(onSwitchModel).toHaveBeenCalledTimes(1);
    expect(latestSendError).toBe('Send failed: uncertain delivery');

    sendInFlight = true;
    act(() => {
      latestQueue.handleSelectModel(codexSelection);
    });
    expect(onSwitchModel).toHaveBeenCalledTimes(1);

    mountedFlagRef.current = false;
    const root = roots.pop()!;
    act(() => root.unmount());
    sendInFlight = false;
    await act(async () => {
      latestQueue.flushQueuedModelSwitch('dev-1::s-1');
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(onSwitchModel).toHaveBeenCalledTimes(2);
    expect(onSwitchModel.mock.calls[1]?.[1]).toMatchObject({
      targetAgentKind: 'codex',
      model: 'gpt-6.3-astra',
    });
  });

  it('preserves delivery errors when delayed model switch fails, preserves latest selection across remounts, and fences delayed switches on sign-out', async () => {
    const savePrefsSpy = vi.spyOn(api, 'saveExecutorComposerPrefs').mockResolvedValue(undefined);
    const onSwitchModel = vi
      .fn<(threadId: string, payload: SwitchThreadModelPayload) => Promise<SwitchThreadModelResult>>()
      .mockRejectedValueOnce(new Error('network drop'))
      .mockResolvedValue({
        deferred: false,
        superseded: false,
        kind: 'set-model',
        intent: null,
      });

    const scope = 'global:u1';
    const tid = 'dev-1::s-1';
    let latestQueue!: ReturnType<typeof useThreadModelSwitchQueue>;
    let latestSendError: string | null = null;
    let triggerSendError!: (message: string | null) => void;
    const t = (key: MessageKey) => `i18n:${key}`;

    function Harness(props: { accountScope: string }) {
      const thread = makeThread();
      const [sendError, setSendError] = useState<string | null>(null);
      latestSendError = sendError;
      triggerSendError = setSendError;
      const activeThreadIdRef = useRef(thread.id);
      const mountedRef = useRef(true);
      const tRef = useRef(t);
      latestQueue = useThreadModelSwitchQueue({
        accountScope: props.accountScope,
        activeThread: thread,
        activeThreadIdRef,
        mountedRef,
        acceptsInput: true,
        creationPending: false,
        covered: false,
        isChatTabActive: true,
        defaultPermissionMode: 'ask',
        modelSwitchIntent: null,
        onSwitchModel,
        isSendDispatchInFlight: (id) => isScopedSendDispatchInFlight(props.accountScope, id),
        setSendError,
        tRef,
      });
      return null;
    }

    const opusSelection: ModelSelectionState = {
      itemId: 'model:anthropic:claude-opus-5-5',
      harness: 'claude-code',
      effort: 'high',
      speed: false,
    };
    const codexSelection: ModelSelectionState = {
      itemId: 'model:openai:gpt-6.3-astra',
      harness: 'codex',
      effort: 'high',
      speed: false,
    };

    mount(<Harness accountScope={scope} />);
    beginScopedSendDispatch(scope, tid);
    act(() => {
      latestQueue.handleSelectModel(opusSelection);
    });
    act(() => {
      triggerSendError('Send failed: uncertain delivery');
    });
    await act(async () => {
      endScopedSendDispatch(scope, tid);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onSwitchModel).toHaveBeenCalledTimes(1);
    expect(latestSendError).toBe('Send failed: uncertain delivery');

    beginScopedSendDispatch(scope, tid);
    act(() => {
      latestQueue.handleSelectModel(opusSelection);
    });
    const firstRoot = roots.pop()!;
    act(() => firstRoot.unmount());

    mount(<Harness accountScope={scope} />);
    act(() => {
      latestQueue.handleSelectModel(codexSelection);
    });
    expect(onSwitchModel).toHaveBeenCalledTimes(1);

    await act(async () => {
      endScopedSendDispatch(scope, tid);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onSwitchModel).toHaveBeenCalledTimes(2);
    expect(onSwitchModel.mock.calls[1]?.[1]).toMatchObject({
      targetAgentKind: 'codex',
      model: 'gpt-6.3-astra',
    });
    expect(savePrefsSpy).toHaveBeenLastCalledWith(
      'dev-1',
      expect.objectContaining({
        lastModel: expect.objectContaining({ itemId: codexSelection.itemId }),
      }),
      scope,
    );

    beginScopedSendDispatch(scope, tid);
    act(() => {
      latestQueue.handleSelectModel(opusSelection);
    });
    clearRichAnswerViewState();
    await act(async () => {
      endScopedSendDispatch(scope, tid);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onSwitchModel).toHaveBeenCalledTimes(2);
  });

  it('blocks send and unsent retry when a model switch is queued before entering in-flight state', async () => {
    const onSend = vi.fn(async () => undefined);
    const onMutateUnsentInput = vi.fn(async () => ({
      pendingQueue: [],
      queuePaused: false,
      turnInProgress: false,
      error: null,
      errorRetryText: null,
    }));
    const setSendError = vi.fn();
    const beginSendDispatch = vi.fn();
    const endSendDispatch = vi.fn();
    const t = (key: MessageKey) => `i18n:${key}`;

    const queuedModelSwitchesRef = {
      current: new Map<string, unknown>([['dev-1::s-1', { executorId: 'dev-1' }]]),
    };
    const modelQueueStub = {
      switchingModel: false,
      switchingPermission: false,
      inFlightModelSwitchThreadsRef: { current: new Set<string>() },
      queuedModelSwitchesRef,
      inFlightPermissionSwitchThreadsRef: { current: new Set<string>() },
      queuedPermissionSwitchesRef: { current: new Map<string, unknown>() },
    } as unknown as ReturnType<typeof useThreadModelSwitchQueue>;

    let handleSendRef!: () => Promise<void>;
    let handleMutateUnsentRef!: (mutation: import('@cindy/device-link').UnsentInputMutation) => Promise<void>;

    function Harness() {
      const thread = makeThread();
      const activeThreadIdRef = useRef(thread.id);
      const accountScopeRef = useRef('global:u1');
      const mountedRef = useRef(true);
      const coveredRef = useRef(false);
      const composerRef = useRef(null);
      const messagesRef = useRef([]);
      const pendingSendClientIdRef = useRef<string | null>(null);
      const inputProjectionRef = useRef({
        pendingQueue: [],
        queuePaused: false,
        turnInProgress: false,
        error: null,
        errorRetryText: null,
        unsentInputs: [
          {
            generation: 1,
            reason: 'failed' as const,
            item: { clientId: 'u-1', text: 'retry me', attachments: [], createdAt: 1_000 },
          },
        ],
      });
      const draftBridgeStub = {
        draft: 'hello world',
        setDraft: vi.fn(),
        draftRef: { current: 'hello world' },
        stashedDrafts: [],
        setStashedDrafts: vi.fn(),
        stashedDraftsRef: { current: [] },
        sendingRef: { current: false },
        setSending: vi.fn(),
        inFlightSubmissionRef: { current: null },
        historyConfirmedSendsRef: { current: new Set<string>() },
        updatePendingSends: vi.fn(),
        applyWithdrawnPromptToDraft: vi.fn(),
        restoreTopStashedOrClear: vi.fn(),
        lastSyncedAttachmentsKeyRef: { current: '' },
        attachmentsItemsRef: { current: [] },
        persistDraftSnapshot: vi.fn(),
        clearDraftAndAttachments: vi.fn(),
        restoreDraftAndAttachments: vi.fn(),
      } as unknown as ReturnType<typeof import('./useThreadDraftBridge').useThreadDraftBridge>;

      const queueEditor = useQueuedItemEditor({
        activeThread: thread,
        activeThreadIdRef,
        accountScopeRef,
        mountedRef,
        coveredRef,
        inputProjection: inputProjectionRef.current,
        inputProjectionRef,
        messagesRef,
        pendingSendClientIdRef,
        invalidatePendingSend: vi.fn(),
        draftBridge: draftBridgeStub,
        modelQueue: modelQueueStub,
        aborting: false,
        hasUploadingAttachments: false,
        hasFailedAttachments: false,
        withdrawingEditClientId: null,
        setWithdrawingEditClientId: vi.fn(),
        setSendError,
        setLiveDraftAttachments: vi.fn(),
        onSend,
        onMutateUnsentInput,
        beginSendDispatch,
        endSendDispatch,
        t,
      });

      const submit = useThreadSubmit({
        activeThread: thread,
        activeThreadIdRef,
        accountScopeRef,
        mountedRef,
        composerRef,
        messagesRef,
        scroll: {
          nearBottomRef: { current: true },
          scrollToBottom: vi.fn(),
        } as unknown as ReturnType<typeof import('./useThreadScrollPagination').useThreadScrollPagination>,
        modelQueue: modelQueueStub,
        draftBridge: draftBridgeStub,
        queueEditor,
        actionButton: { kind: 'send', disabled: false, labelKey: 'thread.send' },
        attachments: {
          items: [],
          hasUploading: false,
          hasFailed: false,
          readyAttachments: [],
          hasNonReadyItems: () => false,
          beginSubmission: vi.fn(),
          endSubmission: vi.fn(),
          clearAll: vi.fn(),
          clear: vi.fn(),
          replaceItems: vi.fn(),
          addFiles: vi.fn(),
          removeItem: vi.fn(),
          retryItem: vi.fn(),
          itemsRef: { current: [] },
        } as unknown as ReturnType<typeof import('../ComposerAttachments').useComposerAttachments>,
        pendingSend: {
          clientIdRef: pendingSendClientIdRef,
          pendingClientIdRef: pendingSendClientIdRef,
          invalidate: vi.fn(),
          acquire: vi.fn(() => 'c-1'),
          clearIfMatches: vi.fn(),
          markAcked: vi.fn(),
          clear: vi.fn(),
          finish: vi.fn(),
          isActive: vi.fn(() => false),
        } as unknown as ReturnType<typeof import('../useIdempotentSend').useIdempotentSend>,
        isStreaming: false,
        aborting: false,
        setAborting: vi.fn(),
        setSendError,
        resolveSendPayload: async (raw) => ({ text: raw }),
        onSend,
        onAbort: vi.fn(async () => undefined),
        beginSendDispatch,
        endSendDispatch,
        t,
      });

      handleSendRef = submit.handleSubmit;
      handleMutateUnsentRef = queueEditor.handleMutateUnsent;
      return null;
    }

    mount(<Harness />);

    await act(async () => {
      await handleSendRef();
    });
    expect(onSend).not.toHaveBeenCalled();
    expect(beginSendDispatch).not.toHaveBeenCalled();

    await act(async () => {
      await handleMutateUnsentRef({ action: 'retry', clientId: 'u-1', generation: 1 });
    });
    expect(onMutateUnsentInput).not.toHaveBeenCalled();
    expect(beginSendDispatch).not.toHaveBeenCalled();

    queuedModelSwitchesRef.current.clear();

    await act(async () => {
      await handleSendRef();
    });
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(beginSendDispatch).toHaveBeenNthCalledWith(1, 'dev-1::s-1');
    expect(endSendDispatch).toHaveBeenNthCalledWith(1, 'dev-1::s-1');

    await act(async () => {
      await handleMutateUnsentRef({ action: 'retry', clientId: 'u-1', generation: 1 });
    });
    expect(onMutateUnsentInput).toHaveBeenCalledTimes(1);
    expect(beginSendDispatch).toHaveBeenNthCalledWith(2, 'dev-1::s-1');
    expect(endSendDispatch).toHaveBeenNthCalledWith(2, 'dev-1::s-1');
  });

  it('reconciles authoritative state and intent on superseded and immediate cross-engine switches in useActiveThreadCommands', async () => {
    const store = new ThreadSessionStore(true);
    store.setThreadId('dev-1::s-1');
    const thread = makeThread();
    const appliedFields: Array<{
      threadId: string;
      fields: Record<string, unknown>;
      opts?: { authoritative?: boolean };
    }> = [];
    const modelSwitchIntentsByThreadRef = {
      current: new Map<string, ThreadModelSwitchIntent | null>(),
    };
    const modelIntentRevisionRef = { current: 0 };
    const threadIntentRevs = new Map<string, number>();

    const switchSpy = vi.spyOn(api, 'switchThreadModel');
    let commands!: ReturnType<typeof useActiveThreadCommands>;

    function Harness() {
      commands = useActiveThreadCommands({
        activeThread: thread,
        store,
        shared: {
          activeThreadRef: { current: thread },
          threadsRef: { current: [thread] },
          deepLinkThreadRef: { current: null },
          statusModeRef: { current: 'active' },
          setDeepLinkThread: vi.fn(),
          setThreads: vi.fn(),
          setActiveThread: vi.fn(),
        } as unknown as import('../../app/types').AppSharedState,
        session: {
          getSessionModelPatchRev: () => 0,
          getSessionModelFieldRev: () => 0,
          applySessionModelFieldsToThread: (
            targetId: string,
            fields: Record<string, unknown>,
            opts?: { authoritative?: boolean },
          ) => {
            appliedFields.push({ threadId: targetId, fields, opts });
          },
          modelSwitchIntentsByThreadRef,
          modelIntentRevisionRef,
          getThreadModelIntentRev: (targetId: string) => threadIntentRevs.get(targetId) ?? 0,
          bumpThreadModelIntentRev: (targetId: string) => {
            const next = (threadIntentRevs.get(targetId) ?? 0) + 1;
            threadIntentRevs.set(targetId, next);
            return next;
          },
          clearAwaitingTurnStart: vi.fn(),
          armAwaitingTurnStart: vi.fn(),
          loadMessagesForThread: vi.fn(),
        } as unknown as ReturnType<typeof import('../../app/useActiveThreadSession').useActiveThreadSession>,
        sync: {
          scheduleThreadsSync: vi.fn(),
        } as unknown as ReturnType<typeof import('../../app/useThreadsAndSchedulesSync').useThreadsAndSchedulesSync>,
        pendingState: {
          pendingCreationsRef: { current: {} },
        } as unknown as ReturnType<typeof import('../../app/usePendingThreadCreations').usePendingCreationsState>,
        actions: {
          unarchiveAfterSend: vi.fn(),
          findLatestThread: () => thread,
        } as unknown as ReturnType<typeof import('../../app/useThreadActions').useThreadActions>,
        notificationTrackerRef: { current: {} as never },
        unsentRetryTracker: createUnsentRetryTracker(),
      });
      return null;
    }

    mount(<Harness />);

    const supersededIntent: ThreadModelSwitchIntent = {
      targetAgentKind: 'codex',
      model: 'gpt-6.3-astra',
      providerId: 'openai',
      effort: 'high',
      fastMode: false,
    };
    switchSpy.mockResolvedValueOnce({
      deferred: false,
      superseded: true,
      hostPatchedDuringSwitch: true,
      kind: 'set-model',
      intent: supersededIntent,
      intentReconciled: true,
      authoritativeState: {
        agentKind: 'cc',
        model: 'claude-opus-5-5',
        providerId: 'anthropic',
        agentDeviceId: null,
        effort: 'high',
        fastMode: true,
      },
    });

    await act(async () => {
      await commands.handleSwitchModel('dev-1::s-1', {
        targetAgentKind: 'claude-code',
        model: 'claude-sonnet-4-5',
        providerId: 'anthropic',
        effort: 'low',
        fastMode: false,
      });
    });

    expect(store.getSnapshot().modelSwitchIntent).toEqual(supersededIntent);
    expect(appliedFields.at(-1)).toEqual({
      threadId: 'dev-1::s-1',
      fields: {
        agentKind: 'cc',
        model: 'claude-opus-5-5',
        providerId: 'anthropic',
        agentDeviceId: null,
        effort: 'high',
        fastMode: true,
      },
      opts: { authoritative: true },
    });

    switchSpy.mockResolvedValueOnce({
      deferred: false,
      superseded: false,
      kind: 'switch-agent',
      intent: null,
      intentReconciled: true,
      authoritativeState: {
        agentKind: 'codex',
        model: 'gpt-6.3-astra',
        providerId: 'openai',
        agentDeviceId: null,
        effort: 'medium',
        fastMode: false,
      },
    });

    await act(async () => {
      await commands.handleSwitchModel('dev-1::s-1', {
        targetAgentKind: 'codex',
        model: 'gpt-6.3-astra',
        providerId: 'openai',
        effort: 'max',
        fastMode: true,
      });
    });

    expect(store.getSnapshot().modelSwitchIntent).toBeNull();
    expect(appliedFields.at(-1)).toEqual({
      threadId: 'dev-1::s-1',
      fields: {
        agentKind: 'codex',
        model: 'gpt-6.3-astra',
        providerId: 'openai',
        agentDeviceId: null,
        effort: 'medium',
        fastMode: false,
      },
      opts: { authoritative: true },
    });
  });

  it('reconciles superseded intent in useWorkerThreadSession and fences against concurrent agentSwitchIntentCanceled pushes', async () => {
    let runtimeListener: ((event: NaraRuntimeEvent) => void) | null = null;
    vi.spyOn(api, 'subscribeEvents').mockImplementation((cb) => {
      runtimeListener = cb;
      return () => {
        runtimeListener = null;
      };
    });
    vi.spyOn(api, 'peekCachedThreadMessages').mockReturnValue(null);
    vi.spyOn(api, 'peekThreadLiveState').mockReturnValue(null);
    vi.spyOn(api, 'getThreadMessages').mockResolvedValue({
      threadId: 'dev-1::w-1',
      messages: [],
      pendingInteractions: [],
      inTurn: false,
      hasMoreOlder: false,
    });
    vi.spyOn(api, 'getThreadModelSwitchIntent').mockResolvedValue(null);
    vi.spyOn(api, 'subscribeThread').mockResolvedValue(undefined);
    vi.spyOn(api, 'unsubscribeThread').mockResolvedValue(undefined);

    const firstDeferred = createDeferred<SwitchThreadModelResult>();
    const secondDeferred = createDeferred<SwitchThreadModelResult>();
    vi.spyOn(api, 'switchThreadModel')
      .mockReturnValueOnce(firstDeferred.promise)
      .mockReturnValueOnce(secondDeferred.promise);

    const workerThread = makeThread({
      id: 'dev-1::w-1',
      sessionId: 'w-1',
      orcaRole: 'worker',
    });

    let latestSession!: ReturnType<typeof useWorkerThreadSession>;
    function Harness() {
      latestSession = useWorkerThreadSession({
        workerThread,
        enabled: true,
        covered: false,
      });
      return null;
    }

    mount(<Harness />);
    await flushMicrotasks();

    const firstCall = latestSession.onSwitchModel('dev-1::w-1', {
      targetAgentKind: 'codex',
      model: 'gpt-6.3-astra',
      providerId: 'openai',
    });
    await act(async () => {
      firstDeferred.resolve({
        deferred: false,
        superseded: true,
        kind: 'set-model',
        intentReconciled: true,
        intent: {
          targetAgentKind: 'claude-code',
          model: 'claude-opus-5-5',
          providerId: 'anthropic',
        },
      });
      await firstCall;
    });
    expect(latestSession.modelSwitchIntent?.model).toBe('claude-opus-5-5');

    const secondCall = latestSession.onSwitchModel('dev-1::w-1', {
      targetAgentKind: 'codex',
      model: 'gpt-6.3-astra',
      providerId: 'openai',
    });
    act(() => {
      runtimeListener?.({
        type: 'remote-push',
        data: {
          deviceId: 'dev-1',
          channel: 'local-db:sessions:patched',
          payload: {
            sessionId: 'w-1',
            patch: {
              agentSwitchIntentCanceled: true,
            },
          },
        },
      });
    });
    expect(latestSession.modelSwitchIntent).toBeNull();

    await act(async () => {
      secondDeferred.resolve({
        deferred: false,
        superseded: true,
        kind: 'set-model',
        intentReconciled: true,
        intent: {
          targetAgentKind: 'codex',
          model: 'stale-reconciled-model',
          providerId: 'openai',
        },
      });
      await secondCall;
    });
    expect(latestSession.modelSwitchIntent).toBeNull();
  });
});
