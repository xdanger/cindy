import type { BucketSnapshotLike, BucketWindowLike } from '@cindy/maker-shared/codex-usage-buckets';
import type { BalanceAccountUsage } from '@cindy/maker-shared/mixed-balance';
import type { PluginQuotaWindow } from '@cindy/maker-shared/plugin-engine-quota';
import { sanitizeSubscriptionCapacityEstimates } from '@cindy/maker-shared/subscription-capacity';
import type { ProviderUsageDeviceRead } from './net/providerUsageRead';
import { parseProviderBalances } from './providerUsage';
import type {
  UsageAccount,
  UsageAccountStatus,
  UsageBalance,
  UsageDeviceRef,
  UsageFamily,
  UsageHarness,
  UsageHistoryDay,
  UsageLevel,
  UsageModelTotal,
  UsageOverview,
  UsageWindow,
  UsageWindowKind,
} from './providerUsage';
import {
  USAGE_CACHE_MAX_AGE_MS,
  type ProviderUsageCachePort,
  type ProviderUsageCacheState,
} from './providerUsageStore';
import { asRecord, createNullMap, isRecord, ownGet, ownKeys } from './record';
import {
  asStorageReader,
  createScopedStore,
  extractCacheScope,
  getDefaultLocalStorage,
  isAccountScopeSigningOut,
  readInvalidationGenerations,
  type CacheInvalidationGenerations,
  type StorageClearer,
  type StorageReader,
  type StorageWriter,
} from './scopedStorage';

export const PROVIDER_USAGE_CACHE_PREFIX = 'nara_provider_usage_v1:';
export const PROVIDER_USAGE_CACHE_CHANNEL = 'nara_provider_usage_sync_v1';
export const MAX_CACHED_USAGE_DEVICES = 16;
export const MAX_USAGE_CACHE_CHARS = 256 * 1024;

const VALID_FAMILIES = new Set<UsageFamily>([
  'claude',
  'codex',
  'grok',
  'kimi',
  'zhipu',
  'opencode-go',
  'plugin',
]);
const VALID_STATUSES = new Set<UsageAccountStatus>(['ready', 'limited', 'signed-out', 'unavailable']);
const VALID_WINDOW_KINDS = new Set<UsageWindowKind>(['session', 'week', 'month', 'scoped']);
const VALID_LEVELS = new Set<UsageLevel>(['normal', 'warn', 'error']);
const VALID_MODEL_HARNESSES = new Set<UsageHarness | 'auxiliary'>([
  'claude-code',
  'codex',
  'pi',
  'acp',
  'auxiliary',
]);
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const ISO_DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

type CacheStorage = StorageReader & StorageWriter & Partial<StorageClearer>;

