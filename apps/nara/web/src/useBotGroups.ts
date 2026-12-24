import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  BOT_GROUP_REMOTE_COLLECTION_ID,
  type BotGroupRemoteChatData,
} from '@cindy/maker-shared/botGroupChat';
import { api } from './api';
import { classifySyncErrorCode, diagnosticsReporter } from './diagnosticsReporter';
import { useI18n } from './i18n';
import { extractErrorCode } from './net/channelErrors';
import {
  botGroupReadStore,
  botGroupsListStore,
  buildUnifiedBotGroups,
  clearArchivedFlagInCachedBotGroupDetails,
  isBotGroupUnsupportedError,
  listRemoteBotGroupsOnDevice,
  peekCachedBotGroupDetail,
  updateLocalBotGroupRead,
  writeCachedBotGroupDetail,
  type BotGroupExecutionTier,
  type BotGroupHostEntry,
  type BotGroupLocalReadState,
  type UnifiedBotGroup,
} from './net/botGroups';
import type { RunnerDevice } from './types';
import { readDocumentVisible, useDocumentVisible } from './useDocumentVisible';

const REFRESH_COALESCE_MS = 150;
const RETRY_DELAYS_MS: readonly number[] = [5_000, 10_000];

interface ListRetry {
  attempts: number;
  timer: ReturnType<typeof setTimeout> | null;
}

export interface UseBotGroupsResult {
  groups: UnifiedBotGroup[];
  loading: boolean;
  readStateByGroupId: Record<string, BotGroupLocalReadState>;
  detailByGroupId: Record<string, BotGroupRemoteChatData>;
  refreshGroups: (deviceIds?: readonly string[]) => Promise<void>;
  recordGroupDetail: (
    deviceId: string,
    detail: BotGroupRemoteChatData,
    executionTier?: BotGroupExecutionTier,
  ) => void;
  recordGroupRead: (groupId: string, patch: BotGroupLocalReadState) => void;
}

function canReadGroups(runners: readonly RunnerDevice[], deviceId: string): boolean {
  return runners.some(
    (runner) => runner.deviceId === deviceId && runner.online && runner.remoteControlEnabled,
  );
}

