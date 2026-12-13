import {
  isScopedPeer,
  PR_REFS_CHANGED_CHANNEL,
  PR_STATUS_CHANGED_CHANNEL,
  type RemoteResourceBlock,
} from '@cindy/device-link';
import {
  cardPrLinkKey,
  parsePrRefsChangedPayload,
  parsePushedPrStatusResult,
  prStatusContentDigest,
  prStatusKey,
  qualifiedCardPrKey,
  type PrDetails,
  type PrStatusKind,
  type PrStatusResult,
} from '@cindy/maker-shared';
import { AsyncScope, SingleFlight } from './asyncPrimitives';
import type { NaraRuntimeEvent } from './net/runtimeContract';
import {
  applyPrStatusToEntries,
  isMergedPrStatusRegression,
  isPrReadUnsupportedError,
  isStalePrStatusByObservedAt,
  samePrStatus,
  type PrReadChannel,
  type PrReadKind,
  type ThreadPrEntry,
} from './prStatus';
import { makeThreadKey, parseThreadKey } from './threadKey';

const MAX_TRACKED_PEERS = 256;
const MAX_PUSH_SEQ_ENTRIES = 1_000;
const MAX_CARD_SYNC_ENTRIES = 300;
export const MAX_UNSUPPORTED_THREADS_PER_PEER = 64;
const VALID_CARD_PR_STATES: ReadonlySet<string> = new Set(['open', 'draft', 'merged', 'closed']);
const CHANNEL_BY_KIND: Record<PrReadKind, PrReadChannel> = {
  status: 'git-context:pr-refs:list',
  details: 'git-context:github-read',
  'pr-status': 'git-context:pr-status',
  'mr-status': 'git-context:mr-status',
  'list-all': 'git-context:pr-refs:list-all',
};

interface PeerMeta {
  version?: string;
  offer?: string;
}

type DevicePrStatusSource = 'push' | 'poll' | 'card';

interface LatestDeviceStatusEntry {
  deviceId: string;
  status: PrStatusResult;
  source: DevicePrStatusSource;
}

interface PushObservedAtEntry {
  deviceId: string;
  observedAt: number;
}

interface CardSyncTriggerEntry {
  deviceId: string;
  state: string;
}

export interface PrPushObserveResult {
  handled: boolean;
  accepted: boolean;
  invalidatedPrRefs?: { deviceId: string; sessionId: string };
}

export interface CachedThreadPrs {
  entries: ThreadPrEntry[];
  fetchedAt: number;
  expired?: boolean;
}

export interface CachedPrDetails {
  details: PrDetails;
  /** The status the request showed when these details were read. */
  signature: string;
  /** The commit the request's branch was at then, when the status said. */
  headSha: string | null;
  fetchedAt: number;
  /** The read taught nothing: it is tried again sooner than a read that answered. */
  failed: boolean;
}

/**
 * Last answer per task, kept so reopening a task shows its requests at once, and the details last
 * read for a request, kept so pointing at its card again shows them at once. What is held belongs
 * to the signed-in account: `clearThreadPrStatusCache` drops it when that changes, and a read that
 * started before the change sees a newer `generation` and discards its answer.
 */
export const threadPrCache = {
  entries: new Map<string, CachedThreadPrs>(),
  inflight: new SingleFlight<string, boolean>(),
  details: new Map<string, CachedPrDetails>(),
  detailsInflight: new SingleFlight<string, void>(),
  unsupportedReads: new Map<string, Set<PrReadKind>>(),
  scope: new AsyncScope(),
};

const { unsupportedReads: unsupported } = threadPrCache;
const linkEpochs = new Map<string, number>();
const peerMeta = new Map<string, PeerMeta>();
const statusUnsupportedThreadsByPeer = new Map<string, Set<string>>();
const recovering = new Set<string>();
const resetListeners = new Set<(executorId: string) => void>();
const entryListeners = new Map<string, Set<() => void>>();
const refsInvalidationListeners = new Map<string, Set<() => void>>();
const allRefsInvalidationListeners = new Set<(deviceId: string, sessionId: string) => void>();
const deviceStatusListeners = new Map<string, Set<(status: PrStatusResult) => void>>();
const allDeviceStatusListeners = new Set<(deviceId: string, status: PrStatusResult) => void>();
const remotePrPushOwnerGen = new Map<string, { dataOwnerId: string; ownerGeneration: number }>();
const lastPushSeq = new Map<string, number>();
const lastPushObservedAt = new Map<string, PushObservedAtEntry>();
const latestDeviceStatuses = new Map<string, LatestDeviceStatusEntry>();
const lastCardSyncTrigger = new Map<string, CardSyncTriggerEntry>();
const threadRefsInvalidationGen = new Map<string, number>();
const threadPrewarmBypassGen = new Map<string, number>();
const pendingReconnectThreads = new Map<string, number>();
const disconnectedPeers = new Set<string>();
const linkedPeers = new Set<string>();
let pushSeq = 0;
let refsInvalidationSeq = 0;
let currentDataOwnerId: string | null = null;
let currentAuthScope: string | null = null;
let nextEpochSeq = 0;
let evictionFloor = 0;
let suppressedEvent: NaraRuntimeEvent | null = null;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function setBoundedMap<K, V>(map: Map<K, V>, key: K, value: V, limit: number): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > limit) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) return;
    map.delete(oldest);
  }
}

function devicePrKey(deviceId: string, prKey: string): string {
  return JSON.stringify([deviceId, prKey]);
}

function cardSyncKey(deviceId: string, sessionId: string, prKey: string): string {
  return JSON.stringify([deviceId, sessionId, prKey]);
}

