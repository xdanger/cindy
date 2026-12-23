import { useCallback, useSyncExternalStore } from 'react';
import { api } from './api';
import { isMaintenanceRetryError, toMaintenanceRetryWireMessage } from './codedError';
import type { StashedDraftAttachment } from './composerState';
import { extractErrorCode } from './net/channelErrors';
import { isTransientAgentNetMediaError } from './net/browserMedia';
import { isUncertainDeliveryError } from './net/tabSyncHub';
import {
  ATTACHMENT_LOST,
  dropLocalAttachment,
  holdOutboxAfter,
  isOutboxEntrySaved,
  isLocalAttachment,
  listOutbox,
  outboxCounts,
  readOutboxFiles,
  removeOutboxEntries,
  updateOutboxEntry,
  uploadLocalAttachment,
  type OutboxEntry,
} from './outbox';
import { INPUT_RETAINED_UNSENT_ERROR_CODE } from './runtimeErrorCodes';

const RETRY_DELAYS_MS = [1_000, 2_000, 5_000, 15_000, 30_000] as const;
const UNANSWERED_LIMIT = 5;

const LINK_ERROR_CODES = new Set([
  'NOT_CONNECTED',
  'DEVICE_OFFLINE',
  'DEVICE_LINK_UNAVAILABLE',
  'AGENT_NET_UNAVAILABLE',
  'AGENT_NET_MEDIA_PEER_UNAVAILABLE',
  'LINK_NOT_OPEN',
  'PEER_RESET',
  'CONTROLLER_NOT_STARTED',
  'LEADER_CHANGED_BEFORE_DISPATCH',
  'LEADER_TIMEOUT',
  'PROMOTED_TO_LEADER',
  'NO_CHANNEL',
  'INVOKE_TIMEOUT',
  'OUTBOX_NOT_READY',
]);

export interface OutboxRoute {
  ready: (entry: OutboxEntry) => boolean;
  send: (entry: OutboxEntry, stillWanted: () => boolean) => Promise<void>;
  asksBeforeRetry?: (entry: OutboxEntry) => boolean;
  target?: (entry: OutboxEntry) => string | null;
  withdraw?: (entry: OutboxEntry) => Promise<boolean | 'unconfirmed'>;
  describeError?: (error: unknown) => string;
  onStopped?: (entry: OutboxEntry) => void;
}

export interface TooLateWithdrawal {
  scope: string;
  id: string;
  entry: OutboxEntry;
}

type FallbackRoute = (scope: string, id: string) => OutboxRoute | null;

const conversationKey = (scope: string, id: string): string => `${scope}\u0000${id}`;

const routes = new Map<string, OutboxRoute[]>();
let fallbackRoute: FallbackRoute | null = null;
const draining = new Map<string, { again: boolean }>();
const sending = new Set<string>();
const sendingListeners = new Set<() => void>();
const paused = new Map<string, number>();
const tooLateListeners = new Set<(event: TooLateWithdrawal) => void>();
const attempts = new Map<string, { failures: number; unanswered: number; retryAt: number }>();
const timers = new Map<string, ReturnType<typeof setTimeout>>();

export const outboxNotReady = (): Error =>
  Object.assign(new Error('The conversation is not ready to send yet'), {
    code: 'OUTBOX_NOT_READY',
    uncertainDelivery: false,
  });

function setSending(clientId: string, active: boolean): void {
  if (active === sending.has(clientId)) return;
  if (active) sending.add(clientId);
  else sending.delete(clientId);
  for (const listener of [...sendingListeners]) listener();
}

export const isOutboxSending = (clientId: string): boolean => sending.has(clientId);

export function useOutboxSending(entries: readonly OutboxEntry[]): string {
  const subscribe = useCallback((listener: () => void) => {
    sendingListeners.add(listener);
    return () => void sendingListeners.delete(listener);
  }, []);
  const read = useCallback(
    () =>
      entries
        .filter((entry) => sending.has(entry.clientId))
        .map((entry) => entry.clientId)
        .join('\u0000'),
    [entries],
  );
  return useSyncExternalStore(subscribe, read, read);
}

