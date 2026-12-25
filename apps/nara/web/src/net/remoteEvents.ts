import {
  MODEL_FAVORITES_CHANGED,
  parseRemoteResourceChangedPayload,
  REMOTE_RESOURCE_CHANGED_CHANNEL,
  SESSION_SYNC_CHANNEL,
  type RemoteResourceRef,
} from '@cindy/device-link';
import {
  normalizeTaskTags,
  type createHostTurnTracker,
  type HostTurnObservation,
  type TaskTag,
} from '@cindy/maker-shared';
import { parseAutoRunStartedAt } from '@cindy/maker-shared/live-task-priority';
import {
  normalizeUsageCostMoney,
  type UsageCostMoney,
} from '@cindy/maker-shared/usage-cost-details';
import {
  HISTORY_VIEW_CHANGED_CHANNEL,
  HISTORY_WORK_PATCH_CHANNEL,
  isHistoryWorkPatch,
  type HistoryWorkPatch,
} from '../historyView';
import { normalizeInputProjection } from '../inputProjection';
import { extractDeletedMessageIds, parseMessageTimestamp } from '../messageOrder';
import { isBackgroundMakerEvent, settlesMakerTurn } from '../modelRetry';
import { classifyActivityPhase, type ClassifiedActivityPhase } from '../pwa';
import { asRecord } from '../record';
import { parseThreadGoal, type ThreadGoal } from '../sessionControl';
import { makeThreadKey } from '../threadKey';
import {
  buildModelMismatchAgentMetaPatch,
  buildTurnCostAgentMetaPatch,
} from '../transcript/turnUsage';
import type { InteractionRequest, RawMessage, ThreadInputProjection } from '../types';

export interface MakerPushEvent {
  type?: string;
  source?: unknown;
  turnScope?: unknown;
  hostTurn?: unknown;
  data?: Record<string, unknown>;
  agentMeta?: unknown;
}

export type HostTurnTracker = ReturnType<typeof createHostTurnTracker>;

export type SessionPatchStatus = 'active' | 'archived' | 'deleted';

type PushShape<K extends string, S extends string | null, Extra = object> = {
  readonly kind: K;
  readonly deviceId: string;
  readonly channel: string;
  readonly sessionId: S;
  readonly threadId: S;
} & Extra;

type PushBase<K extends string, Extra = object> = PushShape<K, string | null, Extra>;
type ThreadPush<K extends string, Extra = object> = PushShape<K, string, Extra>;

type SignalPushKind =
  | 'session-created'
  | 'agents-changed'
  | 'providers-changed'
  | 'plugin-engines-changed'
  | 'model-favorites-changed'
  | 'model-catalog-changed'
  | 'project-aliases-changed'
  | 'recent-workdirs-changed'
  | 'bots-changed';

export type SessionSyncTextEvent = {
  readonly text: string;
  readonly isFinal: boolean;
  readonly raw: MakerPushEvent;
};

