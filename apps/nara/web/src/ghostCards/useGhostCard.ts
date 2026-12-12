import { useCallback, useEffect, useRef, useSyncExternalStore } from 'react';
import { api } from '../api';
import {
  IDLE_RESOURCE_SNAPSHOT,
  IDLE_SPAWN_SNAPSHOT,
  MAX_PENDING_RECONCILE_ATTEMPTS,
  PLUGIN_PENDING_RECONCILE_MS,
  PLUGIN_RESOURCE_PR_REFRESH_MS,
  buildGhostResourceCacheKey,
  buildGhostSpawnCacheKey,
  createGhostCardStore,
  extractPluginIdentityIcon,
  hasLivePrStatus,
  hasLockingPendingAction,
  type GhostCardStore,
  type GhostResourceKeyParts,
} from './ghostCardCache';

const GHOST_CARD_STORE_KEY = '__naraGhostCardStore';

function createManagedGhostCardStore(): GhostCardStore {
  const host = globalThis as Record<string, unknown>;
  const previous = host[GHOST_CARD_STORE_KEY] as GhostCardStore | undefined;
  if (previous && typeof previous.dispose === 'function') {
    previous.dispose();
  }
  const next = createGhostCardStore({
    remoteResourceGet: (deviceId, request) => api.remoteResourceGet(deviceId, request),
    remoteResourceList: (deviceId, request) => api.remoteResourceList(deviceId, request),
    subscribeEvents: (listener) => api.subscribeEvents(listener),
  });
  host[GHOST_CARD_STORE_KEY] = next;
  return next;
}

export const ghostCardStore: GhostCardStore = createManagedGhostCardStore();

export function clearGhostCardCache(): void {
  ghostCardStore.clearAll();
}

export interface UsePluginResultCardParams {
  deviceId?: string;
  sessionId?: string | null;
  callId: string;
  accountScope?: string;
  online: boolean;
  visible: boolean;
  locale?: string;
  includeSpawnCards?: boolean;
  store?: GhostCardStore;
}

export function usePluginSpawnCards(params: {
  deviceId?: string;
  sessionId?: string | null;
  rootCallId: string;
  accountScope?: string;
  online: boolean;
  visible: boolean;
  enabled?: boolean;
  store?: GhostCardStore;
}) {
  const {
    deviceId,
    sessionId,
    rootCallId,
    accountScope = 'default',
    online,
    visible,
    enabled = true,
    store = ghostCardStore,
  } = params;
  const active = Boolean(enabled && deviceId && sessionId && rootCallId && !rootCallId.includes('::sp'));
  const cacheKey = active
    ? buildGhostSpawnCacheKey({
        accountScope,
        deviceId: deviceId!,
        sessionId: sessionId!,
        rootCallId,
      })
    : null;

  const subscribe = useCallback(
    (listener: () => void) => (cacheKey ? store.subscribeSpawn(cacheKey, listener) : () => undefined),
    [cacheKey, store],
  );
  const getSnapshot = useCallback(
    () => (cacheKey ? store.getSpawnSnapshot(cacheKey) : IDLE_SPAWN_SNAPSHOT),
    [cacheKey, store],
  );
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, () => IDLE_SPAWN_SNAPSHOT);

  const prevOnlineRef = useRef(online);
  const prevVisibleRef = useRef(visible);
  const mountedRecoverRef = useRef(false);
  const revalidate = useCallback(
    (opts?: { force?: boolean; retry?: boolean }) => {
      if (!active || !online || !visible) return;
      void store.fetchSpawns(
        {
          accountScope,
          deviceId: deviceId!,
          sessionId: sessionId!,
          rootCallId,
        },
        opts,
      );
    },
    [accountScope, active, deviceId, online, rootCallId, sessionId, store, visible],
  );

  useEffect(() => {
    const cameOnline = !prevOnlineRef.current && online;
    const becameVisible = !prevVisibleRef.current && visible;
    const firstActiveMount = !mountedRecoverRef.current && active && online && visible;
    prevOnlineRef.current = online;
    prevVisibleRef.current = visible;
    if (firstActiveMount) mountedRecoverRef.current = true;
    if (!active || !online || !visible) return;
    const recoverError =
      (becameVisible || (firstActiveMount && snapshot.nextRetryAt === null)) &&
      (snapshot.status === 'error' || snapshot.refreshFailed);
    if (snapshot.status === 'idle' || snapshot.stale || cameOnline || recoverError) {
      revalidate({ force: snapshot.stale || cameOnline || recoverError });
    }
  }, [
    active,
    online,
    revalidate,
    snapshot.invalidationEpoch,
    snapshot.nextRetryAt,
    snapshot.refreshFailed,
    snapshot.stale,
    snapshot.status,
    visible,
  ]);

  useEffect(() => {
    if (!active || !online || !visible || snapshot.stale || snapshot.nextRetryAt === null) return;
    const delayMs = Math.max(0, snapshot.nextRetryAt - Date.now());
    const timer = setTimeout(() => {
      revalidate({ retry: true });
    }, delayMs);
    return () => clearTimeout(timer);
  }, [active, online, revalidate, snapshot.nextRetryAt, snapshot.stale, visible]);

  const retry = useCallback(() => {
    revalidate({ force: true });
  }, [revalidate]);

  return {
    spawnCallIds: snapshot.ids,
    spawnError: snapshot.status === 'error',
    spawnLoading: snapshot.status === 'loading',
    retrySpawns: retry,
    revalidateSpawns: () => revalidate({ force: true }),
  };
}

