import {
  memo,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
} from 'react';
import { createPortal } from 'react-dom';
import { ArrowUpRight, ChevronRight, Minimize2 } from 'lucide-react';
import { type UsageCostRow } from '@cindy/maker-shared/usage-cost-details';
import { formatCompactTokens } from '@cindy/maker-shared/usage-format';
import { api } from '../api';
import {
  CONTEXT_CATEGORY_KEY_MAP,
  CONTEXT_LOCALIZER_KEY_MAP,
  contextBarColor,
  createContextLocalizer,
  parseContextCategories,
} from '../contextUsageView';
import { useI18n, type MessageKey } from '../i18n';
import { formatTokenRate, type LiveGeneration } from '../liveGeneration';
import { meterLevels } from '../liveMeter';
import { quotaLevel, spentAccountBackup, type ModelQuota } from '../modelQuota';
import type {
  CompactThreadChannel,
  CompactThreadResult,
  ModelContextLimitResult,
  SessionEstimatedValueResult,
  ThreadContextUsageResult,
} from '../net/runtimeContract';
import type { ThreadSessionUsageSnapshot } from '../net/threadLiveState';
import { evenPaceRemaining, remainingPercent } from '../providerUsage';
import { asRecord } from '../record';
import {
  localizeCompactError,
  resolveAutoCompactThresholdPct,
  resolveContextLevel,
  resolveContextPercent,
  resolveDisplaySessionAmounts,
  resolveEffectiveContextWindow,
  shouldProbeClaudeSessionRoute,
  type ThreadHarnessKind,
  type VisibleThreadTokenStats,
} from '../threadSidebarUsage';
import { parseThreadKey } from '../threadKey';
import {
  buildClaudeSessionRouteCacheKey,
  buildModelContextLimitCacheKey,
  ensureClaudeSessionRouteLoaded,
  ensureModelContextLimitLoaded,
  evictClaudeSessionRouteForThread,
  peekCachedClaudeSessionRoute,
  peekCachedModelContextLimit,
  resolveExecutorIdForThread,
  subscribeClaudeSessionRouteKey,
  subscribeModelContextLimitKey,
} from '../threadUsageCache';
import type { ThreadLiveTelemetrySource } from '../threadSessionStore';
import { formatContextTokens } from '../transcriptModel';
import { useLiveTokenRate } from '../useLiveTokenRate';
import { ActionModal } from './ActionModal';
import { useHasThreadLiveGeneration, useThreadLiveGeneration } from './LiveTokenRate';
import { formatTurnCostMoney } from './MessageActionBar';
import { QuotaBackupMark, useSingleModelQuota, type SingleModelQuotaTarget } from './ModelQuota';
import { NaraLink } from './NaraLink';
import { SidebarSection } from './SidebarSection';
import { formatCountdown } from './usageCountdown';
import {
  formatUsageDateTime,
  formatUsagePercent,
  formatUsageWindowName,
} from './usageWindowFormat';

export interface ThreadSidebarUsageModelTarget {
  harness: ThreadHarnessKind | null;
  providerId: string | null;
  modelId: string;
  displayName: string;
  quotaDeviceId: string | null;
}

export interface ThreadSidebarUsageInput {
  accountScope?: string | null;
  threadId: string;
  executorId: string;
  executorOnline: boolean;
  controllerOnline: boolean;
  creationPending?: boolean;
  sessionUsage: ThreadSessionUsageSnapshot | null;
  catalogContextWindow: number | null;
  modelContextLimit?: ModelContextLimitResult | null;
  modelTarget: ThreadSidebarUsageModelTarget | null;
  visibleTokenStats: VisibleThreadTokenStats;
  hasMoreOlder: boolean;
  turnsSettled: number;
  inTurn: boolean;
  paused: boolean;
  liveGeneration: LiveGeneration | null;
  telemetrySource?: ThreadLiveTelemetrySource | null;
  telemetryVisible?: boolean;
  compactChannel: CompactThreadChannel | null;
  compactDisabledReason: string | null;
  onCompact: () => Promise<CompactThreadResult>;
}

export function useThreadModelContextLimit(
  threadId: string,
  executorId: string,
  modelTarget: ThreadSidebarUsageModelTarget | null,
  enabled: boolean,
  refreshKey?: string | number,
  accountScope?: string | null,
): ModelContextLimitResult | null {
  const harness = modelTarget?.harness ?? null;
  const providerId = modelTarget?.providerId?.trim() || (harness === 'codex' ? 'codex' : '');
  const modelId = modelTarget?.modelId?.trim() || '';
  const sessionId = parseThreadKey(threadId)?.sessionId ?? threadId;
  const canQuery = Boolean(
    enabled &&
      (harness === 'claude-code' || harness === 'codex' || harness === 'pi') &&
      providerId &&
      modelId,
  );
  const cacheKey = canQuery
    ? buildModelContextLimitCacheKey({
        accountScope,
        executorId,
        threadId,
        providerId,
        harness,
        modelId,
        sessionId,
      })
    : '';
  const normalizedRefreshKey = String(refreshKey ?? 0);
  const [refetchTick, setRefetchTick] = useState(0);

  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      if (!cacheKey) return () => undefined;
      return subscribeModelContextLimitKey(cacheKey, (reason) => {
        onStoreChange();
        if (reason === 'refetch') {
          setRefetchTick((tick) => tick + 1);
        }
      });
    },
    [cacheKey],
  );
  const getSnapshot = useCallback(
    () => (cacheKey ? peekCachedModelContextLimit(cacheKey) : null),
    [cacheKey],
  );
  const limit = useSyncExternalStore(subscribe, getSnapshot, () => null);

  useEffect(() => {
    if (!canQuery || !cacheKey) return;
    ensureModelContextLimitLoaded({
      key: cacheKey,
      executorId,
      refreshKey: normalizedRefreshKey,
      fetch: () =>
        api.getModelContextLimit(executorId, {
          providerId,
          agent: harness as 'claude-code' | 'codex' | 'pi',
          modelId,
          ...(sessionId ? { sessionId } : {}),
        }),
    });
  }, [
    canQuery,
    cacheKey,
    executorId,
    providerId,
    harness,
    modelId,
    sessionId,
    normalizedRefreshKey,
    refetchTick,
  ]);

  return canQuery ? limit : null;
}

const RATE_SLOT = '\u0000';
const MAX_POOL_ACCOUNT_ROWS = 3;