export function onTooLateWithdrawal(listener: (event: TooLateWithdrawal) => void): () => void {
  tooLateListeners.add(listener);
  return () => void tooLateListeners.delete(listener);
}

const routeOf = (scope: string, id: string): OutboxRoute | null =>
  paused.has(conversationKey(scope, id))
    ? null
    : (routes.get(conversationKey(scope, id))?.at(-1) ?? fallbackRoute?.(scope, id) ?? null);

export function pauseOutbox(scope: string, id: string): () => void {
  const key = conversationKey(scope, id);
  paused.set(key, (paused.get(key) ?? 0) + 1);
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    const left = (paused.get(key) ?? 1) - 1;
    if (left > 0) paused.set(key, left);
    else paused.delete(key);
    kickOutbox(scope, id);
  };
}

export function registerOutboxRoute(scope: string, id: string, route: OutboxRoute): () => void {
  const key = conversationKey(scope, id);
  routes.set(key, [...(routes.get(key) ?? []), route]);
  kickOutbox(scope, id);
  return () => {
    const rest = (routes.get(key) ?? []).filter((entry) => entry !== route);
    if (rest.length > 0) routes.set(key, rest);
    else routes.delete(key);
    kickOutbox(scope, id);
  };
}

export function setFallbackOutboxRoute(resolve: FallbackRoute): () => void {
  fallbackRoute = resolve;
  return () => {
    if (fallbackRoute === resolve) fallbackRoute = null;
  };
}

export function isLinkError(error: unknown): boolean {
  if (isMaintenanceRetryError(error)) return true;
  const code = extractErrorCode(error);
  if (code && LINK_ERROR_CODES.has(code)) return true;
  const message = error instanceof Error ? error.message : String(error ?? '');
  return /^not connected\b|failed to fetch|networkerror|load failed/i.test(message);
}

const describe = (error: unknown): string =>
  isMaintenanceRetryError(error)
    ? toMaintenanceRetryWireMessage(error)
    : error instanceof Error
      ? error.message
      : String(error);

function discardUploads(scope: string, entry: OutboxEntry): void {
  for (const attachment of entry.attachments) {
    if (isLocalAttachment(attachment)) dropLocalAttachment(scope, attachment);
    else if (entry.group || attachment.pathOrigin !== 'desktop-host') {
      void Promise.resolve(api.discardUploadedAttachment(attachment)).catch(() => undefined);
    }
  }
}

function retryLater(scope: string, id: string, clientId: string, unanswered: boolean): number {
  const previous = attempts.get(clientId) ?? { failures: 0, unanswered: 0, retryAt: 0 };
  const delay = RETRY_DELAYS_MS[Math.min(previous.failures, RETRY_DELAYS_MS.length - 1)]!;
  const next = {
    failures: previous.failures + 1,
    unanswered: previous.unanswered + (unanswered ? 1 : 0),
    retryAt: Date.now() + delay,
  };
  attempts.set(clientId, next);
  scheduleDrain(scope, id, delay);
  return next.unanswered;
}

function scheduleDrain(scope: string, id: string, delay: number): void {
  const key = conversationKey(scope, id);
  clearTimeout(timers.get(key));
  timers.set(
    key,
    setTimeout(() => {
      timers.delete(key);
      kickOutbox(scope, id);
    }, delay),
  );
}

const find = (scope: string, id: string, clientId: string): OutboxEntry | undefined =>
  listOutbox(scope, id).find((entry) => entry.clientId === clientId);

const drop = (scope: string, id: string, clientId: string): void => {
  attempts.delete(clientId);
  removeOutboxEntries(scope, id, new Set([clientId]));
};

function fail(scope: string, id: string, clientId: string, patch: Partial<OutboxEntry>): void {
  attempts.delete(clientId);
  updateOutboxEntry(scope, id, clientId, { state: 'failed', ...patch });
  holdOutboxAfter(scope, id, clientId);
}

export async function readFilesToRestore(
  scope: string,
  id: string,
  entry: OutboxEntry,
): Promise<StashedDraftAttachment[] | null> {
  const read = await readOutboxFiles(scope, entry);
  const found = read.filter(({ file }) => file !== null);
  if (found.length === read.length || entry.reason === ATTACHMENT_LOST) return found;
  const latest = find(scope, id, entry.clientId);
  const missing = read.some(
    ({ file, uploaded }) =>
      !file && latest?.attachments.some((attachment) => attachment.path === uploaded.path),
  );
  if (missing && latest?.state !== 'withdrawn') {
    fail(scope, id, entry.clientId, { reason: ATTACHMENT_LOST });
  }
  return null;
}