export function usePluginResultCard(params: UsePluginResultCardParams) {
  const {
    deviceId,
    sessionId,
    callId,
    accountScope = 'default',
    online,
    visible,
    locale,
    includeSpawnCards = false,
    store = ghostCardStore,
  } = params;
  const active = Boolean(deviceId && sessionId && callId);
  const keyParts: GhostResourceKeyParts | null = active
    ? {
        accountScope,
        deviceId: deviceId!,
        sessionId: sessionId!,
        resourceId: callId,
        collectionId: 'plugin-results',
        kind: 'card',
      }
    : null;
  const cacheKey = keyParts ? buildGhostResourceCacheKey(keyParts) : null;

  const subscribe = useCallback(
    (listener: () => void) => (cacheKey ? store.subscribeResource(cacheKey, listener) : () => undefined),
    [cacheKey, store],
  );
  const getSnapshot = useCallback(
    () => (cacheKey ? store.getResourceSnapshot(cacheKey) : IDLE_RESOURCE_SNAPSHOT),
    [cacheKey, store],
  );
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, () => IDLE_RESOURCE_SNAPSHOT);

  const prevOnlineRef = useRef(online);
  const prevVisibleRef = useRef(visible);
  const mountedRecoverRef = useRef(false);
  const revalidate = useCallback(
    (opts?: { force?: boolean; retry?: boolean }) => {
      if (!keyParts || !online || !visible) return;
      void store.fetchResource(keyParts, { ...opts, locale });
    },
    [
      keyParts?.accountScope,
      keyParts?.deviceId,
      keyParts?.sessionId,
      keyParts?.resourceId,
      locale,
      online,
      store,
      visible,
    ],
  );

  useEffect(() => {
    const cameOnline = !prevOnlineRef.current && online;
    const becameVisible = !prevVisibleRef.current && visible;
    const firstActiveMount = !mountedRecoverRef.current && Boolean(keyParts) && online && visible;
    prevOnlineRef.current = online;
    prevVisibleRef.current = visible;
    if (firstActiveMount) mountedRecoverRef.current = true;
    if (!keyParts || !online || !visible) return;
    const recoverError =
      (becameVisible || (firstActiveMount && snapshot.nextRetryAt === null)) &&
      (snapshot.status === 'error' || snapshot.refreshFailed);
    if (snapshot.status === 'idle' || snapshot.stale || cameOnline || recoverError) {
      revalidate({ force: snapshot.stale || cameOnline || recoverError });
    }
  }, [
    keyParts?.accountScope,
    keyParts?.deviceId,
    keyParts?.sessionId,
    keyParts?.resourceId,
    online,
    revalidate,
    snapshot.invalidationEpoch,
    snapshot.nextRetryAt,
    snapshot.refreshFailed,
    snapshot.stale,
    snapshot.status,
    visible,
  ]);

  useEffect(() => {
    if (!keyParts || !online || !visible || snapshot.stale || snapshot.nextRetryAt === null) return;
    const delayMs = Math.max(0, snapshot.nextRetryAt - Date.now());
    const timer = setTimeout(() => {
      revalidate({ retry: true });
    }, delayMs);
    return () => clearTimeout(timer);
  }, [
    keyParts?.accountScope,
    keyParts?.deviceId,
    keyParts?.sessionId,
    keyParts?.resourceId,
    online,
    revalidate,
    snapshot.nextRetryAt,
    snapshot.stale,
    visible,
  ]);

  const livePr = hasLivePrStatus(snapshot.blocks);
  useEffect(() => {
    if (!active || !online || !visible || !livePr) return;
    const isHiddenDoc = () =>
      typeof document !== 'undefined' && document.visibilityState === 'hidden';
    let timer: ReturnType<typeof setInterval> | null = null;
    const startTimer = () => {
      if (timer || isHiddenDoc()) return;
      timer = setInterval(() => {
        if (!isHiddenDoc()) revalidate({ force: true });
      }, PLUGIN_RESOURCE_PR_REFRESH_MS);
    };
    const stopTimer = () => {
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
    };
    const onVisibility = () => {
      if (isHiddenDoc()) {
        stopTimer();
      } else {
        revalidate({ force: true });
        startTimer();
      }
    };
    startTimer();
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibility);
    }
    return () => {
      stopTimer();
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibility);
      }
    };
  }, [active, livePr, online, revalidate, visible]);

  const lockingPending = hasLockingPendingAction(snapshot.blocks);
  const pendingReconcileRef = useRef<{ token: string; attempts: number }>({
    token: '',
    attempts: 0,
  });
  useEffect(() => {
    if (
      !active ||
      !online ||
      !visible ||
      !lockingPending ||
      snapshot.stale ||
      snapshot.nextRetryAt !== null
    ) {
      return;
    }
    const token = `${cacheKey ?? ''}:${snapshot.revision ?? ''}:${snapshot.invalidationEpoch}`;
    if (pendingReconcileRef.current.token !== token) {
      pendingReconcileRef.current = { token, attempts: 0 };
    }
    const isHiddenDoc = () =>
      typeof document !== 'undefined' && document.visibilityState === 'hidden';
    let timer: ReturnType<typeof setInterval> | null = null;
    const stopTimer = () => {
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
    };
    const startTimer = () => {
      if (
        timer ||
        isHiddenDoc() ||
        pendingReconcileRef.current.attempts >= MAX_PENDING_RECONCILE_ATTEMPTS
      ) {
        return;
      }
      timer = setInterval(() => {
        if (isHiddenDoc()) return;
        if (pendingReconcileRef.current.attempts >= MAX_PENDING_RECONCILE_ATTEMPTS) {
          stopTimer();
          return;
        }
        pendingReconcileRef.current.attempts += 1;
        revalidate({ retry: true });
        if (pendingReconcileRef.current.attempts >= MAX_PENDING_RECONCILE_ATTEMPTS) {
          stopTimer();
        }
      }, PLUGIN_PENDING_RECONCILE_MS);
    };
    const onVisibility = () => {
      if (isHiddenDoc()) {
        stopTimer();
      } else {
        pendingReconcileRef.current = { token, attempts: 1 };
        revalidate({ retry: true });
        startTimer();
      }
    };
    startTimer();
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibility);
    }
    return () => {
      stopTimer();
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibility);
      }
    };
  }, [
    active,
    cacheKey,
    lockingPending,
    online,
    revalidate,
    snapshot.invalidationEpoch,
    snapshot.nextRetryAt,
    snapshot.revision,
    snapshot.stale,
    visible,
  ]);

  const spawns = usePluginSpawnCards({
    deviceId,
    sessionId,
    rootCallId: callId,
    accountScope,
    online,
    visible,
    enabled: includeSpawnCards && Boolean(snapshot.blocks?.length) && !snapshot.hidden,
    store,
  });

  const retry = useCallback(() => {
    revalidate({ force: true });
  }, [revalidate]);

  return {
    resource: snapshot.resource,
    blocks: snapshot.blocks,
    title: snapshot.title,
    revision: snapshot.revision,
    loading: snapshot.status === 'loading' || (snapshot.status === 'idle' && active && online && visible),
    error: snapshot.status === 'error',
    unavailable: snapshot.unavailable,
    superseded: snapshot.superseded,
    hidden: snapshot.hidden,
    stale: snapshot.stale,
    retry,
    revalidate: () => revalidate({ force: true }),
    ...spawns,
  };
}

