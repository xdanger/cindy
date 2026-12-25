import { remoteInputRefusal } from '@cindy/device-link';
import { isWorkdirMissingProjectionError } from '@cindy/maker-shared/agent-input-projection';
import { formatRemoteError } from '@cindy/maker-shared/device-link-contract';
import {
  isAcpModelNotOfferedStartupError,
  isProviderSafetyRefusalError,
  localizeSubscriptionAccountError,
  localizeUnavailableModelGroup,
  parseAgentErrorCode,
  PROVIDER_SAFETY_REFUSAL_REASON,
  REQUEST_BUDGET_EXCEEDED_REASON,
  redactSensitiveText,
} from '@cindy/maker-shared/error-redaction';
import { isHiddenPendingQueueClientId } from '@cindy/maker-shared/queue';
import { isCompanionModelRequiredError } from './companionModelRequired';
import type { MessageKey } from './i18n/en';
import { isSupportedLocale, modernLocaleOf } from './i18n/locales';
import { MAINTENANCE_RETRY_ERROR_CODE } from './runtimeErrorCodes';
import type { ThreadInputProjection } from './types';

export type CodedErrorTranslate = (
  key: MessageKey,
  params?: Record<string, string | number>,
) => string;

export interface LocalizeCodedErrorOptions {
  locale?: string;
  reason?: string | null;
  projection?: Pick<
    ThreadInputProjection,
    'pendingQueue' | 'recoveryClientId' | 'recoveryKind' | 'queueHoldPerMessage'
  > | null;
}

export const MAINTENANCE_RETRY_WIRE_MESSAGE = '[PRECONDITION_FAILED] MAINTENANCE_RETRY: retry later';

const RELAY_NOT_CONNECTED = 'not connected to relay';

const SUBSCRIPTION_ERROR_KEYS: ReadonlyMap<string, MessageKey> = new Map([
  ['chat.subscriptionAccountError.loginRequired', 'thread.error.subLoginRequired'],
  ['chat.subscriptionAccountError.poolVerification', 'thread.error.subPoolVerification'],
  ['chat.subscriptionAccountError.poolModelLimited', 'thread.error.subPoolModelLimited'],
  ['chat.subscriptionAccountError.poolCooling', 'thread.error.subPoolCooling'],
  ['chat.subscriptionAccountError.poolRetryUntil', 'thread.error.subPoolRetryUntil'],
  ['chat.subscriptionAccountError.poolUnavailable', 'thread.error.subPoolUnavailable'],
  ['chat.subscriptionAccountError.signingIn', 'thread.error.subSigningIn'],
  ['chat.subscriptionAccountError.unreachable', 'thread.error.subUnreachable'],
  ['chat.subscriptionAccountError.rechecking', 'thread.error.subRechecking'],
  ['chat.subscriptionAccountError.providerGroupMemberPaused', 'thread.error.providerGroupMemberPaused'],
  ['chat.subscriptionAccountError.providerGroupMemberRemoved', 'thread.error.providerGroupMemberRemoved'],
  ['chat.subscriptionAccountError.providerGroupMemberUnavailable', 'thread.error.providerGroupMemberUnavailable'],
  ['chat.subscriptionAccountError.providerGroupModelCoolingUntil', 'thread.error.providerGroupModelCoolingUntil'],
  ['chat.subscriptionAccountError.providerGroupModelCooling', 'thread.error.providerGroupModelCooling'],
  ['chat.subscriptionAccountError.providerGroupCoolingUntil', 'thread.error.providerGroupCoolingUntil'],
  ['chat.subscriptionAccountError.providerGroupCooling', 'thread.error.providerGroupCooling'],
  ['chat.subscriptionAccountError.unavailable', 'thread.error.subUnavailable'],
  ['chat.subscriptionAccountError.limitedUntil', 'thread.error.subLimitedUntil'],
  ['chat.subscriptionAccountError.limited', 'thread.error.subLimited'],
  ['chat.subscriptionAccountError.poolOtherSignedOut', 'thread.error.subPoolOtherSignedOut'],
  ['chat.subscriptionAccountError.legacy', 'thread.error.subLegacy'],
]);

