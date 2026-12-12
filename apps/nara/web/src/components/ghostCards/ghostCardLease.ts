import {
  PLUGIN_COLLECTION,
  PLUGIN_PAGE_PRIMITIVE,
  type PluginDirectoryRequest,
  type PluginModelPickerRequest,
  type PluginModelSelection,
  type PluginNativeIntent,
  type PluginPageConfirm,
  type PluginPagePoll,
  type RemoteActionInvokeRequest,
  type RemoteActionInvokeResponse,
} from '@cindy/device-link';
import { api } from '../../api';

export interface GhostCardInvokeTransport {
  remoteResourceInvoke: (
    deviceId: string,
    request: RemoteActionInvokeRequest,
  ) => Promise<RemoteActionInvokeResponse | null>;
}

export interface GhostCardLeaseCallbacks {
  onNotification: (text: string) => void;
  onConfirm: (confirm: PluginPageConfirm | null) => void;
  onModelPicker: (picker: PluginModelPickerRequest | null) => void;
  onIntent?: (intent: PluginNativeIntent) => void;
  onDirectoryRequest?: (request: PluginDirectoryRequest) => void;
  onActiveChange?: (active: boolean) => void;
}

export class GhostCardDispatchCancelledError extends Error {
  constructor() {
    super('Dispatch cancelled');
    this.name = 'GhostCardDispatchCancelledError';
  }
}

export interface GhostCardActionDispatchInput {
  sessionId: string;
  callId: string;
  actionId: string;
  revision: string;
  prompt?: string;
  modelSelection?: PluginModelSelection;
  formValues?: Record<string, string>;
  formChange?: boolean;
  formKey?: string;
  mailAttachment?: { url: string; name: string };
  beforeInvoke?: () => { revision: string; formValues?: Record<string, string> } | null;
}

const POLL_INTERVAL_MS = 1000;
const IDLE_CLOSE_MS = 30_000;
const MAX_CONSECUTIVE_POLL_ERRORS = 3;
const LEASE_EXPIRED_ERROR_RE = /NOT_FOUND|INVALID_PARAMS|Plugin page|not found|closed/i;

const defaultTransport: GhostCardInvokeTransport = {
  remoteResourceInvoke: (deviceId, request) => api.remoteResourceInvoke(deviceId, request),
};

function isLeaseExpiredError(error: unknown): boolean {
  if (!error) return false;
  if (typeof error === 'object') {
    const code = (error as { code?: unknown }).code;
    if (code === 'NOT_FOUND' || code === 'INVALID_PARAMS') return true;
    const status = (error as { status?: unknown }).status;
    if (status === 404) return true;
  }
  const message = error instanceof Error ? error.message : String(error);
  return LEASE_EXPIRED_ERROR_RE.test(message);
}

function readInvokeResult(response: RemoteActionInvokeResponse | null): Record<string, unknown> | null {
  if (!response || typeof response !== 'object') return null;
  if (response.result && typeof response.result === 'object' && !Array.isArray(response.result)) {
    return response.result as Record<string, unknown>;
  }
  return null;
}

function invokePluginAction(
  transport: GhostCardInvokeTransport,
  deviceId: string,
  pluginId: string,
  actionId: string,
  input: Record<string, unknown>,
): Promise<RemoteActionInvokeResponse | null> {
  return transport.remoteResourceInvoke(deviceId, {
    collectionId: PLUGIN_COLLECTION,
    resourceRef: {
      collectionId: PLUGIN_COLLECTION,
      kind: 'plugin',
      id: pluginId,
    },
    actionId,
    input,
    client: {
      protocolVersion: 1,
      primitives: [PLUGIN_PAGE_PRIMITIVE],
    },
  });
}

