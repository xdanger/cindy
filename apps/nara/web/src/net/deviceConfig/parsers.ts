import { readProviderMetadataContinuity } from '@cindy/device-link';
import { REMOTE_CATALOG_TRUST_TTL_MS } from '../../catalogTrust';
import type {
  NaraAgentCapabilitySnapshot,
  NaraCapabilityModel,
  NaraNewMakerDraftSnapshot,
  NaraProjectOrderSnapshot,
  NaraRemoteRunnerCatalog,
  RunnerMetaResponse,
  RunnerProjectAliasesSnapshot,
} from '../../types';
import type { ControlledLocationEntry } from './types';

export function copyProjectAliasesSnapshot(
  snapshot: RunnerProjectAliasesSnapshot,
  platform: string,
): RunnerProjectAliasesSnapshot {
  return {
    platform,
    aliases: snapshot.aliases.map(([k, v]) => [k, v] as [string, string]),
    ...(snapshot.icons?.length
      ? { icons: snapshot.icons.map(([k, v]) => [k, v] as [string, string]) }
      : {}),
  };
}

export function projectAliasesSnapshotsEqual(
  a: RunnerProjectAliasesSnapshot | undefined,
  b: RunnerProjectAliasesSnapshot | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  if (a.platform !== b.platform) return false;
  const pairsEqual = (x: ReadonlyArray<[string, string]>, y: ReadonlyArray<[string, string]>) =>
    x.length === y.length && x.every(([key, value], i) => key === y[i]![0] && value === y[i]![1]);
  return pairsEqual(a.aliases, b.aliases) && pairsEqual(a.icons ?? [], b.icons ?? []);
}

export function isValidWorkdirsPayload(raw: unknown): raw is unknown[] {
  if (!Array.isArray(raw)) return false;
  for (const item of raw) {
    if (typeof item === 'string') {
      if (!item.trim()) return false;
      continue;
    }
    if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
    const obj = item as Record<string, unknown>;
    const candidate = obj.path ?? obj.workingDir;
    if (typeof candidate !== 'string' || !candidate.trim()) return false;
    if (obj.exists !== undefined && typeof obj.exists !== 'boolean') return false;
    if (obj.hidden !== undefined && typeof obj.hidden !== 'boolean') return false;
  }
  return true;
}

export function extractVisibleWorkdirs(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const dirs: string[] = [];
  for (const item of raw) {
    let dirPath = '';
    if (typeof item === 'string') {
      dirPath = item.trim();
    } else if (item && typeof item === 'object') {
      const obj = item as Record<string, unknown>;
      if (obj.exists === false || obj.hidden === true) continue;
      const candidate = obj.path ?? obj.workingDir;
      if (typeof candidate === 'string') dirPath = candidate.trim();
    }
    if (!dirPath || seen.has(dirPath)) continue;
    seen.add(dirPath);
    dirs.push(dirPath);
  }
  return dirs;
}

export function parseCapabilityModels(raw: unknown): NaraCapabilityModel[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const models: NaraCapabilityModel[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const m = item as Record<string, unknown>;
    const id = typeof m.id === 'string' ? m.id.trim() : '';
    if (!id) continue;
    const label =
      (typeof m.label === 'string' && m.label.trim()) ||
      (typeof m.name === 'string' && m.name.trim()) ||
      (typeof m.displayName === 'string' && m.displayName.trim()) ||
      id;
    const efforts = Array.isArray(m.efforts)
      ? m.efforts.filter((e): e is string => typeof e === 'string' && e.length > 0)
      : [];
    const defaultEffort =
      typeof m.defaultEffort === 'string' && m.defaultEffort.length > 0
        ? m.defaultEffort
        : null;
    const description =
      typeof m.description === 'string' && m.description.trim()
        ? m.description.trim()
        : undefined;
    models.push({
      id,
      label,
      ...(description ? { description } : {}),
      efforts,
      defaultEffort,
      ...(typeof m.supportsFastMode === 'boolean'
        ? { supportsFastMode: m.supportsFastMode }
        : {}),
      ...(typeof m.supportsUltrafastMode === 'boolean'
        ? { supportsUltrafastMode: m.supportsUltrafastMode }
        : {}),
    });
  }
  return models;
}

