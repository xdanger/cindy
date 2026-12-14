import { api } from '../../api';
import { classifySyncErrorCode } from '../../diagnosticsClassifiers';
import { randomUuid } from '../../net/browserCrypto';
import { extractErrorCode } from '../../net/channelErrors';
import { isUncertainDeliveryError } from '../../net/tabSyncHub';
import { isLocalControllerNotReadyError } from '../../net/threadAggregator/normalize';
import { asRecord } from '../../record';
import { parseThreadKey } from '../../threadKey';
import type { ThreadViewProps } from './types';

const retryable = new Set([
  'SYNC_OFFLINE', 'SYNC_LINK_CLOSED', 'SYNC_NOT_CONNECTED', 'SYNC_TIMEOUT',
  'SYNC_PEER_RESET', 'SYNC_NETWORK_ERROR', 'SYNC_BACKPRESSURE',
]);

const retryableRawCodes = new Set(['LEADER_CHANGED_BEFORE_DISPATCH', 'LEADER_CHANGED']);

const MAX_RETRIES = 3;

interface QueueEditUnlockHandle {
  release: () => void;
  finish: () => void;
}

const activeUnlocks = new Map<string, QueueEditUnlockHandle>();

export function beginQueueEditLock(
  threadId: string,
  clientId: string,
  scope: string,
  setLock: NonNullable<ThreadViewProps['onSetQueuedInputEditLock']>,
) {
  const editLockId = randomUuid();
  const acquisition = setLock(threadId, clientId, true, { editLockId });
  const cleanup = queueEditUnlock(threadId, clientId, scope, setLock, editLockId, acquisition);
  return { threadId, acquisition, editLockId, ...cleanup };
}

export function queueEditUnlock(
  threadId: string,
  clientId: string,
  scope: string,
  setLock: NonNullable<ThreadViewProps['onSetQueuedInputEditLock']>,
  editLockId: string,
  acquisition?: ReturnType<typeof setLock>,
): QueueEditUnlockHandle {
  const key = `${scope}\u0000${threadId}\u0000${clientId}\u0000${editLockId}`;
  const existing = activeUnlocks.get(key);
  if (existing) return existing;

  const deviceId = parseThreadKey(threadId)?.executorId;
  let finished = false;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let attempts = 0;
  let linkAcceptWakes = 0;
  let projectionWakes = 0;
  let acknowledged = !acquisition;
  let releasing = false;
  let inFlight = false;
  let pending = false;
  let externalReadyDuringFlight = false;

  const unsubscribe = api.subscribeEvents((event) => {
    if (event.type === 'auth') {
      if (!event.data.authenticated || scope !== `${event.data.region}:${event.data.user?.id}`) finish();
      return;
    }
    if (event.type === 'thread-live-state') {
      if (
        pending &&
        !inFlight &&
        !retryTimer &&
        projectionWakes < MAX_RETRIES &&
        event.data.threadId === threadId &&
        event.data.inputProjection?.queueEditLocks?.includes(clientId)
      ) {
        projectionWakes++;
        void unlock();
      }
      return;
    }
    const data = asRecord(event.data);
    const isExternalReady =
      (event.type === 'presence' && data?.deviceId === deviceId && data?.becameConnectable === true) ||
      (event.type === 'status' && data?.status === 'online') ||
      event.type === 'tab-leadership';
    const isLinkAccept = event.type === 'link-accept' && data?.deviceId === deviceId;
    if (!isExternalReady && !isLinkAccept) return;
    if (inFlight) {
      if (isExternalReady) externalReadyDuringFlight = true;
      return;
    }
    if (!pending) return;
    if (isExternalReady) {
      attempts = 0;
      linkAcceptWakes = 0;
      projectionWakes = 0;
      void unlock();
      return;
    }
    if (linkAcceptWakes < MAX_RETRIES) {
      linkAcceptWakes++;
      void unlock();
    }
  });

  function finish() {
    if (finished) return;
    finished = true;
    clearTimeout(retryTimer);
    retryTimer = undefined;
    unsubscribe();
    if (activeUnlocks.get(key) === handle) activeUnlocks.delete(key);
  }

  async function unlock() {
    if (finished || inFlight) return;
    pending = false;
    inFlight = true;
    externalReadyDuringFlight = false;
    clearTimeout(retryTimer);
    retryTimer = undefined;
    try {
      await setLock(threadId, clientId, false, { editLockId });
      inFlight = false;
      finish();
    } catch (error) {
      inFlight = false;
      const rawCode = extractErrorCode(error);
      const code = classifySyncErrorCode(String(error), rawCode);
      if (
        !acknowledged ||
        (!isUncertainDeliveryError(error) &&
          !isLocalControllerNotReadyError(error) &&
          (!rawCode || !retryableRawCodes.has(rawCode)) &&
          !retryable.has(code))
      ) {
        finish();
        return;
      }
      if (finished) return;
      pending = true;
      if (externalReadyDuringFlight) {
        externalReadyDuringFlight = false;
        attempts = 0;
        linkAcceptWakes = 0;
        projectionWakes = 0;
        void unlock();
      } else if (attempts < MAX_RETRIES) {
        retryTimer = setTimeout(unlock, 1000 * 2 ** attempts++);
      }
    }
  }

  function release() {
    if (releasing || finished) return;
    releasing = true;
    if (!acquisition) {
      void unlock();
      return;
    }
    void acquisition.then((projection) => {
      acknowledged = projection?.editLockId === editLockId;
      return unlock();
    }, unlock);
  }

  const handle: QueueEditUnlockHandle = { release, finish };
  activeUnlocks.set(key, handle);
  return handle;
}