export function extractDataOwnerIdFromScope(scope: string | null | undefined): string | null {
  if (typeof scope !== 'string' || !scope) return null;
  const colon = scope.indexOf(':');
  if (colon < 0) return null;
  const id = scope.slice(colon + 1).trim();
  return id || null;
}

function clearDevicePushState(deviceId?: string): void {
  if (deviceId === undefined) {
    lastPushObservedAt.clear();
    latestDeviceStatuses.clear();
    lastCardSyncTrigger.clear();
    return;
  }
  for (const [key, entry] of lastPushObservedAt) {
    if (entry.deviceId === deviceId) lastPushObservedAt.delete(key);
  }
  for (const [key, entry] of latestDeviceStatuses) {
    if (entry.deviceId === deviceId) latestDeviceStatuses.delete(key);
  }
  for (const [key, entry] of lastCardSyncTrigger) {
    if (entry.deviceId === deviceId) lastCardSyncTrigger.delete(key);
  }
}

export function resetPrPushOwnerFence(deviceId?: string): void {
  if (deviceId !== undefined) {
    remotePrPushOwnerGen.delete(deviceId);
    return;
  }
  remotePrPushOwnerGen.clear();
}

export function setPrPushAuthScope(scope: string | null): void {
  const nextScope = typeof scope === 'string' && scope.trim() ? scope.trim() : null;
  const nextOwnerId = extractDataOwnerIdFromScope(nextScope);
  if (currentAuthScope !== null && currentAuthScope !== nextScope) {
    resetPrPushOwnerFence();
  }
  currentAuthScope = nextScope;
  currentDataOwnerId = nextOwnerId;
}

export function setPrPushDataOwnerId(dataOwnerId: string | null): void {
  const nextOwnerId = typeof dataOwnerId === 'string' && dataOwnerId.trim() ? dataOwnerId.trim() : null;
  if (currentDataOwnerId !== null && currentDataOwnerId !== nextOwnerId) {
    resetPrPushOwnerFence();
  }
  currentDataOwnerId = nextOwnerId;
}

export function acceptPrPushOwnerStamp(
  deviceId: string,
  ownerStamp: unknown,
  controllerDataOwnerId?: string | null,
): boolean {
  const expectedOwnerId =
    controllerDataOwnerId !== undefined ? controllerDataOwnerId : currentDataOwnerId;
  if (typeof expectedOwnerId !== 'string' || expectedOwnerId.length === 0) return false;
  if (!isRecord(ownerStamp)) return false;
  const dataOwnerId = ownerStamp.dataOwnerId;
  const ownerGeneration = ownerStamp.ownerGeneration;
  if (
    typeof dataOwnerId !== 'string' ||
    dataOwnerId.length === 0 ||
    dataOwnerId !== expectedOwnerId ||
    typeof ownerGeneration !== 'number' ||
    !Number.isInteger(ownerGeneration) ||
    ownerGeneration < 0
  ) {
    return false;
  }
  const previous = remotePrPushOwnerGen.get(deviceId);
  if (
    previous &&
    previous.dataOwnerId === dataOwnerId &&
    ownerGeneration < previous.ownerGeneration
  ) {
    return false;
  }
  setBoundedMap(remotePrPushOwnerGen, deviceId, { dataOwnerId, ownerGeneration }, MAX_TRACKED_PEERS);
  return true;
}

export function getPrPushSeq(): number {
  return pushSeq;
}

export function isPrStatusFencedByPush(
  deviceId: string,
  prKey: string,
  startedPushSeq: number,
): boolean {
  return (lastPushSeq.get(devicePrKey(deviceId, prKey)) ?? 0) > startedPushSeq;
}

export function readLatestDevicePrStatus(deviceId: string, prKey: string): PrStatusResult | undefined {
  const tracked = latestDeviceStatuses.get(devicePrKey(deviceId, prKey))?.status;
  if (tracked) return tracked;
  for (const [threadId, cached] of threadPrCache.entries) {
    if (parseThreadKey(threadId)?.executorId !== deviceId) continue;
    for (const row of cached.entries) {
      if (prStatusKey(row.ref) !== prKey) continue;
      if (row.status?.ok && row.status.status === 'merged') return row.status;
    }
  }
  return undefined;
}

export function readLatestAuthoritativeDevicePrStatus(
  deviceId: string,
  prKey: string,
): PrStatusResult | undefined {
  const entry = latestDeviceStatuses.get(devicePrKey(deviceId, prKey));
  return entry && entry.source !== 'card' ? entry.status : undefined;
}

export function notifyThreadPrEntries(threadId: string): void {
  const listeners = entryListeners.get(threadId);
  if (!listeners) return;
  for (const listener of [...listeners]) listener();
}

export function subscribeThreadPrEntries(threadId: string, listener: () => void): () => void {
  let set = entryListeners.get(threadId);
  if (!set) {
    set = new Set();
    entryListeners.set(threadId, set);
  }
  set.add(listener);
  return () => {
    set.delete(listener);
    if (set.size === 0) entryListeners.delete(threadId);
  };
}

export function subscribeThreadPrRefsInvalidation(
  threadId: string,
  listener: () => void,
): () => void {
  let set = refsInvalidationListeners.get(threadId);
  if (!set) {
    set = new Set();
    refsInvalidationListeners.set(threadId, set);
  }
  set.add(listener);
  return () => {
    set.delete(listener);
    if (set.size === 0) refsInvalidationListeners.delete(threadId);
  };
}

