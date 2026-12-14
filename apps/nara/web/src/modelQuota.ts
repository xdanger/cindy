import { matchCodexBucketForModel } from '@cindy/maker-shared/codex-usage-buckets';
import type { BalanceAccountUsage } from '@cindy/maker-shared/mixed-balance';
import {
  selectPluginWindowsForModel,
  type PluginQuotaModelRef,
  type PluginQuotaWindow,
} from '@cindy/maker-shared/plugin-engine-quota';
import { capacityIsOnePool } from '@cindy/maker-shared/subscription-capacity';
import {
  claudeModelFamily,
  matchScopedWindowForModel,
  type ClaudeScopedUsageWindow,
} from '@cindy/maker-shared/subscription-usage';
import {
  computeWeightedQuotaPool,
  type QuotaPoolMemberInput,
  type QuotaPoolWindow,
  type WeightedQuotaMemberResult,
} from '@cindy/maker-shared/quota-pool-math';
import {
  isAntigravityAccount,
  quotaWindowLabel,
  toPluginQuotaWindow,
  usageLevel,
  type UsageAccount,
  type UsageLevel,
  type UsageWindow,
} from './providerUsage';

export interface ModelQuotaTarget {
  providerId: string;
  modelId: string;
  displayName: string;
}

export type QuotaBackup =
  | { kind: 'credits'; amount: number | null }
  | { kind: 'prepaid'; usd: number };

export interface ModelQuotaAccount {
  id: string;
  name: string | null;
  remaining: number;
  resetsAtMs: number | null;
  level: UsageLevel;
  cooling?: boolean;
  backup: QuotaBackup | null;
  windows: UsageWindow[];
}

export interface ModelQuota {
  remaining: number;
  level: UsageLevel;
  resetsAtMs: number | null;
  weighted: boolean;
  accounts: ModelQuotaAccount[];
}

const POOL_WINDOW_KIND: Readonly<Record<UsageWindow['kind'], QuotaPoolWindow['kind']>> = {
  session: 'session',
  week: 'week',
  month: 'period',
  scoped: 'scoped',
};

function poolWindow(window: UsageWindow, pluginFamily: boolean): QuotaPoolWindow {
  return {
    remainingPercent: 100 - window.usedPercent,
    resetsAtMs: window.resetsAtMs,
    windowMinutes: window.windowMinutes,
    kind: POOL_WINDOW_KIND[window.kind],
    label: quotaWindowLabel(window, pluginFamily),
    ...(pluginFamily ? { groupKey: '' } : {}),
  };
}

function fallbackPluginSelection(
  account: UsageAccount,
  model: PluginQuotaModelRef,
  nowMs: number,
): Pick<QuotaPoolMemberInput, 'windows' | 'capacityGroupName'> {
  const rows = new Map<PluginQuotaWindow, UsageWindow>(
    account.windows.map((window) => [toPluginQuotaWindow(window), window]),
  );
  const selected = selectPluginWindowsForModel([...rows.keys()], model, nowMs, {
    strictModelMatch: true,
    includeExpired: false,
    knownMultiPool: isAntigravityAccount(account),
  });
  const liveGroups = account.windows
    .filter((window) => window.resetsAtMs === null || window.resetsAtMs > nowMs)
    .map((window) => window.group);
  return {
    windows: selected.windows.map((row) => poolWindow(rows.get(row)!, true)),
    capacityGroupName: capacityIsOnePool(liveGroups) ? null : selected.groupName,
  };
}

function backupOf(account: UsageAccount): QuotaBackup | null {
  if (account.creditsUnlimited) return { kind: 'credits', amount: null };
  if (account.credits !== null && account.credits > 0) return { kind: 'credits', amount: account.credits };
  if (account.prepaidUsd !== null && account.prepaidUsd > 0) return { kind: 'prepaid', usd: account.prepaidUsd };
  return null;
}

export function spentAccountBackup(account: ModelQuotaAccount): QuotaBackup | null {
  return account.remaining <= 0 && !account.cooling ? account.backup : null;
}

export function quotaLevel(remaining: number, backed: boolean): UsageLevel {
  return backed ? 'normal' : usageLevel(remaining);
}

const REJECTED_CLAIM_WINDOW: Readonly<Record<string, 'fiveHour' | 'sevenDay'>> = {
  five_hour: 'fiveHour',
  seven_day: 'sevenDay',
};

type ClaudeUsage = NonNullable<BalanceAccountUsage['claude']>;
type ClaudeWindow = { utilization?: number | null; resetsAt?: number | null } | null | undefined;

function scopedWindowFor(claude: ClaudeUsage, model: PluginQuotaModelRef): ClaudeWindow {
  const raw: unknown[] = Array.isArray(claude.scoped) ? claude.scoped : [];
  const scoped = raw.flatMap((window): ClaudeScopedUsageWindow[] => {
    if (!window || typeof window !== 'object') return [];
    const entry = window as Record<string, unknown>;
    if (typeof entry.utilization !== 'number') return [];
    return [
      {
        utilization: entry.utilization,
        resetsAt: typeof entry.resetsAt === 'number' ? entry.resetsAt : null,
        modelDisplayName: typeof entry.modelDisplayName === 'string' ? entry.modelDisplayName.trim() : '',
        modelId: typeof entry.modelId === 'string' ? entry.modelId : null,
      },
    ];
  });
  return (
    matchScopedWindowForModel(scoped, model.id) ??
    (model.displayName ? matchScopedWindowForModel(scoped, model.displayName) : null)
  );
}

