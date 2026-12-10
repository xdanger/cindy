import type {
  NaraModelFavorite,
  NaraProjectOrderSnapshot,
  RunnerDevice,
  RunnerMetaResponse,
  RunnerRemoteCatalogsResult,
} from '../../types';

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

export interface CoalescedSlot<T> {
  inFlight: Promise<T> | null;
  dirty: boolean;
  invalidatedInFlight: boolean;
}

export interface ControlledLocationEntry {
  agentDeviceId: string;
  name: string;
}

export type RemoteCatalogReadResult<T> =
  | { status: 'ok'; data: T }
  | { status: 'unsupported' }
  | { status: 'transient' };

export type RemoteCatalogRefreshFn = (
  deviceId: string,
  opts?: { mode?: 'join' | 'trailing' },
) => Promise<RunnerRemoteCatalogsResult>;

export interface RemoteRefreshCallbacks {
  refreshRemoteSourcePlugins: (
    taskDeviceId: string,
    sourceDeviceId: string,
    opts?: { followUpIfChanged?: boolean },
  ) => Promise<void>;
  refreshRemoteCatalogs: RemoteCatalogRefreshFn;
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
  isDeviceVisible?: (deviceId: string) => boolean;
}

export interface DeviceConfigSnapshot {
  deviceId: string;
  meta: RunnerMetaResponse;
  primaryLoaded: boolean;
  coreReady: boolean;
  primaryLoading: boolean;
  workdirsLoading: boolean;
  remoteLoading: boolean;
  remoteCatalogsFresh: boolean;
  hasStalePrimary: boolean;
  hasStaleWorkdirs: boolean;
  hasStaleProjectAliases: boolean;
}

export interface InternalDeviceState {
  deviceId: string;
  meta: RunnerMetaResponse;
  primaryLoaded: boolean;
  primaryLoading: boolean;
  workdirsLoading: boolean;
  remoteLoading: boolean;
  tracked: boolean;
  referencedRemoteDeviceIds: Set<string>;
  eligibleRemoteDevices: Map<string, string>;
  locationsKnown: boolean;
  linkEpoch: number;
  domainVersions: Map<ConfigDomain, number>;
  pluginFollowUpPendingUntil: number;
  pluginFollowUpIfChanged: boolean;
  remotePluginFollowUpPendingUntil: Map<string, number>;
  remotePluginFollowUpIfChanged: Set<string>;
  remoteSourcePluginSeq: Map<string, number>;
  staleRemotePluginSources: Set<string>;
  remoteSourcePluginStaleVersion: Map<string, number>;
  remotePluginHostInvalidationGen: number;
  remoteSourcePluginInvalidationGen: Map<string, number>;
  remoteSourcePluginInFlightGen: Map<string, number>;
  remoteSourcePluginCoveredGen: Map<string, number>;
  pendingControlledPluginAllGen: number;
  pendingControlledPluginSources: Map<string, number>;
  staleDomains: Set<ConfigDomain>;
  localFavorites: NaraModelFavorite[];
  workdirsConfirmed: boolean;
  projectAliasesConfirmed: boolean;
  agentsConfirmed: boolean;
  providersConfirmed: boolean;
  favoritesConfirmed: boolean;
  pluginEnginesConfirmed: boolean;
  remoteCatalogsConfirmed: boolean;
  remoteCatalogsIncomplete: boolean;
  remoteCatalogsUnsupported: boolean;
  pluginsFetchedAt: number;
  projectAliasesFetchedAt: number;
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

export interface DeviceConfigContext {
  readonly deps: DeviceConfigStoreDeps;
  readonly devices: Map<string, InternalDeviceState>;
  readonly slots: Map<string, CoalescedSlot<unknown>>;
  readonly listeners: Set<(deviceId: string, domains: readonly ConfigDomain[]) => void>;
  readonly activeConsumers: Map<string, number>;
  readonly pluginFollowUpTimers: Map<string, ReturnType<typeof setTimeout>>;
  readonly remotePluginFollowUpTimers: Map<string, ReturnType<typeof setTimeout>>;
  readonly remotePluginPushCoalesceTimers: Map<string, ReturnType<typeof setTimeout>>;
  readonly discoverySiblingPluginReads: Map<string, Promise<unknown>>;
  readonly remotePluginConcurrencyActive: Map<string, number>;
  readonly remotePluginConcurrencyQueue: Map<string, Array<() => void>>;
  readonly lastPluginHarnessRefreshAt: Map<string, number>;
}

export const PLUGIN_ENGINES_CHANGED_CHANNEL = 'maker:plugin-engines:changed';
export const CONTROLLED_PLUGIN_ENGINES_CHANGED_CHANNEL = 'maker:controlled-plugin-engines:changed';
export const PROVIDER_GROUP_CHANGED_CHANNEL = 'provider-group:changed';
export const PLUGINS_FRESH_TTL_MS = 10 * 1000;
export const PLUGIN_REFRESH_REREAD_DELAY_MS = 2500;
export const PLUGIN_FOLLOW_UP_DEFER_WINDOW_MS = 30 * 1000;
export const PLUGIN_ENGINE_REFRESH_COOLDOWN_MS = 60 * 1000;
export const REMOTE_PLUGIN_PUSH_COALESCE_MS = 100;
export const PROJECT_ALIASES_FRESH_TTL_MS = 2 * 60 * 1000;
export const PROJECT_ORDER_FRESH_TTL_MS = 30 * 1000;
export const REMOTE_CATALOG_CONCURRENCY = 4;
