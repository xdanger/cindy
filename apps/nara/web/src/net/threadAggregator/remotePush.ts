import { normalizeTaskTags } from '@cindy/maker-shared';
import { parseThreadTaskMove } from '../../taskMoveRecord';
import { parseOrcaRemoteLead } from '../../threadKey';
import { nextUnreadAttention } from '../../threadMarkRead';
import type { UnifiedThread } from '../../types';
import { collapseWorktreeDir } from '../projectNaming';
import {
  isRunnerMetaInvalidation,
  type DecodedRemotePush,
  type SessionPatchStatus,
} from '../remoteEvents';
import { applyRunnerTagCatalog } from './hydration';
import { recordLivePatch } from './livePatches';
import {
  applyResolvedProjectDisplay,
  asFastMode,
  asIsoTimestampOrNull,
  asNonBlankStringOrNull,
  asTimestamp,
  asTrimmedStringOrNull,
  resolveWaitingOn,
} from './normalize';
import { invalidateRunnerMeta } from './state';
import type { LiveSessionFieldPatch, ThreadAggregatorContext } from './types';

function applySessionActivityPush(
  ctx: ThreadAggregatorContext,
  push: Extract<DecodedRemotePush, { kind: 'session-activity' }>,
): boolean {
  const key = push.threadId;
  const thread = ctx.cache.get(key);
  if (!thread) return false;
  const needsInteraction = push.classified === 'interaction' || push.attention === true;
  thread.running = push.classified === 'running';
  thread.unreadAttention =
    (ctx.liveInteractions.get(key)?.size ?? 0) > 0
      ? false
      : nextUnreadAttention(thread.unreadAttention, push.phase, push.attention);
  if (needsInteraction) {
    thread.needsYou = true;
    thread.waitingOn = 'user';
    thread.pendingInteractionCount = Math.max(1, thread.pendingInteractionCount);
  } else if (
    push.classified === 'running' ||
    push.classified === 'completed' ||
    push.classified === 'error'
  ) {
    const liveCount = ctx.liveInteractions.get(key)?.size ?? 0;
    thread.pendingInteractionCount = liveCount;
    thread.needsYou = liveCount > 0;
    if (!thread.needsYou && thread.waitingOn === 'user') {
      thread.waitingOn = 'none';
    }
  }
  ctx.liveTouchedThreads.add(key);
  return true;
}

function applyInteractionRequestPush(
  ctx: ThreadAggregatorContext,
  key: string,
  reqId: string | null,
): boolean {
  if (reqId) {
    let set = ctx.liveInteractions.get(key);
    if (!set) {
      set = new Set();
      ctx.liveInteractions.set(key, set);
    }
    set.add(reqId);
  }
  const thread = ctx.cache.get(key);
  if (thread) {
    thread.pendingInteractionCount = Math.max(1, ctx.liveInteractions.get(key)?.size ?? 1);
    thread.needsYou = true;
    thread.unreadAttention = false;
    thread.waitingOn = 'user';
    ctx.liveTouchedThreads.add(key);
    return true;
  }
  return false;
}

function applyInteractionDismissedPush(ctx: ThreadAggregatorContext, reqId: string): boolean {
  let changed = false;
  for (const [key, set] of ctx.liveInteractions.entries()) {
    if (set.delete(reqId)) {
      const thread = ctx.cache.get(key);
      if (thread) {
        thread.pendingInteractionCount = set.size;
        thread.needsYou = set.size > 0;
        if (!thread.needsYou && thread.waitingOn === 'user') {
          thread.waitingOn = 'none';
        }
        ctx.liveTouchedThreads.add(key);
        changed = true;
      }
    }
  }
  return changed;
}

function extractPushedLiveFields(
  ctx: ThreadAggregatorContext,
  patch: Record<string, unknown>,
  thread: UnifiedThread | undefined,
): LiveSessionFieldPatch {
  const pushedFields: LiveSessionFieldPatch = {};
  if ('title' in patch && typeof patch.title === 'string') {
    pushedFields.title = patch.title.trim();
  }
  if ('pinnedAt' in patch) {
    pushedFields.pinnedAt = asNonBlankStringOrNull(patch.pinnedAt);
  }
  if ('snoozedUntil' in patch) {
    pushedFields.snoozedUntil = asNonBlankStringOrNull(patch.snoozedUntil);
  }
  if ('snoozedAt' in patch) {
    pushedFields.snoozedAt = asNonBlankStringOrNull(patch.snoozedAt);
  } else if ('snoozedUntil' in patch) {
    pushedFields.snoozedAt = pushedFields.snoozedUntil
      ? (thread?.snoozedAt ?? new Date(ctx.nowFn()).toISOString())
      : null;
  }
  if ('userSendAt' in patch) {
    pushedFields.userSendAt = asIsoTimestampOrNull(patch.userSendAt);
  }
  if ('workspaceKind' in patch) {
    pushedFields.workspaceKind = asTrimmedStringOrNull(patch.workspaceKind);
  }
  if ('workingDir' in patch) {
    pushedFields.workingDir = asTrimmedStringOrNull(patch.workingDir);
  }
  if ('projectDir' in patch) {
    pushedFields.projectDir = asTrimmedStringOrNull(patch.projectDir);
  } else if (pushedFields.workspaceKind === 'dialogue') {
    pushedFields.projectDir = null;
  } else if ('workingDir' in patch) {
    pushedFields.projectDir = pushedFields.workingDir ?? null;
  }
  if ('tags' in patch) {
    pushedFields.tags = normalizeTaskTags(patch.tags);
  }
  if ('orcaRole' in patch) {
    pushedFields.orcaRole = asTrimmedStringOrNull(patch.orcaRole);
  }
  if ('orcaLeadSessionId' in patch) {
    pushedFields.orcaLeadSessionId = asTrimmedStringOrNull(patch.orcaLeadSessionId);
  }
  if ('orcaRemoteLead' in patch) {
    pushedFields.orcaRemoteLead = parseOrcaRemoteLead(patch.orcaRemoteLead);
  }
  if ('taskMove' in patch) {
    pushedFields.taskMove = parseThreadTaskMove(patch.taskMove);
  }
  return pushedFields;
}