function isSpent(window: ClaudeWindow): boolean {
  return typeof window?.utilization === 'number' && window.utilization >= 100;
}

function withRejectedClaim(claude: ClaudeUsage, model: PluginQuotaModelRef): ClaudeUsage {
  const raw = claude as Record<string, unknown>;
  const held = raw.rateLimitStatus === 'rejected' || raw.usingOverage === true;
  const key = held ? REJECTED_CLAIM_WINDOW[String(raw.representativeClaim)] : undefined;
  const window = key ? claude[key] : null;
  if (key && window) return { ...claude, [key]: { ...window, utilization: 100 } };
  if (raw.usingOverage !== true) return claude;
  const spent = [claude.fiveHour, claude.sevenDay, scopedWindowFor(claude, model)].some(isSpent);
  return spent ? claude : { ...claude, sevenDay: { utilization: 100, resetsAt: null } };
}

function usageForModel(
  account: UsageAccount,
  usage: BalanceAccountUsage,
  model: PluginQuotaModelRef,
  nowMs: number,
): BalanceAccountUsage | null {
  if (usage.plugin?.windows?.length) {
    const applicable = selectPluginWindowsForModel(usage.plugin.windows, model, nowMs, {
      strictModelMatch: true,
      includeExpired: false,
      knownMultiPool: isAntigravityAccount(account),
    }).windows;
    return applicable.length > 0 ? { plugin: { windows: applicable } } : null;
  }
  if (usage.claude) return { ...usage, claude: withRejectedClaim(usage.claude, model) };
  return usage;
}

function memberResetMs(member: WeightedQuotaMemberResult): number | null {
  if (member.usableNowPercent > 0) return member.mainWindow?.resetsAtMs ?? null;
  const spent = (member.levelWindows ?? []).filter((window) => window.remainingPercent <= 0);
  if (spent.length === 0) return member.mainWindow?.resetsAtMs ?? null;
  if (spent.some((window) => window.resetsAtMs === null)) return null;
  return Math.max(...spent.map((window) => window.resetsAtMs!));
}

function coolingResetMs(member: WeightedQuotaMemberResult, cooling: number): number | null {
  if (member.usableNowPercent > 0) return cooling;
  const spentReset = memberResetMs(member);
  return spentReset === null ? null : Math.max(cooling, spentReset);
}

