import { LIVE_PATCH_TTL_MS, MAX_LIVE_PATCH_ENTRIES } from './normalize';
import type {
  LiveSessionFieldPatch,
  LiveSessionPatch,
  LiveSessionPatchUpdate,
  ThreadAggregatorContext,
  ThreadStatus,
} from './types';

export function recordLivePatch(
  ctx: ThreadAggregatorContext,
  deviceId: string,
  key: string,
  update: LiveSessionPatchUpdate,
): void {
  const prev = ctx.liveSessionPatches.get(key);
  const nextStatus = update.status !== undefined ? update.status : (prev?.status ?? null);
  const nextActivityAt =
    nextStatus === 'deleted'
      ? null
      : Math.max(prev?.activityAt ?? 0, update.activityAt ?? 0) || null;
  const nextFields: LiveSessionFieldPatch =
    nextStatus === 'deleted'
      ? {}
      : {
          ...(prev?.fields ?? {}),
          ...(update.fields ?? {}),
        };
  ctx.liveSessionPatches.delete(key);
  ctx.liveSessionPatches.set(key, {
    deviceId,
    seq: ++ctx.patchPushSeq,
    activityAt: nextActivityAt,
    status: nextStatus,
    fields: nextFields,
    recordedAtMs: ctx.nowFn(),
  });
  while (ctx.liveSessionPatches.size > MAX_LIVE_PATCH_ENTRIES) {
    const oldestKey = ctx.liveSessionPatches.keys().next().value as string | undefined;
    if (!oldestKey) break;
    ctx.liveSessionPatches.delete(oldestKey);
  }
}

export function hasPendingPatchForRunner(
  ctx: ThreadAggregatorContext,
  deviceId: string,
  now: number,
): boolean {
  for (const entry of ctx.liveSessionPatches.values()) {
    if (entry.deviceId === deviceId && now - entry.recordedAtMs < LIVE_PATCH_TTL_MS) {
      return true;
    }
  }
  return false;
}

export function clearLivePatchesForRunner(ctx: ThreadAggregatorContext, deviceId: string): void {
  for (const [key, entry] of ctx.liveSessionPatches.entries()) {
    if (entry.deviceId === deviceId) {
      ctx.liveSessionPatches.delete(key);
    }
  }
}

export function pruneLivePatchesForRunner(
  ctx: ThreadAggregatorContext,
  deviceId: string,
  completedSeq: number,
  now: number,
): void {
  for (const [key, entry] of ctx.liveSessionPatches.entries()) {
    if (
      (entry.deviceId === deviceId && entry.seq <= completedSeq) ||
      now - entry.recordedAtMs >= LIVE_PATCH_TTL_MS
    ) {
      ctx.liveSessionPatches.delete(key);
    }
  }
}

export function getPendingLivePatchForRead(
  ctx: ThreadAggregatorContext,
  key: string,
  patchSeqBeforeFetch: number,
  hadPriorInFlightSync: boolean,
  reconcileNow: number,
): LiveSessionPatch | null {
  const livePatch = ctx.liveSessionPatches.get(key);
  if (
    livePatch != null &&
    reconcileNow - livePatch.recordedAtMs < LIVE_PATCH_TTL_MS &&
    (livePatch.seq > patchSeqBeforeFetch || hadPriorInFlightSync)
  ) {
    return livePatch;
  }
  return null;
}

export function shouldPreservePatchedRow(
  ctx: ThreadAggregatorContext,
  key: string,
  status: ThreadStatus,
  patchSeqBeforeFetch: number,
  hadPriorInFlightSync: boolean,
  reconcileNow: number,
): boolean {
  const livePatch = getPendingLivePatchForRead(
    ctx,
    key,
    patchSeqBeforeFetch,
    hadPriorInFlightSync,
    reconcileNow,
  );
  return (
    livePatch !== null &&
    (livePatch.status === status ||
      (status === 'active' &&
        livePatch.activityAt != null &&
        livePatch.status !== 'archived' &&
        livePatch.status !== 'deleted'))
  );
}
