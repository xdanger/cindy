import { readModelRecoveryAction, type ModelRecoveryAction } from '@cindy/maker-shared/agent-input-projection';
import { UPSTREAM_SERVER_ERROR_REASON, redactSensitiveText } from '@cindy/maker-shared/error-redaction';
import { APP_EXIT_INTERRUPTED_REASON } from '@cindy/maker-shared/synthetic-trigger';
import type { MessageKey } from './i18n';
import { formatModelRetryProgress } from './modelRetry';
import { asRecord } from './record';

export const NETWORK_RECOVERY_AUTO_RESUME_REASON = 'network-recovery';
export const USAGE_LIMIT_RESET_AUTO_RESUME_REASON = 'usage-limit-reset';
export const UPSTREAM_STREAM_INTERRUPTED_REASON = 'upstream-stream-interrupted';

const STREAM_INTERRUPTED_RE =
  /Response API in-stream error|^\s*(?:stream disconnected before completion:\s*stream closed before response\.completed|The request failed during streaming\.?)\s*$/i;

const NO_RESPONSE_REASONS: ReadonlySet<string> = new Set([
  'turn_no_event_timeout',
  'upstream_response_idle_timeout',
  'codex_reconnect_stalled',
]);

const SERVER_ERROR_REASONS: ReadonlySet<string> = new Set([
  UPSTREAM_SERVER_ERROR_REASON,
  'provider_server_error',
]);

const AGENT_SWITCH_CAUSES = ['usage-limit', 'auth', 'unavailable', 'overload', 'failed'] as const;

export type AutoResumeAgentSwitchCause = (typeof AGENT_SWITCH_CAUSES)[number];

export interface AutoResumeAgentSwitch {
  from: string;
  to: string;
  cause: AutoResumeAgentSwitchCause;
}

export interface AutoResumeAgentReconnect {
  computer: string;
}

export interface AutoResumeGroupSwitch {
  cause: AutoResumeAgentSwitchCause;
}

export interface AutoResumeCardInfo {
  recoveryAction?: ModelRecoveryAction;
  usageLimitReset?: true;
  networkRecovery?: true;
  reconnectStalled?: true;
  geminiInputRetry?: true;
  providerRestarting?: true;
  agentSwitch?: AutoResumeAgentSwitch;
  agentReconnect?: AutoResumeAgentReconnect;
  groupSwitch?: AutoResumeGroupSwitch;
  groupSwitchPending?: AutoResumeGroupSwitch;
  error?: string;
  foldedErrors?: readonly string[];
  hasFoldedError?: true;
  interruptionReason?: string;
  attempt?: number;
  maxAttempts?: number;
  sessionTotal?: number;
  outcome?: 'succeeded' | 'failed';
}

export type AutoResumeInterruptionKind = 'stream' | 'no-response' | 'server' | 'empty' | 'network';

function readPositiveNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

function isAgentSwitchCause(value: unknown): value is AutoResumeAgentSwitchCause {
  return typeof value === 'string' && (AGENT_SWITCH_CAUSES as readonly string[]).includes(value);
}

function readAgentSwitch(value: unknown): AutoResumeAgentSwitch | null {
  const rec = asRecord(value);
  if (!rec) return null;
  if (typeof rec.from !== 'string' || !rec.from || typeof rec.to !== 'string' || !rec.to) return null;
  if (!isAgentSwitchCause(rec.cause)) return null;
  return { from: rec.from.slice(0, 128), to: rec.to.slice(0, 128), cause: rec.cause };
}

function readAgentReconnect(value: unknown): AutoResumeAgentReconnect | null {
  const rec = asRecord(value);
  if (!rec) return null;
  return { computer: typeof rec.computer === 'string' ? rec.computer.slice(0, 128) : '' };
}

function readGroupSwitch(value: unknown): AutoResumeGroupSwitch | null {
  const rec = asRecord(value);
  if (!rec || !isAgentSwitchCause(rec.cause)) return null;
  return { cause: rec.cause };
}