export function subscribeDevicePrStatusChanges(
  deviceId: string,
  listener: (status: PrStatusResult) => void,
): () => void {
  let set = deviceStatusListeners.get(deviceId);
  if (!set) {
    set = new Set();
    deviceStatusListeners.set(deviceId, set);
  }
  set.add(listener);
  return () => {
    set.delete(listener);
    if (set.size === 0) deviceStatusListeners.delete(deviceId);
  };
}

export function subscribeAllDevicePrStatusChanges(
  listener: (deviceId: string, status: PrStatusResult) => void,
): () => void {
  allDeviceStatusListeners.add(listener);
  return () => {
    allDeviceStatusListeners.delete(listener);
  };
}

function notifyDeviceStatusListeners(deviceId: string, status: PrStatusResult): void {
  const scoped = deviceStatusListeners.get(deviceId);
  if (scoped) {
    for (const listener of [...scoped]) listener(status);
  }
  for (const listener of [...allDeviceStatusListeners]) listener(deviceId, status);
}

export function subscribeAllPrRefsInvalidations(
  listener: (deviceId: string, sessionId: string) => void,
): () => void {
  allRefsInvalidationListeners.add(listener);
  return () => {
    allRefsInvalidationListeners.delete(listener);
  };
}

export function getThreadPrRefsInvalidationGen(threadId: string): number {
  return threadRefsInvalidationGen.get(threadId) ?? 0;
}

export function hasThreadPrPrewarmBypass(threadId: string): boolean {
  return threadPrewarmBypassGen.has(threadId);
}

export function clearThreadPrPrewarmBypass(threadId: string, coveredGen: number): void {
  const pendingGen = threadPrewarmBypassGen.get(threadId);
  if (pendingGen !== undefined && pendingGen <= coveredGen) {
    threadPrewarmBypassGen.delete(threadId);
  }
}

export function clearThreadPrReconnectPending(threadId: string, coveredGen: number): void {
  const pendingGen = pendingReconnectThreads.get(threadId);
  if (pendingGen !== undefined && pendingGen <= coveredGen) {
    pendingReconnectThreads.delete(threadId);
  }
}

export function rearmThreadPrReconnectIfExpired(threadId: string): void {
  const cached = threadPrCache.entries.get(threadId);
  if (!cached?.expired) return;
  const gen = threadRefsInvalidationGen.get(threadId) ?? refsInvalidationSeq;
  setBoundedMap(pendingReconnectThreads, threadId, gen, MAX_PUSH_SEQ_ENTRIES);
}

export function expireThreadPrStatus(threadId: string): number {
  refsInvalidationSeq += 1;
  setBoundedMap(threadRefsInvalidationGen, threadId, refsInvalidationSeq, MAX_PUSH_SEQ_ENTRIES);
  const cached = threadPrCache.entries.get(threadId);
  if (cached) cached.expired = true;
  return refsInvalidationSeq;
}

function markReconnectExpired(threadId: string): void {
  const gen = expireThreadPrStatus(threadId);
  setBoundedMap(threadPrewarmBypassGen, threadId, gen, MAX_PUSH_SEQ_ENTRIES);
  setBoundedMap(pendingReconnectThreads, threadId, gen, MAX_PUSH_SEQ_ENTRIES);
}

function expireAllThreadPrStatuses(): void {
  const threadIds = new Set<string>();
  for (const threadId of threadPrCache.entries.keys()) threadIds.add(threadId);
  for (const threadId of entryListeners.keys()) threadIds.add(threadId);
  for (const threadId of refsInvalidationListeners.keys()) threadIds.add(threadId);
  for (const threadId of threadIds) {
    markReconnectExpired(threadId);
  }
}

function expireDeviceThreadPrStatuses(deviceId: string): void {
  const threadIds = new Set<string>();
  for (const threadId of threadPrCache.entries.keys()) {
    if (parseThreadKey(threadId)?.executorId === deviceId) threadIds.add(threadId);
  }
  for (const threadId of entryListeners.keys()) {
    if (parseThreadKey(threadId)?.executorId === deviceId) threadIds.add(threadId);
  }
  for (const threadId of refsInvalidationListeners.keys()) {
    if (parseThreadKey(threadId)?.executorId === deviceId) threadIds.add(threadId);
  }
  for (const threadId of threadIds) {
    markReconnectExpired(threadId);
  }
}

function markPeerDisconnected(deviceId: string): void {
  if (disconnectedPeers.has(deviceId)) {
    disconnectedPeers.delete(deviceId);
  } else if (disconnectedPeers.size >= MAX_TRACKED_PEERS) {
    const oldest = disconnectedPeers.values().next().value;
    if (oldest !== undefined) disconnectedPeers.delete(oldest);
  }
  disconnectedPeers.add(deviceId);
}

function markPeerLinked(deviceId: string): void {
  if (linkedPeers.has(deviceId)) {
    linkedPeers.delete(deviceId);
  } else if (linkedPeers.size >= MAX_TRACKED_PEERS) {
    const oldest = linkedPeers.values().next().value;
    if (oldest !== undefined) linkedPeers.delete(oldest);
  }
  linkedPeers.add(deviceId);
}

function clearDeviceReconnectState(deviceId: string): void {
  disconnectedPeers.delete(deviceId);
  linkedPeers.delete(deviceId);
  for (const threadId of [...pendingReconnectThreads.keys()]) {
    if (parseThreadKey(threadId)?.executorId === deviceId) {
      pendingReconnectThreads.delete(threadId);
    }
  }
}

