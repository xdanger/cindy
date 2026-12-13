import type {
  RemoteCollectionListRequest,
  RemoteCollectionListResponse,
  RemoteResource,
  RemoteResourceBlock,
  RemoteResourceGetRequest,
  RemoteResourceRef,
  RemoteText,
} from '@cindy/device-link';
import {
  cardPrLinkKey,
  parsePushedPrStatusResult,
  prStatusContentDigest,
  prStatusKey,
  qualifiedCardPrKey,
  type PrStatusResult,
} from '@cindy/maker-shared';
import {
  readLatestAuthoritativeDevicePrStatus,
  subscribeAllDevicePrStatusChanges,
  syncGhostCardPrStatuses,
  threadPrCache,
} from '../threadPrStatusCache';
import {
  PLUGIN_CARD_PENDING_PRIMITIVE,
  isGhostCardPendingLocking,
  parseGhostCardPendingView,
} from '@cindy/maker-shared/ghost-card-action';
import {
  PLUGIN_CARD_REMOTE_SESSION_LINKS_PRIMITIVE,
  parseMailCard,
} from '@cindy/maker-shared/ghost-card-form';
import type { NaraRuntimeEvent } from '../net/runtimeContract';

export const PLUGIN_RESULT_CARD_PRIMITIVES = [
  'plugin-card-actions',
  'plugin-card-forms',
  'plugin-card-rich',
  'plugin-card-session-links',
  PLUGIN_CARD_REMOTE_SESSION_LINKS_PRIMITIVE,
  'plugin-card-structured',
  PLUGIN_CARD_PENDING_PRIMITIVE,
] as const;

export const MAX_MAIL_REPLACEMENT_HOPS = 32;

const storeResetListeners = new Set<() => void>();
const cardUnavailableListeners = new Set<
  (deviceId: string, sessionId: string, callId: string) => void
>();

export function registerGhostCardStoreResetListener(listener: () => void): () => void {
  storeResetListeners.add(listener);
  return () => {
    storeResetListeners.delete(listener);
  };
}

export function registerGhostCardUnavailableListener(
  listener: (deviceId: string, sessionId: string, callId: string) => void,
): () => void {
  cardUnavailableListeners.add(listener);
  return () => {
    cardUnavailableListeners.delete(listener);
  };
}

function notifyCardUnavailable(deviceId: string, sessionId: string, callId: string): void {
  for (const listener of [...cardUnavailableListeners]) {
    listener(deviceId, sessionId, callId);
  }
}

export const PLUGIN_RESOURCE_PR_REFRESH_MS = 60_000;
export const PLUGIN_RESOURCE_PR_STATUS_RELOAD_DEBOUNCE_MS = 200;
export const PLUGIN_PENDING_RECONCILE_MS = 15_000;
export const MAX_PENDING_RECONCILE_ATTEMPTS = 24;
export const GHOST_RESOURCE_RETRY_DELAYS_MS = [2_000, 6_000, 15_000, 45_000] as const;
export const MAX_REMOTE_ICON_DATA_URL_CHARS = 128 * 1024;
export const MAX_SPAWN_CARDS = 5000;
export const MAX_SPAWN_PAGES = 25;
export const MAX_GHOST_CACHE_ENTRIES = 240;
export const MAX_CONCURRENT_READS_PER_DEVICE = 4;

const DATA_IMAGE_BASE64_RE = /^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/;
const UNAVAILABLE_ERROR_RE =
  /NOT_FOUND|CHANNEL_NOT_ALLOWED|UNSUPPORTED_CAPABILITY|not registered|No handler|Unknown collection|Resource not found/i;

export type GhostResourceCollection = 'plugin-results' | 'plugin-identities';
export type GhostResourceKind = 'card' | 'plugin';

export interface GhostResourceKeyParts {
  accountScope: string;
  deviceId: string;
  sessionId: string;
  resourceId: string;
  collectionId: GhostResourceCollection;
  kind: GhostResourceKind;
  followMailReplacement?: boolean;
}

export interface GhostResourceSnapshot {
  status: 'idle' | 'loading' | 'ready' | 'unavailable' | 'error';
  resource?: RemoteResource;
  blocks?: readonly RemoteResourceBlock[];
  title?: string;
  revision?: string;
  resolvedCallId?: string;
  updatedAt: number;
  stale: boolean;
  invalidationEpoch: number;
  refreshFailed: boolean;
  hidden: boolean;
  superseded: boolean;
  unavailable: boolean;
  replacementPending?: boolean;
  nextRetryAt: number | null;
}

export interface GhostSpawnSnapshot {
  status: 'idle' | 'loading' | 'ready' | 'unavailable' | 'error';
  ids: readonly string[];
  updatedAt: number;
  stale: boolean;
  invalidationEpoch: number;
  refreshFailed: boolean;
  unavailable: boolean;
  nextRetryAt: number | null;
}

export interface GhostCardPrStatusBridge {
  syncCardPrStatuses: (
    deviceId: string,
    sessionId: string,
    blocks: readonly RemoteResourceBlock[] | undefined,
    skipPrKeys?: ReadonlySet<string>,
  ) => void;
  readLatestDevicePrStatus: (deviceId: string, prKey: string) => PrStatusResult | undefined;
  subscribeAllDevicePrStatusChanges: (
    listener: (deviceId: string, status: PrStatusResult) => void,
  ) => () => void;
  getScopeToken?: () => { isCurrent(): boolean };
}

export interface GhostCardTransport {
  remoteResourceGet: (
    deviceId: string,
    request: RemoteResourceGetRequest,
  ) => Promise<RemoteResource | null>;
  remoteResourceList: (
    deviceId: string,
    request: RemoteCollectionListRequest,
  ) => Promise<RemoteCollectionListResponse | null>;
  subscribeEvents: (listener: (event: NaraRuntimeEvent) => void) => () => void;
  prStatus?: GhostCardPrStatusBridge;
}

interface InternalResourceEntry {
  accountScope: string;
  deviceId: string;
  collectionId: GhostResourceCollection;
  kind: GhostResourceKind;
  sessionId: string;
  resourceId: string;
  resolvedResourceId?: string;
  resolvedMailIdentity?: { pluginId: string; accountId: string; draftId: string };
  pendingResolvedResourceId?: string;
  followMailReplacement: boolean;
  snapshot: GhostResourceSnapshot;
  invalidationVersion: number;
  readSeq: number;
  inflight?: Promise<void>;
  dirtyWhileInflight: boolean;
  consecutiveErrors: number;
  lastLocale?: string;
  activeInFlightPrPushes?: Map<string, PrStatusResult>;
  lastPrStatusReloadDigest: Map<string, string>;
  prReloadTimer?: ReturnType<typeof setTimeout>;
}

interface InternalSpawnEntry {
  deviceId: string;
  sessionId: string;
  rootCallId: string;
  snapshot: GhostSpawnSnapshot;
  invalidationVersion: number;
  readSeq: number;
  inflight?: Promise<void>;
  dirtyWhileInflight: boolean;
  consecutiveErrors: number;
}

export const IDLE_RESOURCE_SNAPSHOT: GhostResourceSnapshot = Object.freeze({
  status: 'idle',
  updatedAt: 0,
  stale: false,
  invalidationEpoch: 0,
  refreshFailed: false,
  hidden: false,
  superseded: false,
  unavailable: false,
  nextRetryAt: null,
});

export const IDLE_SPAWN_SNAPSHOT: GhostSpawnSnapshot = Object.freeze({
  status: 'idle',
  ids: Object.freeze([]),
  updatedAt: 0,
  stale: false,
  invalidationEpoch: 0,
  refreshFailed: false,
  unavailable: false,
  nextRetryAt: null,
});

function readRemoteText(value: RemoteText | undefined): string | undefined {
  if (typeof value === 'string') return value.trim() || undefined;
  if (value && typeof value === 'object' && typeof value.fallback === 'string') {
    return value.fallback.trim() || undefined;
  }
  return undefined;
}

export function buildGhostResourceCacheKey(parts: GhostResourceKeyParts): string {
  const tuple = [
    parts.accountScope,
    parts.deviceId,
    parts.collectionId,
    parts.kind,
    parts.sessionId,
    parts.resourceId,
  ];
  if (parts.followMailReplacement) tuple.push('follow-mail');
  return JSON.stringify(tuple);
}

function extractMailReplacementIdentity(blocks: readonly RemoteResourceBlock[] | undefined) {
  const block = blocks?.find((entry) => entry.primitive === 'plugin-card-actions');
  if (!block || !block.data || typeof block.data !== 'object') return undefined;
  const data = block.data as { pluginId?: unknown; mail?: unknown };
  const mail = parseMailCard(data.mail);
  if (!mail || typeof data.pluginId !== 'string' || !data.pluginId) return undefined;
  return { pluginId: data.pluginId, mail };
}

export function buildGhostSpawnCacheKey(parts: {
  accountScope: string;
  deviceId: string;
  sessionId: string;
  rootCallId: string;
}): string {
  return JSON.stringify([parts.accountScope, parts.deviceId, parts.sessionId, parts.rootCallId]);
}

interface GhostResourceReadErrorMeta {
  unavailableCallId?: string;
  supersededCallIds?: string[];
  retiredResolvedId?: string;
  clearCachedResolved?: boolean;
}

class GhostResourceReadError extends Error {
  readonly causeError: unknown;
  readonly meta: GhostResourceReadErrorMeta;

  constructor(causeError: unknown, meta: GhostResourceReadErrorMeta) {
    super(causeError instanceof Error ? causeError.message : String(causeError));
    this.causeError = causeError;
    this.meta = meta;
  }
}

export function isGhostResourceUnavailableError(error: unknown): boolean {
  if (error instanceof GhostResourceReadError) {
    return isGhostResourceUnavailableError(error.causeError);
  }
  if (!error) return false;
  if (typeof error === 'object') {
    const code = (error as { code?: unknown }).code;
    if (
      code === 'NOT_FOUND' ||
      code === 'CHANNEL_NOT_ALLOWED' ||
      code === 'UNSUPPORTED_CAPABILITY'
    ) {
      return true;
    }
    const status = (error as { status?: unknown }).status;
    if (status === 404) return true;
  }
  const message = error instanceof Error ? error.message : String(error);
  return UNAVAILABLE_ERROR_RE.test(message);
}

export function isSupersededCardBlocks(blocks: readonly RemoteResourceBlock[] | undefined): boolean {
  if (!blocks || blocks.length === 0) return false;
  return blocks.some((block) => {
    if (block.primitive !== 'plugin-card-actions') return false;
    const data = block.data as { supersededBy?: unknown; mail?: unknown } | undefined;
    return (
      (typeof data?.supersededBy === 'string' && data.supersededBy.length > 0) ||
      Boolean(parseMailCard(data?.mail)?.supersededBy)
    );
  });
}