async function settleWithdrawal(
  scope: string,
  id: string,
  route: OutboxRoute,
  entry: OutboxEntry,
): Promise<boolean> {
  let removed: boolean | 'unconfirmed';
  try {
    removed = (await route.withdraw?.(entry)) ?? false;
  } catch (error) {
    if (isLinkError(error) || extractErrorCode(error) !== 'WITHDRAWAL_UNCONFIRMED') {
      if (retryLater(scope, id, entry.clientId, !isLinkError(error)) < UNANSWERED_LIMIT) return false;
    }
    removed = false;
  }
  if (removed !== true) {
    if (!removed) holdOutboxAfter(scope, id, entry.clientId);
    for (const listener of [...tooLateListeners]) listener({ scope, id, entry });
  }
  drop(scope, id, entry.clientId);
  return true;
}

async function uploadPending(
  scope: string,
  id: string,
  entry: OutboxEntry,
): Promise<OutboxEntry | null> {
  let current: OutboxEntry | null = entry;
  for (const attachment of entry.attachments) {
    if (!isLocalAttachment(attachment)) continue;
    const uploaded = await uploadLocalAttachment(scope, entry.deviceId, attachment);
    const latest = find(scope, id, entry.clientId);
    if (latest?.state !== 'waiting') {
      void Promise.resolve(api.discardUploadedAttachment(uploaded)).catch(() => undefined);
      return null;
    }
    current = updateOutboxEntry(scope, id, entry.clientId, {
      attachments: latest.attachments.map((item) =>
        item.path === attachment.path ? uploaded : item,
      ),
    });
    if (isOutboxEntrySaved(scope, id, entry.clientId)) dropLocalAttachment(scope, attachment);
  }
  return current;
}

async function attempt(
  scope: string,
  id: string,
  route: OutboxRoute,
  entry: OutboxEntry,
): Promise<boolean> {
  const { clientId } = entry;
  if (entry.state === 'withdrawn') return settleWithdrawal(scope, id, route, entry);
  const uncertainBefore = entry.uncertain === true;
  if (uncertainBefore && !entry.approved && route.asksBeforeRetry?.(entry)) {
    fail(scope, id, clientId, { reason: '' });
    return false;
  }
  let dispatched = false;
  try {
    const uploaded = entry.attachments.some(isLocalAttachment)
      ? await uploadPending(scope, id, entry)
      : entry;
    if (!uploaded) return true;
    if (!routeOf(scope, id)?.ready(uploaded) || !route.ready(uploaded)) throw outboxNotReady();
    const ready = updateOutboxEntry(scope, id, clientId, {
      uncertain: true,
      approved: undefined,
      deviceId: route.target?.(uploaded) ?? uploaded.deviceId,
    });
    if (!ready) return true;
    dispatched = true;
    await route.send(
      ready,
      () => !paused.has(conversationKey(scope, id)) && find(scope, id, clientId)?.state === 'waiting',
    );
  } catch (error) {
    const latest = find(scope, id, clientId);
    if (!latest) return true;
    const code = extractErrorCode(error);
    const unanswered = dispatched && isUncertainDeliveryError(error);
    const uncertain = uncertainBefore || unanswered;
    if (latest.state === 'withdrawn') {
      if (!uncertain) {
        drop(scope, id, clientId);
        return true;
      }
      retryLater(scope, id, clientId, false);
      return false;
    }
    if (latest.state !== 'waiting') return true;
    if (code === 'CANCELLED_BY_STOP') {
      fail(scope, id, clientId, { uncertain, reason: '' });
      route.onStopped?.({ ...latest, state: 'failed', uncertain });
      return false;
    }
    if (code === INPUT_RETAINED_UNSENT_ERROR_CODE) {
      fail(scope, id, clientId, { uncertain, hostKept: true, reason: '' });
      return false;
    }
    const uploadInterrupted = !dispatched && isTransientAgentNetMediaError(error);
    if (unanswered || uploadInterrupted || isLinkError(error)) {
      if (retryLater(scope, id, clientId, unanswered || uploadInterrupted) < UNANSWERED_LIMIT) {
        updateOutboxEntry(scope, id, clientId, {
          uncertain,
          approved: unanswered ? undefined : entry.approved,
        });
        return false;
      }
      fail(scope, id, clientId, { uncertain, reason: '' });
      return false;
    }
    fail(scope, id, clientId, {
      uncertain,
      reason: code === ATTACHMENT_LOST ? ATTACHMENT_LOST : (route.describeError ?? describe)(error),
    });
    return false;
  }
  if (find(scope, id, clientId)?.state !== 'withdrawn') drop(scope, id, clientId);
  for (const attachment of entry.attachments) dropLocalAttachment(scope, attachment);
  return true;
}

