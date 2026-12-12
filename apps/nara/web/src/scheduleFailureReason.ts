import {
  activeScheduleFailures,
  classifyScheduleFailureReason,
  compareFailedScheduleRuns,
  formatSubscriptionResetTime,
  isScheduleModelOverloaded,
  localizeScheduleSubscriptionError,
  precheckDescription,
  scheduleFailureMessageParams,
  type FailedScheduleRunSnapshot,
} from '@cindy/maker-shared/schedule-model';
import type { MessageKey } from './i18n/core';
import { toActiveFailureRemoteRun } from './schedules';
import type { ScheduleRunEntry } from './types';

type Translate = (key: MessageKey, params?: Record<string, string | number>) => string;

const SUBSCRIPTION_KEY_PREFIX = 'chat.subscriptionAccountError.';
const PR_HOOK_STATUS_ONLY_PREFIX = '[PR_HOOK_STATUS_ONLY]';

export interface ScheduleRunSkipSummary {
  summary: string;
  hint: string;
  detail: string | null;
}

const PR_CHECK_KEYS = {
  dns: 'automations.failure.prCheck.dns',
  timeout: 'automations.failure.prCheck.timeout',
  'rate-limit': 'automations.failure.prCheck.rateLimit',
  unknown: 'automations.failure.prCheck.unknown',
} as const satisfies Record<string, MessageKey>;

function toFailureSnapshot(run: ScheduleRunEntry, scheduleName?: string): FailedScheduleRunSnapshot {
  const trimmedName = scheduleName?.trim();
  return {
    runId: run.id,
    firedAt: run.firedAt,
    scheduleId: run.scheduleId,
    ...(trimmedName ? { scheduleName: trimmedName } : {}),
    ...(run.failureKind ? { failureKind: run.failureKind } : {}),
    ...(run.preRunBlocked ? { preRunBlocked: true as const } : {}),
    ...(run.precheckContext ? { precheckContext: run.precheckContext } : {}),
    ...(run.errorMsg ? { errorMsg: run.errorMsg } : {}),
    ...(run.missingPlugin ? { missingPlugin: run.missingPlugin } : {}),
    ...(run.prCheckDiagnosis ? { prCheckDiagnosis: run.prCheckDiagnosis } : {}),
  };
}

export function describeScheduleRunFailure(
  run: ScheduleRunEntry,
  t: Translate,
  locale: string,
  now = Date.now(),
): string | null {
  if (run.status !== 'failed') return null;
  const snapshot = toFailureSnapshot(run);
  const subscription = localizeScheduleSubscriptionError(
    snapshot,
    (key, params) =>
      key.startsWith(SUBSCRIPTION_KEY_PREFIX)
        ? t(`automations.failure.subscription.${key.slice(SUBSCRIPTION_KEY_PREFIX.length)}` as MessageKey, params)
        : '',
    locale,
  );
  if (subscription) return subscription;
  const reason = classifyScheduleFailureReason(snapshot, now);
  const prCheck = snapshot.prCheckDiagnosis;
  if (
    prCheck &&
    prCheck.kind !== 'auth' &&
    (snapshot.failureKind === 'precheck' || snapshot.failureKind === 'rate-limit') &&
    reason.category !== 'missing-plugin'
  ) {
    const params = scheduleFailureMessageParams(snapshot, locale);
    return t(PR_CHECK_KEYS[prCheck.kind], {
      device: params.device ?? '',
      host: params.host ?? '',
      failures: params.failures ?? 0,
      retry: params.retry ?? '',
    });
  }
  if (snapshot.failureKind === 'rate-limit' && !prCheck) return t('automations.failure.rateLimited');
  switch (reason.category) {
    case 'missing-plugin':
      return t('automations.failure.missingPlugin', {
        plugin: run.missingPlugin?.name ?? run.missingPlugin?.ghostId ?? '',
      });
    case 'subscription-limited':
      return reason.resetAtMs !== undefined
        ? t('automations.failure.subscriptionLimitedUntil', {
            resetAt: formatSubscriptionResetTime(reason.resetAtMs, locale),
          })
        : t('automations.failure.subscriptionLimited');
    case 'subscription-auth':
      return t('automations.failure.subscriptionAuth');
    case 'subscription-ambiguous':
      return t('automations.failure.subscription.legacy');
    case 'pr-check-auth':
      return t('automations.failure.prCheckAuth');
    case 'precheck':
      return t('automations.failure.precheck');
    case 'session-rebuild':
      return t('automations.failure.sessionRebuild');
    case 'plugin-engine':
      return t('automations.failure.pluginEngine');
    case 'model-unavailable':
      return t('automations.failure.modelUnavailable');
    case 'auth-expired':
      return t(run.failureRecovered ? 'automations.failure.authRecovered' : 'automations.failure.authExpired');
    default:
      return isScheduleModelOverloaded(run.errorMsg ?? undefined) ? t('automations.failure.modelOverloaded') : null;
  }
}

export function describeScheduleRunPrecheck(
  run: ScheduleRunEntry,
  t: Translate,
  scheduleName?: string,
): string | null {
  if (run.status !== 'failed') return null;
  return (
    precheckDescription(toFailureSnapshot(run, scheduleName), (failures) =>
      t('automations.failure.checkStreak', { failures }),
    ) ?? null
  );
}

export function describeScheduleRunSkip(
  run: ScheduleRunEntry,
  t: Translate,
): ScheduleRunSkipSummary | null {
  if (run.status !== 'skipped' || !run.resultText) return null;
  const text = run.resultText.trimStart();
  if (!text.startsWith(PR_HOOK_STATUS_ONLY_PREFIX)) return null;
  const afterPrefix = text.slice(PR_HOOK_STATUS_ONLY_PREFIX.length);
  if (afterPrefix.length > 0 && !/^\s/.test(afterPrefix)) return null;
  const detail = afterPrefix.trim();
  return {
    summary: t('automations.runs.prHookStatusOnly'),
    hint: t('automations.runs.prHookStatusOnlyHint'),
    detail: detail.length > 0 ? detail : null,
  };
}

export function latestUnrecoveredFailedRun(runs: readonly ScheduleRunEntry[]): ScheduleRunEntry | null {
  if (runs.length === 0) return null;
  const active = activeScheduleFailures(runs.map(toActiveFailureRemoteRun));
  let latest: ScheduleRunEntry | null = null;
  for (const run of runs) {
    if (run.status !== 'failed' || !active.has(run.id)) continue;
    if (
      !latest ||
      compareFailedScheduleRuns(
        { runId: run.id, firedAt: run.firedAt },
        { runId: latest.id, firedAt: latest.firedAt },
      ) > 0
    ) {
      latest = run;
    }
  }
  return latest;
}