function isSupersededMailCardBlocks(blocks: readonly RemoteResourceBlock[] | undefined): boolean {
  if (!blocks || blocks.length === 0) return false;
  return blocks.some((block) => {
    if (block.primitive !== 'plugin-card-actions') return false;
    const data = block.data as { mail?: unknown } | undefined;
    return Boolean(parseMailCard(data?.mail)?.supersededBy);
  });
}

export function hasLivePrStatus(blocks: readonly RemoteResourceBlock[] | undefined): boolean {
  if (!blocks || blocks.length === 0) return false;
  return blocks.some((block) => {
    if (block.primitive !== 'plugin-card-actions') return false;
    const data = block.data as
      | { prStatus?: unknown; items?: unknown; supersededBy?: unknown }
      | undefined;
    if (typeof data?.supersededBy === 'string' && data.supersededBy.length > 0) return false;
    return (
      (Array.isArray(data?.prStatus) && data.prStatus.length > 0) ||
      (Array.isArray(data?.items) &&
        data.items.some(
          (item) =>
            Boolean(item) &&
            typeof item === 'object' &&
            ('prState' in item ||
              (typeof (item as { url?: unknown }).url === 'string' &&
                Boolean(cardPrLinkKey((item as { url: string }).url)))),
        ))
    );
  });
}

export function cardNeedsReloadForPrStatus(
  blocks: readonly RemoteResourceBlock[] | undefined,
  incoming: PrStatusResult,
  options?: { ignoreObservedAt?: boolean },
): boolean {
  if (!blocks || blocks.length === 0) return false;
  const targetKey = prStatusKey(incoming);
  const incomingState = incoming.ok ? incoming.status : null;
  const incomingDigest = prStatusContentDigest(incoming);
  for (const block of blocks) {
    if (block.primitive !== 'plugin-card-actions' || !block.data || typeof block.data !== 'object') {
      continue;
    }
    const data = block.data as { prStatus?: unknown; items?: unknown; supersededBy?: unknown };
    if (typeof data.supersededBy === 'string' && data.supersededBy.length > 0) continue;
    let staleForTarget = false;
    if (Array.isArray(data.prStatus)) {
      for (const slot of data.prStatus) {
        if (!slot || typeof slot !== 'object') continue;
        const record = slot as { key?: unknown; status?: unknown };
        if (typeof record.key !== 'string') continue;
        if (qualifiedCardPrKey(record.key) !== targetKey) continue;
        if (!record.status) {
          if (incoming.ok) return true;
          continue;
        }
        const current = parsePushedPrStatusResult(record.status);
        if (!current) return true;
        if (
          incoming.ok &&
          incoming.status === 'merged' &&
          (!current.ok || current.status !== 'merged')
        ) {
          return true;
        }
        if (
          !options?.ignoreObservedAt &&
          current.ok &&
          incoming.ok &&
          typeof current.observedAt === 'number' &&
          typeof incoming.observedAt === 'number' &&
          incoming.observedAt < current.observedAt
        ) {
          staleForTarget = true;
          continue;
        }
        if (prStatusContentDigest(current) !== incomingDigest) return true;
      }
    }
    if (!staleForTarget && Array.isArray(data.items)) {
      for (const item of data.items) {
        if (!item || typeof item !== 'object') continue;
        const record = item as { url?: unknown; prState?: unknown };
        if (typeof record.url !== 'string') continue;
        if (qualifiedCardPrKey(cardPrLinkKey(record.url) ?? null) !== targetKey) continue;
        const currentState = typeof record.prState === 'string' ? record.prState : null;
        if (currentState !== incomingState) return true;
      }
    }
  }
  return false;
}

export function collectOutdatedTrackedPrStatuses(
  deviceId: string,
  blocks: readonly RemoteResourceBlock[] | undefined,
  readLatestStatus: (
    deviceId: string,
    prKey: string,
  ) => PrStatusResult | undefined = readLatestAuthoritativeDevicePrStatus,
): PrStatusResult[] {
  if (!blocks || blocks.length === 0) return [];
  const checked = new Set<string>();
  const outdated: PrStatusResult[] = [];
  const checkKey = (key: string | null): void => {
    if (!key || checked.has(key)) return;
    checked.add(key);
    const tracked = readLatestStatus(deviceId, key);
    if (tracked !== undefined && cardNeedsReloadForPrStatus(blocks, tracked)) {
      outdated.push(tracked);
    }
  };
  for (const block of blocks) {
    if (block.primitive !== 'plugin-card-actions' || !block.data || typeof block.data !== 'object') {
      continue;
    }
    const data = block.data as { prStatus?: unknown; items?: unknown; supersededBy?: unknown };
    if (typeof data.supersededBy === 'string' && data.supersededBy.length > 0) continue;
    if (Array.isArray(data.prStatus)) {
      for (const slot of data.prStatus) {
        if (!slot || typeof slot !== 'object') continue;
        const key = (slot as { key?: unknown }).key;
        if (typeof key === 'string') checkKey(qualifiedCardPrKey(key));
      }
    }
    if (Array.isArray(data.items)) {
      for (const item of data.items) {
        if (!item || typeof item !== 'object') continue;
        const url = (item as { url?: unknown }).url;
        if (typeof url === 'string') checkKey(qualifiedCardPrKey(cardPrLinkKey(url) ?? null));
      }
    }
  }
  return outdated;
}

export function hasLockingPendingAction(
  blocks: readonly RemoteResourceBlock[] | undefined,
): boolean {
  if (!blocks || blocks.length === 0) return false;
  return blocks.some((block) => {
    if (block.primitive !== 'plugin-card-actions') return false;
    const data = block.data as { supersededBy?: unknown } | undefined;
    if (typeof data?.supersededBy === 'string' && data.supersededBy.length > 0) return false;
    return isGhostCardPendingLocking(parseGhostCardPendingView(block.data));
  });
}

export function extractPluginIdentityIcon(
  blocks: readonly RemoteResourceBlock[] | undefined,
): string | undefined {
  if (!blocks) return undefined;
  const iconBlock = blocks.find((block) => block.id === 'icon');
  const url = (iconBlock?.data as { url?: unknown } | undefined)?.url;
  return typeof url === 'string' &&
    url.length <= MAX_REMOTE_ICON_DATA_URL_CHARS &&
    DATA_IMAGE_BASE64_RE.test(url)
    ? url
    : undefined;
}

export function parseSessionCardRefId(rawId: string): [sessionId: string, callId: string] | null {
  try {
    const parsed: unknown = JSON.parse(rawId);
    if (
      Array.isArray(parsed) &&
      parsed.length === 2 &&
      typeof parsed[0] === 'string' &&
      parsed[0].length > 0 &&
      typeof parsed[1] === 'string' &&
      parsed[1].length > 0 &&
      parsed[1].length <= 128
    ) {
      return [parsed[0], parsed[1]];
    }
  } catch {
  }
  return null;
}

export function matchesResourceChangedRefs(
  resourceRefs: readonly RemoteResourceRef[] | undefined,
  sessionId: string,
  targetId: string,
  matchSpawns = false,
): boolean {
  if (!resourceRefs || resourceRefs.length === 0) return true;
  return resourceRefs.some((ref) => {
    if (ref.kind !== 'card' && ref.kind !== 'plugin') return false;
    const pair = parseSessionCardRefId(ref.id);
    if (!pair || pair[0] !== sessionId) return false;
    if (pair[1] === targetId) return true;
    return matchSpawns && pair[1].startsWith(`${targetId}::sp`);
  });
}

