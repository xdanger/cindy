import {
  REMOTE_RESOURCE_PROTOCOL_VERSION,
  resolveRemoteText,
  type RemoteActionInvokeRequest,
  type RemoteActionInvokeResponse,
  type RemoteCollectionItem,
  type RemoteCollectionListRequest,
  type RemoteResource,
  type RemoteResourceGetRequest,
  type RemoteResourceRef,
} from '@cindy/device-link';
import {
  BOT_GROUP_ATTACHMENTS_MAX,
  BOT_GROUP_CHAT_PRIMITIVE,
  BOT_GROUP_EXECUTION_PRIMITIVE,
  BOT_GROUP_MEMBER_LINK_REL,
  BOT_GROUP_READ_ONLY_PRIMITIVE,
  BOT_GROUP_REMOTE_COLLECTION_ID,
  BOT_GROUP_REMOTE_RESOURCE_KIND,
  BOT_GROUP_THREAD_PREVIEW_REPLIES,
  botGroupPictureFromAvatar,
  isBotGroupCapabilityNoticeCode,
  isBotGroupRuntimeFailureCode,
  normalizeBotGroupTopicTitle,
  parseBotGroupLiveTaskView,
  parseBotGroupProcessRef,
  parseBotGroupQuoteView,
  parseBotGroupTaskCardView,
  readBotGroupRuntimeFailureReason,
  type BotGroupAttachment,
  type BotGroupAttachmentCategory,
  type BotGroupFailureDiagnosticStage,
  type BotGroupLastMessage,
  type BotGroupLocalFailureDiagnostic,
  type BotGroupMemberStatus,
  type BotGroupMemberView,
  type BotGroupMention,
  type BotGroupMessageView,
  type BotGroupOpenPlanSummary,
  type BotGroupPlanStepView,
  type BotGroupPlanView,
  type BotGroupRemoteChatData,
  type BotGroupRoundView,
  type BotGroupSpeaker,
  type BotGroupThreadPreview,
  type BotGroupThreadPreviewReply,
  type BotGroupThreadShareView,
  type BotGroupThreadUnread,
} from '@cindy/maker-shared/botGroupChat';
import { isPayloadDesktopLocalMediaUrl } from '@cindy/maker-shared/payload-summary';
import { api } from '../api';
import { createScopedStore } from '../scopedStorage';
import type { BuddyProfile, RunnerDevice } from '../types';

export const BOT_GROUP_TEAMMATES_COLLECTION_ID = 'teammates';
export const BOT_GROUP_CLIENT_PRIMITIVES: readonly string[] = [
  BOT_GROUP_CHAT_PRIMITIVE,
  BOT_GROUP_READ_ONLY_PRIMITIVE,
  BOT_GROUP_EXECUTION_PRIMITIVE,
];

export type BotGroupExecutionTier = 0 | 1 | 2;

export interface BotGroupHostEntry {
  deviceId: string;
  deviceName: string;
  item: RemoteCollectionItem;
  executionTier?: BotGroupExecutionTier;
  fetchedAt: number;
}

export interface UnifiedBotGroup {
  id: string;
  primaryDeviceId: string;
  hostDeviceIds: string[];
  hosts: Record<string, BotGroupHostEntry>;
  item: RemoteCollectionItem;
  hasOnlineHost: boolean;
}

export interface BotGroupLocalReadState {
  lastReadAt?: number;
  lastReadSeq?: string;
}

export interface BotGroupMemberLink {
  botId: string;
  label: string;
}

const MEMBER_STATUSES = new Set<BotGroupMemberStatus>([
  'active',
  'paused',
  'error',
  'archived',
  'deleting',
  'missing',
]);
const MESSAGE_KINDS = new Set<BotGroupMessageView['kind']>([
  'message',
  'round-end',
  'notice',
  'plan',
  'plan-end',
]);
const AUTHOR_KINDS = new Set<BotGroupMessageView['authorKind']>(['user', 'bot', 'system']);
const NOTICE_CODES = new Set<string>([
  'member-joined',
  'member-failed',
  'member-timeout',
  'member-unavailable',
  'plan-failed',
  'plan-stopped',
  'workdir-unavailable',
]);
const PLAN_STATUSES = new Set<BotGroupPlanView['status']>([
  'proposed',
  'running',
  'waiting',
  'done',
  'stopped',
  'dismissed',
  'superseded',
]);
const STEP_STATUSES = new Set<BotGroupPlanStepView['status']>([
  'pending',
  'running',
  'done',
  'failed',
  'skipped',
]);
const SPEAKER_ACTIVITIES = new Set<BotGroupSpeaker['activity']>(['reply', 'planning', 'step']);
const ATTACHMENT_CATEGORIES = new Set<BotGroupAttachmentCategory>([
  'image',
  'pdf',
  'text',
  'office',
  'file',
]);
const ATTACHMENT_STATES = new Set<NonNullable<BotGroupAttachment['state']>>([
  'loading',
  'unavailable',
]);
const FAILURE_DIAGNOSTIC_STAGES = new Set<BotGroupFailureDiagnosticStage>([
  'dispatch',
  'runtime',
  'runtime-closed',
  'delivery',
  'unknown',
]);
const THREAD_SHARE_STATUSES = new Set<BotGroupThreadShareView['status']>([
  'available',
  'loading',
  'unavailable',
]);
const MAX_ID = 256;
const MAX_NAME = 512;
const MAX_TEXT = 200_000;
const MAX_PREVIEW_TEXT = 4_096;
const MAX_TIMESTAMP = 8_640_000_000_000_000;
const MAX_FILES = 64;
const MAX_GROUP_MEMBERS = 1_000;
const MAX_PERSISTED_GROUPS = 200;
const MAX_MEMORY_DETAIL_CACHE = 20;
const MAX_PERSISTED_DETAILS = 5;
const MAX_PERSISTED_MESSAGES_PER_GROUP = 60;

const detailMemoryCache = new Map<string, BotGroupRemoteChatData>();