const SidebarLiveRate = memo(function SidebarLiveRate({
  threadId,
  generation,
  telemetrySource = null,
  paused,
  visible = true,
}: {
  threadId: string;
  generation: LiveGeneration | null;
  telemetrySource?: ThreadLiveTelemetrySource | null;
  paused: boolean;
  visible?: boolean;
}) {
  const { t } = useI18n();
  const { generation: activeGeneration, enabled } = useThreadLiveGeneration(
    threadId,
    generation,
    telemetrySource,
    visible,
  );
  const { rate, recentRates, streaming } = useLiveTokenRate(threadId, activeGeneration, paused, {
    visible: enabled,
    persist: false,
  });
  const rateText = formatTokenRate(rate);
  if (!rateText) return null;
  const [rateLead = '', rateUnit = ''] = t('thread.liveRate.rate', { rate: RATE_SLOT }).split(
    RATE_SLOT,
  );
  const levels = meterLevels(recentRates);
  return (
    <span
      className={`nara-rside-live-rate${streaming ? ' is-live' : ''}`}
      title={t('thread.liveRate.rate', { rate: rateText })}
    >
      <span className="nara-rside-live-rate-num">
        {rateLead}
        {rateText}
      </span>
      <span className="nara-rside-live-rate-unit">{rateUnit}</span>
      <span className="nara-rside-live-rate-bars" aria-hidden="true">
        {levels.map((level, index) => (
          <i key={index} style={{ '--level': level, '--i': index } as CSSProperties} />
        ))}
      </span>
    </span>
  );
});

function billingSourceKey(source: UsageCostRow['billingSource']): MessageKey {
  if (source === 'subscription') return 'thread.sidebar.usage.sourceSubscription';
  if (source === 'cindy-ai') return 'thread.sidebar.usage.sourceCindyAi';
  if (source === 'provider') return 'thread.sidebar.usage.sourceProvider';
  return 'thread.sidebar.usage.sourceUnknown';
}

function formatSessionMoney(money: UsageCostRow['money']): string {
  const formatted = formatTurnCostMoney(money);
  return money.approximate || money.kind === 'value-estimate' ? `~${formatted}` : formatted;
}

function SidebarQuotaBlock({
  quota,
  nowMs,
  isMobile,
  onClose,
}: {
  quota: ModelQuota;
  nowMs: number;
  isMobile: boolean;
  onClose: () => void;
}) {
  const { t, locale } = useI18n();
  if (quota.accounts.length === 1) {
    const account = quota.accounts[0]!;
    const windows = account.windows;
    const backup = spentAccountBackup(account);
    const head = (
      <div className="nara-rside-usage-block-head">
        <span className="nara-rside-usage-sublabel">{t('thread.sidebar.usage.quota')}</span>
        {backup && <QuotaBackupMark backup={backup} showAmount />}
      </div>
    );
    const useEffectiveSummary =
      windows.length === 0 ||
      account.cooling === true ||
      (account.remaining <= 0 && windows.every((window) => remainingPercent(window) > 0));
    if (useEffectiveSummary) {
      const percent = formatUsagePercent(account.remaining, locale);
      const reset =
        account.resetsAtMs !== null && account.resetsAtMs > nowMs
          ? formatCountdown(account.resetsAtMs - nowMs, t, locale)
          : null;
      return (
        <div className="nara-rside-usage-block">
          {head}
          <div className={`nara-rside-quota-row ${account.level}`}>
            <span className="nara-rside-quota-name">{account.name ?? t('thread.sidebar.usage.quota')}</span>
            <span
              className={`nara-rside-meter ${account.level}${account.remaining <= 0 ? ' is-empty' : ''}`}
              role="meter"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={account.remaining}
              aria-label={t('modelPicker.quotaLeft', { percent })}
            >
              {account.remaining > 0 && (
                <span className="nara-rside-meter-fill" style={{ width: `${account.remaining}%` }} />
              )}
            </span>
            <span className="nara-rside-quota-val">{percent}</span>
            <span
              className={`nara-rside-quota-reset${account.level !== 'normal' ? ' is-urgent' : ''}`}
              title={
                account.resetsAtMs !== null && account.resetsAtMs > nowMs
                  ? t('usage.resetsAt', { date: formatUsageDateTime(account.resetsAtMs, locale) })
                  : undefined
              }
            >
              {reset ?? ''}
            </span>
          </div>
        </div>
      );
    }

    return (
      <div className="nara-rside-usage-block">
        {head}
        <div className="nara-rside-quota-rows">
          {windows.map((window) => {
            const remaining = remainingPercent(window);
            const level = quotaLevel(remaining, account.backup !== null);
            const pace = evenPaceRemaining(window, nowMs);
            const name = formatUsageWindowName(window, t, locale);
            const percent = formatUsagePercent(remaining, locale);
            const reset =
              window.resetsAtMs !== null && window.resetsAtMs > nowMs
                ? formatCountdown(window.resetsAtMs - nowMs, t, locale)
                : null;
            const spokenName = window.group ? `${window.group} · ${name}` : name;
            return (
              <div key={window.id} className={`nara-rside-quota-row ${level}`}>
                <span className="nara-rside-quota-name" title={spokenName}>
                  {name}
                </span>
                <span
                  className={`nara-rside-meter ${level}${remaining <= 0 ? ' is-empty' : ''}`}
                  role="meter"
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={Math.round(remaining)}
                  aria-label={t('usage.windowLeft', { window: spokenName, percent })}
                  title={
                    pace !== null
                      ? t('usage.pace', { percent: formatUsagePercent(pace * 100, locale) })
                      : undefined
                  }
                >
                  {remaining > 0 && (
                    <span className="nara-rside-meter-fill" style={{ width: `${remaining}%` }} />
                  )}
                  {pace !== null && (
                    <span className="nara-rside-meter-tick" style={{ left: `${pace * 100}%` }} />
                  )}
                </span>
                <span className="nara-rside-quota-val">{percent}</span>
                <span
                  className={`nara-rside-quota-reset${level !== 'normal' ? ' is-urgent' : ''}`}
                  title={
                    window.resetsAtMs !== null && window.resetsAtMs > nowMs
                      ? t('usage.resetsAt', { date: formatUsageDateTime(window.resetsAtMs, locale) })
                      : undefined
                  }
                >
                  {reset ?? ''}
                </span>
              </div>
            );
          })}
        </div>
      </div>
    );
  }

  const sortedAccounts = [...quota.accounts].sort((a, b) => a.remaining - b.remaining);
  const shownAccounts = sortedAccounts.slice(0, MAX_POOL_ACCOUNT_ROWS);
  const hiddenCount = sortedAccounts.length - shownAccounts.length;
  const poolPercent = formatUsagePercent(quota.remaining, locale);
  const poolLabel = quota.weighted ? t('usage.pool.weighted') : t('usage.pool.average');

  return (
    <div className="nara-rside-usage-block">
      <div className="nara-rside-usage-block-head">
        <span className="nara-rside-usage-sublabel">
          {t('thread.sidebar.usage.quotaPool', {
            mode: poolLabel,
            count: quota.accounts.length,
          })}
        </span>
        <span className={`nara-rside-usage-val is-${quota.level}`}>{poolPercent}</span>
      </div>
      <div className="nara-rside-quota-rows">
        {shownAccounts.map((account) => {
          const percent = formatUsagePercent(account.remaining, locale);
          const reset =
            account.resetsAtMs !== null && account.resetsAtMs > nowMs
              ? formatCountdown(account.resetsAtMs - nowMs, t, locale)
              : null;
          const label = account.name ?? account.id;
          const backup = spentAccountBackup(account);
          return (
            <div key={account.id} className={`nara-rside-quota-row ${account.level}`}>
              <span className="nara-rside-quota-name" title={label}>
                {label}
              </span>
              <span
                className={`nara-rside-meter ${account.level}${account.remaining <= 0 ? ' is-empty' : ''}`}
                role="meter"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={account.remaining}
                aria-label={`${label} · ${t('modelPicker.quotaLeft', { percent })}`}
              >
                {account.remaining > 0 && (
                  <span className="nara-rside-meter-fill" style={{ width: `${account.remaining}%` }} />
                )}
              </span>
              <span className="nara-rside-quota-val">
                {backup && <QuotaBackupMark backup={backup} />}
                {percent}
              </span>
              <span
                className={`nara-rside-quota-reset${account.level !== 'normal' ? ' is-urgent' : ''}`}
                title={
                  account.resetsAtMs !== null && account.resetsAtMs > nowMs
                    ? t('usage.resetsAt', { date: formatUsageDateTime(account.resetsAtMs, locale) })
                    : undefined
                }
              >
                {reset ?? ''}
              </span>
            </div>
          );
        })}
      </div>
      {hiddenCount > 0 && (
        <NaraLink
          href="/usage"
          className="nara-rside-usage-more-link"
          onInternalNavigate={isMobile ? onClose : undefined}
        >
          {t('thread.sidebar.usage.moreAccounts', { count: hiddenCount })}
        </NaraLink>
      )}
    </div>
  );
}

