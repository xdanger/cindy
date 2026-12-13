import { translateRuntime } from '../../i18n/runtimeBridge';
import {
  DEVICE_LINK_CAPABILITY_HISTORY_VIEW_V1,
  DL_SUBSCRIBE_CHANNEL,
  DL_UNSUBSCRIBE_CHANNEL,
  DeviceLinkError,
  REMOTE_DESKTOP_CHANNEL,
  isBestEffortTeardownInvoke,
  resolveRemoteInvokeTimeoutMs,
  type InvokeResultPayload,
  type LinkAcceptPayload,
  type Topic,
} from '@cindy/device-link';
import type { PeerLinks } from '@cindy/agent-net/portable';
import { CONTROLLER_CAPABILITIES, HISTORY_VIEW_CHANNELS } from './constants';
import { classifyOutboundCarrier } from './mediaGuard';
import type { ControllerContext, ControllerInvokeOptions } from './types';

export function requireClient(ctx: ControllerContext): PeerLinks {
  if (!ctx.client) {
    throw Object.assign(new Error(translateRuntime('runtime.errControllerNotStarted')), {
      code: 'CONTROLLER_NOT_STARTED',
    });
  }
  return ctx.client;
}

export function flushRehydrateTopics(ctx: ControllerContext, deviceId: string): void {
  const topicsToRestore = ctx.rehydrateTopics.get(deviceId);
  if (!topicsToRestore || topicsToRestore.size === 0) return;
  const pending = ctx.pendingSubscribes.get(deviceId);
  const remaining: Topic[] = [];
  for (const topic of topicsToRestore) {
    if (!pending?.has(topic)) remaining.push(topic);
  }
  if (remaining.length === 0) return;
  void ctx.subscribe(deviceId, remaining).catch(() => undefined);
}


function isBestEffortTeardown(channel: string, args: readonly unknown[]): boolean {
  if (isBestEffortTeardownInvoke(channel, args) || channel === DL_UNSUBSCRIBE_CHANNEL) return true;
  if (channel === REMOTE_DESKTOP_CHANNEL) {
    const request = args[0];
    return Boolean(
      request &&
        typeof request === 'object' &&
        !Array.isArray(request) &&
        (request as { op?: unknown }).op === 'stop',
    );
  }
  return false;
}