function finite(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function nonNegative(value: unknown): number {
  const num = finite(value);
  return num !== null && num > 0 ? num : 0;
}

function clampPercent(value: number): number {
  return Math.min(100, Math.max(0, value));
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function nullableString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function isCacheWriteToken(value: unknown): value is CacheInvalidationGenerations {
  if (!isRecord(value)) return false;
  const scopeGen = ownGet(value, 'scopeGen');
  const globalGen = ownGet(value, 'globalGen');
  return (
    typeof scopeGen === 'number' &&
    Number.isFinite(scopeGen) &&
    scopeGen >= 0 &&
    typeof globalGen === 'number' &&
    Number.isFinite(globalGen) &&
    globalGen >= 0
  );
}

function sanitizeUsageWindow(raw: unknown): UsageWindow | null {
  const rec = asRecord(raw);
  if (!rec) return null;
  const id = nonEmptyString(ownGet(rec, 'id'));
  const kind = ownGet(rec, 'kind');
  const usedPercent = finite(ownGet(rec, 'usedPercent'));
  if (!id || typeof kind !== 'string' || !VALID_WINDOW_KINDS.has(kind as UsageWindowKind) || usedPercent === null) {
    return null;
  }
  const resetsAtMs = finite(ownGet(rec, 'resetsAtMs'));
  const windowMinutes = nonNegative(ownGet(rec, 'windowMinutes'));
  const group = ownGet(rec, 'group');
  const rawLabel = nonEmptyString(ownGet(rec, 'rawLabel'));
  const rawModels = ownGet(rec, 'models');
  const models = Array.isArray(rawModels)
    ? rawModels.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    : undefined;
  return {
    id,
    kind: kind as UsageWindowKind,
    label: nullableString(ownGet(rec, 'label')),
    usedPercent: clampPercent(usedPercent),
    resetsAtMs,
    windowMinutes,
    ...(group === null || typeof group === 'string' ? { group: nullableString(group) } : {}),
    ...(rawLabel ? { rawLabel } : {}),
    ...(models ? { models } : {}),
  };
}

function sanitizeDeviceRefs(raw: unknown): UsageDeviceRef[] {
  if (!Array.isArray(raw)) return [];
  const out: UsageDeviceRef[] = [];
  for (const item of raw) {
    const rec = asRecord(item);
    if (!rec) continue;
    const id = nonEmptyString(ownGet(rec, 'id'));
    const name = nonEmptyString(ownGet(rec, 'name'));
    if (id && name) out.push({ id, name });
  }
  return out;
}

function sanitizeCoolingScopes(raw: unknown): Record<string, number> | undefined {
  const rec = asRecord(raw);
  if (!rec) return undefined;
  const out = createNullMap<number>();
  let count = 0;
  for (const key of ownKeys(rec)) {
    if (UNSAFE_KEYS.has(key)) continue;
    const value = finite(ownGet(rec, key));
    if (value !== null) {
      out[key] = value;
      count += 1;
    }
  }
  return count > 0 ? out : undefined;
}

function sanitizeClaudeWindow(raw: unknown): { utilization?: number | null; resetsAt?: number | null } | null | undefined {
  if (raw === null) return null;
  const rec = asRecord(raw);
  if (!rec) return undefined;
  const utilization = finite(ownGet(rec, 'utilization'));
  const resetsAt = finite(ownGet(rec, 'resetsAt'));
  return {
    ...(utilization !== null ? { utilization } : {}),
    ...(resetsAt !== null ? { resetsAt } : {}),
  };
}

function sanitizeBucketWindow(raw: unknown): BucketWindowLike | null | undefined {
  if (raw === null) return null;
  const rec = asRecord(raw);
  if (!rec) return undefined;
  const usedPercent = finite(ownGet(rec, 'usedPercent'));
  const windowMinutes = finite(ownGet(rec, 'windowMinutes'));
  const resetsAt = finite(ownGet(rec, 'resetsAt'));
  return {
    ...(usedPercent !== null ? { usedPercent } : {}),
    ...(windowMinutes !== null ? { windowMinutes } : {}),
    ...(resetsAt !== null ? { resetsAt } : {}),
  };
}

function sanitizeBalanceUsage(raw: unknown): BalanceAccountUsage | undefined {
  const rec = asRecord(raw);
  if (!rec) return undefined;
  const out: BalanceAccountUsage = {};
  let hasAny = false;

  const rawClaude = asRecord(ownGet(rec, 'claude'));
  if (rawClaude) {
    const fiveHour = sanitizeClaudeWindow(ownGet(rawClaude, 'fiveHour'));
    const sevenDay = sanitizeClaudeWindow(ownGet(rawClaude, 'sevenDay'));
    const rateLimitStatus = nonEmptyString(ownGet(rawClaude, 'rateLimitStatus'));
    const representativeClaim = nonEmptyString(ownGet(rawClaude, 'representativeClaim'));
    const usingOverage = ownGet(rawClaude, 'usingOverage') === true ? true : undefined;
    const rawScoped = ownGet(rawClaude, 'scoped');
    const scoped = Array.isArray(rawScoped)
      ? rawScoped
          .map((item) => {
            const entry = asRecord(item);
            if (!entry) return null;
            const base = sanitizeClaudeWindow(entry);
            if (!base) return null;
            const modelDisplayName = nullableString(ownGet(entry, 'modelDisplayName'));
            const modelId = nullableString(ownGet(entry, 'modelId'));
            return {
              ...base,
              ...(modelDisplayName !== null ? { modelDisplayName } : {}),
              ...(modelId !== null ? { modelId } : {}),
            };
          })
          .filter((item): item is NonNullable<typeof item> => item !== null)
      : undefined;
    if (
      fiveHour !== undefined ||
      sevenDay !== undefined ||
      rateLimitStatus !== null ||
      representativeClaim !== null ||
      usingOverage !== undefined ||
      (scoped && scoped.length > 0)
    ) {
      const claude: NonNullable<BalanceAccountUsage['claude']> & Record<string, unknown> = {
        ...(fiveHour !== undefined ? { fiveHour } : {}),
        ...(sevenDay !== undefined ? { sevenDay } : {}),
        ...(scoped && scoped.length > 0 ? { scoped } : {}),
        ...(rateLimitStatus !== null ? { rateLimitStatus } : {}),
        ...(representativeClaim !== null ? { representativeClaim } : {}),
        ...(usingOverage !== undefined ? { usingOverage } : {}),
      };
      out.claude = claude;
      hasAny = true;
    }
  }

  const rawCodex = asRecord(ownGet(rec, 'codex'));
  const rawBuckets = rawCodex ? asRecord(ownGet(rawCodex, 'buckets')) : null;
  if (rawBuckets) {
    const buckets = createNullMap<BucketSnapshotLike>();
    let bucketCount = 0;
    for (const key of ownKeys(rawBuckets)) {
      if (!key || UNSAFE_KEYS.has(key)) continue;
      const bucket = asRecord(ownGet(rawBuckets, key));
      if (!bucket) continue;
      const limitId = nullableString(ownGet(bucket, 'limitId'));
      const limitName = nullableString(ownGet(bucket, 'limitName'));
      const primary = sanitizeBucketWindow(ownGet(bucket, 'primary'));
      const secondary = sanitizeBucketWindow(ownGet(bucket, 'secondary'));
      buckets[key] = {
        ...(limitId !== null ? { limitId } : {}),
        ...(limitName !== null ? { limitName } : {}),
        ...(primary !== undefined ? { primary } : {}),
        ...(secondary !== undefined ? { secondary } : {}),
      };
      bucketCount += 1;
    }
    if (bucketCount > 0) {
      out.codex = { buckets };
      hasAny = true;
    }
  }

  const rawPlugin = asRecord(ownGet(rec, 'plugin'));
  const rawPluginWindows = rawPlugin ? ownGet(rawPlugin, 'windows') : undefined;
  if (Array.isArray(rawPluginWindows)) {
    const windows: PluginQuotaWindow[] = [];
    for (const item of rawPluginWindows) {
      const entry = asRecord(item);
      if (!entry) continue;
      const label = nonEmptyString(ownGet(entry, 'label'));
      const remainingPercent = finite(ownGet(entry, 'remainingPercent'));
      if (!label || remainingPercent === null) continue;
      const resetsAt = finite(ownGet(entry, 'resetsAt'));
      const windowMinutes = finite(ownGet(entry, 'windowMinutes'));
      const rawModels = ownGet(entry, 'models');
      const models = Array.isArray(rawModels)
        ? rawModels.filter((model): model is string => typeof model === 'string')
        : undefined;
      windows.push({
        label,
        remainingPercent,
        ...(resetsAt !== null ? { resetsAt } : {}),
        ...(windowMinutes !== null && windowMinutes > 0 ? { windowMinutes } : {}),
        ...(models ? { models } : {}),
      });
    }
    if (windows.length > 0) {
      out.plugin = { windows };
      hasAny = true;
    }
  }

  return hasAny ? out : undefined;
}

function sanitizeUsageAccount(raw: unknown): UsageAccount | null {
  const rec = asRecord(raw);
  if (!rec) return null;
  const id = nonEmptyString(ownGet(rec, 'id'));
  const family = ownGet(rec, 'family');
  const providerId = nonEmptyString(ownGet(rec, 'providerId'));
  const brand = nonEmptyString(ownGet(rec, 'brand'));
  const status = ownGet(rec, 'status');
  if (
    !id ||
    typeof family !== 'string' ||
    !VALID_FAMILIES.has(family as UsageFamily) ||
    !providerId ||
    !brand ||
    typeof status !== 'string' ||
    !VALID_STATUSES.has(status as UsageAccountStatus)
  ) {
    return null;
  }
  const rawWindows = ownGet(rec, 'windows');
  const windows = Array.isArray(rawWindows)
    ? rawWindows.map(sanitizeUsageWindow).filter((window): window is UsageWindow => window !== null)
    : [];
  const rawKeys = ownGet(rec, 'accountKeys');
  const accountKeys = Array.isArray(rawKeys)
    ? rawKeys.filter((key): key is string => typeof key === 'string' && key.length > 0)
    : [];
  const harnessBrand = ownGet(rec, 'harnessBrand') === 'antigravity' ? 'antigravity' : undefined;
  const capacity = sanitizeSubscriptionCapacityEstimates(ownGet(rec, 'capacity'));
  const capacityPlan = nonEmptyString(ownGet(rec, 'capacityPlan'));
  const usageRefreshTimedOut = ownGet(rec, 'usageRefreshTimedOut') === true ? true : undefined;
  const lastSeenAtMs = finite(ownGet(rec, 'lastSeenAtMs'));
  const usage = sanitizeBalanceUsage(ownGet(rec, 'usage'));
  const coolingScopes = sanitizeCoolingScopes(ownGet(rec, 'coolingScopes'));
  const rawRunning = finite(ownGet(rec, 'running'));
  return {
    id,
    family: family as UsageFamily,
    providerId,
    brand,
    ...(harnessBrand ? { harnessBrand } : {}),
    label: nullableString(ownGet(rec, 'label')),
    identity: nullableString(ownGet(rec, 'identity')),
    plan: nullableString(ownGet(rec, 'plan')),
    status: status as UsageAccountStatus,
    windows,
    ...(capacity ? { capacity } : {}),
    ...(capacityPlan ? { capacityPlan } : {}),
    credits: finite(ownGet(rec, 'credits')),
    creditsUnlimited: ownGet(rec, 'creditsUnlimited') === true,
    prepaidUsd: finite(ownGet(rec, 'prepaidUsd')),
    updatedAtMs: finite(ownGet(rec, 'updatedAtMs')),
    ...(usageRefreshTimedOut ? { usageRefreshTimedOut } : {}),
    running: rawRunning !== null && rawRunning > 0 ? Math.floor(rawRunning) : 0,
    pooled: ownGet(rec, 'pooled') === true,
    accountKeys,
    devices: sanitizeDeviceRefs(ownGet(rec, 'devices')),
    ...(lastSeenAtMs !== null ? { lastSeenAtMs } : {}),
    ...(usage ? { usage } : {}),
    ...(coolingScopes ? { coolingScopes } : {}),
  };
}

function sanitizeDeviceRead(raw: unknown, expectedDeviceId?: string): ProviderUsageDeviceRead | null {
  const rec = asRecord(raw);
  if (!rec) return null;
  const deviceId = nonEmptyString(ownGet(rec, 'deviceId'));
  const readAtMs = finite(ownGet(rec, 'readAtMs'));
  const rawAccounts = ownGet(rec, 'accounts');
  if (!deviceId || (expectedDeviceId && deviceId !== expectedDeviceId) || readAtMs === null || readAtMs <= 0 || !Array.isArray(rawAccounts)) {
    return null;
  }
  const accounts = rawAccounts
    .map(sanitizeUsageAccount)
    .filter((account): account is UsageAccount => account !== null);
  return {
    deviceId,
    accounts,
    failedProviderIds: [],
    readAtMs,
  };
}

function sanitizeBalance(raw: unknown): UsageBalance | null {
  const rec = asRecord(raw);
  if (!rec) return null;
  const amount = nonEmptyString(ownGet(rec, 'amount'));
  const fill = finite(ownGet(rec, 'fill'));
  const level = ownGet(rec, 'level');
  if (!amount || fill === null || typeof level !== 'string' || !VALID_LEVELS.has(level as UsageLevel)) {
    return null;
  }
  const resetsAtMs = finite(ownGet(rec, 'resetsAtMs'));
  return {
    amount,
    fill: Math.min(1, Math.max(0, fill)),
    level: level as UsageLevel,
    resetsAtMs: resetsAtMs !== null && resetsAtMs > 0 ? resetsAtMs : null,
  };
}

function sanitizeHistoryDay(raw: unknown): UsageHistoryDay | null {
  const rec = asRecord(raw);
  if (!rec) return null;
  const day = ownGet(rec, 'day');
  const rawValue = asRecord(ownGet(rec, 'value'));
  if (typeof day !== 'string' || !ISO_DAY_RE.test(day) || !rawValue) return null;
  return {
    day,
    value: {
      'claude-code': nonNegative(ownGet(rawValue, 'claude-code')),
      codex: nonNegative(ownGet(rawValue, 'codex')),
      pi: nonNegative(ownGet(rawValue, 'pi')),
      acp: nonNegative(ownGet(rawValue, 'acp')),
    },
    paid: nonNegative(ownGet(rec, 'paid')),
    tokens: nonNegative(ownGet(rec, 'tokens')),
    ...(ownGet(rec, 'hasAcpQuote') === true ? { hasAcpQuote: true as const } : {}),
    ...(ownGet(rec, 'hasAcpTokens') === true ? { hasAcpTokens: true as const } : {}),
    ...(ownGet(rec, 'unpriced') === true ? { unpriced: true as const } : {}),
  };
}

function sanitizeModelTotal(raw: unknown): UsageModelTotal | null {
  const rec = asRecord(raw);
  if (!rec) return null;
  const name = nonEmptyString(ownGet(rec, 'name'));
  const harness = ownGet(rec, 'harness');
  if (!name || typeof harness !== 'string' || !VALID_MODEL_HARNESSES.has(harness as UsageHarness | 'auxiliary')) {
    return null;
  }
  return {
    name,
    harness: harness as UsageHarness | 'auxiliary',
    value: nonNegative(ownGet(rec, 'value')),
    tokens: nonNegative(ownGet(rec, 'tokens')),
  };
}

function sanitizeOverview(raw: unknown): UsageOverview | null {
  const rec = asRecord(raw);
  if (!rec) return null;
  const generatedAtMs = finite(ownGet(rec, 'generatedAtMs'));
  const moneySymbol = ownGet(rec, 'moneySymbol');
  const scope = ownGet(rec, 'scope');
  if (
    generatedAtMs === null ||
    generatedAtMs < 0 ||
    typeof moneySymbol !== 'string' ||
    (scope !== 'local' && scope !== 'all')
  ) {
    return null;
  }
  const rawDays = ownGet(rec, 'days');
  const providerBalances = parseProviderBalances(ownGet(rec, 'providerBalances'));
  const rawModels = ownGet(rec, 'models');
  return {
    generatedAtMs,
    moneySymbol,
    scope,
    balance: sanitizeBalance(ownGet(rec, 'balance')),
    ...(providerBalances.length > 0 ? { providerBalances } : {}),
    days: Array.isArray(rawDays)
      ? rawDays.map(sanitizeHistoryDay).filter((day): day is UsageHistoryDay => day !== null)
      : [],
    models: Array.isArray(rawModels)
      ? rawModels.map(sanitizeModelTotal).filter((model): model is UsageModelTotal => model !== null)
      : [],
  };
}

function hasCacheData(state: ProviderUsageCacheState): boolean {
  return ownKeys(state.devices).length > 0 || (state.overview !== null && state.overviewSourceId !== null && state.overviewReadAtMs > 0);
}

function sanitizeCacheState(raw: unknown): ProviderUsageCacheState | null {
  const rec = asRecord(raw);
  if (!rec) return null;
  const devices = createNullMap<ProviderUsageDeviceRead>();
  const rawDevices = asRecord(ownGet(rec, 'devices'));
  if (rawDevices) {
    let count = 0;
    for (const key of ownKeys(rawDevices)) {
      if (count >= MAX_CACHED_USAGE_DEVICES) break;
      if (!key || UNSAFE_KEYS.has(key)) continue;
      const entry = sanitizeDeviceRead(ownGet(rawDevices, key), key);
      if (entry) {
        devices[key] = entry;
        count += 1;
      }
    }
  }
  const overview = sanitizeOverview(ownGet(rec, 'overview'));
  const overviewSourceId = nonEmptyString(ownGet(rec, 'overviewSourceId'));
  const overviewReadAtMs = finite(ownGet(rec, 'overviewReadAtMs'));
  const validOverview = overview !== null && overviewSourceId !== null && overviewReadAtMs !== null && overviewReadAtMs > 0;
  const state: ProviderUsageCacheState = {
    devices,
    overview: validOverview ? overview : null,
    overviewSourceId: validOverview ? overviewSourceId : null,
    overviewReadAtMs: validOverview ? overviewReadAtMs : 0,
  };
  return hasCacheData(state) ? state : null;
}

function pruneExpiredDeviceAccounts(read: ProviderUsageDeviceRead, nowMs: number): ProviderUsageDeviceRead {
  const accounts = read.accounts.filter(
    (account) => account.lastSeenAtMs == null || nowMs - account.lastSeenAtMs <= USAGE_CACHE_MAX_AGE_MS,
  );
  return accounts.length === read.accounts.length ? read : { ...read, accounts };
}

function pruneExpiredCacheState(
  existing: ProviderUsageCacheState | null,
  nowMs: number,
): { state: ProviderUsageCacheState; pruned: boolean } {
  const devices = createNullMap<ProviderUsageDeviceRead>();
  let pruned = false;
  if (existing) {
    for (const key of ownKeys(existing.devices)) {
      if (!key || UNSAFE_KEYS.has(key)) continue;
      const entry = ownGet(existing.devices, key);
      if (!entry) continue;
      if (nowMs - entry.readAtMs > USAGE_CACHE_MAX_AGE_MS) {
        pruned = true;
        continue;
      }
      const nextEntry = pruneExpiredDeviceAccounts(entry, nowMs);
      if (nextEntry !== entry) pruned = true;
      devices[key] = nextEntry;
    }
  }
  const hasOverview =
    existing !== null &&
    existing.overview !== null &&
    existing.overviewSourceId !== null &&
    existing.overviewReadAtMs > 0;
  const overviewFresh = hasOverview && nowMs - existing.overviewReadAtMs <= USAGE_CACHE_MAX_AGE_MS;
  if (hasOverview && !overviewFresh) pruned = true;
  return {
    state: {
      devices,
      overview: overviewFresh ? existing.overview : null,
      overviewSourceId: overviewFresh ? existing.overviewSourceId : null,
      overviewReadAtMs: overviewFresh ? existing.overviewReadAtMs : 0,
    },
    pruned,
  };
}

function cloneDevices(src: Record<string, ProviderUsageDeviceRead> | undefined): Record<string, ProviderUsageDeviceRead> {
  const out = createNullMap<ProviderUsageDeviceRead>();
  if (!src) return out;
  for (const key of ownKeys(src)) {
    if (!key || UNSAFE_KEYS.has(key)) continue;
    const entry = ownGet(src, key);
    if (entry) out[key] = entry;
  }
  return out;
}

function oldestDeviceIds(devices: Record<string, ProviderUsageDeviceRead>, keepDeviceId?: string): string[] {
  return ownKeys(devices)
    .filter((id) => id !== keepDeviceId)
    .sort((a, b) => (ownGet(devices, a)?.readAtMs ?? 0) - (ownGet(devices, b)?.readAtMs ?? 0));
}

function fitWithinBudget(
  state: ProviderUsageCacheState,
  opts: { keepDeviceId?: string; keepOverview?: boolean },
): ProviderUsageCacheState | null {
  const devices = cloneDevices(state.devices);
  const next: ProviderUsageCacheState = {
    devices,
    overview: state.overview,
    overviewSourceId: state.overviewSourceId,
    overviewReadAtMs: state.overviewReadAtMs,
  };
  const deviceIds = ownKeys(next.devices);
  if (deviceIds.length > MAX_CACHED_USAGE_DEVICES) {
    const evictable = oldestDeviceIds(next.devices, opts.keepDeviceId);
    let excess = deviceIds.length - MAX_CACHED_USAGE_DEVICES;
    for (const id of evictable) {
      if (excess <= 0) break;
      delete next.devices[id];
      excess -= 1;
    }
  }
  if (JSON.stringify(next).length <= MAX_USAGE_CACHE_CHARS) return next;
  for (const id of oldestDeviceIds(next.devices, opts.keepDeviceId)) {
    delete next.devices[id];
    if (JSON.stringify(next).length <= MAX_USAGE_CACHE_CHARS) return next;
  }
  if (!opts.keepOverview && next.overview !== null) {
    next.overview = null;
    next.overviewSourceId = null;
    next.overviewReadAtMs = 0;
    if (JSON.stringify(next).length <= MAX_USAGE_CACHE_CHARS) return next;
  }
  return null;
}

export function providerUsageCacheKey(accountScope: string | null | undefined): string | null {
  const trimmed = typeof accountScope === 'string' ? accountScope.trim() : '';
  if (!trimmed) return null;
  return extractCacheScope(trimmed) ? `${PROVIDER_USAGE_CACHE_PREFIX}${trimmed}` : null;
}

const providerUsageScopedStore = createScopedStore<ProviderUsageCacheState | null, string | null | undefined>({
  key: providerUsageCacheKey,
  prefix: PROVIDER_USAGE_CACHE_PREFIX,
  accountScoped: true,
  versioned: true,
  channelName: PROVIDER_USAGE_CACHE_CHANNEL,
  defaultValue: null,
  decode: sanitizeCacheState,
  encode: (state) => (state && hasCacheData(state) ? state : null),
});

export function clearScopedProviderUsageCache(
  accountScope: string | null | undefined,
  storage: StorageClearer | null = getDefaultLocalStorage(),
  opts?: { onlyIfStale?: boolean },
): void {
  void providerUsageScopedStore.clearScope(accountScope, { storage, onlyIfStale: opts?.onlyIfStale });
}

export function createProviderUsageCachePort(explicitStorage?: CacheStorage | null): ProviderUsageCachePort {
  const resolveStorage = (): CacheStorage | null =>
    explicitStorage !== undefined ? explicitStorage : getDefaultLocalStorage();

  return {
    load(scope: string, nowMs?: number): ProviderUsageCacheState | null {
      const storage = resolveStorage();
      const existing = providerUsageScopedStore.get(scope, { storage: asStorageReader(storage) });
      if (!existing || nowMs === undefined || !Number.isFinite(nowMs)) return existing;
      const { state, pruned } = pruneExpiredCacheState(existing, nowMs);
      if (!pruned) return existing;
      if (!hasCacheData(state)) {
        providerUsageScopedStore.remove(scope, { storage });
        return null;
      }
      const cacheScope = extractCacheScope(scope);
      if (cacheScope && !isAccountScopeSigningOut(cacheScope)) {
        providerUsageScopedStore.set(scope, state, { storage });
      }
      return state;
    },
    captureWriteToken(scope: string): CacheInvalidationGenerations | null {
      const cacheScope = extractCacheScope(scope);
      if (!cacheScope) return null;
      return readInvalidationGenerations(cacheScope, asStorageReader(resolveStorage()));
    },
    saveDevice(scope: string, read: ProviderUsageDeviceRead, writeToken?: unknown, nowMs?: number): void {
      const cacheScope = extractCacheScope(scope);
      if (!cacheScope || isAccountScopeSigningOut(cacheScope)) return;
      const cleanRead = sanitizeDeviceRead(read);
      if (!cleanRead) return;
      const referenceNow = nowMs !== undefined && Number.isFinite(nowMs) ? nowMs : cleanRead.readAtMs;
      if (referenceNow - cleanRead.readAtMs > USAGE_CACHE_MAX_AGE_MS) return;
      const prunedRead = pruneExpiredDeviceAccounts(cleanRead, referenceNow);
      const storage = resolveStorage();
      const existing = providerUsageScopedStore.get(scope, {
        storage: asStorageReader(storage),
        fresh: true,
      });
      const prevDevice = existing ? ownGet(existing.devices, prunedRead.deviceId) : undefined;
      const prevIsFuture = prevDevice !== undefined && nowMs !== undefined && prevDevice.readAtMs > nowMs;
      if (prevDevice && !prevIsFuture && prevDevice.readAtMs > prunedRead.readAtMs) return;
      const { state: pruned } = pruneExpiredCacheState(existing, referenceNow);
      pruned.devices[prunedRead.deviceId] = prunedRead;
      const candidate = fitWithinBudget(pruned, { keepDeviceId: prunedRead.deviceId });
      if (!candidate) return;
      providerUsageScopedStore.set(scope, candidate, {
        storage,
        ...(isCacheWriteToken(writeToken) ? { expectedGenerations: writeToken } : {}),
      });
    },
    saveOverview(
      scope: string,
      overview: UsageOverview,
      sourceId: string,
      readAtMs: number,
      writeToken?: unknown,
      nowMs?: number,
    ): void {
      const cacheScope = extractCacheScope(scope);
      const cleanSourceId = nonEmptyString(sourceId);
      const cleanOverview = sanitizeOverview(overview);
      if (!cacheScope || !cleanSourceId || !cleanOverview || !Number.isFinite(readAtMs) || readAtMs <= 0) {
        return;
      }
      const referenceNow = nowMs !== undefined && Number.isFinite(nowMs) ? nowMs : readAtMs;
      if (referenceNow - readAtMs > USAGE_CACHE_MAX_AGE_MS) return;
      if (isAccountScopeSigningOut(cacheScope)) return;
      const storage = resolveStorage();
      const existing = providerUsageScopedStore.get(scope, {
        storage: asStorageReader(storage),
        fresh: true,
      });
      const prevIsFuture = existing !== null && nowMs !== undefined && existing.overviewReadAtMs > nowMs;
      if (existing && !prevIsFuture && existing.overviewReadAtMs > readAtMs) return;
      const { state: pruned } = pruneExpiredCacheState(existing, referenceNow);
      const candidate = fitWithinBudget(
        {
          devices: pruned.devices,
          overview: cleanOverview,
          overviewSourceId: cleanSourceId,
          overviewReadAtMs: readAtMs,
        },
        { keepOverview: true },
      );
      if (!candidate) return;
      providerUsageScopedStore.set(scope, candidate, {
        storage,
        ...(isCacheWriteToken(writeToken) ? { expectedGenerations: writeToken } : {}),
      });
    },
    removeDevice(scope: string, deviceId: string): void {
      const cacheScope = extractCacheScope(scope);
      const cleanDeviceId = nonEmptyString(deviceId);
      if (!cacheScope || !cleanDeviceId || isAccountScopeSigningOut(cacheScope)) return;
      const storage = resolveStorage();
      const existing = providerUsageScopedStore.get(scope, {
        storage: asStorageReader(storage),
        fresh: true,
      });
      if (!existing) return;
      const hasDevice = ownGet(existing.devices, cleanDeviceId) !== undefined;
      const matchesOverview = existing.overviewSourceId === cleanDeviceId;
      if (!hasDevice && !matchesOverview) return;
      const devices = cloneDevices(existing.devices);
      delete devices[cleanDeviceId];
      const next: ProviderUsageCacheState = {
        devices,
        overview: matchesOverview ? null : existing.overview,
        overviewSourceId: matchesOverview ? null : existing.overviewSourceId,
        overviewReadAtMs: matchesOverview ? 0 : existing.overviewReadAtMs,
      };
      if (!hasCacheData(next)) {
        providerUsageScopedStore.remove(scope, { storage });
        return;
      }
      providerUsageScopedStore.set(scope, next, { storage });
    },
    subscribe(scope: string, onChange: () => void): () => void {
      return providerUsageScopedStore.subscribe(scope, onChange);
    },
  };
}

export const providerUsageCache: ProviderUsageCachePort = createProviderUsageCachePort();