function notifyReconnectReread(deviceId?: string): void {
  for (const [threadId] of [...pendingReconnectThreads]) {
    const parsed = parseThreadKey(threadId);
    if (!parsed) {
      pendingReconnectThreads.delete(threadId);
      continue;
    }
    if (deviceId !== undefined) {
      if (parsed.executorId !== deviceId) continue;
    } else if (disconnectedPeers.has(parsed.executorId)) {
      continue;
    }
    const listeners = refsInvalidationListeners.get(threadId);
    if (!listeners || listeners.size === 0) continue;
    pendingReconnectThreads.delete(threadId);
    for (const listener of [...allRefsInvalidationListeners]) {
      listener(parsed.executorId, parsed.sessionId);
    }
    for (const listener of [...listeners]) listener();
  }
}

export function notifyPrRefsChanged(deviceId: string, sessionId: string): void {
  const threadId = makeThreadKey(deviceId, sessionId);
  const gen = expireThreadPrStatus(threadId);
  setBoundedMap(threadPrewarmBypassGen, threadId, gen, MAX_PUSH_SEQ_ENTRIES);
  for (const listener of [...allRefsInvalidationListeners]) {
    listener(deviceId, sessionId);
  }
  const listeners = refsInvalidationListeners.get(threadId);
  if (!listeners) return;
  for (const listener of [...listeners]) listener();
}

function recordLatestDeviceStatus(
  deviceId: string,
  status: PrStatusResult,
  source: DevicePrStatusSource = 'push',
): boolean {
  if (!status.ok && status.reason !== 'not-found') return false;
  const fromPush = source === 'push';
  const seqKey = devicePrKey(deviceId, prStatusKey(status));
  const existing = latestDeviceStatuses.get(seqKey);
  if (
    !fromPush &&
    (isStalePrStatusByObservedAt(existing?.status, status) ||
      isMergedPrStatusRegression(existing?.status, status))
  ) {
    return false;
  }
  const changed = !samePrStatus(existing?.status, status);
  const contentChanged =
    !existing || prStatusContentDigest(existing.status) !== prStatusContentDigest(status);
  const nextSource: DevicePrStatusSource =
    fromPush || (existing?.source === 'push' && !contentChanged)
      ? 'push'
      : source === 'card' && existing?.source === 'poll' && !contentChanged
        ? 'poll'
        : source;
  setBoundedMap(
    latestDeviceStatuses,
    seqKey,
    {
      deviceId,
      status,
      source: nextSource,
    },
    MAX_PUSH_SEQ_ENTRIES,
  );
  return changed;
}

function isMergedAgainstTrackedEntries(deviceId: string, prKey: string): boolean {
  const latest = latestDeviceStatuses.get(devicePrKey(deviceId, prKey))?.status;
  if (latest?.ok && latest.status === 'merged') return true;
  for (const [threadId, cached] of threadPrCache.entries) {
    if (parseThreadKey(threadId)?.executorId !== deviceId) continue;
    for (const row of cached.entries) {
      if (prStatusKey(row.ref) !== prKey) continue;
      if (row.status?.ok && row.status.status === 'merged') return true;
    }
  }
  return false;
}

function isStaleAgainstTrackedEntries(
  deviceId: string,
  prKey: string,
  status: PrStatusResult,
): boolean {
  if (!status.ok || typeof status.observedAt !== 'number') return false;
  const latest = latestDeviceStatuses.get(devicePrKey(deviceId, prKey));
  if (isStalePrStatusByObservedAt(latest?.status, status)) return true;
  for (const [threadId, cached] of threadPrCache.entries) {
    if (parseThreadKey(threadId)?.executorId !== deviceId) continue;
    for (const row of cached.entries) {
      if (prStatusKey(row.ref) !== prKey) continue;
      if (isStalePrStatusByObservedAt(row.status, status)) return true;
    }
  }
  return false;
}

function updateEntriesWithStatus(
  deviceId: string,
  status: PrStatusResult,
  options?: {
    excludeThreadId?: string;
    source?: DevicePrStatusSource;
    recordPush?: 'always' | 'if-changed' | false;
    now?: number;
  },
): boolean {
  if (!status.ok && status.reason !== 'not-found') return false;
  const prKey = prStatusKey(status);
  const now = options?.now ?? Date.now();
  const source: DevicePrStatusSource = options?.source ?? 'push';
  const fromPush = source === 'push';
  const latestChanged = recordLatestDeviceStatus(deviceId, status, source);
  let anyChanged = false;
  for (const [threadId, cached] of threadPrCache.entries) {
    if (threadId === options?.excludeThreadId) continue;
    if (parseThreadKey(threadId)?.executorId !== deviceId) continue;
    const applied = applyPrStatusToEntries(cached.entries, status, now, {
      fromPush,
    });
    if (!applied.changed) continue;
    cached.entries = applied.entries;
    notifyThreadPrEntries(threadId);
    anyChanged = true;
  }
  if (
    options?.recordPush === 'always' ||
    (options?.recordPush === 'if-changed' && (anyChanged || latestChanged))
  ) {
    pushSeq += 1;
    setBoundedMap(lastPushSeq, devicePrKey(deviceId, prKey), pushSeq, MAX_PUSH_SEQ_ENTRIES);
  }
  return anyChanged;
}