export async function invokeController<T = unknown>(
  ctx: ControllerContext,
  deviceId: string,
  channel: string,
  args: unknown[] = [],
  opts?: ControllerInvokeOptions,
): Promise<T> {
  const client = ctx.requireClient();
  let accepted: LinkAcceptPayload;
  if (isBestEffortTeardown(channel, args)) {
    const existing = ctx.linkedDevices.get(deviceId);
    if (
      !existing ||
      ctx.isPeerOutboundExplicitlyClosed(deviceId) ||
      client.needsLinkRecovery(deviceId)
    ) {
      throw new DeviceLinkError('LINK_NOT_OPEN', 'cleanup requires an existing link');
    }
    accepted = existing.accepted;
  } else {
    accepted = await ctx.ensureLink(deviceId);
  }
  if (
    HISTORY_VIEW_CHANNELS.has(channel) &&
    (!Array.isArray(accepted.capabilities) ||
      !accepted.capabilities.includes(DEVICE_LINK_CAPABILITY_HISTORY_VIEW_V1))
  ) {
    throw new DeviceLinkError(
      'CHANNEL_NOT_ALLOWED',
      '[CHANNEL_NOT_ALLOWED] History view is unavailable',
    );
  }
  opts?.preSend?.();
  opts?.beforeDispatch?.();
  opts?.checkCarrier?.(classifyOutboundCarrier(ctx, deviceId));
  const defaultTimeoutMs = resolveRemoteInvokeTimeoutMs(channel, args, 'desktop');
  const raisedTimeoutMs =
    typeof opts?.timeoutMs === 'number' && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
      ? Math.max(defaultTimeoutMs ?? 0, opts.timeoutMs)
      : defaultTimeoutMs;
  const timeoutMs =
    typeof opts?.maxTimeoutMs === 'number' &&
    Number.isFinite(opts.maxTimeoutMs) &&
    opts.maxTimeoutMs > 0
      ? Math.min(raisedTimeoutMs ?? opts.maxTimeoutMs, opts.maxTimeoutMs)
      : raisedTimeoutMs;
  const linkEpochBeforeInvoke = ctx.peerLinkEpochs.get(deviceId) ?? 0;
  const payload = { channel, args };
  const carrierWrapped = Boolean(opts?.checkCarrier && ctx.carrierWrappedClients.has(client));
  if (carrierWrapped && opts?.checkCarrier) {
    ctx.carrierPreSendByPayload.set(payload, opts.checkCarrier);
  }
  const fallbackCarrierCheck =
    opts?.checkCarrier && !carrierWrapped
      ? () => opts.checkCarrier!(classifyOutboundCarrier(ctx, deviceId))
      : undefined;
  const effectivePreSend =
    opts?.preSend || fallbackCarrierCheck
      ? () => {
          opts?.preSend?.();
          fallbackCarrierCheck?.();
        }
      : undefined;
  const effectiveBeforeDispatch =
    opts?.beforeDispatch || fallbackCarrierCheck
      ? () => {
          opts?.beforeDispatch?.();
          fallbackCarrierCheck?.();
        }
      : undefined;
  let result: InvokeResultPayload;
  try {
    result = await client.invoke(
      deviceId,
      payload,
      timeoutMs,
      effectivePreSend || effectiveBeforeDispatch || opts?.onRequestWritten || opts?.noResultCache
        ? {
            ...(effectivePreSend ? { preSend: effectivePreSend } : {}),
            ...(effectiveBeforeDispatch ? { beforeDispatch: effectiveBeforeDispatch } : {}),
            ...(opts?.onRequestWritten ? { onRequestWritten: opts.onRequestWritten } : {}),
            ...(opts?.noResultCache ? { noResultCache: true } : {}),
          }
        : undefined,
    );
  } catch (error) {
    const code =
      error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined;
    const message =
      error && typeof error === 'object' ? (error as { message?: unknown }).message : undefined;
    const isDesktopLeaseSessionClosed =
      code === 'LINK_NOT_OPEN' &&
      typeof message === 'string' &&
      /\bdesktop lease session closed\b/i.test(message);
    if (
      (code === 'PEER_RESET' || (code === 'LINK_NOT_OPEN' && !isDesktopLeaseSessionClosed)) &&
      (ctx.peerLinkEpochs.get(deviceId) ?? 0) === linkEpochBeforeInvoke
    ) {
      ctx.invalidatePeerLink(deviceId, { preserveTopics: true });
    } else if (code === 'INVOKE_TIMEOUT') {
      ctx.notifyAgentNetRelayStalledIfApplicable(deviceId);
    }
    throw error;
  } finally {
    if (carrierWrapped) {
      ctx.carrierPreSendByPayload.delete(payload);
    }
  }
  if (!result.ok) {
    const code = result.error?.code ?? 'REMOTE_ERROR';
    const message = result.error?.message ?? 'Remote invocation failed';
    throw Object.assign(new Error(`[${code}] ${message}`), { code, deviceAnswered: true });
  }
  return result.result as T;
}

async function subscribeTopicsNow(
  ctx: ControllerContext,
  deviceId: string,
  topics: Topic[],
): Promise<void> {
  let devicePending = ctx.pendingSubscribes.get(deviceId);
  if (!devicePending) {
    devicePending = new Map();
    ctx.pendingSubscribes.set(deviceId, devicePending);
  }
  let resolveRun!: () => void;
  let rejectRun!: (err: unknown) => void;
  const run = new Promise<void>((resolve, reject) => {
    resolveRun = resolve;
    rejectRun = reject;
  });
  run.catch(() => undefined);
  for (const topic of topics) {
    devicePending.set(topic, run);
  }
  const startGen = ctx.startGeneration;
  const linkEpoch = ctx.peerLinkEpochs.get(deviceId) ?? 0;
  try {
    await ctx.invoke(
      deviceId,
      DL_SUBSCRIBE_CHANNEL,
      [
        {
          topics,
          controllerName: ctx.auth.deviceName,
          capabilities: CONTROLLER_CAPABILITIES,
        },
      ],
      {
        beforeDispatch: () => {
          const currentPending = ctx.pendingSubscribes.get(deviceId);
          const stillWanted =
            currentPending !== undefined &&
            topics.some((topic) => currentPending.get(topic) === run);
          if (
            ctx.startGeneration !== startGen ||
            (ctx.peerLinkEpochs.get(deviceId) ?? 0) !== linkEpoch ||
            ctx.isPeerOutboundExplicitlyClosed(deviceId) ||
            !stillWanted
          ) {
            throw Object.assign(new Error('Subscription canceled before dispatch'), {
              code: 'LINK_NOT_OPEN',
            });
          }
        },
      },
    );
    const currentPending = ctx.pendingSubscribes.get(deviceId);
    const entry = ctx.linkedDevices.get(deviceId);
    if (entry && currentPending) {
      const rehydrate = ctx.rehydrateTopics.get(deviceId);
      for (const topic of topics) {
        if (currentPending.get(topic) === run) {
          entry.topics.add(topic);
          rehydrate?.delete(topic);
        }
      }
      if (rehydrate && rehydrate.size === 0) {
        ctx.rehydrateTopics.delete(deviceId);
      }
    }
    resolveRun();
  } catch (error) {
    rejectRun(error);
    throw error;
  } finally {
    const currentPending = ctx.pendingSubscribes.get(deviceId);
    if (currentPending) {
      for (const topic of topics) {
        if (currentPending.get(topic) === run) {
          currentPending.delete(topic);
        }
      }
      if (currentPending.size === 0) {
        ctx.pendingSubscribes.delete(deviceId);
      }
    }
  }
}

