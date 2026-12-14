import { api } from '../../api';
import { classifySyncErrorCode } from '../../diagnosticsClassifiers';
import { randomUuid } from '../../net/browserCrypto';
import { extractErrorCode } from '../../net/channelErrors';
import { isUncertainDeliveryError } from '../../net/tabSyncHub';
import { asRecord } from '../../record';
import { parseThreadKey } from '../../threadKey';
import type { ThreadViewProps } from './types';

const retryable = new Set([
  'SYNC_OFFLINE', 'SYNC_LINK_CLOSED', 'SYNC_NOT_CONNECTED', 'SYNC_TIMEOUT',
  'SYNC_PEER_RESET', 'SYNC_NETWORK_ERROR', 'SYNC_BACKPRESSURE',
]);

export function beginQueueEditLock(
  threadId: string,
  clientId: string,
  scope: string,
  setLock: NonNullable<ThreadViewProps['onSetQueuedInputEditLock']>,
) {
  const editLockId = randomUuid();
  const acquisition = setLock(threadId, clientId, true, editLockId);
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
) {
  const deviceId = parseThreadKey(threadId)?.executorId;
  let finished = false;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let attempts = 0;
  let acknowledged = !acquisition;
  let releasing = false;
  let pending = false;
  let readyGeneration = 0;

  const unsubscribe = api.subscribeEvents((event) => {
    if (event.type === 'auth') {
      if (!event.data.authenticated || scope !== `${event.data.region}:${event.data.user?.id}`) finish();
      return;
    }
    const data = asRecord(event.data);
    if (data?.deviceId === deviceId && (event.type === 'link-accept' ||
      (event.type === 'presence' && data?.becameConnectable === true))) {
      readyGeneration++;
      attempts = 0;
      if (pending) void unlock();
    }
  });

  function finish() {
    if (finished) return;
    finished = true;
    clearTimeout(retryTimer);
    unsubscribe();
  }

  async function unlock() {
    if (finished) return;
    pending = false;
    clearTimeout(retryTimer);
    const generation = readyGeneration;
    try {
      await setLock(threadId, clientId, false, editLockId);
      finish();
    } catch (error) {
      const code = classifySyncErrorCode(String(error), extractErrorCode(error));
      if (!acknowledged || (!isUncertainDeliveryError(error) && !retryable.has(code))) {
        finish();
        return;
      }
      if (finished) return;
      pending = true;
      if (readyGeneration !== generation) void unlock();
      else if (attempts < 3) retryTimer = setTimeout(unlock, 1000 * 2 ** attempts++);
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

  return { release, finish };
}