function ContextBreakdownPanel({
  loading,
  result,
  error,
}: {
  loading: boolean;
  result: ThreadContextUsageResult | null;
  error: boolean;
}) {
  const { t } = useI18n();
  const localizer = useMemo(() => createContextLocalizer(t), [t]);

  if (loading && !result) {
    return (
      <div className="nara-rside-usage-skeletons" aria-busy="true">
        <span className="nara-rside-usage-skeleton" style={{ width: '88%' }} />
        <span className="nara-rside-usage-skeleton" style={{ width: '72%' }} />
        <span className="nara-rside-usage-skeleton" style={{ width: '64%' }} />
      </div>
    );
  }
  if (error) {
    return <p className="nara-rside-usage-note">{t('thread.sidebar.usage.breakdownUnavailable')}</p>;
  }
  if (!result) return null;
  if (result.status === 'idle') {
    return <p className="nara-rside-usage-note">{t('thread.sidebar.usage.contextIdle')}</p>;
  }
  if (result.status === 'unsupported') {
    return <p className="nara-rside-usage-note">{t('thread.sidebar.usage.breakdownUnavailable')}</p>;
  }

  const raw = result.usage;
  const categories = parseContextCategories(raw.categories);
  const maxTokens =
    typeof raw.rawMaxTokens === 'number' && raw.rawMaxTokens > 0
      ? raw.rawMaxTokens
      : typeof raw.maxTokens === 'number' && raw.maxTokens > 0
        ? raw.maxTokens
        : 0;
  const localizeCategory = (name: string) => {
    const key = CONTEXT_CATEGORY_KEY_MAP[name];
    return key ? t(key) : name;
  };

  if (categories.length > 0) {
    const visibleBarCats = categories.filter((c) => !c.isDeferred);
    return (
      <div className="nara-rside-usage-detail">
        {maxTokens > 0 && visibleBarCats.length > 0 && (
          <div className="nara-rside-ctx-segbar" aria-hidden="true">
            {visibleBarCats.map((cat) => {
              const width = Math.max((cat.tokens / maxTokens) * 100, cat.tokens > 0 ? 0.8 : 0);
              return (
                <span
                  key={cat.name}
                  className="nara-rside-ctx-seg"
                  style={{
                    width: `${width}%`,
                    background: contextBarColor(cat.name, cat.color),
                    opacity: cat.name === 'Free space' ? 0.24 : 1,
                  }}
                  title={`${localizeCategory(cat.name)}: ${formatContextTokens(cat.tokens)}`}
                />
              );
            })}
          </div>
        )}
        <div className="nara-rside-ctx-cats">
          {categories.map((cat) => (
            <div key={cat.name} className="nara-rside-ctx-cat-row">
              <span className="nara-rside-ctx-cat-name">
                <span
                  className="nara-rside-ctx-swatch"
                  style={{
                    background: contextBarColor(cat.name, cat.color),
                    opacity: cat.name === 'Free space' ? 0.28 : 1,
                  }}
                  aria-hidden="true"
                />
                <span className="nara-rside-ctx-cat-label">{localizeCategory(cat.name)}</span>
              </span>
              <span className="nara-rside-ctx-cat-num">{formatContextTokens(cat.tokens)}</span>
              <span className="nara-rside-ctx-cat-pct">
                {maxTokens > 0 ? `${((cat.tokens / maxTokens) * 100).toFixed(1)}%` : '—'}
              </span>
            </div>
          ))}
        </div>
      </div>
    );
  }

  const summaryRows: Array<{ label: string; value: string }> = [];
  const textEstimate = asRecord(raw.textEstimate);
  if (textEstimate?.method === 'text-heuristic' && Array.isArray(textEstimate.items)) {
    for (const entry of textEstimate.items) {
      const item = asRecord(entry);
      const source = typeof item?.source === 'string' ? item.source.trim() : '';
      const tokens =
        typeof item?.tokens === 'number' && Number.isFinite(item.tokens) && item.tokens > 0
          ? Math.round(item.tokens)
          : 0;
      if (!source || tokens <= 0) continue;
      const estimateKey = `session.presentation.controls.context.estimate.${source}`;
      if (!Object.hasOwn(CONTEXT_LOCALIZER_KEY_MAP, estimateKey)) continue;
      summaryRows.push({
        label: localizer.translate(estimateKey, source),
        value: `≈ ${formatContextTokens(tokens)}`,
      });
    }
  }
  if (summaryRows.length === 0) {
    const apiUsage = asRecord(raw.apiUsage);
    const appendApiMetric = (key: MessageKey, rawVal: unknown) => {
      if (typeof rawVal === 'number' && Number.isFinite(rawVal) && rawVal > 0) {
        summaryRows.push({ label: t(key), value: formatCompactTokens(Math.round(rawVal)) });
      }
    };
    if (apiUsage) {
      appendApiMetric('messageActionBar.usage.input', apiUsage.input_tokens);
      appendApiMetric('systemCard.cost.cacheWrite', apiUsage.cache_creation_input_tokens);
      appendApiMetric('messageActionBar.usage.cacheRead', apiUsage.cache_read_input_tokens);
      appendApiMetric('messageActionBar.usage.output', apiUsage.output_tokens);
    }
  }

  if (summaryRows.length > 0) {
    return (
      <div className="nara-rside-usage-detail">
        <div className="nara-rside-kv-list">
          {summaryRows.map((row) => (
            <div key={row.label} className="nara-rside-kv-row">
              <span className="nara-rside-kv-key">{row.label}</span>
              <span className="nara-rside-kv-val">{row.value}</span>
            </div>
          ))}
        </div>
      </div>
    );
  }

  return <p className="nara-rside-usage-note">{t('thread.sidebar.usage.breakdownUnavailable')}</p>;
}