export function isStreamInterruptedErrorMessage(message: string, reason?: string | null): boolean {
  if (reason === UPSTREAM_STREAM_INTERRUPTED_REASON) return true;
  return STREAM_INTERRUPTED_RE.test(message);
}

export function hasInterruptionContext(info: AutoResumeCardInfo): boolean {
  return (
    info.usageLimitReset === true ||
    info.networkRecovery === true ||
    info.recoveryAction !== undefined ||
    info.agentSwitch !== undefined ||
    info.agentReconnect !== undefined ||
    info.groupSwitch !== undefined ||
    info.groupSwitchPending !== undefined ||
    info.geminiInputRetry === true ||
    info.providerRestarting === true ||
    info.reconnectStalled === true ||
    info.error !== undefined ||
    (info.foldedErrors !== undefined && info.foldedErrors.length > 0) ||
    info.attempt !== undefined ||
    info.maxAttempts !== undefined ||
    info.sessionTotal !== undefined ||
    info.outcome !== undefined
  );
}

export function readAutoResumeInfo(data?: Record<string, unknown> | null): AutoResumeCardInfo {
  const recoveryAction = readModelRecoveryAction(data?.recoveryAction);
  const agentSwitch = readAgentSwitch(data?.agentSwitch);
  const agentReconnect = readAgentReconnect(data?.agentReconnect);
  const groupSwitch = readGroupSwitch(data?.groupSwitch);
  const groupSwitchPending = readGroupSwitch(data?.groupSwitchPending);
  const attempt = readPositiveNumber(data?.attempt);
  const maxAttempts = readPositiveNumber(data?.maxAttempts);
  const sessionTotal = readPositiveNumber(data?.sessionTotal);
  return {
    ...(recoveryAction !== undefined ? { recoveryAction } : {}),
    ...(data?.reason === 'codex_reconnect_stalled' ? { reconnectStalled: true as const } : {}),
    ...(data?.geminiInputRetry === true ? { geminiInputRetry: true as const } : {}),
    ...(data?.reason === USAGE_LIMIT_RESET_AUTO_RESUME_REASON ? { usageLimitReset: true as const } : {}),
    ...(data?.reason === NETWORK_RECOVERY_AUTO_RESUME_REASON ? { networkRecovery: true as const } : {}),
    ...(agentSwitch ? { agentSwitch } : {}),
    ...(agentReconnect ? { agentReconnect } : {}),
    ...(groupSwitch ? { groupSwitch } : {}),
    ...(groupSwitchPending ? { groupSwitchPending } : {}),
    ...(data?.providerRestarting === true ? { providerRestarting: true as const } : {}),
    ...(typeof data?.error === 'string' && data.error.length > 0 ? { error: data.error } : {}),
    ...(data?.hasFoldedError === true ? { hasFoldedError: true as const } : {}),
    ...(typeof data?.interruptionReason === 'string' && data.interruptionReason.length > 0
      ? { interruptionReason: data.interruptionReason.slice(0, 128) }
      : {}),
    ...(attempt !== undefined ? { attempt } : {}),
    ...(maxAttempts !== undefined ? { maxAttempts } : {}),
    ...(sessionTotal !== undefined ? { sessionTotal } : {}),
    ...(data?.outcome === 'succeeded' || data?.outcome === 'failed' ? { outcome: data.outcome } : {}),
  };
}

export function readAutoResumeFromAgentMeta(agentMeta: unknown): AutoResumeCardInfo | null {
  const meta = asRecord(agentMeta);
  if (!meta) return null;
  if (meta.autoResume !== true && meta.systemCardType !== 'auto-resume') return null;
  const info = asRecord(meta.autoResumeInfo) ?? asRecord(meta.systemCardData);
  const outcome =
    meta.autoResumeOutcome === 'succeeded' || meta.autoResumeOutcome === 'failed'
      ? meta.autoResumeOutcome
      : undefined;
  return readAutoResumeInfo({
    ...(info ?? {}),
    ...(outcome ? { outcome } : {}),
  });
}