export function createGhostCardLeaseController(params: {
  deviceId: string;
  pluginId: string;
  callbacks: GhostCardLeaseCallbacks;
  transport?: GhostCardInvokeTransport;
}) {
  const { deviceId, pluginId, callbacks, transport = defaultTransport } = params;
  let disposed = false;
  let pageId: string | null = null;
  let opening: Promise<string> | null = null;
  let leaseEpoch = 0;
  let pollTimer: ReturnType<typeof setTimeout> | null = null;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let pollingEpoch: number | null = null;
  let suspended = false;
  let inFlightDispatches = 0;
  let consecutivePollErrors = 0;
  let activeConfirmId: string | null = null;
  let activeConfirm: PluginPageConfirm | null = null;
  let activeModelPickerId: string | null = null;
  const seenNotificationIds = new Set<string>();
  const answeredConfirmIds = new Set<string>();
  const answeredModelPickerIds = new Set<string>();
  const seenIntentIds = new Set<string>();
  const seenDirectoryIds = new Set<string>();
  let sequence = 0;
  let reportedActive = false;

  const syncActive = () => {
    const next = !disposed && (Boolean(pageId) || Boolean(opening) || inFlightDispatches > 0);
    if (next === reportedActive) return;
    reportedActive = next;
    callbacks.onActiveChange?.(next);
  };

  const clearTimers = () => {
    if (pollTimer) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  };

  const clearModals = () => {
    if (activeConfirmId) {
      activeConfirmId = null;
      activeConfirm = null;
      callbacks.onConfirm(null);
    }
    if (activeModelPickerId) {
      activeModelPickerId = null;
      callbacks.onModelPicker(null);
    }
  };

  const invalidateLocalLease = (): string | null => {
    leaseEpoch += 1;
    const droppedPageId = pageId;
    pageId = null;
    pollingEpoch = null;
    consecutivePollErrors = 0;
    answeredConfirmIds.clear();
    answeredModelPickerIds.clear();
    seenIntentIds.clear();
    seenDirectoryIds.clear();
    clearTimers();
    clearModals();
    syncActive();
    return droppedPageId;
  };

  const resetIdleTimer = () => {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
    if (
      !pageId ||
      disposed ||
      suspended ||
      inFlightDispatches > 0 ||
      activeConfirmId ||
      activeModelPickerId
    ) {
      return;
    }
    idleTimer = setTimeout(() => {
      idleTimer = null;
      void close();
    }, IDLE_CLOSE_MS);
  };

  const applyPollResult = (poll: PluginPagePoll | null) => {
    if (!poll || disposed) return;
    const hadActiveModal = Boolean(activeConfirmId || activeModelPickerId);
    let hadActivity = false;
    if (Array.isArray(poll.notifications)) {
      for (const note of poll.notifications) {
        if (!note || typeof note.id !== 'string' || typeof note.text !== 'string') continue;
        if (seenNotificationIds.has(note.id)) continue;
        seenNotificationIds.add(note.id);
        if (note.text.trim()) {
          hadActivity = true;
          callbacks.onNotification(note.text.trim());
        }
      }
    }
    const nextConfirm = Array.isArray(poll.confirms)
      ? (poll.confirms.find(
          (item) => item && typeof item.id === 'string' && !answeredConfirmIds.has(item.id),
        ) ?? null)
      : null;
    const nextConfirmId = nextConfirm?.id ?? null;
    if (nextConfirmId !== activeConfirmId) {
      hadActivity = true;
      activeConfirmId = nextConfirmId;
      activeConfirm = nextConfirm;
      callbacks.onConfirm(nextConfirm);
    }
    const nextPicker = Array.isArray(poll.modelPickers)
      ? (poll.modelPickers.find(
          (item) => item && typeof item.requestId === 'string' && !answeredModelPickerIds.has(item.requestId),
        ) ?? null)
      : null;
    const nextPickerId = nextPicker?.requestId ?? null;
    if (nextPickerId !== activeModelPickerId) {
      hadActivity = true;
      activeModelPickerId = nextPickerId;
      callbacks.onModelPicker(nextPicker);
    }
    if (Array.isArray(poll.intents)) {
      for (const intent of poll.intents) {
        if (!intent || typeof intent.id !== 'string' || seenIntentIds.has(intent.id)) continue;
        seenIntentIds.add(intent.id);
        hadActivity = true;
        callbacks.onIntent?.(intent);
      }
    }
    if (Array.isArray(poll.directories)) {
      for (const directory of poll.directories) {
        if (!directory || typeof directory.id !== 'string' || seenDirectoryIds.has(directory.id)) {
          continue;
        }
        seenDirectoryIds.add(directory.id);
        hadActivity = true;
        callbacks.onDirectoryRequest?.(directory);
      }
    }
    if (Array.isArray(poll.events)) {
      for (const ev of poll.events) {
        if (typeof ev?.sequence === 'number' && ev.sequence > sequence) {
          sequence = ev.sequence;
          hadActivity = true;
        }
      }
    }
    if (activeConfirmId || activeModelPickerId) {
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
    } else if (hadActivity || hadActiveModal) {
      resetIdleTimer();
    }
  };

  const pollOnce = async (): Promise<void> => {
    if (disposed || suspended || !pageId || pollingEpoch === leaseEpoch) return;
    const currentPageId = pageId;
    const currentEpoch = leaseEpoch;
    pollingEpoch = currentEpoch;
    try {
      const response = await invokePluginAction(transport, deviceId, pluginId, 'poll', {
        pageId: currentPageId,
        after: sequence,
      });
      if (disposed || suspended || leaseEpoch !== currentEpoch || pageId !== currentPageId) return;
      consecutivePollErrors = 0;
      const data = readInvokeResult(response) as PluginPagePoll | null;
      applyPollResult(data);
    } catch (error) {
      if (disposed || suspended || leaseEpoch !== currentEpoch || pageId !== currentPageId) return;
      consecutivePollErrors += 1;
      if (isLeaseExpiredError(error)) {
        invalidateLocalLease();
      } else if (consecutivePollErrors >= MAX_CONSECUTIVE_POLL_ERRORS) {
        const droppedPageId = invalidateLocalLease();
        if (droppedPageId) {
          void invokePluginAction(transport, deviceId, pluginId, 'close', {
            pageId: droppedPageId,
          }).catch(() => undefined);
        }
      }
    } finally {
      if (pollingEpoch === currentEpoch) {
        pollingEpoch = null;
      }
      if (
        !disposed &&
        !suspended &&
        leaseEpoch === currentEpoch &&
        pageId === currentPageId &&
        !pollTimer
      ) {
        pollTimer = setTimeout(() => {
          pollTimer = null;
          void pollOnce();
        }, POLL_INTERVAL_MS);
      }
    }
  };

  const schedulePoll = (delayMs = 80) => {
    if (disposed || suspended || !pageId || pollTimer) return;
    pollTimer = setTimeout(() => {
      pollTimer = null;
      void pollOnce();
    }, delayMs);
  };

  const ensureLease = async (): Promise<string> => {
    if (disposed) throw new Error('Lease closed');
    if (pageId) {
      suspended = false;
      resetIdleTimer();
      return pageId;
    }
    if (opening) return opening;
    const openEpoch = leaseEpoch;
    opening = invokePluginAction(transport, deviceId, pluginId, 'open-interaction', {})
      .then((response) => {
        const data = readInvokeResult(response);
        const openedId = typeof data?.pageId === 'string' && data.pageId ? data.pageId : null;
        if (!openedId) throw new Error('Plugin interaction lease unavailable');
        if (disposed || suspended || leaseEpoch !== openEpoch) {
          void invokePluginAction(transport, deviceId, pluginId, 'close', { pageId: openedId }).catch(
            () => undefined,
          );
          throw new Error('Lease closed');
        }
        pageId = openedId;
        consecutivePollErrors = 0;
        sequence = 0;
        syncActive();
        resetIdleTimer();
        schedulePoll(60);
        return openedId;
      })
      .finally(() => {
        opening = null;
        syncActive();
      });
    syncActive();
    return opening;
  };

  const dispatchAction = async (input: GhostCardActionDispatchInput): Promise<void> => {
    suspended = false;
    inFlightDispatches += 1;
    syncActive();
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
    let activePageId: string | null = null;
    try {
      activePageId = await ensureLease();
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
      let invokeRevision = input.revision;
      let invokeFormValues = input.formValues;
      if (input.beforeInvoke) {
        const prepared = input.beforeInvoke();
        if (!prepared) {
          throw new GhostCardDispatchCancelledError();
        }
        invokeRevision = prepared.revision;
        if (prepared.formValues !== undefined) {
          invokeFormValues = prepared.formValues;
        }
      }
      await transport.remoteResourceInvoke(deviceId, {
        collectionId: 'plugin-results',
        resourceRef: {
          collectionId: 'plugin-results',
          kind: 'card',
          id: JSON.stringify([input.sessionId, input.callId]),
        },
        actionId: input.actionId,
        input: {
          revision: invokeRevision,
          pageId: activePageId,
          ...(input.prompt !== undefined ? { prompt: input.prompt } : {}),
          ...(input.modelSelection !== undefined ? { modelSelection: input.modelSelection } : {}),
          ...(invokeFormValues !== undefined ? { formValues: invokeFormValues } : {}),
          ...(input.formChange === true ? { formChange: true } : {}),
          ...(input.formKey ? { formKey: input.formKey } : {}),
          ...(input.mailAttachment ? { mailAttachment: input.mailAttachment } : {}),
        },
        client: {
          protocolVersion: 1,
          primitives: ['plugin-card-actions', 'plugin-card-forms'],
        },
      });
    } finally {
      inFlightDispatches = Math.max(0, inFlightDispatches - 1);
      syncActive();
      if (!disposed && !suspended && pageId) {
        resetIdleTimer();
      }
    }
    if (!disposed && !suspended && activePageId && pageId === activePageId) {
      void pollOnce();
    }
  };

  const answerConfirm = async (id: string, confirmed: boolean): Promise<void> => {
    const activePageId = pageId;
    const currentEpoch = leaseEpoch;
    const prevConfirm = activeConfirm?.id === id ? activeConfirm : null;
    answeredConfirmIds.add(id);
    activeConfirmId = null;
    activeConfirm = null;
    callbacks.onConfirm(null);
    if (!activePageId) return;
    try {
      await invokePluginAction(transport, deviceId, pluginId, 'answer', {
        pageId: activePageId,
        confirmId: id,
        confirmed,
      });
    } catch (error) {
      if (leaseEpoch === currentEpoch && pageId === activePageId) {
        if (isLeaseExpiredError(error)) {
          invalidateLocalLease();
        } else if (!disposed) {
          answeredConfirmIds.delete(id);
          if (prevConfirm && !activeConfirmId) {
            activeConfirmId = id;
            activeConfirm = prevConfirm;
            callbacks.onConfirm(prevConfirm);
          }
        }
      }
      throw error;
    }
    if (!disposed && !suspended && leaseEpoch === currentEpoch && pageId === activePageId) {
      resetIdleTimer();
      void pollOnce();
    }
  };

  const answerModelPicker = async (
    requestId: string,
    route: PluginModelSelection | null,
  ): Promise<void> => {
    const activePageId = pageId;
    const currentEpoch = leaseEpoch;
    if (!activePageId) {
      if (activeModelPickerId === requestId) {
        activeModelPickerId = null;
        callbacks.onModelPicker(null);
      }
      return;
    }
    let response: RemoteActionInvokeResponse | null;
    try {
      response = await invokePluginAction(transport, deviceId, pluginId, 'answer-model-picker', {
        pageId: activePageId,
        requestId,
        route,
      });
    } catch (error) {
      if (isLeaseExpiredError(error) && leaseEpoch === currentEpoch && pageId === activePageId) {
        invalidateLocalLease();
      }
      throw error;
    }
    const result = readInvokeResult(response) as { handled?: unknown; accepted?: unknown } | null;
    if (result && result.handled === true && result.accepted === false) {
      throw new Error('Model picker selection rejected');
    }
    if (leaseEpoch === currentEpoch && pageId === activePageId) {
      answeredModelPickerIds.add(requestId);
      if (activeModelPickerId === requestId) {
        activeModelPickerId = null;
        callbacks.onModelPicker(null);
      }
      if (!disposed && !suspended) {
        resetIdleTimer();
        void pollOnce();
      }
    }
  };

  const ackIntent = async (intentId: string): Promise<void> => {
    const activePageId = pageId;
    if (!activePageId) return;
    await invokePluginAction(transport, deviceId, pluginId, 'intent:ack', {
      pageId: activePageId,
      intentId,
    }).catch(() => undefined);
  };

  const answerDirectory = async (requestId: string, path: string | null): Promise<void> => {
    const activePageId = pageId;
    if (!activePageId) return;
    await invokePluginAction(transport, deviceId, pluginId, 'answer-directory', {
      pageId: activePageId,
      requestId,
      path,
    }).catch(() => undefined);
  };

  const suspend = async (): Promise<void> => {
    suspended = true;
    const closingPageId = invalidateLocalLease();
    if (!closingPageId) return;
    await invokePluginAction(transport, deviceId, pluginId, 'close', {
      pageId: closingPageId,
    }).catch(() => undefined);
  };

  const resume = (): void => {
    if (disposed || !suspended) return;
    suspended = false;
  };

  const close = async (): Promise<void> => {
    const closingPageId = invalidateLocalLease();
    if (!closingPageId) return;
    await invokePluginAction(transport, deviceId, pluginId, 'close', {
      pageId: closingPageId,
    }).catch(() => undefined);
  };

  const dispose = (): void => {
    disposed = true;
    void close();
  };

  return {
    dispatchAction,
    answerConfirm,
    answerModelPicker,
    ackIntent,
    answerDirectory,
    suspend,
    resume,
    close,
    dispose,
  };
}

export type GhostCardLeaseController = ReturnType<typeof createGhostCardLeaseController>;