function assignTrimmedField<
  K extends 'agentKind' | 'model' | 'providerId' | 'agentDeviceId' | 'effort',
>(
  ctx: ThreadAggregatorContext,
  key: string,
  thread: UnifiedThread,
  patch: Record<string, unknown>,
  field: K,
): boolean {
  if (!(field in patch)) return false;
  const next = asTrimmedStringOrNull(patch[field]);
  if (thread[field] === next) return false;
  thread[field] = next;
  ctx.liveTouchedThreads.add(key);
  return true;
}

function assignNullableTrimmedField<K extends 'permissionMode' | 'orcaRole' | 'orcaLeadSessionId'>(
  ctx: ThreadAggregatorContext,
  key: string,
  thread: UnifiedThread,
  patch: Record<string, unknown>,
  field: K,
): boolean {
  if (!(field in patch)) return false;
  const next = asTrimmedStringOrNull(patch[field]);
  if ((thread[field] ?? null) === next) return false;
  thread[field] = next;
  ctx.liveTouchedThreads.add(key);
  return true;
}

function applySnoozePatchToThread(
  ctx: ThreadAggregatorContext,
  key: string,
  thread: UnifiedThread,
  patch: Record<string, unknown>,
): boolean {
  if (!('snoozedUntil' in patch || 'snoozedAt' in patch || 'userSendAt' in patch)) {
    return false;
  }
  const nextSnoozedUntil =
    'snoozedUntil' in patch
      ? asNonBlankStringOrNull(patch.snoozedUntil)
      : (thread.snoozedUntil ?? null);
  const nextSnoozedAt =
    'snoozedAt' in patch
      ? asNonBlankStringOrNull(patch.snoozedAt)
      : 'snoozedUntil' in patch
        ? nextSnoozedUntil
          ? (thread.snoozedAt ?? new Date().toISOString())
          : null
        : (thread.snoozedAt ?? null);
  const nextUserSendAt =
    'userSendAt' in patch
      ? asIsoTimestampOrNull(patch.userSendAt)
      : (thread.userSendAt ?? null);
  if (
    thread.snoozedUntil === nextSnoozedUntil &&
    thread.snoozedAt === nextSnoozedAt &&
    thread.userSendAt === nextUserSendAt
  ) {
    return false;
  }
  thread.snoozedUntil = nextSnoozedUntil;
  thread.snoozedAt = nextSnoozedAt;
  thread.userSendAt = nextUserSendAt;
  thread.waitingOn = resolveWaitingOn(
    {
      source: thread.source,
      snoozedUntil: nextSnoozedUntil,
      snoozedAt: nextSnoozedAt,
      userSendAt: nextUserSendAt,
    },
    thread.needsYou,
  );
  ctx.liveTouchedThreads.add(key);
  return true;
}

