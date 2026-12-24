/**
 * Provider usage model for the Settings → Usage page.
 *
 * Normalizes what a runner answers on its read-only usage channels into one account shape, so
 * the page renders Claude, Codex, Grok, Kimi, GLM and OpenCode Go the same way. The reads and
 * their argument shapes mirror how one desktop reads another computer's quotas
 * (`apps/desktop/src/main/menubar/remoteSubscriptions.ts` + `collect.ts`); everything here is a
 * pure projection of another machine's response, so malformed fields drop that one reading
 * instead of throwing.
 */
import type { ProviderView } from '@cindy/model-providers';
import { isRecord } from './record';
import { isOpenAiSubscriptionProvider } from '@cindy/model-providers/provider-identity';
import { matchCodexBucketForModel } from '@cindy/maker-shared/codex-usage-buckets';
import {
  effectivePluginWindowMinutes,
  orderPluginUsageCardWindows,
  parsePluginQuotaWindowLabel,
  pluginQuotaWindowKind,
  type PluginQuotaWindow,
} from '@cindy/maker-shared/plugin-engine-quota';
import { isAntigravityEngine, normalizeAntigravityProviderName } from '@cindy/maker-shared/branding';
import type { MobileUsageWidgetProviderBalance } from '@cindy/maker-shared/device-link-contract';
import type { BalanceAccountUsage } from '@cindy/maker-shared/mixed-balance';
import { quotaLevelFromRemaining } from '@cindy/maker-shared/quota-level';
import {
  capacityPlanLabel,
  sanitizeSubscriptionCapacityEstimates,
  type SubscriptionCapacityEstimate,
} from '@cindy/maker-shared/subscription-capacity';
import { isXaiWeeklyUsageCurrent } from '@cindy/maker-shared/subscription-usage';
import type { XaiSubscriptionUsageSnapshot } from '@cindy/maker-shared/subscription-usage';

/** `plugin`: an engine a plugin adds (Antigravity and the like), named by the engine itself. */
export type UsageFamily = 'claude' | 'codex' | 'grok' | 'kimi' | 'zhipu' | 'opencode-go' | 'plugin';

/** Display order of provider groups; also the tie-breaker between families. */
export const USAGE_FAMILY_ORDER: readonly UsageFamily[] = [
  'claude',
  'codex',
  'grok',
  'kimi',
  'zhipu',
  'opencode-go',
  'plugin',
];

export type UsageWindowKind = 'session' | 'week' | 'month' | 'scoped';

export interface UsageWindow {
  /** Stable within one account, so a row keeps its place across refreshes. */
  id: string;
  kind: UsageWindowKind;
  /** Model name for a per-model window; `'code'` for a coding-only monthly allowance. */
  label: string | null;
  /** 0–100. */
  usedPercent: number;
  resetsAtMs: number | null;
  /** 0 when the provider does not state the window length. */
  windowMinutes: number;
  /** Models this window limits, when a plugin engine reports several ("Gemini Models"). */
  group?: string | null;
  rawLabel?: string;
  models?: readonly string[];
}

export type UsageAccountStatus = 'ready' | 'limited' | 'signed-out' | 'unavailable';

export interface UsageDeviceRef {
  id: string;
  name: string;
}

export interface UsageAccount {
  /** Unique per (device, provider, account); the merged card keeps its freshest reading's id. */
  id: string;
  family: UsageFamily;
  providerId: string;
  /** Product name: Claude, Codex, Grok, or the provider's own name. */
  brand: string;
  harnessBrand?: 'antigravity';
  /** Name the owner gave this account or connection. */
  label: string | null;
  /** Account email or handle when the provider exposes one. */
  identity: string | null;
  plan: string | null;
  status: UsageAccountStatus;
  windows: UsageWindow[];
  capacity?: SubscriptionCapacityEstimate[];
  capacityPlan?: string;
  /** Codex extra credits; null when the account reports none. */
  credits: number | null;
  creditsUnlimited: boolean;
  /** xAI prepaid balance in USD. */
  prepaidUsd: number | null;
  updatedAtMs: number | null;
  usageRefreshTimedOut?: boolean;
  /** Tasks drawing on this account right now, summed over the computers it is signed in on. */
  running: number;
  pooled: boolean;
  /** Identity keys used only to recognize one account read on two computers; never shown. */
  accountKeys: string[];
  devices: UsageDeviceRef[];
  /** Set when every computer holding this account is unreachable: the reading is from this time. */
  lastSeenAtMs?: number | null;
  usage?: BalanceAccountUsage;
  coolingScopes?: Record<string, number>;
}

export type UsageReader = 'claude' | 'codex' | 'xai' | 'kimi' | 'opencode-go' | 'zhipu';

const FIVE_HOUR_MINUTES = 300;
const WEEK_MINUTES = 10_080;
/** Calendar months vary; this only places the pace mark and ranks windows by length. */
const MONTH_MINUTES = 43_200;

type Rec = Record<string, unknown>;