export function applyDevicePrStatus(
  deviceId: string,
  status: PrStatusResult,
  options?: { notifyDeviceListeners?: boolean; source?: 'push' | 'card'; now?: number },
): { accepted: boolean; changed: boolean } {
  if (!status.ok && status.reason !== 'not-found') {
    return { accepted: false, changed: false };
  }
  const prKey = prStatusKey(status);
  const seqKey = devicePrKey(deviceId, prKey);
  const source: 'push' | 'card' = options?.source === 'card' ? 'card' : 'push';
  const fromPush = source === 'push';
  if (fromPush) {
    if (
      status.ok &&
      status.status !== 'merged' &&
      isMergedAgainstTrackedEntries(deviceId, prKey)
    ) {
      return { accepted: false, changed: false };
    }
    const prevPushObservedAt = lastPushObservedAt.get(seqKey)?.observedAt;
    const latestAuth = readLatestAuthoritativeDevicePrStatus(deviceId, prKey);
    const mergedUpgrade =
      status.ok &&
      status.status === 'merged' &&
      (!latestAuth?.ok || latestAuth.status !== 'merged');
    if (
      status.ok &&
      typeof status.observedAt === 'number' &&
      ((prevPushObservedAt !== undefined && status.observedAt < prevPushObservedAt) ||
        (!mergedUpgrade && isStalePrStatusByObservedAt(latestAuth, status)))
    ) {
      return { accepted: false, changed: false };
    }
    if (status.ok && typeof status.observedAt === 'number') {
      setBoundedMap(
        lastPushObservedAt,
        seqKey,
        { deviceId, observedAt: status.observedAt },
        MAX_PUSH_SEQ_ENTRIES,
      );
    }
  } else {
    if (latestDeviceStatuses.get(seqKey)?.source === 'push') {
      return { accepted: false, changed: false };
    }
    if (
      status.ok &&
      status.status !== 'merged' &&
      isMergedAgainstTrackedEntries(deviceId, prKey)
    ) {
      return { accepted: false, changed: false };
    }
    if (isStaleAgainstTrackedEntries(deviceId, prKey, status)) {
      return { accepted: false, changed: false };
    }
  }
  const changed = updateEntriesWithStatus(deviceId, status, {
    source,
    recordPush: fromPush ? 'always' : false,
    now: options?.now,
  });
  const shouldNotify = options?.notifyDeviceListeners ?? fromPush;
  if (shouldNotify) {
    notifyDeviceStatusListeners(deviceId, status);
  }
  return { accepted: true, changed };
}

export function recordPolledPrStatus(
  deviceId: string,
  sourceThreadId: string,
  status: PrStatusResult,
  prevThreadStatus: PrStatusResult | null,
  now: number = Date.now(),
): void {
  if (!status.ok && status.reason !== 'not-found') return;
  const prKey = prStatusKey(status);
  if (
    isStaleAgainstTrackedEntries(deviceId, prKey, status) ||
    (status.ok && status.status !== 'merged' && isMergedAgainstTrackedEntries(deviceId, prKey))
  ) {
    return;
  }
  const latestEntryBefore = latestDeviceStatuses.get(devicePrKey(deviceId, prKey));
  const latestBefore = latestEntryBefore?.status;
  const promotedFromCard = latestEntryBefore?.source === 'card';
  recordLatestDeviceStatus(deviceId, status, 'poll');
  if (
    !promotedFromCard &&
    (samePrStatus(prevThreadStatus, status) || samePrStatus(latestBefore, status))
  ) {
    return;
  }
  if (!samePrStatus(prevThreadStatus, status) && !samePrStatus(latestBefore, status)) {
    updateEntriesWithStatus(deviceId, status, {
      excludeThreadId: sourceThreadId,
      source: 'poll',
      recordPush: false,
      now,
    });
  }
  notifyDeviceStatusListeners(deviceId, status);
}