export type DecodedRemotePush =
  | ThreadPush<'maker-event', { readonly persistId: string | null; readonly event: MakerPushEvent }>
  | ThreadPush<'session-sync', { readonly persistId: string | null; readonly resyncRequired: boolean; readonly textEvent: SessionSyncTextEvent | null }>
  | ThreadPush<'message-created', { readonly message: RawMessage; readonly preview: string | null }>
  | ThreadPush<'messages-deleted', { readonly deletedIds: ReadonlySet<string> }>
  | PushBase<'session-patched', { readonly patch: Record<string, unknown> | null; readonly status: SessionPatchStatus | null; readonly hasClearedAt: boolean; readonly clearedAt: number | null }>
  | ThreadPush<'session-activity', { readonly phase: string; readonly classified: ClassifiedActivityPhase; readonly attention: boolean | undefined; readonly workingPhase: string; readonly compactDetail: string; readonly completionNotification: string | undefined; readonly completionToken: string | undefined; readonly lastActivityAtMs: number | undefined; readonly autoRunStartedAtMs: number | undefined; readonly orcaWorkerActivityHost: boolean }>
  | ThreadPush<'interaction-request', { readonly request: InteractionRequest; readonly requestId: string | null; readonly persistId?: string }>
  | PushBase<'interaction-dismissed', { readonly requestId: string; readonly reason?: string; readonly withdrawalReason?: string }>
  | ThreadPush<'input-projection', { readonly projection: ThreadInputProjection | null; readonly rawPayload: Record<string, unknown> }>
  | ThreadPush<'running-status-changed', { readonly running: boolean }>
  | ThreadPush<'message-turn-cost', { readonly clientId: string; readonly patch: Record<string, unknown> }>
  | ThreadPush<'message-model-mismatch', { readonly clientId: string; readonly patch: Record<string, unknown> }>
  | ThreadPush<
      'session-spend-changed',
      {
        readonly totalMoney: UsageCostMoney | null;
        readonly totalCostUsd: number | undefined;
        readonly totalCostUsdIsApproximate: boolean | undefined;
      }
    >
  | ThreadPush<'session-tokens-changed', { readonly totalTokens: number }>
  | ThreadPush<'goal-status-changed', { readonly goal: ThreadGoal | null }>
  | ThreadPush<'claude-session-route-changed', { readonly route: 'gateway' | 'subscription' | null }>
  | ThreadPush<'history-work-patch', { readonly patch: HistoryWorkPatch }>
  | ThreadPush<'history-view-changed'>
  | PushBase<'task-tags-changed', { readonly tags: TaskTag[] }>
  | PushBase<'orca-worker-changed', { readonly leadSessionId: string; readonly leadThreadId: string }>
  | PushBase<'schedule-event', { readonly eventType: string; readonly scheduleId: string | undefined; readonly payload: Record<string, unknown> }>
  | PushBase<'controlled-plugin-engines-changed', { readonly sourceDeviceId: string | undefined }>
  | PushBase<
      'remote-resources-changed',
      {
        readonly collectionId: string | undefined;
        readonly revision: string | undefined;
        readonly resourceRefs?: readonly RemoteResourceRef[];
      }
    >
  | ThreadPush<'turn-change-set-updated', { readonly summary: Record<string, unknown> }>
  | PushBase<'subscription-accounts-changed', { readonly change: string | undefined; readonly providerId: string }>
  | PushBase<'new-maker-draft-changed' | 'project-order-changed' | 'unknown', { readonly payload: unknown }>
  | PushBase<SignalPushKind>;

export type RemotePushInput =
  | DecodedRemotePush
  | {
      deviceId?: string;
      channel?: string;
      payload?: unknown;
      orcaWorkerActivityHost?: true;
      ownerStamp?: unknown;
    };

const DECODED_PUSH = Symbol.for('nara.decodedRemotePush');
const HOST_TURN_PUSH_ACCEPTED = Symbol.for('nara.hostTurnPushAccepted');

export function observeForegroundHostTurn(
  tracker: HostTurnTracker,
  threadId: string,
  event: MakerPushEvent,
): HostTurnObservation {
  if (isBackgroundMakerEvent(event)) return 'unstamped';
  return tracker.observe(threadId, event, settlesMakerTurn(event));
}

export function markHostTurnPushAccepted(push: DecodedRemotePush): void {
  if (!isHostTurnPushAccepted(push) && Object.isExtensible(push)) {
    Object.defineProperty(push, HOST_TURN_PUSH_ACCEPTED, { value: true });
  }
}

export function isHostTurnPushAccepted(push: DecodedRemotePush): boolean {
  return (push as { [HOST_TURN_PUSH_ACCEPTED]?: unknown })[HOST_TURN_PUSH_ACCEPTED] === true;
}

const LIVE_VERSION_CHANNELS: ReadonlySet<string> = new Set([
  'local-db:messages:created',
  'local-db:messages:deleted',
  'local-db:sessions:activity',
  HISTORY_WORK_PATCH_CHANNEL,
  HISTORY_VIEW_CHANGED_CHANNEL,
  'maker:interaction-request',
  'maker:interaction-dismissed',
]);

const SIGNAL_CHANNELS: ReadonlyMap<string, SignalPushKind> = new Map([
  ['local-db:sessions:created', 'session-created'],
  ['maker:agents:changed', 'agents-changed'],
  ['maker:provider:changed', 'providers-changed'],
  ['provider-group:changed', 'providers-changed'],
  ['maker:plugin-engines:changed', 'plugin-engines-changed'],
  [MODEL_FAVORITES_CHANGED, 'model-favorites-changed'],
  ['maker:model-catalog:changed', 'model-catalog-changed'],
  ['local-db:project-aliases:changed', 'project-aliases-changed'],
  ['sidebar-settings:project-aliases-changed', 'project-aliases-changed'],
  ['local-db:recent-workdirs:changed', 'recent-workdirs-changed'],
]);

function stampDecoded<T extends DecodedRemotePush>(decoded: T): T {
  Object.defineProperty(decoded, DECODED_PUSH, { value: true });
  return decoded;
}

export function bumpsThreadLiveVersion(
  push: DecodedRemotePush,
): push is DecodedRemotePush & { readonly threadId: string } {
  return push.kind !== 'maker-event' && push.threadId !== null && LIVE_VERSION_CHANNELS.has(push.channel);
}

