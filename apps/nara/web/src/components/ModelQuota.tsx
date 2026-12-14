import { useContext, useMemo } from 'react';
import { Coins, Wallet } from 'lucide-react';
import { formatLocalizedNumber, useI18n, type SupportedLocale } from '../i18n';
import { modelQuota, spentAccountBackup, type ModelQuota, type QuotaBackup } from '../modelQuota';
import type { ModelPickerItem } from '../modelPicker';
import { USAGE_CURRENT_MS, type UsageRunner } from '../providerUsageStore';
import { ProviderUsageScopeContext, useProviderUsageOf } from '../providerUsageScope';
import { useVisibleClock } from '../useDocumentVisible';
import { formatCountdown } from './usageCountdown';
import { formatMoney } from './usageWindowFormat';

const QUOTA_CLOCK_MS = 30_000;
const NO_RUNNERS: readonly UsageRunner[] = [];

function quotaDeviceOf(item: ModelPickerItem, homeDeviceId: string | null): string | null {
  return item.offline ? null : (item.agentDeviceId ?? homeDeviceId);
}

export function useModelQuotas(
  open: boolean,
  items: readonly ModelPickerItem[],
  homeDeviceId: string | null,
): { quotas: ReadonlyMap<string, ModelQuota>; nowMs: number } {
  const scope = useContext(ProviderUsageScopeContext);
  const runners = useMemo(() => {
    if (!open || !scope) return NO_RUNNERS;
    const wanted = new Set(items.map((item) => quotaDeviceOf(item, homeDeviceId)));
    const matched = scope.runners.filter((runner) => wanted.has(runner.deviceId));
    return matched.length > 0 ? matched : NO_RUNNERS;
  }, [open, scope, items, homeDeviceId]);
  const active = runners.length > 0;
  const usage = useProviderUsageOf(
    active && scope ? scope.connect : null,
    runners,
    scope?.accountScope ?? '',
    { overview: false },
  );
  const clockNow = useVisibleClock(QUOTA_CLOCK_MS, active);
  return useMemo(() => {
    const nowMs = Date.now();
    const quotas = new Map<string, ModelQuota>();
    if (!active) return { quotas, nowMs };
    for (const item of items) {
      const deviceId = quotaDeviceOf(item, homeDeviceId);
      const readAtMs = deviceId ? usage.currentReadAtByDevice[deviceId] : undefined;
      if (!deviceId || readAtMs === undefined || nowMs - readAtMs > USAGE_CURRENT_MS) continue;
      const quota = modelQuota(
        usage.currentByDevice[deviceId],
        { providerId: item.providerId, modelId: item.modelId, displayName: item.displayName },
        nowMs,
      );
      if (quota) quotas.set(item.id, quota);
    }
    return { quotas, nowMs };
  }, [active, items, homeDeviceId, usage.currentByDevice, usage.currentReadAtByDevice, clockNow]);
}

export interface SingleModelQuotaTarget {
  deviceId: string | null;
  providerId: string;
  modelId: string;
  displayName: string;
}

export function useSingleModelQuota(
  active: boolean,
  target: SingleModelQuotaTarget | null,
): { quota: ModelQuota | null; nowMs: number } {
  const scope = useContext(ProviderUsageScopeContext);
  const deviceId = target?.deviceId ?? null;
  const runners = useMemo(() => {
    if (!active || !scope || !deviceId) return NO_RUNNERS;
    const matched = scope.runners.filter((runner) => runner.deviceId === deviceId);
    return matched.length > 0 ? matched : NO_RUNNERS;
  }, [active, scope, deviceId]);
  const enabled = runners.length > 0 && Boolean(target?.providerId && target?.modelId);
  const usage = useProviderUsageOf(
    enabled && scope ? scope.connect : null,
    runners,
    scope?.accountScope ?? '',
    { overview: false },
  );
  const clockNow = useVisibleClock(QUOTA_CLOCK_MS, enabled);
  return useMemo(() => {
    const nowMs = Date.now();
    if (!enabled || !deviceId || !target) return { quota: null, nowMs };
    const readAtMs = usage.currentReadAtByDevice[deviceId];
    if (readAtMs === undefined || nowMs - readAtMs > USAGE_CURRENT_MS) {
      return { quota: null, nowMs };
    }
    const quota = modelQuota(
      usage.currentByDevice[deviceId],
      {
        providerId: target.providerId,
        modelId: target.modelId,
        displayName: target.displayName,
      },
      nowMs,
    );
    return { quota, nowMs };
  }, [enabled, deviceId, target, usage.currentByDevice, usage.currentReadAtByDevice, clockNow]);
}

