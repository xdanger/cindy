import { useEffect, useMemo, useRef, useState } from 'react';
import { api } from './api';
import { buildModelPickerCatalog, type ModelPickerCatalog } from './modelPicker';
import type { RunnerMetaResponse } from './types';

const EMPTY_CATALOG: ModelPickerCatalog = {
  primaryItems: [],
  otherItems: [],
  allItems: [],
  hasPrimarySplit: false,
  availableAgents: [],
};

/**
 * Retains and subscribes to `DeviceConfigSyncStore` for a runner so inline thread
 * composers can render and refresh `ModelPicker` with zero duplicate primary RPCs.
 */
export function useRunnerModelCatalog({
  executorId,
  enabled,
  pickerOpen,
  refreshPluginsOnPickerOpen = true,
  autoRefreshModelsOnPickerOpen = true,
}: {
  executorId: string;
  enabled: boolean;
  pickerOpen: boolean;
  refreshPluginsOnPickerOpen?: boolean;
  autoRefreshModelsOnPickerOpen?: boolean;
}): {
  catalog: ModelPickerCatalog;
  runnerMeta: RunnerMetaResponse | null;
  loading: boolean;
} {
  const [runnerMeta, setRunnerMeta] = useState<RunnerMetaResponse | null>(() => {
    if (!enabled || !executorId) return null;
    const snap = api.getDeviceConfigSnapshot(executorId);
    if (snap && !snap.meta.agentsLoadError) return snap.meta;
    const mem = api.peekCachedRunnerMeta(executorId);
    return mem && !mem.agentsLoadError ? mem : null;
  });
  const [loadingPrimary, setLoadingPrimary] = useState(false);
  const [loadingRemote, setLoadingRemote] = useState(false);
  const loadingPrimaryRef = useRef(loadingPrimary);
  loadingPrimaryRef.current = loadingPrimary;

  useEffect(() => {
    if (!enabled || !executorId) {
      setRunnerMeta(null);
      setLoadingPrimary(false);
      setLoadingRemote(false);
      return;
    }

    let active = true;
    let liveSettled = false;
    const releaseDevice = api.retainDeviceConfig(executorId);

    const existingSnap = api.getDeviceConfigSnapshot(executorId);
    const hasCleanPrimary = Boolean(
      existingSnap &&
        existingSnap.primaryLoaded &&
        !existingSnap.hasStalePrimary &&
        !existingSnap.meta.agentsLoadError,
    );

    if (hasCleanPrimary && existingSnap) {
      liveSettled = true;
      setRunnerMeta(existingSnap.meta);
      setLoadingPrimary(false);
      if (!existingSnap.remoteCatalogsFresh) {
        setLoadingRemote(true);
        void api
          .getRunnerRemoteCatalogs(executorId)
          .catch(() => undefined)
          .finally(() => {
            if (active) setLoadingRemote(false);
          });
      } else {
        setLoadingRemote(false);
      }
      return () => {
        active = false;
        releaseDevice();
      };
    }

    if (
      existingSnap &&
      (existingSnap.primaryLoaded || existingSnap.coreReady) &&
      !existingSnap.meta.agentsLoadError
    ) {
      setRunnerMeta(existingSnap.meta);
      setLoadingPrimary(false);
    } else {
      setLoadingPrimary(true);
      const memCached = api.peekCachedRunnerMeta(executorId);
      if (memCached && !memCached.agentsLoadError) {
        setRunnerMeta(memCached);
      } else {
        setRunnerMeta(null);
        void api.getCachedRunnerMeta(executorId).then((cached) => {
          if (!active || liveSettled || !cached || cached.agentsLoadError) return;
          setRunnerMeta(cached);
        });
      }
    }

    const needsRemote = !existingSnap || !existingSnap.remoteCatalogsFresh;
    void api
      .getRunnerMeta(executorId, { onlyStale: true })
      .then((meta) => {
        if (!active) return;
        liveSettled = true;
        if (!meta.agentsLoadError) {
          setRunnerMeta(meta);
          if (needsRemote) {
            setLoadingRemote(true);
            void api
              .getRunnerRemoteCatalogs(executorId)
              .catch(() => undefined)
              .finally(() => {
                if (active) setLoadingRemote(false);
              });
          }
        }
      })
      .catch(() => undefined)
      .finally(() => {
        if (active) setLoadingPrimary(false);
      });

    return () => {
      active = false;
      releaseDevice();
    };
  }, [executorId, enabled]);

  useEffect(() => {
    if (!enabled || !executorId || !pickerOpen || !autoRefreshModelsOnPickerOpen) return;
    void api.autoRefreshRunnerModels?.(executorId, 'model-selector-open')?.catch(() => undefined);
  }, [executorId, enabled, pickerOpen, autoRefreshModelsOnPickerOpen]);

  useEffect(() => {
    if (!enabled || !executorId || !pickerOpen || loadingPrimaryRef.current) return;
    let active = true;
    const snap = api.getDeviceConfigSnapshot(executorId);
    const needsPrimary = !snap || !snap.primaryLoaded || snap.hasStalePrimary;
    const needsRemote = !snap || !snap.remoteCatalogsFresh;
    if (refreshPluginsOnPickerOpen) {
      void api.refreshRunnerPluginsForPicker(executorId).catch(() => undefined);
    }
    if (needsPrimary) {
      void api
        .getRunnerMeta(executorId, { onlyStale: true })
        .then((meta) => {
          if (!active || meta.agentsLoadError || !needsRemote) return;
          void api.getRunnerRemoteCatalogs(executorId).catch(() => undefined);
        })
        .catch(() => undefined);
    } else if (needsRemote) {
      void api.getRunnerRemoteCatalogs(executorId).catch(() => undefined);
    }
    return () => {
      active = false;
    };
  }, [executorId, enabled, pickerOpen, refreshPluginsOnPickerOpen]);

  useEffect(() => {
    if (!enabled || !executorId) return;
    return api.subscribeEvents((event) => {
      if (event.type !== 'device-config' || event.data.deviceId !== executorId) return;
      const snap = api.getDeviceConfigSnapshot(executorId);
      if (!snap || snap.meta.agentsLoadError) return;
      setRunnerMeta(snap.meta);
      if (snap.primaryLoaded || snap.coreReady) {
        setLoadingPrimary(false);
      }
    });
  }, [executorId, enabled]);

  const catalog = useMemo(
    () => (runnerMeta ? buildModelPickerCatalog(runnerMeta) : EMPTY_CATALOG),
    [runnerMeta],
  );

  return {
    catalog,
    runnerMeta,
    loading: loadingPrimary || (loadingRemote && catalog.allItems.length === 0),
  };
}