export function createGhostCardStore(transport: GhostCardTransport) {
  const resources = new Map<string, InternalResourceEntry>();
  const spawns = new Map<string, InternalSpawnEntry>();
  const resourceListeners = new Map<string, Map<() => void, boolean>>();
  const spawnListeners = new Map<string, Map<() => void, boolean>>();
  const resourceActiveTokens = new Map<string, Map<object, boolean>>();
  const spawnActiveTokens = new Map<string, Map<object, boolean>>();
  const isDocumentVisible = (): boolean =>
    typeof document === 'undefined' || document.visibilityState !== 'hidden';
  const hasActiveResourceConsumer = (key: string): boolean => {
    if (!isDocumentVisible()) return false;
    const tokens = resourceActiveTokens.get(key);
    if (tokens && tokens.size > 0) {
      for (const active of tokens.values()) {
        if (active) return true;
      }
      return false;
    }
    const map = resourceListeners.get(key);
    if (!map) return false;
    for (const active of map.values()) {
      if (active) return true;
    }
    return false;
  };
  const hasActiveSpawnConsumer = (key: string): boolean => {
    if (!isDocumentVisible()) return false;
    const tokens = spawnActiveTokens.get(key);
    if (tokens && tokens.size > 0) {
      for (const active of tokens.values()) {
        if (active) return true;
      }
      return false;
    }
    const map = spawnListeners.get(key);
    if (!map) return false;
    for (const active of map.values()) {
      if (active) return true;
    }
    return false;
  };
  interface DeviceReadWaiter {
    deviceId: string;
    waiterKey: string;
    clearEpoch: number;
    deviceEpoch: number;
    isActive: () => boolean;
    resolve: (granted: boolean) => void;
  }

  const prStatusBridge: GhostCardPrStatusBridge = transport.prStatus ?? {
    syncCardPrStatuses: syncGhostCardPrStatuses,
    readLatestDevicePrStatus: readLatestAuthoritativeDevicePrStatus,
    subscribeAllDevicePrStatusChanges,
    getScopeToken: () => threadPrCache.scope.token(),
  };
  const deviceEpochs = new Map<string, number>();
  const deviceQueues = new Map<string, { active: number; waiting: Set<DeviceReadWaiter> }>();
  const waitersByKey = new Map<string, Set<DeviceReadWaiter>>();
  let clearEpoch = 0;
  let globalSeq = 0;
  let unsubscribeEvents: (() => void) | null = null;
  let unsubscribePrStatus: (() => void) | null = null;
  let activeAccountKey: string | null = null;

  const clearPrReloadTimer = (entry: InternalResourceEntry): void => {
    if (entry.prReloadTimer !== undefined) {
      clearTimeout(entry.prReloadTimer);
      entry.prReloadTimer = undefined;
    }
  };

  const partsOfEntry = (entry: InternalResourceEntry): GhostResourceKeyParts => ({
    accountScope: entry.accountScope,
    deviceId: entry.deviceId,
    sessionId: entry.sessionId,
    resourceId: entry.resourceId,
    collectionId: entry.collectionId,
    kind: entry.kind,
    ...(entry.followMailReplacement ? { followMailReplacement: true } : {}),
  });

  const getDeviceEpoch = (deviceId: string): number => deviceEpochs.get(deviceId) ?? 0;

  const getDeviceQueue = (deviceId: string) => {
    let queue = deviceQueues.get(deviceId);
    if (!queue) {
      queue = { active: 0, waiting: new Set() };
      deviceQueues.set(deviceId, queue);
    }
    return queue;
  };

  const detachWaiter = (waiter: DeviceReadWaiter) => {
    const queue = deviceQueues.get(waiter.deviceId);
    if (queue) {
      queue.waiting.delete(waiter);
    }
    const keySet = waitersByKey.get(waiter.waiterKey);
    if (keySet) {
      keySet.delete(waiter);
      if (keySet.size === 0) waitersByKey.delete(waiter.waiterKey);
    }
  };

  const cleanupDeviceQueue = (deviceId: string) => {
    const queue = deviceQueues.get(deviceId);
    if (queue && queue.active === 0 && queue.waiting.size === 0) {
      deviceQueues.delete(deviceId);
    }
  };

  const cancelWaitersForKey = (waiterKey: string) => {
    const keySet = waitersByKey.get(waiterKey);
    if (!keySet) return;
    for (const waiter of [...keySet]) {
      if (
        waiter.clearEpoch !== clearEpoch ||
        waiter.deviceEpoch !== getDeviceEpoch(waiter.deviceId) ||
        !waiter.isActive()
      ) {
        detachWaiter(waiter);
        cleanupDeviceQueue(waiter.deviceId);
        waiter.resolve(false);
      }
    }
  };

  const releaseDeviceReadSlot = (deviceId: string) => {
    const queue = deviceQueues.get(deviceId);
    if (!queue) return;
    queue.active = Math.max(0, queue.active - 1);
    while (queue.active < MAX_CONCURRENT_READS_PER_DEVICE && queue.waiting.size > 0) {
      const waiter = queue.waiting.values().next().value!;
      detachWaiter(waiter);
      if (
        waiter.clearEpoch !== clearEpoch ||
        waiter.deviceEpoch !== getDeviceEpoch(deviceId) ||
        !waiter.isActive()
      ) {
        waiter.resolve(false);
        continue;
      }
      queue.active += 1;
      waiter.resolve(true);
    }
    cleanupDeviceQueue(deviceId);
  };

  const wakeQueuedReads = (deviceId?: string) => {
    const prune = (id: string, queue: { active: number; waiting: Set<DeviceReadWaiter> }) => {
      for (const waiter of [...queue.waiting]) {
        if (
          waiter.clearEpoch !== clearEpoch ||
          waiter.deviceEpoch !== getDeviceEpoch(id) ||
          !waiter.isActive()
        ) {
          detachWaiter(waiter);
          waiter.resolve(false);
        }
      }
      cleanupDeviceQueue(id);
    };
    if (deviceId) {
      const queue = deviceQueues.get(deviceId);
      if (queue) prune(deviceId, queue);
      return;
    }
    for (const [id, queue] of [...deviceQueues.entries()]) {
      prune(id, queue);
    }
  };

  const runWithReservedSlot = <T>(
    deviceId: string,
    expectedClearEpoch: number,
    expectedDeviceEpoch: number,
    isActive: () => boolean,
    work: () => Promise<T>,
  ): Promise<{ aborted: true } | { aborted: false; value: T }> => {
    if (
      clearEpoch !== expectedClearEpoch ||
      getDeviceEpoch(deviceId) !== expectedDeviceEpoch ||
      !isActive()
    ) {
      releaseDeviceReadSlot(deviceId);
      return Promise.resolve({ aborted: true });
    }
    let promise: Promise<T>;
    try {
      promise = work();
    } catch (error) {
      releaseDeviceReadSlot(deviceId);
      return Promise.reject(error);
    }
    return promise.then(
      (value) => {
        releaseDeviceReadSlot(deviceId);
        return { aborted: false as const, value };
      },
      (error) => {
        releaseDeviceReadSlot(deviceId);
        throw error;
      },
    );
  };

  const withDeviceReadSlot = <T>(
    deviceId: string,
    waiterKey: string,
    expectedClearEpoch: number,
    expectedDeviceEpoch: number,
    isActive: () => boolean,
    work: () => Promise<T>,
  ): Promise<{ aborted: true } | { aborted: false; value: T }> => {
    if (
      clearEpoch !== expectedClearEpoch ||
      getDeviceEpoch(deviceId) !== expectedDeviceEpoch ||
      !isActive()
    ) {
      return Promise.resolve({ aborted: true });
    }
    const queue = getDeviceQueue(deviceId);
    if (queue.active < MAX_CONCURRENT_READS_PER_DEVICE) {
      queue.active += 1;
      return runWithReservedSlot(deviceId, expectedClearEpoch, expectedDeviceEpoch, isActive, work);
    }
    return new Promise<boolean>((resolve) => {
      const waiter: DeviceReadWaiter = {
        deviceId,
        waiterKey,
        clearEpoch: expectedClearEpoch,
        deviceEpoch: expectedDeviceEpoch,
        isActive,
        resolve,
      };
      queue.waiting.add(waiter);
      let keySet = waitersByKey.get(waiterKey);
      if (!keySet) {
        keySet = new Set();
        waitersByKey.set(waiterKey, keySet);
      }
      keySet.add(waiter);
    }).then((granted) =>
      granted
        ? runWithReservedSlot(deviceId, expectedClearEpoch, expectedDeviceEpoch, isActive, work)
        : { aborted: true as const },
    );
  };

  const bumpDeviceEpoch = (deviceId: string): number => {
    const next = getDeviceEpoch(deviceId) + 1;
    deviceEpochs.set(deviceId, next);
    return next;
  };

  const notifyResource = (key: string): void => {
    const map = resourceListeners.get(key);
    if (!map) return;
    for (const listener of [...map.keys()]) {
      try {
        listener();
      } catch {
      }
    }
  };

  const notifySpawn = (key: string): void => {
    const map = spawnListeners.get(key);
    if (!map) return;
    for (const listener of [...map.keys()]) {
      try {
        listener();
      } catch {
      }
    }
  };

  const evictOverflow = (): void => {
    while (resources.size > MAX_GHOST_CACHE_ENTRIES) {
      let evicted = false;
      for (const [key, entry] of resources) {
        if (!resourceListeners.get(key)?.size) {
          clearPrReloadTimer(entry);
          resources.delete(key);
          evicted = true;
          break;
        }
      }
      if (!evicted) break;
    }
    while (spawns.size > MAX_GHOST_CACHE_ENTRIES) {
      let evicted = false;
      for (const [key] of spawns) {
        if (!spawnListeners.get(key)?.size) {
          spawns.delete(key);
          evicted = true;
          break;
        }
      }
      if (!evicted) break;
    }
  };

  const touchResource = (key: string, entry: InternalResourceEntry): void => {
    resources.delete(key);
    resources.set(key, entry);
  };

  const touchSpawn = (key: string, entry: InternalSpawnEntry): void => {
    spawns.delete(key);
    spawns.set(key, entry);
  };

  const markDeviceStale = (deviceId: string, resetUnavailable: boolean): void => {
    bumpDeviceEpoch(deviceId);
    wakeQueuedReads(deviceId);
    for (const [key, entry] of resources) {
      if (entry.deviceId !== deviceId) continue;
      clearPrReloadTimer(entry);
      entry.activeInFlightPrPushes = undefined;
      entry.lastPrStatusReloadDigest.clear();
      entry.inflight = undefined;
      entry.pendingResolvedResourceId = undefined;
      entry.dirtyWhileInflight = false;
      entry.consecutiveErrors = 0;
      entry.invalidationVersion += 1;
      const shouldResetUnavailable = resetUnavailable && entry.snapshot.unavailable;
      const nextStatus =
        entry.snapshot.status === 'loading'
          ? entry.snapshot.blocks?.length
            ? 'ready'
            : 'idle'
          : entry.snapshot.status;
      entry.snapshot = shouldResetUnavailable
        ? { ...IDLE_RESOURCE_SNAPSHOT, stale: true, invalidationEpoch: entry.invalidationVersion }
        : {
            ...entry.snapshot,
            status: nextStatus,
            stale: true,
            invalidationEpoch: entry.invalidationVersion,
            refreshFailed: false,
            nextRetryAt: null,
          };
      notifyResource(key);
    }
    for (const [key, entry] of spawns) {
      if (entry.deviceId !== deviceId) continue;
      entry.inflight = undefined;
      entry.dirtyWhileInflight = false;
      entry.consecutiveErrors = 0;
      entry.invalidationVersion += 1;
      const shouldResetUnavailable = resetUnavailable && entry.snapshot.unavailable;
      const nextStatus =
        entry.snapshot.status === 'loading'
          ? entry.snapshot.ids.length > 0
            ? 'ready'
            : 'idle'
          : entry.snapshot.status;
      entry.snapshot = shouldResetUnavailable
        ? { ...IDLE_SPAWN_SNAPSHOT, stale: true, invalidationEpoch: entry.invalidationVersion }
        : {
            ...entry.snapshot,
            status: nextStatus,
            stale: true,
            invalidationEpoch: entry.invalidationVersion,
            refreshFailed: false,
            nextRetryAt: null,
          };
      notifySpawn(key);
    }
  };

  const handleRemoteResourcesChanged = (
    deviceId: string,
    collectionId: string,
    resourceRefs?: readonly RemoteResourceRef[],
  ): void => {
    const targetCollection =
      collectionId === 'plugins' ? 'plugin-identities' : collectionId;
    if (targetCollection !== 'plugin-results' && targetCollection !== 'plugin-identities') return;
    const effectiveRefs = collectionId === 'plugins' ? undefined : resourceRefs;
    for (const [key, entry] of resources) {
      if (entry.deviceId !== deviceId || entry.collectionId !== targetCollection) continue;
      const matches =
        matchesResourceChangedRefs(effectiveRefs, entry.sessionId, entry.resourceId, false) ||
        Boolean(
          entry.resolvedResourceId &&
            entry.resolvedResourceId !== entry.resourceId &&
            matchesResourceChangedRefs(
              effectiveRefs,
              entry.sessionId,
              entry.resolvedResourceId,
              false,
            ),
        ) ||
        Boolean(
          entry.pendingResolvedResourceId &&
            entry.pendingResolvedResourceId !== entry.resourceId &&
            entry.pendingResolvedResourceId !== entry.resolvedResourceId &&
            matchesResourceChangedRefs(
              effectiveRefs,
              entry.sessionId,
              entry.pendingResolvedResourceId,
              false,
            ),
        );
      if (!matches) continue;
      clearPrReloadTimer(entry);
      entry.lastPrStatusReloadDigest.clear();
      entry.invalidationVersion += 1;
      entry.consecutiveErrors = 0;
      if (entry.inflight) {
        entry.dirtyWhileInflight = true;
      }
      entry.snapshot = {
        ...entry.snapshot,
        stale: true,
        invalidationEpoch: entry.invalidationVersion,
        refreshFailed: false,
        nextRetryAt: null,
        ...(entry.snapshot.unavailable ? { unavailable: false, hidden: false } : {}),
      };
      notifyResource(key);
    }
    if (collectionId === 'plugin-results') {
      for (const [key, entry] of spawns) {
        if (entry.deviceId !== deviceId) continue;
        const matches = matchesResourceChangedRefs(
          resourceRefs,
          entry.sessionId,
          entry.rootCallId,
          true,
        );
        if (!matches) continue;
        entry.invalidationVersion += 1;
        entry.consecutiveErrors = 0;
        if (entry.inflight) {
          entry.dirtyWhileInflight = true;
        }
        entry.snapshot = {
          ...entry.snapshot,
          stale: true,
          invalidationEpoch: entry.invalidationVersion,
          refreshFailed: false,
          nextRetryAt: null,
          ...(entry.snapshot.unavailable ? { unavailable: false } : {}),
        };
        notifySpawn(key);
      }
    }
  };

  const clearAll = (): void => {
    clearEpoch += 1;
    wakeQueuedReads();
    deviceEpochs.clear();
    for (const entry of resources.values()) {
      clearPrReloadTimer(entry);
      entry.activeInFlightPrPushes = undefined;
    }
    const resKeys = [...resources.keys(), ...resourceListeners.keys()];
    const spawnKeys = [...spawns.keys(), ...spawnListeners.keys()];
    resources.clear();
    spawns.clear();
    for (const key of new Set(resKeys)) notifyResource(key);
    for (const key of new Set(spawnKeys)) notifySpawn(key);
    for (const listener of [...storeResetListeners]) listener();
  };

  const schedulePrStatusReload = (
    key: string,
    entry: InternalResourceEntry,
    statuses: readonly PrStatusResult[],
  ): void => {
    let shouldReload = false;
    for (const nextStatus of statuses) {
      const prKey = prStatusKey(nextStatus);
      const digest = prStatusContentDigest(nextStatus);
      if (entry.lastPrStatusReloadDigest.get(prKey) === digest) continue;
      entry.lastPrStatusReloadDigest.set(prKey, digest);
      shouldReload = true;
    }
    if (!shouldReload) return;
    if (!hasActiveResourceConsumer(key)) {
      clearPrReloadTimer(entry);
      entry.invalidationVersion += 1;
      entry.consecutiveErrors = 0;
      if (!entry.snapshot.stale) {
        entry.snapshot = {
          ...entry.snapshot,
          stale: true,
          invalidationEpoch: entry.invalidationVersion,
          refreshFailed: false,
          nextRetryAt: null,
        };
        notifyResource(key);
      }
      return;
    }
    if (entry.prReloadTimer !== undefined) return;
    const expectedClearEpoch = clearEpoch;
    const expectedDeviceEpoch = getDeviceEpoch(entry.deviceId);
    entry.prReloadTimer = setTimeout(() => {
      entry.prReloadTimer = undefined;
      if (
        clearEpoch !== expectedClearEpoch ||
        getDeviceEpoch(entry.deviceId) !== expectedDeviceEpoch
      ) {
        return;
      }
      const current = resources.get(key);
      if (current !== entry) return;
      if (!hasActiveResourceConsumer(key)) {
        current.invalidationVersion += 1;
        current.consecutiveErrors = 0;
        if (!current.snapshot.stale) {
          current.snapshot = {
            ...current.snapshot,
            stale: true,
            invalidationEpoch: current.invalidationVersion,
            refreshFailed: false,
            nextRetryAt: null,
          };
          notifyResource(key);
        }
        return;
      }
      void fetchResource(partsOfEntry(current), {
        force: true,
        coalesceInflight: true,
        locale: current.lastLocale,
      });
    }, PLUGIN_RESOURCE_PR_STATUS_RELOAD_DEBOUNCE_MS);
  };

  const handleDevicePrStatus = (deviceId: string, nextStatus: PrStatusResult): void => {
    const prKey = prStatusKey(nextStatus);
    for (const [key, entry] of resources) {
      if (
        entry.deviceId !== deviceId ||
        entry.collectionId !== 'plugin-results' ||
        entry.kind !== 'card'
      ) {
        continue;
      }
      if (entry.activeInFlightPrPushes) {
        entry.activeInFlightPrPushes.set(prKey, nextStatus);
        continue;
      }
      if (entry.snapshot.superseded) continue;
      if (
        !cardNeedsReloadForPrStatus(entry.snapshot.blocks, nextStatus, { ignoreObservedAt: true })
      ) {
        entry.lastPrStatusReloadDigest.delete(prKey);
        continue;
      }
      schedulePrStatusReload(key, entry, [nextStatus]);
    }
  };

  const ensureEventSubscription = (): void => {
    if (!unsubscribePrStatus) {
      unsubscribePrStatus = prStatusBridge.subscribeAllDevicePrStatusChanges(handleDevicePrStatus);
    }
    if (unsubscribeEvents) return;
    unsubscribeEvents = transport.subscribeEvents((event) => {
      if (event.type === 'auth') {
        const nextKey = event.data.authenticated
          ? `${event.data.region}:${event.data.user?.id ?? ''}`
          : null;
        const hasCrossScopeEntry =
          activeAccountKey === null &&
          nextKey !== null &&
          ([...resources.values()].some(
            (entry) => entry.accountScope !== 'default' && entry.accountScope !== nextKey,
          ) ||
            [...spawns.keys()].some((spawnKey) => {
              try {
                const parsed = JSON.parse(spawnKey) as unknown;
                const scope = Array.isArray(parsed) && typeof parsed[0] === 'string' ? parsed[0] : 'default';
                return scope !== 'default' && scope !== nextKey;
              } catch {
                return false;
              }
            }));
        if (
          !event.data.authenticated ||
          (activeAccountKey !== null && activeAccountKey !== nextKey) ||
          hasCrossScopeEntry
        ) {
          clearAll();
        }
        activeAccountKey = nextKey;
        return;
      }
      if (event.type === 'remote-resources-changed') {
        handleRemoteResourcesChanged(
          event.data.deviceId,
          event.data.collectionId,
          event.data.resourceRefs,
        );
        return;
      }
      if (event.type === 'presence' && event.data && typeof event.data === 'object') {
        const snap = event.data as {
          deviceId?: string;
          online?: boolean;
          remoteControlEnabled?: boolean;
          becameConnectable?: boolean;
        };
        if (snap.deviceId) {
          const connectable = Boolean(snap.online && snap.remoteControlEnabled !== false);
          if (!connectable) {
            markDeviceStale(snap.deviceId, false);
          } else if (snap.becameConnectable) {
            markDeviceStale(snap.deviceId, true);
          }
        }
        return;
      }
      if (event.type === 'link-closed' && event.data && typeof event.data === 'object') {
        const deviceId = (event.data as { deviceId?: unknown }).deviceId;
        if (typeof deviceId === 'string' && deviceId) {
          markDeviceStale(deviceId, false);
        }
        return;
      }
      if (event.type === 'link-accept' && event.data && typeof event.data === 'object') {
        const deviceId = (event.data as { deviceId?: unknown }).deviceId;
        if (typeof deviceId === 'string' && deviceId) {
          markDeviceStale(deviceId, true);
        }
        return;
      }
      if (event.type === 'status' && event.data && typeof event.data === 'object') {
        const nextStatus = (event.data as { status?: string }).status;
        if (nextStatus !== 'online') {
          const affected = new Set<string>(deviceEpochs.keys());
          for (const entry of resources.values()) affected.add(entry.deviceId);
          for (const entry of spawns.values()) affected.add(entry.deviceId);
          for (const deviceId of affected) {
            markDeviceStale(deviceId, false);
          }
        }
      }
    });
  };

  const getResourceSnapshot = (key: string): GhostResourceSnapshot =>
    resources.get(key)?.snapshot ?? IDLE_RESOURCE_SNAPSHOT;

  const getSpawnSnapshot = (key: string): GhostSpawnSnapshot =>
    spawns.get(key)?.snapshot ?? IDLE_SPAWN_SNAPSHOT;

  const setResourceConsumerActive = (
    key: string,
    token: object,
    active: boolean | null,
  ): void => {
    let tokens = resourceActiveTokens.get(key);
    if (active === null) {
      if (!tokens) return;
      tokens.delete(token);
      if (tokens.size === 0) resourceActiveTokens.delete(key);
    } else {
      if (!tokens) {
        tokens = new Map();
        resourceActiveTokens.set(key, tokens);
      }
      tokens.set(token, active);
    }
    if (!hasActiveResourceConsumer(key)) {
      cancelWaitersForKey(`r:${key}`);
      const entry = resources.get(key);
      if (entry && entry.prReloadTimer !== undefined) {
        clearPrReloadTimer(entry);
        entry.invalidationVersion += 1;
        if (!entry.snapshot.stale) {
          entry.snapshot = {
            ...entry.snapshot,
            stale: true,
            invalidationEpoch: entry.invalidationVersion,
          };
          notifyResource(key);
        }
      }
    }
  };

  const setSpawnConsumerActive = (
    key: string,
    token: object,
    active: boolean | null,
  ): void => {
    let tokens = spawnActiveTokens.get(key);
    if (active === null) {
      if (!tokens) return;
      tokens.delete(token);
      if (tokens.size === 0) spawnActiveTokens.delete(key);
    } else {
      if (!tokens) {
        tokens = new Map();
        spawnActiveTokens.set(key, tokens);
      }
      tokens.set(token, active);
    }
    if (!hasActiveSpawnConsumer(key)) {
      cancelWaitersForKey(`s:${key}`);
    }
  };

  const subscribeResource = (
    key: string,
    listener: () => void,
    opts?: { active?: boolean },
  ): (() => void) => {
    ensureEventSubscription();
    let map = resourceListeners.get(key);
    if (!map) {
      map = new Map();
      resourceListeners.set(key, map);
    }
    map.set(listener, opts?.active !== false);
    return () => {
      map?.delete(listener);
      const becameEmpty = Boolean(map && map.size === 0);
      if (becameEmpty) {
        resourceListeners.delete(key);
      }
      if (!hasActiveResourceConsumer(key)) {
        cancelWaitersForKey(`r:${key}`);
      }
      if (becameEmpty) {
        evictOverflow();
      }
    };
  };

  const subscribeSpawn = (
    key: string,
    listener: () => void,
    opts?: { active?: boolean },
  ): (() => void) => {
    ensureEventSubscription();
    let map = spawnListeners.get(key);
    if (!map) {
      map = new Map();
      spawnListeners.set(key, map);
    }
    map.set(listener, opts?.active !== false);
    return () => {
      map?.delete(listener);
      const becameEmpty = Boolean(map && map.size === 0);
      if (becameEmpty) {
        spawnListeners.delete(key);
      }
      if (!hasActiveSpawnConsumer(key)) {
        cancelWaitersForKey(`s:${key}`);
      }
      if (becameEmpty) {
        evictOverflow();
      }
    };
  };

  const fetchResource = (
    parts: GhostResourceKeyParts,
    opts?: { force?: boolean; retry?: boolean; coalesceInflight?: boolean; locale?: string },
  ): Promise<void> => {
    ensureEventSubscription();
    const key = buildGhostResourceCacheKey(parts);
    let entry = resources.get(key);
    if (!entry) {
      entry = {
        accountScope: parts.accountScope,
        deviceId: parts.deviceId,
        collectionId: parts.collectionId,
        kind: parts.kind,
        sessionId: parts.sessionId,
        resourceId: parts.resourceId,
        followMailReplacement: parts.followMailReplacement === true,
        snapshot: IDLE_RESOURCE_SNAPSHOT,
        invalidationVersion: 0,
        readSeq: 0,
        dirtyWhileInflight: false,
        consecutiveErrors: 0,
        lastPrStatusReloadDigest: new Map(),
      };
      resources.set(key, entry);
      evictOverflow();
    } else {
      touchResource(key, entry);
    }

    const localeChanged = Boolean(opts?.locale && entry.lastLocale && entry.lastLocale !== opts.locale);
    if (entry.inflight) {
      if (localeChanged) {
        entry.lastLocale = opts?.locale;
        entry.dirtyWhileInflight = true;
      } else if (opts?.force && !opts.coalesceInflight) {
        entry.dirtyWhileInflight = true;
      }
      return entry.inflight;
    }
    if (
      !opts?.force &&
      !opts?.retry &&
      !localeChanged &&
      !entry.snapshot.stale &&
      (entry.snapshot.status === 'ready' ||
        entry.snapshot.status === 'unavailable' ||
        entry.snapshot.status === 'error')
    ) {
      return Promise.resolve();
    }

    if (opts?.force) {
      entry.consecutiveErrors = 0;
    }

    const expectedClearEpoch = clearEpoch;
    const expectedDeviceEpoch = getDeviceEpoch(parts.deviceId);
    if (!deviceEpochs.has(parts.deviceId)) {
      deviceEpochs.set(parts.deviceId, expectedDeviceEpoch);
    }
    const expectedInvalidationVersion = entry.invalidationVersion;
    const readSeq = ++globalSeq;
    clearPrReloadTimer(entry);
    const prScopeToken =
      parts.collectionId === 'plugin-results' && parts.kind === 'card'
        ? (prStatusBridge.getScopeToken?.() ?? null)
        : null;
    const inFlightPrPushes =
      parts.collectionId === 'plugin-results' && parts.kind === 'card'
        ? new Map<string, PrStatusResult>()
        : undefined;
    entry.activeInFlightPrPushes = inFlightPrPushes;
    entry.readSeq = readSeq;
    entry.dirtyWhileInflight = false;
    entry.lastLocale = opts?.locale;

    const wasStale = entry.snapshot.stale;
    const prevStatus = entry.snapshot.status;
    const prevNextRetryAt = entry.snapshot.nextRetryAt;
    const forcedRefresh = Boolean(opts?.force || localeChanged);
    const preserveStaleOnAbort = Boolean(wasStale || forcedRefresh);
    if (
      entry.snapshot.status === 'idle' ||
      entry.snapshot.status === 'error' ||
      entry.snapshot.stale ||
      entry.snapshot.nextRetryAt !== null
    ) {
      entry.snapshot = {
        ...entry.snapshot,
        status:
          entry.snapshot.status === 'idle' || entry.snapshot.status === 'error'
            ? 'loading'
            : entry.snapshot.status,
        stale: false,
        nextRetryAt: null,
      };
      notifyResource(key);
    }

    const buildResourceRequest = (resourceId: string): RemoteResourceGetRequest => ({
      ref: {
        collectionId: parts.collectionId,
        kind: parts.kind,
        id: JSON.stringify([parts.sessionId, resourceId]),
      },
      client: {
        protocolVersion: 1,
        primitives:
          parts.collectionId === 'plugin-results'
            ? [...PLUGIN_RESULT_CARD_PRIMITIVES]
            : ['image'],
        ...(opts?.locale ? { locale: opts.locale } : {}),
      },
    });

    const trackConsumer = (resourceListeners.get(key)?.size ?? 0) > 0;
    const isConsumerActive = () =>
      resources.get(key)?.readSeq === readSeq &&
      (!trackConsumer || hasActiveResourceConsumer(key));
    let aborted = false;

    const run = withDeviceReadSlot(
      parts.deviceId,
      `r:${key}`,
      expectedClearEpoch,
      expectedDeviceEpoch,
      isConsumerActive,
      async (): Promise<{
        resource: RemoteResource | null;
        resolvedCallId: string;
        resolvedMailIdentity?: { pluginId: string; accountId: string; draftId: string };
        supersededCallIds: string[];
        unavailableCallId?: string;
        chainAborted: boolean;
      }> => {
        const startFromResolved = Boolean(
          parts.followMailReplacement &&
            parts.collectionId === 'plugin-results' &&
            parts.kind === 'card' &&
            entry.resolvedResourceId &&
            entry.resolvedResourceId !== parts.resourceId &&
            entry.resolvedMailIdentity,
        );
        const initialId = startFromResolved ? entry.resolvedResourceId! : parts.resourceId;
        const initialIdentity =
          parts.followMailReplacement &&
          parts.collectionId === 'plugin-results' &&
          parts.kind === 'card'
            ? (entry.resolvedMailIdentity ?? null)
            : null;
        let currentId = initialId;
        let resource: RemoteResource | null = null;
        let retiredResolvedId: string | undefined;
        let resolvedMismatch = false;
        let initialUnavailableError: unknown = null;
        try {
          resource = await transport.remoteResourceGet(
            parts.deviceId,
            buildResourceRequest(currentId),
          );
        } catch (err) {
          if (startFromResolved && isGhostResourceUnavailableError(err)) {
            retiredResolvedId = currentId;
            initialUnavailableError = err;
            resource = null;
          } else if (startFromResolved) {
            throw new GhostResourceReadError(err, { unavailableCallId: currentId });
          } else {
            throw err;
          }
        }
        if (startFromResolved && !resource && !retiredResolvedId) {
          retiredResolvedId = currentId;
        }
        if (startFromResolved && resource && initialIdentity) {
          const check = extractMailReplacementIdentity(resource.blocks);
          if (
            !check ||
            check.pluginId !== initialIdentity.pluginId ||
            check.mail.accountId !== initialIdentity.accountId ||
            check.mail.draftId !== initialIdentity.draftId
          ) {
            resolvedMismatch = true;
            resource = null;
          }
        }
        const supersededCallIds: string[] = [];
        if (startFromResolved && !resource) {
          if (
            clearEpoch !== expectedClearEpoch ||
            getDeviceEpoch(parts.deviceId) !== expectedDeviceEpoch ||
            !isConsumerActive()
          ) {
            return {
              resource: null,
              resolvedCallId: currentId,
              resolvedMailIdentity: initialIdentity ? { ...initialIdentity } : undefined,
              supersededCallIds,
              chainAborted: true,
            };
          }
          if (retiredResolvedId) {
            supersededCallIds.push(retiredResolvedId);
          }
          currentId = parts.resourceId;
          const activeEntry = resources.get(key);
          if (activeEntry && activeEntry.readSeq === readSeq) {
            activeEntry.pendingResolvedResourceId = undefined;
          }
          try {
            resource = await transport.remoteResourceGet(
              parts.deviceId,
              buildResourceRequest(currentId),
            );
          } catch (err) {
            if (isGhostResourceUnavailableError(err)) {
              throw new GhostResourceReadError(err, {
                unavailableCallId: retiredResolvedId ?? currentId,
                supersededCallIds: [...supersededCallIds],
              });
            }
            if (retiredResolvedId || resolvedMismatch) {
              throw new GhostResourceReadError(err, {
                retiredResolvedId,
                clearCachedResolved: true,
              });
            }
            throw err;
          }
          if (!resource) {
            if (initialUnavailableError) {
              throw new GhostResourceReadError(initialUnavailableError, {
                unavailableCallId: retiredResolvedId ?? initialId,
                supersededCallIds: [...supersededCallIds],
              });
            }
            if (resolvedMismatch) {
              throw new GhostResourceReadError(
                Object.assign(new Error('NOT_FOUND: Mail replacement unavailable'), {
                  code: 'NOT_FOUND',
                }),
                { supersededCallIds: [...supersededCallIds] },
              );
            }
          }
        }
        let resolvedMailIdentity: { pluginId: string; accountId: string; draftId: string } | undefined =
          initialIdentity ? { ...initialIdentity } : undefined;
        if (
          resource &&
          parts.followMailReplacement &&
          parts.collectionId === 'plugin-results' &&
          parts.kind === 'card'
        ) {
          const first = extractMailReplacementIdentity(resource.blocks);
          if (initialIdentity) {
            if (
              !first ||
              first.pluginId !== initialIdentity.pluginId ||
              first.mail.accountId !== initialIdentity.accountId ||
              first.mail.draftId !== initialIdentity.draftId
            ) {
              throw new GhostResourceReadError(
                Object.assign(new Error('NOT_FOUND: Mail replacement unavailable'), {
                  code: 'NOT_FOUND',
                }),
                {
                  unavailableCallId: retiredResolvedId,
                  supersededCallIds: [...supersededCallIds],
                },
              );
            }
          } else if (first) {
            resolvedMailIdentity = {
              pluginId: first.pluginId,
              accountId: first.mail.accountId,
              draftId: first.mail.draftId,
            };
          }
          const expectedIdentity = initialIdentity ?? resolvedMailIdentity ?? null;
          const visited = new Set<string>([currentId]);
          let card = first;
          while (card?.mail.supersededBy) {
            if (
              clearEpoch !== expectedClearEpoch ||
              getDeviceEpoch(parts.deviceId) !== expectedDeviceEpoch ||
              !isConsumerActive()
            ) {
              return {
                resource: null,
                resolvedCallId: currentId,
                resolvedMailIdentity,
                supersededCallIds,
                chainAborted: true,
              };
            }
            const nextId = card.mail.supersededBy;
            if (nextId === retiredResolvedId) {
              supersededCallIds.push(currentId);
              throw new GhostResourceReadError(
                Object.assign(new Error('NOT_FOUND: Mail replacement unavailable'), {
                  code: 'NOT_FOUND',
                }),
                {
                  unavailableCallId: nextId,
                  supersededCallIds: [...supersededCallIds],
                },
              );
            }
            if (visited.has(nextId) || visited.size >= MAX_MAIL_REPLACEMENT_HOPS) {
              throw new GhostResourceReadError(
                Object.assign(new Error('NOT_FOUND: Mail replacement unavailable'), {
                  code: 'NOT_FOUND',
                }),
                { supersededCallIds: [...supersededCallIds] },
              );
            }
            supersededCallIds.push(currentId);
            visited.add(nextId);
            const activeEntry = resources.get(key);
            if (activeEntry && activeEntry.readSeq === readSeq) {
              activeEntry.pendingResolvedResourceId = nextId;
            }
            let nextResource: RemoteResource | null;
            try {
              nextResource = await transport.remoteResourceGet(
                parts.deviceId,
                buildResourceRequest(nextId),
              );
            } catch (err) {
              throw new GhostResourceReadError(err, {
                unavailableCallId: nextId,
                supersededCallIds: [...supersededCallIds],
                ...(retiredResolvedId ? { retiredResolvedId } : {}),
                ...(retiredResolvedId || resolvedMismatch ? { clearCachedResolved: true } : {}),
              });
            }
            if (!nextResource) {
              throw new GhostResourceReadError(
                Object.assign(new Error('NOT_FOUND: Mail replacement unavailable'), {
                  code: 'NOT_FOUND',
                }),
                {
                  unavailableCallId: nextId,
                  supersededCallIds: [...supersededCallIds],
                },
              );
            }
            const nextCard = extractMailReplacementIdentity(nextResource.blocks);
            if (
              !nextCard ||
              !expectedIdentity ||
              nextCard.pluginId !== expectedIdentity.pluginId ||
              nextCard.mail.accountId !== expectedIdentity.accountId ||
              nextCard.mail.draftId !== expectedIdentity.draftId
            ) {
              throw new GhostResourceReadError(
                Object.assign(new Error('NOT_FOUND: Mail replacement unavailable'), {
                  code: 'NOT_FOUND',
                }),
                { supersededCallIds: [...supersededCallIds] },
              );
            }
            currentId = nextId;
            resource = nextResource;
            card = nextCard;
          }
        }
        return {
          resource,
          resolvedCallId: currentId,
          resolvedMailIdentity:
            currentId !== parts.resourceId ? resolvedMailIdentity : undefined,
          supersededCallIds,
          unavailableCallId: !resource ? (retiredResolvedId ?? initialId) : undefined,
          chainAborted: false,
        };
      },
    )
      .then((outcome) => {
        if (outcome.aborted || outcome.value.chainAborted) {
          aborted = true;
          const current = resources.get(key);
          if (current && current.readSeq === readSeq) {
            if (current.activeInFlightPrPushes === inFlightPrPushes) {
              current.activeInFlightPrPushes = undefined;
            }
            const pushedOutdated =
              inFlightPrPushes && inFlightPrPushes.size > 0 && !current.snapshot.superseded
                ? [...inFlightPrPushes.values()].some((pushed) =>
                    cardNeedsReloadForPrStatus(current.snapshot.blocks, pushed, {
                      ignoreObservedAt: true,
                    }),
                  )
                : false;
            const nextStatus =
              current.snapshot.status === 'loading'
                ? current.snapshot.blocks?.length
                  ? 'ready'
                  : prevStatus === 'error'
                    ? 'error'
                    : 'idle'
                : current.snapshot.status;
            const nextStale = current.snapshot.stale || preserveStaleOnAbort || pushedOutdated;
            const nextRetryAt =
              current.snapshot.nextRetryAt ??
              (opts?.retry && !preserveStaleOnAbort ? (prevNextRetryAt ?? Date.now()) : null);
            if (
              nextStatus !== current.snapshot.status ||
              nextStale !== current.snapshot.stale ||
              nextRetryAt !== current.snapshot.nextRetryAt
            ) {
              current.snapshot = {
                ...current.snapshot,
                status: nextStatus,
                stale: nextStale,
                nextRetryAt,
              };
              notifyResource(key);
            }
          }
          return;
        }
        const {
          resource,
          resolvedCallId,
          resolvedMailIdentity,
          supersededCallIds,
          unavailableCallId,
        } = outcome.value;
        if (
          clearEpoch !== expectedClearEpoch ||
          getDeviceEpoch(parts.deviceId) !== expectedDeviceEpoch
        ) {
          return;
        }
        const current = resources.get(key);
        if (!current || current.readSeq !== readSeq) return;
        if (current.activeInFlightPrPushes === inFlightPrPushes) {
          current.activeInFlightPrPushes = undefined;
        }
        const invalidatedDuringFlight =
          current.invalidationVersion !== expectedInvalidationVersion || current.dirtyWhileInflight;
        current.consecutiveErrors = 0;
        if (!resource) {
          current.resolvedResourceId = undefined;
          current.resolvedMailIdentity = undefined;
          current.snapshot = {
            status: 'unavailable',
            updatedAt: Date.now(),
            stale: invalidatedDuringFlight,
            invalidationEpoch: current.invalidationVersion,
            refreshFailed: false,
            hidden: true,
            superseded: false,
            unavailable: true,
            replacementPending: false,
            nextRetryAt: null,
          };
          if (
          parts.collectionId === 'plugin-results' &&
          parts.kind === 'card' &&
          (!prScopeToken || prScopeToken.isCurrent())
        ) {
            const retiredIds = new Set<string>([parts.resourceId]);
            if (unavailableCallId) retiredIds.add(unavailableCallId);
            for (const supersededId of supersededCallIds) {
              retiredIds.add(supersededId);
            }
            for (const id of retiredIds) {
              notifyCardUnavailable(parts.deviceId, parts.sessionId, id);
            }
          }
          notifyResource(key);
          return;
        }
        const superseded =
          parts.collectionId === 'plugin-results' && isSupersededCardBlocks(resource.blocks);
        const hidden =
          superseded &&
          !(parts.collectionId === 'plugin-results' && isSupersededMailCardBlocks(resource.blocks));
        current.resolvedResourceId = resolvedCallId;
        current.resolvedMailIdentity = resolvedMailIdentity;
        if (
          parts.collectionId === 'plugin-results' &&
          parts.kind === 'card' &&
          (!prScopeToken || prScopeToken.isCurrent())
        ) {
          if (superseded) {
            notifyCardUnavailable(parts.deviceId, parts.sessionId, parts.resourceId);
            if (resolvedCallId && resolvedCallId !== parts.resourceId) {
              notifyCardUnavailable(parts.deviceId, parts.sessionId, resolvedCallId);
            }
          }
          for (const supersededId of supersededCallIds) {
            if (supersededId !== resolvedCallId || superseded) {
              notifyCardUnavailable(parts.deviceId, parts.sessionId, supersededId);
            }
          }
        }
        current.snapshot = {
          status: 'ready',
          resource,
          blocks: resource.blocks,
          title: readRemoteText(resource.display?.title),
          revision: resource.revision,
          resolvedCallId,
          updatedAt: Date.now(),
          stale: invalidatedDuringFlight,
          invalidationEpoch: current.invalidationVersion,
          refreshFailed: false,
          hidden,
          superseded,
          unavailable: false,
          replacementPending: false,
          nextRetryAt: null,
        };
        notifyResource(key);
        if (
          parts.collectionId === 'plugin-results' &&
          parts.kind === 'card' &&
          (!prScopeToken || prScopeToken.isCurrent())
        ) {
          const skipPrKeys =
            inFlightPrPushes && inFlightPrPushes.size > 0
              ? new Set(inFlightPrPushes.keys())
              : undefined;
          prStatusBridge.syncCardPrStatuses(
            parts.deviceId,
            parts.sessionId,
            resource.blocks,
            skipPrKeys,
          );
          if (!superseded) {
            const outdated: PrStatusResult[] = [];
            const seenOutdated = new Set<string>();
            if (inFlightPrPushes) {
              for (const [prKey, pushed] of inFlightPrPushes) {
                if (cardNeedsReloadForPrStatus(resource.blocks, pushed, { ignoreObservedAt: true })) {
                  seenOutdated.add(prKey);
                  outdated.push(pushed);
                }
              }
            }
            for (const tracked of collectOutdatedTrackedPrStatuses(
              parts.deviceId,
              resource.blocks,
              prStatusBridge.readLatestDevicePrStatus,
            )) {
              const prKey = prStatusKey(tracked);
              if (seenOutdated.has(prKey)) continue;
              seenOutdated.add(prKey);
              outdated.push(tracked);
            }
            for (const prKey of [...current.lastPrStatusReloadDigest.keys()]) {
              if (!seenOutdated.has(prKey)) {
                current.lastPrStatusReloadDigest.delete(prKey);
              }
            }
            if (outdated.length > 0) {
              schedulePrStatusReload(key, current, outdated);
            }
          } else {
            current.lastPrStatusReloadDigest.clear();
          }
        }
      })
      .catch((error) => {
        if (
          clearEpoch !== expectedClearEpoch ||
          getDeviceEpoch(parts.deviceId) !== expectedDeviceEpoch
        ) {
          return;
        }
        const current = resources.get(key);
        if (!current || current.readSeq !== readSeq) return;
        if (current.activeInFlightPrPushes === inFlightPrPushes) {
          current.activeInFlightPrPushes = undefined;
        }
        const invalidatedDuringFlight =
          current.invalidationVersion !== expectedInvalidationVersion || current.dirtyWhileInflight;
        const readMeta = error instanceof GhostResourceReadError ? error.meta : null;
        if (isGhostResourceUnavailableError(error)) {
          current.consecutiveErrors = 0;
          current.resolvedResourceId = undefined;
          current.resolvedMailIdentity = undefined;
          current.snapshot = {
            status: 'unavailable',
            updatedAt: Date.now(),
            stale: invalidatedDuringFlight,
            invalidationEpoch: current.invalidationVersion,
            refreshFailed: false,
            hidden: true,
            superseded: false,
            unavailable: true,
            replacementPending: false,
            nextRetryAt: null,
          };
          if (
          parts.collectionId === 'plugin-results' &&
          parts.kind === 'card' &&
          (!prScopeToken || prScopeToken.isCurrent())
        ) {
            const retiredIds = new Set<string>([parts.resourceId]);
            if (readMeta?.unavailableCallId) {
              retiredIds.add(readMeta.unavailableCallId);
            }
            if (readMeta?.supersededCallIds) {
              for (const id of readMeta.supersededCallIds) {
                if (id) retiredIds.add(id);
              }
            }
            for (const id of retiredIds) {
              notifyCardUnavailable(parts.deviceId, parts.sessionId, id);
            }
          }
          notifyResource(key);
          return;
        }
        const retiredId = readMeta?.retiredResolvedId;
        const clearCachedResolved = Boolean(retiredId || readMeta?.clearCachedResolved);
        if (clearCachedResolved) {
          current.resolvedResourceId = undefined;
          if (retiredId && parts.collectionId === 'plugin-results' && parts.kind === 'card') {
            notifyCardUnavailable(parts.deviceId, parts.sessionId, retiredId);
          }
        }
        const delay = GHOST_RESOURCE_RETRY_DELAYS_MS[current.consecutiveErrors];
        current.consecutiveErrors += 1;
        const nextRetryAt =
          !invalidatedDuringFlight && delay !== undefined ? Date.now() + delay : null;
        current.snapshot = clearCachedResolved
          ? {
              status: 'error',
              updatedAt: Date.now(),
              stale: invalidatedDuringFlight,
              invalidationEpoch: current.invalidationVersion,
              refreshFailed: true,
              hidden: false,
              superseded: false,
              unavailable: false,
              replacementPending: true,
              nextRetryAt,
            }
          : {
              ...current.snapshot,
              status: current.snapshot.blocks?.length ? 'ready' : 'error',
              stale: invalidatedDuringFlight,
              invalidationEpoch: current.invalidationVersion,
              refreshFailed: true,
              nextRetryAt,
            };
        notifyResource(key);
        if (
          parts.collectionId === 'plugin-results' &&
          parts.kind === 'card' &&
          inFlightPrPushes &&
          inFlightPrPushes.size > 0 &&
          !current.snapshot.superseded
        ) {
          const outdated = [...inFlightPrPushes.values()].filter((pushed) =>
            cardNeedsReloadForPrStatus(current.snapshot.blocks, pushed, { ignoreObservedAt: true }),
          );
          if (outdated.length > 0) {
            schedulePrStatusReload(key, current, outdated);
          }
        }
      })
      .finally(() => {
        const current = resources.get(key);
        if (!current || current.inflight !== run) return;
        if (current.activeInFlightPrPushes === inFlightPrPushes) {
          current.activeInFlightPrPushes = undefined;
        }
        current.inflight = undefined;
        current.pendingResolvedResourceId = undefined;
        const invalidated =
          current.dirtyWhileInflight || current.invalidationVersion !== expectedInvalidationVersion;
        const canFollowUp =
          clearEpoch === expectedClearEpoch &&
          getDeviceEpoch(parts.deviceId) === expectedDeviceEpoch &&
          (aborted || invalidated);
        current.dirtyWhileInflight = false;
        if (canFollowUp) {
          if (hasActiveResourceConsumer(key)) {
            void fetchResource(parts, {
              force: invalidated || (aborted && forcedRefresh),
              retry: !invalidated && aborted && Boolean(opts?.retry) && !forcedRefresh,
              locale: current.lastLocale,
            });
          } else if (
            (invalidated || (aborted && preserveStaleOnAbort)) &&
            !current.snapshot.stale
          ) {
            current.snapshot = { ...current.snapshot, stale: true };
            notifyResource(key);
          }
        }
      });

    entry.inflight = run;
    return run;
  };

  const fetchSpawns = (
    parts: {
      accountScope: string;
      deviceId: string;
      sessionId: string;
      rootCallId: string;
    },
    opts?: { force?: boolean; retry?: boolean; coalesceInflight?: boolean },
  ): Promise<void> => {
    ensureEventSubscription();
    if (parts.rootCallId.includes('::sp')) return Promise.resolve();
    const key = buildGhostSpawnCacheKey(parts);
    let entry = spawns.get(key);
    if (!entry) {
      entry = {
        deviceId: parts.deviceId,
        sessionId: parts.sessionId,
        rootCallId: parts.rootCallId,
        snapshot: IDLE_SPAWN_SNAPSHOT,
        invalidationVersion: 0,
        readSeq: 0,
        dirtyWhileInflight: false,
        consecutiveErrors: 0,
      };
      spawns.set(key, entry);
      evictOverflow();
    } else {
      touchSpawn(key, entry);
    }

    if (entry.inflight) {
      if (opts?.force && !opts.coalesceInflight) entry.dirtyWhileInflight = true;
      return entry.inflight;
    }

    if (
      !opts?.force &&
      !opts?.retry &&
      !entry.snapshot.stale &&
      (entry.snapshot.status === 'ready' ||
        entry.snapshot.status === 'unavailable' ||
        entry.snapshot.status === 'error')
    ) {
      return Promise.resolve();
    }

    if (opts?.force) {
      entry.consecutiveErrors = 0;
    }

    const expectedClearEpoch = clearEpoch;
    const expectedDeviceEpoch = getDeviceEpoch(parts.deviceId);
    if (!deviceEpochs.has(parts.deviceId)) {
      deviceEpochs.set(parts.deviceId, expectedDeviceEpoch);
    }
    const expectedInvalidationVersion = entry.invalidationVersion;
    const readSeq = ++globalSeq;
    entry.readSeq = readSeq;
    entry.dirtyWhileInflight = false;

    const wasStale = entry.snapshot.stale;
    const prevStatus = entry.snapshot.status;
    const prevNextRetryAt = entry.snapshot.nextRetryAt;
    const forcedRefresh = Boolean(opts?.force);
    const preserveStaleOnAbort = Boolean(wasStale || forcedRefresh);
    if (
      entry.snapshot.status === 'idle' ||
      entry.snapshot.status === 'error' ||
      entry.snapshot.stale ||
      entry.snapshot.nextRetryAt !== null
    ) {
      entry.snapshot = {
        ...entry.snapshot,
        status:
          entry.snapshot.status === 'idle' || entry.snapshot.status === 'error'
            ? 'loading'
            : entry.snapshot.status,
        stale: false,
        nextRetryAt: null,
      };
      notifySpawn(key);
    }

    const trackConsumer = (spawnListeners.get(key)?.size ?? 0) > 0;
    const isConsumerActive = () =>
      spawns.get(key)?.readSeq === readSeq && (!trackConsumer || hasActiveSpawnConsumer(key));
    let aborted = false;

    const restoreAbortedSpawn = () => {
      aborted = true;
      const current = spawns.get(key);
      if (current && current.readSeq === readSeq) {
        const nextStatus =
          current.snapshot.status === 'loading'
            ? current.snapshot.ids.length > 0
              ? 'ready'
              : prevStatus === 'error'
                ? 'error'
                : 'idle'
            : current.snapshot.status;
        const nextStale = current.snapshot.stale || preserveStaleOnAbort;
        const nextRetryAt =
          current.snapshot.nextRetryAt ??
          (opts?.retry && !preserveStaleOnAbort ? (prevNextRetryAt ?? Date.now()) : null);
        if (
          nextStatus !== current.snapshot.status ||
          nextStale !== current.snapshot.stale ||
          nextRetryAt !== current.snapshot.nextRetryAt
        ) {
          current.snapshot = {
            ...current.snapshot,
            status: nextStatus,
            stale: nextStale,
            nextRetryAt,
          };
          notifySpawn(key);
        }
      }
    };

    const run = Promise.resolve()
      .then(async () => {
        const ids = new Set<string>();
        const seenCursors = new Set<string>();
        let cursor: string | undefined;
        for (let page = 0; page < MAX_SPAWN_PAGES; page += 1) {
          if (
            clearEpoch !== expectedClearEpoch ||
            getDeviceEpoch(parts.deviceId) !== expectedDeviceEpoch ||
            !isConsumerActive()
          ) {
            restoreAbortedSpawn();
            return;
          }
          const outcome = await withDeviceReadSlot(
            parts.deviceId,
            `s:${key}`,
            expectedClearEpoch,
            expectedDeviceEpoch,
            isConsumerActive,
            () =>
              transport.remoteResourceList(parts.deviceId, {
                collectionId: 'plugin-results',
                query: JSON.stringify([parts.sessionId, parts.rootCallId]),
                ...(cursor ? { cursor } : {}),
                limit: 200,
                client: {
                  protocolVersion: 1,
                  primitives: [...PLUGIN_RESULT_CARD_PRIMITIVES],
                },
              }),
          );
          if (outcome.aborted) {
            restoreAbortedSpawn();
            return;
          }
          if (
            clearEpoch !== expectedClearEpoch ||
            getDeviceEpoch(parts.deviceId) !== expectedDeviceEpoch ||
            spawns.get(key)?.readSeq !== readSeq
          ) {
            return;
          }
          const result = outcome.value;
          if (!result || !Array.isArray(result.items)) break;
          for (const item of result.items.slice(0, 200)) {
            if (item.ref.collectionId !== 'plugin-results' || item.ref.kind !== 'card') continue;
            const pair = parseSessionCardRefId(item.ref.id);
            if (!pair || pair[0] !== parts.sessionId) continue;
            if (pair[1].startsWith(`${parts.rootCallId}::sp`)) {
              ids.add(pair[1]);
            }
          }
          if (!result.nextCursor || ids.size >= MAX_SPAWN_CARDS) break;
          if (seenCursors.has(result.nextCursor)) break;
          seenCursors.add(result.nextCursor);
          cursor = result.nextCursor;
        }
        if (
          clearEpoch !== expectedClearEpoch ||
          getDeviceEpoch(parts.deviceId) !== expectedDeviceEpoch
        ) {
          return;
        }
        const current = spawns.get(key);
        if (!current || current.readSeq !== readSeq) return;
        const invalidatedDuringFlight =
          current.invalidationVersion !== expectedInvalidationVersion || current.dirtyWhileInflight;
        current.consecutiveErrors = 0;
        current.snapshot = {
          status: 'ready',
          ids: [...ids].sort(),
          updatedAt: Date.now(),
          stale: invalidatedDuringFlight,
          invalidationEpoch: current.invalidationVersion,
          refreshFailed: false,
          unavailable: false,
          nextRetryAt: null,
        };
        notifySpawn(key);
      })
      .catch((error) => {
        if (
          clearEpoch !== expectedClearEpoch ||
          getDeviceEpoch(parts.deviceId) !== expectedDeviceEpoch
        ) {
          return;
        }
        const current = spawns.get(key);
        if (!current || current.readSeq !== readSeq) return;
        const invalidatedDuringFlight =
          current.invalidationVersion !== expectedInvalidationVersion || current.dirtyWhileInflight;
        if (isGhostResourceUnavailableError(error)) {
          current.consecutiveErrors = 0;
          current.snapshot = {
            status: 'unavailable',
            ids: [],
            updatedAt: Date.now(),
            stale: invalidatedDuringFlight,
            invalidationEpoch: current.invalidationVersion,
            refreshFailed: false,
            unavailable: true,
            nextRetryAt: null,
          };
          notifySpawn(key);
          return;
        }
        const delay = GHOST_RESOURCE_RETRY_DELAYS_MS[current.consecutiveErrors];
        current.consecutiveErrors += 1;
        const nextRetryAt =
          !invalidatedDuringFlight && delay !== undefined ? Date.now() + delay : null;
        current.snapshot = {
          ...current.snapshot,
          status: current.snapshot.ids.length > 0 ? 'ready' : 'error',
          stale: invalidatedDuringFlight,
          invalidationEpoch: current.invalidationVersion,
          refreshFailed: true,
          nextRetryAt,
        };
        notifySpawn(key);
      })
      .finally(() => {
        const current = spawns.get(key);
        if (!current || current.inflight !== run) return;
        current.inflight = undefined;
        const invalidated =
          current.dirtyWhileInflight || current.invalidationVersion !== expectedInvalidationVersion;
        const canFollowUp =
          clearEpoch === expectedClearEpoch &&
          getDeviceEpoch(parts.deviceId) === expectedDeviceEpoch &&
          (aborted || invalidated);
        current.dirtyWhileInflight = false;
        if (canFollowUp) {
          if (hasActiveSpawnConsumer(key)) {
            void fetchSpawns(parts, {
              force: invalidated || (aborted && forcedRefresh),
              retry: !invalidated && aborted && Boolean(opts?.retry) && !forcedRefresh,
            });
          } else if (
            (invalidated || (aborted && preserveStaleOnAbort)) &&
            !current.snapshot.stale
          ) {
            current.snapshot = { ...current.snapshot, stale: true };
            notifySpawn(key);
          }
        }
      });

    entry.inflight = run;
    return run;
  };

  const markResourceStale = (parts: GhostResourceKeyParts): void => {
    const key = buildGhostResourceCacheKey(parts);
    const entry = resources.get(key);
    if (!entry) return;
    entry.invalidationVersion += 1;
    entry.consecutiveErrors = 0;
    if (entry.inflight) {
      entry.dirtyWhileInflight = true;
    }
    entry.snapshot = {
      ...entry.snapshot,
      stale: true,
      invalidationEpoch: entry.invalidationVersion,
      refreshFailed: false,
      nextRetryAt: null,
      ...(entry.snapshot.unavailable ? { unavailable: false, hidden: false } : {}),
    };
    notifyResource(key);
  };

  const markSpawnStale = (parts: {
    accountScope: string;
    deviceId: string;
    sessionId: string;
    rootCallId: string;
  }): void => {
    if (parts.rootCallId.includes('::sp')) return;
    const key = buildGhostSpawnCacheKey(parts);
    const entry = spawns.get(key);
    if (!entry) return;
    entry.invalidationVersion += 1;
    entry.consecutiveErrors = 0;
    if (entry.inflight) {
      entry.dirtyWhileInflight = true;
    }
    entry.snapshot = {
      ...entry.snapshot,
      stale: true,
      invalidationEpoch: entry.invalidationVersion,
      refreshFailed: false,
      nextRetryAt: null,
      ...(entry.snapshot.unavailable ? { unavailable: false } : {}),
    };
    notifySpawn(key);
  };

  const markResourceOffline = (parts: GhostResourceKeyParts): void => {
    const key = buildGhostResourceCacheKey(parts);
    const entry = resources.get(key);
    if (
      !entry ||
      hasActiveResourceConsumer(key) ||
      (!entry.inflight &&
        entry.snapshot.stale &&
        entry.snapshot.status !== 'loading' &&
        entry.snapshot.nextRetryAt === null)
    ) {
      return;
    }
    entry.readSeq += 1;
    clearPrReloadTimer(entry);
    entry.activeInFlightPrPushes = undefined;
    entry.inflight = undefined;
    entry.dirtyWhileInflight = false;
    entry.consecutiveErrors = 0;
    entry.invalidationVersion += 1;
    const nextStatus =
      entry.snapshot.status === 'loading'
        ? entry.snapshot.blocks?.length
          ? 'ready'
          : 'idle'
        : entry.snapshot.status;
    entry.snapshot = {
      ...entry.snapshot,
      status: nextStatus,
      stale: true,
      invalidationEpoch: entry.invalidationVersion,
      refreshFailed: false,
      nextRetryAt: null,
    };
    notifyResource(key);
  };

  const markResourceReconnect = (parts: GhostResourceKeyParts): void => {
    const key = buildGhostResourceCacheKey(parts);
    const entry = resources.get(key);
    if (!entry || entry.inflight) return;
    clearPrReloadTimer(entry);
    entry.lastPrStatusReloadDigest.clear();
    if (entry.snapshot.stale && !entry.snapshot.unavailable) return;
    entry.invalidationVersion += 1;
    entry.consecutiveErrors = 0;
    entry.snapshot = entry.snapshot.unavailable
      ? { ...IDLE_RESOURCE_SNAPSHOT, stale: true, invalidationEpoch: entry.invalidationVersion }
      : {
          ...entry.snapshot,
          stale: true,
          invalidationEpoch: entry.invalidationVersion,
          refreshFailed: false,
          nextRetryAt: null,
        };
    notifyResource(key);
  };

  const markSpawnOffline = (parts: {
    accountScope: string;
    deviceId: string;
    sessionId: string;
    rootCallId: string;
  }): void => {
    if (parts.rootCallId.includes('::sp')) return;
    const key = buildGhostSpawnCacheKey(parts);
    const entry = spawns.get(key);
    if (
      !entry ||
      hasActiveSpawnConsumer(key) ||
      (!entry.inflight &&
        entry.snapshot.stale &&
        entry.snapshot.status !== 'loading' &&
        entry.snapshot.nextRetryAt === null)
    ) {
      return;
    }
    entry.readSeq += 1;
    entry.inflight = undefined;
    entry.dirtyWhileInflight = false;
    entry.consecutiveErrors = 0;
    entry.invalidationVersion += 1;
    const nextStatus =
      entry.snapshot.status === 'loading'
        ? entry.snapshot.ids.length > 0
          ? 'ready'
          : 'idle'
        : entry.snapshot.status;
    entry.snapshot = {
      ...entry.snapshot,
      status: nextStatus,
      stale: true,
      invalidationEpoch: entry.invalidationVersion,
      refreshFailed: false,
      nextRetryAt: null,
    };
    notifySpawn(key);
  };

  const markSpawnReconnect = (parts: {
    accountScope: string;
    deviceId: string;
    sessionId: string;
    rootCallId: string;
  }): void => {
    if (parts.rootCallId.includes('::sp')) return;
    const key = buildGhostSpawnCacheKey(parts);
    const entry = spawns.get(key);
    if (!entry || entry.inflight) return;
    if (entry.snapshot.stale && !entry.snapshot.unavailable) return;
    entry.invalidationVersion += 1;
    entry.consecutiveErrors = 0;
    entry.snapshot = entry.snapshot.unavailable
      ? { ...IDLE_SPAWN_SNAPSHOT, stale: true, invalidationEpoch: entry.invalidationVersion }
      : {
          ...entry.snapshot,
          stale: true,
          invalidationEpoch: entry.invalidationVersion,
          refreshFailed: false,
          nextRetryAt: null,
        };
    notifySpawn(key);
  };

  const checkResourcePrStatusStale = (parts: GhostResourceKeyParts): boolean => {
    if (parts.collectionId !== 'plugin-results' || parts.kind !== 'card') return false;
    const key = buildGhostResourceCacheKey(parts);
    const entry = resources.get(key);
    if (
      !entry ||
      entry.inflight ||
      entry.snapshot.status !== 'ready' ||
      entry.snapshot.superseded ||
      entry.snapshot.stale
    ) {
      return false;
    }
    const outdated = collectOutdatedTrackedPrStatuses(
      parts.deviceId,
      entry.snapshot.blocks,
      prStatusBridge.readLatestDevicePrStatus,
    );
    const outdatedKeys = new Set(outdated.map((nextStatus) => prStatusKey(nextStatus)));
    for (const prKey of [...entry.lastPrStatusReloadDigest.keys()]) {
      if (!outdatedKeys.has(prKey)) {
        entry.lastPrStatusReloadDigest.delete(prKey);
      }
    }
    if (outdated.length === 0) return false;
    let shouldReload = false;
    for (const nextStatus of outdated) {
      const prKey = prStatusKey(nextStatus);
      const digest = prStatusContentDigest(nextStatus);
      if (entry.lastPrStatusReloadDigest.get(prKey) === digest) continue;
      entry.lastPrStatusReloadDigest.set(prKey, digest);
      shouldReload = true;
    }
    return shouldReload;
  };

  const invalidateCard = (deviceId: string, sessionId: string, callId: string): void => {
    handleRemoteResourcesChanged(deviceId, 'plugin-results', [
      {
        collectionId: 'plugin-results',
        kind: 'card',
        id: JSON.stringify([sessionId, callId]),
      },
    ]);
  };

  const dispose = (): void => {
    if (unsubscribeEvents) {
      unsubscribeEvents();
      unsubscribeEvents = null;
    }
    if (unsubscribePrStatus) {
      unsubscribePrStatus();
      unsubscribePrStatus = null;
    }
    clearAll();
  };

  return {
    getResourceSnapshot,
    getSpawnSnapshot,
    subscribeResource,
    subscribeSpawn,
    setResourceConsumerActive,
    setSpawnConsumerActive,
    fetchResource,
    fetchSpawns,
    markResourceStale,
    markSpawnStale,
    markResourceOffline,
    markResourceReconnect,
    markSpawnOffline,
    markSpawnReconnect,
    checkResourcePrStatusStale,
    invalidateCard,
    handleRemoteResourcesChanged,
    markDeviceStale,
    clearAll,
    dispose,
  };
}

export type GhostCardStore = ReturnType<typeof createGhostCardStore>;
