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

function subscribeDocumentVisibility(listener: () => void): () => void {
  if (typeof document === 'undefined') return () => undefined;
  document.addEventListener('visibilitychange', listener);
  return () => document.removeEventListener('visibilitychange', listener);
}

function readDocumentVisible(): boolean {
  return typeof document === 'undefined' || document.visibilityState !== 'hidden';
}

export function useDocumentVisible(): boolean {
  return useSyncExternalStore(subscribeDocumentVisibility, readDocumentVisible, () => true);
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
  followMailReplacement?: boolean;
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
  const docVisible = useDocumentVisible();
  const effectiveVisible = visible && docVisible;
  const active = Boolean(enabled && deviceId && sessionId && rootCallId && !rootCallId.includes('::sp'));
  const consumerActive = Boolean(active && online && effectiveVisible);
  const cacheKey = active
    ? buildGhostSpawnCacheKey({
        accountScope,
        deviceId: deviceId!,
        sessionId: sessionId!,
        rootCallId,
      })
    : null;

  const subscribe = useCallback(
    (listener: () => void) =>
      cacheKey ? store.subscribeSpawn(cacheKey, listener) : () => undefined,
    [cacheKey, store],
  );
  const consumerTokenRef = useRef<object>({});
  useEffect(() => {
    if (!cacheKey) return;
    const token = consumerTokenRef.current;
    store.setSpawnConsumerActive(cacheKey, token, consumerActive);
    return () => {
      store.setSpawnConsumerActive(cacheKey, token, null);
    };
  }, [cacheKey, consumerActive, store]);
  const getSnapshot = useCallback(
    () => (cacheKey ? store.getSpawnSnapshot(cacheKey) : IDLE_SPAWN_SNAPSHOT),
    [cacheKey, store],
  );
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, () => IDLE_SPAWN_SNAPSHOT);

  const prevOnlineRef = useRef<boolean | null>(null);
  const prevVisibleRef = useRef(effectiveVisible);
  const prevDocVisibleRef = useRef(docVisible);
  const mountedRecoverRef = useRef(false);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const revalidate = useCallback(
    (opts?: { force?: boolean; retry?: boolean; coalesceInflight?: boolean }) => {
      if (!active) return;
      const spawnParts = {
        accountScope,
        deviceId: deviceId!,
        sessionId: sessionId!,
        rootCallId,
      };
      if (!mountedRef.current || !online || !effectiveVisible || !readDocumentVisible()) {
        store.markSpawnStale(spawnParts);
        return;
      }
      void store.fetchSpawns(spawnParts, opts);
    },
    [accountScope, active, deviceId, effectiveVisible, online, rootCallId, sessionId, store],
  );

  useEffect(() => {
    const wentOffline = (prevOnlineRef.current === null || prevOnlineRef.current) && !online;
    const cameOnline = prevOnlineRef.current === false && online;
    const becameVisible = !prevVisibleRef.current && effectiveVisible;
    const becameDocVisible = !prevDocVisibleRef.current && docVisible;
    const firstActiveMount = !mountedRecoverRef.current && active && online && effectiveVisible;
    prevOnlineRef.current = online;
    prevVisibleRef.current = effectiveVisible;
    prevDocVisibleRef.current = docVisible;
    if (firstActiveMount) mountedRecoverRef.current = true;
    if (active) {
      const spawnParts = {
        accountScope,
        deviceId: deviceId!,
        sessionId: sessionId!,
        rootCallId,
      };
      if (wentOffline) store.markSpawnOffline(spawnParts);
      else if (cameOnline) store.markSpawnReconnect(spawnParts);
    }
    if (!active || !online || !effectiveVisible) return;
    const recoverError =
      (becameDocVisible || ((becameVisible || firstActiveMount) && snapshot.nextRetryAt === null)) &&
      (snapshot.status === 'error' || snapshot.refreshFailed);
    if (snapshot.status === 'idle' || snapshot.stale || cameOnline || recoverError) {
      revalidate({
        force: snapshot.stale || cameOnline || recoverError,
        coalesceInflight: true,
      });
    }
  }, [
    accountScope,
    active,
    deviceId,
    docVisible,
    effectiveVisible,
    online,
    revalidate,
    rootCallId,
    sessionId,
    snapshot.invalidationEpoch,
    snapshot.nextRetryAt,
    snapshot.refreshFailed,
    snapshot.stale,
    snapshot.status,
    store,
  ]);

  useEffect(() => {
    if (!active || !online || !effectiveVisible || snapshot.stale || snapshot.nextRetryAt === null) {
      return;
    }
    const delayMs = Math.max(0, snapshot.nextRetryAt - Date.now());
    const timer = setTimeout(() => {
      revalidate({ retry: true });
    }, delayMs);
    return () => clearTimeout(timer);
  }, [active, effectiveVisible, online, revalidate, snapshot.nextRetryAt, snapshot.stale]);

  return {
    spawnCallIds: snapshot.ids,
    spawnError: snapshot.status === 'error',
    spawnLoading: snapshot.status === 'loading',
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
    followMailReplacement = false,
    store = ghostCardStore,
  } = params;
  const docVisible = useDocumentVisible();
  const effectiveVisible = visible && docVisible;
  const active = Boolean(deviceId && sessionId && callId);
  const consumerActive = Boolean(active && online && effectiveVisible);
  const keyParts: GhostResourceKeyParts | null = active
    ? {
        accountScope,
        deviceId: deviceId!,
        sessionId: sessionId!,
        resourceId: callId,
        collectionId: 'plugin-results',
        kind: 'card',
        ...(followMailReplacement ? { followMailReplacement: true } : {}),
      }
    : null;
  const cacheKey = keyParts ? buildGhostResourceCacheKey(keyParts) : null;

  const subscribe = useCallback(
    (listener: () => void) =>
      cacheKey ? store.subscribeResource(cacheKey, listener) : () => undefined,
    [cacheKey, store],
  );
  const consumerTokenRef = useRef<object>({});
  useEffect(() => {
    if (!cacheKey) return;
    const token = consumerTokenRef.current;
    store.setResourceConsumerActive(cacheKey, token, consumerActive);
    return () => {
      store.setResourceConsumerActive(cacheKey, token, null);
    };
  }, [cacheKey, consumerActive, store]);
  const getSnapshot = useCallback(
    () => (cacheKey ? store.getResourceSnapshot(cacheKey) : IDLE_RESOURCE_SNAPSHOT),
    [cacheKey, store],
  );
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, () => IDLE_RESOURCE_SNAPSHOT);
  const livePr = hasLivePrStatus(snapshot.blocks);

  const prevOnlineRef = useRef<boolean | null>(null);
  const prevVisibleRef = useRef(effectiveVisible);
  const prevDocVisibleRef = useRef(docVisible);
  const snapshotUpdatedAtRef = useRef(snapshot.updatedAt);
  snapshotUpdatedAtRef.current = snapshot.updatedAt;
  const mountedRecoverRef = useRef(false);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const revalidate = useCallback(
    (opts?: { force?: boolean; retry?: boolean; coalesceInflight?: boolean }) => {
      if (!keyParts) return;
      if (!mountedRef.current || !online || !effectiveVisible || !readDocumentVisible()) {
        store.markResourceStale(keyParts);
        return;
      }
      void store.fetchResource(keyParts, { ...opts, locale });
    },
    [
      effectiveVisible,
      keyParts?.accountScope,
      keyParts?.deviceId,
      keyParts?.followMailReplacement,
      keyParts?.sessionId,
      keyParts?.resourceId,
      locale,
      online,
      store,
    ],
  );

  useEffect(() => {
    const wentOffline = (prevOnlineRef.current === null || prevOnlineRef.current) && !online;
    const cameOnline = prevOnlineRef.current === false && online;
    const becameVisible = !prevVisibleRef.current && effectiveVisible;
    const becameDocVisible = !prevDocVisibleRef.current && docVisible;
    const firstActiveMount =
      !mountedRecoverRef.current && Boolean(keyParts) && online && effectiveVisible;
    prevOnlineRef.current = online;
    prevVisibleRef.current = effectiveVisible;
    prevDocVisibleRef.current = docVisible;
    if (firstActiveMount) mountedRecoverRef.current = true;
    if (keyParts) {
      if (wentOffline) store.markResourceOffline(keyParts);
      else if (cameOnline) store.markResourceReconnect(keyParts);
    }
    if (!keyParts || !online || !effectiveVisible) return;
    const now = Date.now();
    const recoverError =
      (becameDocVisible || ((becameVisible || firstActiveMount) && snapshot.nextRetryAt === null)) &&
      (snapshot.status === 'error' || snapshot.refreshFailed);
    const updatedAt = snapshotUpdatedAtRef.current;
    const prRefreshDue =
      livePr &&
      snapshot.nextRetryAt === null &&
      updatedAt > 0 &&
      now - updatedAt >= PLUGIN_RESOURCE_PR_REFRESH_MS;
    const refreshLivePr = (becameVisible || firstActiveMount) && prRefreshDue;
    if (
      snapshot.status === 'idle' ||
      snapshot.stale ||
      cameOnline ||
      recoverError ||
      refreshLivePr
    ) {
      revalidate({
        force: snapshot.stale || cameOnline || recoverError || refreshLivePr,
        coalesceInflight: true,
      });
    }
  }, [
    docVisible,
    effectiveVisible,
    keyParts?.accountScope,
    keyParts?.deviceId,
    keyParts?.followMailReplacement,
    keyParts?.sessionId,
    keyParts?.resourceId,
    livePr,
    online,
    revalidate,
    snapshot.invalidationEpoch,
    snapshot.nextRetryAt,
    snapshot.refreshFailed,
    snapshot.stale,
    snapshot.status,
    store,
  ]);

  useEffect(() => {
    if (!keyParts || !online || !effectiveVisible || snapshot.stale || snapshot.nextRetryAt === null) {
      return;
    }
    const delayMs = Math.max(0, snapshot.nextRetryAt - Date.now());
    const timer = setTimeout(() => {
      revalidate({ retry: true });
    }, delayMs);
    return () => clearTimeout(timer);
  }, [
    effectiveVisible,
    keyParts?.accountScope,
    keyParts?.deviceId,
    keyParts?.followMailReplacement,
    keyParts?.sessionId,
    keyParts?.resourceId,
    online,
    revalidate,
    snapshot.nextRetryAt,
    snapshot.stale,
  ]);

  useEffect(() => {
    if (
      !active ||
      !online ||
      !effectiveVisible ||
      !livePr ||
      snapshot.stale ||
      snapshot.nextRetryAt !== null
    ) {
      return;
    }
    let timer: ReturnType<typeof setTimeout> | null = null;
    let disposed = false;
    const schedule = (delayMs: number) => {
      timer = setTimeout(() => {
        if (disposed) return;
        revalidate({ force: true, coalesceInflight: true });
        schedule(PLUGIN_RESOURCE_PR_REFRESH_MS);
      }, delayMs);
    };
    const remainingMs =
      snapshot.updatedAt > 0
        ? Math.max(0, PLUGIN_RESOURCE_PR_REFRESH_MS - (Date.now() - snapshot.updatedAt))
        : PLUGIN_RESOURCE_PR_REFRESH_MS;
    schedule(remainingMs === 0 ? PLUGIN_RESOURCE_PR_REFRESH_MS : remainingMs);
    return () => {
      disposed = true;
      if (timer !== null) clearTimeout(timer);
    };
  }, [
    active,
    effectiveVisible,
    livePr,
    online,
    revalidate,
    snapshot.nextRetryAt,
    snapshot.stale,
    snapshot.updatedAt,
  ]);

  const lockingPending = hasLockingPendingAction(snapshot.blocks);
  const pendingReconcileRef = useRef<{ token: string; attempts: number; lastAttemptAt: number }>({
    token: '',
    attempts: 0,
    lastAttemptAt: 0,
  });
  const prevPendingDocVisibleRef = useRef(docVisible);
  const prevPendingVisibleRef = useRef(effectiveVisible);
  useEffect(() => {
    const becameDocVisible = !prevPendingDocVisibleRef.current && docVisible;
    const resumedVisibility = !prevPendingVisibleRef.current && effectiveVisible;
    prevPendingDocVisibleRef.current = docVisible;
    prevPendingVisibleRef.current = effectiveVisible;
    if (
      !active ||
      !online ||
      !effectiveVisible ||
      !lockingPending ||
      snapshot.stale ||
      snapshot.nextRetryAt !== null
    ) {
      return;
    }
    const token = `${cacheKey ?? ''}:${snapshot.revision ?? ''}:${snapshot.invalidationEpoch}`;
    const now = Date.now();
    const isNewToken = pendingReconcileRef.current.token !== token;
    const lastActivityAt = Math.max(
      snapshotUpdatedAtRef.current,
      pendingReconcileRef.current.lastAttemptAt,
    );
    const reconcileDue = now - lastActivityAt >= PLUGIN_PENDING_RECONCILE_MS;
    let firedImmediate = false;
    if (isNewToken) {
      pendingReconcileRef.current = { token, attempts: 0, lastAttemptAt: 0 };
    }
    if (becameDocVisible && reconcileDue) {
      pendingReconcileRef.current = { token, attempts: 1, lastAttemptAt: now };
      firedImmediate = true;
      revalidate({ retry: true, coalesceInflight: true });
    }
    if (pendingReconcileRef.current.attempts >= MAX_PENDING_RECONCILE_ATTEMPTS) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let disposed = false;
    const schedule = (delayMs: number) => {
      timer = setTimeout(() => {
        if (disposed || pendingReconcileRef.current.attempts >= MAX_PENDING_RECONCILE_ATTEMPTS) {
          return;
        }
        pendingReconcileRef.current.attempts += 1;
        pendingReconcileRef.current.lastAttemptAt = Date.now();
        revalidate({ retry: true, coalesceInflight: true });
        if (pendingReconcileRef.current.attempts < MAX_PENDING_RECONCILE_ATTEMPTS) {
          schedule(PLUGIN_PENDING_RECONCILE_MS);
        }
      }, delayMs);
    };
    const initialDelayMs =
      !resumedVisibility || isNewToken || firedImmediate
        ? PLUGIN_PENDING_RECONCILE_MS
        : Math.max(0, PLUGIN_PENDING_RECONCILE_MS - (now - lastActivityAt));
    schedule(initialDelayMs);
    return () => {
      disposed = true;
      if (timer !== null) clearTimeout(timer);
    };
  }, [
    active,
    cacheKey,
    docVisible,
    effectiveVisible,
    lockingPending,
    online,
    revalidate,
    snapshot.invalidationEpoch,
    snapshot.nextRetryAt,
    snapshot.revision,
    snapshot.stale,
  ]);

  const spawns = usePluginSpawnCards({
    deviceId,
    sessionId,
    rootCallId: callId,
    accountScope,
    online,
    visible: effectiveVisible,
    enabled:
      includeSpawnCards &&
      !followMailReplacement &&
      Boolean(snapshot.blocks?.length) &&
      !snapshot.hidden,
    store,
  });

  return {
    resource: snapshot.resource,
    blocks: snapshot.blocks,
    title: snapshot.title,
    revision: snapshot.revision,
    updatedAt: snapshot.updatedAt,
    resolvedCallId: snapshot.resolvedCallId ?? callId,
    loading:
      snapshot.status === 'loading' ||
      (snapshot.status === 'idle' && active && online && effectiveVisible),
    error: snapshot.status === 'error',
    unavailable: snapshot.unavailable,
    replacementPending: Boolean(snapshot.replacementPending),
    superseded: snapshot.superseded,
    hidden: snapshot.hidden,
    stale: snapshot.stale,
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
  const docVisible = useDocumentVisible();
  const effectiveVisible = visible && docVisible;
  const resourceId = pluginId
    ? pluginNamespace === undefined
      ? pluginId
      : JSON.stringify([pluginNamespace, pluginId])
    : '';
  const active = Boolean(deviceId && sessionId && resourceId);
  const consumerActive = Boolean(active && online && effectiveVisible);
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
    (listener: () => void) =>
      cacheKey ? store.subscribeResource(cacheKey, listener) : () => undefined,
    [cacheKey, store],
  );
  const consumerTokenRef = useRef<object>({});
  useEffect(() => {
    if (!cacheKey) return;
    const token = consumerTokenRef.current;
    store.setResourceConsumerActive(cacheKey, token, consumerActive);
    return () => {
      store.setResourceConsumerActive(cacheKey, token, null);
    };
  }, [cacheKey, consumerActive, store]);
  const getSnapshot = useCallback(
    () => (cacheKey ? store.getResourceSnapshot(cacheKey) : IDLE_RESOURCE_SNAPSHOT),
    [cacheKey, store],
  );
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, () => IDLE_RESOURCE_SNAPSHOT);

  const prevOnlineRef = useRef<boolean | null>(null);
  const prevVisibleRef = useRef(effectiveVisible);
  const prevDocVisibleRef = useRef(docVisible);
  const mountedRecoverRef = useRef(false);
  useEffect(() => {
    const wentOffline = (prevOnlineRef.current === null || prevOnlineRef.current) && !online;
    const cameOnline = prevOnlineRef.current === false && online;
    const becameVisible = !prevVisibleRef.current && effectiveVisible;
    const becameDocVisible = !prevDocVisibleRef.current && docVisible;
    const firstActiveMount =
      !mountedRecoverRef.current && Boolean(keyParts) && online && effectiveVisible;
    prevOnlineRef.current = online;
    prevVisibleRef.current = effectiveVisible;
    prevDocVisibleRef.current = docVisible;
    if (firstActiveMount) mountedRecoverRef.current = true;
    if (keyParts) {
      if (wentOffline) store.markResourceOffline(keyParts);
      else if (cameOnline) store.markResourceReconnect(keyParts);
    }
    if (!keyParts || !online || !effectiveVisible) return;
    const recoverError =
      (becameDocVisible || ((becameVisible || firstActiveMount) && snapshot.nextRetryAt === null)) &&
      (snapshot.status === 'error' || snapshot.refreshFailed);
    if (snapshot.status === 'idle' || snapshot.stale || cameOnline || recoverError) {
      void store.fetchResource(keyParts, {
        force: snapshot.stale || cameOnline || recoverError,
        coalesceInflight: true,
        locale,
      });
    }
  }, [
    docVisible,
    effectiveVisible,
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
  ]);

  useEffect(() => {
    if (!keyParts || !online || !effectiveVisible || snapshot.stale || snapshot.nextRetryAt === null) {
      return;
    }
    const delayMs = Math.max(0, snapshot.nextRetryAt - Date.now());
    const timer = setTimeout(() => {
      void store.fetchResource(keyParts, { retry: true, locale });
    }, delayMs);
    return () => clearTimeout(timer);
  }, [
    effectiveVisible,
    keyParts?.accountScope,
    keyParts?.deviceId,
    keyParts?.sessionId,
    keyParts?.resourceId,
    locale,
    online,
    snapshot.nextRetryAt,
    snapshot.stale,
    store,
  ]);

  return {
    name: snapshot.title,
    iconUrl: extractPluginIdentityIcon(snapshot.blocks),
    loading: snapshot.status === 'loading',
    unavailable: snapshot.unavailable,
  };
}
