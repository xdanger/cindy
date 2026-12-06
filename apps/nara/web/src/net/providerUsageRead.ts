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
  pluginPoolUsage,
  pluginUsage,
  poolUsage,
  singleUsage,
  usagePluginEnginesOf,
  usageProvidersOf,
  usageReaderFor,
  xaiUsage,
  zhipuUsage,
  type UsageAccount,
  type UsageDeviceRef,
  type UsageOverview,
  type UsagePluginEngine,
} from '../providerUsage';

export type UsageInvoke = (deviceId: string, channel: string, args: unknown[]) => Promise<unknown>;

export interface ProviderUsageDeviceRead {
  deviceId: string;
  accounts: UsageAccount[];
  /**
   * Provider ids the runner lists but whose reading failed; their previous cards stay.
   * `PLUGIN_ENGINE_LIST_FAILED` stands for every plugin engine when their list could not be read.
   */
  failedProviderIds: string[];
  readAtMs: number;
}

const SUBSCRIPTION_ACCOUNTS_CHANNEL = 'maker:subscription-accounts';
/** Asks for the built-in account itself rather than whichever pool member a task would get. */
const DEFAULT_ACCOUNT_USAGE_SCOPE = 'default-subscription-account';
export const USAGE_OVERVIEW_CHANNEL = 'device-link:usage-widget:snapshot:v1';
const PLUGIN_ENGINE_LIST_CHANNEL = 'maker:list-plugin-engines';
const PLUGIN_ENGINE_USAGE_CHANNEL = 'maker:get-plugin-engine-usage';
export const PLUGIN_ENGINE_LIST_FAILED = '*plugin-engines';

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

async function readPluginEngine(
  invoke: UsageInvoke,
  device: UsageDeviceRef,
  engine: UsagePluginEngine,
  nowMs: number,
): Promise<UsageAccount[] | null> {
  if (engine.pooled) {
    let pool: unknown = null;
    try {
      pool = await invoke(device.id, SUBSCRIPTION_ACCOUNTS_CHANNEL, [
        { action: 'read', providerId: engine.providerId },
      ]);
    } catch (error) {
      const code = errorCode(error);
      // A runner that does not share its plugin accounts has nothing to show, not a failure.
      if (code === 'PERMISSION_DENIED') return [];
      // A runner too old to read plugin pools still answers the engine's own reading below.
      const message = error instanceof Error ? error.message : String(error);
      const legacy = ['CHANNEL_NOT_ALLOWED', 'INVALID_PARAMS', 'NOT_FOUND'].includes(code) || /account not found/i.test(message);
      if (!legacy) throw error;
    }
    const accounts = pluginPoolUsage(engine, pool, nowMs);
    if (accounts) {
      return accounts.map(({ accountId, ...account }) => ({
        ...account,
        id:
          accountId === 'default'
            ? `${device.id}:${engine.providerId}`
            : `${device.id}:${engine.providerId}:account:${accountId}`,
        devices: [device],
      }));
    }
    if (engine.baseKey !== engine.key) return [];
  }
  const usage = await invoke(device.id, PLUGIN_ENGINE_USAGE_CHANNEL, [engine.key]);
  const account = singleUsage(pluginUsage(engine, usage, nowMs), device);
  return account.windows.length > 0 ? [account] : [];
}

/** Null when the runner's engine list could not be read; empty on a runner too old to have one. */
async function listPluginEngines(invoke: UsageInvoke, deviceId: string): Promise<UsagePluginEngine[] | null> {
  try {
    // Icons are unused here and can be large.
    return usagePluginEnginesOf(await invoke(deviceId, PLUGIN_ENGINE_LIST_CHANNEL, [{ includeIcons: false }]));
  } catch (error) {
    return errorCode(error) === 'CHANNEL_NOT_ALLOWED' ? [] : null;
  }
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
  const settle = async (providerId: string, read: () => Promise<UsageAccount[] | null>) => {
    try {
      const accounts = await read();
      if (accounts === null) failedProviderIds.push(providerId);
      return accounts ?? [];
    } catch {
      failedProviderIds.push(providerId);
      return [];
    }
  };
  const [providerCards, pluginCards] = await Promise.all([
    Promise.all(
      usageProvidersOf(input.providers).map((provider) =>
        settle(provider.id, () => readProvider(invoke, device, provider, nowMs)),
      ),
    ),
    listPluginEngines(invoke, device.id).then((engines) => {
      if (engines === null) {
        failedProviderIds.push(PLUGIN_ENGINE_LIST_FAILED);
        return [];
      }
      return Promise.all(
        engines.map((engine) => settle(engine.providerId, () => readPluginEngine(invoke, device, engine, nowMs))),
      );
    }),
  ]);
  return {
    deviceId: device.id,
    accounts: [...providerCards.flat(), ...pluginCards.flat()],
    failedProviderIds,
    readAtMs: nowMs,
  };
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