export function syncGhostCardPrStatuses(
  deviceId: string,
  sessionId: string,
  blocks: readonly RemoteResourceBlock[] | undefined,
  skipPrKeys?: ReadonlySet<string>,
): void {
  if (!blocks || blocks.length === 0) return;
  const threadId = makeThreadKey(deviceId, sessionId);
  const threadTracked =
    threadPrCache.entries.has(threadId) ||
    (entryListeners.get(threadId)?.size ?? 0) > 0 ||
    (refsInvalidationListeners.get(threadId)?.size ?? 0) > 0;
  const getThreadRow = (prKey: string) =>
    threadPrCache.entries.get(threadId)?.entries.find((row) => prStatusKey(row.ref) === prKey);
  const agreedPrKeys = new Set<string>();
  const refreshTriggers: Array<{ key: string; token: string }> = [];
  const appliedKeys = new Set<string>();

  for (const block of blocks) {
    if (block.primitive !== 'plugin-card-actions' || !isRecord(block.data)) continue;
    if (typeof block.data.supersededBy === 'string' && block.data.supersededBy.length > 0) continue;
    if (Array.isArray(block.data.prStatus)) {
      for (const slot of block.data.prStatus) {
        if (!isRecord(slot) || !slot.status) continue;
        const parsed = parsePushedPrStatusResult(slot.status);
        if (!parsed) continue;
        const prKey = prStatusKey(parsed);
        appliedKeys.add(prKey);
        const row = getThreadRow(prKey);
        if (skipPrKeys?.has(prKey)) {
          if (!row && threadTracked) {
            refreshTriggers.push({
              key: prKey,
              token: `missing:${prStatusContentDigest(parsed)}`,
            });
          }
          continue;
        }
        const outcome = applyDevicePrStatus(deviceId, parsed, { source: 'card' });
        if (!row) {
          if (threadTracked) {
            refreshTriggers.push({
              key: prKey,
              token: `missing:${prStatusContentDigest(parsed)}`,
            });
          }
          continue;
        }
        if (outcome.accepted) {
          agreedPrKeys.add(prKey);
          continue;
        }
        const currentStatus =
          row.status ?? latestDeviceStatuses.get(devicePrKey(deviceId, prKey))?.status ?? null;
        if (
          currentStatus &&
          prStatusContentDigest(currentStatus) === prStatusContentDigest(parsed)
        ) {
          agreedPrKeys.add(prKey);
          continue;
        }
        if (isStaleAgainstTrackedEntries(deviceId, prKey, parsed)) {
          continue;
        }
        const currentKind = currentStatus?.ok ? currentStatus.status : null;
        const nextKind = parsed.ok ? parsed.status : null;
        if (currentKind === 'merged' && nextKind !== null && nextKind !== 'merged') {
          continue;
        }
        refreshTriggers.push({
          key: prKey,
          token: `status:${prStatusContentDigest(parsed)}`,
        });
      }
    }
    if (Array.isArray(block.data.items)) {
      for (const item of block.data.items) {
        if (!isRecord(item) || typeof item.url !== 'string' || typeof item.prState !== 'string') {
          continue;
        }
        if (!VALID_CARD_PR_STATES.has(item.prState)) continue;
        const prKey = qualifiedCardPrKey(cardPrLinkKey(item.url) ?? null);
        if (!prKey || appliedKeys.has(prKey)) continue;
        const prState = item.prState as PrStatusKind;
        const row = getThreadRow(prKey);
        if (skipPrKeys?.has(prKey)) {
          if (!row && threadTracked) {
            refreshTriggers.push({ key: prKey, token: `missing:${prState}` });
          }
          continue;
        }
        if (row) {
          const currentState = row.status?.ok ? row.status.status : null;
          if (currentState === prState) {
            agreedPrKeys.add(prKey);
          } else if (!(currentState === 'merged' && prState !== 'merged')) {
            refreshTriggers.push({ key: prKey, token: `state:${prState}` });
          }
        } else if (threadTracked) {
          refreshTriggers.push({ key: prKey, token: `missing:${prState}` });
        }
      }
    }
  }

  const refreshTriggerKeys = new Set(refreshTriggers.map((trigger) => trigger.key));
  for (const prKey of agreedPrKeys) {
    if (!refreshTriggerKeys.has(prKey)) {
      lastCardSyncTrigger.delete(cardSyncKey(deviceId, sessionId, prKey));
    }
  }
  if (refreshTriggers.length === 0) return;
  let anyNewTrigger = false;
  for (const { key, token } of refreshTriggers) {
    const triggerKey = cardSyncKey(deviceId, sessionId, key);
    if (lastCardSyncTrigger.get(triggerKey)?.state === token) continue;
    setBoundedMap(lastCardSyncTrigger, triggerKey, { deviceId, state: token }, MAX_CARD_SYNC_ENTRIES);
    anyNewTrigger = true;
  }
  if (!anyNewTrigger) return;
  notifyPrRefsChanged(deviceId, sessionId);
}

export function observePrPushRuntimeEvent(
  event: NaraRuntimeEvent,
  dataOwnerIdOverride?: string | null,
): PrPushObserveResult {
  if (event.type !== 'remote-push' || !isRecord(event.data)) {
    return { handled: false, accepted: false };
  }
  const channel = typeof event.data.channel === 'string' ? event.data.channel : '';
  if (channel !== PR_STATUS_CHANGED_CHANNEL && channel !== PR_REFS_CHANGED_CHANNEL) {
    return { handled: false, accepted: false };
  }
  const deviceId = typeof event.data.deviceId === 'string' ? event.data.deviceId : '';
  if (!deviceId || isScopedPeer(deviceId)) {
    return { handled: true, accepted: false };
  }
  if (channel === PR_STATUS_CHANGED_CHANNEL) {
    const parsed = parsePushedPrStatusResult(event.data.payload);
    if (!parsed) return { handled: true, accepted: false };
    if (!acceptPrPushOwnerStamp(deviceId, event.data.ownerStamp, dataOwnerIdOverride)) {
      return { handled: true, accepted: false };
    }
    const outcome = applyDevicePrStatus(deviceId, parsed, { source: 'push' });
    return { handled: true, accepted: outcome.accepted };
  }
  const parsed = parsePrRefsChangedPayload(event.data.payload);
  if (!parsed) return { handled: true, accepted: false };
  if (!acceptPrPushOwnerStamp(deviceId, event.data.ownerStamp, dataOwnerIdOverride)) {
    return { handled: true, accepted: false };
  }
  notifyPrRefsChanged(deviceId, parsed.sessionId);
  return {
    handled: true,
    accepted: true,
    invalidatedPrRefs: { deviceId, sessionId: parsed.sessionId },
  };
}

function currentEpoch(deviceId: string): string {
  return `${threadPrCache.scope.generation}:${linkEpochs.get(deviceId) ?? evictionFloor}`;
}

function bumpDeviceEpoch(deviceId: string): void {
  if (linkEpochs.has(deviceId)) {
    linkEpochs.delete(deviceId);
  } else if (linkEpochs.size >= MAX_TRACKED_PEERS) {
    const oldest = linkEpochs.entries().next().value;
    if (oldest) {
      const [evictedId] = oldest;
      linkEpochs.delete(evictedId);
      peerMeta.delete(evictedId);
      unsupported.delete(evictedId);
      statusUnsupportedThreadsByPeer.delete(evictedId);
      recovering.delete(evictedId);
      resetPrPushOwnerFence(evictedId);
      clearDevicePushState(evictedId);
      clearDeviceReconnectState(evictedId);
      nextEpochSeq += 1;
      evictionFloor = nextEpochSeq;
    }
  }
  nextEpochSeq += 1;
  linkEpochs.set(deviceId, nextEpochSeq);
}