async function drain(scope: string, id: string): Promise<void> {
  for (;;) {
    const entries = listOutbox(scope, id);
    const next = entries.findIndex((entry) => entry.state !== 'failed');
    const head = entries[next];
    if (!head) return;
    const route = routeOf(scope, id);
    if (!route?.ready(head)) return;
    const unanswered = entries.slice(0, next).findLast((entry) => entry.uncertain);
    if (unanswered && route.asksBeforeRetry?.(head)) {
      holdOutboxAfter(scope, id, unanswered.clientId);
      return;
    }
    const wait = (attempts.get(head.clientId)?.retryAt ?? 0) - Date.now();
    if (wait > 0) {
      scheduleDrain(scope, id, wait);
      return;
    }
    setSending(head.clientId, true);
    let settled: boolean;
    try {
      settled = await attempt(scope, id, route, head);
    } finally {
      setSending(head.clientId, false);
    }
    if (!settled) return;
  }
}

const conversationLock = (scope: string, id: string): string =>
  `nara-outbox:${conversationKey(scope, id)}`;

const lockManager = (): LockManager | undefined =>
  typeof navigator === 'undefined' ? undefined : navigator.locks;

export function withConversationLock(
  scope: string,
  id: string,
  run: () => Promise<void>,
): Promise<void> {
  const locks = lockManager();
  return locks ? locks.request(conversationLock(scope, id), run) : run();
}

export function ifConversationIdle(scope: string, id: string, run: () => void): void {
  const locks = lockManager();
  if (!locks) {
    run();
    return;
  }
  void locks
    .request(conversationLock(scope, id), { ifAvailable: true }, (lock) => {
      if (lock) run();
    })
    .catch(() => undefined);
}

export function kickOutbox(scope: string, id: string): void {
  if (!scope || !id) return;
  const key = conversationKey(scope, id);
  const running = draining.get(key);
  if (running) {
    running.again = true;
    return;
  }
  const head = listOutbox(scope, id).find((entry) => entry.state !== 'failed');
  if (!head || !routeOf(scope, id)?.ready(head)) return;
  const state = { again: false };
  draining.set(key, state);
  void withConversationLock(scope, id, () => drain(scope, id))
    .catch(() => undefined)
    .finally(() => {
      draining.delete(key);
      if (state.again) kickOutbox(scope, id);
    });
}

export function kickAllOutboxes(scope: string): void {
  for (const [id, count] of outboxCounts(scope)) kickOutbox(count.scope, id);
}

export function resumeOutbox(scope: string): void {
  for (const state of attempts.values()) state.retryAt = 0;
  kickAllOutboxes(scope);
}

export function withdrawOutboxEntry(
  scope: string,
  id: string,
  clientId: string,
  { discard = false }: { discard?: boolean } = {},
): OutboxEntry | null {
  const entry = find(scope, id, clientId);
  if (!entry || entry.state === 'withdrawn') return null;
  const mayHaveArrived = !entry.hostKept && entry.uncertain === true;
  if (mayHaveArrived) {
    attempts.delete(clientId);
    updateOutboxEntry(scope, id, clientId, { state: 'withdrawn' });
  } else {
    drop(scope, id, clientId);
    if (discard && !entry.hostKept) discardUploads(scope, entry);
  }
  kickOutbox(scope, id);
  return entry;
}