export function useBotGroups({
  authenticated,
  accountScope,
  runners,
}: {
  authenticated: boolean;
  accountScope: string | null;
  runners: readonly RunnerDevice[];
}): UseBotGroupsResult {
  const { locale } = useI18n();
  const documentVisible = useDocumentVisible();
  const [groups, setGroups] = useState<UnifiedBotGroup[]>(() =>
    authenticated && accountScope ? botGroupsListStore.get(accountScope) : [],
  );
  const [readStateByGroupId, setReadStateByGroupId] = useState<
    Record<string, BotGroupLocalReadState>
  >(() => (authenticated && accountScope ? botGroupReadStore.get(accountScope) : {}));
  const [detailByGroupId, setDetailByGroupId] = useState<Record<string, BotGroupRemoteChatData>>(
    {},
  );
  const [loading, setLoading] = useState(false);

  const runnersRef = useRef<readonly RunnerDevice[]>(runners);
  runnersRef.current = runners;
  const scopeRef = useRef<string | null>(accountScope);
  scopeRef.current = accountScope;
  const localeRef = useRef(locale);
  localeRef.current = locale;

  const entriesByDeviceRef = useRef<Map<string, BotGroupHostEntry[]>>(new Map());
  const executionTierByHostGroupRef = useRef<Map<string, BotGroupExecutionTier>>(new Map());
  const unsupportedDeviceVersionRef = useRef<Map<string, string>>(new Map());
  const deviceRequestSeqRef = useRef<Map<string, number>>(new Map());
  const retryByDeviceRef = useRef<Map<string, ListRetry>>(new Map());
  const wasDocumentVisibleRef = useRef(documentVisible);
  const refreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingDevicesRef = useRef<Set<string> | null>(null);
  const generationRef = useRef(0);

  const onlineRunnerKey = useMemo(
    () =>
      runners
        .filter((runner) => runner.online && runner.remoteControlEnabled)
        .map((runner) => runner.deviceId)
        .sort()
        .join('\u0000'),
    [runners],
  );
  const stableOnlineRunnerIds = useMemo(
    () => (onlineRunnerKey ? onlineRunnerKey.split('\u0000') : []),
    [onlineRunnerKey],
  );

  const recomputeUnified = useCallback(() => {
    const scope = scopeRef.current;
    const allEntries: BotGroupHostEntry[] = [];
    for (const entries of entriesByDeviceRef.current.values()) {
      for (const entry of entries) {
        const tier = executionTierByHostGroupRef.current.get(
          `${entry.deviceId}::${entry.item.ref.id}`,
        );
        allEntries.push(tier !== undefined ? { ...entry, executionTier: tier } : entry);
      }
    }
    const next = buildUnifiedBotGroups(allEntries, runnersRef.current);
    setGroups(next);
    if (scope) {
      botGroupsListStore.set(scope, next);
    }
  }, []);

  const clearRetry = useCallback((deviceId: string) => {
    const timer = retryByDeviceRef.current.get(deviceId)?.timer;
    if (timer) clearTimeout(timer);
    retryByDeviceRef.current.delete(deviceId);
  }, []);

  const clearAllRetries = useCallback(() => {
    for (const deviceId of [...retryByDeviceRef.current.keys()]) clearRetry(deviceId);
  }, [clearRetry]);

  const clearScheduledRefresh = useCallback(() => {
    if (refreshTimerRef.current !== null) {
      clearTimeout(refreshTimerRef.current);
      refreshTimerRef.current = null;
    }
    pendingDevicesRef.current = null;
  }, []);

  useEffect(() => {
    generationRef.current += 1;
    clearScheduledRefresh();
    clearAllRetries();
    entriesByDeviceRef.current.clear();
    executionTierByHostGroupRef.current.clear();
    unsupportedDeviceVersionRef.current.clear();
    deviceRequestSeqRef.current.clear();
    if (!authenticated || !accountScope) {
      setGroups([]);
      setReadStateByGroupId({});
      setDetailByGroupId({});
      return;
    }
    const cachedGroups = botGroupsListStore.get(accountScope);
    for (const group of cachedGroups) {
      for (const entry of Object.values(group.hosts)) {
        const list = entriesByDeviceRef.current.get(entry.deviceId);
        if (list) list.push(entry);
        else entriesByDeviceRef.current.set(entry.deviceId, [entry]);
      }
    }
    setGroups(cachedGroups);
    setReadStateByGroupId(botGroupReadStore.get(accountScope));
    const seededDetails: Record<string, BotGroupRemoteChatData> = {};
    for (const group of cachedGroups) {
      const detail = peekCachedBotGroupDetail(accountScope, group.id);
      if (detail) seededDetails[group.id] = detail;
    }
    setDetailByGroupId(seededDetails);
  }, [authenticated, accountScope, clearAllRetries, clearScheduledRefresh]);

  useEffect(() => {
    if (!authenticated || !accountScope) return undefined;
    const unsubRead = botGroupReadStore.subscribe(accountScope, () => {
      setReadStateByGroupId(botGroupReadStore.get(accountScope));
    });
    return unsubRead;
  }, [authenticated, accountScope]);

  const readGroups = useCallback(
    async (targetDeviceIds: readonly string[] | undefined, automatic: boolean) => {
      if (!authenticated || !scopeRef.current) return;
      const startGen = generationRef.current;
      const currentRunners = runnersRef.current;
      const runnerById = new Map(currentRunners.map((r) => [r.deviceId, r]));
      const candidates = (
        targetDeviceIds
          ? targetDeviceIds
          : currentRunners
              .filter((r) => r.online && r.remoteControlEnabled)
              .map((r) => r.deviceId)
      ).filter((deviceId) => {
        const runner = runnerById.get(deviceId);
        if (!runner || !runner.online || !runner.remoteControlEnabled) return false;
        const unsupportedVersion = unsupportedDeviceVersionRef.current.get(deviceId);
        const currentVersion = runner.appVersion ?? '';
        if (unsupportedVersion !== undefined && unsupportedVersion === currentVersion) {
          return false;
        }
        return true;
      });
      if (candidates.length === 0) {
        recomputeUnified();
        return;
      }

      setLoading(true);
      try {
        const now = Date.now();
        const requestSeqs = candidates.map((deviceId) => {
          if (!automatic) clearRetry(deviceId);
          const seq = (deviceRequestSeqRef.current.get(deviceId) ?? 0) + 1;
          deviceRequestSeqRef.current.set(deviceId, seq);
          return seq;
        });
        const retryLater = (deviceId: string, error: unknown) => {
          const attempts = retryByDeviceRef.current.get(deviceId)?.attempts ?? 0;
          const delay = RETRY_DELAYS_MS[attempts];
          if (delay === undefined) {
            diagnosticsReporter.record({
              level: 'warn',
              category: 'sync-error',
              code: 'BOT_GROUP_LIST_RETRY_EXHAUSTED',
              message: 'Group list retries exhausted',
              runnerId: deviceId,
              meta: {
                attempts,
                errorCode: classifySyncErrorCode(
                  error instanceof Error ? error.message : String(error ?? ''),
                  extractErrorCode(error),
                ),
              },
            });
            return;
          }
          const timer = setTimeout(() => {
            if (!readDocumentVisible() || !canReadGroups(runnersRef.current, deviceId)) {
              clearRetry(deviceId);
              return;
            }
            retryByDeviceRef.current.set(deviceId, { attempts: attempts + 1, timer: null });
            void readGroups([deviceId], true);
          }, delay);
          retryByDeviceRef.current.set(deviceId, { attempts, timer });
        };
        const results = await Promise.allSettled(
          candidates.map(async (deviceId, index) => {
            try {
              const items = await listRemoteBotGroupsOnDevice(deviceId, localeRef.current);
              return { deviceId, items };
            } catch (error) {
              if (
                generationRef.current === startGen &&
                deviceRequestSeqRef.current.get(deviceId) === requestSeqs[index] &&
                !isBotGroupUnsupportedError(error)
              ) {
                retryLater(deviceId, error);
              }
              throw error;
            }
          }),
        );
        if (generationRef.current !== startGen) return;

        let changed = false;
        const activeGroupIds = new Set<string>();
        for (let i = 0; i < candidates.length; i += 1) {
          const deviceId = candidates[i]!;
          if (deviceRequestSeqRef.current.get(deviceId) !== requestSeqs[i]) {
            continue;
          }
          const result = results[i]!;
          const runner = runnerById.get(deviceId);
          if (result.status === 'fulfilled') {
            clearRetry(deviceId);
            unsupportedDeviceVersionRef.current.delete(deviceId);
            const deviceName = runner?.name ?? deviceId;
            const entries: BotGroupHostEntry[] = result.value.items.map((item) => {
              activeGroupIds.add(item.ref.id);
              return {
                deviceId,
                deviceName,
                item,
                fetchedAt: now,
              };
            });
            entriesByDeviceRef.current.set(deviceId, entries);
            changed = true;
          } else if (isBotGroupUnsupportedError(result.reason)) {
            clearRetry(deviceId);
            unsupportedDeviceVersionRef.current.set(deviceId, runner?.appVersion ?? '');
            if (entriesByDeviceRef.current.delete(deviceId)) {
              changed = true;
            }
          }
        }
        if (activeGroupIds.size > 0) {
          const restoredIds = clearArchivedFlagInCachedBotGroupDetails(
            scopeRef.current,
            activeGroupIds,
          );
          if (restoredIds.length > 0) {
            setDetailByGroupId((prev) => {
              let updated = false;
              const next = { ...prev };
              for (const id of restoredIds) {
                const detail = next[id];
                if (detail?.archived) {
                  next[id] = { ...detail, archived: false };
                  updated = true;
                }
              }
              return updated ? next : prev;
            });
          }
        }
        if (changed) {
          recomputeUnified();
        }
      } finally {
        if (generationRef.current === startGen) {
          setLoading(false);
        }
      }
    },
    [authenticated, clearRetry, recomputeUnified],
  );

  const refreshGroups = useCallback(
    (targetDeviceIds?: readonly string[]) => readGroups(targetDeviceIds, false),
    [readGroups],
  );

  const scheduleRefresh = useCallback(
    (deviceIds?: readonly string[]) => {
      if (!deviceIds) {
        pendingDevicesRef.current = null;
      } else if (pendingDevicesRef.current !== null || refreshTimerRef.current === null) {
        if (pendingDevicesRef.current === null) {
          pendingDevicesRef.current = new Set(deviceIds);
        } else {
          for (const id of deviceIds) pendingDevicesRef.current.add(id);
        }
      }
      if (refreshTimerRef.current !== null) return;
      refreshTimerRef.current = setTimeout(() => {
        refreshTimerRef.current = null;
        const targets = pendingDevicesRef.current ? [...pendingDevicesRef.current] : undefined;
        pendingDevicesRef.current = null;
        void refreshGroups(targets);
      }, REFRESH_COALESCE_MS);
    },
    [refreshGroups],
  );

  useEffect(() => {
    return () => {
      clearScheduledRefresh();
      generationRef.current += 1;
      clearAllRetries();
    };
  }, [clearAllRetries, clearScheduledRefresh]);

  useEffect(() => {
    if (!authenticated || !accountScope) return;
    if (stableOnlineRunnerIds.length === 0) {
      recomputeUnified();
      return;
    }
    void refreshGroups(stableOnlineRunnerIds);
  }, [authenticated, accountScope, stableOnlineRunnerIds, refreshGroups, recomputeUnified]);

  useEffect(() => {
    const wasVisible = wasDocumentVisibleRef.current;
    wasDocumentVisibleRef.current = documentVisible;
    if (!authenticated || !documentVisible || stableOnlineRunnerIds.length === 0) return undefined;
    const releases = stableOnlineRunnerIds.map((deviceId) => api.retainBotGroupView(deviceId));
    if (!wasVisible) {
      void refreshGroups(stableOnlineRunnerIds);
    }
    return () => {
      for (const release of releases) release();
    };
  }, [authenticated, documentVisible, stableOnlineRunnerIds, refreshGroups]);

  useEffect(() => {
    if (!authenticated) return undefined;
    return api.subscribeEvents((event) => {
      if (event.type === 'remote-resources-changed') {
        const data = event.data as {
          deviceId?: string;
          collectionId?: string;
        };
        if (data?.collectionId !== BOT_GROUP_REMOTE_COLLECTION_ID) return;
        if (data.deviceId) {
          unsupportedDeviceVersionRef.current.delete(data.deviceId);
          scheduleRefresh([data.deviceId]);
        } else {
          scheduleRefresh();
        }
      } else if (event.type === 'presence') {
        const data = event.data as {
          deviceId?: string;
          online?: boolean;
          remoteControlEnabled?: boolean;
          becameConnectable?: boolean;
        };
        if (data?.deviceId) {
          if (data.becameConnectable) {
            unsupportedDeviceVersionRef.current.delete(data.deviceId);
            scheduleRefresh([data.deviceId]);
          } else {
            recomputeUnified();
          }
        }
      } else if (event.type === 'runner-removed') {
        const data = event.data as { deviceId?: string } | undefined;
        if (data?.deviceId) {
          deviceRequestSeqRef.current.set(
            data.deviceId,
            (deviceRequestSeqRef.current.get(data.deviceId) ?? 0) + 1,
          );
          clearRetry(data.deviceId);
          unsupportedDeviceVersionRef.current.delete(data.deviceId);
          if (entriesByDeviceRef.current.delete(data.deviceId)) {
            recomputeUnified();
          }
        }
      } else if (event.type === 'status') {
        const data = event.data as { state?: string } | undefined;
        if (data?.state === 'online') {
          scheduleRefresh();
        }
      }
    });
  }, [authenticated, clearRetry, recomputeUnified, scheduleRefresh]);

  const recordGroupDetail = useCallback(
    (
      deviceId: string,
      detail: BotGroupRemoteChatData,
      executionTier?: BotGroupExecutionTier,
    ) => {
      if (executionTier !== undefined) {
        executionTierByHostGroupRef.current.set(`${deviceId}::${detail.id}`, executionTier);
      }
      writeCachedBotGroupDetail(scopeRef.current, detail);
      setDetailByGroupId((prev) => (prev[detail.id] === detail ? prev : { ...prev, [detail.id]: detail }));
    },
    [],
  );

  const recordGroupRead = useCallback((groupId: string, patch: BotGroupLocalReadState) => {
    const scope = scopeRef.current;
    if (!scope) return;
    const next = updateLocalBotGroupRead(scope, groupId, patch);
    setReadStateByGroupId(next);
  }, []);

  return {
    groups,
    loading,
    readStateByGroupId,
    detailByGroupId,
    refreshGroups,
    recordGroupDetail,
    recordGroupRead,
  };
}
