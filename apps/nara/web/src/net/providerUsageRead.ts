/**
 * Reads one runner's provider quotas over its read-only usage channels.
 *
 * Same channels and argument shapes as one desktop reading another computer's quotas
 * (`apps/desktop/src/main/menubar/remoteSubscriptions.ts`): the account pool first, then the
 * per-provider channel for connections the pool does not hold. Every read answers from the
 * runner's own cache (it refreshes upstream on its own cadence), so this adds no provider
 * traffic. One failed provider drops only that provider's cards.
 */
import type { ProviderView } from '@cindy/model-providers';
import {
  claudeUsage,
  codexUsage,
  isPooledUsageProvider,
  kimiUsage,
  opencodeGoUsage,
  parseUsageOverview,
  poolUsage,
  singleUsage,
  usageProvidersOf,
  usageReaderFor,
  xaiUsage,
  zhipuUsage,
  type UsageAccount,
  type UsageDeviceRef,
  type UsageOverview,
} from '../providerUsage';

export type UsageInvoke = (deviceId: string, channel: string, args: unknown[]) => Promise<unknown>;

export interface ProviderUsageDeviceRead {
  deviceId: string;
  accounts: UsageAccount[];
  /** Provider ids the runner lists but whose reading failed; their previous cards stay. */
  failedProviderIds: string[];
  readAtMs: number;
}

const SUBSCRIPTION_ACCOUNTS_CHANNEL = 'maker:subscription-accounts';
/** Asks for the built-in account itself rather than whichever pool member a task would get. */
const DEFAULT_ACCOUNT_USAGE_SCOPE = 'default-subscription-account';
export const USAGE_OVERVIEW_CHANNEL = 'device-link:usage-widget:snapshot:v1';

function errorCode(error: unknown): string {
  const code = error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined;
  if (typeof code === 'string') return code;
  const message = error instanceof Error ? error.message : String(error);
  return /^\[([A-Z_]+)\]/.exec(message)?.[1] ?? '';
}

/**
 * Built-in accounts keep the legacy call shape; a named account passes its provider id and the
 * runner must echo it, so an older runner that ignores the argument cannot lend the built-in
 * account's numbers to it.
 */
async function readScoped(
  invoke: UsageInvoke,
  deviceId: string,
  channel: string,
  baseArgs: unknown[],
  providerId: string,
  defaultProviderId: string,
): Promise<Record<string, unknown> | null> {
  const scoped = providerId !== defaultProviderId;
  const value = await invoke(deviceId, channel, scoped ? [...baseArgs, providerId] : baseArgs);
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (scoped && record.providerId !== providerId) return null;
  return record;
}

async function readProvider(
  invoke: UsageInvoke,
  device: UsageDeviceRef,
  provider: ProviderView,
  nowMs: number,
): Promise<UsageAccount[] | null> {
  if (isPooledUsageProvider(provider)) {
    try {
      const pool = await invoke(device.id, SUBSCRIPTION_ACCOUNTS_CHANNEL, [
        { action: 'read', providerId: provider.id },
      ]);
      const accounts = poolUsage(provider, pool, nowMs);
      if (accounts) {
        return accounts.map(({ accountId, ...account }) => ({
          ...account,
          id:
            accountId === 'default'
              ? `${device.id}:${provider.id}`
              : `${device.id}:${provider.id}:account:${accountId}`,
          devices: [device],
        }));
      }
    } catch (error) {
      // Only a runner too old to know the channel falls back to the single-account read.
      if (errorCode(error) !== 'CHANNEL_NOT_ALLOWED') throw error;
    }
  }
  // Accounts of providers created for subscription accounts live only in the pool.
  const reader = provider.subscriptionPool ? null : usageReaderFor(provider);
  if (reader === 'claude') {
    const payload = await readScoped(
      invoke,
      device.id,
      'maker:usage:claude-subscription',
      provider.id === 'anthropic' ? ['anthropic', false, DEFAULT_ACCOUNT_USAGE_SCOPE] : [],
      provider.id,
      'anthropic',
    );
    return payload ? [singleUsage(claudeUsage(provider, payload, nowMs), device)] : null;
  }
  if (reader === 'codex') {
    const payload = await readScoped(
      invoke,
      device.id,
      'maker:usage:account',
      provider.id === 'openai' ? ['codex', 'openai', DEFAULT_ACCOUNT_USAGE_SCOPE] : ['codex'],
      provider.id,
      'openai',
    );
    return payload ? [singleUsage(codexUsage(provider, payload, nowMs), device)] : null;
  }
  if (reader === 'xai') {
    const payload = await readScoped(invoke, device.id, 'maker:usage:xai-subscription', [], provider.id, 'xai');
    return payload ? [singleUsage(xaiUsage(provider, payload, nowMs), device)] : null;
  }
  if (reader === 'kimi') {
    const result = await invoke(device.id, 'maker:usage:kimi-coding', [{ providerId: provider.id }]);
    return [singleUsage(kimiUsage(provider, result, nowMs), device)];
  }
  if (reader === 'opencode-go') {
    const result = await invoke(device.id, 'maker:usage:opencode-go', [{ providerId: provider.id }]);
    return [singleUsage(opencodeGoUsage(provider, result, nowMs), device)];
  }
  if (reader === 'zhipu') {
    let result: unknown;
    try {
      result = await invoke(device.id, 'maker:usage:zhipu-coding-plan', [{ providerId: provider.id }]);
    } catch (error) {
      if (errorCode(error) === 'CHANNEL_NOT_ALLOWED') return [];
      throw error;
    }
    // The runner answers "unsupported" for a GLM key without a coding plan: nothing to show.
    if (result && typeof result === 'object' && (result as { status?: unknown }).status === 'unsupported') {
      return [];
    }
    return [singleUsage(zhipuUsage(provider, result, nowMs), device)];
  }
  return [];
}

export async function readDeviceProviderUsage(input: {
  invoke: UsageInvoke;
  device: UsageDeviceRef;
  /** The runner's provider list as already loaded for the model picker. */
  providers: readonly unknown[];
  nowMs: number;
}): Promise<ProviderUsageDeviceRead> {
  const { invoke, device, nowMs } = input;
  const failedProviderIds: string[] = [];
  const read = await Promise.all(
    usageProvidersOf(input.providers).map(async (provider) => {
      try {
        const accounts = await readProvider(invoke, device, provider, nowMs);
        if (accounts === null) failedProviderIds.push(provider.id);
        return accounts ?? [];
      } catch {
        failedProviderIds.push(provider.id);
        return [];
      }
    }),
  );
  return { deviceId: device.id, accounts: read.flat(), failedProviderIds, readAtMs: nowMs };
}

/** Null when the runner has no summary yet (signed out, still collecting) or is too old. */
export async function readDeviceUsageOverview(
  invoke: UsageInvoke,
  deviceId: string,
): Promise<UsageOverview | null> {
  try {
    return parseUsageOverview(await invoke(deviceId, USAGE_OVERVIEW_CHANNEL, []));
  } catch {
    return null;
  }
}