export function parseAgentCapabilities(raw: unknown): NaraAgentCapabilitySnapshot | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const hasFastMode = typeof obj.hasFastMode === 'boolean' ? obj.hasFastMode : undefined;
  const rawManualCompact =
    obj.manualCompact && typeof obj.manualCompact === 'object' && !Array.isArray(obj.manualCompact)
      ? (obj.manualCompact as { supported?: unknown }).supported
      : undefined;
  const manualCompact = typeof rawManualCompact === 'boolean' ? rawManualCompact : undefined;
  const availableModels = parseCapabilityModels(obj.availableModels);
  const rawPermModes = Array.isArray(obj.permissionModes)
    ? obj.permissionModes.flatMap((entry) => {
        if (typeof entry === 'string' && entry.trim()) return [entry.trim()];
        if (
          entry &&
          typeof entry === 'object' &&
          typeof (entry as { id?: unknown }).id === 'string' &&
          (entry as { id: string }).id.trim()
        ) {
          return [(entry as { id: string }).id.trim()];
        }
        return [];
      })
    : [];
  const permissionModes = rawPermModes.length > 0 ? rawPermModes : undefined;
  if (
    hasFastMode === undefined &&
    manualCompact === undefined &&
    availableModels === undefined &&
    permissionModes === undefined
  ) {
    return undefined;
  }
  return {
    ...(hasFastMode !== undefined ? { hasFastMode } : {}),
    ...(manualCompact !== undefined ? { manualCompact } : {}),
    ...(availableModels !== undefined ? { availableModels } : {}),
    ...(permissionModes !== undefined ? { permissionModes } : {}),
  };
}

export function parseNewMakerDraft(raw: unknown): NaraNewMakerDraftSnapshot | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  return raw as NaraNewMakerDraftSnapshot;
}

export function parseProjectOrder(raw: unknown): NaraProjectOrderSnapshot | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const projectOrder = typeof obj.projectOrder === 'string' ? obj.projectOrder : undefined;
  const manualProjectOrder = Array.isArray(obj.manualProjectOrder)
    ? obj.manualProjectOrder.filter((item): item is string => typeof item === 'string')
    : undefined;
  if (!projectOrder && !manualProjectOrder) return undefined;
  return {
    ...(projectOrder ? { projectOrder } : {}),
    ...(manualProjectOrder ? { manualProjectOrder } : {}),
  };
}

export function isDomainTimestampTrusted(
  domainTs: number | undefined,
  fallbackTs: number | undefined,
  now: number,
): boolean {
  const effective = domainTs ?? fallbackTs;
  return typeof effective === 'number' && now - effective < REMOTE_CATALOG_TRUST_TTL_MS;
}

export function effectiveDomainFetchedAt(
  payload: unknown,
  now: number,
): { fetchedAt: number; expired: boolean; stale: boolean } {
  const continuity = readProviderMetadataContinuity(payload);
  if (!continuity) return { fetchedAt: now, expired: false, stale: false };
  if (continuity.remainingMs <= 0) {
    return { fetchedAt: now - REMOTE_CATALOG_TRUST_TTL_MS, expired: true, stale: true };
  }
  const budgetMs = Math.min(REMOTE_CATALOG_TRUST_TTL_MS, continuity.remainingMs);
  return {
    fetchedAt: now - (REMOTE_CATALOG_TRUST_TTL_MS - budgetMs),
    expired: false,
    stale: continuity.stale,
  };
}

export function isRemoteCatalogTrusted(entry: NaraRemoteRunnerCatalog, now: number): boolean {
  if (typeof entry.fetchedAt !== 'number' || now - entry.fetchedAt >= REMOTE_CATALOG_TRUST_TTL_MS) {
    return false;
  }
  if (
    entry.providers.length > 0 &&
    !isDomainTimestampTrusted(entry.providersFetchedAt, entry.fetchedAt, now)
  ) {
    return false;
  }
  if (
    entry.pluginEngines.length > 0 &&
    !isDomainTimestampTrusted(entry.pluginsFetchedAt, entry.fetchedAt, now)
  ) {
    return false;
  }
  return true;
}