function recordOf(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function text(value: unknown, max: number): string | null {
  return typeof value === 'string' && value.length <= max ? value : null;
}

function parseAvatarUrl(value: unknown): string | null {
  const raw = text(value, 4_096);
  if (!raw) return null;
  try {
    const url = new URL(raw);
    return url.protocol === 'https:' && !url.username && !url.password ? url.href : null;
  } catch {
    return null;
  }
}

function idOf(value: unknown): string | null {
  const parsed = text(value, MAX_ID);
  return parsed ? parsed : null;
}

function optionalId(value: unknown): string | null {
  return value === null || value === undefined ? null : idOf(value);
}

function finite(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function stringList(value: unknown, max: number, itemMax: number): string[] {
  return Array.isArray(value)
    ? value.slice(0, max).flatMap((item) => {
        const parsed = text(item, itemMax);
        return parsed ? [parsed] : [];
      })
    : [];
}

function enumOf<T extends string>(value: unknown, allowed: ReadonlySet<T>): T | null {
  return typeof value === 'string' && allowed.has(value as T) ? (value as T) : null;
}

export function botGroupResourceRef(groupId: string): RemoteResourceRef {
  return {
    collectionId: BOT_GROUP_REMOTE_COLLECTION_ID,
    kind: BOT_GROUP_REMOTE_RESOURCE_KIND,
    id: groupId,
  };
}

export function buildBotGroupClientDescriptor(locale: string) {
  return {
    protocolVersion: REMOTE_RESOURCE_PROTOCOL_VERSION,
    primitives: [...BOT_GROUP_CLIENT_PRIMITIVES],
    locale,
  };
}

export function botGroupMemberLinks(
  item: Pick<RemoteCollectionItem, 'links'>,
  locale: string,
): BotGroupMemberLink[] {
  const seen = new Set<string>();
  return item.links.flatMap((link) => {
    const target = link.target;
    if (link.rel !== BOT_GROUP_MEMBER_LINK_REL || target.kind !== 'resource') return [];
    if (
      target.ref.collectionId !== BOT_GROUP_TEAMMATES_COLLECTION_ID ||
      target.ref.kind !== 'bot'
    ) {
      return [];
    }
    if (seen.has(target.ref.id)) return [];
    seen.add(target.ref.id);
    return [{ botId: target.ref.id, label: link.label ? resolveRemoteText(link.label, locale) : '' }];
  });
}

function parseMember(value: unknown, defaultActorKind?: 'bot'): BotGroupMemberView | null {
  const record = recordOf(value);
  const botId = idOf(record?.botId);
  const name = text(record?.name, MAX_NAME);
  if (!record || !botId || name === null) return null;
  const actorKind = record.actorKind ?? defaultActorKind;
  const avatarUrl = parseAvatarUrl(record.avatarUrl);
  return {
    botId,
    name,
    ...(text(record.displayName, MAX_NAME) ? { displayName: text(record.displayName, MAX_NAME)! } : {}),
    ...(text(record.nickname, MAX_NAME) ? { nickname: text(record.nickname, MAX_NAME)! } : {}),
    ...(text(record.orgName, MAX_NAME) ? { orgName: text(record.orgName, MAX_NAME)! } : {}),
    ...(text(record.department, MAX_NAME) ? { department: text(record.department, MAX_NAME)! } : {}),
    ...(text(record.departmentPath, MAX_NAME)
      ? { departmentPath: text(record.departmentPath, MAX_NAME)! }
      : {}),
    ...(record.external === true ? { external: true } : {}),
    ...(record.showOrgName === true ? { showOrgName: true } : {}),
    ...(text(record.ownerName, MAX_NAME) ? { ownerName: text(record.ownerName, MAX_NAME)! } : {}),
    ...(idOf(record.actorId) ? { actorId: idOf(record.actorId)! } : {}),
    ...(actorKind === 'human' || actorKind === 'bot' || actorKind === 'integration'
      ? { actorKind }
      : {}),
    ...(typeof record.isOwned === 'boolean' ? { isOwned: record.isOwned } : {}),
    ...(record.assistant === true ? { assistant: true } : {}),
    ...(idOf(record.homeDeviceId) ? { homeDeviceId: idOf(record.homeDeviceId)! } : {}),
    ...(typeof record.isSelf === 'boolean' ? { isSelf: record.isSelf } : {}),
    ...(record.role === 'owner' ||
    record.role === 'admin' ||
    record.role === 'member' ||
    record.role === 'guest'
      ? { role: record.role }
      : {}),
    avatar: text(record.avatar, 4_096) ?? '',
    ...(avatarUrl ? { avatarUrl } : {}),
    avatarColor: text(record.avatarColor, 64) ?? '',
    status: enumOf(record.status, MEMBER_STATUSES) ?? 'missing',
  };
}

function parseMentions(value: unknown): BotGroupMention {
  const record = recordOf(value);
  return {
    all: record?.all === true,
    ...(record?.allBots === true ? { allBots: true } : {}),
    botIds: stringList(record?.botIds, 32, MAX_ID),
  };
}

function parseAttachment(value: unknown): BotGroupAttachment | null {
  const record = recordOf(value);
  const attachmentId = idOf(record?.id);
  const name = text(record?.name, MAX_NAME);
  if (!record || !attachmentId || !name) return null;
  const rawUrl = text(record.url, 4_096);
  const size = finite(record.size);
  const state = enumOf(record.state, ATTACHMENT_STATES);
  const safeUrl =
    rawUrl && (isPayloadDesktopLocalMediaUrl(rawUrl) || parseAvatarUrl(rawUrl) !== null)
      ? rawUrl
      : null;
  return {
    id: attachmentId,
    name,
    category: enumOf(record.category, ATTACHMENT_CATEGORIES) ?? 'file',
    mimeType: text(record.mimeType, 255) ?? '',
    size: size !== null && size >= 0 ? size : 0,
    url: safeUrl,
    path: null,
    ...(record.annotated === true ? { annotated: true } : {}),
    ...(state ? { state } : {}),
  };
}

function parseAttachments(value: unknown): BotGroupAttachment[] {
  return Array.isArray(value)
    ? value.slice(0, BOT_GROUP_ATTACHMENTS_MAX).flatMap((raw) => parseAttachment(raw) ?? [])
    : [];
}

function parseMaskAttribution(value: unknown): BotGroupMessageView['maskAttribution'] {
  const record = recordOf(value);
  const self = recordOf(record?.self);
  const companion = recordOf(record?.companion);
  const sourceMessageId = idOf(record?.sourceMessageId);
  const selfId = idOf(self?.id);
  const companionId = idOf(companion?.id);
  if (
    !sourceMessageId ||
    !selfId ||
    !companionId ||
    typeof self?.name !== 'string' ||
    typeof companion?.name !== 'string'
  ) {
    return undefined;
  }
  return {
    sourceMessageId,
    self: { id: selfId, name: self.name, avatarUrl: text(self.avatarUrl, 4_096) },
    companion: { id: companionId, name: companion.name, avatarUrl: text(companion.avatarUrl, 4_096) },
  };
}

function parseLocalFailureDiagnostic(value: unknown): BotGroupLocalFailureDiagnostic | undefined {
  const record = recordOf(value);
  if (!record) return undefined;
  const stage = enumOf(record.stage, FAILURE_DIAGNOSTIC_STAGES);
  const summary = text(record.summary, 400)?.trim();
  const recordedAt = finite(record.recordedAt);
  if (!stage || !summary || recordedAt === null) return undefined;
  const errorCode = text(record.errorCode, 80)?.trim();
  const rawStatus = finite(record.httpStatus);
  const httpStatus =
    rawStatus !== null && Number.isInteger(rawStatus) && rawStatus >= 100 && rawStatus <= 599
      ? rawStatus
      : undefined;
  const sessionId = optionalId(record.sessionId) ?? undefined;
  return {
    stage,
    ...(errorCode ? { errorCode } : {}),
    ...(httpStatus !== undefined ? { httpStatus } : {}),
    summary,
    ...(sessionId ? { sessionId } : {}),
    recordedAt,
  };
}

function timestampOf(value: unknown): number | null {
  const parsed = finite(value);
  return parsed !== null && Math.abs(parsed) <= MAX_TIMESTAMP ? parsed : null;
}

function countOf(value: unknown): number {
  return Number.isSafeInteger(value) && (value as number) > 0 ? (value as number) : 0;
}

function parseThreadReply(value: unknown): BotGroupThreadPreviewReply | null {
  const record = recordOf(value);
  const replyId = idOf(record?.id);
  const authorKind = enumOf(record?.authorKind, AUTHOR_KINDS);
  const authorName = text(record?.authorName, MAX_NAME);
  const replyText = text(record?.text, MAX_PREVIEW_TEXT);
  const createdAt = timestampOf(record?.createdAt);
  if (
    !record ||
    record.deleted === true ||
    !replyId ||
    !authorKind ||
    authorName === null ||
    replyText === null ||
    createdAt === null
  ) {
    return null;
  }
  return {
    id: replyId,
    authorKind,
    authorBotId: optionalId(record.authorBotId),
    authorName,
    ...(typeof record.isSelf === 'boolean' ? { isSelf: record.isSelf } : {}),
    text: replyText,
    attachments: Array.isArray(record.attachments)
      ? record.attachments.slice(0, BOT_GROUP_ATTACHMENTS_MAX).flatMap((raw) => {
          const attachment = recordOf(raw);
          const name = text(attachment?.name, MAX_NAME);
          return name
            ? [{ name, category: enumOf(attachment?.category, ATTACHMENT_CATEGORIES) ?? 'file' }]
            : [];
        })
      : [],
    createdAt,
  };
}

function parseThreadPreview(value: unknown, replyCount: number): BotGroupThreadPreview | null {
  const replies = recordOf(value)?.replies;
  if (!Array.isArray(replies)) return null;
  const parsed = replies
    .slice(-BOT_GROUP_THREAD_PREVIEW_REPLIES)
    .flatMap((raw) => parseThreadReply(raw) ?? [])
    .slice(-Math.min(BOT_GROUP_THREAD_PREVIEW_REPLIES, replyCount));
  return parsed.length > 0 ? { replies: parsed } : null;
}

function parseThreadUnread(value: unknown): BotGroupThreadUnread | null {
  const record = recordOf(value);
  const count = countOf(record?.count);
  return count > 0 ? { count, mentioned: record?.mentioned === true } : null;
}

function parseThreadShare(value: unknown): BotGroupThreadShareView | null {
  const record = recordOf(value);
  const messageId = idOf(record?.messageId);
  const threadRootId = idOf(record?.threadRootId);
  const status = enumOf(record?.status, THREAD_SHARE_STATUSES);
  const authorKind = enumOf(record?.authorKind, AUTHOR_KINDS);
  const authorName = text(record?.authorName, MAX_NAME);
  const content = text(record?.content, MAX_TEXT);
  if (
    !record ||
    !messageId ||
    !threadRootId ||
    !status ||
    !authorKind ||
    authorName === null ||
    content === null
  ) {
    return null;
  }
  return {
    messageId,
    threadRootId,
    status,
    authorKind,
    authorBotId: optionalId(record.authorBotId),
    authorName,
    sharedByAuthor: record.sharedByAuthor === true,
    content,
    attachments: parseAttachments(record.attachments),
    createdAt: timestampOf(record.createdAt),
    edited: record.edited === true,
  };
}

function parseMessage(value: unknown): BotGroupMessageView | null {
  const record = recordOf(value);
  const messageId = idOf(record?.id);
  const sequence = finite(record?.sequence);
  const kind = enumOf(record?.kind, MESSAGE_KINDS);
  const authorKind = enumOf(record?.authorKind, AUTHOR_KINDS);
  const content = text(record?.content, MAX_TEXT);
  const createdAt = finite(record?.createdAt);
  if (
    !record ||
    !messageId ||
    sequence === null ||
    !kind ||
    !authorKind ||
    content === null ||
    createdAt === null
  ) {
    return null;
  }
  const noticeCode =
    typeof record.noticeCode === 'string' && NOTICE_CODES.has(record.noticeCode)
      ? (record.noticeCode as BotGroupMessageView['noticeCode'])
      : null;
  const quote = parseBotGroupQuoteView(record.quote);
  const task = authorKind === 'bot' ? parseBotGroupTaskCardView(record.task) : null;
  const parseLiveTaskItem = (raw: unknown) => {
    const view = parseBotGroupLiveTaskView(raw);
    if (!view) return null;
    const item = recordOf(raw);
    return {
      ...view,
      ...(item?.openable === true ? { openable: true } : {}),
      ...(item?.here === true ? { here: true } : {}),
    };
  };
  const liveTasks =
    authorKind === 'bot' && record.deleted !== true
      ? Array.isArray(record.liveTasks)
        ? record.liveTasks.slice(0, 20).flatMap((raw) => {
            const parsed = parseLiveTaskItem(raw);
            return parsed ? [parsed] : [];
          })
        : (() => {
            const single = parseLiveTaskItem(record.liveTask);
            return single ? [single] : [];
          })()
      : [];
  const liveTask = liveTasks[0] ?? null;
  const maskAttribution = parseMaskAttribution(record.maskAttribution);
  const process =
    (authorKind === 'bot' || Boolean(maskAttribution)) && record.deleted !== true
      ? parseBotGroupProcessRef(record.process)
      : null;
  const runtimeFailureReason =
    kind === 'notice' && authorKind === 'system'
      ? readBotGroupRuntimeFailureReason(record.runtimeFailureCode, record.runtimeFailureReason)
      : undefined;
  const runtimeFailureDiagnostic =
    kind === 'notice' &&
    authorKind === 'system' &&
    isBotGroupRuntimeFailureCode(record.runtimeFailureCode)
      ? parseLocalFailureDiagnostic(record.runtimeFailureDiagnostic)
      : undefined;
  const threadRootId = optionalId(record.threadRootId);
  const replyCount = threadRootId ? 0 : countOf(record.replyCount);
  const threadPreview = replyCount > 0 ? parseThreadPreview(record.threadPreview, replyCount) : null;
  const threadUnread = replyCount > 0 ? parseThreadUnread(record.threadUnread) : null;
  const threadShare =
    threadRootId || record.deleted === true ? null : parseThreadShare(record.threadShare);
  const title = typeof record.title === 'string' ? normalizeBotGroupTopicTitle(record.title) : null;
  return {
    id: messageId,
    sequence,
    ...(typeof record.serverSequence === 'string' && /^\d{1,30}$/.test(record.serverSequence)
      ? { serverSequence: record.serverSequence }
      : {}),
    kind,
    authorKind,
    maskAttribution,
    ...(typeof record.isSelf === 'boolean' ? { isSelf: record.isSelf } : {}),
    ...(threadRootId ? { threadRootId } : {}),
    ...(replyCount > 0 ? { replyCount } : {}),
    ...(threadPreview ? { threadPreview } : {}),
    ...(threadUnread ? { threadUnread } : {}),
    ...(threadShare ? { threadShare } : {}),
    authorBotId: optionalId(record.authorBotId),
    authorName: text(record.authorName, MAX_NAME) ?? '',
    ...(title ? { title } : {}),
    ...(record.entryMode === 'standard' || record.entryMode === 'topic'
      ? { entryMode: record.entryMode }
      : {}),
    ...(record.locked === true ? { locked: true as const } : {}),
    ...(record.canLock === true ? { canLock: true as const } : {}),
    ...(record.canDelete === true ? { canDelete: true as const } : {}),
    content,
    mentions: parseMentions(record.mentions),
    noticeCode,
    ...(isBotGroupRuntimeFailureCode(record.runtimeFailureCode)
      ? { runtimeFailureCode: record.runtimeFailureCode }
      : {}),
    ...(idOf(record.failureSourceMessageId)
      ? { failureSourceMessageId: idOf(record.failureSourceMessageId)! }
      : {}),
    ...(runtimeFailureReason ? { runtimeFailureReason } : {}),
    ...(runtimeFailureDiagnostic ? { runtimeFailureDiagnostic } : {}),
    ...(kind === 'notice' &&
    authorKind === 'bot' &&
    record.deleted !== true &&
    isBotGroupCapabilityNoticeCode(record.capabilityNoticeCode)
      ? { capabilityNoticeCode: record.capabilityNoticeCode }
      : {}),
    ...(kind === 'notice' &&
    record.capabilityNoticeCode === 'GROUP_ASSISTANT_DEVICE_REQUIRED' &&
    record.canChooseAssistantDevice === true
      ? { canChooseAssistantDevice: true as const }
      : {}),
    planId: optionalId(record.planId),
    files: stringList(record.files, MAX_FILES, 1_024),
    ...(record.deleted === true ? { deleted: true } : {}),
    ...(quote ? { quote } : {}),
    ...(task ? { task } : {}),
    ...(liveTask ? { liveTask, liveTasks } : {}),
    ...(process ? { process } : {}),
    attachments: parseAttachments(record.attachments),
    createdAt,
  };
}

function parseStep(value: unknown): BotGroupPlanStepView | null {
  const record = recordOf(value);
  const position = finite(record?.position);
  const botId = idOf(record?.botId);
  const status = enumOf(record?.status, STEP_STATUSES);
  const task = text(record?.task, 4_096);
  if (!record || position === null || !botId || !status || task === null) return null;
  return {
    position,
    botId,
    canStop: record.canStop === true,
    botName: text(record.botName, MAX_NAME) ?? '',
    task,
    status,
    ...(record.resultMessageId === null
      ? { resultMessageId: null }
      : idOf(record.resultMessageId)
        ? { resultMessageId: idOf(record.resultMessageId)! }
        : {}),
    ...(idOf(record.executionId) ? { executionId: idOf(record.executionId)! } : {}),
    ...(typeof record.executionStatus === 'string'
      ? { executionStatus: record.executionStatus }
      : {}),
  };
}

function parsePlan(value: unknown): BotGroupPlanView | null {
  const record = recordOf(value);
  const planId = idOf(record?.id);
  const status = enumOf(record?.status, PLAN_STATUSES);
  if (!record || !planId || !status || !Array.isArray(record.steps)) return null;
  const steps = record.steps.slice(0, 32).map(parseStep);
  if (steps.length === 0 || steps.some((step) => step === null)) return null;
  const currentStep = record.currentStep === null ? null : finite(record.currentStep);
  return {
    id: planId,
    status,
    kind: record.kind === 'talk' || record.kind === 'work' ? record.kind : undefined,
    supportsPendingSkip: record.supportsPendingSkip === true,
    canStop: typeof record.canStop === 'boolean' ? record.canStop : record.kind ? false : undefined,
    canManage: typeof record.canManage === 'boolean' ? record.canManage : undefined,
    canAdd: typeof record.canAdd === 'boolean' ? record.canAdd : undefined,
    autoContinue: typeof record.autoContinue === 'boolean' ? record.autoContinue : undefined,
    canSetAutoContinue: record.canSetAutoContinue === true,
    organizerBotId: idOf(record.organizerBotId) ?? '',
    organizerName: text(record.organizerName, MAX_NAME) ?? '',
    steps: steps as BotGroupPlanStepView[],
    currentStep,
    workDir: null,
    branch: text(record.branch, 1_024),
    createdAt: finite(record.createdAt) ?? 0,
    updatedAt: finite(record.updatedAt) ?? 0,
  };
}

function parseOpenPlan(value: unknown): BotGroupOpenPlanSummary | null {
  const record = recordOf(value);
  const planId = idOf(record?.id);
  const status = enumOf(record?.status, PLAN_STATUSES);
  if (!record || !planId || !status) return null;
  return {
    id: planId,
    status,
    currentStep: record.currentStep === null ? null : finite(record.currentStep),
    stepCount: finite(record.stepCount) ?? 0,
    currentBotName: text(record.currentBotName, MAX_NAME),
    currentStepStatus: enumOf(record.currentStepStatus, STEP_STATUSES),
  };
}

function parseRound(value: unknown): BotGroupRoundView {
  const record = recordOf(value);
  const speakers = Array.isArray(record?.speakers)
    ? record.speakers.slice(0, 16).flatMap((raw): BotGroupSpeaker[] => {
        const speaker = recordOf(raw);
        const botId = idOf(speaker?.botId);
        if (!speaker || !botId) return [];
        return [
          {
            botId,
            ...(idOf(speaker.sourceMessageId)
              ? { sourceMessageId: idOf(speaker.sourceMessageId)! }
              : {}),
            ...(speaker.threadRootId === null
              ? { threadRootId: null }
              : idOf(speaker.threadRootId)
                ? { threadRootId: idOf(speaker.threadRootId)! }
                : {}),
            sessionId: optionalId(speaker.sessionId),
            activity: enumOf(speaker.activity, SPEAKER_ACTIVITIES) ?? 'reply',
            ...(typeof speaker.isSelfRequested === 'boolean'
              ? { isSelfRequested: speaker.isSelfRequested }
              : {}),
            ...(typeof speaker.requesterName === 'string' && speaker.requesterName.trim()
              ? { requesterName: speaker.requesterName.trim() }
              : {}),
            ...(idOf(speaker.executionId) ? { executionId: idOf(speaker.executionId)! } : {}),
            ...(typeof speaker.timelineAt === 'number' && Number.isFinite(speaker.timelineAt)
              ? { timelineAt: speaker.timelineAt }
              : {}),
            ...(typeof speaker.startedAt === 'number' && Number.isFinite(speaker.startedAt)
              ? { startedAt: speaker.startedAt }
              : {}),
            ...(speaker.stopping === true ? { stopping: true } : {}),
            ...(['queued', 'running', 'needs_input', 'stopping'].includes(
              String(speaker.executionStatus),
            )
              ? { executionStatus: speaker.executionStatus as BotGroupSpeaker['executionStatus'] }
              : {}),
          },
        ];
      })
    : [];
  return {
    status: record?.status === 'running' ? 'running' : 'idle',
    speakers,
    canContinue: record?.canContinue === true,
    ...(typeof record?.canStop === 'boolean' ? { canStop: record.canStop } : {}),
    ...(record?.othersActive === true ? { othersActive: true } : {}),
  };
}

function parseLastMessage(value: unknown): BotGroupLastMessage | null {
  const record = recordOf(value);
  const authorKind = enumOf(record?.authorKind, AUTHOR_KINDS);
  const createdAt = finite(record?.createdAt);
  if (!record || !authorKind || createdAt === null) return null;
  return {
    authorKind,
    authorName: text(record.authorName, MAX_NAME) ?? '',
    preview: text(record.preview, 4_096) ?? '',
    ...(typeof record.noticeCode === 'string' && NOTICE_CODES.has(record.noticeCode)
      ? { noticeCode: record.noticeCode as BotGroupMessageView['noticeCode'] }
      : {}),
    ...(typeof record.isSelf === 'boolean' ? { isSelf: record.isSelf } : {}),
    createdAt,
  };
}

export function parseBotGroupChatData(value: unknown): BotGroupRemoteChatData | null {
  const record = recordOf(value);
  const groupId = idOf(record?.id);
  const name = text(record?.name, MAX_NAME);
  if (
    !record ||
    !groupId ||
    name === null ||
    !Array.isArray(record.members) ||
    !Array.isArray(record.messages)
  ) {
    return null;
  }
  const serverBacked = record.serverBacked === true;
  const avatarUrl = parseAvatarUrl(record.avatarUrl);
  const members = record.members.slice(0, MAX_GROUP_MEMBERS).flatMap((raw) => {
    const member = parseMember(raw, serverBacked ? undefined : 'bot');
    return member ? [member] : [];
  });
  const messages = record.messages
    .slice(0, 500)
    .flatMap((raw) => {
      const message = parseMessage(raw);
      return message ? [message] : [];
    })
    .sort((a, b) => a.sequence - b.sequence);
  const plans = Array.isArray(record.plans)
    ? record.plans.slice(0, 200).flatMap((raw) => {
        const plan = parsePlan(raw);
        if (plan && record.serverBacked === true && record.supportsOwnedStop !== true) {
          return [
            {
              ...plan,
              canStop: false,
              steps: plan.steps.map((step) => ({ ...step, canStop: false })),
            },
          ];
        }
        return plan ? [plan] : [];
      })
    : [];
  const serverUnreadRec = recordOf(record.serverUnread);
  const serverUnreadCount = finite(serverUnreadRec?.count);
  return {
    id: groupId,
    name,
    ...(avatarUrl ? { avatarUrl } : {}),
    ...(text(record.orgName, MAX_NAME) ? { orgName: text(record.orgName, MAX_NAME)! } : {}),
    ...(record.external === true ? { external: true } : {}),
    ...(record.conversationKind === 'direct' ? { conversationKind: 'direct' as const } : {}),
    serverBacked,
    ...(serverUnreadCount !== null && serverUnreadCount >= 0
      ? {
          serverUnread: {
            count: Math.floor(serverUnreadCount),
            mentioned: serverUnreadRec?.mentioned === true,
          },
        }
      : {}),
    ...(record.supportsGroupExecution === false ? { supportsGroupExecution: false } : {}),
    ...(typeof record.readSequence === 'string' && /^\d{1,30}$/.test(record.readSequence)
      ? { readSequence: record.readSequence }
      : {}),
    ...(typeof record.latestFailureAt === 'number' &&
    Number.isSafeInteger(record.latestFailureAt) &&
    record.latestFailureAt > 0
      ? { latestFailureAt: record.latestFailureAt }
      : {}),
    singleSpeaker: record.singleSpeaker === true,
    independentReplies: record.independentReplies === true,
    canStopAll: false,
    supportsOwnedStop: record.supportsOwnedStop === true,
    supportsScopedStop: record.supportsScopedStop === true,
    supportsMentionAudiences: record.supportsMentionAudiences === true,
    allowMentionAllBots: record.allowMentionAllBots === true,
    supportsPersonalMentionHistory: record.supportsPersonalMentionHistory === true,
    supportsMemberMentionAll: record.supportsMemberMentionAll === true,
    allowMemberMentionAll: record.allowMemberMentionAll === true,
    supportsMemberInvites: record.supportsMemberInvites === true,
    allowMemberInvites: record.allowMemberInvites === true,
    ...(record.supportsBotReplyInThread === true
      ? { supportsBotReplyInThread: true, botReplyInThread: record.botReplyInThread === true }
      : {}),
    ...(record.supportsTopicMode === true ? { supportsTopicMode: true } : {}),
    ...(record.supportsMessageDelete === true ? { supportsMessageDelete: true } : {}),
    ...(record.supportsSlowmode === true ? { supportsSlowmode: true } : {}),
    ...(record.supportsTopicLock === true ? { supportsTopicLock: true } : {}),
    ...(record.chatMode === 'topic' || record.chatMode === 'standard'
      ? { chatMode: record.chatMode }
      : {}),
    ...(record.topicPostPermission === 'all' || record.topicPostPermission === 'managers'
      ? { topicPostPermission: record.topicPostPermission }
      : {}),
    ...(typeof record.chatModeChangedSeq === 'string' &&
    /^\d{1,30}$/.test(record.chatModeChangedSeq)
      ? { chatModeChangedSeq: record.chatModeChangedSeq }
      : {}),
    ...(typeof record.slowmodeSeconds === 'number' &&
    Number.isFinite(record.slowmodeSeconds) &&
    record.slowmodeSeconds >= 0
      ? { slowmodeSeconds: Math.floor(record.slowmodeSeconds) }
      : {}),
    ...(typeof record.topicPostSlowmodeSeconds === 'number' &&
    Number.isFinite(record.topicPostSlowmodeSeconds) &&
    record.topicPostSlowmodeSeconds >= 0
      ? { topicPostSlowmodeSeconds: Math.floor(record.topicPostSlowmodeSeconds) }
      : {}),
    supportsDivision: record.supportsDivision === true,
    archived: record.archived === true,
    dissolvedAt: text(record.dissolvedAt, 64),
    supportsDissolve: record.supportsDissolve === true,
    supportsGroupLeave: record.supportsGroupLeave === true,
    supportsListRemoval: record.supportsListRemoval === true,
    supportsNotificationSettings: record.supportsNotificationSettings === true,
    ...(record.notificationMode === 'all' ||
    record.notificationMode === 'mentions' ||
    record.notificationMode === 'none'
      ? {
          notificationMode: record.notificationMode,
          ...(typeof record.notificationModeInherited === 'boolean'
            ? { notificationModeInherited: record.notificationModeInherited }
            : {}),
        }
      : {}),
    ...(Number.isSafeInteger(record.revision) && Number(record.revision) > 0
      ? { revision: Number(record.revision) }
      : {}),
    ...(text(record.topic, 250) ? { topic: text(record.topic, 250)! } : {}),
    ...(text(record.description, 2_000) ? { description: text(record.description, 2_000)! } : {}),
    supportsMemberRemoval: record.supportsMemberRemoval === true,
    supportsSettingsManagement: record.supportsSettingsManagement === true,
    ...(record.supportsGroupAssistant === true && typeof record.assistantEnabled === 'boolean'
      ? {
          supportsGroupAssistant: true,
          assistantEnabled: record.assistantEnabled,
          supportsAssistantManagement: record.supportsAssistantManagement === true,
        }
      : {}),
    supportsOwnBotRemoval: record.supportsOwnBotRemoval === true,
    supportsReadReceipts: record.supportsReadReceipts === true,
    ...(record.supportsLocalReadSync === true ? { supportsLocalReadSync: true } : {}),
    supportsPersonalMask: record.supportsPersonalMask === true,
    replyMode: record.replyMode === 'mentioned' ? 'mentioned' : 'all',
    speakingMode: record.speakingMode === 'sequential' ? 'sequential' : 'auto',
    members,
    organizerBotId: optionalId(record.organizerBotId),
    projectDir: null,
    projectDirName: text(record.projectDirName, 1_024) || null,
    lastMessage: parseLastMessage(record.lastMessage),
    lastReplyAt: finite(record.lastReplyAt) ?? undefined,
    speakingBotIds: stringList(record.speakingBotIds, 16, MAX_ID),
    planningBotId: optionalId(record.planningBotId),
    openPlan: parseOpenPlan(record.openPlan),
    createdAt: finite(record.createdAt) ?? 0,
    updatedAt: finite(record.updatedAt) ?? 0,
    messages,
    hasMoreBefore: record.hasMoreBefore === true,
    round: parseRound(record.round),
    plans,
    supportsAttachments: record.supportsAttachments === true,
  };
}

export function botGroupExecutionTierFromResource(
  resource: Pick<RemoteResource, 'blocks'>,
): BotGroupExecutionTier {
  const block = resource.blocks?.find(
    (candidate) =>
      candidate.primitive === BOT_GROUP_CHAT_PRIMITIVE ||
      candidate.primitive === BOT_GROUP_READ_ONLY_PRIMITIVE ||
      candidate.primitive === BOT_GROUP_EXECUTION_PRIMITIVE,
  );
  if (!block) return 0;
  if (block.primitive === BOT_GROUP_CHAT_PRIMITIVE) return 2;
  if (block.primitive === BOT_GROUP_EXECUTION_PRIMITIVE) {
    return recordOf(block.data)?.supportsGroupExecution === true ? 1 : 0;
  }
  return 0;
}

export function botGroupChatDataFromResource(
  resource: Pick<RemoteResource, 'blocks'>,
): BotGroupRemoteChatData | null {
  const block = resource.blocks?.find(
    (candidate) =>
      candidate.primitive === BOT_GROUP_CHAT_PRIMITIVE ||
      candidate.primitive === BOT_GROUP_READ_ONLY_PRIMITIVE ||
      candidate.primitive === BOT_GROUP_EXECUTION_PRIMITIVE,
  );
  const data = block ? parseBotGroupChatData(block.data) : null;
  if (!data || !block) return null;
  if (block.primitive === BOT_GROUP_EXECUTION_PRIMITIVE) {
    return { ...data, supportsGroupExecution: recordOf(block.data)?.supportsGroupExecution === true };
  }
  if (block.primitive === BOT_GROUP_READ_ONLY_PRIMITIVE) {
    return { ...data, supportsGroupExecution: false };
  }
  return data;
}

export function isBotGroupUnsupportedError(err: unknown): boolean {
  const code =
    err && typeof err === 'object' && typeof (err as { code?: unknown }).code === 'string'
      ? (err as { code: string }).code
      : '';
  const msg = err instanceof Error ? err.message : String(err ?? '');
  if (code === 'HOST_NOT_READY' || /\bHOST_NOT_READY\b/i.test(msg)) {
    return false;
  }
  if (
    code === 'NOT_FOUND' ||
    code === 'CHANNEL_NOT_ALLOWED' ||
    code === 'UNSUPPORTED_CAPABILITY' ||
    code === 'UNSUPPORTED_PROTOCOL'
  ) {
    return true;
  }
  return /\b(?:NOT_FOUND|CHANNEL_NOT_ALLOWED|UNSUPPORTED_CAPABILITY|UNSUPPORTED_PROTOCOL)\b/i.test(
    msg,
  );
}

export type BotGroupUserErrorKey =
  | 'botGroup.error.loadFailed'
  | 'botGroup.error.sendFailed'
  | 'botGroup.error.actionFailed'
  | 'botGroup.error.permissionDenied'
  | 'botGroup.state.archived'
  | 'botGroup.state.dissolved'
  | 'botGroup.state.offline'
  | 'botGroup.state.topicManagersOnly';

export function resolveBotGroupErrorKey(
  err: unknown,
  fallback: 'load' | 'send' | 'action',
): BotGroupUserErrorKey {
  const code =
    err && typeof err === 'object' && typeof (err as { code?: unknown }).code === 'string'
      ? (err as { code: string }).code.toUpperCase()
      : '';
  const msg = err instanceof Error ? err.message : String(err ?? '');
  const haystack = `${code} ${msg}`.toUpperCase();
  if (haystack.includes('GROUP_ARCHIVED')) return 'botGroup.state.archived';
  if (haystack.includes('GROUP_DISSOLVED')) return 'botGroup.state.dissolved';
  if (haystack.includes('TOPIC_POST_FORBIDDEN')) return 'botGroup.state.topicManagersOnly';
  if (
    haystack.includes('PERMISSION_DENIED') ||
    haystack.includes('ROLE_REQUIRED') ||
    haystack.includes('ALL_BOTS_MENTION_DISABLED')
  ) {
    return 'botGroup.error.permissionDenied';
  }
  if (
    haystack.includes('OFFLINE') ||
    haystack.includes('HOST_NOT_READY') ||
    haystack.includes('CHAT_UNAVAILABLE')
  ) {
    return 'botGroup.state.offline';
  }
  if (fallback === 'load') return 'botGroup.error.loadFailed';
  if (fallback === 'send') return 'botGroup.error.sendFailed';
  return 'botGroup.error.actionFailed';
}

function isRunnerConnectable(runner: RunnerDevice | undefined): boolean {
  return Boolean(runner && runner.online && runner.remoteControlEnabled);
}

function platformRank(platform: string | undefined): number {
  if (platform === 'darwin' || platform === 'win32') return 2;
  if (platform === 'linux') return 1;
  return 0;
}

export function compareBotGroupHosts(
  a: BotGroupHostEntry,
  b: BotGroupHostEntry,
  runnerById: ReadonlyMap<string, RunnerDevice>,
): number {
  const runnerA = runnerById.get(a.deviceId);
  const runnerB = runnerById.get(b.deviceId);
  const onlineDiff = Number(isRunnerConnectable(runnerB)) - Number(isRunnerConnectable(runnerA));
  if (onlineDiff !== 0) return onlineDiff;

  const tierA = a.executionTier ?? (platformRank(runnerA?.platform) >= 2 ? 2 : 1);
  const tierB = b.executionTier ?? (platformRank(runnerB?.platform) >= 2 ? 2 : 1);
  if (tierB !== tierA) return tierB - tierA;

  const tsA = a.item.display.timestamp ?? 0;
  const tsB = b.item.display.timestamp ?? 0;
  if (tsB !== tsA) return tsB - tsA;

  const linkedDiff = Number(Boolean(runnerB?.linked)) - Number(Boolean(runnerA?.linked));
  if (linkedDiff !== 0) return linkedDiff;

  const rttA = typeof runnerA?.rttMs === 'number' ? runnerA.rttMs : Number.MAX_SAFE_INTEGER;
  const rttB = typeof runnerB?.rttMs === 'number' ? runnerB.rttMs : Number.MAX_SAFE_INTEGER;
  if (rttA !== rttB) return rttA - rttB;

  return a.deviceId.localeCompare(b.deviceId);
}

export function buildUnifiedBotGroups(
  hostEntries: readonly BotGroupHostEntry[],
  runners: readonly RunnerDevice[],
): UnifiedBotGroup[] {
  const runnerById = new Map(runners.map((runner) => [runner.deviceId, runner]));
  const byGroupId = new Map<string, BotGroupHostEntry[]>();
  for (const entry of hostEntries) {
    if (
      entry.item.ref.collectionId !== BOT_GROUP_REMOTE_COLLECTION_ID ||
      entry.item.ref.kind !== BOT_GROUP_REMOTE_RESOURCE_KIND ||
      !entry.item.ref.id
    ) {
      continue;
    }
    const list = byGroupId.get(entry.item.ref.id);
    if (list) {
      const existingIdx = list.findIndex((item) => item.deviceId === entry.deviceId);
      if (existingIdx >= 0) {
        list[existingIdx] = entry;
      } else {
        list.push(entry);
      }
    } else {
      byGroupId.set(entry.item.ref.id, [entry]);
    }
  }

  const out: UnifiedBotGroup[] = [];
  for (const [groupId, entries] of byGroupId.entries()) {
    const sorted = [...entries].sort((a, b) => compareBotGroupHosts(a, b, runnerById));
    const primary = sorted[0]!;
    const hosts: Record<string, BotGroupHostEntry> = {};
    for (const entry of sorted) {
      hosts[entry.deviceId] = entry;
    }
    const hasOnlineHost = sorted.some((entry) => isRunnerConnectable(runnerById.get(entry.deviceId)));
    out.push({
      id: groupId,
      primaryDeviceId: primary.deviceId,
      hostDeviceIds: sorted.map((entry) => entry.deviceId),
      hosts,
      item: primary.item,
      hasOnlineHost,
    });
  }

  out.sort((a, b) => {
    const tsDiff = (b.item.display.timestamp ?? 0) - (a.item.display.timestamp ?? 0);
    if (tsDiff !== 0) return tsDiff;
    return a.id.localeCompare(b.id);
  });
  return out;
}

export function resolveBotGroupTitle(group: UnifiedBotGroup, locale: string): string {
  return resolveRemoteText(group.item.display.title, locale).trim() || group.id;
}

export function resolveBotGroupPictureUrl(group: UnifiedBotGroup): string | null {
  return botGroupPictureFromAvatar(group.item.display.avatar);
}

export function resolveBotGroupExternal(
  group: UnifiedBotGroup,
  detail?: BotGroupRemoteChatData | null,
): boolean {
  if (detail?.external === true) return true;
  return Boolean(group.item.display.badges?.some((badge) => badge.tone === 'external'));
}

export function resolveBotGroupPreviewText(group: UnifiedBotGroup, locale: string): string {
  if (group.item.display.preview) {
    const textValue = resolveRemoteText(group.item.display.preview, locale).trim();
    if (textValue) return textValue;
  }
  if (group.item.display.subtitle) {
    const sub = resolveRemoteText(group.item.display.subtitle, locale).trim();
    if (sub) return sub;
  }
  return '';
}

export function resolveBotGroupActivityAt(
  group: UnifiedBotGroup,
  detail?: BotGroupRemoteChatData | null,
): number {
  const itemTs = group.item.display.timestamp ?? 0;
  const detailTs = detail
    ? Math.max(detail.lastMessage?.createdAt ?? 0, detail.lastReplyAt ?? 0, detail.createdAt)
    : 0;
  return Math.max(itemTs, detailTs);
}

export function resolveBotGroupSidebarMembers(
  group: UnifiedBotGroup,
  buddies: readonly BuddyProfile[],
  locale: string,
  detail?: BotGroupRemoteChatData | null,
): BotGroupMemberView[] {
  if (detail && detail.members.length > 0) {
    return detail.members;
  }
  const buddyByBotId = new Map<string, BuddyProfile>();
  for (const buddy of buddies) {
    if (buddy.botId && !buddyByBotId.has(buddy.botId)) {
      buddyByBotId.set(buddy.botId, buddy);
    }
    if (buddy.memberKeys) {
      for (const mk of buddy.memberKeys) {
        if (mk.botId && !buddyByBotId.has(mk.botId)) {
          buddyByBotId.set(mk.botId, buddy);
        }
      }
    }
  }
  return botGroupMemberLinks(group.item, locale).map((link) => {
    const matched = buddyByBotId.get(link.botId);
    return {
      botId: link.botId,
      name: link.label || matched?.name || link.botId,
      avatar: matched?.avatar ?? '',
      avatarColor: matched?.avatarColor ?? '',
      status: 'active',
      actorKind: 'bot',
      ...(matched?.executorId ? { homeDeviceId: matched.executorId } : {}),
    };
  });
}

function compareNumericSeq(a: string | undefined, b: string | undefined): number {
  if (!a && !b) return 0;
  if (!a) return -1;
  if (!b) return 1;
  try {
    const ba = BigInt(a);
    const bb = BigInt(b);
    return ba > bb ? 1 : ba < bb ? -1 : 0;
  } catch {
    return a.localeCompare(b);
  }
}

export function resolveBotGroupUnreadInfo(
  group: UnifiedBotGroup,
  localRead: BotGroupLocalReadState | undefined,
  detail?: BotGroupRemoteChatData | null,
): { unread: boolean; count: number; mentioned: boolean; muted: boolean } {
  const muted = detail?.notificationMode === 'none';
  const itemLastReplyAt = group.item.display.lastReplyAt ?? 0;
  const detailLatestAt = detail
    ? Math.max(detail.lastReplyAt ?? 0, detail.lastMessage?.createdAt ?? 0)
    : 0;
  const detailIsFreshForReplies = Boolean(detail && itemLastReplyAt <= detailLatestAt);

  if (detail?.serverUnread && detailIsFreshForReplies) {
    const latestSeq = detail.messages
      .filter((m) => !m.deleted && !m.threadRootId && m.serverSequence)
      .at(-1)?.serverSequence;
    const locallyCaughtUp =
      Boolean(latestSeq && localRead?.lastReadSeq) &&
      compareNumericSeq(localRead!.lastReadSeq, latestSeq) >= 0;
    const count = locallyCaughtUp ? 0 : detail.serverUnread.count;
    return {
      unread: count > 0,
      count,
      mentioned: count > 0 && detail.serverUnread.mentioned,
      muted,
    };
  }
  if (itemLastReplyAt <= 0) {
    return { unread: false, count: 0, mentioned: false, muted };
  }
  const serverLastRead = group.item.display.lastReadAt ?? 0;
  const localLastRead = localRead?.lastReadAt ?? 0;
  const effectiveReadAt = Math.max(serverLastRead, localLastRead);
  if (effectiveReadAt === 0 && group.item.display.lastReadAt === undefined) {
    return { unread: false, count: 0, mentioned: false, muted };
  }
  const unread = itemLastReplyAt > effectiveReadAt;
  return { unread, count: unread ? 1 : 0, mentioned: false, muted };
}

export function resolveBotGroupRunningState(
  group: UnifiedBotGroup,
  detail?: BotGroupRemoteChatData | null,
): { running: boolean; awaiting: boolean; error: boolean } {
  const itemTs = group.item.display.timestamp ?? 0;
  const detailTs = detail ? Math.max(detail.updatedAt, detail.lastReplyAt ?? 0) : 0;
  if (detail && !detail.archived && !detail.dissolvedAt && itemTs <= detailTs) {
    const speakers = detail.round.speakers;
    const awaiting =
      speakers.some((s) => s.executionStatus === 'needs_input') ||
      detail.openPlan?.status === 'proposed' ||
      detail.openPlan?.status === 'waiting';
    const running = speakers.length > 0 || detail.speakingBotIds.length > 0;
    return { running, awaiting, error: false };
  }
  const phase = group.item.display.teammateActivity?.phase;
  return {
    running: phase === 'running',
    awaiting: phase === 'needs-interaction' || phase === 'awaiting',
    error: phase === 'error',
  };
}

export async function listRemoteBotGroupsOnDevice(
  deviceId: string,
  locale: string,
): Promise<RemoteCollectionItem[]> {
  const req: RemoteCollectionListRequest = {
    client: buildBotGroupClientDescriptor(locale),
    collectionId: BOT_GROUP_REMOTE_COLLECTION_ID,
    limit: 200,
  };
  const res = await api.remoteResourceList(deviceId, req);
  if (!res || !Array.isArray(res.items)) return [];
  return res.items.filter(
    (item) =>
      item.ref.collectionId === BOT_GROUP_REMOTE_COLLECTION_ID &&
      item.ref.kind === BOT_GROUP_REMOTE_RESOURCE_KIND,
  );
}

export async function getRemoteBotGroupOnDevice(
  deviceId: string,
  groupId: string,
  locale: string,
): Promise<{
  data: BotGroupRemoteChatData;
  executionTier: BotGroupExecutionTier;
  lastReadAt?: number;
} | null> {
  const req: RemoteResourceGetRequest = {
    client: buildBotGroupClientDescriptor(locale),
    ref: botGroupResourceRef(groupId),
  };
  const resource = await api.remoteResourceGet(deviceId, req);
  if (!resource) return null;
  const data = botGroupChatDataFromResource(resource);
  if (!data) return null;
  return {
    data,
    executionTier: botGroupExecutionTierFromResource(resource),
    lastReadAt: finite(resource.display?.lastReadAt) ?? undefined,
  };
}

export async function invokeRemoteBotGroupAction(
  deviceId: string,
  groupId: string,
  actionId: string,
  locale: string,
  input?: Record<string, unknown>,
): Promise<RemoteActionInvokeResponse | null> {
  const req: RemoteActionInvokeRequest = {
    client: buildBotGroupClientDescriptor(locale),
    collectionId: BOT_GROUP_REMOTE_COLLECTION_ID,
    resourceRef: botGroupResourceRef(groupId),
    actionId,
    ...(input ? { input } : {}),
  };
  return api.remoteResourceInvoke(deviceId, req);
}

const LIST_STORAGE_PREFIX = 'nara_bot_groups_list_v1:';
const READ_STORAGE_PREFIX = 'nara_bot_groups_read_v1:';
const DETAIL_STORAGE_PREFIX = 'nara_bot_groups_detail_v1:';

export const botGroupsListStore = createScopedStore<UnifiedBotGroup[], string>({
  prefix: LIST_STORAGE_PREFIX,
  key: (scope) => (scope ? `${LIST_STORAGE_PREFIX}${scope}` : null),
  scopeOf: (scope) => scope || null,
  accountScoped: true,
  versioned: true,
  defaultValue: () => [],
  encode: (groups) => groups.slice(0, MAX_PERSISTED_GROUPS),
  decode: (data) => {
    if (!Array.isArray(data)) return [];
    return data
      .filter((entry): entry is UnifiedBotGroup => {
        const rec = recordOf(entry);
        return Boolean(
          rec &&
            typeof rec.id === 'string' &&
            typeof rec.primaryDeviceId === 'string' &&
            Array.isArray(rec.hostDeviceIds) &&
            recordOf(rec.hosts) &&
            recordOf(rec.item),
        );
      })
      .slice(0, MAX_PERSISTED_GROUPS);
  },
});

export const botGroupReadStore = createScopedStore<Record<string, BotGroupLocalReadState>, string>({
  prefix: READ_STORAGE_PREFIX,
  key: (scope) => (scope ? `${READ_STORAGE_PREFIX}${scope}` : null),
  scopeOf: (scope) => scope || null,
  accountScoped: true,
  versioned: true,
  defaultValue: () => ({}),
  encode: (value) => value,
  decode: (data) => {
    const rec = recordOf(data);
    if (!rec) return {};
    const out: Record<string, BotGroupLocalReadState> = {};
    for (const [groupId, raw] of Object.entries(rec)) {
      const entry = recordOf(raw);
      if (!entry) continue;
      const lastReadAt = finite(entry.lastReadAt) ?? undefined;
      const lastReadSeq =
        typeof entry.lastReadSeq === 'string' && /^\d{1,30}$/.test(entry.lastReadSeq)
          ? entry.lastReadSeq
          : undefined;
      if (lastReadAt !== undefined || lastReadSeq !== undefined) {
        out[groupId] = {
          ...(lastReadAt !== undefined ? { lastReadAt } : {}),
          ...(lastReadSeq !== undefined ? { lastReadSeq } : {}),
        };
      }
    }
    return out;
  },
});

const botGroupDetailStore = createScopedStore<Record<string, BotGroupRemoteChatData>, string>({
  prefix: DETAIL_STORAGE_PREFIX,
  key: (scope) => (scope ? `${DETAIL_STORAGE_PREFIX}${scope}` : null),
  scopeOf: (scope) => scope || null,
  accountScoped: true,
  versioned: true,
  defaultValue: () => ({}),
  onClear: (scope) => {
    if (!scope) {
      detailMemoryCache.clear();
      return;
    }
    const prefix = `${scope}::`;
    for (const key of [...detailMemoryCache.keys()]) {
      if (key.startsWith(prefix)) detailMemoryCache.delete(key);
    }
  },
  encode: (map) => {
    const entries = Object.entries(map).slice(-MAX_PERSISTED_DETAILS);
    return Object.fromEntries(
      entries.map(([groupId, detail]) => [
        groupId,
        {
          ...detail,
          messages: detail.messages.slice(-MAX_PERSISTED_MESSAGES_PER_GROUP),
        },
      ]),
    );
  },
  decode: (data) => {
    const rec = recordOf(data);
    if (!rec) return {};
    const out: Record<string, BotGroupRemoteChatData> = {};
    for (const [groupId, raw] of Object.entries(rec)) {
      const parsed = parseBotGroupChatData(raw);
      if (parsed) out[groupId] = parsed;
    }
    return out;
  },
});

export function peekCachedBotGroupDetail(
  scope: string | null,
  groupId: string,
): BotGroupRemoteChatData | null {
  if (!scope || !groupId) return null;
  const key = `${scope}::${groupId}`;
  const mem = detailMemoryCache.get(key);
  if (mem) return mem;
  const persisted = botGroupDetailStore.get(scope)[groupId] ?? null;
  if (persisted) {
    detailMemoryCache.set(key, persisted);
  }
  return persisted;
}

export function writeCachedBotGroupDetail(
  scope: string | null,
  detail: BotGroupRemoteChatData,
): void {
  if (!scope || !detail.id) return;
  const key = `${scope}::${detail.id}`;
  detailMemoryCache.delete(key);
  detailMemoryCache.set(key, detail);
  while (detailMemoryCache.size > MAX_MEMORY_DETAIL_CACHE) {
    const oldest = detailMemoryCache.keys().next().value;
    if (!oldest) break;
    detailMemoryCache.delete(oldest);
  }
  const prev = botGroupDetailStore.get(scope);
  const next: Record<string, BotGroupRemoteChatData> = { ...prev };
  delete next[detail.id];
  next[detail.id] = detail;
  botGroupDetailStore.set(scope, next);
}

export function clearArchivedFlagInCachedBotGroupDetails(
  scope: string | null,
  activeGroupIds: ReadonlySet<string>,
): string[] {
  if (!scope || activeGroupIds.size === 0) return [];
  const clearedIds: string[] = [];
  const prev = botGroupDetailStore.get(scope);
  let storeChanged = false;
  const next: Record<string, BotGroupRemoteChatData> = { ...prev };
  for (const groupId of activeGroupIds) {
    const key = `${scope}::${groupId}`;
    const mem = detailMemoryCache.get(key);
    if (mem?.archived) {
      const updated: BotGroupRemoteChatData = { ...mem, archived: false };
      detailMemoryCache.set(key, updated);
      next[groupId] = updated;
      storeChanged = true;
      clearedIds.push(groupId);
      continue;
    }
    const persisted = prev[groupId];
    if (persisted?.archived) {
      const updated: BotGroupRemoteChatData = { ...persisted, archived: false };
      detailMemoryCache.set(key, updated);
      next[groupId] = updated;
      storeChanged = true;
      clearedIds.push(groupId);
    }
  }
  if (storeChanged) {
    botGroupDetailStore.set(scope, next);
  }
  return clearedIds;
}

export function updateLocalBotGroupRead(
  scope: string | null,
  groupId: string,
  patch: BotGroupLocalReadState,
): Record<string, BotGroupLocalReadState> {
  if (!scope || !groupId) return {};
  const prev = botGroupReadStore.get(scope);
  const current = prev[groupId] ?? {};
  const nextAt = Math.max(current.lastReadAt ?? 0, patch.lastReadAt ?? 0);
  const nextSeq =
    compareNumericSeq(patch.lastReadSeq, current.lastReadSeq) > 0
      ? patch.lastReadSeq
      : current.lastReadSeq;
  const next: Record<string, BotGroupLocalReadState> = {
    ...prev,
    [groupId]: {
      ...(nextAt > 0 ? { lastReadAt: nextAt } : {}),
      ...(nextSeq ? { lastReadSeq: nextSeq } : {}),
    },
  };
  botGroupReadStore.set(scope, next);
  return next;
}