const MODEL_GROUP_ERROR_KEYS: ReadonlyMap<string, MessageKey> = new Map([
  ['modelGroups.picker.switchUnavailable', 'thread.error.routeSwitchUnavailable'],
  ['modelGroups.picker.selectedRouteUnavailable', 'thread.error.routeSelectedUnavailable'],
  ['modelGroups.why.off', 'thread.error.routeWhyOff'],
  ['modelGroups.why.unavailable', 'thread.error.routeWhyUnavailable'],
  ['modelGroups.why.limited', 'thread.error.routeWhyLimited'],
  ['modelGroups.why.belowReserve', 'thread.error.routeWhyBelowReserve'],
  ['modelGroups.why.tight', 'thread.error.routeWhyTight'],
  ['modelGroups.why.noVision', 'thread.error.routeWhyNoVision'],
]);

const TURN_PERMISSION_POLICY_UNSUPPORTED_AGENT_PREFIX = 'TURN_PERMISSION_POLICY_UNSUPPORTED:agent:';

const AGENT_ERROR_CODE_KEYS: ReadonlyMap<string, MessageKey> = new Map([
  ['PLUGIN_ENGINE_RESUME_TIMEOUT', 'thread.error.pluginEngineResumeTimeout'],
  ['PLUGIN_ENGINE_RESUME_UNAVAILABLE', 'thread.error.pluginEngineResumeUnavailable'],
  ['PLUGIN_ENGINE_REMOTE_TOOLS_UNSUPPORTED', 'thread.error.pluginEngineRemoteToolsUnsupported'],
  ['SUBSCRIPTION_ACCOUNTS_FULL', 'thread.error.subscriptionAccountsFull'],
  ['MODEL_WINDOW_TARGET_CONTEXT_UNKNOWN', 'thread.error.modelWindowTargetContextUnknown'],
  ['DEVICE_LINK_MEDIA_TRANSFER_FAILED', 'thread.error.attachmentTransferFailed'],
  ['DEVICE_LINK_MEDIA_ACCESS_DENIED', 'thread.error.attachmentAccessDenied'],
]);

const ATTACHMENT_SOURCE_UNAVAILABLE_RE =
  /^(?:(?:LAZY_CREATE_FAILED|REHYDRATE_FAILED):\s*)?\[ATTACHMENT_SOURCE_UNAVAILABLE\](?:\s|$)/;

const MODEL_CONTEXT_USAGE_UNKNOWN_RE =
  /^(?:(?:LAZY_CREATE_FAILED|REHYDRATE_FAILED):\s*)?\[MODEL_CONTEXT_USAGE_UNKNOWN\](?:\s|$)/;
const MODEL_RESELECT_MARKER = 'choose the model again';
const REMOTE_CONTEXT_USAGE_REFUSALS: ReadonlySet<string> = new Set(
  [
    'current context usage is unknown and the target window cannot be verified to retain it',
    'verified model-window confirmation usage is unavailable',
    'Pi cannot verify the replacement window before retiring the current runtime',
    'the final Pi window cannot safely retain the current context',
  ].map((message) => `[PRECONDITION_FAILED] ${message}`),
);