function applySessionFieldPatchToThread(
  ctx: ThreadAggregatorContext,
  deviceId: string,
  key: string,
  thread: UnifiedThread,
  patch: Record<string, unknown>,
): boolean {
  let changed = false;
  if (assignTrimmedField(ctx, key, thread, patch, 'agentKind')) changed = true;
  if (assignTrimmedField(ctx, key, thread, patch, 'model')) changed = true;
  if (assignTrimmedField(ctx, key, thread, patch, 'providerId')) changed = true;
  if (assignTrimmedField(ctx, key, thread, patch, 'agentDeviceId')) changed = true;
  if (assignTrimmedField(ctx, key, thread, patch, 'effort')) changed = true;
  if ('fastMode' in patch) {
    const next = asFastMode(patch.fastMode);
    if (thread.fastMode !== next) {
      thread.fastMode = next;
      ctx.liveTouchedThreads.add(key);
      changed = true;
    }
  }
  if (assignNullableTrimmedField(ctx, key, thread, patch, 'permissionMode')) changed = true;
  if ('title' in patch && typeof patch.title === 'string') {
    const nextTitle = patch.title.trim();
    if (thread.title !== nextTitle) {
      thread.title = nextTitle;
      ctx.liveTouchedThreads.add(key);
      changed = true;
    }
  }
  if ('pinnedAt' in patch) {
    const nextPinnedAt = asNonBlankStringOrNull(patch.pinnedAt);
    const nextPinned = nextPinnedAt !== null;
    if (thread.pinnedAt !== nextPinnedAt || thread.pinned !== nextPinned) {
      thread.pinnedAt = nextPinnedAt;
      thread.pinned = nextPinned;
      ctx.liveTouchedThreads.add(key);
      changed = true;
    }
  }
  if (applySnoozePatchToThread(ctx, key, thread, patch)) changed = true;
  if ('workingDir' in patch || 'projectDir' in patch || 'workspaceKind' in patch) {
    if ('workspaceKind' in patch) {
      thread.workspaceKind = asTrimmedStringOrNull(patch.workspaceKind);
    }
    if ('workingDir' in patch) {
      thread.workingDir = asTrimmedStringOrNull(patch.workingDir);
    }
    const rawProjectDir =
      thread.workspaceKind === 'dialogue'
        ? null
        : ('projectDir' in patch ? asTrimmedStringOrNull(patch.projectDir) : thread.projectDir) ??
          thread.workingDir;
    thread.projectDir = collapseWorktreeDir(rawProjectDir);
    applyResolvedProjectDisplay(thread, ctx.runnerAliasesCache.get(deviceId));
    ctx.liveTouchedThreads.add(key);
    changed = true;
  }
  if ('tags' in patch) {
    thread.tags = normalizeTaskTags(patch.tags);
    ctx.liveTouchedThreads.add(key);
    changed = true;
  }
  if (assignNullableTrimmedField(ctx, key, thread, patch, 'orcaRole')) changed = true;
  if (assignNullableTrimmedField(ctx, key, thread, patch, 'orcaLeadSessionId')) changed = true;
  if ('orcaRemoteLead' in patch) {
    thread.orcaRemoteLead = parseOrcaRemoteLead(patch.orcaRemoteLead);
    ctx.liveTouchedThreads.add(key);
    changed = true;
  }
  if ('taskMove' in patch) {
    thread.taskMove = parseThreadTaskMove(patch.taskMove);
    ctx.liveTouchedThreads.add(key);
    changed = true;
  }
  return changed;
}

function applySessionPatchedPush(
  ctx: ThreadAggregatorContext,
  deviceId: string,
  key: string,
  patch: Record<string, unknown> | null,
  patchStatus: SessionPatchStatus | null,
): boolean {
  const thread = ctx.cache.get(key);
  let changed = false;
  const activityTs = patch ? asTimestamp(patch.lastActivityAt ?? patch.userSendAt, 0) : 0;
  const pushedFields = patch ? extractPushedLiveFields(ctx, patch, thread) : {};
  const hasPushedFields = Object.keys(pushedFields).length > 0;
  if (patchStatus !== null || activityTs > 0 || hasPushedFields) {
    recordLivePatch(ctx, deviceId, key, {
      ...(patchStatus !== null ? { status: patchStatus } : {}),
      ...(activityTs > 0 ? { activityAt: activityTs } : {}),
      ...(hasPushedFields ? { fields: pushedFields } : {}),
    });
  }
  if (patchStatus === 'deleted') {
    if (ctx.cache.delete(key)) {
      ctx.liveTouchedThreads.add(key);
      changed = true;
    }
    return changed;
  }
  if (patchStatus === 'archived' && thread && thread.status !== 'archived') {
    thread.status = 'archived';
    ctx.liveTouchedThreads.add(key);
    changed = true;
  } else if (patchStatus === 'active' && thread && thread.status !== 'active') {
    thread.status = 'active';
    ctx.liveTouchedThreads.add(key);
    changed = true;
  }
  if (thread && activityTs > 0) {
    thread.updatedAt = Math.max(thread.updatedAt, activityTs);
    ctx.liveTouchedThreads.add(key);
    changed = true;
  }
  if (thread && patch && applySessionFieldPatchToThread(ctx, deviceId, key, thread, patch)) {
    changed = true;
  }
  return changed;
}

export function applyRemotePush(ctx: ThreadAggregatorContext, push: DecodedRemotePush): boolean {
  if (isRunnerMetaInvalidation(push)) {
    invalidateRunnerMeta(ctx, push.deviceId);
    return true;
  }
  switch (push.kind) {
    case 'task-tags-changed':
      return applyRunnerTagCatalog(ctx, push.deviceId, push.tags);
    case 'session-activity':
      return applySessionActivityPush(ctx, push);
    case 'interaction-request':
      return applyInteractionRequestPush(ctx, push.threadId, push.requestId);
    case 'interaction-dismissed':
      return applyInteractionDismissedPush(ctx, push.requestId);
    case 'session-patched':
      return push.threadId
        ? applySessionPatchedPush(ctx, push.deviceId, push.threadId, push.patch, push.status)
        : false;
    case 'message-created': {
      const thread = push.preview ? ctx.cache.get(push.threadId) : undefined;
      if (!thread || !push.preview) return false;
      thread.preview = push.preview;
      ctx.liveTouchedThreads.add(push.threadId);
      return true;
    }
    default:
      return false;
  }
}
