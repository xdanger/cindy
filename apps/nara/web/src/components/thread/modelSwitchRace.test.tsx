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
  enqueueCoordinatedModelSwitch,
  isScopedSendDispatchInFlight,
  resetModelSwitchCoordinatorForTests,
} from './modelSwitchCoordinator';
import { useQueuedItemEditor } from './useQueuedItemEditor';
import { useSafetyRefusalRecovery } from './useSafetyRefusalRecovery';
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

  it('guards authoritativeState fields against newer host sessions:patched pushes in both useActiveThreadCommands and useWorkerThreadSession', async () => {
    const store = new ThreadSessionStore(true);
    store.setThreadId('dev-1::s-1');
    const thread = makeThread();
    const activeThreadRef = { current: thread };
    const threadsRef = { current: [thread] };
    const appliedFields: Array<Record<string, unknown>> = [];
    const fieldRevs = new Map<string, number>();
    const bumpField = (field: string) => fieldRevs.set(field, (fieldRevs.get(field) ?? 0) + 1);
    const modelSwitchIntentsByThreadRef = {
      current: new Map<string, ThreadModelSwitchIntent | null>(),
    };
    const modelIntentRevisionRef = { current: 0 };
    const threadIntentRevs = new Map<string, number>();

    const supersededDeferred = createDeferred<SwitchThreadModelResult>();
    const immediateDeferred = createDeferred<SwitchThreadModelResult>();
    vi.spyOn(api, 'switchThreadModel')
      .mockReturnValueOnce(supersededDeferred.promise)
      .mockReturnValueOnce(immediateDeferred.promise);

    let commands!: ReturnType<typeof useActiveThreadCommands>;
    function CommandsHarness() {
      commands = useActiveThreadCommands({
        activeThread: thread,
        store,
        shared: {
          activeThreadRef,
          threadsRef,
          deepLinkThreadRef: { current: null },
          statusModeRef: { current: 'active' },
          setDeepLinkThread: vi.fn(),
          setThreads: vi.fn(),
          setActiveThread: vi.fn(),
        } as unknown as import('../../app/types').AppSharedState,
        session: {
          getSessionModelPatchRev: () => [...fieldRevs.values()].reduce((a, b) => a + b, 0),
          getSessionModelFieldRev: (_targetId: string, field: string) => fieldRevs.get(field) ?? 0,
          applySessionModelFieldsToThread: (
            _targetId: string,
            fields: Record<string, unknown>,
          ) => {
            appliedFields.push(fields);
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
        } as unknown as ReturnType<typeof import('../../app/usePendingThreadCreations').usePendingThreadCreationsState>,
        actions: {
          unarchiveAfterSend: vi.fn(),
          findLatestThread: () => activeThreadRef.current,
        } as unknown as ReturnType<typeof import('../../app/useThreadActions').useThreadActions>,
        notificationTrackerRef: { current: {} as never },
        unsentRetryTracker: createUnsentRetryTracker(),
      });
      return null;
    }

    mount(<CommandsHarness />);

    const supersededCall = commands.handleSwitchModel('dev-1::s-1', {
      targetAgentKind: 'claude-code',
      model: 'claude-sonnet-4-5',
      providerId: 'anthropic',
    });
    bumpField('model');
    bumpField('effort');
    activeThreadRef.current = { ...thread, model: 'claude-haiku-4-5', effort: 'low' };
    threadsRef.current = [activeThreadRef.current];

    let supersededResult!: SwitchThreadModelResult;
    await act(async () => {
      supersededDeferred.resolve({
        deferred: false,
        superseded: true,
        kind: 'set-model',
        intent: null,
        intentReconciled: true,
        authoritativeRoute: {
          agentKind: 'cc',
          model: 'stale-leader-model',
          providerId: 'anthropic',
          agentDeviceId: null,
        },
        authoritativeState: {
          agentKind: 'cc',
          model: 'stale-leader-model',
          providerId: 'anthropic',
          agentDeviceId: null,
          effort: 'high',
          fastMode: true,
        },
      });
      supersededResult = await supersededCall;
    });

    expect(appliedFields).toEqual([
      {
        agentKind: 'cc',
        providerId: 'anthropic',
        agentDeviceId: null,
        fastMode: true,
      },
    ]);
    expect(supersededResult.authoritativeRoute?.model).toBe('claude-haiku-4-5');
    expect(supersededResult.authoritativeState).toEqual({
      agentKind: 'cc',
      providerId: 'anthropic',
      agentDeviceId: null,
      fastMode: true,
    });

    appliedFields.length = 0;
    const immediateCall = commands.handleSwitchModel('dev-1::s-1', {
      targetAgentKind: 'codex',
      model: 'gpt-6.3-astra',
      providerId: 'openai',
      effort: 'max',
      fastMode: true,
    });
    for (const f of ['agentKind', 'model', 'providerId', 'agentDeviceId', 'effort', 'fastMode']) {
      bumpField(f);
    }
    activeThreadRef.current = {
      ...thread,
      agentKind: 'codex',
      model: 'newer-pushed-model',
      providerId: 'openai',
      agentDeviceId: null,
      effort: 'low',
      fastMode: false,
    };
    threadsRef.current = [activeThreadRef.current];

    let immediateResult!: SwitchThreadModelResult;
    await act(async () => {
      immediateDeferred.resolve({
        deferred: false,
        superseded: false,
        kind: 'switch-agent',
        intent: null,
        intentReconciled: true,
        authoritativeState: {
          agentKind: 'codex',
          model: 'stale-rpc-model',
          providerId: 'openai',
          agentDeviceId: null,
          effort: 'medium',
          fastMode: true,
        },
      });
      immediateResult = await immediateCall;
    });

    expect(appliedFields).toEqual([]);
    expect(immediateResult.authoritativeState).toBeUndefined();
    expect(immediateResult.authoritativeRoute?.model).toBe('newer-pushed-model');

    let workerListener: ((event: NaraRuntimeEvent) => void) | null = null;
    vi.spyOn(api, 'subscribeEvents').mockImplementation((cb) => {
      workerListener = cb;
      return () => {
        workerListener = null;
      };
    });
    vi.spyOn(api, 'peekCachedThreadMessages').mockReturnValue(null);
    vi.spyOn(api, 'peekThreadLiveState').mockReturnValue(null);
    vi.spyOn(api, 'getThreadMessages').mockResolvedValue({
      threadId: 'dev-1::w-2',
      messages: [],
      pendingInteractions: [],
      inTurn: false,
      hasMoreOlder: false,
    });
    vi.spyOn(api, 'getThreadModelSwitchIntent').mockResolvedValue(null);
    vi.spyOn(api, 'subscribeThread').mockResolvedValue(undefined);
    vi.spyOn(api, 'unsubscribeThread').mockResolvedValue(undefined);

    const workerDeferred = createDeferred<SwitchThreadModelResult>();
    vi.spyOn(api, 'switchThreadModel').mockReturnValueOnce(workerDeferred.promise);
    const workerThread = makeThread({ id: 'dev-1::w-2', sessionId: 'w-2', orcaRole: 'worker' });
    let workerSession!: ReturnType<typeof useWorkerThreadSession>;
    function WorkerHarness() {
      workerSession = useWorkerThreadSession({
        workerThread,
        enabled: true,
        covered: false,
      });
      return null;
    }

    mount(<WorkerHarness />);
    await flushMicrotasks();

    const workerCall = workerSession.onSwitchModel('dev-1::w-2', {
      targetAgentKind: 'codex',
      model: 'gpt-6.3-astra',
      providerId: 'openai',
    });
    act(() => {
      workerListener?.({
        type: 'remote-push',
        data: {
          deviceId: 'dev-1',
          channel: 'local-db:sessions:patched',
          payload: {
            sessionId: 'w-2',
            patch: { model: 'worker-pushed-model', effort: 'low' },
          },
        },
      });
    });

    let workerRes!: SwitchThreadModelResult;
    await act(async () => {
      workerDeferred.resolve({
        deferred: false,
        superseded: true,
        kind: 'set-model',
        intent: null,
        intentReconciled: true,
        authoritativeRoute: {
          agentKind: 'cc',
          model: 'stale-worker-model',
          providerId: 'anthropic',
          agentDeviceId: null,
        },
        authoritativeState: {
          agentKind: 'cc',
          model: 'stale-worker-model',
          providerId: 'anthropic',
          agentDeviceId: null,
          effort: 'high',
          fastMode: true,
        },
      });
      workerRes = await workerCall;
    });

    expect(workerRes.authoritativeRoute?.model).toBe('worker-pushed-model');
    expect(workerRes.authoritativeState).toEqual({
      agentKind: 'cc',
      providerId: 'anthropic',
      agentDeviceId: null,
      fastMode: true,
    });
    expect(workerSession.workerThread).toMatchObject({
      model: 'worker-pushed-model',
      effort: 'low',
      fastMode: true,
    });
  });

  it('fences model switches behind in-flight input-error retries in useSafetyRefusalRecovery and preserves retry failures', async () => {
    const scope = 'global:u1';
    const tid = 'dev-1::s-1';
    const retryDeferred = createDeferred<void>();
    const retryRejectDeferred = createDeferred<void>();
    const onRetryInputError = vi
      .fn<() => Promise<void>>()
      .mockReturnValueOnce(retryDeferred.promise)
      .mockReturnValueOnce(retryRejectDeferred.promise);
    const onSwitchModel = vi.fn(
      async (): Promise<SwitchThreadModelResult> => ({
        deferred: false,
        superseded: false,
        kind: 'set-model',
        intent: null,
      }),
    );

    let latestQueue!: ReturnType<typeof useThreadModelSwitchQueue>;
    let latestRecovery!: ReturnType<typeof useSafetyRefusalRecovery>;
    let latestSendError: string | null = null;
    const t = (key: MessageKey) => `i18n:${key}`;

    function Harness() {
      const thread = makeThread();
      const [sendError, setSendError] = useState<string | null>(null);
      latestSendError = sendError;
      const activeThreadIdRef = useRef(thread.id);
      const mountedRef = useRef(true);
      const tRef = useRef(t);
      const begin = (id: string) => beginScopedSendDispatch(scope, id);
      const end = (id: string) => endScopedSendDispatch(scope, id);
      latestQueue = useThreadModelSwitchQueue({
        accountScope: scope,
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
        isSendDispatchInFlight: (id) => isScopedSendDispatchInFlight(scope, id),
        setSendError,
        tRef,
      });
      latestRecovery = useSafetyRefusalRecovery({
        accountScope: scope,
        activeThread: thread,
        mountedRef,
        inputProjection: {
          pendingQueue: [],
          queuePaused: false,
          turnInProgress: false,
          error: 'Temporary error',
          errorRetryText: 'hello',
          recoveryClientId: 'r-1',
        },
        modelSwitchIntent: null,
        isStreaming: false,
        inTurn: false,
        awaitingTurnStart: false,
        autoContinueWaitActive: false,
        acceptsInput: true,
        canSwitchModel: latestQueue.canSwitchModel,
        catalogItems: latestQueue.modelCatalog.allItems,
        catalogSources: latestQueue.modelCatalog.sources,
        hideComposerForInteraction: false,
        modelPickerOpen: false,
        setModelPickerOpen: vi.fn(),
        setPermissionPickerOpen: vi.fn(),
        optimisticModelSelection: latestQueue.optimisticModelSelection,
        hasPendingModelSwitch: latestQueue.hasPendingModelSwitch,
        onRetryInputError,
        beginSendDispatch: begin,
        endSendDispatch: end,
        setSendError,
        tRef,
      });
      return null;
    }

    mount(<Harness />);
    const codexSelection: ModelSelectionState = {
      itemId: 'model:openai:gpt-6.3-astra',
      harness: 'codex',
      effort: 'high',
      speed: false,
    };

    act(() => {
      latestRecovery.onRetryInputError('r-1');
    });
    expect(isScopedSendDispatchInFlight(scope, tid)).toBe(true);

    act(() => {
      latestQueue.handleSelectModel(codexSelection);
    });
    await flushMicrotasks();
    expect(onSwitchModel).not.toHaveBeenCalled();

    await act(async () => {
      retryDeferred.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    await flushMicrotasks();
    expect(isScopedSendDispatchInFlight(scope, tid)).toBe(false);
    expect(onSwitchModel).toHaveBeenCalledTimes(1);

    act(() => {
      latestRecovery.onRetryInputError('r-1');
    });
    act(() => {
      latestQueue.handleSelectModel(codexSelection);
    });
    expect(onSwitchModel).toHaveBeenCalledTimes(1);

    await act(async () => {
      retryRejectDeferred.reject(new Error('retry transport failed'));
      await Promise.resolve();
      await Promise.resolve();
    });
    await flushMicrotasks();
    expect(isScopedSendDispatchInFlight(scope, tid)).toBe(false);
    expect(onSwitchModel).toHaveBeenCalledTimes(2);
    expect(latestSendError).toBe('retry transport failed');
  });

  it('exposes coordinated pending state to remounted composers and aborts delayed switches when live runtime auth scope changes', async () => {
    const scopeA = 'global:u1';
    const tid = 'dev-1::s-1';
    let liveAuthUserId: string | null = 'u1';
    vi.spyOn(api, 'getStateSnapshot').mockImplementation(
      () =>
        ({
          auth: {
            authenticated: liveAuthUserId !== null,
            region: 'global',
            user: liveAuthUserId ? { id: liveAuthUserId } : null,
          },
        }) as unknown as ReturnType<typeof api.getStateSnapshot>,
    );

    const switchDeferred = createDeferred<SwitchThreadModelResult>();
    const onSwitchModel = vi
      .fn<(threadId: string, payload: SwitchThreadModelPayload) => Promise<SwitchThreadModelResult>>()
      .mockReturnValueOnce(switchDeferred.promise)
      .mockResolvedValue({
        deferred: false,
        superseded: false,
        kind: 'set-model',
        intent: null,
      });
    const onSetPermissionMode = vi.fn(async () => undefined);

    let latestQueue!: ReturnType<typeof useThreadModelSwitchQueue>;
    const t = (key: MessageKey) => `i18n:${key}`;
    function Harness(props: { accountScope: string }) {
      const thread = makeThread();
      const [, setSendError] = useState<string | null>(null);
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
        onSetPermissionMode,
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

    mount(<Harness accountScope={scopeA} />);
    beginScopedSendDispatch(scopeA, tid);
    act(() => {
      latestQueue.handleSelectModel(opusSelection);
    });
    const firstRoot = roots.pop()!;
    act(() => firstRoot.unmount());

    mount(<Harness accountScope={scopeA} />);
    expect(latestQueue.switchingModel).toBe(true);
    expect(latestQueue.canSwitchPermission).toBe(false);
    expect(latestQueue.optimisticModelSelection).toEqual(opusSelection);

    act(() => {
      endScopedSendDispatch(scopeA, tid);
    });
    await flushMicrotasks();
    expect(onSwitchModel).toHaveBeenCalledTimes(1);
    expect(latestQueue.switchingModel).toBe(true);
    expect(latestQueue.optimisticModelSelection).toEqual(opusSelection);

    await act(async () => {
      switchDeferred.resolve({
        deferred: false,
        superseded: false,
        kind: 'set-model',
        intent: null,
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    await flushMicrotasks();
    expect(latestQueue.switchingModel).toBe(false);
    expect(latestQueue.canSwitchPermission).toBe(true);
    expect(latestQueue.optimisticModelSelection).toBeNull();

    beginScopedSendDispatch(scopeA, tid);
    act(() => {
      latestQueue.handleSelectModel(opusSelection);
    });
    const secondRoot = roots.pop()!;
    act(() => secondRoot.unmount());

    liveAuthUserId = 'u2';
    await act(async () => {
      endScopedSendDispatch(scopeA, tid);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onSwitchModel).toHaveBeenCalledTimes(1);
  });

  it('reconciles worker model overrides across A->B->A navigation for roster refreshes, background patches, fresh session loads, and late-read fencing', async () => {
    let runtimeListener: ((event: NaraRuntimeEvent) => void) | null = null;
    vi.spyOn(api, 'subscribeEvents').mockImplementation((cb) => {
      runtimeListener = cb;
      return () => {
        runtimeListener = null;
      };
    });
    vi.spyOn(api, 'peekCachedThreadMessages').mockReturnValue(null);
    vi.spyOn(api, 'peekThreadLiveState').mockReturnValue(null);
    vi.spyOn(api, 'getCachedThreadMessages').mockResolvedValue(null);
    vi.spyOn(api, 'getThreadInputProjection').mockResolvedValue(null);
    vi.spyOn(api, 'getThreadModelSwitchIntent').mockResolvedValue(null);
    vi.spyOn(api, 'subscribeThread').mockResolvedValue(undefined);
    vi.spyOn(api, 'unsubscribeThread').mockResolvedValue(undefined);

    let sessionByThread: Record<string, Record<string, unknown> | undefined> = {};
    let sessionKnownByThread: Record<string, boolean | undefined> = {};
    let pendingReadForA: ReturnType<
      typeof createDeferred<{
        threadId: string;
        session?: Record<string, unknown>;
        sessionKnown?: boolean;
        messages: [];
        pendingInteractions: [];
        inTurn: false;
        hasMoreOlder: false;
      }>
    > | null = null;

    vi.spyOn(api, 'getThreadMessages').mockImplementation((targetId) => {
      if (targetId === 'dev-1::w-a' && pendingReadForA) {
        const d = pendingReadForA;
        pendingReadForA = null;
        return d.promise;
      }
      return Promise.resolve({
        threadId: targetId,
        ...(sessionByThread[targetId] ? { session: sessionByThread[targetId] } : {}),
        ...(sessionKnownByThread[targetId] !== undefined
          ? { sessionKnown: sessionKnownByThread[targetId] }
          : { sessionKnown: true }),
        messages: [],
        pendingInteractions: [],
        inTurn: false,
        hasMoreOlder: false,
      });
    });

    vi.spyOn(api, 'switchThreadModel').mockResolvedValue({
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
        effort: 'high',
        fastMode: false,
      },
    });

    const workerABase = makeThread({
      id: 'dev-1::w-a',
      sessionId: 'w-a',
      orcaRole: 'worker',
      agentKind: 'cc',
      model: 'claude-sonnet-4-5',
      providerId: 'anthropic',
      effort: 'medium',
      fastMode: false,
    });
    const workerB = makeThread({
      id: 'dev-1::w-b',
      sessionId: 'w-b',
      orcaRole: 'worker',
      agentKind: 'cc',
      model: 'claude-sonnet-4-5',
      providerId: 'anthropic',
      effort: 'medium',
      fastMode: false,
    });

    let latestSession!: ReturnType<typeof useWorkerThreadSession>;
    function WorkerHarness(props: { thread: UnifiedThread }) {
      latestSession = useWorkerThreadSession({
        workerThread: props.thread,
        enabled: true,
        controllerOnline: true,
        covered: false,
      });
      return null;
    }

    const view = mount(<WorkerHarness thread={workerABase} />);
    await flushMicrotasks();

    await act(async () => {
      await latestSession.onSwitchModel('dev-1::w-a', {
        targetAgentKind: 'codex',
        model: 'gpt-6.3-astra',
        providerId: 'openai',
        effort: 'high',
        fastMode: false,
      });
    });
    expect(latestSession.workerThread).toMatchObject({
      agentKind: 'codex',
      providerId: 'openai',
      model: 'gpt-6.3-astra',
      effort: 'high',
    });

    view.rerender(<WorkerHarness thread={workerB} />);
    await flushMicrotasks();

    act(() => {
      runtimeListener?.({
        type: 'remote-push',
        data: {
          deviceId: 'dev-1',
          channel: 'local-db:sessions:patched',
          payload: {
            sessionId: 'w-a',
            patch: {
              agentKind: 'cc',
              model: 'claude-opus-5-5',
              providerId: 'anthropic',
              effort: 'low',
            },
          },
        },
      });
    });

    sessionByThread['dev-1::w-a'] = {
      agentKind: 'cc',
      model: 'claude-opus-5-5',
      providerId: 'anthropic',
      effort: 'low',
      fastMode: false,
    };
    view.rerender(<WorkerHarness thread={workerABase} />);
    expect(latestSession.workerThread).toMatchObject({
      agentKind: 'cc',
      providerId: 'anthropic',
      model: 'claude-opus-5-5',
      effort: 'low',
    });
    await flushMicrotasks();

    await act(async () => {
      await latestSession.onSwitchModel('dev-1::w-a', {
        targetAgentKind: 'codex',
        model: 'gpt-6.3-astra',
        providerId: 'openai',
        effort: 'high',
        fastMode: false,
      });
    });
    expect(latestSession.workerThread).toMatchObject({
      agentKind: 'codex',
      providerId: 'openai',
      model: 'gpt-6.3-astra',
      effort: 'high',
    });

    view.rerender(<WorkerHarness thread={workerB} />);
    await flushMicrotasks();

    const workerARefreshed = {
      ...workerABase,
      agentKind: 'cc',
      model: 'claude-haiku-4-5',
      providerId: 'anthropic',
      effort: 'medium',
    };
    sessionByThread['dev-1::w-a'] = {
      agentKind: 'cc',
      model: 'claude-haiku-4-5',
      providerId: 'anthropic',
      effort: 'medium',
      fastMode: false,
    };
    view.rerender(<WorkerHarness thread={workerARefreshed} />);
    expect(latestSession.workerThread).toMatchObject({
      agentKind: 'cc',
      providerId: 'anthropic',
      model: 'claude-haiku-4-5',
      effort: 'medium',
    });
    await flushMicrotasks();

    await act(async () => {
      await latestSession.onSwitchModel('dev-1::w-a', {
        targetAgentKind: 'codex',
        model: 'gpt-6.3-astra',
        providerId: 'openai',
        effort: 'high',
        fastMode: false,
      });
    });
    expect(latestSession.workerThread?.model).toBe('gpt-6.3-astra');

    view.rerender(<WorkerHarness thread={workerB} />);
    await flushMicrotasks();

    sessionKnownByThread['dev-1::w-a'] = false;
    sessionByThread['dev-1::w-a'] = {
      agentKind: 'cc',
      model: 'claude-haiku-4-5',
      providerId: 'anthropic',
      effort: 'medium',
      fastMode: false,
    };
    view.rerender(<WorkerHarness thread={workerARefreshed} />);
    await flushMicrotasks();
    expect(latestSession.workerThread).toMatchObject({
      agentKind: 'codex',
      providerId: 'openai',
      model: 'gpt-6.3-astra',
      effort: 'high',
    });

    view.rerender(<WorkerHarness thread={workerB} />);
    await flushMicrotasks();

    sessionKnownByThread['dev-1::w-a'] = true;
    view.rerender(<WorkerHarness thread={workerARefreshed} />);
    await flushMicrotasks();
    expect(latestSession.workerThread).toMatchObject({
      agentKind: 'cc',
      providerId: 'anthropic',
      model: 'claude-haiku-4-5',
      effort: 'medium',
    });

    view.rerender(<WorkerHarness thread={workerB} />);
    await flushMicrotasks();

    const lateRead = createDeferred<{
      threadId: string;
      session?: Record<string, unknown>;
      sessionKnown?: boolean;
      messages: [];
      pendingInteractions: [];
      inTurn: false;
      hasMoreOlder: false;
    }>();
    pendingReadForA = lateRead;
    view.rerender(<WorkerHarness thread={workerARefreshed} />);

    await act(async () => {
      await latestSession.onSwitchModel('dev-1::w-a', {
        targetAgentKind: 'codex',
        model: 'gpt-6.3-astra',
        providerId: 'openai',
        effort: 'high',
        fastMode: false,
      });
    });
    expect(latestSession.workerThread).toMatchObject({
      agentKind: 'codex',
      providerId: 'openai',
      model: 'gpt-6.3-astra',
      effort: 'high',
    });

    await act(async () => {
      lateRead.resolve({
        threadId: 'dev-1::w-a',
        sessionKnown: true,
        session: {
          agentKind: 'cc',
          model: 'claude-haiku-4-5',
          providerId: 'anthropic',
          effort: 'medium',
          fastMode: false,
        },
        messages: [],
        pendingInteractions: [],
        inTurn: false,
        hasMoreOlder: false,
      });
      await Promise.resolve();
    });
    await flushMicrotasks();
    expect(latestSession.workerThread).toMatchObject({
      agentKind: 'codex',
      providerId: 'openai',
      model: 'gpt-6.3-astra',
      effort: 'high',
    });

    view.rerender(<WorkerHarness thread={workerB} />);
    await flushMicrotasks();

    const staleRosterRead = createDeferred<{
      threadId: string;
      session?: Record<string, unknown>;
      sessionKnown?: boolean;
      messages: [];
      pendingInteractions: [];
      inTurn: false;
      hasMoreOlder: false;
    }>();
    pendingReadForA = staleRosterRead;
    view.rerender(<WorkerHarness thread={workerARefreshed} />);

    const workerANewerRoster = {
      ...workerABase,
      agentKind: 'cc',
      model: 'claude-opus-5-5',
      providerId: 'anthropic',
      effort: 'high',
    };
    view.rerender(<WorkerHarness thread={workerANewerRoster} />);

    await act(async () => {
      staleRosterRead.resolve({
        threadId: 'dev-1::w-a',
        sessionKnown: true,
        session: {
          agentKind: 'cc',
          model: 'claude-haiku-4-5',
          providerId: 'anthropic',
          effort: 'medium',
          fastMode: false,
        },
        messages: [],
        pendingInteractions: [],
        inTurn: false,
        hasMoreOlder: false,
      });
      await Promise.resolve();
    });
    await flushMicrotasks();
    expect(latestSession.workerThread).toMatchObject({
      agentKind: 'cc',
      providerId: 'anthropic',
      model: 'claude-opus-5-5',
      effort: 'high',
    });
  });

  it('rejects queued switches when live runtime already switched accounts, delivers terminal errors to remounted composers, and preserves worker pending intents across A->B navigation', async () => {
    const scopeA = 'global:u1';
    const tid = 'dev-1::s-1';
    let liveAuthUserId: string | null = 'u2';
    vi.spyOn(api, 'getStateSnapshot').mockImplementation(
      () =>
        ({
          auth: {
            authenticated: liveAuthUserId !== null,
            region: 'global',
            user: liveAuthUserId ? { id: liveAuthUserId } : null,
          },
        }) as unknown as ReturnType<typeof api.getStateSnapshot>,
    );

    const switchDeferred = createDeferred<SwitchThreadModelResult>();
    const onSwitchModel = vi
      .fn<(threadId: string, payload: SwitchThreadModelPayload) => Promise<SwitchThreadModelResult>>()
      .mockReturnValueOnce(switchDeferred.promise)
      .mockRejectedValueOnce(new Error('delayed switch rejected'));
    const onSetPermissionMode = vi.fn(async () => undefined);

    let latestQueue!: ReturnType<typeof useThreadModelSwitchQueue>;
    let latestSendError: string | null = null;
    let setLatestSendError!: React.Dispatch<React.SetStateAction<string | null>>;
    const t = (key: MessageKey) => `i18n:${key}`;
    function ComposerHarness(props: { accountScope: string }) {
      const thread = makeThread();
      const [sendError, setSendError] = useState<string | null>(null);
      latestSendError = sendError;
      setLatestSendError = setSendError;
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
        onSetPermissionMode,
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

    mount(<ComposerHarness accountScope={scopeA} />);
    beginScopedSendDispatch(scopeA, tid);
    act(() => {
      latestQueue.handleSelectModel(opusSelection);
    });
    await act(async () => {
      endScopedSendDispatch(scopeA, tid);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onSwitchModel).toHaveBeenCalledTimes(0);

    liveAuthUserId = 'u1';
    beginScopedSendDispatch(scopeA, tid);
    act(() => {
      latestQueue.handleSelectModel(opusSelection);
    });
    const firstRoot = roots.pop()!;
    act(() => firstRoot.unmount());

    mount(<ComposerHarness accountScope={scopeA} />);
    act(() => {
      endScopedSendDispatch(scopeA, tid);
    });
    await flushMicrotasks();
    expect(onSwitchModel).toHaveBeenCalledTimes(1);

    await act(async () => {
      switchDeferred.resolve({
        deferred: false,
        superseded: true,
        kind: 'set-model',
        intent: null,
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    await flushMicrotasks();
    expect(latestSendError).toBe('i18n:thread.modelSwitchSuperseded');

    beginScopedSendDispatch(scopeA, tid);
    act(() => {
      latestQueue.handleSelectModel(opusSelection);
    });
    const secondRoot = roots.pop()!;
    act(() => secondRoot.unmount());

    mount(<ComposerHarness accountScope={scopeA} />);
    act(() => {
      setLatestSendError('send delivery failed');
      endScopedSendDispatch(scopeA, tid);
    });
    await flushMicrotasks();
    expect(onSwitchModel).toHaveBeenCalledTimes(2);
    expect(latestSendError).toBe('send delivery failed');

    const stagedIntent: ThreadModelSwitchIntent = {
      targetAgentKind: 'codex',
      model: 'gpt-6.3-astra',
      providerId: 'openai',
      agentDeviceId: null,
      effort: 'high',
      fastMode: false,
      preparation: 'ready',
      stage: 'staged',
    };
    vi.spyOn(api, 'subscribeEvents').mockReturnValue(() => undefined);
    vi.spyOn(api, 'peekCachedThreadMessages').mockReturnValue(null);
    vi.spyOn(api, 'peekThreadLiveState').mockReturnValue(null);
    vi.spyOn(api, 'getCachedThreadMessages').mockResolvedValue(null);
    vi.spyOn(api, 'getThreadInputProjection').mockResolvedValue(null);
    vi.spyOn(api, 'subscribeThread').mockResolvedValue(undefined);
    vi.spyOn(api, 'unsubscribeThread').mockResolvedValue(undefined);
    vi.spyOn(api, 'getThreadMessages').mockResolvedValue({
      threadId: 'dev-1::w-a',
      messages: [],
      pendingInteractions: [],
      inTurn: false,
      hasMoreOlder: false,
    });
    vi.spyOn(api, 'getThreadModelSwitchIntent').mockImplementation((targetId) =>
      Promise.resolve(targetId === 'dev-1::w-a' ? stagedIntent : null),
    );
    const workerSwitchSpy = vi.spyOn(api, 'switchThreadModel').mockResolvedValue({
      deferred: false,
      superseded: false,
      kind: 'set-model',
      intent: null,
      intentReconciled: true,
    });

    const workerA = makeThread({
      id: 'dev-1::w-a',
      sessionId: 'w-a',
      orcaRole: 'worker',
      agentKind: 'cc',
      model: 'claude-sonnet-4-5',
      providerId: 'anthropic',
      effort: 'medium',
      fastMode: false,
    });
    const workerB = makeThread({
      id: 'dev-1::w-b',
      sessionId: 'w-b',
      orcaRole: 'worker',
      agentKind: 'cc',
      model: 'claude-sonnet-4-5',
      providerId: 'anthropic',
      effort: 'medium',
      fastMode: false,
    });

    let workerSession!: ReturnType<typeof useWorkerThreadSession>;
    function WorkerIntentHarness(props: { thread: UnifiedThread }) {
      workerSession = useWorkerThreadSession({
        workerThread: props.thread,
        enabled: true,
        controllerOnline: true,
        covered: false,
      });
      return null;
    }

    const workerView = mount(<WorkerIntentHarness thread={workerA} />);
    await flushMicrotasks();
    expect(workerSession.modelSwitchIntent).toEqual(stagedIntent);

    workerView.rerender(<WorkerIntentHarness thread={workerB} />);
    await flushMicrotasks();

    await act(async () => {
      await workerSession.onSwitchModel('dev-1::w-a', {
        targetAgentKind: 'claude-code',
        model: 'claude-sonnet-4-5',
        providerId: 'anthropic',
        effort: 'medium',
        fastMode: false,
      });
    });
    expect(workerSwitchSpy).toHaveBeenCalledWith(
      'dev-1::w-a',
      expect.objectContaining({ model: 'claude-sonnet-4-5' }),
      expect.objectContaining({ pendingIntent: stagedIntent }),
    );

    const intentPrefetchDeferred = createDeferred<ThreadModelSwitchIntent | null>();
    vi.spyOn(api, 'getThreadModelSwitchIntent').mockImplementationOnce(
      () => intentPrefetchDeferred.promise,
    );
    const abortedSwitch = workerSession.onSwitchModel('dev-1::w-a', {
      targetAgentKind: 'claude-code',
      model: 'claude-sonnet-4-5',
      providerId: 'anthropic',
      effort: 'medium',
      fastMode: false,
    });
    await Promise.resolve();
    liveAuthUserId = 'u2';
    intentPrefetchDeferred.resolve(stagedIntent);
    await expect(abortedSwitch).resolves.toMatchObject({ kind: 'noop' });
    expect(workerSwitchSpy).toHaveBeenCalledTimes(1);

    liveAuthUserId = 'u1';
    const slowReturnIntent = createDeferred<ThreadModelSwitchIntent | null>();
    vi.spyOn(api, 'getThreadModelSwitchIntent')
      .mockResolvedValueOnce(stagedIntent)
      .mockImplementationOnce(() => slowReturnIntent.promise);
    workerView.rerender(<WorkerIntentHarness thread={workerA} />);
    await flushMicrotasks();
    expect(workerSession.modelSwitchIntent).toEqual(stagedIntent);

    beginScopedSendDispatch(scopeA, 'dev-1::w-a');
    enqueueCoordinatedModelSwitch({
      accountScope: scopeA,
      threadId: 'dev-1::w-a',
      delayedBehindSend: true,
      execute: async () => undefined,
    });
    workerView.rerender(<WorkerIntentHarness thread={workerB} />);
    await flushMicrotasks();
    workerView.rerender(<WorkerIntentHarness thread={workerA} />);
    expect(workerSession.modelSwitchIntent).toEqual(stagedIntent);
    await act(async () => {
      await workerSession.onSwitchModel('dev-1::w-a', {
        targetAgentKind: 'claude-code',
        model: 'claude-sonnet-4-5',
        providerId: 'anthropic',
        effort: 'medium',
        fastMode: false,
      });
    });
    expect(workerSwitchSpy).toHaveBeenLastCalledWith(
      'dev-1::w-a',
      expect.objectContaining({ model: 'claude-sonnet-4-5' }),
      expect.objectContaining({ pendingIntent: stagedIntent }),
    );
    slowReturnIntent.resolve(null);
    endScopedSendDispatch(scopeA, 'dev-1::w-a');
    await flushMicrotasks();

    const supersededSwitchDeferred = createDeferred<SwitchThreadModelResult>();
    workerSwitchSpy.mockImplementationOnce(() => supersededSwitchDeferred.promise);
    const inFlightSuperseded = workerSession.onSwitchModel('dev-1::w-a', {
      targetAgentKind: 'codex',
      model: 'gpt-6.3-astra',
      providerId: 'openai',
      effort: 'high',
      fastMode: false,
    });
    await Promise.resolve();
    const workerANewerRoster = {
      ...workerA,
      agentKind: 'cc',
      model: 'claude-opus-5-5',
      providerId: 'anthropic',
      effort: 'high',
    };
    workerView.rerender(<WorkerIntentHarness thread={workerANewerRoster} />);
    await act(async () => {
      supersededSwitchDeferred.resolve({
        deferred: false,
        superseded: true,
        kind: 'switch-agent',
        intent: null,
        intentReconciled: true,
        authoritativeState: {
          agentKind: 'cc',
          model: 'claude-sonnet-4-5',
          providerId: 'anthropic',
          agentDeviceId: null,
          effort: 'medium',
          fastMode: false,
        },
      });
      await inFlightSuperseded;
    });
    expect(workerSession.workerThread).toMatchObject({
      agentKind: 'cc',
      providerId: 'anthropic',
      model: 'claude-opus-5-5',
      effort: 'high',
    });
  });
});
