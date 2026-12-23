import { useEffect, useMemo, useState } from 'react';
import { registerAccountCacheReset } from '../../accountCacheReset';
import { api } from '../../api';
import { buildModelPickerCatalog, type ModelPickerCatalog } from '../../modelPicker';
import type { ScheduleWriteSupport } from '../../scheduleEditing';
import type { RunnerDevice, RunnerMetaResponse, RunnerProjectAliasesSnapshot } from '../../types';
import { EMPTY_CATALOG } from '../newThread/prefs';

export const isRunnerReady = (runner: RunnerDevice) => runner.online && runner.remoteControlEnabled;

export interface AutomationDevice {
  catalog: ModelPickerCatalog;
  loading: boolean;
  recentDirs: string[];
  aliases: RunnerProjectAliasesSnapshot | null;
}

const NO_DIRS: string[] = [];

export function useAutomationDevice(deviceId: string): AutomationDevice {
  const [loadedDeviceId, setLoadedDeviceId] = useState('');
  const [meta, setMeta] = useState<RunnerMetaResponse | null>(null);
  const [recentDirs, setRecentDirs] = useState<string[]>([]);
  const [aliases, setAliases] = useState<RunnerProjectAliasesSnapshot | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    setLoadedDeviceId(deviceId);
    if (!deviceId) {
      setLoading(false);
      return;
    }
    let active = true;
    const release = api.retainDeviceConfig(deviceId);
    const showMeta = (next: RunnerMetaResponse | null | undefined) => {
      if (active && next && !next.agentsLoadError) setMeta(next);
    };
    setMeta(null);
    showMeta(api.getDeviceConfigSnapshot(deviceId)?.meta ?? api.peekCachedRunnerMeta(deviceId));
    setRecentDirs(api.peekCachedRunnerWorkdirs(deviceId) ?? []);
    setAliases(api.peekCachedRunnerProjectAliases(deviceId));
    setLoading(true);
    void api
      .getRunnerMeta(deviceId, { onlyStale: true })
      .then((next) => {
        showMeta(next);
        void api.getRunnerRemoteCatalogs(deviceId).catch(() => undefined);
      })
      .catch(() => undefined)
      .finally(() => {
        if (active) setLoading(false);
      });
    void api
      .getRunnerWorkdirs(deviceId)
      .then((dirs) => {
        if (active) setRecentDirs(dirs);
      })
      .catch(() => undefined);
    void api
      .getRunnerProjectAliases(deviceId)
      .then((next) => {
        if (active && next) setAliases(next);
      })
      .catch(() => undefined);
    const unsubscribe = api.subscribeEvents((event) => {
      if (event.type !== 'device-config' || event.data.deviceId !== deviceId) return;
      showMeta(event.data.snapshot?.meta ?? api.getDeviceConfigSnapshot(deviceId)?.meta);
    });
    return () => {
      active = false;
      unsubscribe();
      release();
    };
  }, [deviceId]);

  const catalog = useMemo(() => (meta ? buildModelPickerCatalog(meta) : EMPTY_CATALOG), [meta]);
  if (loadedDeviceId !== deviceId) {
    return { catalog: EMPTY_CATALOG, loading: true, recentDirs: NO_DIRS, aliases: null };
  }
  return { catalog, loading: loading && catalog.allItems.length === 0, recentDirs, aliases };
}

const supportByDevice = new Map<string, ScheduleWriteSupport>();
const refreshing = new Map<string, Promise<ScheduleWriteSupport>>();
let supportEpoch = 0;

export function clearScheduleWriteSupportCache(): void {
  supportEpoch += 1;
  supportByDevice.clear();
  refreshing.clear();
}

registerAccountCacheReset(clearScheduleWriteSupportCache);

export async function readWriteSupport(deviceId: string): Promise<ScheduleWriteSupport> {
  const epoch = supportEpoch;
  const pending = refreshing.get(deviceId);
  if (pending) {
    await pending.catch(() => undefined);
    if (epoch !== supportEpoch) {
      throw Object.assign(new Error('Account scope changed'), { code: 'ACCOUNT_SCOPE_CHANGED' });
    }
  }
  const known = supportByDevice.get(deviceId);
  if (known?.modelSelection && known.desktopNotification !== undefined) return known;
  return refreshWriteSupport(deviceId);
}

export async function refreshWriteSupport(deviceId: string): Promise<ScheduleWriteSupport> {
  const epoch = supportEpoch;
  const request = api.getScheduleWriteSupport(deviceId);
  refreshing.set(deviceId, request);
  try {
    const support = await request;
    if (epoch !== supportEpoch) {
      throw Object.assign(new Error('Account scope changed'), { code: 'ACCOUNT_SCOPE_CHANGED' });
    }
    if (refreshing.get(deviceId) === request) supportByDevice.set(deviceId, support);
    return support;
  } finally {
    if (refreshing.get(deviceId) === request) refreshing.delete(deviceId);
  }
}

export function useDesktopNotificationSupport(deviceId: string, reachable: boolean): boolean {
  const [, setLoaded] = useState(0);
  useEffect(() => {
    if (!deviceId || !reachable) return;
    let active = true;
    refreshWriteSupport(deviceId).then(
      () => active && setLoaded((count) => count + 1),
      () => undefined,
    );
    return () => {
      active = false;
    };
  }, [deviceId, reachable]);
  return supportByDevice.get(deviceId)?.desktopNotification !== false;
}