const ATTACHMENT_TRANSFER_REASON_RE = /^Attachment transfer failed \(([a-z0-9_]+)\)$/;
const ATTACHMENT_TRANSFER_REASON_KEYS: ReadonlyMap<string, MessageKey> = new Map([
  ['download_timeout', 'thread.error.attachmentDownloadTimeout'],
  ['download_empty', 'thread.error.attachmentDownloadEmpty'],
  ['download_failed', 'thread.error.attachmentDownloadFailed'],
  ['download_http_403', 'thread.error.attachmentDownloadHttp403'],
  ['download_http_503', 'thread.error.attachmentDownloadHttp503'],
  ['integrity_mismatch', 'thread.error.attachmentIntegrityMismatch'],
  ['peer_denied', 'thread.error.attachmentPeerDenied'],
  ['peer_cancelled', 'thread.error.attachmentPeerCancelled'],
  ['peer_unavailable', 'thread.error.attachmentPeerUnavailable'],
  ['local_storage_failed', 'thread.error.attachmentLocalStorageFailed'],
  ['source_unavailable', 'thread.error.attachmentSourceUnavailable'],
  ['media_backend_unavailable', 'thread.error.attachmentBackendUnavailable'],
]);

const REJECTED_BEFORE_DISPATCH_RE = /^provider-rejected-before-dispatch: \[([A-Z_]+)\] /;
const REJECTED_BEFORE_DISPATCH_KEYS: ReadonlyMap<string, MessageKey> = new Map([
  ['ACP_IMAGE_PROMPT_TOO_LARGE', 'thread.error.acpImagePromptTooLarge'],
  ['SHARED_TURN_BUSY', 'thread.error.sharedTurnBusy'],
  ['SHARED_TURN_STOPPED', 'thread.error.sharedTurnStopped'],
]);

const ERROR_REASON_KEYS: ReadonlyMap<string, MessageKey> = new Map([
  [PROVIDER_SAFETY_REFUSAL_REASON, 'thread.error.providerSafetyRefusal'],
  [REQUEST_BUDGET_EXCEEDED_REASON, 'thread.error.requestBudgetExceeded'],
  ['orca_worker_archived_mid_turn', 'thread.error.orcaWorkerArchivedMidTurn'],
  ['session_closed_mid_turn', 'thread.error.sessionClosedMidTurn'],
  ['session_event_loop_crashed', 'thread.error.sessionInterrupted'],
  ['pi-tool-result-unknown', 'thread.error.piToolResultUnknown'],
]);

const MODEL_IMAGE_INPUT_UNSUPPORTED_MARKER = '[MODEL_IMAGE_INPUT_UNSUPPORTED]';
const PI_IMAGE_INPUT_UNSUPPORTED_MARKER = '[PI_IMAGE_INPUT_UNSUPPORTED]';

const PI_GATEWAY_AUTH_ERRORS = new Set([
  'LAZY_CREATE_FAILED: pi not authenticated: cindy_gateway_key_unavailable',
  'REHYDRATE_FAILED: pi not authenticated: cindy_gateway_key_unavailable',
]);

const CODEX_STARTUP_NO_OAUTH_ERRORS = new Set([
  'LAZY_CREATE_FAILED: codex not authenticated: no_oauth',
  'REHYDRATE_FAILED: codex not authenticated: no_oauth',
]);

const CODEX_AUTH_ERRORS = new Set([
  ...CODEX_STARTUP_NO_OAUTH_ERRORS,
  'codex not authenticated: no_oauth',
  'LAZY_CREATE_FAILED: codex not authenticated: user_disconnected',
  'REHYDRATE_FAILED: codex not authenticated: user_disconnected',
  'codex not authenticated: user_disconnected',
]);

const PI_SWITCH_SESSION_TIMEOUT_RE =
  /^(?:LAZY_CREATE_FAILED|REHYDRATE_FAILED): pi rpc timeout after \d+ms: switch_session$/;
const PI_MODEL_UNAVAILABLE_RE =
  /^(?:LAZY_CREATE_FAILED|REHYDRATE_FAILED): Model '([^'\r\n]+)' is unavailable in the current Pi catalog\.(?: Choose a different model for this task\.)?$/;