export function readPendingAutoResume(raw: unknown): AutoResumeCardInfo | undefined {
  const rec = asRecord(raw);
  return rec ? readAutoResumeInfo(rec) : undefined;
}

export function sameOptionalAutoResumeInfo(
  a: AutoResumeCardInfo | null | undefined,
  b: AutoResumeCardInfo | null | undefined,
): boolean {
  if (!a || !b) return !a && !b;
  return sameAutoResumeInfo(a, b);
}

export function isSamePendingAutoResumeAttempt(
  recorded: AutoResumeCardInfo,
  pending: AutoResumeCardInfo,
): boolean {
  if (recorded.outcome !== undefined) return false;
  return (
    recorded.attempt === pending.attempt &&
    recorded.maxAttempts === pending.maxAttempts &&
    recorded.networkRecovery === pending.networkRecovery &&
    recorded.usageLimitReset === pending.usageLimitReset &&
    recorded.recoveryAction === pending.recoveryAction &&
    recorded.reconnectStalled === pending.reconnectStalled &&
    recorded.providerRestarting === pending.providerRestarting &&
    recorded.geminiInputRetry === pending.geminiInputRetry
  );
}

export function cloneAutoResumeInfo(info: AutoResumeCardInfo): AutoResumeCardInfo {
  return {
    ...info,
    ...(info.foldedErrors ? { foldedErrors: [...info.foldedErrors] } : {}),
  };
}

export function sameAutoResumeInfo(a: AutoResumeCardInfo, b: AutoResumeCardInfo): boolean {
  if (a === b) return true;
  if (
    a.recoveryAction !== b.recoveryAction ||
    a.usageLimitReset !== b.usageLimitReset ||
    a.networkRecovery !== b.networkRecovery ||
    a.reconnectStalled !== b.reconnectStalled ||
    a.geminiInputRetry !== b.geminiInputRetry ||
    a.providerRestarting !== b.providerRestarting ||
    a.error !== b.error ||
    a.hasFoldedError !== b.hasFoldedError ||
    a.interruptionReason !== b.interruptionReason ||
    a.attempt !== b.attempt ||
    a.maxAttempts !== b.maxAttempts ||
    a.sessionTotal !== b.sessionTotal ||
    a.outcome !== b.outcome ||
    a.agentSwitch?.from !== b.agentSwitch?.from ||
    a.agentSwitch?.to !== b.agentSwitch?.to ||
    a.agentSwitch?.cause !== b.agentSwitch?.cause ||
    a.agentReconnect?.computer !== b.agentReconnect?.computer ||
    a.groupSwitch?.cause !== b.groupSwitch?.cause ||
    a.groupSwitchPending?.cause !== b.groupSwitchPending?.cause
  ) {
    return false;
  }
  const fa = a.foldedErrors ?? [];
  const fb = b.foldedErrors ?? [];
  return fa.length === fb.length && fa.every((entry, idx) => entry === fb[idx]);
}

export interface FoldableErrorLike {
  kind: 'error';
  text: string;
  reason?: string;
  diagnosticOnly?: true;
  timestampMs?: number;
  clock?: 'host' | 'local';
}

export interface FoldableAutoResumeLike {
  kind: 'auto_resume';
  info: AutoResumeCardInfo;
  closingTimestampMs?: number;
  closingClock?: 'host' | 'local';
}

function isShownInAutoResumeRow(error: FoldableErrorLike): boolean {
  return error.reason !== APP_EXIT_INTERRUPTED_REASON && error.diagnosticOnly !== true;
}

function isNoteBetweenErrorAndContinuation(kind: string): boolean {
  return kind === 'route_divider' || kind === 'task_move';
}