function SessionBreakdownPanel({
  visibleTokenStats,
  hasMoreOlder,
  loading,
  rows,
}: {
  visibleTokenStats: VisibleThreadTokenStats;
  hasMoreOlder: boolean;
  loading: boolean;
  rows: readonly UsageCostRow[] | null;
}) {
  const { t } = useI18n();
  const hasTokenGrid =
    !hasMoreOlder &&
    (visibleTokenStats.inputTokens > 0 ||
      visibleTokenStats.outputTokens > 0 ||
      visibleTokenStats.cacheReadTokens > 0 ||
      visibleTokenStats.cacheCreateTokens > 0);
  const groups = useMemo(() => {
    if (!rows || rows.length === 0) return [];
    const conv = rows.filter((r) => r.category === 'conversation');
    const add = rows.filter((r) => r.category === 'additional');
    const out: Array<{ category: 'conversation' | 'additional'; rows: UsageCostRow[] }> = [];
    if (conv.length > 0) out.push({ category: 'conversation', rows: conv });
    if (add.length > 0) out.push({ category: 'additional', rows: add });
    return out;
  }, [rows]);

  return (
    <div className="nara-rside-usage-detail">
      {hasTokenGrid && (
        <div className="nara-rside-token-grid">
          <div className="nara-rside-token-cell">
            <span className="nara-rside-token-label">{t('messageActionBar.usage.input')}</span>
            <span className="nara-rside-token-val">
              {formatCompactTokens(visibleTokenStats.inputTokens)}
            </span>
          </div>
          <div className="nara-rside-token-cell">
            <span className="nara-rside-token-label">{t('messageActionBar.usage.output')}</span>
            <span className="nara-rside-token-val">
              {formatCompactTokens(visibleTokenStats.outputTokens)}
            </span>
          </div>
          {visibleTokenStats.cacheReadTokens > 0 && (
            <div className="nara-rside-token-cell">
              <span className="nara-rside-token-label">
                {t('messageActionBar.usage.cacheRead')}
              </span>
              <span className="nara-rside-token-val">
                {formatCompactTokens(visibleTokenStats.cacheReadTokens)}
              </span>
            </div>
          )}
          {visibleTokenStats.cacheCreateTokens > 0 && (
            <div className="nara-rside-token-cell">
              <span className="nara-rside-token-label">
                {t('systemCard.cost.cacheWrite')}
              </span>
              <span className="nara-rside-token-val">
                {formatCompactTokens(visibleTokenStats.cacheCreateTokens)}
              </span>
            </div>
          )}
        </div>
      )}
      {loading && !rows && (
        <div className="nara-rside-usage-skeletons" aria-busy="true">
          <span className="nara-rside-usage-skeleton" style={{ width: '82%' }} />
          <span className="nara-rside-usage-skeleton" style={{ width: '60%' }} />
        </div>
      )}
      {groups.length > 0 && (
        <div className="nara-rside-cost-groups">
          {groups.map((group) => (
            <div key={group.category} className="nara-rside-cost-group">
              {groups.length > 1 && (
                <div className="nara-rside-cost-group-title">
                  {t(
                    group.category === 'conversation'
                      ? 'thread.sidebar.usage.groupConversation'
                      : 'thread.sidebar.usage.groupAdditional',
                  )}
                </div>
              )}
              {group.rows.map((row, idx) => {
                const sourceLabel = t(billingSourceKey(row.billingSource));
                const providerLabel =
                  row.providerName || (row.providerId && row.providerId !== 'xd' ? row.providerId : '');
                const kindLabel = t(
                  row.money.kind === 'value-estimate'
                    ? 'thread.sidebar.usage.kindEstimate'
                    : 'thread.sidebar.usage.kindCharged',
                );
                const sub = [
                  providerLabel && providerLabel !== sourceLabel ? providerLabel : null,
                  sourceLabel,
                  kindLabel,
                ]
                  .filter(Boolean)
                  .join(' · ');
                return (
                  <div key={`${row.model}-${idx}`} className="nara-rside-cost-row">
                    <div className="nara-rside-cost-row-top">
                      <span className="nara-rside-cost-model" title={row.model}>
                        {row.model || t('thread.sidebar.usage.unknownModel')}
                      </span>
                      <span className="nara-rside-cost-amount">
                        {formatSessionMoney(row.money)}
                      </span>
                    </div>
                    <div className="nara-rside-cost-sub">{sub}</div>
                  </div>
                );
              })}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function ThreadUsageBody({
  usage,
  modelContextLimit,
  quota,
  quotaNowMs,
  estimatedValue,
  estimateKey,
  onEstimatedValueLoaded,
  isMobile,
  onClose,
  compacting,
  compactError,
  onRequestCompact,
}: {
  usage: ThreadSidebarUsageInput;
  modelContextLimit: ModelContextLimitResult | null;
  quota: ModelQuota | null;
  quotaNowMs: number;
  estimatedValue: SessionEstimatedValueResult | null;
  estimateKey: string;
  onEstimatedValueLoaded: (key: string, next: SessionEstimatedValueResult) => void;
  isMobile: boolean;
  onClose: () => void;
  compacting: boolean;
  compactError: string | null;
  onRequestCompact: () => void;
}) {
  const { t, locale } = useI18n();
  const [routeRefetchTick, setRouteRefetchTick] = useState(0);
  const [ctxBreakdownOpen, setCtxBreakdownOpen] = useState(false);
  const [ctxBreakdownLoading, setCtxBreakdownLoading] = useState(false);
  const [ctxBreakdownResult, setCtxBreakdownResult] = useState<ThreadContextUsageResult | null>(
    null,
  );
  const [ctxBreakdownError, setCtxBreakdownError] = useState(false);

  const [spendBreakdownOpen, setSpendBreakdownOpen] = useState(false);
  const [spendBreakdownLoading, setSpendBreakdownLoading] = useState(false);
  const [spendBreakdownRows, setSpendBreakdownRows] = useState<UsageCostRow[] | null>(null);

  const online = usage.executorOnline && usage.controllerOnline;
  const harness = usage.modelTarget?.harness ?? null;
  const providerId = usage.modelTarget?.providerId?.trim() ?? '';
  const limitModelId = usage.modelTarget?.modelId?.trim() || '';
  const liveRouteSeqRef = useRef(usage.sessionUsage?.claudeRouteSeq ?? 0);
  liveRouteSeqRef.current = usage.sessionUsage?.claudeRouteSeq ?? 0;

  useEffect(() => {
    setCtxBreakdownOpen(false);
    setCtxBreakdownResult(null);
    setCtxBreakdownError(false);
    setSpendBreakdownOpen(false);
    setSpendBreakdownRows(null);
  }, [usage.threadId]);

  const routeEligible = shouldProbeClaudeSessionRoute({
    harness,
    providerId: usage.modelTarget?.providerId ?? null,
    modelId: limitModelId,
  });
  const routeExecutorId = resolveExecutorIdForThread(usage.threadId, usage.executorId);
  const routeCacheKey =
    routeEligible && routeExecutorId && usage.threadId
      ? buildClaudeSessionRouteCacheKey({
          accountScope: usage.accountScope,
          executorId: routeExecutorId,
          threadId: usage.threadId,
          modelSignature: `${harness ?? ''}|${providerId}|${limitModelId}`,
        })
      : '';

  const subscribeRoute = useCallback(
    (onStoreChange: () => void) => {
      if (!routeCacheKey) return () => undefined;
      return subscribeClaudeSessionRouteKey(routeCacheKey, (reason) => {
        onStoreChange();
        if (reason === 'refetch') {
          setRouteRefetchTick((tick) => tick + 1);
        }
      });
    },
    [routeCacheKey],
  );
  const getRouteSnapshot = useCallback(
    () => (routeCacheKey ? peekCachedClaudeSessionRoute(routeCacheKey) : null),
    [routeCacheKey],
  );
  const cachedClaudeRoute = useSyncExternalStore(subscribeRoute, getRouteSnapshot, () => null);

  useEffect(() => {
    if (!routeExecutorId || !usage.threadId) return;
    evictClaudeSessionRouteForThread(
      usage.accountScope,
      routeExecutorId,
      usage.threadId,
      routeCacheKey || undefined,
    );
  }, [usage.accountScope, routeExecutorId, usage.threadId, routeCacheKey]);

  const shouldProbeRoute =
    online && !usage.creationPending && routeEligible && Boolean(routeCacheKey);

  useEffect(() => {
    if (!shouldProbeRoute || !routeCacheKey || !routeExecutorId) return;
    ensureClaudeSessionRouteLoaded({
      key: routeCacheKey,
      executorId: routeExecutorId,
      threadId: usage.threadId,
      turnsSettled: usage.turnsSettled,
      liveRouteSeq: liveRouteSeqRef.current,
      fetch: () => api.getClaudeSessionRoute(usage.threadId),
    });
  }, [
    shouldProbeRoute,
    routeCacheKey,
    routeExecutorId,
    usage.threadId,
    usage.turnsSettled,
    routeRefetchTick,
  ]);

  const contextTokens = usage.sessionUsage?.contextTokens ?? 0;
  const contextWindow = resolveEffectiveContextWindow({
    harness,
    sessionWindow: usage.sessionUsage?.contextWindow ?? 0,
    catalogWindow: usage.catalogContextWindow,
    codexContext: modelContextLimit?.codexContext,
  });
  const contextPercent = resolveContextPercent(contextTokens, contextWindow);
  const thresholdPct = resolveAutoCompactThresholdPct({
    harness,
    contextWindow,
    modelContextLimit,
  });
  const contextLevel = resolveContextLevel(contextPercent, thresholdPct);
  const showLiveRate = useHasThreadLiveGeneration(
    usage.threadId,
    usage.liveGeneration,
    usage.telemetrySource ?? null,
    usage.inTurn && usage.executorOnline,
  );
  const hasContextBlock = contextTokens > 0 || contextWindow > 0 || showLiveRate || compacting;
  const canInspectContext =
    (harness === 'claude-code' || harness === 'pi') &&
    contextTokens > 0 &&
    online &&
    !usage.creationPending;

  useEffect(() => {
    setCtxBreakdownOpen(false);
    setCtxBreakdownResult(null);
    setCtxBreakdownError(false);
  }, [harness, limitModelId]);

  useEffect(() => {
    if (!canInspectContext) {
      setCtxBreakdownOpen(false);
      setCtxBreakdownResult(null);
      setCtxBreakdownError(false);
    }
  }, [canInspectContext]);

  useEffect(() => {
    if (!ctxBreakdownOpen || !canInspectContext) return;
    let cancelled = false;
    setCtxBreakdownLoading(true);
    setCtxBreakdownError(false);
    void api
      .getThreadContextUsage(usage.threadId)
      .then((res) => {
        if (!cancelled) setCtxBreakdownResult(res);
      })
      .catch(() => {
        if (!cancelled) setCtxBreakdownError(true);
      })
      .finally(() => {
        if (!cancelled) setCtxBreakdownLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [ctxBreakdownOpen, canInspectContext, usage.threadId, usage.turnsSettled]);

  useEffect(() => {
    if (!spendBreakdownOpen || !online) return;
    let cancelled = false;
    const requestKey = estimateKey;
    setSpendBreakdownLoading(true);
    void api
      .getSessionEstimatedValue(usage.threadId, { includeBreakdown: true })
      .then((res) => {
        if (cancelled) return;
        if (res) {
          onEstimatedValueLoaded(requestKey, res);
          setSpendBreakdownRows(res.costBreakdown);
        } else {
          setSpendBreakdownRows([]);
        }
      })
      .catch(() => {
        if (!cancelled) setSpendBreakdownRows([]);
      })
      .finally(() => {
        if (!cancelled) setSpendBreakdownLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [spendBreakdownOpen, online, usage.threadId, estimateKey, onEstimatedValueLoaded]);

  const incompleteVisibleUsage =
    usage.hasMoreOlder || usage.visibleTokenStats.hasUnmaterializedWork;
  const displayAmounts = resolveDisplaySessionAmounts({
    sessionUsage: usage.sessionUsage,
    estimatedValue,
    localEstimatedAmounts: usage.visibleTokenStats.localEstimatedAmounts,
    localActualAmounts: usage.visibleTokenStats.localActualAmounts,
    hasMoreOlder: usage.hasMoreOlder,
    hasUnmaterializedWork: usage.visibleTokenStats.hasUnmaterializedWork,
  });
  const totalTokens = Math.max(
    usage.sessionUsage?.totalTokenUsage ?? 0,
    estimatedValue?.recordedTaskTokens ?? 0,
    usage.visibleTokenStats.totalTokens,
  );
  const liveRouteSeq = usage.sessionUsage?.claudeRouteSeq ?? 0;
  const freshProbedRoute =
    cachedClaudeRoute && cachedClaudeRoute.liveRouteSeq >= liveRouteSeq
      ? cachedClaudeRoute.route
      : undefined;
  const claudeRoute = !routeEligible
    ? null
    : freshProbedRoute !== undefined
      ? freshProbedRoute
      : (usage.sessionUsage?.claudeRoute ?? null);
  const modelMismatch = usage.visibleTokenStats.modelMismatch;
  const cacheHitPct =
    !incompleteVisibleUsage && usage.visibleTokenStats.cacheHitRate !== null
      ? Math.round(usage.visibleTokenStats.cacheHitRate * 100)
      : null;
  const hasSessionBlock =
    displayAmounts.length > 0 ||
    totalTokens > 0 ||
    Boolean(modelMismatch) ||
    Boolean(claudeRoute);
  const canExpandSession =
    (!incompleteVisibleUsage && usage.visibleTokenStats.totalTokens > 0) ||
    (online && (displayAmounts.length > 0 || totalTokens > 0));

  const primaryCostText =
    displayAmounts.length > 0
      ? displayAmounts.map((money) => formatSessionMoney(money)).join(' + ')
      : null;

  const compactDisabled = Boolean(usage.compactDisabledReason || compacting);
  const compactTooltip = compacting
    ? t('thread.sidebar.usage.compacting')
    : (usage.compactDisabledReason ?? t('thread.sidebar.usage.compact'));

  return (
    <div className="nara-rside-usage">
      {hasContextBlock && (
        <div className="nara-rside-usage-block">
          <div className="nara-rside-usage-block-head">
            {canInspectContext ? (
              <button
                type="button"
                className="nara-rside-usage-subtoggle"
                aria-expanded={ctxBreakdownOpen}
                onClick={() => setCtxBreakdownOpen((v) => !v)}
              >
                <span>{t('thread.sidebar.usage.context')}</span>
                <ChevronRight
                  size={11}
                  className={`nara-rside-usage-subchevron${ctxBreakdownOpen ? ' is-open' : ''}`}
                  aria-hidden="true"
                />
              </button>
            ) : (
              <span className="nara-rside-usage-sublabel">{t('thread.sidebar.usage.context')}</span>
            )}
            <div className="nara-rside-usage-head-right">
              {contextPercent !== null && (
                <span className={`nara-rside-usage-val is-${contextLevel}`}>
                  {formatUsagePercent(contextPercent, locale)}
                </span>
              )}
              {usage.compactChannel !== null && (
                <button
                  type="button"
                  className={`nara-icon-btn nara-rside-usage-icon-btn${compacting ? ' is-compacting' : ''}`}
                  disabled={compactDisabled}
                  aria-busy={compacting || undefined}
                  title={compactTooltip}
                  aria-label={compactTooltip}
                  onClick={onRequestCompact}
                >
                  <Minimize2 size={12} aria-hidden="true" />
                </button>
              )}
            </div>
          </div>

          {contextWindow > 0 && (
            <div
              className={`nara-rside-ctx-bar is-${contextLevel}${compacting ? ' is-compacting' : ''}`}
              role="meter"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={contextPercent ?? 0}
              aria-label={t('thread.sidebar.usage.contextMeterAria', {
                used: formatContextTokens(contextTokens),
                max: formatContextTokens(contextWindow),
                percent: formatUsagePercent(contextPercent ?? 0, locale),
              })}
              title={
                thresholdPct !== null
                  ? t('thread.sidebar.usage.autoCompactAt', {
                      percent: formatUsagePercent(thresholdPct, locale),
                    })
                  : undefined
              }
            >
              {(contextPercent ?? 0) > 0 && (
                <span
                  className="nara-rside-ctx-fill"
                  style={{ width: `${contextPercent ?? 0}%` }}
                />
              )}
              {thresholdPct !== null && (
                <span
                  className="nara-rside-meter-tick"
                  style={{ left: `${thresholdPct}%` }}
                  aria-hidden="true"
                />
              )}
            </div>
          )}

          <div className="nara-rside-usage-meta">
            <span className="nara-rside-usage-subtext">
              {compacting
                ? t('thread.sidebar.usage.compacting')
                : contextWindow > 0
                  ? `${formatContextTokens(contextTokens)} / ${formatContextTokens(contextWindow)}`
                  : contextTokens > 0
                    ? formatContextTokens(contextTokens)
                    : ''}
            </span>
            {showLiveRate && (
              <SidebarLiveRate
                threadId={usage.threadId}
                generation={usage.liveGeneration}
                telemetrySource={usage.telemetrySource}
                paused={usage.paused}
                visible={usage.telemetryVisible ?? true}
              />
            )}
          </div>

          {compactError && <p className="nara-rside-usage-error">{compactError}</p>}

          {ctxBreakdownOpen && canInspectContext && (
            <ContextBreakdownPanel
              loading={ctxBreakdownLoading}
              result={ctxBreakdownResult}
              error={ctxBreakdownError}
            />
          )}
        </div>
      )}

      {hasSessionBlock && (
        <div className="nara-rside-usage-block">
          <div className="nara-rside-usage-block-head">
            {canExpandSession ? (
              <button
                type="button"
                className="nara-rside-usage-subtoggle"
                aria-expanded={spendBreakdownOpen}
                onClick={() => setSpendBreakdownOpen((v) => !v)}
              >
                <span>{t('thread.sidebar.usage.session')}</span>
                <ChevronRight
                  size={11}
                  className={`nara-rside-usage-subchevron${spendBreakdownOpen ? ' is-open' : ''}`}
                  aria-hidden="true"
                />
              </button>
            ) : (
              <span className="nara-rside-usage-sublabel">{t('thread.sidebar.usage.session')}</span>
            )}
            <span className="nara-rside-usage-val">
              {primaryCostText ??
                (totalTokens > 0
                  ? t('thread.sidebar.usage.tokensShort', {
                      tokens: formatCompactTokens(totalTokens),
                    })
                  : '')}
            </span>
          </div>

          {(primaryCostText && totalTokens > 0) ||
          cacheHitPct !== null ||
          modelMismatch ||
          claudeRoute ? (
            <div className="nara-rside-usage-meta">
              <span className="nara-rside-usage-subtext">
                {[
                  primaryCostText && totalTokens > 0
                    ? t('thread.sidebar.usage.tokensShort', {
                        tokens: formatCompactTokens(totalTokens),
                      })
                    : null,
                  cacheHitPct !== null
                    ? t('thread.sidebar.usage.cacheHit', { percent: cacheHitPct })
                    : null,
                ]
                  .filter(Boolean)
                  .join(' · ')}
              </span>
              {(modelMismatch || claudeRoute) && (
                <span className="nara-rside-usage-pills">
                  {claudeRoute && (
                    <span className="nara-rside-usage-pill">
                      {t(
                        claudeRoute === 'subscription'
                          ? 'thread.sidebar.usage.routeSubscription'
                          : 'thread.sidebar.usage.routeGateway',
                      )}
                    </span>
                  )}
                  {modelMismatch && (
                    <span
                      className="nara-rside-usage-pill is-warn"
                      title={t('thread.sidebar.usage.modelMismatchTip', {
                        selected: modelMismatch.selected,
                        actual: modelMismatch.actual,
                      })}
                    >
                      {modelMismatch.actual}
                    </span>
                  )}
                </span>
              )}
            </div>
          ) : null}

          {spendBreakdownOpen && (
            <SessionBreakdownPanel
              visibleTokenStats={usage.visibleTokenStats}
              hasMoreOlder={incompleteVisibleUsage}
              loading={spendBreakdownLoading}
              rows={spendBreakdownRows}
            />
          )}
        </div>
      )}

      {quota && (
        <SidebarQuotaBlock
          quota={quota}
          nowMs={quotaNowMs}
          isMobile={isMobile}
          onClose={onClose}
        />
      )}
    </div>
  );
}

export const ThreadUsageSection = memo(function ThreadUsageSection({
  usage,
  collapsed,
  onToggle,
  isMobile,
  onClose,
  onModalOpenChange,
}: {
  usage: ThreadSidebarUsageInput;
  collapsed: boolean;
  onToggle: () => void;
  isMobile: boolean;
  onClose: () => void;
  onModalOpenChange?: (open: boolean) => void;
}) {
  const { t, locale } = useI18n();
  const confirmTitleId = useId();
  const confirmDescId = useId();
  const [estimatedValueState, setEstimatedValueState] = useState<{
    key: string;
    value: SessionEstimatedValueResult;
  } | null>(null);
  const [confirmCompactOpen, setConfirmCompactOpen] = useState(false);
  const [compactInFlight, setCompactInFlight] = useState(false);
  const [compactError, setCompactError] = useState<string | null>(null);
  const fetchedKeyRef = useRef<string | null>(null);
  const confirmBtnRef = useRef<HTMLButtonElement | null>(null);
  const activeThreadIdRef = useRef(usage.threadId);
  activeThreadIdRef.current = usage.threadId;

  useEffect(() => {
    onModalOpenChange?.(confirmCompactOpen);
    return () => onModalOpenChange?.(false);
  }, [confirmCompactOpen, onModalOpenChange]);

  useEffect(() => {
    setEstimatedValueState(null);
    setConfirmCompactOpen(false);
    setCompactInFlight(false);
    setCompactError(null);
    fetchedKeyRef.current = null;
  }, [usage.threadId]);

  const estimateKey = [
    usage.threadId,
    usage.turnsSettled,
    usage.sessionUsage?.totalTokenUsage ?? 0,
    usage.sessionUsage?.totalCostUsd ?? 0,
    usage.sessionUsage?.totalMoney?.currency ?? '',
    usage.sessionUsage?.totalMoney?.amount ?? 0,
    usage.visibleTokenStats.totalTokens,
  ].join(':');
  const estimatedValue =
    estimatedValueState?.key === estimateKey ? estimatedValueState.value : null;

  const mergeEstimatedValue = useCallback(
    (key: string, next: SessionEstimatedValueResult) => {
      setEstimatedValueState((prev) => {
        if (prev && prev.key === key) {
          return {
            key,
            value: {
              ...next,
              costBreakdown:
                next.costBreakdown.length > 0 ? next.costBreakdown : prev.value.costBreakdown,
              ...(next.recordedTaskTokens !== undefined
                ? { recordedTaskTokens: next.recordedTaskTokens }
                : prev.value.recordedTaskTokens !== undefined
                  ? { recordedTaskTokens: prev.value.recordedTaskTokens }
                  : {}),
            },
          };
        }
        return { key, value: next };
      });
    },
    [],
  );

  const online = usage.executorOnline && usage.controllerOnline;
  const incompleteVisibleUsage =
    usage.hasMoreOlder || usage.visibleTokenStats.hasUnmaterializedWork;
  const needsRemoteEstimate = online && incompleteVisibleUsage;

  useEffect(() => {
    if (!needsRemoteEstimate) return;
    const key = estimateKey;
    if (fetchedKeyRef.current === key) return;
    let cancelled = false;
    void api
      .getSessionEstimatedValue(usage.threadId)
      .then((res) => {
        if (!cancelled && res) {
          fetchedKeyRef.current = key;
          mergeEstimatedValue(key, res);
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [needsRemoteEstimate, usage.threadId, estimateKey, mergeEstimatedValue]);

  const quotaTarget = useMemo<SingleModelQuotaTarget | null>(() => {
    if (!usage.modelTarget?.providerId || !usage.modelTarget.modelId) return null;
    return {
      deviceId: usage.modelTarget.quotaDeviceId,
      providerId: usage.modelTarget.providerId,
      modelId: usage.modelTarget.modelId,
      displayName: usage.modelTarget.displayName,
    };
  }, [usage.modelTarget]);

  const { quota, nowMs: quotaNowMs } = useSingleModelQuota(!collapsed, quotaTarget);
  const harness = usage.modelTarget?.harness ?? null;
  const codexRefreshKey =
    harness === 'codex'
      ? `${usage.inTurn ? 1 : 0}:${usage.turnsSettled}:${usage.sessionUsage?.contextWindow ?? 0}`
      : 0;
  const ownModelContextLimit = useThreadModelContextLimit(
    usage.threadId,
    usage.executorId,
    usage.modelTarget,
    usage.modelContextLimit === undefined && online && (!collapsed || harness === 'codex'),
    codexRefreshKey,
    usage.accountScope,
  );
  const modelContextLimit =
    usage.modelContextLimit !== undefined ? usage.modelContextLimit : ownModelContextLimit;

  const contextTokens = usage.sessionUsage?.contextTokens ?? 0;
  const contextWindow = resolveEffectiveContextWindow({
    harness,
    sessionWindow: usage.sessionUsage?.contextWindow ?? 0,
    catalogWindow: usage.catalogContextWindow,
    codexContext: modelContextLimit?.codexContext,
  });
  const contextPercent = resolveContextPercent(contextTokens, contextWindow);
  const thresholdPct = resolveAutoCompactThresholdPct({
    harness,
    contextWindow,
    modelContextLimit,
  });
  const contextLevel = resolveContextLevel(contextPercent, thresholdPct);

  const displayAmounts = resolveDisplaySessionAmounts({
    sessionUsage: usage.sessionUsage,
    estimatedValue,
    localEstimatedAmounts: usage.visibleTokenStats.localEstimatedAmounts,
    localActualAmounts: usage.visibleTokenStats.localActualAmounts,
    hasMoreOlder: usage.hasMoreOlder,
    hasUnmaterializedWork: usage.visibleTokenStats.hasUnmaterializedWork,
  });
  const totalTokens = Math.max(
    usage.sessionUsage?.totalTokenUsage ?? 0,
    estimatedValue?.recordedTaskTokens ?? 0,
    usage.visibleTokenStats.totalTokens,
  );

  const compacting = Boolean(usage.sessionUsage?.compacting || compactInFlight);
  const canConfirmCompact =
    usage.compactChannel !== null && !usage.compactDisabledReason && !compacting;
  const canConfirmCompactRef = useRef(canConfirmCompact);
  canConfirmCompactRef.current = canConfirmCompact;

  useEffect(() => {
    if (confirmCompactOpen && !canConfirmCompact) {
      setConfirmCompactOpen(false);
    }
  }, [confirmCompactOpen, canConfirmCompact]);

  const hasLiveRate = useHasThreadLiveGeneration(
    usage.threadId,
    usage.liveGeneration,
    usage.telemetrySource ?? null,
    usage.inTurn && usage.executorOnline,
  );
  const hasContext =
    contextTokens > 0 ||
    contextWindow > 0 ||
    hasLiveRate ||
    compacting;
  const routeEligible = shouldProbeClaudeSessionRoute({
    harness,
    providerId: usage.modelTarget?.providerId ?? null,
    modelId: usage.modelTarget?.modelId ?? '',
  });
  const hasSession =
    displayAmounts.length > 0 ||
    totalTokens > 0 ||
    Boolean(usage.visibleTokenStats.modelMismatch) ||
    (routeEligible && Boolean(usage.sessionUsage?.claudeRoute));

  const handleConfirmCompact = useCallback(async () => {
    if (!canConfirmCompactRef.current) {
      setConfirmCompactOpen(false);
      return;
    }
    const targetThreadId = usage.threadId;
    setConfirmCompactOpen(false);
    setCompactError(null);
    setCompactInFlight(true);
    try {
      const result = await usage.onCompact();
      if (activeThreadIdRef.current !== targetThreadId) return;
      if (result.kind === 'started' && result.error) {
        setCompactError(localizeCompactError(result.error, t, locale));
      }
    } catch (err) {
      if (activeThreadIdRef.current !== targetThreadId) return;
      setCompactError(
        localizeCompactError(err instanceof Error ? err.message : null, t, locale),
      );
    } finally {
      if (activeThreadIdRef.current === targetThreadId) {
        setCompactInFlight(false);
      }
    }
  }, [usage.threadId, usage.onCompact, t, locale]);

  const canHaveQuota = quotaTarget !== null;
  if (!hasContext && !hasSession && (collapsed ? !canHaveQuota : !quota)) {
    return null;
  }

  const collapsedCost =
    displayAmounts.length > 0
      ? displayAmounts.map((money) => formatSessionMoney(money)).join(' + ')
      : totalTokens > 0
        ? formatCompactTokens(totalTokens)
        : null;

  const headerSummary = collapsed ? (
    <span className="nara-rside-usage-summary">
      {contextPercent !== null && (
        <span className={`is-${contextLevel}`}>{formatUsagePercent(contextPercent, locale)}</span>
      )}
      {contextPercent !== null && collapsedCost && <span aria-hidden="true">·</span>}
      {collapsedCost && <span>{collapsedCost}</span>}
    </span>
  ) : undefined;

  const headerAction = !collapsed ? (
    <NaraLink
      href="/usage"
      className="nara-icon-btn nara-rside-section-action"
      title={t('thread.sidebar.openUsage')}
      aria-label={t('thread.sidebar.openUsage')}
      onInternalNavigate={isMobile ? onClose : undefined}
    >
      <ArrowUpRight size={12} aria-hidden="true" />
    </NaraLink>
  ) : undefined;

  const confirmContextDetail =
    contextWindow > 0 && contextPercent !== null
      ? `${formatContextTokens(contextTokens)} / ${formatContextTokens(contextWindow)} (${formatUsagePercent(contextPercent, locale)})`
      : formatContextTokens(contextTokens);

  return (
    <>
      <SidebarSection
        title={t('thread.sidebar.sectionUsage')}
        collapsed={collapsed}
        onToggle={onToggle}
        headerSummary={headerSummary}
        headerAction={headerAction}
      >
        <ThreadUsageBody
          usage={usage}
          modelContextLimit={modelContextLimit}
          quota={quota}
          quotaNowMs={quotaNowMs}
          estimatedValue={estimatedValue}
          estimateKey={estimateKey}
          onEstimatedValueLoaded={mergeEstimatedValue}
          isMobile={isMobile}
          onClose={onClose}
          compacting={compacting}
          compactError={compactError}
          onRequestCompact={() => {
            if (canConfirmCompact) setConfirmCompactOpen(true);
          }}
        />
      </SidebarSection>

      {confirmCompactOpen &&
        typeof document !== 'undefined' &&
        createPortal(
          <ActionModal
            variant="confirm"
            title={t('thread.sidebar.usage.compactConfirmTitle')}
            titleId={confirmTitleId}
            describedBy={confirmDescId}
            closeOnBackdrop={true}
            initialFocusRef={confirmBtnRef}
            onClose={() => setConfirmCompactOpen(false)}
            footer={
              <>
                <button
                  type="button"
                  className="nara-confirm-pill-cancel"
                  onClick={() => setConfirmCompactOpen(false)}
                >
                  {t('common.cancel')}
                </button>
                <button
                  ref={confirmBtnRef}
                  type="button"
                  className="nara-confirm-pill-primary"
                  disabled={!canConfirmCompact}
                  onClick={() => void handleConfirmCompact()}
                >
                  {t('thread.sidebar.usage.compactConfirmAction')}
                </button>
              </>
            }
          >
            <p id={confirmDescId} className="nara-confirm-dialog-desc">
              {t('thread.sidebar.usage.compactConfirmBody', { usage: confirmContextDetail })}
            </p>
          </ActionModal>,
          document.body,
        )}
    </>
  );
});
