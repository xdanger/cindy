import type { PrDetails } from '@cindy/maker-shared';
import { AsyncScope, SingleFlight } from './asyncPrimitives';
import type { NaraRuntimeEvent } from './net/runtimeContract';
import {
  isPrReadUnsupportedError,
  type PrReadChannel,
  type PrReadKind,
  type ThreadPrEntry,
} from './prStatus';

const MAX_TRACKED_PEERS = 256;
export const MAX_UNSUPPORTED_THREADS_PER_PEER = 64;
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

export interface CachedThreadPrs {
  entries: ThreadPrEntry[];
  fetchedAt: number;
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
let nextEpochSeq = 0;
let evictionFloor = 0;
let suppressedEvent: NaraRuntimeEvent | null = null;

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
    const hasOfferFields = data.allowlistHash !== undefined || data.capabilities !== undefined;
    const offer = linkAcceptOfferKey(data.allowlistHash, data.capabilities);
    const existing = peerMeta.get(deviceId);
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
    if (!bareAccept && !offerChanged && !versionChanged) {
      setPeerMeta(deviceId, nextMeta);
      return false;
    }
    const held = invalidateDevice(deviceId);
    if (!bareAccept) setPeerMeta(deviceId, nextMeta);
    if (held) recovering.add(deviceId);
    if (held || recovering.delete(deviceId)) notifyReset(deviceId);
    return true;
  }
  if (event.type === 'link-closed') {
    const held = invalidateDevice(deviceId);
    if (held) {
      recovering.add(deviceId);
      notifyReset(deviceId);
    }
    return true;
  }
  const connectable = Boolean(data.online && data.remoteControlEnabled);
  if (!connectable) {
    const held = invalidateDevice(deviceId);
    if (held) recovering.add(deviceId);
    return true;
  }
  if (data.becameConnectable) {
    const held = invalidateDevice(deviceId);
    if (version !== undefined) setPeerMeta(deviceId, { version });
    if (held || recovering.delete(deviceId)) notifyReset(deviceId);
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
  threadPrCache.entries.clear();
  threadPrCache.inflight.clear();
  threadPrCache.details.clear();
  threadPrCache.detailsInflight.clear();
  threadPrCache.unsupportedReads.clear();
  linkEpochs.clear();
  peerMeta.clear();
  statusUnsupportedThreadsByPeer.clear();
  recovering.clear();
  evictionFloor = 0;
  threadPrCache.scope.reset();
}