function mergeFoldedErrors(info: AutoResumeCardInfo, errors: readonly FoldableErrorLike[]): AutoResumeCardInfo {
  if (errors.length === 0) return info;
  const last = errors[errors.length - 1]!;
  const hasError = typeof info.error === 'string' && info.error.length > 0;
  const nextError = hasError ? info.error : last.text || undefined;
  const shownTexts: string[] = [];
  const seen = new Set<string>();
  for (const entry of errors) {
    const trimmed = entry.text.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    shownTexts.push(entry.text);
  }
  const primaryTrimmed = (nextError ?? '').trim();
  const hasAdditionalText = shownTexts.some((entry) => entry.trim() !== primaryTrimmed);
  return {
    ...info,
    hasFoldedError: true,
    ...(nextError ? { error: nextError } : {}),
    ...(hasAdditionalText ? { foldedErrors: shownTexts } : {}),
    ...(last.reason ? { interruptionReason: last.reason.slice(0, 128) } : {}),
  };
}

export function foldAutoResumedErrors<T extends { kind: string }>(events: readonly T[]): T[] {
  let folded: T[] | null = null;
  const dropped = new Set<number>();
  let waiting: number[] = [];
  for (let index = 0; index < events.length; index += 1) {
    const event = events[index]!;
    if (event.kind === 'error') {
      waiting.push(index);
      continue;
    }
    if (waiting.length === 0) continue;
    if (event.kind === 'auto_resume') {
      folded ??= events.slice();
      let closingTimestampMs: number | undefined;
      let closingClock: 'host' | 'local' | undefined;
      for (const errorIndex of waiting) {
        dropped.add(errorIndex);
        if (closingTimestampMs === undefined) {
          const err = events[errorIndex] as unknown as FoldableErrorLike;
          if (err.timestampMs !== undefined) {
            closingTimestampMs = err.timestampMs;
            closingClock = err.clock;
          }
        }
      }
      const shown = waiting
        .map((errorIndex) => events[errorIndex] as unknown as FoldableErrorLike)
        .filter(isShownInAutoResumeRow);
      if (shown.length > 0 || closingTimestampMs !== undefined) {
        const current = event as unknown as FoldableAutoResumeLike;
        folded[index] = {
          ...event,
          ...(shown.length > 0 ? { info: mergeFoldedErrors(current.info, shown) } : {}),
          ...(closingTimestampMs !== undefined ? { closingTimestampMs } : {}),
          ...(closingClock !== undefined ? { closingClock } : {}),
        };
      }
      waiting = [];
      continue;
    }
    if (!isNoteBetweenErrorAndContinuation(event.kind)) waiting = [];
  }
  return folded ? folded.filter((_, index) => !dropped.has(index)) : [...events];
}

export function autoResumeInterruptionKind(info: AutoResumeCardInfo): AutoResumeInterruptionKind {
  const reason = info.interruptionReason;
  if (reason === 'pi-gateway-drop' || isStreamInterruptedErrorMessage(info.error ?? '', reason)) {
    return 'stream';
  }
  if (reason && NO_RESPONSE_REASONS.has(reason)) return 'no-response';
  if (reason && SERVER_ERROR_REASONS.has(reason)) return 'server';
  if (reason === 'empty-response') return 'empty';
  return 'network';
}

export function collectAutoResumeErrorDetails(info: AutoResumeCardInfo): string[] {
  const candidates: string[] = [];
  if (info.foldedErrors) {
    candidates.push(...info.foldedErrors);
  }
  if (info.error && (!info.groupSwitchPending || (info.hasFoldedError && candidates.length === 0))) {
    candidates.push(info.error);
  }
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const entry of candidates) {
    const redacted = redactSensitiveText(entry);
    const key = redacted.trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    unique.push(redacted);
  }
  return unique;
}

const NETWORK_RECOVERY_LABEL_KEYS: Record<AutoResumeInterruptionKind, MessageKey> = {
  stream: 'thread.autoResume.streamInterrupted',
  'no-response': 'thread.autoResume.noResponse',
  server: 'thread.autoResume.serverError',
  empty: 'thread.autoResume.emptyResponse',
  network: 'thread.autoResume.networkRecovered',
};