export function usePluginIdentity(params: {
  deviceId?: string;
  sessionId?: string | null;
  pluginId?: string;
  pluginNamespace?: string | null;
  accountScope?: string;
  online: boolean;
  visible: boolean;
  locale?: string;
  store?: GhostCardStore;
}) {
  const {
    deviceId,
    sessionId,
    pluginId,
    pluginNamespace,
    accountScope = 'default',
    online,
    visible,
    locale,
    store = ghostCardStore,
  } = params;
  const resourceId = pluginId
    ? pluginNamespace === undefined
      ? pluginId
      : JSON.stringify([pluginNamespace, pluginId])
    : '';
  const active = Boolean(deviceId && sessionId && resourceId);
  const keyParts: GhostResourceKeyParts | null = active
    ? {
        accountScope,
        deviceId: deviceId!,
        sessionId: sessionId!,
        resourceId,
        collectionId: 'plugin-identities',
        kind: 'plugin',
      }
    : null;
  const cacheKey = keyParts ? buildGhostResourceCacheKey(keyParts) : null;

  const subscribe = useCallback(
    (listener: () => void) => (cacheKey ? store.subscribeResource(cacheKey, listener) : () => undefined),
    [cacheKey, store],
  );
  const getSnapshot = useCallback(
    () => (cacheKey ? store.getResourceSnapshot(cacheKey) : IDLE_RESOURCE_SNAPSHOT),
    [cacheKey, store],
  );
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, () => IDLE_RESOURCE_SNAPSHOT);

  const prevOnlineRef = useRef(online);
  const prevVisibleRef = useRef(visible);
  const mountedRecoverRef = useRef(false);
  useEffect(() => {
    const cameOnline = !prevOnlineRef.current && online;
    const becameVisible = !prevVisibleRef.current && visible;
    const firstActiveMount = !mountedRecoverRef.current && Boolean(keyParts) && online && visible;
    prevOnlineRef.current = online;
    prevVisibleRef.current = visible;
    if (firstActiveMount) mountedRecoverRef.current = true;
    if (!keyParts || !online || !visible) return;
    const recoverError =
      (becameVisible || (firstActiveMount && snapshot.nextRetryAt === null)) &&
      (snapshot.status === 'error' || snapshot.refreshFailed);
    if (snapshot.status === 'idle' || snapshot.stale || cameOnline || recoverError) {
      void store.fetchResource(keyParts, {
        force: snapshot.stale || cameOnline || recoverError,
        locale,
      });
    }
  }, [
    keyParts?.accountScope,
    keyParts?.deviceId,
    keyParts?.sessionId,
    keyParts?.resourceId,
    locale,
    online,
    snapshot.invalidationEpoch,
    snapshot.nextRetryAt,
    snapshot.refreshFailed,
    snapshot.stale,
    snapshot.status,
    store,
    visible,
  ]);

  useEffect(() => {
    if (!keyParts || !online || !visible || snapshot.stale || snapshot.nextRetryAt === null) return;
    const delayMs = Math.max(0, snapshot.nextRetryAt - Date.now());
    const timer = setTimeout(() => {
      void store.fetchResource(keyParts, { retry: true, locale });
    }, delayMs);
    return () => clearTimeout(timer);
  }, [
    keyParts?.accountScope,
    keyParts?.deviceId,
    keyParts?.sessionId,
    keyParts?.resourceId,
    locale,
    online,
    snapshot.nextRetryAt,
    snapshot.stale,
    store,
    visible,
  ]);

  return {
    name: snapshot.title,
    iconUrl: extractPluginIdentityIcon(snapshot.blocks),
    loading: snapshot.status === 'loading',
    unavailable: snapshot.unavailable,
  };
}