export async function subscribeController(
  ctx: ControllerContext,
  deviceId: string,
  topics: Topic[],
  opts?: { force?: boolean },
): Promise<void> {
  if (topics.length === 0) return;
  ctx.checkSuspendWakeBeforeTraffic(deviceId);
  const uniqueTopics = [...new Set(topics)];
  const client = ctx.requireClient();
  const existing = ctx.linkedDevices.get(deviceId);
  const linkHealthy = Boolean(existing && !client.needsLinkRecovery(deviceId));
  const pendingForDevice = ctx.pendingSubscribes.get(deviceId);

  if (!opts?.force) {
    const waitPromises: Promise<void>[] = [];
    const toSend: Topic[] = [];
    for (const topic of uniqueTopics) {
      if (linkHealthy && existing?.topics.has(topic)) continue;
      const inFlight = pendingForDevice?.get(topic);
      if (inFlight) {
        waitPromises.push(inFlight);
      } else {
        toSend.push(topic);
      }
    }
    if (toSend.length === 0) {
      if (waitPromises.length > 0) {
        await Promise.all([...new Set(waitPromises)]);
      }
      return;
    }
    if (toSend.length < uniqueTopics.length) {
      await Promise.all([...new Set(waitPromises), subscribeTopicsNow(ctx, deviceId, toSend)]);
      return;
    }
  }

  await subscribeTopicsNow(ctx, deviceId, uniqueTopics);
}

export async function unsubscribeController(
  ctx: ControllerContext,
  deviceId: string,
  topics: Topic[],
): Promise<void> {
  if (topics.length === 0) return;
  const pendingForDevice = ctx.pendingSubscribes.get(deviceId);
  if (pendingForDevice) {
    for (const topic of topics) pendingForDevice.delete(topic);
    if (pendingForDevice.size === 0) ctx.pendingSubscribes.delete(deviceId);
  }
  const rehydrate = ctx.rehydrateTopics.get(deviceId);
  if (rehydrate) {
    for (const topic of topics) rehydrate.delete(topic);
    if (rehydrate.size === 0) ctx.rehydrateTopics.delete(deviceId);
  }
  const existingEntry = ctx.linkedDevices.get(deviceId);
  if (existingEntry) {
    for (const topic of topics) existingEntry.topics.delete(topic);
  }
  await ctx.invoke(deviceId, DL_UNSUBSCRIBE_CHANNEL, [
    {
      topics,
      controllerName: ctx.auth.deviceName,
    },
  ]);
  const entry = ctx.linkedDevices.get(deviceId);
  if (entry) {
    for (const topic of topics) entry.topics.delete(topic);
  }
}

export async function closeControllerDevice(
  ctx: ControllerContext,
  deviceId: string,
): Promise<void> {
  const client = ctx.client;
  if (!client) return;
  ctx.invalidatePeerLink(deviceId, { preserveTopics: false });
  ctx.authenticatedPeerAgentNetMode.delete(deviceId);
  client.closeLink(deviceId, 'user', 'outbound');
  ctx.explicitlyClosedPeers.add(deviceId);
}