function invalidateDevice(deviceId: string): boolean {
  peerMeta.delete(deviceId);
  bumpDeviceEpoch(deviceId);
  resetPrPushOwnerFence(deviceId);
  clearDevicePushState(deviceId);
  const heldChannel = unsupported.delete(deviceId);
  const heldStatus = statusUnsupportedThreadsByPeer.delete(deviceId);
  return heldChannel || heldStatus;
}

function setPeerMeta(deviceId: string, meta: PeerMeta): void {
  if (peerMeta.has(deviceId)) {
    peerMeta.delete(deviceId);
  } else if (peerMeta.size >= MAX_TRACKED_PEERS) {
    const oldestPeerId = peerMeta.keys().next().value;
    if (oldestPeerId !== undefined) invalidateDevice(oldestPeerId);
  }
  peerMeta.set(deviceId, meta);
}

function notifyReset(deviceId: string): void {
  for (const listener of [...resetListeners]) listener(deviceId);
}

function linkAcceptOfferKey(allowlistHash: unknown, capabilities: unknown): string {
  const hash = typeof allowlistHash === 'string' ? allowlistHash : null;
  const caps = Array.isArray(capabilities)
    ? capabilities.filter((item): item is string => typeof item === 'string').sort()
    : [];
  return JSON.stringify([hash, caps]);
}

