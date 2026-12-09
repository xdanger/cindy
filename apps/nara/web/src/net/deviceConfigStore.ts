/**
 * Persistent per-device configuration sync store for Nara (runcindy.com).
 *
 * Subscribes to the same account-level push channels carried over the existing
 * `sessions` topic between Cindy Desktop clients (`maker:provider:changed`,
 * `provider-group:changed`, `maker:agents:changed`, `maker:plugin-engines:changed`,
 * `maker:model-favorites:changed`, `maker:model-catalog:changed`,
 * `maker:remote-resources:changed`, `subscription-accounts:changed`,
 * `maker:new-maker-draft:changed`, `sidebar-settings:project-order-changed`,
 * `local-db:sessions:created`, `local-db:recent-workdirs:changed`).
 *
 * Each `(deviceId, domain)` refresh is single-flight and coalesces concurrent
 * invalidations into at most one trailing refresh, preventing push storms while
 * keeping device, directory, and model catalogs fresh without blocking primary
 * task submission on slow sibling runners.
 */
import {
  CONTROLLER_CAPABILITY_PROVIDER_LOGO_KINDS_V2,
  MODEL_FAVORITES_CHANGED,
  MODEL_FAVORITES_GET,
  PROVIDER_SHARE_RECEIVED_CATALOGS_CHANNEL,
  REMOTE_RESOURCE_CHANGED_CHANNEL,
  parseModelFavorites,
  parseProviderShareReceivedCatalogs,
  providerPickerListArgs,
  providerSharePickerState,
  readProviderMetadataContinuity,
} from '@cindy/device-link';
import {
  filterRemoteEnabledProviders,
  isPluginEngineOfferedRemotely,
  isPluginEngineProviderId,
  normalizePluginEngines,
  parseProviderListPayload,
} from '../modelPickerPure';
import {
  parseSyncedProjectOrderSnapshot,
  SIDEBAR_GET_PROJECT_ORDER_CHANNEL,
} from '@cindy/maker-shared/project-order-sync';
import { parseHostProjectAliases } from './projectNaming';
import type {
  NaraAgentCapabilitySnapshot,
  NaraCapabilityModel,
  NaraModelFavorite,
  NaraNewMakerDraftSnapshot,
  NaraPluginEngine,
  NaraProjectOrderSnapshot,
  NaraRemoteRunnerCatalog,
  RunnerDevice,
  RunnerMetaResponse,
  RunnerProjectAliasesSnapshot,
  RunnerRemoteCatalogsResult,
} from '../types';

export type ConfigDomain =
  | 'agents'
  | 'providers'
  | 'favorites'
  | 'plugins'
  | 'workdirs'
  | 'projectAliases'
  | 'newMakerDraft'
  | 'projectOrder'
  | 'remoteCatalogs';

interface CoalescedSlot<T> {
  inFlight: Promise<T> | null;
  dirty: boolean;
  invalidatedInFlight: boolean;
}

interface ControlledLocationEntry {
  agentDeviceId: string;
  name: string;
}

export interface DeviceConfigStoreDeps {
  invoke: <T = unknown>(deviceId: string, channel: string, args: unknown[]) => Promise<T>;
  listRunners: () => Promise<RunnerDevice[]>;
  getCachedRunners: () => readonly RunnerDevice[];
  getScopeGeneration: () => number;
  recordLog: (level: 'info' | 'warn' | 'error', message: string) => void;
  onMetaUpdated: (
    deviceId: string,
    meta: RunnerMetaResponse,
    preserve: {
      workdirs: boolean;
      projectAliases: boolean;
      agents: boolean;
      providers: boolean;
      favorites: boolean;
      pluginEngines: boolean;
      remoteCatalogs: boolean;
    },
  ) => void;
  onChanged: (deviceId: string, domains: readonly ConfigDomain[]) => void;
  /** Optional cross-tab visibility override (true when any leader/follower retaining this device is visible). */
  isDeviceVisible?: (deviceId: string) => boolean;
}

export interface DeviceConfigSnapshot {
  deviceId: string;
  meta: RunnerMetaResponse;
  /** True once the primary runner's initial agents/providers/favorites/plugins load has settled. */
  primaryLoaded: boolean;
  /** True as soon as agents + providers have answered live (enough to submit a valid built-in route). */
  coreReady: boolean;
  /** True while the primary runner's initial load is still in flight. */
  primaryLoading: boolean;
  /** True while an explicit workdirs refresh is in flight. */
  workdirsLoading: boolean;
  /** True while optional remote/share discovery is running in the background. */
  remoteLoading: boolean;
  /** True when remote catalogs are already live and not marked stale. */
  remoteCatalogsFresh: boolean;
  /** True when any primary config domain was invalidated while closed or needs refresh. */
  hasStalePrimary: boolean;
  /** True when recent workdirs were invalidated or have not yet answered live. */
  hasStaleWorkdirs: boolean;
  /** True when custom project aliases were invalidated or have not yet answered live. */
  hasStaleProjectAliases: boolean;
}

interface InternalDeviceState {
  deviceId: string;
  meta: RunnerMetaResponse;
  primaryLoaded: boolean;
  primaryLoading: boolean;
  workdirsLoading: boolean;
  remoteLoading: boolean;
  /** True once at least one domain has been read or hydrated for this device. */
  tracked: boolean;
  /** Devices/shares currently referenced by this task runner's remoteCatalogs. */
  referencedRemoteDeviceIds: Set<string>;
  /** Same-account sibling devices confirmed eligible by `maker:model-catalog:read { op: 'locations' }` (`deviceId -> name`). */
  eligibleRemoteDevices: Map<string, string>;
  /** True once a complete `locations` response has been observed for this task runner. */
  locationsKnown: boolean;
  /** Monotonic link/presence epoch so pre-close in-flight reads never clear post-close invalidation. */
  linkEpoch: number;
  /** Monotonic per-domain invalidation counters so in-flight reads never clear newer invalidations. */
  domainVersions: Map<ConfigDomain, number>;
  /** Deadline epoch ms until which a deferred post-install/post-login plugin follow-up should arm once visible. */
  pluginFollowUpPendingUntil: number;
  /** Coalesced intent for trailing `refreshPlugins` passes to arm a follow-up if the engine list changed. */
  pluginFollowUpIfChanged: boolean;
  /** Per-sibling deadlines for deferred remote plugin follow-ups received while inactive/hidden. */
  remotePluginFollowUpPendingUntil: Map<string, number>;
  /** Coalesced per-sibling intent for trailing `refreshRemoteSourcePlugins` passes to follow up on change. */
  remotePluginFollowUpIfChanged: Set<string>;
  /** Monotonic per-sibling sequence bumped by targeted `refreshRemoteSourcePlugins` updates. */
  remoteSourcePluginSeq: Map<string, number>;
  /** Sibling sources whose targeted plugin refresh failed or was invalidated while inactive. */
  staleRemotePluginSources: Set<string>;
  /** Monotonic per-sibling stale version so older discovery passes cannot clear newer targeted failures. */
  remoteSourcePluginStaleVersion: Map<string, number>;
  /** Monotonic invalidation generations (host-wide & per-sibling), in-flight read gen, and highest completed gen. */
  remotePluginHostInvalidationGen: number;
  remoteSourcePluginInvalidationGen: Map<string, number>;
  remoteSourcePluginInFlightGen: Map<string, number>;
  remoteSourcePluginCoveredGen: Map<string, number>;
  /** Pending relayed plugin invalidations received while discovery was in flight (target generation per source or host-wide). */
  pendingControlledPluginAllGen: number;
  pendingControlledPluginSources: Map<string, number>;
  /** Domains invalidated while no active UI consumer was watching this device. */
  staleDomains: Set<ConfigDomain>;
  /** Local favorites read from this device itself (empty if none or failed). */
  localFavorites: NaraModelFavorite[];
  /** Per-domain confirmation flags so unread or failed domains never overwrite persisted cache. */
  workdirsConfirmed: boolean;
  projectAliasesConfirmed: boolean;
  agentsConfirmed: boolean;
  providersConfirmed: boolean;
  favoritesConfirmed: boolean;
  pluginEnginesConfirmed: boolean;
  remoteCatalogsConfirmed: boolean;
  /** True when the last remote discovery completed with at least one transient failure. */
  remoteCatalogsIncomplete: boolean;
  /** False once the task runner explicitly rejected `maker:model-catalog:read` (Node Host / legacy). */
  remoteCatalogsUnsupported: boolean;
  /** Last live confirmation epoch ms for local plugin engines (bounded TTL for non-forwarded pref changes). */
  pluginsFetchedAt: number;
  /** Last live confirmation epoch ms for custom project aliases (bounded revalidation TTL for missed pre-subscribe pushes). */
  projectAliasesFetchedAt: number;
  /** Live-only confirmation flags so delayed cache hydration never clobbers fresher live data. */
  workdirsLive: boolean;
  projectAliasesLive: boolean;
  projectOrderConfirmed: NaraProjectOrderSnapshot | null;
  projectOrderFetchedAt: number;
  agentsLive: boolean;
  providersLive: boolean;
  favoritesLive: boolean;
  pluginEnginesLive: boolean;
  remoteCatalogsLive: boolean;
}

function copyProjectAliasesSnapshot(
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

function projectAliasesSnapshotsEqual(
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
      if (obj.exists === false) continue;
      const candidate = obj.path ?? obj.workingDir;
      if (typeof candidate === 'string') dirPath = candidate.trim();
    }
    if (!dirPath || seen.has(dirPath)) continue;
    seen.add(dirPath);
    dirs.push(dirPath);
  }
  return dirs;
}

function parseCapabilityModels(raw: unknown): NaraCapabilityModel[] | undefined {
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

function parseNewMakerDraft(raw: unknown): NaraNewMakerDraftSnapshot | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  return raw as NaraNewMakerDraftSnapshot;
}

function parseProjectOrder(raw: unknown): NaraProjectOrderSnapshot | undefined {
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

/** Bounded reuse window for previously confirmed remote catalogs during transient failures. */
const REMOTE_CATALOG_TRUST_TTL_MS = 5 * 60 * 1000;
/**
 * Empty invalidation channels emitted by newer Cindy Desktop / Node Host versions over the
 * persistent `sessions` topic. Defined locally so Nara stays decoupled from branch merge order.
 */
const PLUGIN_ENGINES_CHANGED_CHANNEL = 'maker:plugin-engines:changed';
const CONTROLLED_PLUGIN_ENGINES_CHANGED_CHANNEL = 'maker:controlled-plugin-engines:changed';
const PROVIDER_GROUP_CHANGED_CHANNEL = 'provider-group:changed';
/** Bounded freshness TTL for local plugin engines (fallback for older Desktops without `maker:plugin-engines:changed`). */
const PLUGINS_FRESH_TTL_MS = 10 * 1000;
/** Delayed re-read after plugin install, account login, or `maker:refresh-plugin-engines` so async `PUT /harnesses` settles. */
const PLUGIN_REFRESH_REREAD_DELAY_MS = 2500;
/** Max age for carrying a hidden-tab plugin install/login follow-up into the next visible read. */
const PLUGIN_FOLLOW_UP_DEFER_WINDOW_MS = 30 * 1000;
/** Per-device minimum interval between `maker:refresh-plugin-engines` prompts (Desktop also enforces a 10m per-plugin cooldown). */
const PLUGIN_ENGINE_REFRESH_COOLDOWN_MS = 60 * 1000;
/** Bounded first-deadline coalescing window deduplicating direct + relayed copies of one sibling plugin change. */
const REMOTE_PLUGIN_PUSH_COALESCE_MS = 100;
/** Bounded revalidation TTL for custom project aliases so a missed pre-subscribe push self-heals. */
const PROJECT_ALIASES_FRESH_TTL_MS = 2 * 60 * 1000;
const PROJECT_ORDER_FRESH_TTL_MS = 30 * 1000;
const REMOTE_CATALOG_CONCURRENCY = 4;

function isDomainTimestampTrusted(
  domainTs: number | undefined,
  fallbackTs: number | undefined,
  now: number,
): boolean {
  const effective = domainTs ?? fallbackTs;
  return typeof effective === 'number' && now - effective < REMOTE_CATALOG_TRUST_TTL_MS;
}

/**
 * Inherits any host-supplied `providerContinuity.remainingMs` budget so a cached
 * snapshot forwarded by the task host never resets its trust lifetime to a full 5 minutes.
 */
function effectiveDomainFetchedAt(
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

function isRemoteCatalogTrusted(entry: NaraRemoteRunnerCatalog, now: number): boolean {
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

function filterTrustedRemoteCatalogs(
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
      ...(keepProviders ? { providersFetchedAt: entry.providersFetchedAt ?? entry.fetchedAt } : { providersFetchedAt: undefined }),
      ...(keepPlugins ? { pluginsFetchedAt: entry.pluginsFetchedAt ?? entry.fetchedAt } : { pluginsFetchedAt: undefined }),
    });
  }
  return out;
}