const SHARE_LIMIT_ERROR_KEYS: ReadonlyArray<readonly [marker: string, key: MessageKey]> = [
  ['[REMOTE_AGENT_OWNER_TOKEN_LIMIT_PAUSED]', 'thread.error.ownerTokenLimitPaused'],
  ['[REMOTE_AGENT_MEMBER_TOKEN_LIMIT_PAUSED]', 'thread.error.memberTokenLimitPaused'],
  ['[REMOTE_AGENT_MEMBER_BUDGET_PAUSED]', 'thread.error.memberBudgetPaused'],
];

const REMOTE_INVOKE_PREFIX = 'Error invoking remote method ';
const REMOTE_INVOKE_SEPARATOR = ': Error:';

function stripTransportPrefix(raw: string): string {
  let current = raw.trim().replace(/^\[IPC_ERROR\]\s*/, '');
  if (current.startsWith(REMOTE_INVOKE_PREFIX)) {
    const sepIndex = current.indexOf(REMOTE_INVOKE_SEPARATOR, REMOTE_INVOKE_PREFIX.length);
    const lineBreak = current.indexOf('\n');
    if (sepIndex >= 0 && (lineBreak < 0 || sepIndex < lineBreak)) {
      current = current.slice(sepIndex + REMOTE_INVOKE_SEPARATOR.length).trimStart();
    }
  }
  return current.replace(/^\[IPC_ERROR\]\s*/, '');
}

function resolveFormatLocale(locale?: string): string | undefined {
  if (!locale) return undefined;
  return isSupportedLocale(locale) ? modernLocaleOf(locale) : locale;
}

function isQueueHeadRecovery(projection: LocalizeCodedErrorOptions['projection']): boolean {
  if (!projection?.recoveryClientId || projection.recoveryKind !== 'queue-head') return false;
  const failedIndex = projection.pendingQueue.findIndex(
    (row) => row.clientId === projection.recoveryClientId,
  );
  return (
    failedIndex >= 0 &&
    projection.pendingQueue
      .slice(0, failedIndex)
      .every((row) => projection.queueHoldPerMessage === true && row.held === true)
  );
}

export function resolveWorkdirBlockedClientId(
  projection: Pick<
    ThreadInputProjection,
    'pendingQueue' | 'recoveryClientId' | 'recoveryKind' | 'queueHoldPerMessage' | 'error'
  >,
): string | null {
  if (
    !projection.error ||
    !isWorkdirMissingProjectionError(stripTransportPrefix(projection.error)) ||
    !isQueueHeadRecovery(projection)
  ) {
    return null;
  }
  const row = projection.pendingQueue.find((item) => item.clientId === projection.recoveryClientId);
  return row && row.held !== true ? row.clientId : null;
}

export function isCompanionModelRefusal(message: string | null | undefined): boolean {
  return message ? isCompanionModelRequiredError(stripTransportPrefix(message)) : false;
}

export function isAcpModelNotOfferedError(message: string | null | undefined): boolean {
  const trimmed = message?.trim();
  if (!trimmed) return false;
  return isAcpModelNotOfferedStartupError(stripTransportPrefix(trimmed));
}

export function readUnavailablePiModel(error: string | null | undefined): string | null {
  return error ? (PI_MODEL_UNAVAILABLE_RE.exec(stripTransportPrefix(error))?.[1] ?? null) : null;
}

export function canSwitchFromUnavailablePiModel(
  projection: ThreadInputProjection | null | undefined,
): boolean {
  if (!projection?.error || !projection.errorRetryText || !isQueueHeadRecovery(projection)) {
    return false;
  }
  const clientId = projection.recoveryClientId;
  const rows = projection.pendingQueue.filter((row) => row.clientId === clientId);
  return (
    readUnavailablePiModel(projection.error) !== null &&
    projection.tailRecovery?.action === 'retry' &&
    projection.tailRecovery.targetClientId === clientId &&
    !isHiddenPendingQueueClientId(clientId) &&
    rows.length === 1 &&
    rows[0]?.held !== true
  );
}

