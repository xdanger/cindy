import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { registerAccountCacheReset } from '../accountCacheReset';

const CACHE_LIMIT = 200;
const RUNNING_REFRESH_MS = 20_000;
const cache = new Map<string, unknown>();
const resetListeners = new Set<() => void>();
let cacheEpoch = 0;

function subscribeResourceCacheReset(listener: () => void): () => void {
  resetListeners.add(listener);
  return () => {
    resetListeners.delete(listener);
  };
}

function getResourceCacheEpoch(): number {
  return cacheEpoch;
}

export function peekResource<T>(key: string | null): T | undefined {
  return key === null ? undefined : (cache.get(key) as T | undefined);
}

function remember(key: string, value: unknown): void {
  cache.delete(key);
  cache.set(key, value);
  while (cache.size > CACHE_LIMIT) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) return;
    cache.delete(oldest);
  }
}

export function clearResourceCache(): void {
  cacheEpoch += 1;
  cache.clear();
  for (const listener of [...resetListeners]) listener();
}

registerAccountCacheReset(clearResourceCache);

export interface SilentResource<T> {
  data: T | undefined;
  error: unknown;
  loading: boolean;
  refresh: () => void;
}

interface ResourceState {
  key: string | null;
  resetEpoch: number;
  data: unknown;
  error: unknown;
  loading: boolean;
}

export function useSilentResource<T>({
  key,
  load,
  enabled = true,
  running = false,
  pollWhileRunning = false,
}: {
  key: string | null;
  load: () => Promise<T>;
  enabled?: boolean;
  running?: boolean;
  pollWhileRunning?: boolean;
}): SilentResource<T> {
  const resetEpoch = useSyncExternalStore(subscribeResourceCacheReset, getResourceCacheEpoch);
  const [state, setState] = useState<ResourceState>(() => ({
    key,
    resetEpoch,
    data: peekResource(key),
    error: null,
    loading: false,
  }));
  const loadRef = useRef(load);
  loadRef.current = load;
  const generationRef = useRef(0);
  const inFlightRef = useRef(false);
  const queuedRef = useRef(false);

  const refresh = useCallback(() => {
    if (key === null) return;
    if (inFlightRef.current) {
      queuedRef.current = true;
      return;
    }
    const generation = generationRef.current;
    const epoch = cacheEpoch;
    inFlightRef.current = true;
    setState((prev) => ({
      key,
      resetEpoch: epoch,
      data: prev.key === key && prev.resetEpoch === epoch ? prev.data : peekResource(key),
      error: null,
      loading: true,
    }));
    const settle = (patch: Partial<ResourceState>) => {
      if (generation !== generationRef.current || epoch !== cacheEpoch) return;
      inFlightRef.current = false;
      setState((prev) =>
        prev.key === key && prev.resetEpoch === epoch
          ? { ...prev, loading: false, ...patch }
          : prev,
      );
      if (queuedRef.current) {
        queuedRef.current = false;
        refresh();
      }
    };
    loadRef.current().then(
      (data) => {
        if (generation === generationRef.current && epoch === cacheEpoch) remember(key, data);
        settle({ data, error: null });
      },
      (error: unknown) => settle({ error: error ?? new Error('Load failed') }),
    );
  }, [key]);

  useEffect(() => {
    generationRef.current += 1;
    inFlightRef.current = false;
    queuedRef.current = false;
    if (!enabled || key === null) return;
    refresh();
    const onVisible = () => {
      if (document.visibilityState === 'visible') refresh();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      generationRef.current += 1;
      inFlightRef.current = false;
      queuedRef.current = false;
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [enabled, key, refresh, resetEpoch]);

  const wasRunningRef = useRef(running);
  useEffect(() => {
    const stopped = wasRunningRef.current && !running;
    wasRunningRef.current = running;
    if (stopped && enabled) refresh();
  }, [running, enabled, refresh]);

  useEffect(() => {
    if (!enabled || !running || !pollWhileRunning) return;
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') refresh();
    }, RUNNING_REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [enabled, running, pollWhileRunning, refresh]);

  const current = state.key === key && state.resetEpoch === resetEpoch;
  return {
    data: (current ? state.data : peekResource(key)) as T | undefined,
    error: current ? state.error : null,
    loading: current ? state.loading : enabled && key !== null,
    refresh,
  };
}