function readVersion(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

export function observePrReadRuntimeEvent(event: NaraRuntimeEvent): boolean {
  if (event.type === 'auth') {
    const region = typeof event.data.region === 'string' ? event.data.region.trim() : '';
    const userId = typeof event.data.user?.id === 'string' ? event.data.user.id.trim() : '';
    const nextScope = event.data.authenticated && region && userId ? `${region}:${userId}` : null;
    const nextOwnerId = event.data.authenticated && userId ? userId : null;
    if (!event.data.authenticated || (currentAuthScope !== null && currentAuthScope !== nextScope)) {
      clearThreadPrStatusCache();
    }
    currentAuthScope = nextScope;
    currentDataOwnerId = nextOwnerId;
    return false;
  }
  if (event.type === 'status') {
    const nextStatus =
      event.data && typeof event.data === 'object'
        ? (event.data as { status?: unknown }).status
        : undefined;
    if (nextStatus !== 'online') {
      linkedPeers.clear();
      expireAllThreadPrStatuses();
      resetPrPushOwnerFence();
      clearDevicePushState();
    } else {
      notifyReconnectReread();
    }
    return false;
  }
  if (event.type === 'runner-removed') {
    const deviceId =
      event.data && typeof event.data === 'object'
        ? (event.data as { deviceId?: unknown }).deviceId
        : undefined;
    if (typeof deviceId === 'string' && deviceId) {
      resetPrPushOwnerFence(deviceId);
      clearDevicePushState(deviceId);
      clearDeviceReconnectState(deviceId);
    }
    return false;
  }
  if (event.type === 'remote-push') {
    observePrPushRuntimeEvent(event);
    return false;
  }
  if (event.type !== 'link-accept' && event.type !== 'link-closed' && event.type !== 'presence') {
    return false;
  }
  const data = event.data as {
    deviceId?: unknown;
    online?: unknown;
    remoteControlEnabled?: unknown;
    becameConnectable?: unknown;
    appVersion?: unknown;
    allowlistHash?: unknown;
    capabilities?: unknown;
  } | null;
  if (!data || typeof data.deviceId !== 'string' || !data.deviceId) return false;
  const deviceId = data.deviceId;
  const version = readVersion(data.appVersion);
  if (event.type === 'link-accept') {
    disconnectedPeers.delete(deviceId);
    const hasOfferFields = data.allowlistHash !== undefined || data.capabilities !== undefined;
    const offer = linkAcceptOfferKey(data.allowlistHash, data.capabilities);
    const existing = peerMeta.get(deviceId);
    const hadPriorLinkAccept = linkedPeers.has(deviceId);
    markPeerLinked(deviceId);
    const bareAccept = !hasOfferFields && version === undefined;
    const offerChanged = !existing || existing.offer === undefined || existing.offer !== offer;
    const versionChanged =
      existing !== undefined &&
      version !== undefined &&
      existing.version !== undefined &&
      existing.version !== version;
    const nextMeta: PeerMeta = {
      ...(version !== undefined ? { version } : existing?.version !== undefined ? { version: existing.version } : {}),
      offer,
    };
    if (hadPriorLinkAccept) {
      expireDeviceThreadPrStatuses(deviceId);
    }
    if (!bareAccept && !offerChanged && !versionChanged) {
      resetPrPushOwnerFence(deviceId);
      clearDevicePushState(deviceId);
      setPeerMeta(deviceId, nextMeta);
      notifyReconnectReread(deviceId);
      return false;
    }
    const held = invalidateDevice(deviceId);
    if (!bareAccept) setPeerMeta(deviceId, nextMeta);
    if (held) recovering.add(deviceId);
    if (held || recovering.delete(deviceId)) notifyReset(deviceId);
    notifyReconnectReread(deviceId);
    return true;
  }
  if (event.type === 'link-closed') {
    linkedPeers.delete(deviceId);
    markPeerDisconnected(deviceId);
    expireDeviceThreadPrStatuses(deviceId);
    const held = invalidateDevice(deviceId);
    if (held) {
      recovering.add(deviceId);
      notifyReset(deviceId);
    }
    return true;
  }
  const connectable = Boolean(data.online && data.remoteControlEnabled);
  if (!connectable) {
    linkedPeers.delete(deviceId);
    markPeerDisconnected(deviceId);
    expireDeviceThreadPrStatuses(deviceId);
    const held = invalidateDevice(deviceId);
    if (held) recovering.add(deviceId);
    return true;
  }
  if (data.becameConnectable) {
    disconnectedPeers.delete(deviceId);
    const held = invalidateDevice(deviceId);
    if (version !== undefined) setPeerMeta(deviceId, { version });
    if (held || recovering.delete(deviceId)) notifyReset(deviceId);
    notifyReconnectReread(deviceId);
    return true;
  }
  if (version !== undefined) {
    const existing = peerMeta.get(deviceId);
    if (existing?.version !== undefined && existing.version !== version) {
      const held = invalidateDevice(deviceId);
      setPeerMeta(deviceId, { version });
      if (held || recovering.delete(deviceId)) notifyReset(deviceId);
      return true;
    }
    setPeerMeta(deviceId, { ...existing, version });
  }
  return false;
}

export function observePrReadSubscribedEvent(event: NaraRuntimeEvent): void {
  if (event === suppressedEvent) return;
  observePrReadRuntimeEvent(event);
}

export function runWhileSuppressingPrReadEvent(event: NaraRuntimeEvent, fn: () => void): void {
  const previous = suppressedEvent;
  suppressedEvent = event;
  try {
    fn();
  } finally {
    suppressedEvent = previous;
  }
}

export function devicePrReadLinkEpoch(deviceId: string): string {
  return currentEpoch(deviceId);
}

export function isDevicePrReadUnsupported(deviceId: string, kind: PrReadKind): boolean {
  return unsupported.get(deviceId)?.has(kind) === true;
}

export function noteDevicePrReadFailure(
  deviceId: string,
  kind: PrReadKind,
  error: unknown,
  linkEpoch: string,
): boolean {
  if (linkEpoch !== currentEpoch(deviceId) || !isPrReadUnsupportedError(error, CHANNEL_BY_KIND[kind])) {
    return false;
  }
  let kinds = unsupported.get(deviceId);
  if (kinds) {
    unsupported.delete(deviceId);
  } else {
    if (unsupported.size >= MAX_TRACKED_PEERS) {
      const oldestDeviceId = unsupported.keys().next().value;
      if (oldestDeviceId !== undefined) invalidateDevice(oldestDeviceId);
    }
    kinds = new Set<PrReadKind>();
  }
  kinds.add(kind);
  unsupported.set(deviceId, kinds);
  return true;
}

export function noteDevicePrReadSuccess(deviceId: string, kind: PrReadKind, linkEpoch: string): void {
  if (linkEpoch !== currentEpoch(deviceId)) return;
  const kinds = unsupported.get(deviceId);
  if (!kinds) return;
  kinds.delete(kind);
  if (kinds.size === 0) unsupported.delete(deviceId);
}

export function setDevicePrStatusUnsupportedObservation(
  deviceId: string,
  threadId: string,
  hasUnsupported: boolean,
  linkEpoch: string,
): void {
  if (linkEpoch !== currentEpoch(deviceId)) return;
  const existing = statusUnsupportedThreadsByPeer.get(deviceId);
  if (!hasUnsupported) {
    if (!existing) return;
    existing.delete(threadId);
    if (existing.size === 0) statusUnsupportedThreadsByPeer.delete(deviceId);
    return;
  }
  let threads = existing;
  if (threads) {
    statusUnsupportedThreadsByPeer.delete(deviceId);
  } else {
    if (statusUnsupportedThreadsByPeer.size >= MAX_TRACKED_PEERS) {
      const oldestDeviceId = statusUnsupportedThreadsByPeer.keys().next().value;
      if (oldestDeviceId !== undefined) invalidateDevice(oldestDeviceId);
    }
    threads = new Set<string>();
  }
  if (threads.has(threadId)) {
    threads.delete(threadId);
  } else if (threads.size >= MAX_UNSUPPORTED_THREADS_PER_PEER) {
    const oldestThreadId = threads.keys().next().value;
    if (oldestThreadId !== undefined) threads.delete(oldestThreadId);
  }
  threads.add(threadId);
  statusUnsupportedThreadsByPeer.set(deviceId, threads);
}

export function addPrReadSupportResetListener(listener: (executorId: string) => void): () => void {
  resetListeners.add(listener);
  return () => resetListeners.delete(listener);
}

export function prReadRefusalError(channel: PrReadChannel): Error & { code: 'CHANNEL_NOT_ALLOWED' } {
  return Object.assign(
    new Error(`[CHANNEL_NOT_ALLOWED] channel '${channel}' not allowed remotely`),
    { code: 'CHANNEL_NOT_ALLOWED' as const },
  );
}

export function clearThreadPrStatusCache(): void {
  const removedThreadIds = [...threadPrCache.entries.keys()];
  threadPrCache.entries.clear();
  threadPrCache.inflight.clear();
  threadPrCache.details.clear();
  threadPrCache.detailsInflight.clear();
  threadPrCache.unsupportedReads.clear();
  linkEpochs.clear();
  peerMeta.clear();
  statusUnsupportedThreadsByPeer.clear();
  recovering.clear();
  remotePrPushOwnerGen.clear();
  lastPushSeq.clear();
  lastPushObservedAt.clear();
  latestDeviceStatuses.clear();
  lastCardSyncTrigger.clear();
  threadRefsInvalidationGen.clear();
  threadPrewarmBypassGen.clear();
  pendingReconnectThreads.clear();
  disconnectedPeers.clear();
  linkedPeers.clear();
  pushSeq = 0;
  currentDataOwnerId = null;
  currentAuthScope = null;
  evictionFloor = 0;
  for (const threadId of removedThreadIds) {
    notifyThreadPrEntries(threadId);
  }
  threadPrCache.scope.reset();
}