function formatPercent(value: number, locale: SupportedLocale): string {
  return formatLocalizedNumber(value / 100, locale, { style: 'percent', maximumFractionDigits: 0 });
}

function QuotaBar({ remaining, level }: { remaining: number; level: ModelQuota['level'] }) {
  return (
    <span className={`nara-model-quota-bar ${level}`} aria-hidden="true">
      {remaining > 0 && <span className="nara-model-quota-fill" style={{ width: `${remaining}%` }} />}
    </span>
  );
}

function quotaBackupLabel(
  backup: QuotaBackup,
  t: ReturnType<typeof useI18n>['t'],
  locale: SupportedLocale,
): string {
  if (backup.kind === 'prepaid') return `${t('usage.prepaid')} · ${formatMoney(backup.usd, '$', locale)}`;
  const amount = backup.amount === null ? t('usage.unlimited') : formatLocalizedNumber(backup.amount, locale);
  return `${t('usage.credits')} · ${amount}`;
}

function quotaBackupAmount(backup: QuotaBackup, locale: SupportedLocale): string {
  if (backup.kind === 'prepaid') return formatMoney(backup.usd, '$', locale);
  return backup.amount === null ? '∞' : formatLocalizedNumber(backup.amount, locale, { notation: 'compact' });
}

export function QuotaBackupMark({ backup, showAmount = false }: { backup: QuotaBackup; showAmount?: boolean }) {
  const { t, locale } = useI18n();
  const label = quotaBackupLabel(backup, t, locale);
  const Icon = backup.kind === 'prepaid' ? Wallet : Coins;
  return (
    <span className="nara-quota-backup" role="img" title={label} aria-label={label}>
      <Icon size={11} aria-hidden="true" />
      {showAmount && <span aria-hidden="true">{quotaBackupAmount(backup, locale)}</span>}
    </span>
  );
}

export function ModelQuotaMeter({ quota, nowMs }: { quota: ModelQuota; nowMs: number }) {
  const { t, locale } = useI18n();
  const percent = formatPercent(quota.remaining, locale);
  const parts = [t('modelPicker.quotaLeft', { percent })];
  const backup = quota.accounts.length === 1 ? spentAccountBackup(quota.accounts[0]!) : null;
  if (backup) parts.push(quotaBackupLabel(backup, t, locale));
  if (quota.accounts.length > 1) {
    parts.push(
      quota.weighted ? t('usage.pool.weighted') : t('usage.pool.average'),
      t('usage.verdict.count', { n: quota.accounts.length }),
    );
  } else if (quota.resetsAtMs !== null && quota.resetsAtMs > nowMs) {
    parts.push(t('usage.resetsIn', { time: formatCountdown(quota.resetsAtMs - nowMs, t, locale) }));
  }
  const label = parts.join(' · ');
  return (
    <span className={`nara-model-quota ${quota.level}`} title={label} aria-label={label} role="img">
      <QuotaBar remaining={quota.remaining} level={quota.level} />
      <span className="nara-model-quota-value" aria-hidden="true">
        {backup && <QuotaBackupMark backup={backup} />}
        {percent}
      </span>
    </span>
  );
}

export function ModelQuotaDetail({ quota, nowMs }: { quota: ModelQuota; nowMs: number }) {
  const { t, locale } = useI18n();
  return (
    <div className="nara-model-detail-quota" aria-label={t('usage.quotaAria')} role="group">
      {quota.accounts.map((account) => {
        const percent = formatPercent(account.remaining, locale);
        const reset =
          account.resetsAtMs !== null && account.resetsAtMs > nowMs
            ? formatCountdown(account.resetsAtMs - nowMs, t, locale)
            : null;
        const backup = spentAccountBackup(account);
        return (
          <div
            key={account.id}
            className={`nara-model-detail-quota-row ${account.level}`}
            title={[
              t('modelPicker.quotaLeft', { percent }),
              backup ? quotaBackupLabel(backup, t, locale) : null,
              reset ? t('usage.resetsIn', { time: reset }) : null,
            ]
              .filter(Boolean)
              .join(' · ')}
          >
            <span className="nara-model-detail-quota-name">{account.name ?? ''}</span>
            <QuotaBar remaining={account.remaining} level={account.level} />
            <span className="nara-model-detail-quota-value">
              {backup && <QuotaBackupMark backup={backup} />}
              {percent}
            </span>
            <span className="nara-model-detail-quota-reset">{reset ?? ''}</span>
          </div>
        );
      })}
    </div>
  );
}