export function isTurnPermissionPolicyUnsupportedReason(
  reason: string | null | undefined,
): boolean {
  const trimmed = reason?.trim();
  return Boolean(trimmed && trimmed.startsWith(TURN_PERMISSION_POLICY_UNSUPPORTED_AGENT_PREFIX));
}

export function isSafetyRefusalError(
  message: string | null | undefined,
  reason?: string | null,
): boolean {
  const trimmed = message?.trim();
  if (!trimmed) return false;
  const unwrapped = stripTransportPrefix(trimmed);
  if (isCompanionModelRequiredError(unwrapped)) return false;
  return isProviderSafetyRefusalError(unwrapped, reason);
}

export function isMaintenanceRetryError(error: unknown): boolean {
  if (
    error &&
    typeof error === 'object' &&
    (error as { code?: unknown }).code === MAINTENANCE_RETRY_ERROR_CODE
  ) {
    return true;
  }
  const candidate = stripTransportPrefix(typeof error === 'string' ? error : formatRemoteError(error));
  return remoteInputRefusal(candidate) === 'maintenanceRetry';
}

export function toMaintenanceRetryWireMessage(error: unknown): string {
  const raw = typeof error === 'string' ? error : formatRemoteError(error);
  return remoteInputRefusal(stripTransportPrefix(raw)) === 'maintenanceRetry'
    ? raw
    : MAINTENANCE_RETRY_WIRE_MESSAGE;
}