function readTrimmed(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function readLiveSessionId(p: Record<string, unknown>, nested?: Record<string, unknown> | null): string | null {
  return (
    readTrimmed(p.sessionId) ??
    readTrimmed(nested?.sessionId) ??
    readTrimmed(p.id) ??
    readTrimmed(asRecord(p.session)?.id)
  );
}

function readMessagePreview(msg: RawMessage): string | null {
  if ((msg.role !== 'user' && msg.role !== 'assistant') || typeof msg.content !== 'string') return null;
  const cleaned = msg.content.replace(/\s+/g, ' ').trim();
  return cleaned && !cleaned.startsWith('{') && !cleaned.startsWith('[') ? cleaned.slice(0, 140) : null;
}

export function isRunnerMetaInvalidation(push: DecodedRemotePush): boolean {
  return (
    push.kind === 'project-aliases-changed' ||
    push.kind === 'recent-workdirs-changed' ||
    push.kind === 'bots-changed' ||
    (push.kind === 'remote-resources-changed' && push.collectionId === 'teammates') ||
    (push.kind === 'session-created' && push.sessionId === null)
  );
}

function makePush<K extends string, S extends string | null, E extends object>(
  kind: K,
  deviceId: string,
  channel: string,
  sessionId: S,
  extra: E,
): PushShape<K, S, E> {
  const decoded = {
    kind,
    deviceId,
    channel,
    sessionId,
    threadId: (sessionId ? makeThreadKey(deviceId, sessionId) : null) as S,
    ...extra,
  };
  Object.defineProperty(decoded, DECODED_PUSH, { value: true });
  return decoded;
}

export function decodeRemotePush(
  deviceId: string,
  channel: string,
  payload: unknown,
  orcaWorkerActivityHost = false,
): DecodedRemotePush {
  const p = asRecord(payload);
  const sid = p ? readTrimmed(p.sessionId) : null;
  if (channel === 'maker:event') {
    const event = p ? (asRecord(p.event) as MakerPushEvent | null) : null;
    const sessionId = p && event ? readLiveSessionId(p) : null;
    if (!p || !event || !sessionId) return makePush('unknown', deviceId, channel, sid, { payload });
    return stampDecoded({
      kind: 'maker-event',
      deviceId,
      channel,
      sessionId,
      threadId: makeThreadKey(deviceId, sessionId),
      persistId: readTrimmed(p.persistId),
      event,
    });
  }
  const unknown = (): DecodedRemotePush => makePush('unknown', deviceId, channel, sid, { payload });

  switch (channel) {
    case 'local-db:messages:created': {
      const msgRecord = p ? asRecord(p.message) : null;
      const sessionId = p && msgRecord ? readLiveSessionId(p, msgRecord) : null;
      if (!msgRecord || !sessionId) return unknown();
      const message = msgRecord as unknown as RawMessage;
      return makePush('message-created', deviceId, channel, sessionId, { message, preview: readMessagePreview(message) });
    }
    case 'local-db:sessions:activity': {
      if (!p || !sid) return unknown();
      const phase = typeof p.phase === 'string' ? p.phase : '';
      return makePush('session-activity', deviceId, channel, sid, {
        phase,
        classified: classifyActivityPhase(phase),
        attention: typeof p.attention === 'boolean' ? p.attention : undefined,
        workingPhase: typeof p.workingPhase === 'string' ? p.workingPhase.trim() : '',
        compactDetail: typeof p.compactDetail === 'string' ? p.compactDetail.trim() : '',
        completionNotification: typeof p.completionNotification === 'string' ? p.completionNotification : undefined,
        completionToken: readTrimmed(p.completionToken) ?? undefined,
        lastActivityAtMs:
          typeof p.lastActivityAtMs === 'number' && Number.isFinite(p.lastActivityAtMs)
            ? p.lastActivityAtMs
            : undefined,
        autoRunStartedAtMs: phase === 'running' ? parseAutoRunStartedAt(p.autoRunStartedAtMs) : undefined,
        orcaWorkerActivityHost,
      });
    }
    case 'local-db:sessions:created':
      return makePush('session-created', deviceId, channel, p ? readLiveSessionId(p) : null, {});
    case 'local-db:sessions:patched': {
      const patch = p ? asRecord(p.patch) : null;
      const hasClearedAt = Boolean(patch && 'clearedAt' in patch);
      const rawStatus = patch?.status;
      const status = rawStatus === 'active' || rawStatus === 'archived' || rawStatus === 'deleted' ? rawStatus : null;
      return makePush('session-patched', deviceId, channel, sid, {
        patch,
        status,
        hasClearedAt,
        clearedAt: hasClearedAt ? parseMessageTimestamp(patch!.clearedAt) : null,
      });
    }
    case 'maker:interaction-request': {
      const reqRecord = p ? asRecord(p.request) : null;
      const sessionId = p && reqRecord ? readLiveSessionId(p, reqRecord) : null;
      return reqRecord && sessionId
        ? makePush('interaction-request', deviceId, channel, sessionId, {
            request: reqRecord as unknown as InteractionRequest,
            requestId: typeof reqRecord.requestId === 'string' ? reqRecord.requestId : null,
            ...(typeof p?.persistId === 'string' && p.persistId ? { persistId: p.persistId } : {}),
          })
        : unknown();
    }
    case 'maker:interaction-dismissed':
      return p && typeof p.requestId === 'string'
        ? makePush('interaction-dismissed', deviceId, channel, readLiveSessionId(p), {
            requestId: p.requestId,
            ...(typeof p.reason === 'string' ? { reason: p.reason } : {}),
            ...(typeof p.withdrawalReason === 'string' ? { withdrawalReason: p.withdrawalReason } : {}),
          })
        : unknown();
    case 'maker:input:projection': {
      const sessionId = p ? readLiveSessionId(p) : null;
      return p && sessionId
        ? makePush('input-projection', deviceId, channel, sessionId, { projection: normalizeInputProjection(p), rawPayload: p })
        : unknown();
    }
    case SESSION_SYNC_CHANNEL: {
      const sessionId = p ? readLiveSessionId(p) : null;
      if (!p || !sessionId) return unknown();
      const rawEvent = asRecord(p.event) as MakerPushEvent | null;
      const data = asRecord(rawEvent?.data);
      const textEvent =
        rawEvent?.type === 'text' && typeof data?.text === 'string'
          ? { text: data.text, isFinal: data.isFinal === true, raw: rawEvent }
          : null;
      return makePush('session-sync', deviceId, channel, sessionId, {
        persistId: readTrimmed(p.persistId),
        resyncRequired: p.resyncRequired === true,
        textEvent,
      });
    }
    case 'local-db:messages:deleted':
      return p && sid
        ? makePush('messages-deleted', deviceId, channel, sid, { deletedIds: extractDeletedMessageIds(p) })
        : unknown();
    case 'maker:running-status-changed': {
      const sessionId = p ? readLiveSessionId(p) : null;
      return p && sessionId
        ? makePush('running-status-changed', deviceId, channel, sessionId, {
            running: typeof p.isRunning === 'boolean' ? p.isRunning : p.status === 'running' || p.status === 'busy',
          })
        : unknown();
    }
    case 'usage:message-turn-cost': {
      const parsed = buildTurnCostAgentMetaPatch(payload);
      return parsed
        ? makePush('message-turn-cost', deviceId, channel, parsed.sessionId, { clientId: parsed.clientId, patch: parsed.patch })
        : unknown();
    }
    case 'usage:message-model-mismatch': {
      const parsed = buildModelMismatchAgentMetaPatch(payload);
      return parsed
        ? makePush('message-model-mismatch', deviceId, channel, parsed.sessionId, {
            clientId: parsed.clientId,
            patch: parsed.patch,
          })
        : unknown();
    }
    case 'usage:session-spend-changed': {
      if (!p || !sid) return unknown();
      const totalMoney = normalizeUsageCostMoney(p.totalMoney);
      const totalCostUsd =
        typeof p.totalCostUsd === 'number' && Number.isFinite(p.totalCostUsd) && p.totalCostUsd >= 0
          ? p.totalCostUsd
          : undefined;
      const totalCostUsdIsApproximate =
        typeof p.totalCostUsdIsApproximate === 'boolean' ? p.totalCostUsdIsApproximate : undefined;
      if (!totalMoney && totalCostUsd === undefined) return unknown();
      return makePush('session-spend-changed', deviceId, channel, sid, {
        totalMoney,
        totalCostUsd,
        totalCostUsdIsApproximate,
      });
    }
    case 'usage:session-tokens-changed': {
      if (!p || !sid) return unknown();
      const totalTokens =
        typeof p.totalTokens === 'number' && Number.isFinite(p.totalTokens) && p.totalTokens >= 0
          ? Math.round(p.totalTokens)
          : null;
      return totalTokens !== null
        ? makePush('session-tokens-changed', deviceId, channel, sid, { totalTokens })
        : unknown();
    }
    case 'maker:claude-session-route-changed': {
      if (!p || !sid) return unknown();
      const route =
        p.route === 'gateway' || p.route === 'subscription' ? p.route : p.route === null ? null : undefined;
      return route !== undefined
        ? makePush('claude-session-route-changed', deviceId, channel, sid, { route })
        : unknown();
    }
    case 'maker:goal:status-changed':
      return p && sid
        ? makePush('goal-status-changed', deviceId, channel, sid, { goal: parseThreadGoal(p.goal) })
        : unknown();
    case HISTORY_WORK_PATCH_CHANNEL:
      return isHistoryWorkPatch(payload)
        ? makePush('history-work-patch', deviceId, channel, payload.sessionId, { patch: payload })
        : unknown();
    case HISTORY_VIEW_CHANGED_CHANNEL:
      return sid ? makePush('history-view-changed', deviceId, channel, sid, {}) : unknown();
    case 'local-db:task-tags:changed':
      return p ? makePush('task-tags-changed', deviceId, channel, null, { tags: normalizeTaskTags(p.tags, 256) }) : unknown();
    case 'maker:orca:worker-changed': {
      const leadSessionId = p ? (readTrimmed(p.leadSessionId) ?? sid) : null;
      return leadSessionId
        ? makePush('orca-worker-changed', deviceId, channel, sid, { leadSessionId, leadThreadId: makeThreadKey(deviceId, leadSessionId) })
        : unknown();
    }
    case 'maker:schedule:event':
      return p
        ? makePush('schedule-event', deviceId, channel, sid, {
            eventType: typeof p.type === 'string' ? p.type : 'event',
            scheduleId: typeof p.scheduleId === 'string' ? p.scheduleId : undefined,
            payload: p,
          })
        : unknown();
    case 'maker:controlled-plugin-engines:changed':
      return makePush('controlled-plugin-engines-changed', deviceId, channel, sid, {
        sourceDeviceId: p ? (readTrimmed(p.sourceDeviceId) ?? undefined) : undefined,
      });
    case REMOTE_RESOURCE_CHANGED_CHANNEL: {
      const parsed = parseRemoteResourceChangedPayload(payload);
      return makePush('remote-resources-changed', deviceId, channel, sid, {
        collectionId: parsed?.collectionId ?? (typeof p?.collectionId === 'string' ? p.collectionId : undefined),
        revision: parsed?.revision,
        resourceRefs: parsed?.resourceRefs,
      });
    }
    case 'maker:turn-change-set:updated': {
      const summary = p ? asRecord(p.summary) : null;
      const sessionId = p ? readLiveSessionId(p, summary) : null;
      return summary && sessionId
        ? makePush('turn-change-set-updated', deviceId, channel, sessionId, { summary })
        : unknown();
    }
    case 'subscription-accounts:changed':
      return makePush('subscription-accounts-changed', deviceId, channel, sid, {
        change: typeof p?.change === 'string' ? p.change : undefined,
        providerId: typeof p?.providerId === 'string' ? p.providerId : '',
      });
    case 'maker:new-maker-draft:changed':
    case 'sidebar-settings:project-order-changed':
      return makePush(
        channel === 'maker:new-maker-draft:changed' ? 'new-maker-draft-changed' : 'project-order-changed',
        deviceId,
        channel,
        sid,
        { payload },
      );
    default: {
      const signalKind = SIGNAL_CHANNELS.get(channel) ?? (channel.startsWith('local-db:bots:') ? 'bots-changed' : null);
      return signalKind ? makePush(signalKind, deviceId, channel, sid, {}) : unknown();
    }
  }
}

export function readRemotePush(raw: unknown): DecodedRemotePush | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as {
    [DECODED_PUSH]?: DecodedRemotePush | true;
    deviceId?: unknown;
    channel?: unknown;
    payload?: unknown;
    orcaWorkerActivityHost?: unknown;
  };
  const cached = obj[DECODED_PUSH];
  if (cached === true) return raw as DecodedRemotePush;
  if (cached) return cached;
  if (typeof obj.deviceId !== 'string' || typeof obj.channel !== 'string' || !obj.deviceId || !obj.channel) {
    return null;
  }
  const decoded = decodeRemotePush(obj.deviceId, obj.channel, obj.payload, obj.orcaWorkerActivityHost === true);
  if (Object.isExtensible(obj)) {
    Object.defineProperty(obj, DECODED_PUSH, { value: decoded });
  }
  return decoded;
}

export function resolveRemotePush(
  pushOrDeviceId: DecodedRemotePush | string,
  channel?: string,
  payload?: unknown,
): DecodedRemotePush {
  return typeof pushOrDeviceId === 'string'
    ? decodeRemotePush(pushOrDeviceId, channel ?? '', payload)
    : pushOrDeviceId;
}