function finite(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function clampPercent(value: number): number {
  return Math.min(100, Math.max(0, value));
}

/** A window whose reset already passed has unknown usage until the next read: `undefined`. */
function liveResetMs(resetsAtSeconds: unknown, nowMs: number): number | null | undefined {
  const seconds = finite(resetsAtSeconds);
  if (seconds === null || seconds <= 0) return null;
  const ms = seconds * 1000;
  return ms <= nowMs ? undefined : ms;
}

function hasUsageAgentsFlag(provider: ProviderView, flag: string): boolean {
  const agents = (provider as unknown as Rec)[flag];
  return (
    Array.isArray(agents) &&
    agents.length > 0 &&
    agents.every((value) => value === 'claude-code' || value === 'codex' || value === 'pi')
  );
}

/** Whether the runner keeps this provider's accounts in a subscription account pool. */
export function isPooledUsageProvider(provider: ProviderView): boolean {
  return (
    provider.id === 'anthropic' ||
    provider.id === 'openai' ||
    Boolean(provider.subscriptionPool) ||
    Boolean(provider.subscriptionAccountPool)
  );
}

/**
 * Which single-account usage channel describes a connection, or null when its remaining quota
 * cannot be read. The remote provider list strips routing, so Kimi / OpenCode Go / GLM are
 * recognized by the flags the runner sets for exactly this purpose.
 */
export function usageReaderFor(provider: ProviderView): UsageReader | null {
  if (!provider.connected || provider.suspended || provider.removed) return null;
  if (hasUsageAgentsFlag(provider, 'kimiCodingUsageAgents')) return 'kimi';
  if (hasUsageAgentsFlag(provider, 'opencodeGoUsageAgents')) return 'opencode-go';
  const subscription =
    !provider.openAiAccount?.reconnectRequired &&
    provider.auth?.method === 'oauth' &&
    (!provider.access || provider.access.kind === 'subscription');
  if (subscription) {
    if (isOpenAiSubscriptionProvider(provider)) return 'codex';
    if (provider.auth.native === 'claude' || provider.subscriptionPool === 'anthropic') {
      return 'claude';
    }
    if (provider.auth.native === 'xai') return 'xai';
    if (provider.source === 'builtin' && provider.id === 'anthropic') return 'claude';
    if (provider.source === 'builtin' && provider.id === 'xai') return 'xai';
  }
  if ((provider as unknown as Rec).zhipuCodingPlanUsage === true) return 'zhipu';
  return null;
}

/** Providers on a runner whose quota the page reads. */
export function usageProvidersOf(providers: readonly unknown[]): ProviderView[] {
  const out: ProviderView[] = [];
  for (const raw of providers) {
    if (!isRecord(raw) || typeof raw.id !== 'string' || !raw.id) continue;
    const provider = raw as unknown as ProviderView;
    if (!provider.connected || provider.suspended || provider.removed) continue;
    if (provider.subscriptionPoolAlias) continue;
    if (isPooledUsageProvider(provider) || usageReaderFor(provider)) out.push(provider);
  }
  return out;
}

function accountIdentity(provider: ProviderView): string | null {
  return text(provider.openAiAccount?.identity) ?? text(provider.subscriptionAccount?.identity);
}

function identityKeys(family: string, provider: ProviderView, ids: [string, unknown][]): string[] {
  const keys: string[] = [];
  for (const [kind, value] of ids) {
    const id = text(value);
    if (id) keys.push(`${family}:${kind}:${id}`);
  }
  const identity = accountIdentity(provider);
  if (identity) keys.push(`${family}:identity:${identity.toLowerCase()}`);
  if (family === 'codex') {
    const verified = text(provider.openAiAccount?.accountKey);
    if (verified) keys.push(`codex:verified:${verified}`);
  }
  return keys;
}

const GENERATED_NAME_RE =
  /^(?:openai|anthropic|claude|xai|grok)(?:\s*·\s*\S+)?(?:\s*\((?:[2-9]|[1-9]\d+)\))?$/i;

/** The name the owner chose for a subscription connection; generated names say nothing new. */
function customProviderName(provider: ProviderView): string | null {
  const name = text(provider.name);
  if (!name) return null;
  if (provider.customName === true && provider.id !== 'xd') return name;
  if (provider.source !== 'user' || name === provider.id) return null;
  return GENERATED_NAME_RE.test(name) ? null : name;
}

function formatClaudePlan(type: unknown, tier: unknown, displayName: unknown): string | null {
  const display = text(displayName);
  const plan = text(type);
  const genericMax = display?.toLowerCase() === 'max' && plan?.toLowerCase() === 'max';
  if (display && !genericMax) return display;
  if (!plan) return null;
  if (plan.toLowerCase() === 'max') {
    if (tier === 'max_5x') return 'Max 5×';
    if (tier === 'max_20x') return 'Max 20×';
  }
  if (display) return display;
  return `${plan.charAt(0).toUpperCase()}${plan.slice(1)}`;
}

const CODEX_PLANS: Record<string, string> = {
  free: 'Free',
  go: 'Go',
  plus: 'Plus',
  pro: 'Pro',
  prolite: 'Pro Lite',
  team: 'Team',
  business: 'Business',
  enterprise: 'Enterprise',
  edu: 'Edu',
};

function formatCodexPlan(planType: unknown): string | null {
  const plan = text(planType);
  if (!plan || plan.toLowerCase() === 'unknown') return null;
  return (
    CODEX_PLANS[plan.toLowerCase()] ??
    plan.replace(/[_-]+/g, ' ').replace(/\b\w/g, (char) => char.toUpperCase())
  );
}

type AccountCore = Omit<UsageAccount, 'id' | 'devices' | 'running' | 'pooled' | 'status'>;

function withStatus(core: AccountCore): AccountCore & { status: UsageAccountStatus } {
  return { ...core, status: core.windows.length > 0 ? 'ready' : 'unavailable' };
}

export function claudeUsage(provider: ProviderView, snapshot: unknown, nowMs: number): AccountCore {
  const snap = isRecord(snapshot) ? snapshot : null;
  const windows: UsageWindow[] = [];
  const add = (
    id: string,
    kind: UsageWindowKind,
    minutes: number,
    raw: unknown,
    label: string | null = null,
  ) => {
    if (!isRecord(raw)) return;
    const used = finite(raw.utilization);
    if (used === null) return;
    const resetsAtMs = liveResetMs(raw.resetsAt, nowMs);
    if (resetsAtMs === undefined) return;
    windows.push({ id, kind, label, usedPercent: clampPercent(used), resetsAtMs, windowMinutes: minutes });
  };
  add('session', 'session', FIVE_HOUR_MINUTES, snap?.fiveHour);
  add('week', 'week', WEEK_MINUTES, snap?.sevenDay);
  for (const scoped of Array.isArray(snap?.scoped) ? snap.scoped : []) {
    if (!isRecord(scoped)) continue;
    const name = text(scoped.modelDisplayName);
    if (!name) continue;
    add(`scoped:${text(scoped.modelId) ?? name}`, 'scoped', WEEK_MINUTES, scoped, name);
  }
  const custom = customProviderName(provider);
  const capacityPlan = capacityPlanLabel('claude', {
    planTier: snap?.planTier,
    planDisplayName: snap?.planDisplayName,
    plan: snap?.subscriptionType,
  });
  return {
    family: 'claude',
    providerId: provider.id,
    brand: 'Claude',
    label: custom,
    identity: provider.id === 'anthropic' ? null : accountIdentity(provider),
    plan: formatClaudePlan(snap?.subscriptionType, snap?.planTier, snap?.planDisplayName),
    ...(capacityPlan ? { capacityPlan } : {}),
    windows,
    credits: null,
    creditsUnlimited: false,
    prepaidUsd: null,
    updatedAtMs: finite(snap?.updatedAt),
    accountKeys: identityKeys('claude', provider, [['fp', snap?.accountFingerprint]]),
    ...(snap ? { usage: { claude: snap as NonNullable<BalanceAccountUsage['claude']> } } : {}),
  };
}

function codexWindow(id: string, raw: unknown, nowMs: number): UsageWindow | null {
  if (!isRecord(raw)) return null;
  const used = finite(raw.usedPercent);
  if (used === null) return null;
  const resetsAtMs = liveResetMs(raw.resetsAt, nowMs);
  if (resetsAtMs === undefined) return null;
  const stated = finite(raw.windowMinutes) ?? finite(raw.windowDurationMins);
  const minutes = stated !== null && stated > 0 ? stated : WEEK_MINUTES;
  const kind: UsageWindowKind = minutes >= WEEK_MINUTES ? 'week' : 'session';
  return { id, kind, label: null, usedPercent: clampPercent(used), resetsAtMs, windowMinutes: minutes };
}

function withStatedMinutes(window: unknown): unknown {
  if (!isRecord(window) || finite(window.windowMinutes) !== null) return window;
  const stated = finite(window.windowDurationMins);
  return stated === null ? window : { ...window, windowMinutes: stated };
}

function codexPoolBucket(bucket: unknown): unknown {
  if (!isRecord(bucket)) return bucket;
  return { ...bucket, primary: withStatedMinutes(bucket.primary), secondary: withStatedMinutes(bucket.secondary) };
}

export function codexUsage(provider: ProviderView, payload: unknown, nowMs: number): AccountCore {
  const full = isRecord(payload) ? payload : null;
  const appBuckets =
    isRecord(full?.appServerBuckets) && Object.keys(full.appServerBuckets).length > 0
      ? (full.appServerBuckets as Record<string, Rec>)
      : full && (full.primary || full.secondary) && full.source !== 'openai-web'
        ? { [text(full.limitId) ?? 'codex']: full }
        : null;
  // Only the account's generic bucket describes the account; model promotions never stand in.
  const matched = matchCodexBucketForModel(appBuckets as never, undefined, nowMs) as Rec | null;
  const bucket = matched ?? (isRecord(full?.webSnapshot) ? full.webSnapshot : null);
  const buckets: Record<string, unknown> = Object.fromEntries([
    ...Object.entries(appBuckets ?? {}).map(([key, value]) => [key, codexPoolBucket(value)] as const),
    ...(!matched && bucket ? [['codex', codexPoolBucket(bucket)] as const] : []),
  ]);
  const windows = [codexWindow('primary', bucket?.primary, nowMs), codexWindow('secondary', bucket?.secondary, nowMs)]
    .filter((window): window is UsageWindow => window !== null)
    .sort((a, b) => a.windowMinutes - b.windowMinutes)
    .map((window) => ({ ...window, id: window.kind }));
  const credits = isRecord(bucket?.credits) ? bucket.credits : isRecord(full?.credits) ? full.credits : null;
  const balance = credits?.balance != null ? Number(credits.balance) : NaN;
  const creditAmount =
    !credits || credits.unlimited === true
      ? null
      : credits.hasCredits !== true
        ? 0
        : Number.isFinite(balance)
          ? balance
          : null;
  return {
    family: 'codex',
    providerId: provider.id,
    brand: 'Codex',
    label: customProviderName(provider),
    identity: accountIdentity(provider),
    plan: formatCodexPlan(bucket?.planType ?? full?.planType),
    windows,
    credits: creditAmount,
    creditsUnlimited: credits?.unlimited === true,
    prepaidUsd: null,
    updatedAtMs: finite(bucket?.updatedAt) ?? finite(full?.updatedAt),
    accountKeys: identityKeys('codex', provider, [['id', full?.accountId]]),
    ...(Object.keys(buckets).length > 0
      ? { usage: { codex: { buckets: buckets as NonNullable<BalanceAccountUsage['codex']>['buckets'] } } }
      : {}),
  };
}

export function xaiUsage(provider: ProviderView, snapshot: unknown, nowMs: number): AccountCore {
  const snap = isRecord(snapshot) ? snapshot : null;
  const current =
    snap && isXaiWeeklyUsageCurrent(snap as unknown as XaiSubscriptionUsageSnapshot, nowMs) ? snap : null;
  const windows: UsageWindow[] = [];
  const used = finite(current?.creditUsagePercent);
  if (used !== null) {
    const resetsAtMs = liveResetMs(current?.resetsAt, nowMs);
    if (resetsAtMs !== undefined) {
      windows.push({
        id: 'week',
        kind: 'week',
        label: null,
        usedPercent: clampPercent(used),
        resetsAtMs,
        windowMinutes: WEEK_MINUTES,
      });
    }
  }
  return {
    family: 'grok',
    providerId: provider.id,
    brand: 'Grok',
    label: customProviderName(provider),
    identity: provider.id === 'xai' ? null : accountIdentity(provider),
    plan: text(snap?.planLabel),
    windows,
    credits: null,
    creditsUnlimited: false,
    prepaidUsd: finite(snap?.prepaidBalance),
    updatedAtMs: finite(snap?.updatedAt),
    accountKeys: identityKeys('xai', provider, [['fp', snap?.accountFingerprint]]),
  };
}

/** The `{status:'ready', stale:false, snapshot:{kind}}` envelope shared by API-plan readers. */
function readySnapshot(result: unknown, kind: string): Rec | null {
  if (!isRecord(result) || result.status !== 'ready' || result.stale !== false) return null;
  const snapshot = result.snapshot;
  return isRecord(snapshot) && snapshot.kind === kind ? snapshot : null;
}

interface PlanWindowSpec {
  kind: UsageWindowKind;
  minutes: number;
  label?: string;
}

function planWindows(
  snapshot: Rec | null,
  specs: Readonly<Record<string, PlanWindowSpec>>,
  nowMs: number,
): UsageWindow[] {
  const windows: UsageWindow[] = [];
  for (const raw of Array.isArray(snapshot?.windows) ? snapshot.windows : []) {
    if (!isRecord(raw) || typeof raw.id !== 'string') continue;
    const spec = specs[raw.id];
    const used = finite(raw.usedPercent);
    if (!spec || used === null) continue;
    const resetsAt = finite(raw.resetsAt);
    if (resetsAt !== null && resetsAt <= nowMs) continue;
    windows.push({
      id: raw.id,
      kind: spec.kind,
      label: spec.label ?? null,
      usedPercent: clampPercent(used),
      resetsAtMs: resetsAt,
      windowMinutes: spec.minutes,
    });
  }
  return windows;
}

function planAccount(
  family: UsageFamily,
  provider: ProviderView,
  fallbackBrand: string,
  windows: UsageWindow[],
  plan: string | null,
  fetchedAt: unknown,
): AccountCore {
  return {
    family,
    providerId: provider.id,
    brand: text(provider.name) ?? fallbackBrand,
    label: null,
    identity: null,
    plan,
    windows,
    credits: null,
    creditsUnlimited: false,
    prepaidUsd: null,
    updatedAtMs: windows.length > 0 ? finite(fetchedAt) : null,
    accountKeys: [],
  };
}

export function kimiUsage(provider: ProviderView, result: unknown, nowMs: number): AccountCore {
  const snapshot = readySnapshot(result, 'kimi-coding-quota');
  const windows = planWindows(
    snapshot,
    {
      limit_5h: { kind: 'session', minutes: FIVE_HOUR_MINUTES },
      limit_7d: { kind: 'week', minutes: WEEK_MINUTES },
      limit_month_total: { kind: 'month', minutes: MONTH_MINUTES },
      limit_month_code: { kind: 'month', minutes: MONTH_MINUTES, label: 'code' },
    },
    nowMs,
  );
  return planAccount('kimi', provider, 'Kimi Code', windows, null, snapshot?.fetchedAt);
}

export function opencodeGoUsage(provider: ProviderView, result: unknown, nowMs: number): AccountCore {
  const snapshot = readySnapshot(result, 'opencode-go-quota');
  const windows = planWindows(
    snapshot,
    {
      rolling: { kind: 'session', minutes: FIVE_HOUR_MINUTES },
      weekly: { kind: 'week', minutes: WEEK_MINUTES },
      monthly: { kind: 'month', minutes: MONTH_MINUTES },
    },
    nowMs,
  );
  return planAccount('opencode-go', provider, 'OpenCode Go', windows, null, snapshot?.fetchedAt);
}

export function zhipuUsage(provider: ProviderView, result: unknown, nowMs: number): AccountCore {
  const snapshot = readySnapshot(result, 'zhipu-coding-plan-quota');
  const usable = snapshot && snapshot.noPlan !== true ? snapshot : null;
  const windows: UsageWindow[] = [];
  const add = (id: string, kind: UsageWindowKind, minutes: number, raw: unknown) => {
    if (!isRecord(raw)) return;
    const used = finite(raw.usedPercent);
    const resetsAt = finite(raw.resetsAt);
    if (used === null || (resetsAt !== null && resetsAt <= nowMs)) return;
    windows.push({ id, kind, label: null, usedPercent: clampPercent(used), resetsAtMs: resetsAt, windowMinutes: minutes });
  };
  add('session', 'session', FIVE_HOUR_MINUTES, usable?.fiveHour);
  add('week', 'week', WEEK_MINUTES, usable?.weekly);
  return planAccount(
    'zhipu',
    provider,
    'GLM Coding Plan',
    windows,
    text(usable?.level)?.toUpperCase() ?? null,
    usable?.fetchedAt,
  );
}

function coolingScopesOf(raw: unknown): { coolingScopes?: Record<string, number> } {
  if (!isRecord(raw)) return {};
  const scopes = Object.fromEntries(
    Object.entries(raw).filter((entry): entry is [string, number] => finite(entry[1]) !== null),
  );
  return Object.keys(scopes).length > 0 ? { coolingScopes: scopes } : {};
}

/** Validates the pool envelope; a mismatched or malformed answer reads as "no pool here". */
function parsePoolAccounts(pool: unknown, providerId: string): Rec[] | null {
  if (!isRecord(pool) || pool.providerId !== providerId || pool.configured !== true) return null;
  if (!Array.isArray(pool.accounts)) return null;
  const accounts: Rec[] = [];
  for (const account of pool.accounts) {
    if (
      !isRecord(account) ||
      typeof account.id !== 'string' ||
      !account.id ||
      typeof account.paused !== 'boolean' ||
      typeof account.running !== 'number' ||
      !['ready', 'limited', 'signed-out', 'unavailable'].includes(String(account.status))
    ) {
      return null;
    }
    accounts.push(account);
  }
  return accounts;
}

/**
 * One usage account per pool member the owner has not paused. Null when the runner keeps no
 * pool for this provider, so the caller falls back to the single-account channel.
 */
export function poolUsage(
  provider: ProviderView,
  pool: unknown,
  nowMs: number,
): Array<Omit<UsageAccount, 'id' | 'devices'> & { accountId: string }> | null {
  const accounts = parsePoolAccounts(pool, provider.id);
  if (!accounts) return null;
  const kind =
    text((pool as Rec).kind) ?? provider.subscriptionAccountPool ?? provider.subscriptionPool ?? provider.id;
  const providerName = customProviderName(provider);
  const active = accounts.filter(
    (account) =>
      !account.paused &&
      // The built-in slot nobody signed in to is a placeholder, not an account.
      !(account.id === 'default' && account.status === 'signed-out' && account.running === 0 && !text(account.identity)),
  );
  // Account identity comes from the pool member, never from the provider-level login.
  const view = { ...provider, customName: undefined, openAiAccount: undefined, subscriptionAccount: undefined };
  return active.map((account) => {
    const status = account.status as UsageAccountStatus;
    const signedIn = status === 'ready' || status === 'limited';
    const usage = signedIn && isRecord(account.usage) ? account.usage : null;
    const codex = isRecord(usage?.codex) ? usage.codex : null;
    const core =
      kind === 'openai'
        ? codexUsage(
            view,
            codex
              ? { planType: codex.planType, appServerBuckets: codex.buckets, credits: codex.credits }
              : null,
            nowMs,
          )
        : claudeUsage(view, usage?.claude ?? null, nowMs);
    const identity = text(account.identity);
    const verified = text(account.accountKey);
    const label = text(account.label) ?? (active.length === 1 ? providerName : null);
    const plan =
      (core.family === 'claude'
        ? formatClaudePlan(account.plan, account.planTier, account.planDisplayName)
        : formatCodexPlan(account.planType ?? account.plan)) ?? core.plan;
    const capacity = signedIn ? sanitizeSubscriptionCapacityEstimates(account.capacity) : undefined;
    const capacityPlan = capacityPlanLabel(core.family, account);
    return {
      ...core,
      accountId: account.id as string,
      label,
      identity,
      plan,
      ...(capacity ? { capacity } : {}),
      ...(capacityPlan ? { capacityPlan } : {}),
      status,
      running: Math.max(0, Math.floor(account.running as number)),
      pooled: true,
      ...coolingScopesOf(account.coolingScopes),
      accountKeys: [
        ...core.accountKeys,
        ...(verified ? [`${core.family}:verified:${verified}`] : []),
        ...(identity ? [`${core.family}:identity:${identity.toLowerCase()}`] : []),
      ],
    };
  });
}

// ─── Plugin engines (Antigravity and the like) ──────────────────────────────

/** What a runner says about one of its plugin engines, as far as quotas go. */
export interface UsagePluginEngine {
  key: string;
  /** The engine an account was taken out of into its own provider; the engine itself otherwise. */
  baseKey: string;
  providerId: string;
  name: string;
  /** Keeps its logins in an account pool like Claude's (possibly just the original one). */
  pooled: boolean;
  harnessBrand?: 'antigravity';
}

/**
 * Engines whose quota the page reads: on, available and reporting usage. An account taken out
 * into its own provider is listed only under that provider, so those providers are read too.
 */
export function usagePluginEnginesOf(raw: unknown): UsagePluginEngine[] {
  if (!Array.isArray(raw)) return [];
  const out: UsagePluginEngine[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const key = text(item.key);
    const providerId = text(item.providerId);
    const name = text(item.name);
    if (!key || !providerId || !name) continue;
    if (item.reportsUsage !== true || item.suspended === true) continue;
    if (isRecord(item.availability) && item.availability.state === 'unavailable') continue;
    // No sign-in methods only means no logins can be added; the pool still describes the original.
    const pooled = isRecord(item.accounts);
    const detachedFrom = text(item.accountProviderOf);
    // A taken-out provider only ever holds pool accounts; its engine-level reading is the base's.
    if ((detachedFrom || key.includes('~')) && !pooled) continue;
    const antigravity = isAntigravityEngine({
      ghostId: text(item.ghostId),
      providerId,
      name,
      harnessBrand: item.harnessBrand,
    });
    out.push({
      key,
      baseKey: detachedFrom ?? key.split('~')[0]!,
      providerId,
      name,
      pooled,
      ...(antigravity ? { harnessBrand: 'antigravity' as const } : {}),
    });
  }
  return out;
}

function pluginQuotaRows(raw: unknown): PluginQuotaWindow[] {
  const rows: PluginQuotaWindow[] = [];
  for (const row of isRecord(raw) && Array.isArray(raw.windows) ? raw.windows : []) {
    if (!isRecord(row)) continue;
    const label = text(row.label);
    const remaining = finite(row.remainingPercent);
    if (!label || remaining === null) continue;
    const resetsAt = finite(row.resetsAt);
    const minutes = finite(row.windowMinutes);
    const models = Array.isArray(row.models)
      ? row.models.filter((model): model is string => typeof model === 'string')
      : null;
    rows.push({
      label,
      remainingPercent: remaining,
      ...(resetsAt !== null ? { resetsAt } : {}),
      ...(minutes !== null && minutes > 0 ? { windowMinutes: minutes } : {}),
      ...(models ? { models } : {}),
    });
  }
  return rows;
}

/** Projects a plugin's usage snapshot into windows, each group ordered shortest first. */
function pluginWindows(rows: readonly PluginQuotaWindow[], nowMs: number): UsageWindow[] {
  const live = rows.filter((row) => row.resetsAt === undefined || row.resetsAt > nowMs);
  const seen = new Set<string>();
  return orderPluginUsageCardWindows(live).map((row) => {
    const parsed = parsePluginQuotaWindowLabel(row.label);
    let id = row.label;
    for (let n = 2; seen.has(id); n += 1) id = `${row.label}#${n}`;
    seen.add(id);
    const minutes = effectivePluginWindowMinutes(row) ?? 0;
    const classified = pluginQuotaWindowKind(row);
    const kind: UsageWindowKind =
      classified !== 'other' ? classified : minutes >= 28 * 24 * 60 && minutes <= 31 * 24 * 60 ? 'month' : 'scoped';
    return {
      id,
      kind,
      // A known length is formatted by the page; only an unrecognised period keeps its own words.
      label: kind === 'scoped' && minutes <= 0 ? (parsed.periodText ?? row.label) : null,
      usedPercent: clampPercent(100 - row.remainingPercent),
      resetsAtMs: row.resetsAt ?? null,
      windowMinutes: minutes,
      group: parsed.groupName,
      rawLabel: row.label,
      ...(row.models ? { models: row.models } : {}),
    };
  });
}

function pluginCore(engine: UsagePluginEngine, usage: unknown, nowMs: number): AccountCore {
  const rows = pluginQuotaRows(usage);
  const windows = pluginWindows(rows, nowMs);
  return {
    family: 'plugin',
    providerId: engine.providerId,
    // The product, like Claude and Codex cards; the provider is named after the models it serves.
    brand: engine.harnessBrand ? normalizeAntigravityProviderName(engine.name) : engine.name,
    ...(engine.harnessBrand ? { harnessBrand: engine.harnessBrand } : {}),
    label: null,
    identity: null,
    plan: null,
    windows,
    credits: null,
    creditsUnlimited: false,
    prepaidUsd: null,
    updatedAtMs: windows.length > 0 && isRecord(usage) ? finite(usage.updatedAt) : null,
    accountKeys: [],
    ...(rows.length > 0 ? { usage: { plugin: { windows: rows } } } : {}),
  };
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Engine instance segment of an account key; colon-free so `keyKind` keeps it whole. */
function pluginKeyScope(engine: UsagePluginEngine): string {
  return engine.baseKey.replace(/:/g, '/');
}

/** Antigravity plans are all Google's ("Google AI Ultra"); the card already says whose. */
function pluginPlan(engine: UsagePluginEngine, raw: unknown): string | null {
  const plan = text(raw);
  if (!plan || !engine.harnessBrand) return plan;
  return plan.replace(/^google\s+/i, '') || plan;
}

/** An engine without accounts of its own: one card from `maker:get-plugin-engine-usage`. */
export function pluginUsage(engine: UsagePluginEngine, usage: unknown, nowMs: number): AccountCore {
  return pluginCore(engine, usage, nowMs);
}

/**
 * One card per pool member the owner has not paused, like `poolUsage`. The same login on two
 * computers is one account; accounts of different plugins never are.
 */
export function pluginPoolUsage(
  engine: UsagePluginEngine,
  pool: unknown,
  nowMs: number,
): Array<Omit<UsageAccount, 'id' | 'devices'> & { accountId: string }> | null {
  const accounts = parsePoolAccounts(pool, engine.providerId);
  if (!accounts) return null;
  const active = accounts.filter(
    (account) =>
      !account.paused &&
      !(account.id === 'default' && account.status === 'signed-out' && account.running === 0 && !text(account.identity)),
  );
  return active.map((account) => {
    const status = account.status as UsageAccountStatus;
    const signedIn = status === 'ready' || status === 'limited';
    const usage = signedIn && isRecord(account.usage) ? account.usage.plugin : null;
    const usageRefreshTimedOut =
      status !== 'signed-out' && !account.authIssue && account.usageRefreshTimedOut === true;
    const identity = text(account.identity);
    const verified = text(account.accountKey);
    const scope = pluginKeyScope(engine);
    const capacity = signedIn ? sanitizeSubscriptionCapacityEstimates(account.capacity) : undefined;
    const capacityPlan = capacityPlanLabel(engine.providerId, account);
    return {
      ...pluginCore(engine, usage, nowMs),
      ...(usageRefreshTimedOut ? { usageRefreshTimedOut: true } : {}),
      accountId: account.id as string,
      label: text(account.label),
      identity,
      plan: pluginPlan(engine, account.plan),
      ...(capacity ? { capacity } : {}),
      ...(capacityPlan ? { capacityPlan } : {}),
      status,
      running: Math.max(0, Math.floor(account.running as number)),
      pooled: true,
      ...coolingScopesOf(account.coolingScopes),
      // The runner's login fingerprint decides; the shown identity can be a mere display name.
      accountKeys: [
        // Already scoped to the plugin by the runner, so the same login matches across installs.
        ...(verified ? [`plugin-verified:${verified}`] : []),
        // A plugin may show a name ("Work") instead of an address; only an address identifies a login.
        ...(identity && EMAIL_RE.test(identity) ? [`plugin-identity:${scope}:${identity.toLowerCase()}`] : []),
      ],
    };
  });
}

/** Completes a single-account reading into a card for one device. */
export function singleUsage(core: AccountCore, device: UsageDeviceRef): UsageAccount {
  return {
    ...withStatus(core),
    id: `${device.id}:${core.providerId}`,
    running: 0,
    pooled: false,
    devices: [device],
  };
}

/** A reset this close (and usage this close) means two readings describe the same window. */
const SAME_RESET_TOLERANCE_MS = 2 * 60_000;
const SAME_USAGE_TOLERANCE = 3;

function keyKind(key: string): string {
  return key.split(':', 2).join(':');
}

function sameWindows(a: UsageAccount, b: UsageAccount): boolean {
  const limits = (account: UsageAccount) => account.windows.filter((window) => window.kind !== 'scoped');
  const left = limits(a);
  const right = limits(b);
  if (left.length === 0 || left.length !== right.length) return false;
  return left.every((window) =>
    right.some(
      (other) =>
        other.kind === window.kind &&
        window.resetsAtMs !== null &&
        other.resetsAtMs !== null &&
        Math.abs(other.resetsAtMs - window.resetsAtMs) <= SAME_RESET_TOLERANCE_MS &&
        Math.abs(other.usedPercent - window.usedPercent) <= SAME_USAGE_TOLERANCE,
    ),
  );
}

/**
 * Whether two readings are one account. The same kind of key with different values rules it
 * out (two people can share a ChatGPT workspace id, never an email); otherwise a shared key
 * decides it; with nothing to compare, identical reset times do, since the service sets a
 * window's reset per account.
 */
export function sameUsageAccount(a: UsageAccount, b: UsageAccount): boolean {
  if (a.family !== b.family) return false;
  if (a.family === 'plugin') {
    // The runner's login fingerprint settles it whatever the shown names say.
    const left = a.accountKeys.filter((key) => key.startsWith('plugin-verified:'));
    const right = b.accountKeys.filter((key) => key.startsWith('plugin-verified:'));
    if (left.length > 0 && right.length > 0) return left.some((key) => right.includes(key));
    // Two engines are different products even when their windows look alike.
    if (pluginEngineOf(a.providerId) !== pluginEngineOf(b.providerId)) return false;
    // One computer's pool lists distinct logins, even under one shown name.
    if (a.pooled && b.pooled && a.devices.some((device) => b.devices.some((other) => other.id === device.id))) {
      return false;
    }
  }
  const valuesByKind = new Map<string, Set<string>>();
  for (const key of b.accountKeys) {
    const kind = keyKind(key);
    valuesByKind.set(kind, (valuesByKind.get(kind) ?? new Set()).add(key));
  }
  if (a.accountKeys.some((key) => valuesByKind.has(keyKind(key)) && !valuesByKind.get(keyKind(key))!.has(key))) {
    return false;
  }
  // One email can belong to several ChatGPT workspaces: pooled Codex entries merge only on a
  // workspace-level key.
  if (
    a.family === 'codex' &&
    (a.pooled || b.pooled) &&
    !a.accountKeys.some(
      (key) => (key.startsWith('codex:id:') || key.startsWith('codex:verified:')) && b.accountKeys.includes(key),
    )
  ) {
    return false;
  }
  if (a.accountKeys.some((key) => b.accountKeys.includes(key))) return true;
  // A plugin's windows can reset on one calendar for every customer: they identify nobody.
  if (a.family === 'plugin') return false;
  // Pool entries are known distinct accounts; similar windows alone cannot identify them.
  if (a.pooled || b.pooled) return false;
  // Two connections on one computer are listed separately by that computer: calendar-aligned
  // resets can make different accounts look alike, so windows only match across computers.
  if (a.devices.some((device) => b.devices.some((other) => other.id === device.id))) return false;
  return sameWindows(a, b);
}

/** `acp-plugin:<instance>:<engine>`, without the suffix of a provider an account was taken out into. */
function pluginEngineOf(providerId: string): string {
  return providerId.replace(/~[^:]*$/, '');
}

function mergeCapacity(
  fresh: SubscriptionCapacityEstimate[] | undefined,
  other: SubscriptionCapacityEstimate[] | undefined,
): { capacity?: SubscriptionCapacityEstimate[] } {
  if (!other?.length) return fresh ? { capacity: fresh } : {};
  const merged = [...(fresh ?? [])];
  for (const estimate of other) {
    const index = merged.findIndex(
      (entry) => entry.poolKey === estimate.poolKey && entry.windowMinutes === estimate.windowMinutes,
    );
    if (index < 0) merged.push(estimate);
    else if (merged[index]!.status !== 'ready' && estimate.status === 'ready') merged[index] = estimate;
  }
  return { capacity: merged };
}

function hasReading(account: UsageAccount): boolean {
  return account.windows.length > 0 || account.credits !== null || account.prepaidUsd !== null;
}

/**
 * One card per account: the same subscription signed in on several computers keeps its
 * freshest reading and lists every computer. Readings without numbers never replace one that
 * has them.
 */
export function mergeUsageAccounts(accounts: readonly UsageAccount[]): UsageAccount[] {
  const ordered = [...accounts].sort(
    (a, b) =>
      Number(hasReading(b)) - Number(hasReading(a)) ||
      Number(b.lastSeenAtMs == null) - Number(a.lastSeenAtMs == null) ||
      (b.updatedAtMs ?? 0) - (a.updatedAtMs ?? 0) ||
      (hasReading(a)
        ? Number(!b.usageRefreshTimedOut) - Number(!a.usageRefreshTimedOut)
        : Number(Boolean(b.usageRefreshTimedOut)) - Number(Boolean(a.usageRefreshTimedOut))),
  );
  const kept: UsageAccount[] = [];
  for (const account of ordered) {
    const index = kept.findIndex((other) => sameUsageAccount(account, other));
    if (index < 0) {
      kept.push({ ...account, devices: [...account.devices] });
      continue;
    }
    const target = kept[index]!;
    const devices = [...target.devices];
    for (const device of account.devices) {
      if (!devices.some((entry) => entry.id === device.id)) devices.push(device);
    }
    kept[index] = {
      ...target,
      devices,
      running: target.running + account.running,
      label: target.label ?? (account.providerId === target.providerId ? account.label : null),
      identity: target.identity ?? account.identity,
      plan: target.plan ?? account.plan,
      ...mergeCapacity(target.capacity, target.capacityPlan && target.capacityPlan === account.capacityPlan ? account.capacity : undefined),
      accountKeys: [...new Set([...target.accountKeys, ...account.accountKeys])],
    };
  }
  return kept;
}

export type UsageLevel = 'normal' | 'warn' | 'error';

export function remainingPercent(window: UsageWindow): number {
  return clampPercent(100 - window.usedPercent);
}

export function isAntigravityAccount(
  account: Pick<UsageAccount, 'providerId' | 'brand' | 'harnessBrand'>,
): boolean {
  return isAntigravityEngine({
    providerId: account.providerId,
    name: account.brand,
    harnessBrand: account.harnessBrand,
  });
}

export function quotaWindowLabel(window: UsageWindow, pluginFamily: boolean): string | null {
  if (window.rawLabel) return window.rawLabel;
  if (pluginFamily) {
    if (parsePluginQuotaWindowLabel(window.id).groupName !== null) return window.id;
    const unsuffixed = window.id.replace(/#(?:[2-9]|[1-9]\d+)$/, '');
    const parsed = unsuffixed !== window.id ? parsePluginQuotaWindowLabel(unsuffixed).groupName : null;
    if (parsed !== null && (!window.group || parsed === window.group)) return unsuffixed;
  }
  return window.group ?? null;
}

export function toPluginQuotaWindow(window: UsageWindow): PluginQuotaWindow {
  return {
    label: quotaWindowLabel(window, true) ?? window.label ?? '',
    remainingPercent: remainingPercent(window),
    ...(window.resetsAtMs !== null ? { resetsAt: window.resetsAtMs } : {}),
    ...(window.windowMinutes > 0 ? { windowMinutes: window.windowMinutes } : {}),
    ...(window.models !== undefined ? { models: window.models } : {}),
  };
}

/**
 * The shared quota rule every Cindy surface colors by (30% or less left warns, 10% or less is
 * critical), so a window never reads calm here and yellow on the desktop.
 */
export function usageLevel(remaining: number): UsageLevel {
  const level = quotaLevelFromRemaining(remaining);
  return level === 'crit' ? 'error' : level;
}

/**
 * The window that decides whether work can continue: the one with the least left. Per-model
 * windows only bind that model, so an account-wide window wins a tie.
 */
export function bindingWindow(account: UsageAccount): UsageWindow | null {
  let best: UsageWindow | null = null;
  for (const window of account.windows) {
    if (!best) {
      best = window;
      continue;
    }
    const diff = remainingPercent(window) - remainingPercent(best);
    if (diff < 0 || (diff === 0 && best.kind === 'scoped' && window.kind !== 'scoped')) best = window;
  }
  return best;
}

/**
 * Share of the window that should be left at an even pace (0–1), or null when the window's
 * start cannot be placed. A bar longer than this mark has room to spare; shorter is burning fast.
 */
export function evenPaceRemaining(window: UsageWindow, nowMs: number): number | null {
  if (window.resetsAtMs === null || window.windowMinutes <= 0) return null;
  const left = (window.resetsAtMs - nowMs) / (window.windowMinutes * 60_000);
  if (!Number.isFinite(left) || left <= 0 || left > 1) return null;
  return left;
}

function statusRank(status: UsageAccountStatus): number {
  return status === 'ready' ? 0 : status === 'limited' ? 1 : status === 'unavailable' ? 2 : 3;
}

/**
 * Within one provider: usable accounts with the most room first, then exhausted ones by who
 * comes back soonest, then the ones that cannot be read.
 */
export function compareUsageAccounts(a: UsageAccount, b: UsageAccount): number {
  const rank = statusRank(a.status) - statusRank(b.status);
  if (rank !== 0) return rank;
  const left = bindingWindow(a);
  const right = bindingWindow(b);
  if (left && right) {
    const diff = remainingPercent(right) - remainingPercent(left);
    if (Math.abs(diff) >= 1) return diff;
    const reset = (left.resetsAtMs ?? Infinity) - (right.resetsAtMs ?? Infinity);
    if (reset !== 0 && Number.isFinite(reset)) return reset;
  } else if (left || right) {
    return left ? -1 : 1;
  }
  return a.id.localeCompare(b.id);
}

export interface UsageAccountGroup {
  family: UsageFamily;
  accounts: UsageAccount[];
}

export function groupUsageAccounts(accounts: readonly UsageAccount[]): UsageAccountGroup[] {
  const groups: UsageAccountGroup[] = [];
  for (const family of USAGE_FAMILY_ORDER) {
    const members = accounts.filter((account) => account.family === family).sort(compareUsageAccounts);
    if (members.length > 0) groups.push({ family, accounts: members });
  }
  return groups;
}

/**
 * A reading kept after its computer went offline: a window whose reset has passed since then
 * has refilled, and the whole reading is marked with when it was seen.
 */
export function retainedUsageAccount(account: UsageAccount, seenAtMs: number, nowMs: number): UsageAccount {
  return {
    ...account,
    running: 0,
    lastSeenAtMs: seenAtMs,
    windows: account.windows.map((window) =>
      window.resetsAtMs !== null && window.resetsAtMs <= nowMs
        ? { ...window, usedPercent: 0, resetsAtMs: null }
        : window,
    ),
  };
}

// ─── 30-day overview (read from one runner's usage summary) ─────────────────

/** `acp` is every plugin engine together; the runner prices it separately from the built-in three. */
export type UsageHarness = 'claude-code' | 'codex' | 'pi' | 'acp';
export const USAGE_HARNESSES: readonly UsageHarness[] = ['claude-code', 'codex', 'pi', 'acp'];

export interface UsageBalance {
  /** Remaining amount as the runner formatted it in the billing currency ("¥128.40"). */
  amount: string;
  /** 0–1 of a full balance or period quota. */
  fill: number;
  level: UsageLevel;
  /** Set for a period quota that refills. */
  resetsAtMs: number | null;
}

export interface UsageHistoryDay {
  /** ISO date in the runner's local calendar. */
  day: string;
  /** API-list-price value of the day's usage by harness, in `moneySymbol`. */
  value: Record<UsageHarness, number>;
  /** The part of the value that was actually billed (API keys, credits). */
  paid: number;
  tokens: number;
  hasAcpQuote?: true;
  hasAcpTokens?: true;
  /** Some plugin-engine usage that day has no known price, so the value is a lower bound. */
  unpriced?: true;
}

export interface UsageModelTotal {
  name: string;
  harness: UsageHarness | 'auxiliary';
  value: number;
  tokens: number;
}

export interface UsageOverview {
  generatedAtMs: number;
  moneySymbol: string;
  /** Whether the days cover every computer on the account or only the answering one. */
  scope: 'local' | 'all';
  balance: UsageBalance | null;
  providerBalances?: MobileUsageWidgetProviderBalance[];
  days: UsageHistoryDay[];
  /** Models with the most tokens in the period, largest first; the remainder is not listed. */
  models: UsageModelTotal[];
}

const MAX_PROVIDER_BALANCES = 16;
const MAX_PROVIDER_LABEL_CHARS = 200;
const MAX_DATE_MS = 8.64e15;
const CURRENCY_CODE_RE = /^[A-Z]{3}$/;
const BALANCE_AMOUNT_RE = /^-?\d{1,12}(?:\.\d{1,18})?$/;

export function parseProviderBalances(raw: unknown): MobileUsageWidgetProviderBalance[] {
  const balances = new Map<string, MobileUsageWidgetProviderBalance>();
  for (const row of Array.isArray(raw) ? raw : []) {
    if (balances.size >= MAX_PROVIDER_BALANCES) break;
    if (!isRecord(row)) continue;
    const providerId = text(row.providerId);
    const name = text(row.name);
    const currency = text(row.currency)?.toUpperCase();
    const totalBalance = text(row.totalBalance);
    const fetchedAtMs = finite(row.fetchedAtMs);
    if (!providerId || providerId.length > MAX_PROVIDER_LABEL_CHARS) continue;
    if (!name || name.length > MAX_PROVIDER_LABEL_CHARS) continue;
    if (!currency || !CURRENCY_CODE_RE.test(currency)) continue;
    if (!totalBalance || !BALANCE_AMOUNT_RE.test(totalBalance)) continue;
    if (fetchedAtMs === null || fetchedAtMs <= 0 || fetchedAtMs > MAX_DATE_MS) continue;
    const key = JSON.stringify([providerId, currency]);
    if (!balances.has(key)) balances.set(key, { providerId, name, currency, totalBalance, fetchedAtMs });
  }
  return [...balances.values()];
}

const ISO_DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

function nonNegative(value: unknown): number {
  const number = finite(value);
  return number !== null && number > 0 ? number : 0;
}

/**
 * Projects the runner's usage summary (`device-link:usage-widget:snapshot:v1`). Only numbers,
 * dates, model names and the pre-formatted balance amount are kept: the summary's sentences are
 * in the runner's language, not this page's.
 */
export function parseUsageOverview(raw: unknown): UsageOverview | null {
  if (!isRecord(raw) || raw.ok !== true || !isRecord(raw.snapshot)) return null;
  const snapshot = raw.snapshot;
  if (snapshot.version !== 1 || !isRecord(snapshot.usage)) return null;
  const usage = snapshot.usage;
  const dayKeys = Array.isArray(usage.days) ? usage.days : [];
  const daily = Array.isArray(usage.daily) ? usage.daily : [];
  const count = Math.min(dayKeys.length, daily.length);
  const modelDefs = (Array.isArray(usage.models) ? usage.models : []).filter(
    (model): model is Rec => isRecord(model) && typeof model.name === 'string' && !!model.name,
  );
  const modelValue = modelDefs.map(() => 0);
  const modelTokens = modelDefs.map(() => 0);
  const days: UsageHistoryDay[] = [];
  for (let index = 0; index < count; index += 1) {
    const day = dayKeys[index];
    const row = daily[index];
    if (typeof day !== 'string' || !ISO_DAY_RE.test(day) || !isRecord(row)) continue;
    const money = Array.isArray(row.money) ? row.money : [];
    const tokens = Array.isArray(row.tokens) ? row.tokens : [];
    const rawAcpEstimate = finite(row.acpEstimate);
    const hasAcpQuote = rawAcpEstimate !== null && rawAcpEstimate >= 0;
    const acpTokens = nonNegative(tokens[4]);
    const unpriced =
      typeof row.acpMissingPrice === 'boolean' ? row.acpMissingPrice : !hasAcpQuote && acpTokens > 0;
    days.push({
      day,
      value: {
        'claude-code': nonNegative(money[0]),
        codex: nonNegative(money[1]),
        pi: nonNegative(money[2]),
        acp: hasAcpQuote ? rawAcpEstimate || 0 : 0,
      },
      paid: nonNegative(row.paid),
      tokens: tokens.reduce((sum: number, value) => sum + nonNegative(value), 0),
      ...(hasAcpQuote ? { hasAcpQuote: true as const } : {}),
      ...(acpTokens > 0 ? { hasAcpTokens: true as const } : {}),
      ...(unpriced ? { unpriced: true as const } : {}),
    });
    const rowModels = Array.isArray(row.models) ? row.models : [];
    const rowModelTokens = Array.isArray(row.modelTokens) ? row.modelTokens : [];
    for (let m = 0; m < modelDefs.length; m += 1) {
      modelValue[m]! += nonNegative(rowModels[m]);
      modelTokens[m]! += nonNegative(rowModelTokens[m]);
    }
  }
  const models: UsageModelTotal[] = modelDefs
    .map((model, index) => ({
      name: model.name as string,
      harness: (['claude-code', 'codex', 'pi', 'auxiliary', 'acp'].includes(String(model.harness))
        ? model.harness
        : 'auxiliary') as UsageModelTotal['harness'],
      value: modelValue[index]!,
      tokens: modelTokens[index]!,
    }))
    .filter((model) => model.tokens > 0)
    .sort((a, b) => b.tokens - a.tokens);

  let balance: UsageBalance | null = null;
  for (const source of Array.isArray(snapshot.sources) ? snapshot.sources : []) {
    if (!isRecord(source) || source.kind !== 'balance') continue;
    const amount = text(source.value);
    const fill = finite(source.fill);
    if (!amount || fill === null) continue;
    const resetsAtMs = finite(source.resetsAtMs);
    balance = {
      amount,
      fill: Math.min(1, Math.max(0, fill)),
      level: source.level === 'error' ? 'error' : source.level === 'warn' ? 'warn' : 'normal',
      resetsAtMs: resetsAtMs !== null && resetsAtMs > 0 ? resetsAtMs : null,
    };
    break;
  }

  const providerBalances = parseProviderBalances(snapshot.providerBalances);

  return {
    generatedAtMs: finite(snapshot.generatedAtMs) ?? 0,
    moneySymbol: typeof snapshot.moneySymbol === 'string' ? snapshot.moneySymbol : '',
    scope: usage.scope === 'local' ? 'local' : 'all',
    balance,
    ...(providerBalances.length > 0 ? { providerBalances } : {}),
    days,
    models,
  };
}

export function dayValue(day: UsageHistoryDay): number {
  return day.value['claude-code'] + day.value.codex + day.value.pi + day.value.acp;
}