function readSafeModelName(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const name = value.trim();
  if (!name || name.length > 100 || /[\p{C}{}"\\=]|:\/\/|\b(?:bearer\s|sk-)/iu.test(name)) return null;
  return redactSensitiveText(name) === name ? name : null;
}

function readModelSwitchNames(message: string): { current: string | null; target: string | null } {
  const encoded = / models=(\[.{1,220}\])$/u.exec(message.trim())?.[1];
  if (encoded) {
    try {
      const names: unknown = JSON.parse(encoded);
      if (Array.isArray(names) && names.length === 2) {
        return { current: readSafeModelName(names[0]), target: readSafeModelName(names[1]) };
      }
    } catch {
      return { current: null, target: null };
    }
  }
  return { current: null, target: null };
}

export function localizeCodedError(
  message: string | null | undefined,
  t: CodedErrorTranslate,
  options?: LocalizeCodedErrorOptions,
): string {
  const raw = message ?? '';
  const trimmed = raw.trim();
  if (trimmed) {
    const unwrapped = stripTransportPrefix(trimmed);
    if (unwrapped === RELAY_NOT_CONNECTED) {
      return t('thread.error.notConnected');
    }
    if (isCompanionModelRequiredError(unwrapped)) {
      return t('thread.companionModelRequired');
    }
    if (isProviderSafetyRefusalError(unwrapped, options?.reason)) {
      return t('thread.error.providerSafetyRefusal');
    }
    if (remoteInputRefusal(unwrapped) === 'maintenanceRetry') {
      return t('thread.error.maintenanceRetry');
    }
    const shareLimit = SHARE_LIMIT_ERROR_KEYS.find(([marker]) => unwrapped.includes(marker));
    if (shareLimit) {
      return t(shareLimit[1]);
    }
    if (isWorkdirMissingProjectionError(unwrapped)) {
      return t('thread.error.workdirMissing');
    }
    const rejectedCode = REJECTED_BEFORE_DISPATCH_RE.exec(unwrapped)?.[1];
    const rejectedKey = rejectedCode ? REJECTED_BEFORE_DISPATCH_KEYS.get(rejectedCode) : undefined;
    if (rejectedKey) {
      return t(rejectedKey);
    }
    if (unwrapped.includes(PI_IMAGE_INPUT_UNSUPPORTED_MARKER)) {
      return t('thread.error.piImageInputUnsupported');
    }
    if (unwrapped.includes(MODEL_IMAGE_INPUT_UNSUPPORTED_MARKER)) {
      return t('thread.error.modelImageInputUnsupported');
    }
    if (PI_GATEWAY_AUTH_ERRORS.has(unwrapped)) {
      return t('thread.error.piGatewayAuthUnavailable');
    }
    const queueHead = isQueueHeadRecovery(options?.projection);
    if (queueHead && PI_SWITCH_SESSION_TIMEOUT_RE.test(unwrapped)) {
      return t('thread.error.piRestoreTimeoutQueued');
    }
    if (queueHead && CODEX_STARTUP_NO_OAUTH_ERRORS.has(unwrapped)) {
      return t('thread.error.codexStartupAuthBlocked');
    }
    if (CODEX_AUTH_ERRORS.has(unwrapped)) {
      return t('thread.error.codexAuthRequired');
    }
    const piModelId = PI_MODEL_UNAVAILABLE_RE.exec(unwrapped)?.[1];
    if (piModelId) {
      return t('thread.error.piModelUnavailable', {
        model: piModelId.slice(piModelId.lastIndexOf('/') + 1) || piModelId,
      });
    }
    if (isAcpModelNotOfferedStartupError(unwrapped)) {
      return t('thread.error.acpModelNotOffered');
    }
    const unavailableRoute = localizeUnavailableModelGroup(unwrapped, (key, params) => {
      const mapped = MODEL_GROUP_ERROR_KEYS.get(key);
      return mapped ? t(mapped, params) : key;
    });
    if (unavailableRoute) {
      return unavailableRoute;
    }
    const subscription = localizeSubscriptionAccountError(
      trimmed,
      (key, params) => {
        const mapped = SUBSCRIPTION_ERROR_KEYS.get(key);
        return mapped ? t(mapped, params) : key;
      },
      resolveFormatLocale(options?.locale),
    );
    if (subscription) {
      return subscription;
    }
    if (ATTACHMENT_SOURCE_UNAVAILABLE_RE.test(unwrapped)) {
      return t('thread.error.attachmentSourceUnavailable');
    }
    const parsed = parseAgentErrorCode(unwrapped);
    const transferReason =
      parsed?.code === 'DEVICE_LINK_MEDIA_TRANSFER_FAILED'
        ? ATTACHMENT_TRANSFER_REASON_RE.exec(parsed.fallback.trim())?.[1]
        : undefined;
    const transferKey = transferReason
      ? ATTACHMENT_TRANSFER_REASON_KEYS.get(transferReason)
      : undefined;
    if (transferKey) {
      return t(transferKey);
    }
    if (MODEL_CONTEXT_USAGE_UNKNOWN_RE.test(unwrapped) || REMOTE_CONTEXT_USAGE_REFUSALS.has(unwrapped)) {
      const names = readModelSwitchNames(unwrapped);
      return [
        t(
          queueHead || unwrapped.includes(MODEL_RESELECT_MARKER)
            ? 'thread.error.modelReselectRequired'
            : 'thread.error.modelContextUsageUnknown',
        ),
        [
          names.current && t('thread.error.currentModelLabel', { model: names.current }),
          names.target && t('thread.error.targetModelLabel', { model: names.target }),
        ]
          .filter(Boolean)
          .join(' · '),
      ]
        .filter(Boolean)
        .join(' ');
    }
    const codeKey = parsed ? AGENT_ERROR_CODE_KEYS.get(parsed.code) : undefined;
    if (codeKey) {
      return t(codeKey);
    }
  }
  const reason = options?.reason?.trim();
  if (isTurnPermissionPolicyUnsupportedReason(reason)) {
    return t('thread.error.turnPolicyUnsupported');
  }
  const reasonKey = reason ? ERROR_REASON_KEYS.get(reason) : undefined;
  if (reasonKey) {
    return t(reasonKey);
  }
  return raw;
}
