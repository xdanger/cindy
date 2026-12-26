import {
  BOT_GROUP_RUNTIME_FAILURE_PREFIX,
  botGroupModelRecoveryTarget,
  readBotGroupRuntimeFailureDetail,
  type BotGroupCapabilityNoticeCode,
  type BotGroupMemberView,
  type BotGroupMessageView,
  type BotGroupRuntimeFailureCode,
  type BotGroupRuntimeFailureReason,
} from '@cindy/maker-shared/botGroupChat';
import {
  botGroupNoticeVariant,
  chatGroupHumanDisplayName,
  type BotGroupNoticeVariant,
} from '@cindy/maker-shared/botGroupPresentation';
import type { MessageKey, useI18n } from '../../i18n';

const VARIANT_KEYS: Readonly<Record<Exclude<BotGroupNoticeVariant, 'memberJoined'>, MessageKey>> = {
  memberFailed: 'botGroup.notice.generic',
  memberTimeout: 'botGroup.notice.memberTimeout',
  memberUnavailable: 'botGroup.notice.memberUnavailable',
  planFailed: 'botGroup.notice.planFailed',
  planStopped: 'botGroup.notice.planStopped',
  workdirUnavailable: 'botGroup.notice.workdirUnavailable',
  stepFailed: 'botGroup.notice.stepFailed',
  stepTimeout: 'botGroup.notice.stepTimeout',
  stepUnavailable: 'botGroup.notice.stepUnavailable',
};

const REASON_KEYS: Readonly<Record<BotGroupRuntimeFailureReason, MessageKey>> = {
  unclaimed_timeout: 'botGroup.notice.unclaimedTimeout',
};

const FAILURE_KEYS: Readonly<
  Record<Exclude<BotGroupRuntimeFailureCode, 'MODEL_UNAVAILABLE'>, MessageKey>
> = {
  IMAGE_INPUT_UNSUPPORTED: 'botGroup.notice.imageUnsupported',
  AUTH_REQUIRED: 'botGroup.notice.authRequired',
  RATE_LIMITED: 'botGroup.notice.rateLimited',
  UPSTREAM_OVERLOADED: 'botGroup.notice.overloaded',
  QUOTA_EXCEEDED: 'botGroup.notice.quotaExceeded',
  NETWORK_ERROR: 'botGroup.notice.networkError',
  RUNTIME_TIMEOUT: 'botGroup.notice.runtimeTimeout',
  RUNTIME_ERROR: 'botGroup.notice.runtimeError',
  REMOTE_DEVICE_LIMIT: 'botGroup.notice.deviceLimit',
  REMOTE_TOTAL_LIMIT: 'botGroup.notice.totalLimit',
};

const MODEL_KEYS: Readonly<Record<ReturnType<typeof botGroupModelRecoveryTarget>, MessageKey>> = {
  assistant: 'botGroup.notice.modelAssistant',
  buddy: 'botGroup.notice.modelBuddy',
  unknown: 'botGroup.notice.modelUnknown',
};

const CAPABILITY_KEYS: Readonly<Record<BotGroupCapabilityNoticeCode, MessageKey>> = {
  GROUP_AUTHORIZATION_REQUIRED: 'botGroup.notice.groupAuthRequired',
  GROUP_AUTHORIZATION_UNAVAILABLE: 'botGroup.notice.groupAuthUnavailable',
  ATTACHMENTS_UNAVAILABLE: 'botGroup.notice.attachmentsUnavailable',
  ATTACHMENTS_DOWNLOAD_FAILED: 'botGroup.notice.attachmentsDownload',
  ATTACHMENTS_LIMIT_REACHED: 'botGroup.notice.attachmentsLimit',
  ATTACHMENTS_DOWNLOAD_FAILED_AND_LIMIT_REACHED: 'botGroup.notice.attachmentsUnavailable',
  GROUP_ASSISTANT_UNAVAILABLE: 'botGroup.notice.assistantUnavailable',
  GROUP_ASSISTANT_DEVICE_REQUIRED: 'botGroup.notice.assistantDeviceRequired',
  GROUP_ASSISTANT_DEVICE_OFFLINE: 'botGroup.notice.assistantDeviceOffline',
  READ_ONLY_ENGINE_UNSUPPORTED: 'botGroup.notice.readOnlyUnsupported',
  CHAT_ONLY_ENGINE_UNSUPPORTED: 'botGroup.notice.chatOnlyUnsupported',
};

export function isBotGroupRuntimeFailureNotice(
  message: Pick<BotGroupMessageView, 'content' | 'runtimeFailureCode' | 'runtimeFailureReason'>,
): boolean {
  return Boolean(
    message.runtimeFailureCode ||
      message.runtimeFailureReason ||
      message.content.trim().startsWith(BOT_GROUP_RUNTIME_FAILURE_PREFIX),
  );
}

export function botGroupNoticeText(
  message: BotGroupMessageView,
  members: readonly BotGroupMemberView[],
  t: ReturnType<typeof useI18n>['t'],
): string {
  const content = message.content.trim();
  if (content && !content.startsWith(BOT_GROUP_RUNTIME_FAILURE_PREFIX)) return content;

  const member = message.authorBotId
    ? members.find((m) => m.botId === message.authorBotId || m.actorId === message.authorBotId)
    : undefined;
  const name =
    message.authorName.trim() ||
    (member && chatGroupHumanDisplayName(member)) ||
    t('botGroup.role.buddy');

  if (message.capabilityNoticeCode) return t(CAPABILITY_KEYS[message.capabilityNoticeCode], { name });

  const failureCode = message.runtimeFailureCode ?? readBotGroupRuntimeFailureDetail(content);
  if (message.runtimeFailureReason) return t(REASON_KEYS[message.runtimeFailureReason], { name });
  if (failureCode === 'MODEL_UNAVAILABLE') {
    return t(MODEL_KEYS[botGroupModelRecoveryTarget(member)], { name });
  }
  if (failureCode) return t(FAILURE_KEYS[failureCode], { name });

  const variant = botGroupNoticeVariant(message.noticeCode, message.planId !== null);
  if (variant === 'memberJoined') return t('botGroup.timeline.joined', { names: name });
  return t(variant ? VARIANT_KEYS[variant] : 'botGroup.notice.generic', { name });
}
