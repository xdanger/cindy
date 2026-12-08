import { parseGeminiInputRateLimit } from '@cindy/maker-shared/error-redaction';
import { modernLocaleOf, type SupportedLocale } from './i18n/locales';
import type { MessageKey } from './i18n';
import type { ThreadInputProjection } from './types';

export interface UsageLimitWait {
  resumeAt: number;
}

export type NetworkRecoveryWaitReason = 'network' | 'remote-device';

export interface NetworkRecoveryWait {
  expiresAt: number;
  reason?: NetworkRecoveryWaitReason;
}

export type AutoContinueWaitDisplay =
  | { kind: 'usage-limit'; resumeAt: number; countdown: boolean }
  | { kind: 'network'; expiresAt: number }
  | { kind: 'remote-device'; expiresAt: number };

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

const MAX_DATE_MS = 8.64e15;

function isPositiveFinite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= MAX_DATE_MS;
}

export function readUsageLimitWait(raw: unknown): UsageLimitWait | null {
  if (!isRecord(raw) || !isPositiveFinite(raw.resumeAt)) return null;
  return { resumeAt: raw.resumeAt };
}

export function readNetworkRecoveryWait(raw: unknown): NetworkRecoveryWait | null {
  if (!isRecord(raw) || !isPositiveFinite(raw.expiresAt)) return null;
  const reason =
    raw.reason === 'network' || raw.reason === 'remote-device' ? raw.reason : undefined;
  return reason ? { expiresAt: raw.expiresAt, reason } : { expiresAt: raw.expiresAt };
}

export function resolveAutoContinueWait(
  projection: Pick<ThreadInputProjection, 'error' | 'usageLimitWait' | 'networkRecoveryWait'> | null | undefined,
  now: number = Date.now(),
): AutoContinueWaitDisplay | null {
  if (!projection?.error) return null;
  if (projection.usageLimitWait) {
    return {
      kind: 'usage-limit',
      resumeAt: projection.usageLimitWait.resumeAt,
      countdown: parseGeminiInputRateLimit(projection.error) !== null,
    };
  }
  if (projection.networkRecoveryWait && projection.networkRecoveryWait.expiresAt > now) {
    return projection.networkRecoveryWait.reason === 'remote-device'
      ? { kind: 'remote-device', expiresAt: projection.networkRecoveryWait.expiresAt }
      : { kind: 'network', expiresAt: projection.networkRecoveryWait.expiresAt };
  }
  return null;
}

export function formatAutoContinueTime(
  resumeAt: number,
  locale: SupportedLocale,
  now: number = Date.now(),
): string {
  const date = new Date(resumeAt);
  const sameDay = date.toDateString() === new Date(now).toDateString();
  return new Intl.DateTimeFormat(
    modernLocaleOf(locale),
    sameDay
      ? { hour: '2-digit', minute: '2-digit' }
      : { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' },
  ).format(date);
}

export function autoContinueCountdownSeconds(resumeAt: number, now: number): number {
  return Math.max(0, Math.ceil((resumeAt - now) / 1000));
}

export function formatAutoContinueWait(
  wait: AutoContinueWaitDisplay,
  locale: SupportedLocale,
  t: (key: MessageKey, params?: Record<string, string | number>) => string,
  now: number = Date.now(),
): string {
  switch (wait.kind) {
    case 'usage-limit':
      return wait.countdown
        ? t('thread.autoContinue.retryIn', {
            seconds: autoContinueCountdownSeconds(wait.resumeAt, now),
          })
        : t('thread.autoContinue.at', { time: formatAutoContinueTime(wait.resumeAt, locale, now) });
    case 'remote-device':
      return t('thread.autoContinue.deviceReconnect');
    case 'network':
      return t('thread.autoContinue.networkReturn');
  }
}

export function autoContinueWaitExpiry(
  projection: Pick<ThreadInputProjection, 'error' | 'usageLimitWait' | 'networkRecoveryWait'> | null | undefined,
): number | null {
  if (!projection?.error || projection.usageLimitWait || !projection.networkRecoveryWait) return null;
  return projection.networkRecoveryWait.expiresAt;
}