export function filterTrustedRemoteCatalogs(
  entries: readonly NaraRemoteRunnerCatalog[] | undefined,
  now: number,
): NaraRemoteRunnerCatalog[] {
  if (!Array.isArray(entries)) return [];
  const out: NaraRemoteRunnerCatalog[] = [];
  for (const entry of entries) {
    if (entry.offline) {
      if (typeof entry.fetchedAt === 'number' && now - entry.fetchedAt < REMOTE_CATALOG_TRUST_TTL_MS) {
        out.push(entry);
      }
      continue;
    }
    const keepProviders =
      entry.providers.length > 0 &&
      isDomainTimestampTrusted(entry.providersFetchedAt, entry.fetchedAt, now);
    const keepPlugins =
      entry.pluginEngines.length > 0 &&
      isDomainTimestampTrusted(entry.pluginsFetchedAt, entry.fetchedAt, now);
    if (!keepProviders && !keepPlugins) continue;
    const timestamps: number[] = [];
    if (keepProviders) timestamps.push((entry.providersFetchedAt ?? entry.fetchedAt)!);
    if (keepPlugins) timestamps.push((entry.pluginsFetchedAt ?? entry.fetchedAt)!);
    out.push({
      ...entry,
      providers: keepProviders ? entry.providers : [],
      pluginEngines: keepPlugins ? entry.pluginEngines : [],
      fetchedAt: Math.min(...timestamps),
      ...(keepProviders
        ? { providersFetchedAt: entry.providersFetchedAt ?? entry.fetchedAt }
        : { providersFetchedAt: undefined }),
      ...(keepPlugins
        ? { pluginsFetchedAt: entry.pluginsFetchedAt ?? entry.fetchedAt }
        : { pluginsFetchedAt: undefined }),
    });
  }
  return out;
}

export function remoteCatalogsDiffer(
  prev: readonly NaraRemoteRunnerCatalog[] | undefined,
  next: readonly NaraRemoteRunnerCatalog[],
): boolean {
  const prevList = prev ?? [];
  if (prevList.length !== next.length) return true;
  for (let i = 0; i < prevList.length; i += 1) {
    const a = prevList[i]!;
    const b = next[i]!;
    if (
      a.deviceId !== b.deviceId ||
      a.providers.length !== b.providers.length ||
      a.pluginEngines.length !== b.pluginEngines.length ||
      a.fetchedAt !== b.fetchedAt ||
      a.providersFetchedAt !== b.providersFetchedAt ||
      a.pluginsFetchedAt !== b.pluginsFetchedAt ||
      a.offline !== b.offline
    ) {
      return true;
    }
  }
  return false;
}

export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<R>,
  shouldContinue?: () => boolean,
): Promise<{ results: R[]; aborted: boolean }> {
  if (items.length === 0) return { results: [], aborted: false };
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  let aborted = false;
  const workerCount = Math.min(Math.max(1, limit), items.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIndex < items.length) {
        if (shouldContinue && !shouldContinue()) {
          aborted = true;
          return;
        }
        const index = nextIndex;
        nextIndex += 1;
        results[index] = await worker(items[index]!);
      }
    }),
  );
  return { results, aborted };
}

export function parseControlledLocations(raw: unknown): {
  status: 'complete' | 'degraded';
  locations: ControlledLocationEntry[];
} | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (!Array.isArray(obj.locations)) return null;
  const status = obj.status === 'degraded' ? 'degraded' : 'complete';
  const out: ControlledLocationEntry[] = [];
  for (const item of obj.locations) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const agentDeviceId = typeof rec.agentDeviceId === 'string' ? rec.agentDeviceId.trim() : '';
    const name = typeof rec.name === 'string' ? rec.name.trim() : '';
    if (!agentDeviceId) continue;
    out.push({ agentDeviceId, name: name || agentDeviceId });
  }
  return { status, locations: out };
}

export function makeEmptyMeta(deviceId: string): RunnerMetaResponse {
  return {
    deviceId,
    workdirs: [],
    agents: [],
    agentsLoadError: null,
    providers: [],
    providersLoadError: null,
    favorites: [],
    favoritesLoaded: false,
    pluginEngines: [],
  };
}