function coolingScopeOf(providerId: string, modelId: string): string {
  const id = providerId === 'openai' ? modelId.replace(/^chatgpt\//, '') : modelId;
  const family = claudeModelFamily(id);
  return family ? `claude:${family}` : `model:${id}`;
}

function coolingUntil(account: UsageAccount, target: ModelQuotaTarget, nowMs: number): number | null {
  const scopes = account.coolingScopes;
  if (!scopes) return null;
  const until = Math.max(scopes[''] ?? 0, scopes[coolingScopeOf(target.providerId, target.modelId)] ?? 0);
  return until > nowMs ? until : null;
}

function isWindowLive(window: UsageWindow, nowMs: number): boolean {
  return window.resetsAtMs === null || window.resetsAtMs > nowMs;
}

function codexBucketWindows(
  account: UsageAccount,
  modelId: string,
  nowMs: number,
): UsageWindow[] | null {
  const buckets = account.usage?.codex?.buckets;
  if (!buckets) return null;
  const normalizedId = modelId.replace(/^chatgpt\//, '');
  const matched = matchCodexBucketForModel(buckets, normalizedId, nowMs) as Record<string, unknown> | null;
  if (!matched) return null;
  const out: UsageWindow[] = [];
  for (const slot of ['primary', 'secondary'] as const) {
    const raw = matched[slot];
    if (!raw || typeof raw !== 'object') continue;
    const rec = raw as Record<string, unknown>;
    const usedPercent =
      typeof rec.usedPercent === 'number' && Number.isFinite(rec.usedPercent)
        ? Math.min(100, Math.max(0, rec.usedPercent))
        : null;
    if (usedPercent === null) continue;
    const rawReset = typeof rec.resetsAt === 'number' && Number.isFinite(rec.resetsAt) ? rec.resetsAt : null;
    const resetsAtMs =
      rawReset === null ? null : rawReset < 1e12 ? rawReset * 1000 : rawReset;
    if (resetsAtMs !== null && resetsAtMs <= nowMs) continue;
    const windowMinutes =
      typeof rec.windowMinutes === 'number' && Number.isFinite(rec.windowMinutes) && rec.windowMinutes > 0
        ? Math.round(rec.windowMinutes)
        : slot === 'primary'
          ? 300
          : 10_080;
    const kind: UsageWindow['kind'] = windowMinutes >= 10_080 ? 'week' : 'session';
    out.push({
      id: kind,
      kind,
      label: null,
      group: null,
      usedPercent,
      resetsAtMs,
      windowMinutes,
    });
  }
  return out.length > 0 ? out.sort((a, b) => a.windowMinutes - b.windowMinutes) : null;
}

function accountWindowsForModel(
  account: UsageAccount,
  usage: BalanceAccountUsage | null | undefined,
  model: PluginQuotaModelRef,
  nowMs: number,
): UsageWindow[] {
  if (account.family === 'plugin') {
    const rows = new Map<PluginQuotaWindow, UsageWindow>(
      account.windows.map((window) => [toPluginQuotaWindow(window), window]),
    );
    const selected = selectPluginWindowsForModel([...rows.keys()], model, nowMs, {
      strictModelMatch: true,
      includeExpired: false,
      knownMultiPool: isAntigravityAccount(account),
    });
    return selected.windows
      .map((row) => rows.get(row))
      .filter((window): window is UsageWindow => Boolean(window && isWindowLive(window, nowMs)));
  }
  if (account.family === 'codex') {
    const matched = model.id ? codexBucketWindows(account, model.id, nowMs) : null;
    if (matched) return matched;
    return account.windows.filter((window) => isWindowLive(window, nowMs));
  }
  if (account.family === 'claude') {
    const family = claudeModelFamily(model.id) ?? (model.displayName ? claudeModelFamily(model.displayName) : null);
    const claudeUsage = usage?.claude;
    const fiveHourRejected = isSpent(claudeUsage?.fiveHour);
    const sevenDayRejected = isSpent(claudeUsage?.sevenDay);
    const out: UsageWindow[] = [];
    for (const window of account.windows) {
      if (!isWindowLive(window, nowMs)) continue;
      if (window.kind === 'scoped') {
        const windowFamily =
          (window.label ? claudeModelFamily(window.label) : null) ?? claudeModelFamily(window.id);
        if (!family || windowFamily !== family) continue;
      }
      const forcedSpent =
        (window.kind === 'session' && fiveHourRejected) ||
        (window.kind === 'week' && sevenDayRejected);
      out.push(forcedSpent ? { ...window, usedPercent: 100 } : window);
    }
    return out;
  }
  return account.windows.filter((window) => isWindowLive(window, nowMs));
}

function isEligible(account: UsageAccount): boolean {
  if (account.status === 'ready' || account.status === 'limited') return true;
  return account.status === 'unavailable' && !account.pooled && account.usage !== undefined;
}

export function modelQuota(
  accounts: readonly UsageAccount[] | undefined,
  target: ModelQuotaTarget,
  nowMs: number,
): ModelQuota | null {
  const members = (accounts ?? []).filter(
    (account) =>
      account.providerId === target.providerId && isEligible(account),
  );
  if (members.length === 0) return null;
  const model = { id: target.modelId, displayName: target.displayName };
  const usageByAccountId = new Map<string, BalanceAccountUsage | null | undefined>();
  const inputs: QuotaPoolMemberInput[] = members.map((account) => {
    const usage = account.usage ? usageForModel(account, account.usage, model, nowMs) : undefined;
    usageByAccountId.set(account.id, usage);
    return {
      id: account.id,
      name: account.label ?? account.identity ?? account.brand,
      family: account.providerId,
      plan: account.capacityPlan ?? null,
      capacity: account.capacity ?? null,
      hasCreditsBackup: backupOf(account) !== null,
      ...(usage !== undefined
        ? { usage, model }
        : account.family === 'plugin'
          ? fallbackPluginSelection(account, model, nowMs)
          : {
              windows: account.windows
                .filter((window) => window.resetsAtMs === null || window.resetsAtMs > nowMs)
                .map((window) => poolWindow(window, false)),
            }),
    };
  });
  const pool = computeWeightedQuotaPool(inputs, nowMs);
  if (pool.usableNowPercent === null || pool.members.length === 0) return null;
  const rows: ModelQuotaAccount[] = [];
  for (const member of pool.members) {
    const account = members.find((candidate) => candidate.id === member.id);
    if (!account) continue;
    const cooling = coolingUntil(account, target, nowMs);
    const remaining = cooling === null ? Math.round(member.usableNowPercent) : 0;
    const backup = backupOf(account);
    rows.push({
      id: account.id,
      name: account.label ?? account.identity,
      remaining,
      resetsAtMs: cooling === null ? memberResetMs(member) : coolingResetMs(member, cooling),
      level: quotaLevel(remaining, backup !== null),
      ...(cooling !== null ? { cooling: true } : {}),
      backup,
      windows: accountWindowsForModel(account, usageByAccountId.get(account.id), model, nowMs),
    });
  }
  if (rows.length === 0) return null;
  const remaining = rows.every((row) => row.remaining <= 0) ? 0 : Math.round(pool.usableNowPercent);
  return {
    remaining,
    level: quotaLevel(remaining, pool.hasBackup),
    resetsAtMs: rows.length === 1 ? rows[0]!.resetsAtMs : null,
    weighted: rows.length > 1 && pool.hasWeightedCapacity,
    accounts: rows,
  };
}