export function formatAutoResumeLabel(
  info: AutoResumeCardInfo,
  pending: boolean,
  t: (key: MessageKey, params?: Record<string, string | number>) => string,
): { label: string; accessibleLabel: string; showAttemptDetail: boolean; showSessionTotal: boolean } {
  const withStatus = (reason: string) =>
    t('thread.autoResume.withStatus', {
      reason,
      status: t(
        pending
          ? 'thread.autoResume.statusPending'
          : info.outcome === 'failed'
            ? 'thread.autoResume.statusFailed'
            : 'thread.autoResume.statusResumed',
      ),
    });

  if (!pending && !hasInterruptionContext(info)) {
    const label = withStatus(t('thread.autoResume.emptyResponse'));
    return {
      label,
      accessibleLabel: label,
      showAttemptDetail: false,
      showSessionTotal: false,
    };
  }
  const usageLimitReset = info.usageLimitReset === true;
  const networkRecovery = info.networkRecovery === true;
  const hasProgress =
    !usageLimitReset &&
    info.recoveryAction !== 'switch-source' &&
    info.attempt !== undefined &&
    info.maxAttempts !== undefined;
  const networkRecoveryLabel = networkRecovery
    ? withStatus(t(NETWORK_RECOVERY_LABEL_KEYS[autoResumeInterruptionKind(info)]))
    : null;
  const showSessionTotal =
    !usageLimitReset && !networkRecovery && !info.recoveryAction && info.sessionTotal !== undefined;
  const withAttempt = (text: string) =>
    hasProgress
      ? t('thread.autoResume.withAttempt', {
          label: text,
          attempt: info.attempt!,
          total: info.maxAttempts!,
        })
      : text;

  let label: string;
  let labelIncludesAttempt = false;
  let labelIndicatesFailure = false;
  if (info.groupSwitchPending) {
    label = t('thread.autoResume.switchingComputer');
  } else if (info.agentSwitch) {
    label = t('thread.autoResume.switchedSource', {
      from: info.agentSwitch.from,
      to: info.agentSwitch.to,
    });
  } else if (info.agentReconnect) {
    label = info.agentReconnect.computer
      ? t('thread.autoResume.reconnectedComputer', { computer: info.agentReconnect.computer })
      : t('thread.autoResume.reconnectedOriginal');
  } else if (info.groupSwitch) {
    label = t('thread.autoResume.switchedComputer');
  } else if (info.geminiInputRetry) {
    label = t('thread.autoResume.rateLimitRetried');
  } else if (usageLimitReset) {
    label = withStatus(t('thread.autoResume.usageReset'));
    labelIndicatesFailure = !pending && info.outcome === 'failed';
  } else if (networkRecoveryLabel !== null) {
    label = withAttempt(networkRecoveryLabel);
    labelIncludesAttempt = hasProgress;
    labelIndicatesFailure = !pending && info.outcome === 'failed';
  } else if (info.recoveryAction) {
    if (pending) {
      label =
        formatModelRetryProgress(
          {
            recoveryAction: info.recoveryAction,
            attempt: info.attempt,
            maxAttempts: info.maxAttempts,
          },
          t,
        ) ?? t('thread.retry.retrying');
      labelIncludesAttempt = hasProgress;
    } else if (info.outcome === 'failed') {
      label = t('thread.autoResume.failed');
      labelIndicatesFailure = true;
    } else {
      label =
        info.outcome === 'succeeded'
          ? t('thread.autoResume.resumed')
          : t('thread.autoResume.neutral');
    }
  } else if (pending) {
    label = withAttempt(
      info.providerRestarting
        ? t('thread.autoResume.providerRestarting')
        : t('thread.autoResume.pending'),
    );
    labelIncludesAttempt = hasProgress;
  } else if (info.outcome === 'failed') {
    label = t('thread.autoResume.failed');
    labelIndicatesFailure = true;
  } else {
    label =
      info.outcome === 'succeeded'
        ? t('thread.autoResume.resumed')
        : t('thread.autoResume.neutral');
  }

  const accessibleLabel =
    !pending && info.outcome === 'failed' && !labelIndicatesFailure
      ? `${label} · ${t('thread.autoResume.failed')}`
      : label;

  return {
    label,
    accessibleLabel,
    showAttemptDetail: hasProgress && !labelIncludesAttempt,
    showSessionTotal,
  };
}