function remoteCatalogsDiffer(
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

async function mapWithConcurrency<T, R>(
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

function parseControlledLocations(raw: unknown): {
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

function makeEmptyMeta(deviceId: string): RunnerMetaResponse {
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

function isExplicitUnsupportedError(err: unknown): boolean {
  const code =
    err && typeof err === 'object' && 'code' in err && typeof (err as { code?: unknown }).code === 'string'
      ? (err as { code: string }).code
      : '';
  const msg = err instanceof Error ? err.message : String(err ?? '');
  const combined = `${code} ${msg}`;
  return /\b(CHANNEL_NOT_ALLOWED|UNSUPPORTED|UNSUPPORTED_CAPABILITY|UNKNOWN_CHANNEL|INVALID_CHANNEL|INVALID_PARAMS|NOT_SUPPORTED|METHOD_NOT_FOUND|PERMISSION_DENIED|FORBIDDEN)\b|unknown channel|not allowed|not supported|unsupported/i.test(
    combined,
  );
}

function isDocumentVisible(): boolean {
  return typeof document === 'undefined' || document.visibilityState !== 'hidden';
}

export class DeviceConfigSyncStore {
  private readonly devices = new Map<string, InternalDeviceState>();
  private readonly slots = new Map<string, CoalescedSlot<unknown>>();
  private readonly listeners = new Set<(deviceId: string, domains: readonly ConfigDomain[]) => void>();
  private readonly activeConsumers = new Map<string, number>();
  private readonly pluginFollowUpTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly remotePluginFollowUpTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly remotePluginPushCoalesceTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly discoverySiblingPluginReads = new Map<string, Promise<unknown>>();
  private readonly remotePluginConcurrencyActive = new Map<string, number>();
  private readonly remotePluginConcurrencyQueue = new Map<string, Array<() => void>>();
  private readonly lastPluginHarnessRefreshAt = new Map<string, number>();

  constructor(private readonly deps: DeviceConfigStoreDeps) {}

  clear(): void {
    for (const timer of this.pluginFollowUpTimers.values()) {
      clearTimeout(timer);
    }
    this.pluginFollowUpTimers.clear();
    for (const timer of this.remotePluginFollowUpTimers.values()) {
      clearTimeout(timer);
    }
    this.remotePluginFollowUpTimers.clear();
    for (const timer of this.remotePluginPushCoalesceTimers.values()) {
      clearTimeout(timer);
    }
    this.remotePluginPushCoalesceTimers.clear();
    this.discoverySiblingPluginReads.clear();
    this.remotePluginConcurrencyActive.clear();
    this.remotePluginConcurrencyQueue.clear();
    this.lastPluginHarnessRefreshAt.clear();
    this.devices.clear();
    this.slots.clear();
    this.activeConsumers.clear();
  }

  /** Drops the cached configuration of a device deleted from the account. */
  forgetDevice(deviceId: string): void {
    this.devices.delete(deviceId);
    this.lastPluginHarnessRefreshAt.delete(deviceId);
  }

  /**
   * Marks a device as actively observed by a visible UI consumer (e.g. open NewThreadModal).
   * Real-time pushes trigger immediate coalesced refreshes only while at least one consumer
   * is active for that device; otherwise affected domains are marked stale and refreshed on reopen.
   */
  retainDevice(deviceId: string): () => void {
    if (!deviceId) return () => {};
    this.activeConsumers.set(deviceId, (this.activeConsumers.get(deviceId) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = (this.activeConsumers.get(deviceId) ?? 0) - 1;
      if (next <= 0) {
        this.activeConsumers.delete(deviceId);
        // If a delayed post-install / post-login plugin re-read was still pending when the modal
        // closed, cancel it, mark affected domains stale, and preserve the bounded deadline so a
        // quick reopen before `PUT /harnesses` completes still runs the follow-up once visible.
        const now = Date.now();
        const pendingTimer = this.pluginFollowUpTimers.get(deviceId);
        if (pendingTimer !== undefined) {
          clearTimeout(pendingTimer);
          this.pluginFollowUpTimers.delete(deviceId);
          const st = this.devices.get(deviceId);
          if (st?.tracked) {
            this.markStale(st, 'plugins');
            st.pluginFollowUpPendingUntil = Math.max(
              st.pluginFollowUpPendingUntil,
              now + PLUGIN_FOLLOW_UP_DEFER_WINDOW_MS,
            );
          }
        }
        const canceledSources = this.cancelRemotePluginFollowUpsFor(deviceId);
        if (canceledSources.length > 0) {
          const st = this.devices.get(deviceId);
          if (st?.tracked) {
            this.markStale(st, 'remoteCatalogs');
            for (const srcId of canceledSources) {
              st.remotePluginFollowUpPendingUntil.set(
                srcId,
                Math.max(
                  st.remotePluginFollowUpPendingUntil.get(srcId) ?? 0,
                  now + PLUGIN_FOLLOW_UP_DEFER_WINDOW_MS,
                ),
              );
            }
          }
        }
        const canceledCoalesced = this.cancelRemotePluginPushCoalesceFor(deviceId);
        if (canceledCoalesced.length > 0) {
          const st = this.devices.get(deviceId);
          if (st?.tracked) {
            for (const srcId of canceledCoalesced) {
              this.markRemoteSourcePluginStale(st, srcId);
            }
          }
        }
      } else {
        this.activeConsumers.set(deviceId, next);
      }
    };
  }

  private cancelPluginFollowUp(deviceId: string): void {
    const timer = this.pluginFollowUpTimers.get(deviceId);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.pluginFollowUpTimers.delete(deviceId);
    }
  }

  private cancelRemotePluginFollowUpsFor(taskDeviceId: string): string[] {
    const prefix = `${taskDeviceId}::`;
    const canceledSources: string[] = [];
    for (const [key, timer] of [...this.remotePluginFollowUpTimers.entries()]) {
      if (key.startsWith(prefix)) {
        clearTimeout(timer);
        this.remotePluginFollowUpTimers.delete(key);
        canceledSources.push(key.slice(prefix.length));
      }
    }
    return canceledSources;
  }

  private cancelRemotePluginPushCoalesceFor(taskDeviceId: string): string[] {
    const prefix = `${taskDeviceId}::`;
    const canceledSources: string[] = [];
    for (const [key, timer] of [...this.remotePluginPushCoalesceTimers.entries()]) {
      if (key.startsWith(prefix)) {
        clearTimeout(timer);
        this.remotePluginPushCoalesceTimers.delete(key);
        canceledSources.push(key.slice(prefix.length));
      }
    }
    return canceledSources;
  }

  /**
   * Coalesces back-to-back direct (`maker:plugin-engines:changed`) and relayed
   * (`maker:controlled-plugin-engines:changed`) notifications for the same `(taskDeviceId, sourceDeviceId)`
   * within a bounded first-deadline window before issuing one targeted read, while still
   * queuing a trailing read via `runCoalesced(..., 'trailing')` if a change arrives after the read starts.
   */
  private scheduleCoalescedRemoteSourcePluginRefresh(taskDeviceId: string, sourceDeviceId: string): void {
    if (!taskDeviceId || !sourceDeviceId) return;
    const key = `${taskDeviceId}::${sourceDeviceId}`;
    if (this.remotePluginPushCoalesceTimers.has(key)) return;
    const startGen = this.deps.getScopeGeneration();
    const timer = setTimeout(() => {
      if (this.remotePluginPushCoalesceTimers.get(key) === timer) {
        this.remotePluginPushCoalesceTimers.delete(key);
      }
      if (this.deps.getScopeGeneration() !== startGen) return;
      const st = this.devices.get(taskDeviceId);
      if (!st?.tracked || st.remoteCatalogsUnsupported) return;
      if (!this.isDeviceActive(taskDeviceId)) {
        this.markRemoteSourcePluginStale(st, sourceDeviceId);
        return;
      }
      void this.refreshRemoteSourcePlugins(taskDeviceId, sourceDeviceId, {
        followUpIfChanged: false,
      }).catch(() => undefined);
    }, REMOTE_PLUGIN_PUSH_COALESCE_MS);
    this.remotePluginPushCoalesceTimers.set(key, timer);
  }

  /**
   * Schedules a single deduplicated trailing plugin re-read so asynchronous `PUT /harnesses`
   * model/availability updates (which Cindy Desktop broadcasts locally as `maker:plugin-engines-changed`
   * without forwarding over Device Link) settle into the open composer without polling.
   */
  private schedulePluginFollowUpRefresh(deviceId: string): void {
    if (!deviceId || !this.isDeviceActive(deviceId)) return;
    this.cancelPluginFollowUp(deviceId);
    const startGen = this.deps.getScopeGeneration();
    const timer = setTimeout(() => {
      if (this.pluginFollowUpTimers.get(deviceId) === timer) {
        this.pluginFollowUpTimers.delete(deviceId);
      }
      if (this.deps.getScopeGeneration() !== startGen) return;
      if (!this.isDeviceActive(deviceId)) {
        const st = this.devices.get(deviceId);
        if (st?.tracked) {
          this.markStale(st, 'plugins');
          st.pluginFollowUpPendingUntil = Math.max(
            st.pluginFollowUpPendingUntil,
            Date.now() + PLUGIN_FOLLOW_UP_DEFER_WINDOW_MS,
          );
        }
        return;
      }
      void this.refreshPlugins(deviceId, 'trailing').catch(() => undefined);
    }, PLUGIN_REFRESH_REREAD_DELAY_MS);
    this.pluginFollowUpTimers.set(deviceId, timer);
  }

  /**
   * Schedules a single deduplicated follow-up refresh for a remote sibling's plugin catalog
   * on an actively viewed task runner so async `PUT /harnesses` on the sibling settles cleanly.
   */
  private scheduleRemotePluginFollowUpRefresh(taskDeviceId: string, sourceDeviceId: string): void {
    if (!taskDeviceId || !sourceDeviceId || !this.isDeviceActive(taskDeviceId)) return;
    const key = `${taskDeviceId}::${sourceDeviceId}`;
    const existing = this.remotePluginFollowUpTimers.get(key);
    if (existing !== undefined) {
      clearTimeout(existing);
      this.remotePluginFollowUpTimers.delete(key);
    }
    const startGen = this.deps.getScopeGeneration();
    const timer = setTimeout(() => {
      if (this.remotePluginFollowUpTimers.get(key) === timer) {
        this.remotePluginFollowUpTimers.delete(key);
      }
      if (this.deps.getScopeGeneration() !== startGen) return;
      const st = this.devices.get(taskDeviceId);
      if (!st?.tracked || st.remoteCatalogsUnsupported) return;
      if (!this.isDeviceActive(taskDeviceId)) {
        this.markStale(st, 'remoteCatalogs');
        st.remotePluginFollowUpPendingUntil.set(
          sourceDeviceId,
          Date.now() + PLUGIN_FOLLOW_UP_DEFER_WINDOW_MS,
        );
        return;
      }
      if (st.referencedRemoteDeviceIds.has(sourceDeviceId) || st.eligibleRemoteDevices.has(sourceDeviceId)) {
        void this.refreshRemoteSourcePlugins(taskDeviceId, sourceDeviceId).catch(() => undefined);
      } else {
        void this.refreshRemoteCatalogs(taskDeviceId, { mode: 'trailing' }).catch(() => undefined);
      }
    }, PLUGIN_REFRESH_REREAD_DELAY_MS);
    this.remotePluginFollowUpTimers.set(key, timer);
  }

  private isDeviceActive(deviceId: string): boolean {
    if ((this.activeConsumers.get(deviceId) ?? 0) <= 0) return false;
    return this.deps.isDeviceVisible ? this.deps.isDeviceVisible(deviceId) : isDocumentVisible();
  }

  subscribe(listener: (deviceId: string, domains: readonly ConfigDomain[]) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(deviceId: string, domains: readonly ConfigDomain[]): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(deviceId, domains);
      } catch {
        // isolate UI subscriber errors
      }
    }
    this.deps.onChanged(deviceId, domains);
  }

  private getOrCreate(deviceId: string): InternalDeviceState {
    let state = this.devices.get(deviceId);
    if (!state) {
      state = {
        deviceId,
        meta: makeEmptyMeta(deviceId),
        primaryLoaded: false,
        primaryLoading: false,
        workdirsLoading: false,
        remoteLoading: false,
        tracked: false,
        referencedRemoteDeviceIds: new Set<string>(),
        eligibleRemoteDevices: new Map<string, string>(),
        locationsKnown: false,
        linkEpoch: 0,
        domainVersions: new Map<ConfigDomain, number>(),
        pluginFollowUpPendingUntil: 0,
        pluginFollowUpIfChanged: false,
        remotePluginFollowUpPendingUntil: new Map<string, number>(),
        remotePluginFollowUpIfChanged: new Set<string>(),
        remoteSourcePluginSeq: new Map<string, number>(),
        staleRemotePluginSources: new Set<string>(),
        remoteSourcePluginStaleVersion: new Map<string, number>(),
        remotePluginHostInvalidationGen: 0,
        remoteSourcePluginInvalidationGen: new Map<string, number>(),
        remoteSourcePluginInFlightGen: new Map<string, number>(),
        remoteSourcePluginCoveredGen: new Map<string, number>(),
        pendingControlledPluginAllGen: 0,
        pendingControlledPluginSources: new Map<string, number>(),
        staleDomains: new Set<ConfigDomain>(),
        localFavorites: [],
        workdirsConfirmed: false,
        projectAliasesConfirmed: false,
        agentsConfirmed: false,
        providersConfirmed: false,
        favoritesConfirmed: false,
        pluginEnginesConfirmed: false,
        remoteCatalogsConfirmed: false,
        remoteCatalogsIncomplete: false,
        remoteCatalogsUnsupported: false,
        pluginsFetchedAt: 0,
        projectAliasesFetchedAt: 0,
        workdirsLive: false,
        projectAliasesLive: false,
        projectOrderConfirmed: null,
        projectOrderFetchedAt: 0,
        agentsLive: false,
        providersLive: false,
        favoritesLive: false,
        pluginEnginesLive: false,
        remoteCatalogsLive: false,
      };
      this.devices.set(deviceId, state);
    }
    return state;
  }

  hydrateFromCache(deviceId: string, cached: RunnerMetaResponse): void {
    const state = this.getOrCreate(deviceId);
    state.tracked = true;
    const nextMeta: RunnerMetaResponse = { ...state.meta, deviceId };
    if (!state.workdirsLive && Array.isArray(cached.workdirs)) {
      nextMeta.workdirs = cached.workdirs;
      state.workdirsConfirmed = true;
    }
    if (!state.projectAliasesLive && cached.projectAliases) {
      nextMeta.projectAliases = copyProjectAliasesSnapshot(
        cached.projectAliases,
        cached.projectAliases.platform || 'darwin',
      );
      state.projectAliasesConfirmed = true;
    }
    if (!state.agentsLive && Array.isArray(cached.agents) && cached.agents.length > 0) {
      nextMeta.agents = cached.agents;
      state.agentsConfirmed = true;
    }
    if (!state.providersLive && Array.isArray(cached.providers) && cached.providers.length > 0) {
      nextMeta.providers = cached.providers;
      if (cached.providerOrder !== undefined) nextMeta.providerOrder = cached.providerOrder;
      if (cached.modelVisibilityOverrides !== undefined) {
        nextMeta.modelVisibilityOverrides = cached.modelVisibilityOverrides;
      }
      if (cached.agentFastModeCaps !== undefined) {
        nextMeta.agentFastModeCaps = cached.agentFastModeCaps;
      }
      if (cached.agentCapabilities !== undefined) {
        nextMeta.agentCapabilities = cached.agentCapabilities;
      }
      state.providersConfirmed = true;
    }
    if (!state.favoritesLive && (cached.favoritesLoaded || (cached.favorites?.length ?? 0) > 0)) {
      nextMeta.favorites = cached.favorites ?? [];
      nextMeta.favoritesLoaded = cached.favoritesLoaded;
      if (cached.favoritesSourceDeviceId !== undefined) {
        nextMeta.favoritesSourceDeviceId = cached.favoritesSourceDeviceId;
      }
      state.localFavorites = cached.favoritesSourceDeviceId ? [] : [...(cached.favorites ?? [])];
      state.favoritesConfirmed = true;
    }
    if (!state.pluginEnginesLive && Array.isArray(cached.pluginEngines)) {
      nextMeta.pluginEngines = cached.pluginEngines;
      state.pluginEnginesConfirmed = true;
    }
    if (!state.remoteCatalogsLive && Array.isArray(cached.remoteCatalogs)) {
      const trusted = filterTrustedRemoteCatalogs(cached.remoteCatalogs, Date.now());
      nextMeta.remoteCatalogs = trusted;
      state.referencedRemoteDeviceIds = new Set(trusted.map((c) => c.deviceId));
      state.remoteCatalogsConfirmed = true;
    }
    if (!nextMeta.newMakerDraft && cached.newMakerDraft) {
      nextMeta.newMakerDraft = cached.newMakerDraft;
    }
    if (!nextMeta.projectOrder && cached.projectOrder) {
      nextMeta.projectOrder = cached.projectOrder;
    }
    state.meta = nextMeta;
  }

  private isPluginsFresh(state: InternalDeviceState, now: number): boolean {
    return (
      state.pluginEnginesLive &&
      !state.staleDomains.has('plugins') &&
      state.pluginsFetchedAt > 0 &&
      now - state.pluginsFetchedAt < PLUGINS_FRESH_TTL_MS
    );
  }

  getSnapshot(deviceId: string): DeviceConfigSnapshot | null {
    const state = this.devices.get(deviceId);
    if (!state || !state.tracked) return null;
    const now = Date.now();
    const hasStalePrimary =
      !state.agentsLive ||
      !state.providersLive ||
      !state.favoritesLive ||
      !this.isPluginsFresh(state, now) ||
      state.staleDomains.has('agents') ||
      state.staleDomains.has('providers') ||
      state.staleDomains.has('favorites') ||
      state.staleDomains.has('plugins');
    const allRemoteTrusted = (state.meta.remoteCatalogs ?? []).every((entry) =>
      isRemoteCatalogTrusted(entry, now),
    );
    return {
      deviceId: state.deviceId,
      meta: state.meta,
      primaryLoaded: state.primaryLoaded,
      coreReady:
        state.agentsLive &&
        state.providersLive &&
        !state.staleDomains.has('agents') &&
        !state.staleDomains.has('providers') &&
        !state.meta.agentsLoadError,
      primaryLoading: state.primaryLoading,
      workdirsLoading: state.workdirsLoading,
      remoteLoading: state.remoteLoading,
      remoteCatalogsFresh:
        state.remoteCatalogsLive &&
        !state.remoteCatalogsIncomplete &&
        !state.staleDomains.has('remoteCatalogs') &&
        state.pendingControlledPluginAllGen === 0 &&
        state.pendingControlledPluginSources.size === 0 &&
        state.staleRemotePluginSources.size === 0 &&
        state.remoteSourcePluginInFlightGen.size === 0 &&
        allRemoteTrusted,
      hasStalePrimary,
      hasStaleWorkdirs: !state.workdirsLive || state.staleDomains.has('workdirs'),
      hasStaleProjectAliases:
        !state.projectAliasesLive || state.staleDomains.has('projectAliases'),
    };
  }

  exportAllSnapshots(): Array<[string, DeviceConfigSnapshot]> {
    const out: Array<[string, DeviceConfigSnapshot]> = [];
    for (const deviceId of this.devices.keys()) {
      const snap = this.getSnapshot(deviceId);
      if (snap) out.push([deviceId, snap]);
    }
    return out;
  }

  peekMeta(deviceId: string): RunnerMetaResponse | null {
    const state = this.devices.get(deviceId);
    return state?.tracked ? state.meta : null;
  }

  /**
   * Providers answered live by the runner and not invalidated since, or null when there is no
   * such list. Lets a provider-only reader (Settings → Usage) share the model picker's list.
   */
  peekLiveProviders(deviceId: string): unknown[] | null {
    const state = this.devices.get(deviceId);
    if (!state || !state.tracked || !state.providersLive) return null;
    if (state.staleDomains.has('providers') || state.meta.providersLoadError) return null;
    return state.meta.providers;
  }

  /**
   * Reads just the runner's provider list, for a reader that needs nothing else. Unlike
   * `refreshProviders` it asks for no harness capabilities and leaves this store untouched, so
   * the model picker still loads its complete, consistent set on its own.
   */
  async fetchProviderList(deviceId: string): Promise<unknown[] | null> {
    const raw = await this.fetchProvidersFor(deviceId);
    return raw === null ? null : parseProviderListPayload(raw).providers;
  }

  peekWorkdirs(deviceId: string): string[] | null {
    const state = this.devices.get(deviceId);
    if (!state?.tracked) return null;
    return extractVisibleWorkdirs(state.meta.workdirs);
  }

  peekProjectAliases(deviceId: string): RunnerProjectAliasesSnapshot | null {
    const state = this.devices.get(deviceId);
    if (!state?.tracked || !state.meta.projectAliases) return null;
    return state.meta.projectAliases;
  }

  /** Returns only a live-confirmed alias snapshot (never cold-hydrated data) for cache persistence. */
  peekLiveProjectAliases(deviceId: string): RunnerProjectAliasesSnapshot | null {
    const state = this.devices.get(deviceId);
    if (!state?.tracked || !state.projectAliasesLive || !state.meta.projectAliases) return null;
    return state.meta.projectAliases;
  }

  /**
   * Seeds custom project aliases from cached or external data. Non-live hydration never
   * clobbers an already-live snapshot.
   */
  seedProjectAliases(
    deviceId: string,
    snapshot: RunnerProjectAliasesSnapshot,
    opts: { live: boolean },
  ): void {
    if (!deviceId) return;
    const state = this.getOrCreate(deviceId);
    if (!opts.live && state.projectAliasesLive) return;
    const normalized = copyProjectAliasesSnapshot(
      snapshot,
      snapshot.platform || this.runnerPlatformFor(deviceId),
    );
    state.tracked = true;
    const changed = !projectAliasesSnapshotsEqual(state.meta.projectAliases, normalized);
    state.meta = { ...state.meta, projectAliases: normalized };
    state.projectAliasesConfirmed = true;
    if (opts.live) {
      state.projectAliasesLive = true;
      state.projectAliasesFetchedAt = Date.now();
      state.staleDomains.delete('projectAliases');
    }
    if (changed) {
      this.emit(deviceId, ['projectAliases']);
    }
  }

  private runnerPlatformFor(deviceId: string): string {
    return this.deps.getCachedRunners().find((r) => r.deviceId === deviceId)?.platform || 'darwin';
  }

  private runCoalesced<T>(
    deviceId: string,
    domain: string,
    task: () => Promise<T>,
    mode: 'join' | 'trailing' = 'join',
  ): Promise<T> {
    const key = `${deviceId}::${domain}`;
    let slot = this.slots.get(key) as CoalescedSlot<T> | undefined;
    if (!slot) {
      slot = { inFlight: null, dirty: false, invalidatedInFlight: false };
      this.slots.set(key, slot as CoalescedSlot<unknown>);
    }
    if (slot.inFlight) {
      if (mode === 'trailing' || slot.invalidatedInFlight) {
        slot.dirty = true;
      }
      return slot.inFlight;
    }

    const startGen = this.deps.getScopeGeneration();
    const runPass = (): Promise<T> => {
      slot!.dirty = false;
      slot!.invalidatedInFlight = false;
      const promise = task().finally(() => {
        if (this.deps.getScopeGeneration() !== startGen) {
          if (slot!.inFlight === promise) {
            slot!.inFlight = null;
            slot!.dirty = false;
            slot!.invalidatedInFlight = false;
          }
          return;
        }
        if (slot!.inFlight === promise) {
          if (slot!.dirty) {
            // Only start a queued trailing pass while an active consumer still views this device.
            if (this.isDeviceActive(deviceId)) {
              void runPass().catch(() => undefined);
            } else {
              slot!.inFlight = null;
              slot!.dirty = false;
              slot!.invalidatedInFlight = false;
              const st = this.devices.get(deviceId);
              if (st) {
                const staleDomain: ConfigDomain = domain.startsWith('remotePlugins:')
                  ? 'remoteCatalogs'
                  : (domain as ConfigDomain);
                this.markStale(st, staleDomain);
              }
            }
          } else {
            slot!.inFlight = null;
          }
        }
      });
      slot!.inFlight = promise;
      return promise;
    };

    return runPass();
  }

  private async fetchProvidersFor(
    targetDeviceId: string,
    onError?: (msg: string) => void,
  ): Promise<unknown> {
    let useBareArgs = false;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        return await this.deps.invoke<unknown>(
          targetDeviceId,
          'maker:provider:list',
          useBareArgs ? [] : providerPickerListArgs(),
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (!useBareArgs && /INVALID_PARAMS/i.test(msg)) {
          useBareArgs = true;
          continue;
        }
        if (/MODEL_VISIBILITY_NOT_READY/i.test(msg) && attempt < 2) {
          await new Promise((resolve) => setTimeout(resolve, 250 * 2 ** attempt));
          continue;
        }
        onError?.(msg);
        return null;
      }
    }
    onError?.('provider list failed');
    return null;
  }

  private persistIfValid(state: InternalDeviceState, startGen: number): void {
    if (this.deps.getScopeGeneration() !== startGen) return;
    if (state.meta.agentsLoadError) return;
    this.deps.onMetaUpdated(state.deviceId, state.meta, {
      workdirs: !state.workdirsConfirmed,
      projectAliases: !state.projectAliasesConfirmed,
      agents: !state.agentsConfirmed,
      providers: !state.providersConfirmed,
      favorites: !state.favoritesConfirmed,
      pluginEngines: !state.pluginEnginesConfirmed,
      remoteCatalogs: !state.remoteCatalogsConfirmed,
    });
  }

  private getDomainVersion(state: InternalDeviceState, domain: ConfigDomain): number {
    return state.domainVersions.get(domain) ?? 0;
  }

  private isReadStillCurrent(
    state: InternalDeviceState,
    startGen: number,
    startLinkEpoch: number,
    domain: ConfigDomain,
    startDomainVersion: number,
  ): boolean {
    return (
      this.deps.getScopeGeneration() === startGen &&
      // A device forgotten after deletion must not be refilled by a read that started earlier.
      this.devices.get(state.deviceId) === state &&
      state.linkEpoch === startLinkEpoch &&
      this.getDomainVersion(state, domain) === startDomainVersion
    );
  }

  refreshWorkdirs(deviceId: string, mode: 'join' | 'trailing' = 'join'): Promise<string[]> {
    const state = this.getOrCreate(deviceId);
    state.tracked = true;
    const startGen = this.deps.getScopeGeneration();
    return this.runCoalesced(deviceId, 'workdirs', async () => {
      const startLinkEpoch = state.linkEpoch;
      const startDomainVersion = this.getDomainVersion(state, 'workdirs');
      state.workdirsLoading = true;
      try {
        const raw = await this.deps.invoke<unknown[]>(
          deviceId,
          'local-db:recent-workdirs:list',
          [],
        );
        const safeRaw = Array.isArray(raw) ? raw : [];
        const dirs = extractVisibleWorkdirs(safeRaw);
        if (this.isReadStillCurrent(state, startGen, startLinkEpoch, 'workdirs', startDomainVersion)) {
          state.workdirsConfirmed = true;
          state.workdirsLive = true;
          state.staleDomains.delete('workdirs');
          state.meta = { ...state.meta, workdirs: safeRaw };
          this.persistIfValid(state, startGen);
          this.emit(deviceId, ['workdirs']);
        }
        return dirs;
      } catch (err) {
        if (this.deps.getScopeGeneration() === startGen) {
          state.staleDomains.add('workdirs');
        }
        throw err;
      } finally {
        if (this.deps.getScopeGeneration() === startGen) {
          state.workdirsLoading = false;
        }
      }
    }, mode);
  }

  private refreshProjectAliasesDetailed(
    deviceId: string,
    mode: 'join' | 'trailing' = 'join',
    opts: { persist?: boolean; platform?: string } = {},
  ): Promise<{ ok: boolean; snapshot: RunnerProjectAliasesSnapshot | null }> {
    const state = this.getOrCreate(deviceId);
    state.tracked = true;
    const startGen = this.deps.getScopeGeneration();
    const shouldPersist = opts.persist !== false;
    return this.runCoalesced(deviceId, 'projectAliases', async () => {
      const startLinkEpoch = state.linkEpoch;
      const startDomainVersion = this.getDomainVersion(state, 'projectAliases');
      const fallbackPlatform = opts.platform?.trim() || this.runnerPlatformFor(deviceId);
      const commitSnapshot = (
        snapshot: RunnerProjectAliasesSnapshot,
      ): { ok: boolean; snapshot: RunnerProjectAliasesSnapshot | null } => {
        if (
          this.isReadStillCurrent(state, startGen, startLinkEpoch, 'projectAliases', startDomainVersion)
        ) {
          const changed = !projectAliasesSnapshotsEqual(state.meta.projectAliases, snapshot);
          state.projectAliasesConfirmed = true;
          state.projectAliasesLive = true;
          state.projectAliasesFetchedAt = Date.now();
          state.staleDomains.delete('projectAliases');
          state.meta = { ...state.meta, projectAliases: snapshot };
          if (shouldPersist) {
            this.persistIfValid(state, startGen);
          }
          if (changed) {
            this.emit(deviceId, ['projectAliases']);
          }
          return { ok: true, snapshot };
        }
        // Invalidated by a newer push, disconnect, or account switch — drop the rejected payload.
        return { ok: false, snapshot: null };
      };
      try {
        const raw = await this.deps.invoke<unknown>(
          deviceId,
          'sidebar-settings:get-project-aliases',
          [],
        );
        const parsed = parseHostProjectAliases(raw, fallbackPlatform);
        return commitSnapshot({
          platform: parsed.platform,
          aliases: [...parsed.aliases.entries()],
          ...(parsed.icons.size > 0 ? { icons: [...parsed.icons.entries()] } : {}),
        });
      } catch (err) {
        if (isExplicitUnsupportedError(err)) {
          try {
            const legacy = await this.deps.invoke<unknown>(
              deviceId,
              'local-db:project-aliases:list',
              [],
            );
            const parsed = parseHostProjectAliases(legacy, fallbackPlatform);
            return commitSnapshot({
              platform: parsed.platform,
              aliases: [...parsed.aliases.entries()],
            });
          } catch (legacyErr) {
            if (isExplicitUnsupportedError(legacyErr)) {
              return commitSnapshot({ platform: fallbackPlatform, aliases: [] });
            }
            if (this.deps.getScopeGeneration() === startGen) {
              state.staleDomains.add('projectAliases');
            }
            return { ok: false, snapshot: null };
          }
        }
        if (this.deps.getScopeGeneration() === startGen) {
          state.staleDomains.add('projectAliases');
        }
        return { ok: false, snapshot: null };
      }
    }, mode);
  }

  peekConfirmedProjectOrder(deviceId: string): NaraProjectOrderSnapshot | null {
    return this.devices.get(deviceId)?.projectOrderConfirmed ?? null;
  }

  seedProjectOrder(deviceId: string, order: NaraProjectOrderSnapshot): void {
    if (!deviceId) return;
    const state = this.getOrCreate(deviceId);
    state.tracked = true;
    if (state.projectOrderConfirmed || state.meta.projectOrder) return;
    state.meta = { ...state.meta, projectOrder: order };
  }

  readProjectOrder(deviceId: string): Promise<NaraProjectOrderSnapshot | null> {
    const state = this.devices.get(deviceId);
    if (
      state?.projectOrderConfirmed &&
      !state.staleDomains.has('projectOrder') &&
      Date.now() - state.projectOrderFetchedAt < PROJECT_ORDER_FRESH_TTL_MS
    ) {
      return Promise.resolve(state.projectOrderConfirmed);
    }
    const startGen = this.deps.getScopeGeneration();
    const target = this.getOrCreate(deviceId);
    target.tracked = true;
    return this.runCoalesced(deviceId, 'projectOrder', async () => {
      const startLinkEpoch = target.linkEpoch;
      for (let attempt = 0; ; attempt += 1) {
        const startDomainVersion = this.getDomainVersion(target, 'projectOrder');
        let order: NaraProjectOrderSnapshot;
        let unsupported = false;
        try {
          const raw = await this.deps.invoke<unknown>(deviceId, SIDEBAR_GET_PROJECT_ORDER_CHANNEL, []);
          const synced = parseSyncedProjectOrderSnapshot(raw);
          if (!synced.authoritative && !synced.ownerStamp) throw new Error('project order not yet readable');
          order = parseProjectOrder(raw) ?? {};
        } catch (err) {
          if (!isExplicitUnsupportedError(err)) {
            if (this.deps.getScopeGeneration() === startGen) target.staleDomains.add('projectOrder');
            return target.projectOrderConfirmed;
          }
          order = {};
          unsupported = true;
        }
        if (!this.isReadStillCurrent(target, startGen, startLinkEpoch, 'projectOrder', startDomainVersion)) {
          const onlyOrderChanged =
            this.deps.getScopeGeneration() === startGen &&
            this.devices.get(deviceId) === target &&
            target.linkEpoch === startLinkEpoch;
          if (attempt === 0 && onlyOrderChanged) continue;
          return target.projectOrderConfirmed;
        }
        const changed = JSON.stringify(target.meta.projectOrder ?? null) !== JSON.stringify(order);
        const confirmedChanged =
          JSON.stringify(target.projectOrderConfirmed) !== JSON.stringify(order);
        target.projectOrderConfirmed = order;
        target.projectOrderFetchedAt = unsupported ? Number.POSITIVE_INFINITY : Date.now();
        target.staleDomains.delete('projectOrder');
        target.meta = { ...target.meta, projectOrder: order };
        if (changed || confirmedChanged) this.persistIfValid(target, startGen);
        if (changed) this.emit(deviceId, ['projectOrder']);
        return order;
      }
    });
  }

  refreshProjectAliases(
    deviceId: string,
    mode: 'join' | 'trailing' = 'join',
  ): Promise<RunnerProjectAliasesSnapshot | null> {
    return this.refreshProjectAliasesDetailed(deviceId, mode).then((res) =>
      res.ok ? res.snapshot : null,
    );
  }

  /**
   * Shared single-flight alias reader for `BrowserThreadAggregator` so thread sync and
   * `NewThreadModal` never issue duplicate `sidebar-settings:get-project-aliases` RPCs
   * on the same Device Link connection and still revalidate after `PROJECT_ALIASES_FRESH_TTL_MS`.
   */
  fetchProjectAliasesForSync(
    deviceId: string,
    opts: { force?: boolean; platform?: string } = {},
  ): Promise<{ ok: boolean; snapshot: RunnerProjectAliasesSnapshot | null }> {
    const state = this.devices.get(deviceId);
    if (
      !opts.force &&
      state?.tracked &&
      state.projectAliasesLive &&
      !state.staleDomains.has('projectAliases') &&
      state.meta.projectAliases &&
      state.projectAliasesFetchedAt > 0 &&
      Date.now() - state.projectAliasesFetchedAt < PROJECT_ALIASES_FRESH_TTL_MS
    ) {
      return Promise.resolve({ ok: true, snapshot: state.meta.projectAliases });
    }
    return this.refreshProjectAliasesDetailed(deviceId, 'join', {
      persist: false,
      platform: opts.platform,
    });
  }

  refreshAgents(deviceId: string, mode: 'join' | 'trailing' = 'join'): Promise<void> {
    const state = this.getOrCreate(deviceId);
    state.tracked = true;
    const startGen = this.deps.getScopeGeneration();
    return this.runCoalesced(deviceId, 'agents', async () => {
      const startLinkEpoch = state.linkEpoch;
      const startDomainVersion = this.getDomainVersion(state, 'agents');
      try {
        const agents = await this.deps.invoke<unknown[]>(
          deviceId,
          'maker:list-available-agents',
          [],
        );
        if (this.isReadStillCurrent(state, startGen, startLinkEpoch, 'agents', startDomainVersion)) {
          state.agentsConfirmed = true;
          state.agentsLive = true;
          state.staleDomains.delete('agents');
          state.meta = {
            ...state.meta,
            agents: Array.isArray(agents) ? agents : [],
            agentsLoadError: null,
          };
          this.persistIfValid(state, startGen);
          this.emit(deviceId, ['agents']);
        }
      } catch (err) {
        if (this.deps.getScopeGeneration() === startGen && state.linkEpoch === startLinkEpoch) {
          state.staleDomains.add('agents');
          state.meta = {
            ...state.meta,
            agents: [],
            agentsLoadError: err instanceof Error ? err.message : String(err),
          };
          this.emit(deviceId, ['agents']);
        }
      }
    }, mode);
  }

  refreshProviders(deviceId: string, mode: 'join' | 'trailing' = 'join'): Promise<void> {
    const state = this.getOrCreate(deviceId);
    state.tracked = true;
    const startGen = this.deps.getScopeGeneration();
    return this.runCoalesced(deviceId, 'providers', async () => {
      const startLinkEpoch = state.linkEpoch;
      const startDomainVersion = this.getDomainVersion(state, 'providers');
      let providersLoadError: string | null = null;
      let providersFailed = false;

      const readCapabilities = async (
        agent: 'claude-code' | 'codex' | 'pi',
      ): Promise<NaraAgentCapabilitySnapshot | undefined> => {
        try {
          const cap = await this.deps.invoke<unknown>(deviceId, 'maker:get-capabilities', [agent]);
          if (!cap || typeof cap !== 'object' || Array.isArray(cap)) return undefined;
          const obj = cap as Record<string, unknown>;
          const hasFastMode = typeof obj.hasFastMode === 'boolean' ? obj.hasFastMode : undefined;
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
            availableModels === undefined &&
            permissionModes === undefined
          ) {
            return undefined;
          }
          return {
            ...(hasFastMode !== undefined ? { hasFastMode } : {}),
            ...(availableModels !== undefined ? { availableModels } : {}),
            ...(permissionModes !== undefined ? { permissionModes } : {}),
          };
        } catch {
          return undefined;
        }
      };

      const [rawProviders, ccCap, codexCap, piCap] = await Promise.all([
        this.fetchProvidersFor(deviceId, (msg) => {
          providersFailed = true;
          providersLoadError = msg;
        }),
        readCapabilities('claude-code'),
        readCapabilities('codex'),
        readCapabilities('pi'),
      ]);

      if (!this.isReadStillCurrent(state, startGen, startLinkEpoch, 'providers', startDomainVersion)) return;

      const parsedProviders = providersFailed ? null : parseProviderListPayload(rawProviders);
      if (!providersFailed && parsedProviders) {
        state.providersConfirmed = true;
        state.providersLive = true;
        state.staleDomains.delete('providers');
      } else {
        // Retain prior providers for display on transient failure, but mark stale so the next
        // reopen or model-picker open retries instead of serving stale disabled/hidden models.
        state.staleDomains.add('providers');
      }
      const providers = parsedProviders ? parsedProviders.providers : state.meta.providers;
      const providerOrder = parsedProviders
        ? parsedProviders.providerOrder
        : state.meta.providerOrder;
      const modelVisibilityOverrides = parsedProviders
        ? parsedProviders.modelVisibilityOverrides
        : state.meta.modelVisibilityOverrides;

      const agentFastModeCaps: Partial<Record<'claude-code' | 'codex' | 'pi', boolean>> = {
        ...(state.meta.agentFastModeCaps ?? {}),
        ...(typeof ccCap?.hasFastMode === 'boolean' ? { 'claude-code': ccCap.hasFastMode } : {}),
        ...(typeof codexCap?.hasFastMode === 'boolean' ? { codex: codexCap.hasFastMode } : {}),
        ...(typeof piCap?.hasFastMode === 'boolean' ? { pi: piCap.hasFastMode } : {}),
      };
      const agentCapabilities: Partial<Record<'claude-code' | 'codex' | 'pi', NaraAgentCapabilitySnapshot>> = {
        ...(state.meta.agentCapabilities ?? {}),
        ...(ccCap ? { 'claude-code': ccCap } : {}),
        ...(codexCap ? { codex: codexCap } : {}),
        ...(piCap ? { pi: piCap } : {}),
      };

      state.meta = {
        ...state.meta,
        providers,
        providersLoadError: providersLoadError ?? null,
        ...(providerOrder !== undefined ? { providerOrder } : {}),
        ...(modelVisibilityOverrides !== undefined ? { modelVisibilityOverrides } : {}),
        ...(Object.keys(agentFastModeCaps).length > 0 ? { agentFastModeCaps } : {}),
        ...(Object.keys(agentCapabilities).length > 0 ? { agentCapabilities } : {}),
      };
      this.persistIfValid(state, startGen);
      this.emit(deviceId, ['providers']);
    }, mode);
  }

  refreshFavorites(deviceId: string, mode: 'join' | 'trailing' = 'join'): Promise<void> {
    const state = this.getOrCreate(deviceId);
    state.tracked = true;
    const startGen = this.deps.getScopeGeneration();
    return this.runCoalesced(deviceId, 'favorites', async () => {
      const startLinkEpoch = state.linkEpoch;
      const startDomainVersion = this.getDomainVersion(state, 'favorites');
      try {
        const rawFavorites = await this.deps.invoke<unknown>(deviceId, MODEL_FAVORITES_GET, []);
        const parsed = parseModelFavorites(rawFavorites);
        if (!this.isReadStillCurrent(state, startGen, startLinkEpoch, 'favorites', startDomainVersion)) return;
        state.localFavorites = parsed;
        state.favoritesConfirmed = true;
        state.favoritesLive = true;
        state.staleDomains.delete('favorites');
        state.meta = {
          ...state.meta,
          favorites: parsed,
          favoritesLoaded: true,
          favoritesSourceDeviceId: undefined,
        };
        this.persistIfValid(state, startGen);
        this.emit(deviceId, ['favorites']);
      } catch {
        // Keep previously confirmed/cached favorites on transient error, but leave domain stale to retry on reopen.
        if (this.deps.getScopeGeneration() === startGen) {
          state.staleDomains.add('favorites');
        }
      }
    }, mode);
  }

  refreshPlugins(
    deviceId: string,
    mode: 'join' | 'trailing' = 'join',
    opts: { followUpIfChanged?: boolean } = {},
  ): Promise<void> {
    const state = this.getOrCreate(deviceId);
    state.tracked = true;
    if (opts.followUpIfChanged) {
      state.pluginFollowUpIfChanged = true;
    }
    const startGen = this.deps.getScopeGeneration();
    return this.runCoalesced(deviceId, 'plugins', async () => {
      const startLinkEpoch = state.linkEpoch;
      const startDomainVersion = this.getDomainVersion(state, 'plugins');
      const checkFollowUpIfChanged = state.pluginFollowUpIfChanged;
      state.pluginFollowUpIfChanged = false;
      try {
        // Omit up to 512 KiB of unused plugin icon data URLs; Nara renders brand icons from `iconKind`.
        const raw = await this.deps.invoke<unknown>(deviceId, 'maker:list-plugin-engines', [
          { includeIcons: false },
        ]);
        const engines = normalizePluginEngines(raw);
        if (!this.isReadStillCurrent(state, startGen, startLinkEpoch, 'plugins', startDomainVersion)) {
          if (checkFollowUpIfChanged) state.pluginFollowUpIfChanged = true;
          return;
        }
        const prevFingerprint = JSON.stringify(state.meta.pluginEngines ?? []);
        const nextFingerprint = JSON.stringify(engines);
        const now = Date.now();
        state.pluginEnginesConfirmed = true;
        state.pluginEnginesLive = true;
        state.pluginsFetchedAt = now;
        state.staleDomains.delete('plugins');
        state.meta = { ...state.meta, pluginEngines: engines };
        this.persistIfValid(state, startGen);
        this.emit(deviceId, ['plugins']);
        // Carry over a deferred post-install/post-login follow-up received while the tab was hidden
        // or modal closed, OR arm one when a generic `plugins` resource push actually changed the engine list.
        if (this.isDeviceActive(deviceId)) {
          if (state.pluginFollowUpPendingUntil > 0) {
            const deadline = state.pluginFollowUpPendingUntil;
            state.pluginFollowUpPendingUntil = 0;
            if (now <= deadline) {
              this.schedulePluginFollowUpRefresh(deviceId);
            }
          } else if (checkFollowUpIfChanged && nextFingerprint !== prevFingerprint) {
            this.schedulePluginFollowUpRefresh(deviceId);
          }
        }
      } catch {
        // Keep previously confirmed/cached plugins on transient error, but leave domain stale to retry on reopen.
        if (this.deps.getScopeGeneration() === startGen) {
          if (checkFollowUpIfChanged) state.pluginFollowUpIfChanged = true;
          state.staleDomains.add('plugins');
        }
      }
    }, mode);
  }

  /**
   * Model-picker open refresh matching Cindy Mobile (`refreshPluginEnginesForPicker`):
   * always reads current `maker:list-plugin-engines` (single-flight), and when at least
   * one plugin engine is present and outside the 60s cooldown, asks Desktop plugins to
   * republish models (`maker:refresh-plugin-engines`) and starts one delayed re-read
   * after Desktop accepts the refresh request.
   */
  refreshPluginsForPicker(deviceId: string): Promise<void> {
    if (!deviceId) return Promise.resolve();
    const startGen = this.deps.getScopeGeneration();
    const run = this.refreshPlugins(deviceId);
    void run.then(() => {
      if (this.deps.getScopeGeneration() !== startGen || !this.isDeviceActive(deviceId)) return;
      const state = this.devices.get(deviceId);
      if (!state || (state.meta.pluginEngines?.length ?? 0) === 0) return;
      const now = Date.now();
      const last = this.lastPluginHarnessRefreshAt.get(deviceId) ?? 0;
      if (now - last < PLUGIN_ENGINE_REFRESH_COOLDOWN_MS) return;
      this.lastPluginHarnessRefreshAt.set(deviceId, now);
      const refreshEpoch = state.linkEpoch;
      void this.deps
        .invoke(deviceId, 'maker:refresh-plugin-engines', [])
        .then(() => {
          if (
            this.deps.getScopeGeneration() !== startGen ||
            state.linkEpoch !== refreshEpoch
          ) {
            return;
          }
          if (!this.isDeviceActive(deviceId)) {
            this.markStale(state, 'plugins');
            state.pluginFollowUpPendingUntil = Math.max(
              state.pluginFollowUpPendingUntil,
              Date.now() + PLUGIN_FOLLOW_UP_DEFER_WINDOW_MS,
            );
            return;
          }
          this.schedulePluginFollowUpRefresh(deviceId);
        })
        .catch(() => undefined);
    });
    return run;
  }

  /**
   * Event-driven plugin re-check used when returning focus/visibility to an already-open
   * composer after editing plugins or accounts in Cindy Desktop.
   */
  refreshPluginsIfStale(deviceId: string, maxAgeMs = 2000): Promise<void> {
    if (!deviceId) return Promise.resolve();
    const state = this.devices.get(deviceId);
    if (
      !state?.tracked ||
      !state.pluginEnginesLive ||
      state.staleDomains.has('plugins') ||
      Date.now() - state.pluginsFetchedAt >= maxAgeMs
    ) {
      return this.refreshPlugins(deviceId);
    }
    return Promise.resolve();
  }

  /**
   * Loads the primary device's own configuration (agents, providers, favorites,
   * plugins, workdirs) in parallel without waiting on unrelated sibling runners,
   * provider shares, or unused draft-defaults RPCs.
   * When `onlyStale` is true, skips domains that are already live and not invalidated.
   */
  async loadPrimaryMeta(
    deviceId: string,
    opts: { onlyStale?: boolean; mode?: 'join' | 'trailing' } = {},
  ): Promise<RunnerMetaResponse> {
    const state = this.getOrCreate(deviceId);
    state.tracked = true;
    const onlyStale = opts.onlyStale === true;
    const mode = opts.mode ?? 'join';
    const now = Date.now();
    const tasks: Promise<unknown>[] = [];
    if (!onlyStale || !state.workdirsLive || state.staleDomains.has('workdirs')) {
      tasks.push(this.refreshWorkdirs(deviceId, mode).catch(() => undefined));
    }
    if (!onlyStale || !state.projectAliasesLive || state.staleDomains.has('projectAliases')) {
      tasks.push(this.refreshProjectAliases(deviceId, mode).catch(() => undefined));
    }
    if (!onlyStale || !state.agentsLive || state.staleDomains.has('agents')) {
      tasks.push(this.refreshAgents(deviceId, mode));
    }
    if (!onlyStale || !state.providersLive || state.staleDomains.has('providers')) {
      tasks.push(this.refreshProviders(deviceId, mode));
    }
    if (!onlyStale || !state.favoritesLive || state.staleDomains.has('favorites')) {
      tasks.push(this.refreshFavorites(deviceId, mode));
    }
    if (!onlyStale || !this.isPluginsFresh(state, now)) {
      tasks.push(this.refreshPlugins(deviceId, mode));
    }
    if (tasks.length === 0) {
      state.primaryLoaded = true;
      return state.meta;
    }

    const startGen = this.deps.getScopeGeneration();
    const startLinkEpoch = state.linkEpoch;
    state.primaryLoading = true;
    try {
      await Promise.all(tasks);
      const hasPrimaryStale =
        state.staleDomains.has('agents') ||
        state.staleDomains.has('providers') ||
        state.staleDomains.has('favorites') ||
        state.staleDomains.has('plugins');
      if (
        this.deps.getScopeGeneration() === startGen &&
        state.linkEpoch === startLinkEpoch &&
        !hasPrimaryStale
      ) {
        state.primaryLoaded = true;
        const m = state.meta;
        this.deps.recordLog(
          m.providersLoadError ? 'warn' : 'info',
          `runnerMeta(${deviceId.slice(0, 8)}…): providers=${m.providers.length}${m.providersLoadError ? ` (err: ${m.providersLoadError})` : ''}, favorites=${m.favorites?.length ?? 0}, plugins=${m.pluginEngines?.length ?? 0}`,
        );
      }
      return state.meta;
    } finally {
      if (this.deps.getScopeGeneration() === startGen) {
        state.primaryLoading = false;
        this.emit(deviceId, ['agents', 'providers', 'favorites', 'plugins']);
      }
    }
  }

  /**
   * Discovers remote model sources and accepted shares ONLY after confirming through
   * the task runner (`maker:model-catalog:read { op: 'locations' }`) that the task
   * runner actually supports executing sessions with `agentDeviceId`. Node Host and
   * legacy runners that reject `maker:model-catalog:read` stay strictly local-only.
   */
  refreshRemoteCatalogs(
    deviceId: string,
    opts: { mode?: 'join' | 'trailing' } = {},
  ): Promise<RunnerRemoteCatalogsResult> {
    const state = this.getOrCreate(deviceId);
    state.tracked = true;
    const startGen = this.deps.getScopeGeneration();

    return this.runCoalesced(deviceId, 'remoteCatalogs', async () => {
      const startLinkEpoch = state.linkEpoch;
      const startDomainVersion = this.getDomainVersion(state, 'remoteCatalogs');
      const startPluginSeqBySource = new Map(state.remoteSourcePluginSeq);
      const discoveryPluginReadSeq = new Map<string, number>();
      const discoveryPluginReadGen = new Map<string, number>();
      const discoveryPluginClearedStaleVer = new Map<string, number>();
      state.remoteLoading = true;
      const startedWithConsumer = this.isDeviceActive(deviceId);
      const isStillWanted = (): boolean =>
        this.deps.getScopeGeneration() === startGen &&
        state.linkEpoch === startLinkEpoch &&
        (!startedWithConsumer || this.isDeviceActive(deviceId));
      let hadTransientFailure = false;
      try {
        const now = Date.now();
        // Gate remote model discovery through the task runner's own catalog capability.
        let rawLocations: unknown;
        try {
          rawLocations = await this.deps.invoke<unknown>(
            deviceId,
            'maker:model-catalog:read',
            [{ op: 'locations' }],
          );
        } catch (err) {
          if (isExplicitUnsupportedError(err)) {
            // Task runner (e.g. Node Host or legacy Desktop) explicitly does not support remote agentDeviceId.
            if (this.isReadStillCurrent(state, startGen, startLinkEpoch, 'remoteCatalogs', startDomainVersion)) {
              this.cancelRemotePluginPushCoalesceFor(deviceId);
              state.referencedRemoteDeviceIds.clear();
              state.eligibleRemoteDevices.clear();
              state.staleRemotePluginSources.clear();
              state.pendingControlledPluginAllGen = 0;
              state.pendingControlledPluginSources.clear();
              state.locationsKnown = true;
              state.remoteCatalogsConfirmed = true;
              state.remoteCatalogsLive = true;
              state.remoteCatalogsIncomplete = false;
              state.remoteCatalogsUnsupported = true;
              state.staleDomains.delete('remoteCatalogs');
              state.meta = {
                ...state.meta,
                remoteCatalogs: [],
              };
              this.persistIfValid(state, startGen);
              this.emit(deviceId, ['remoteCatalogs']);
            }
            return { remoteCatalogs: [] };
          }
          // Transient timeout / link error: retain only unexpired confirmed catalogs (bounded trust window).
          const trusted = filterTrustedRemoteCatalogs(state.meta.remoteCatalogs, now);
          if (this.deps.getScopeGeneration() === startGen) {
            state.remoteCatalogsIncomplete = true;
            if (remoteCatalogsDiffer(state.meta.remoteCatalogs, trusted)) {
              state.referencedRemoteDeviceIds = new Set(trusted.map((c) => c.deviceId));
              state.meta = { ...state.meta, remoteCatalogs: trusted };
              this.persistIfValid(state, startGen);
              this.emit(deviceId, ['remoteCatalogs']);
            }
            if (state.linkEpoch === startLinkEpoch) {
              this.drainPendingControlledPluginInvalidation(state);
            }
          }
          return { remoteCatalogs: trusted };
        }

        if (!isStillWanted()) {
          if (this.deps.getScopeGeneration() === startGen) {
            this.markStale(state, 'remoteCatalogs');
          }
          return { remoteCatalogs: filterTrustedRemoteCatalogs(state.meta.remoteCatalogs, now) };
        }

        const parsedLocations = parseControlledLocations(rawLocations);
        if (!parsedLocations) {
          const trusted = filterTrustedRemoteCatalogs(state.meta.remoteCatalogs, now);
          if (this.deps.getScopeGeneration() === startGen) {
            state.remoteCatalogsIncomplete = true;
            if (remoteCatalogsDiffer(state.meta.remoteCatalogs, trusted)) {
              state.referencedRemoteDeviceIds = new Set(trusted.map((c) => c.deviceId));
              state.meta = { ...state.meta, remoteCatalogs: trusted };
              this.persistIfValid(state, startGen);
              this.emit(deviceId, ['remoteCatalogs']);
            }
            if (state.linkEpoch === startLinkEpoch) {
              this.drainPendingControlledPluginInvalidation(state);
            }
          }
          return { remoteCatalogs: trusted };
        }
        const { status: locationStatus, locations: confirmedLocations } = parsedLocations;
        if (locationStatus === 'degraded') hadTransientFailure = true;

        const trustedPrevCatalogs = filterTrustedRemoteCatalogs(state.meta.remoteCatalogs, now);
        const prevRemoteById = new Map(
          trustedPrevCatalogs.map((entry) => [entry.deviceId, entry]),
        );

        let roster = this.deps.getCachedRunners();
        if (roster.length === 0) {
          roster = await this.deps.listRunners().catch(() => []);
        }
        if (!isStillWanted()) {
          if (this.deps.getScopeGeneration() === startGen) {
            this.markStale(state, 'remoteCatalogs');
          }
          return { remoteCatalogs: trustedPrevCatalogs };
        }
        const onlineById = new Map(
          roster
            .filter((r) => r.deviceId !== deviceId && r.online && r.remoteControlEnabled)
            .map((r) => [r.deviceId, r]),
        );

        const siblingLocations = confirmedLocations.filter(
          (loc) => !loc.agentDeviceId.startsWith('share:') && loc.agentDeviceId !== deviceId,
        );
        const shareLocationIds = new Set(
          confirmedLocations
            .filter((loc) => loc.agentDeviceId.startsWith('share:'))
            .map((loc) => loc.agentDeviceId),
        );

        const readViaTaskRunner = async <T,>(
          agentDeviceId: string,
          channel: string,
          args: unknown[],
        ): Promise<{ status: 'ok'; data: T } | { status: 'unsupported' } | { status: 'transient' }> => {
          try {
            const data = await this.deps.invoke<T>(deviceId, 'maker:model-catalog:read', [
              { op: 'read', agentDeviceId, channel, args },
            ]);
            return { status: 'ok', data };
          } catch (err) {
            return { status: isExplicitUnsupportedError(err) ? 'unsupported' : 'transient' };
          }
        };

        const fetchSiblingCatalogs = async (): Promise<{
          catalogs: NaraRemoteRunnerCatalog[];
          aborted: boolean;
        }> => {
          const { results: entries, aborted } = await mapWithConcurrency(
            siblingLocations,
            REMOTE_CATALOG_CONCURRENCY,
            async (loc): Promise<NaraRemoteRunnerCatalog | null> => {
              const peerId = loc.agentDeviceId;
              const peerOnline = onlineById.get(peerId);
              const peerName = peerOnline?.name || loc.name;
              const prev = prevRemoteById.get(peerId);

              const readProviders = async (): Promise<
                { status: 'ok'; data: unknown } | { status: 'transient' }
              > => {
                if (peerOnline) {
                  let failed = false;
                  const data = await this.fetchProvidersFor(peerId, () => {
                    failed = true;
                  });
                  return failed ? { status: 'transient' } : { status: 'ok', data };
                }
                const res = await readViaTaskRunner<unknown>(
                  peerId,
                  'maker:provider:list',
                  providerPickerListArgs(),
                );
                return res.status === 'ok' ? res : { status: 'transient' };
              };

              // Always read sibling plugin engines through the task runner's `maker:model-catalog:read`
              // so older task runners that reject plugin-engine forwarding degrade safely to local-only.
              // If a targeted `remotePlugins:<peerId>` refresh is already in-flight (e.g. from a direct
              // `maker:plugin-engines:changed` push), join it instead of issuing a duplicate RPC.
              const readSiblingPlugins = async (): Promise<
                { status: 'ok'; data: unknown }
                | { status: 'unsupported' }
                | { status: 'transient' }
                | { status: 'deferred' }
              > => {
                const slotKey = `${deviceId}::remotePlugins:${peerId}`;
                const targetedSlot = this.slots.get(slotKey);
                if (targetedSlot?.inFlight) {
                  // Bound the wait to the single currently in-flight targeted read so a busy
                  // sibling cannot starve discovery from publishing other siblings' catalogs.
                  await targetedSlot.inFlight.catch(() => undefined);
                  if (!isStillWanted()) return { status: 'transient' };
                  // If a queued trailing targeted read already started right after the awaited
                  // pass settled, let it own refreshing this sibling without poisoning
                  // `remoteCatalogsIncomplete` while still preserving cached expiry.
                  if (this.slots.get(slotKey)?.inFlight) {
                    return { status: 'deferred' };
                  }
                }
                if (
                  (state.remoteSourcePluginSeq.get(peerId) ?? 0) !==
                  (startPluginSeqBySource.get(peerId) ?? 0) &&
                  !state.staleRemotePluginSources.has(peerId)
                ) {
                  const latestEntry = (state.meta.remoteCatalogs ?? []).find(
                    (entry) => entry.deviceId === peerId && !entry.isShare,
                  );
                  return { status: 'ok', data: latestEntry?.pluginEngines ?? [] };
                }
                if (!isStillWanted()) return { status: 'transient' };
                const readKey = `${deviceId}::${peerId}`;
                const readPromise = this.withRemotePluginConcurrency(deviceId, async () => {
                  if (!isStillWanted()) return { status: 'transient' as const };
                  if (this.slots.get(slotKey)?.inFlight) return { status: 'deferred' as const };
                  discoveryPluginReadSeq.set(peerId, state.remoteSourcePluginSeq.get(peerId) ?? 0);
                  discoveryPluginReadGen.set(peerId, this.currentRemoteSourcePluginInvalidationGen(state, peerId));
                  const startStaleVer = state.remoteSourcePluginStaleVersion.get(peerId) ?? 0;
                  const res = await readViaTaskRunner<unknown>(peerId, 'maker:list-plugin-engines', []);
                  if (res.status === 'ok' || res.status === 'unsupported') {
                    discoveryPluginClearedStaleVer.set(peerId, startStaleVer);
                  }
                  return res;
                });
                this.discoverySiblingPluginReads.set(readKey, readPromise);
                try {
                  return await readPromise;
                } finally {
                  if (this.discoverySiblingPluginReads.get(readKey) === readPromise) {
                    this.discoverySiblingPluginReads.delete(readKey);
                  }
                }
              };
              const [providersRes, pluginsRes] = await Promise.all([
                readProviders(),
                readSiblingPlugins(),
              ]);

              let remoteProviders: unknown[];
              let providerOrder: string[] | undefined;
              let modelVisibilityOverrides: Record<string, boolean> | undefined;
              let providersFetchedAt: number | undefined;
              if (providersRes.status === 'ok') {
                const stamp = effectiveDomainFetchedAt(providersRes.data, now);
                if (stamp.stale) hadTransientFailure = true;
                if (stamp.expired) {
                  remoteProviders = [];
                } else {
                  const parsedPeer = providersRes.data
                    ? parseProviderListPayload(providersRes.data)
                    : null;
                  remoteProviders = parsedPeer
                    ? filterRemoteEnabledProviders(parsedPeer.providers)
                    : [];
                  providerOrder = parsedPeer?.providerOrder;
                  modelVisibilityOverrides = parsedPeer?.modelVisibilityOverrides;
                  providersFetchedAt = stamp.fetchedAt;
                }
              } else {
                hadTransientFailure = true;
                if (
                  prev &&
                  prev.providers.length > 0 &&
                  isDomainTimestampTrusted(prev.providersFetchedAt, prev.fetchedAt, now)
                ) {
                  remoteProviders = prev.providers;
                  providerOrder = prev.providerOrder;
                  modelVisibilityOverrides = prev.modelVisibilityOverrides;
                  providersFetchedAt = prev.providersFetchedAt ?? prev.fetchedAt;
                } else {
                  remoteProviders = [];
                }
              }

              let offeredPlugins: NaraPluginEngine[];
              let pluginsFetchedAt: number | undefined;
              if (pluginsRes.status === 'ok') {
                const stamp = effectiveDomainFetchedAt(pluginsRes.data, now);
                if (stamp.stale) hadTransientFailure = true;
                if (stamp.expired) {
                  offeredPlugins = [];
                } else {
                  offeredPlugins = normalizePluginEngines(pluginsRes.data)
                    .filter(isPluginEngineOfferedRemotely)
                    .map((engine) => ({
                      ...engine,
                      agentDeviceId: peerId,
                      agentDeviceName: peerName,
                    }));
                  pluginsFetchedAt = stamp.fetchedAt;
                }
              } else if (pluginsRes.status === 'unsupported') {
                offeredPlugins = [];
              } else {
                if (pluginsRes.status !== 'deferred') hadTransientFailure = true;
                if (
                  prev &&
                  prev.pluginEngines.length > 0 &&
                  isDomainTimestampTrusted(prev.pluginsFetchedAt, prev.fetchedAt, now)
                ) {
                  offeredPlugins = prev.pluginEngines;
                  pluginsFetchedAt = prev.pluginsFetchedAt ?? prev.fetchedAt;
                } else {
                  offeredPlugins = [];
                }
              }

              if (remoteProviders.length === 0 && offeredPlugins.length === 0) return null;
              // Never renew one failed domain's trust TTL using the other domain's success.
              const activeTimestamps: number[] = [];
              if (remoteProviders.length > 0 && providersFetchedAt !== undefined) {
                activeTimestamps.push(providersFetchedAt);
              }
              if (offeredPlugins.length > 0 && pluginsFetchedAt !== undefined) {
                activeTimestamps.push(pluginsFetchedAt);
              }
              const fetchedAt =
                activeTimestamps.length > 0 ? Math.min(...activeTimestamps) : now;
              return {
                deviceId: peerId,
                deviceName: peerName,
                fetchedAt,
                ...(providersFetchedAt !== undefined ? { providersFetchedAt } : {}),
                ...(pluginsFetchedAt !== undefined ? { pluginsFetchedAt } : {}),
                providers: remoteProviders,
                ...(providerOrder !== undefined ? { providerOrder } : {}),
                ...(modelVisibilityOverrides !== undefined ? { modelVisibilityOverrides } : {}),
                pluginEngines: offeredPlugins,
              };
            },
            isStillWanted,
          );
          const fresh = entries.filter((entry): entry is NaraRemoteRunnerCatalog => entry !== null);
          if (locationStatus === 'degraded') {
            // Degraded directory response may omit temporarily unreachable sibling computers;
            // keep previously confirmed unexpired siblings until a complete response confirms removal.
            const returnedIds = new Set(siblingLocations.map((loc) => loc.agentDeviceId));
            for (const prev of trustedPrevCatalogs) {
              if (!prev.isShare && !returnedIds.has(prev.deviceId)) {
                fresh.push(prev);
              }
            }
          }
          return { catalogs: fresh, aborted };
        };

        const fetchAcceptedShares = async (): Promise<{
          catalogs: NaraRemoteRunnerCatalog[];
          aborted: boolean;
        }> => {
          if (shareLocationIds.size === 0) return { catalogs: [], aborted: false };
          let rawShares: unknown;
          try {
            rawShares = await this.deps.invoke<unknown>(
              deviceId,
              PROVIDER_SHARE_RECEIVED_CATALOGS_CHANNEL,
              [{ capabilities: [CONTROLLER_CAPABILITY_PROVIDER_LOGO_KINDS_V2] }],
            );
          } catch (err) {
            if (isExplicitUnsupportedError(err)) return { catalogs: [], aborted: false };
            hadTransientFailure = true;
            // Preserve previously confirmed unexpired share catalogs for locations still reported by the task runner.
            return {
              catalogs: trustedPrevCatalogs.filter(
                (entry) => entry.isShare && shareLocationIds.has(entry.deviceId),
              ),
              aborted: false,
            };
          }
          const shares = parseProviderShareReceivedCatalogs(rawShares).filter((share) =>
            shareLocationIds.has(share.agentDeviceId),
          );
          if (shares.length === 0) return { catalogs: [], aborted: false };
          const { results: entries, aborted } = await mapWithConcurrency(
            shares,
            REMOTE_CATALOG_CONCURRENCY,
            async (share): Promise<NaraRemoteRunnerCatalog | null> => {
              const pickerState = providerSharePickerState(share);
              if (pickerState === 'paused') return null;
              if (pickerState === 'offline') {
                return {
                  deviceId: share.agentDeviceId,
                  deviceName: share.owner.displayName,
                  isShare: true,
                  offline: true,
                  providerLabel: share.providerLabel,
                  fetchedAt: now,
                  ...(share.favoriteSource ? { favoriteSource: share.favoriteSource } : {}),
                  providers: [],
                  pluginEngines: [],
                };
              }
              const prev = prevRemoteById.get(share.agentDeviceId);
              if (isPluginEngineProviderId(share.providerId)) {
                const enginesRes = await readViaTaskRunner<unknown>(
                  share.agentDeviceId,
                  'maker:list-plugin-engines',
                  [],
                );
                let engines: NaraPluginEngine[];
                let pluginsFetchedAt: number | undefined;
                if (enginesRes.status === 'ok') {
                  const stamp = effectiveDomainFetchedAt(enginesRes.data, now);
                  if (stamp.stale) hadTransientFailure = true;
                  if (stamp.expired) {
                    engines = [];
                  } else {
                    engines = normalizePluginEngines(enginesRes.data)
                      .filter((engine) => engine.availability.state !== 'unavailable')
                      .map((engine) => ({
                        ...engine,
                        agentDeviceId: share.agentDeviceId,
                        agentDeviceName: share.owner.displayName,
                      }));
                    pluginsFetchedAt = stamp.fetchedAt;
                  }
                } else if (enginesRes.status === 'unsupported') {
                  engines = [];
                } else {
                  hadTransientFailure = true;
                  if (
                    prev &&
                    prev.pluginEngines.length > 0 &&
                    isDomainTimestampTrusted(prev.pluginsFetchedAt, prev.fetchedAt, now)
                  ) {
                    engines = prev.pluginEngines;
                    pluginsFetchedAt = prev.pluginsFetchedAt ?? prev.fetchedAt;
                  } else {
                    engines = [];
                  }
                }
                if (engines.length === 0) return null;
                return {
                  deviceId: share.agentDeviceId,
                  deviceName: share.owner.displayName,
                  isShare: true,
                  providerLabel: share.providerLabel,
                  fetchedAt: pluginsFetchedAt ?? now,
                  ...(pluginsFetchedAt !== undefined ? { pluginsFetchedAt } : {}),
                  ...(share.favoriteSource ? { favoriteSource: share.favoriteSource } : {}),
                  providers: [],
                  pluginEngines: engines,
                };
              }
              // Explicit denial sentinel `{ denied: true }` clears the share; `catalog: null`
              // on an active online share indicates a transient timeout, so preserve unexpired prev.
              if (share.catalog === null) {
                hadTransientFailure = true;
                return prev && !prev.offline && prev.providers.length > 0 ? prev : null;
              }
              if (
                share.catalog &&
                typeof share.catalog === 'object' &&
                !Array.isArray(share.catalog) &&
                (share.catalog as { denied?: unknown }).denied === true
              ) {
                return null;
              }
              const catalogStamp = effectiveDomainFetchedAt(share.catalog, now);
              if (catalogStamp.stale) hadTransientFailure = true;
              if (catalogStamp.expired) return null;
              const parsedCatalog = share.catalog ? parseProviderListPayload(share.catalog) : null;
              const providers = parsedCatalog?.providers ?? [];
              if (providers.length === 0) return null;
              return {
                deviceId: share.agentDeviceId,
                deviceName: share.owner.displayName,
                isShare: true,
                providerLabel: share.providerLabel,
                fetchedAt: catalogStamp.fetchedAt,
                providersFetchedAt: catalogStamp.fetchedAt,
                ...(share.favoriteSource ? { favoriteSource: share.favoriteSource } : {}),
                providers,
                ...(parsedCatalog?.providerOrder !== undefined
                  ? { providerOrder: parsedCatalog.providerOrder }
                  : {}),
                ...(parsedCatalog?.modelVisibilityOverrides !== undefined
                  ? { modelVisibilityOverrides: parsedCatalog.modelVisibilityOverrides }
                  : {}),
                pluginEngines: [],
              };
            },
            isStillWanted,
          );
          return {
            catalogs: entries.filter((entry): entry is NaraRemoteRunnerCatalog => entry !== null),
            aborted,
          };
        };

        const [siblingResult, shareResult] = await Promise.all([
          fetchSiblingCatalogs().catch(() => {
            hadTransientFailure = true;
            return {
              catalogs: trustedPrevCatalogs.filter(
                (entry) =>
                  !entry.isShare &&
                  (locationStatus === 'degraded' ||
                    siblingLocations.some((loc) => loc.agentDeviceId === entry.deviceId)),
              ),
              aborted: false,
            };
          }),
          fetchAcceptedShares().catch(() => {
            hadTransientFailure = true;
            return {
              catalogs: trustedPrevCatalogs.filter(
                (entry) => entry.isShare && shareLocationIds.has(entry.deviceId),
              ),
              aborted: false,
            };
          }),
        ]);

        if (siblingResult.aborted || shareResult.aborted || !isStillWanted()) {
          // Consumer closed or account switched mid-discovery: keep last valid snapshot and mark stale.
          if (this.deps.getScopeGeneration() === startGen) {
            this.markStale(state, 'remoteCatalogs');
          }
          return { remoteCatalogs: trustedPrevCatalogs };
        }

        const rawRemoteCatalogs = [...siblingResult.catalogs, ...shareResult.catalogs];
        // Preserve any fresher per-sibling plugin updates committed by targeted
        // `refreshRemoteSourcePlugins` while this slower full discovery pass was in flight.
        const currentByDevice = new Map(
          (state.meta.remoteCatalogs ?? [])
            .filter((entry) => !entry.isShare)
            .map((entry) => [entry.deviceId, entry]),
        );
        const mergedCatalogs: NaraRemoteRunnerCatalog[] = [];
        const seenRemoteIds = new Set<string>();
        for (const entry of rawRemoteCatalogs) {
          seenRemoteIds.add(entry.deviceId);
          const baselineSeq =
            discoveryPluginReadSeq.get(entry.deviceId) ??
            (startPluginSeqBySource.get(entry.deviceId) ?? 0);
          const seqChanged =
            !entry.isShare &&
            (state.remoteSourcePluginSeq.get(entry.deviceId) ?? 0) !== baselineSeq;
          if (!seqChanged) {
            mergedCatalogs.push(entry);
            continue;
          }
          const fresher = currentByDevice.get(entry.deviceId);
          const fresherPlugins = fresher?.pluginEngines ?? [];
          const fresherPluginsTs = fresher?.pluginsFetchedAt;
          if (entry.providers.length === 0 && fresherPlugins.length === 0) {
            continue;
          }
          const activeTimestamps: number[] = [];
          if (entry.providers.length > 0 && (entry.providersFetchedAt ?? entry.fetchedAt) !== undefined) {
            activeTimestamps.push((entry.providersFetchedAt ?? entry.fetchedAt)!);
          }
          if (fresherPlugins.length > 0 && fresherPluginsTs !== undefined) {
            activeTimestamps.push(fresherPluginsTs);
          }
          mergedCatalogs.push({
            ...entry,
            pluginEngines: fresherPlugins,
            ...(fresherPlugins.length > 0 && fresherPluginsTs !== undefined
              ? { pluginsFetchedAt: fresherPluginsTs }
              : { pluginsFetchedAt: undefined }),
            fetchedAt: activeTimestamps.length > 0 ? Math.min(...activeTimestamps) : entry.fetchedAt,
          });
        }
        const completeSiblingIds =
          locationStatus === 'complete'
            ? new Set(siblingLocations.map((loc) => loc.agentDeviceId))
            : null;
        for (const [srcId, seq] of state.remoteSourcePluginSeq.entries()) {
          if (seenRemoteIds.has(srcId)) continue;
          if (completeSiblingIds && !completeSiblingIds.has(srcId)) continue;
          const baselineSeq =
            discoveryPluginReadSeq.get(srcId) ?? (startPluginSeqBySource.get(srcId) ?? 0);
          if (seq === baselineSeq) continue;
          const fresher = currentByDevice.get(srcId);
          if (fresher && fresher.pluginEngines.length > 0) {
            mergedCatalogs.push(fresher);
          }
        }
        const remoteCatalogs = mergedCatalogs;
        const result: RunnerRemoteCatalogsResult = { remoteCatalogs };

        if (this.isReadStillCurrent(state, startGen, startLinkEpoch, 'remoteCatalogs', startDomainVersion)) {
          // Clear per-sibling staleness only for siblings whose discovery plugin read actually won
          // the merge and saw no newer invalidation since that read began.
          for (const [peerId, clearedStaleVer] of discoveryPluginClearedStaleVer.entries()) {
            const baselineSeq =
              discoveryPluginReadSeq.get(peerId) ?? (startPluginSeqBySource.get(peerId) ?? 0);
            if ((state.remoteSourcePluginSeq.get(peerId) ?? 0) === baselineSeq) {
              const readGen = discoveryPluginReadGen.get(peerId) ?? 0;
              state.remoteSourcePluginCoveredGen.set(
                peerId,
                Math.max(state.remoteSourcePluginCoveredGen.get(peerId) ?? 0, readGen),
              );
              if ((state.remoteSourcePluginStaleVersion.get(peerId) ?? 0) === clearedStaleVer) {
                state.staleRemotePluginSources.delete(peerId);
              }
            }
          }
          if (locationStatus === 'complete') {
            state.eligibleRemoteDevices = new Map(
              siblingLocations.map((loc) => [
                loc.agentDeviceId,
                onlineById.get(loc.agentDeviceId)?.name || loc.name,
              ]),
            );
            state.locationsKnown = true;
            for (const staleSrcId of [...state.staleRemotePluginSources]) {
              if (!state.eligibleRemoteDevices.has(staleSrcId)) {
                state.staleRemotePluginSources.delete(staleSrcId);
              }
            }
          } else {
            for (const loc of siblingLocations) {
              state.eligibleRemoteDevices.set(
                loc.agentDeviceId,
                onlineById.get(loc.agentDeviceId)?.name || loc.name,
              );
            }
          }
          state.referencedRemoteDeviceIds = new Set(remoteCatalogs.map((c) => c.deviceId));
          state.remoteCatalogsConfirmed = true;
          state.remoteCatalogsLive = true;
          state.remoteCatalogsIncomplete = hadTransientFailure;
          state.staleDomains.delete('remoteCatalogs');
          state.meta = {
            ...state.meta,
            remoteCatalogs,
          };
          this.persistIfValid(state, startGen);
          this.emit(deviceId, ['remoteCatalogs']);
          this.drainPendingControlledPluginInvalidation(state);
          if (state.remotePluginFollowUpPendingUntil.size > 0 && this.isDeviceActive(deviceId)) {
            const pending = [...state.remotePluginFollowUpPendingUntil.entries()];
            state.remotePluginFollowUpPendingUntil.clear();
            const nowMs = Date.now();
            for (const [srcId, deadline] of pending) {
              if (nowMs <= deadline && this.isEligibleRemoteSource(state, srcId)) {
                this.scheduleRemotePluginFollowUpRefresh(deviceId, srcId);
              }
            }
          }
        }
        return result;
      } finally {
        if (this.deps.getScopeGeneration() === startGen) {
          state.remoteLoading = false;
        }
      }
    }, opts.mode ?? 'join');
  }

  /**
   * Targeted single-source plugin refresh used when an eligible sibling notifies `plugins`
   * or plugin account changes, avoiding a full locations + multi-sibling + share fan-out.
   * Can both update an existing catalog entry and insert the first entry for a known sibling.
   */
  private refreshRemoteSourcePlugins(
    taskDeviceId: string,
    sourceDeviceId: string,
    opts: { followUpIfChanged?: boolean } = {},
  ): Promise<void> {
    const state = this.devices.get(taskDeviceId);
    if (!state?.tracked) return Promise.resolve();
    if (opts.followUpIfChanged) {
      state.remotePluginFollowUpIfChanged.add(sourceDeviceId);
    }
    const startGen = this.deps.getScopeGeneration();
    return this.runCoalesced(
      taskDeviceId,
      `remotePlugins:${sourceDeviceId}`,
      async () => {
        const startLinkEpoch = state.linkEpoch;
        const checkFollowUpIfChanged = state.remotePluginFollowUpIfChanged.delete(sourceDeviceId);
        const existing = (state.meta.remoteCatalogs ?? []).find(
          (entry) => entry.deviceId === sourceDeviceId && !entry.isShare,
        );
        const eligibleName = state.eligibleRemoteDevices.get(sourceDeviceId);
        const deviceName = existing?.deviceName ?? eligibleName;
        if (!deviceName) return;
        const discoveryRead = this.discoverySiblingPluginReads.get(`${taskDeviceId}::${sourceDeviceId}`);
        state.remoteSourcePluginInFlightGen.set(sourceDeviceId, Number.POSITIVE_INFINITY);
        let raw: unknown;
        let skipped = false;
        let readStartGen = 0;
        let startStaleVer = 0;
        try {
          if (discoveryRead) {
            await discoveryRead.catch(() => undefined);
            if (this.deps.getScopeGeneration() !== startGen || state.linkEpoch !== startLinkEpoch) {
              if (checkFollowUpIfChanged) state.remotePluginFollowUpIfChanged.add(sourceDeviceId);
              return;
            }
            if (!this.isDeviceActive(taskDeviceId)) {
              this.markRemoteSourcePluginStale(state, sourceDeviceId);
              return;
            }
            if (state.locationsKnown && !state.eligibleRemoteDevices.has(sourceDeviceId)) return;
          }
          try {
            raw = await this.withRemotePluginConcurrency(taskDeviceId, async () => {
              if (this.deps.getScopeGeneration() !== startGen || state.linkEpoch !== startLinkEpoch) {
                if (checkFollowUpIfChanged) state.remotePluginFollowUpIfChanged.add(sourceDeviceId);
                skipped = true;
                return undefined;
              }
              if (!this.isDeviceActive(taskDeviceId)) {
                this.markRemoteSourcePluginStale(state, sourceDeviceId);
                skipped = true;
                return undefined;
              }
              if (state.locationsKnown && !state.eligibleRemoteDevices.has(sourceDeviceId)) {
                skipped = true;
                return undefined;
              }
              startStaleVer = state.remoteSourcePluginStaleVersion.get(sourceDeviceId) ?? 0;
              readStartGen = this.currentRemoteSourcePluginInvalidationGen(state, sourceDeviceId);
              state.remoteSourcePluginInFlightGen.set(sourceDeviceId, readStartGen);
              return this.deps.invoke<unknown>(taskDeviceId, 'maker:model-catalog:read', [
                {
                  op: 'read',
                  agentDeviceId: sourceDeviceId,
                  channel: 'maker:list-plugin-engines',
                  args: [],
                },
              ]);
            });
          } catch (err) {
            if (!isExplicitUnsupportedError(err)) {
              if (checkFollowUpIfChanged) state.remotePluginFollowUpIfChanged.add(sourceDeviceId);
              if (this.deps.getScopeGeneration() === startGen) {
                // Retain the last confirmed catalog for display and mark only this sibling stale
                // with a monotonic version so an older full discovery pass cannot clear it.
                this.markRemoteSourcePluginStale(state, sourceDeviceId);
              }
              return;
            }
            raw = [];
          }
        } finally {
          state.remoteSourcePluginInFlightGen.delete(sourceDeviceId);
        }
        if (skipped) return;
        if (this.deps.getScopeGeneration() !== startGen || state.linkEpoch !== startLinkEpoch) {
          if (checkFollowUpIfChanged) state.remotePluginFollowUpIfChanged.add(sourceDeviceId);
          return;
        }
        if (state.locationsKnown && !state.eligibleRemoteDevices.has(sourceDeviceId)) return;
        state.remoteSourcePluginCoveredGen.set(
          sourceDeviceId,
          Math.max(state.remoteSourcePluginCoveredGen.get(sourceDeviceId) ?? 0, readStartGen),
        );
        if ((state.remoteSourcePluginStaleVersion.get(sourceDeviceId) ?? 0) === startStaleVer) {
          state.staleRemotePluginSources.delete(sourceDeviceId);
        }
        const now = Date.now();
        const stamp = effectiveDomainFetchedAt(raw, now);
        if (stamp.stale) state.remoteCatalogsIncomplete = true;
        const offeredPlugins = stamp.expired
          ? []
          : normalizePluginEngines(raw)
              .filter(isPluginEngineOfferedRemotely)
              .map((engine) => ({
                ...engine,
                agentDeviceId: sourceDeviceId,
                agentDeviceName: deviceName,
              }));
        const prevFingerprint = JSON.stringify(existing?.pluginEngines ?? []);
        const nextFingerprint = JSON.stringify(offeredPlugins);
        if (!existing && offeredPlugins.length === 0) {
          // Still advance per-source sequence so an older in-flight full discovery pass
          // cannot commit stale removed/unshared plugins for this sibling.
          state.remoteSourcePluginSeq.set(
            sourceDeviceId,
            (state.remoteSourcePluginSeq.get(sourceDeviceId) ?? 0) + 1,
          );
          return;
        }
        const nextRemoteCatalogs: NaraRemoteRunnerCatalog[] = [];
        let matched = false;
        for (const entry of state.meta.remoteCatalogs ?? []) {
          if (entry.deviceId !== sourceDeviceId) {
            nextRemoteCatalogs.push(entry);
          } else {
            matched = true;
            if (entry.providers.length > 0 || offeredPlugins.length > 0) {
              const providersTs = entry.providersFetchedAt ?? entry.fetchedAt;
              const activeTimestamps: number[] = [];
              if (entry.providers.length > 0 && providersTs !== undefined) {
                activeTimestamps.push(providersTs);
              }
              if (offeredPlugins.length > 0) activeTimestamps.push(stamp.fetchedAt);
              nextRemoteCatalogs.push({
                ...entry,
                pluginEngines: offeredPlugins,
                ...(offeredPlugins.length > 0 ? { pluginsFetchedAt: stamp.fetchedAt } : { pluginsFetchedAt: undefined }),
                fetchedAt: activeTimestamps.length > 0 ? Math.min(...activeTimestamps) : stamp.fetchedAt,
              });
            }
          }
        }
        if (!matched && offeredPlugins.length > 0) {
          nextRemoteCatalogs.push({
            deviceId: sourceDeviceId,
            deviceName,
            fetchedAt: stamp.fetchedAt,
            pluginsFetchedAt: stamp.fetchedAt,
            providers: [],
            pluginEngines: offeredPlugins,
          });
        }
        state.remoteSourcePluginSeq.set(
          sourceDeviceId,
          (state.remoteSourcePluginSeq.get(sourceDeviceId) ?? 0) + 1,
        );
        state.referencedRemoteDeviceIds = new Set(nextRemoteCatalogs.map((c) => c.deviceId));
        state.meta = { ...state.meta, remoteCatalogs: nextRemoteCatalogs };
        this.persistIfValid(state, startGen);
        this.emit(taskDeviceId, ['remoteCatalogs']);
        if (checkFollowUpIfChanged && nextFingerprint !== prevFingerprint && this.isDeviceActive(taskDeviceId)) {
          this.scheduleRemotePluginFollowUpRefresh(taskDeviceId, sourceDeviceId);
        }
      },
      'trailing',
    );
  }

  private async withRemotePluginConcurrency<T>(
    taskDeviceId: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    const active = this.remotePluginConcurrencyActive.get(taskDeviceId) ?? 0;
    if (active >= REMOTE_CATALOG_CONCURRENCY) {
      await new Promise<void>((resolve) => {
        let queue = this.remotePluginConcurrencyQueue.get(taskDeviceId);
        if (!queue) {
          queue = [];
          this.remotePluginConcurrencyQueue.set(taskDeviceId, queue);
        }
        queue.push(resolve);
      });
    }
    this.remotePluginConcurrencyActive.set(
      taskDeviceId,
      (this.remotePluginConcurrencyActive.get(taskDeviceId) ?? 0) + 1,
    );
    try {
      return await fn();
    } finally {
      const nextActive = Math.max(0, (this.remotePluginConcurrencyActive.get(taskDeviceId) ?? 1) - 1);
      if (nextActive === 0) this.remotePluginConcurrencyActive.delete(taskDeviceId);
      else this.remotePluginConcurrencyActive.set(taskDeviceId, nextActive);
      const queue = this.remotePluginConcurrencyQueue.get(taskDeviceId);
      const next = queue?.shift();
      if (queue && queue.length === 0) this.remotePluginConcurrencyQueue.delete(taskDeviceId);
      next?.();
    }
  }

  private currentRemoteSourcePluginInvalidationGen(state: InternalDeviceState, sourceDeviceId: string): number {
    return Math.max(
      state.remotePluginHostInvalidationGen,
      state.remoteSourcePluginInvalidationGen.get(sourceDeviceId) ?? 0,
    );
  }

  private bumpRemoteSourcePluginInvalidationGen(state: InternalDeviceState, sourceDeviceId: string): number {
    const next = this.currentRemoteSourcePluginInvalidationGen(state, sourceDeviceId) + 1;
    state.remoteSourcePluginInvalidationGen.set(sourceDeviceId, next);
    return next;
  }

  private bumpRemoteHostPluginInvalidationGen(state: InternalDeviceState): number {
    let maxGen = state.remotePluginHostInvalidationGen;
    for (const gen of state.remoteSourcePluginInvalidationGen.values()) {
      if (gen > maxGen) maxGen = gen;
    }
    const next = maxGen + 1;
    state.remotePluginHostInvalidationGen = next;
    return next;
  }

  private drainPendingControlledPluginInvalidation(state: InternalDeviceState): void {
    const allGen = state.pendingControlledPluginAllGen;
    const sources = new Map(state.pendingControlledPluginSources);
    if (allGen === 0 && sources.size === 0) return;
    state.pendingControlledPluginAllGen = 0;
    state.pendingControlledPluginSources.clear();
    const knownSiblings = new Set<string>(state.eligibleRemoteDevices.keys());
    for (const entry of state.meta.remoteCatalogs ?? []) {
      if (!entry.isShare) knownSiblings.add(entry.deviceId);
    }
    const targets = new Map<string, number>();
    if (allGen > 0) {
      for (const siblingId of knownSiblings) {
        if (siblingId !== state.deviceId) targets.set(siblingId, allGen);
      }
    }
    let hasUnknownSource = false;
    for (const [siblingId, requiredGen] of sources.entries()) {
      if (siblingId === state.deviceId) continue;
      if (!knownSiblings.has(siblingId)) {
        hasUnknownSource = true;
        continue;
      }
      targets.set(siblingId, Math.max(targets.get(siblingId) ?? 0, requiredGen));
    }
    if (hasUnknownSource) {
      if (this.isDeviceActive(state.deviceId)) {
        void this.refreshRemoteCatalogs(state.deviceId, { mode: 'trailing' });
      } else {
        this.markStale(state, 'remoteCatalogs');
      }
    }
    for (const [siblingId, requiredGen] of targets.entries()) {
      // Skip siblings only when a read that STARTED at or after `requiredGen` already
      // succeeded (or is currently in-flight waiting/fetching at >= `requiredGen`) and
      // no newer stale failure is pending.
      const coveredOrInFlightGen = Math.max(
        state.remoteSourcePluginCoveredGen.get(siblingId) ?? 0,
        state.remoteSourcePluginInFlightGen.get(siblingId) ?? 0,
      );
      if (
        coveredOrInFlightGen >= requiredGen &&
        !state.staleRemotePluginSources.has(siblingId)
      ) {
        continue;
      }
      if (this.isDeviceActive(state.deviceId)) {
        this.scheduleCoalescedRemoteSourcePluginRefresh(state.deviceId, siblingId);
      } else {
        this.markRemoteSourcePluginStale(state, siblingId);
      }
    }
  }

  private markRemoteSourcePluginStale(state: InternalDeviceState, sourceDeviceId: string): void {
    state.remoteSourcePluginStaleVersion.set(
      sourceDeviceId,
      (state.remoteSourcePluginStaleVersion.get(sourceDeviceId) ?? 0) + 1,
    );
    state.staleRemotePluginSources.add(sourceDeviceId);
  }

  private markStale(state: InternalDeviceState, domain: ConfigDomain): void {
    state.domainVersions.set(domain, (state.domainVersions.get(domain) ?? 0) + 1);
    const slot = this.slots.get(`${state.deviceId}::${domain}`);
    if (slot?.inFlight) {
      slot.invalidatedInFlight = true;
    }
    state.staleDomains.add(domain);
    if (
      domain === 'agents' ||
      domain === 'providers' ||
      domain === 'favorites' ||
      domain === 'plugins'
    ) {
      state.primaryLoaded = false;
    }
  }

  private markAllDomainsStale(state: InternalDeviceState): void {
    this.markStale(state, 'agents');
    this.markStale(state, 'providers');
    this.markStale(state, 'favorites');
    this.markStale(state, 'plugins');
    this.markStale(state, 'workdirs');
    this.markStale(state, 'projectAliases');
    this.markStale(state, 'projectOrder');
    this.markStale(state, 'remoteCatalogs');
  }

  /**
   * Synchronizes cached device config with live Device Link presence transitions:
   * - Offline: marks the offline device stale without sending reads, and immediately refreshes
   *   any actively viewed task runner that referenced it so offline models do not stay selectable.
   * - Reconnected: invalidates potentially missed pushes and performs a single coalesced refresh
   *   when an active UI consumer is open for the device or a runner referencing it.
   */
  handleDevicePresence(
    deviceId: string,
    connectable: boolean,
    becameConnectable: boolean,
  ): void {
    const state = this.devices.get(deviceId);
    if (!connectable) {
      this.cancelPluginFollowUp(deviceId);
      this.cancelRemotePluginFollowUpsFor(deviceId);
      this.cancelRemotePluginPushCoalesceFor(deviceId);
      if (state?.tracked) {
        state.linkEpoch += 1;
        state.pendingControlledPluginAllGen = 0;
        state.pendingControlledPluginSources.clear();
        this.markAllDomainsStale(state);
      }
      for (const other of this.devices.values()) {
        if (
          other.tracked &&
          other.deviceId !== deviceId &&
          other.referencedRemoteDeviceIds.has(deviceId)
        ) {
          if (this.isDeviceActive(other.deviceId)) {
            void this.refreshRemoteCatalogs(other.deviceId, { mode: 'trailing' });
          } else {
            this.markStale(other, 'remoteCatalogs');
          }
        }
      }
      return;
    }

    if (becameConnectable) {
      if (state?.tracked) {
        state.linkEpoch += 1;
        this.markAllDomainsStale(state);
        if (this.isDeviceActive(deviceId)) {
          void this.loadPrimaryMeta(deviceId, { onlyStale: true, mode: 'trailing' }).catch(() => undefined);
          void this.refreshRemoteCatalogs(deviceId, { mode: 'trailing' }).catch(() => undefined);
        }
      }
      for (const other of this.devices.values()) {
        if (
          other.tracked &&
          other.deviceId !== deviceId &&
          !other.remoteCatalogsUnsupported
        ) {
          // A sibling that was offline during the previous discovery won't be in
          // `referencedRemoteDeviceIds` yet, so invalidate all remote-capable task runners.
          if (this.isDeviceActive(other.deviceId)) {
            void this.refreshRemoteCatalogs(other.deviceId, { mode: 'trailing' }).catch(() => undefined);
          } else {
            this.markStale(other, 'remoteCatalogs');
          }
        }
      }
    }
  }

  /**
   * Marks a device's cached domains stale when its Device Link closes and bumps its
   * link epoch so any in-flight reads from the previous link cannot clear invalidation.
   */
  handleLinkClosed(deviceId: string): void {
    if (!deviceId) return;
    this.cancelPluginFollowUp(deviceId);
    this.cancelRemotePluginFollowUpsFor(deviceId);
    this.cancelRemotePluginPushCoalesceFor(deviceId);
    const state = this.devices.get(deviceId);
    if (state?.tracked) {
      state.linkEpoch += 1;
      state.pendingControlledPluginAllGen = 0;
      state.pendingControlledPluginSources.clear();
      this.markAllDomainsStale(state);
    }
  }

  private isEligibleRemoteSource(state: InternalDeviceState, sourceDeviceId: string): boolean {
    if (state.remoteCatalogsUnsupported) return false;
    if (state.referencedRemoteDeviceIds.has(sourceDeviceId)) return true;
    if (state.eligibleRemoteDevices.has(sourceDeviceId)) return true;
    return !state.locationsKnown;
  }

  private invalidateRemoteProviderConsumers(sourceDeviceId: string): void {
    for (const other of this.devices.values()) {
      if (
        other.tracked &&
        other.deviceId !== sourceDeviceId &&
        this.isEligibleRemoteSource(other, sourceDeviceId)
      ) {
        if (this.isDeviceActive(other.deviceId)) {
          void this.refreshRemoteCatalogs(other.deviceId, { mode: 'trailing' });
        } else {
          this.markStale(other, 'remoteCatalogs');
        }
      }
    }
  }

  private invalidateRemotePluginConsumers(
    sourceDeviceId: string,
    opts: { followUp: 'always' | 'if-changed' | 'none' },
  ): void {
    for (const other of this.devices.values()) {
      if (
        other.tracked &&
        other.deviceId !== sourceDeviceId &&
        this.isEligibleRemoteSource(other, sourceDeviceId)
      ) {
        if (this.isDeviceActive(other.deviceId)) {
          if (other.referencedRemoteDeviceIds.has(sourceDeviceId) || other.eligibleRemoteDevices.has(sourceDeviceId)) {
            if (opts.followUp === 'none') {
              this.scheduleCoalescedRemoteSourcePluginRefresh(other.deviceId, sourceDeviceId);
            } else {
              void this.refreshRemoteSourcePlugins(other.deviceId, sourceDeviceId, {
                followUpIfChanged: opts.followUp === 'if-changed',
              });
            }
          } else {
            void this.refreshRemoteCatalogs(other.deviceId, { mode: 'trailing' });
          }
          if (opts.followUp === 'always') {
            this.scheduleRemotePluginFollowUpRefresh(other.deviceId, sourceDeviceId);
          }
        } else {
          this.markStale(other, 'remoteCatalogs');
          if (opts.followUp === 'always') {
            other.remotePluginFollowUpPendingUntil.set(
              sourceDeviceId,
              Date.now() + PLUGIN_FOLLOW_UP_DEFER_WINDOW_MS,
            );
          }
        }
      }
    }
  }

  /**
   * Routes real-time account-level pushes carried over the persistent `sessions` topic
   * directly into the matching `(deviceId, domain)` slice without fanning out redundant RPCs.
   * Devices with no active visible consumer only mark affected domains stale and refresh on reopen.
   */
  handleRemotePush(sourceDeviceId: string, channel: string, payload: unknown): void {
    const state = this.devices.get(sourceDeviceId);
    const isTrackedSource = Boolean(state?.tracked);
    const isActiveSource = isTrackedSource && this.isDeviceActive(sourceDeviceId);

    if (channel === 'maker:agents:changed') {
      if (isActiveSource) void this.refreshAgents(sourceDeviceId, 'trailing');
      else if (isTrackedSource && state) this.markStale(state, 'agents');
      return;
    }

    // Structural provider-group changes also arrive as `maker:provider:changed` on links
    // without `orca-catalog-invalidations-v1`; accept `provider-group:changed` directly too.
    if (channel === 'maker:provider:changed' || channel === PROVIDER_GROUP_CHANGED_CHANNEL) {
      if (isActiveSource) void this.refreshProviders(sourceDeviceId, 'trailing');
      else if (isTrackedSource && state) this.markStale(state, 'providers');
      this.invalidateRemoteProviderConsumers(sourceDeviceId);
      return;
    }

    if (channel === PLUGIN_ENGINES_CHANGED_CHANNEL) {
      if (isActiveSource) {
        void this.refreshPlugins(sourceDeviceId, 'trailing');
      } else if (isTrackedSource && state) {
        this.markStale(state, 'plugins');
      }
      this.invalidateRemotePluginConsumers(sourceDeviceId, { followUp: 'none' });
      return;
    }

    if (channel === CONTROLLED_PLUGIN_ENGINES_CHANGED_CHANNEL) {
      if (isTrackedSource && state && !state.remoteCatalogsUnsupported) {
        const relayedSourceId =
          payload &&
          typeof payload === 'object' &&
          typeof (payload as { sourceDeviceId?: unknown }).sourceDeviceId === 'string' &&
          (payload as { sourceDeviceId: string }).sourceDeviceId.trim().length > 0
            ? (payload as { sourceDeviceId: string }).sourceDeviceId.trim()
            : undefined;
        if (state.remoteLoading) {
          // Discovery is already in flight and may have read pre-change sibling plugins before
          // publishing locations; record required invalidation generation so only reads started
          // at or after this push can satisfy it.
          if (relayedSourceId) {
            const nextGen = this.bumpRemoteSourcePluginInvalidationGen(state, relayedSourceId);
            state.pendingControlledPluginSources.set(relayedSourceId, nextGen);
          } else {
            state.pendingControlledPluginAllGen = this.bumpRemoteHostPluginInvalidationGen(state);
          }
          return;
        }
        if (relayedSourceId) {
          this.bumpRemoteSourcePluginInvalidationGen(state, relayedSourceId);
        } else {
          this.bumpRemoteHostPluginInvalidationGen(state);
        }
        if (!state.locationsKnown) {
          if (isActiveSource) void this.refreshRemoteCatalogs(sourceDeviceId, { mode: 'trailing' });
          else this.markStale(state, 'remoteCatalogs');
          return;
        }
        const routedSiblings = new Set<string>(state.eligibleRemoteDevices.keys());
        for (const entry of state.meta.remoteCatalogs ?? []) {
          if (!entry.isShare) routedSiblings.add(entry.deviceId);
        }
        if (relayedSourceId) {
          if (relayedSourceId === sourceDeviceId) return;
          if (!routedSiblings.has(relayedSourceId)) {
            if (isActiveSource) void this.refreshRemoteCatalogs(sourceDeviceId, { mode: 'trailing' });
            else this.markStale(state, 'remoteCatalogs');
            return;
          }
          if (isActiveSource) {
            this.scheduleCoalescedRemoteSourcePluginRefresh(sourceDeviceId, relayedSourceId);
          } else {
            this.markRemoteSourcePluginStale(state, relayedSourceId);
          }
          return;
        }
        if (isActiveSource) {
          for (const siblingId of routedSiblings) {
            if (siblingId !== sourceDeviceId) {
              this.scheduleCoalescedRemoteSourcePluginRefresh(sourceDeviceId, siblingId);
            }
          }
        } else {
          for (const siblingId of routedSiblings) {
            if (siblingId !== sourceDeviceId) this.markRemoteSourcePluginStale(state, siblingId);
          }
        }
      }
      return;
    }

    if (channel === MODEL_FAVORITES_CHANGED) {
      if (isActiveSource) void this.refreshFavorites(sourceDeviceId, 'trailing');
      else if (isTrackedSource && state) this.markStale(state, 'favorites');
      return;
    }

    if (channel === 'maker:model-catalog:changed') {
      if (isActiveSource) void this.refreshRemoteCatalogs(sourceDeviceId, { mode: 'trailing' });
      else if (isTrackedSource && state) this.markStale(state, 'remoteCatalogs');
      return;
    }

    if (channel === REMOTE_RESOURCE_CHANGED_CHANNEL) {
      const collectionId =
        payload && typeof payload === 'object'
          ? (payload as { collectionId?: unknown }).collectionId
          : undefined;
      if (collectionId === 'plugins') {
        // Generic `plugins` resource pushes also fire for unread badge updates, so only
        // arm the delayed follow-up re-read when the immediate read observes an actual engine change.
        if (isActiveSource) {
          void this.refreshPlugins(sourceDeviceId, 'trailing', { followUpIfChanged: true });
        } else if (isTrackedSource && state) {
          this.markStale(state, 'plugins');
        }
        this.invalidateRemotePluginConsumers(sourceDeviceId, { followUp: 'if-changed' });
      }
      return;
    }

    if (channel === 'subscription-accounts:changed') {
      const obj =
        payload && typeof payload === 'object' && !Array.isArray(payload)
          ? (payload as Record<string, unknown>)
          : null;
      const change = typeof obj?.change === 'string' ? obj.change : undefined;
      // Ignore high-frequency quota/load updates; only account add/remove/sign-in changes availability.
      if (change === 'usage' || change === 'load') return;
      const providerId = typeof obj?.providerId === 'string' ? obj.providerId : '';
      const affectsPlugins = !providerId || isPluginEngineProviderId(providerId);
      const affectsProviders = !providerId || !isPluginEngineProviderId(providerId);
      if (affectsPlugins) {
        if (isActiveSource) {
          void this.refreshPlugins(sourceDeviceId, 'trailing');
          this.schedulePluginFollowUpRefresh(sourceDeviceId);
        } else if (isTrackedSource && state) {
          this.markStale(state, 'plugins');
          state.pluginFollowUpPendingUntil = Math.max(
            state.pluginFollowUpPendingUntil,
            Date.now() + PLUGIN_FOLLOW_UP_DEFER_WINDOW_MS,
          );
        }
        this.invalidateRemotePluginConsumers(sourceDeviceId, { followUp: 'always' });
      }
      if (affectsProviders) {
        if (isActiveSource) void this.refreshProviders(sourceDeviceId, 'trailing');
        else if (isTrackedSource && state) this.markStale(state, 'providers');
        this.invalidateRemoteProviderConsumers(sourceDeviceId);
      }
      return;
    }

    if (channel === 'maker:new-maker-draft:changed') {
      const draft = parseNewMakerDraft(payload);
      if (isTrackedSource && state && draft) {
        const startGen = this.deps.getScopeGeneration();
        state.meta = { ...state.meta, newMakerDraft: draft };
        this.persistIfValid(state, startGen);
        this.emit(sourceDeviceId, ['newMakerDraft']);
      }
      return;
    }

    if (channel === 'sidebar-settings:project-order-changed') {
      const order = parseProjectOrder(payload);
      if (isTrackedSource && state && order) {
        const startGen = this.deps.getScopeGeneration();
        this.markStale(state, 'projectOrder');
        state.meta = { ...state.meta, projectOrder: order };
        this.persistIfValid(state, startGen);
        this.emit(sourceDeviceId, ['projectOrder']);
      }
      return;
    }

    if (
      channel === 'local-db:project-aliases:changed' ||
      channel === 'sidebar-settings:project-aliases-changed'
    ) {
      if (isTrackedSource && state) {
        this.markStale(state, 'projectAliases');
      }
      if (isActiveSource) {
        void this.refreshProjectAliases(sourceDeviceId, 'trailing').catch(() => undefined);
      }
      return;
    }

    if (
      channel === 'local-db:sessions:created' ||
      channel === 'local-db:recent-workdirs:changed'
    ) {
      if (isActiveSource) {
        void this.refreshWorkdirs(sourceDeviceId, 'trailing').catch(() => undefined);
      } else if (isTrackedSource && state) {
        this.markStale(state, 'workdirs');
      }
    }
  }
}
