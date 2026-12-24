import { afterEach, describe, expect, it } from 'vitest';
import { modelQuota } from './modelQuota';
import type { ProviderUsageDeviceRead } from './net/providerUsageRead';
import type { UsageAccount, UsageOverview } from './providerUsage';
import {
  MAX_CACHED_USAGE_DEVICES,
  PROVIDER_USAGE_CACHE_PREFIX,
  createProviderUsageCachePort,
  providerUsageCacheKey,
} from './providerUsageCache';
import { USAGE_CACHE_MAX_AGE_MS } from './providerUsageStore';
import {
  beginAccountStoreSignOut,
  bumpInvalidationGeneration,
  endAccountStoreSignOut,
  invalidateAccountStores,
} from './scopedStorage';

function createMemoryStorage(): Storage {
  const data = new Map<string, string>();
  return {
    get length() {
      return data.size;
    },
    clear() {
      data.clear();
    },
    getItem(key: string) {
      return data.has(key) ? data.get(key)! : null;
    },
    key(index: number) {
      return [...data.keys()][index] ?? null;
    },
    removeItem(key: string) {
      data.delete(key);
    },
    setItem(key: string, value: string) {
      data.set(key, String(value));
    },
  };
}

function makeAccount(deviceId: string, overrides: Partial<UsageAccount> = {}): UsageAccount {
  return {
    id: `${deviceId}:anthropic`,
    family: 'claude',
    providerId: 'anthropic',
    brand: 'Claude',
    label: 'Work',
    identity: 'dev@acme.dev',
    plan: 'Max 20×',
    status: 'ready',
    windows: [
      {
        id: 'week',
        kind: 'week',
        label: null,
        usedPercent: 32,
        resetsAtMs: 2_000_000_000_000,
        windowMinutes: 10_080,
      },
    ],
    capacityPlan: 'max_20x',
    credits: null,
    creditsUnlimited: false,
    prepaidUsd: null,
    updatedAtMs: 1_900_000_000_000,
    running: 2,
    pooled: true,
    accountKeys: ['claude:identity:dev@acme.dev'],
    devices: [{ id: deviceId, name: 'Studio' }],
    usage: {
      claude: {
        fiveHour: { utilization: 20, resetsAt: 2_000_000_000 },
        sevenDay: { utilization: 32, resetsAt: 2_000_500_000 },
        scoped: [{ utilization: 10, resetsAt: 2_000_500_000, modelDisplayName: 'Opus', modelId: 'opus' }],
      },
    },
    coolingScopes: { opus: 2_000_000_100_000 },
    ...overrides,
  };
}

function makeRead(deviceId: string, readAtMs: number, accounts = [makeAccount(deviceId)]): ProviderUsageDeviceRead {
  return {
    deviceId,
    accounts,
    failedProviderIds: ['openai'],
    readAtMs,
  };
}

function makeOverview(generatedAtMs = 1_900_000_000_000): UsageOverview {
  return {
    generatedAtMs,
    moneySymbol: '$',
    scope: 'all',
    balance: { amount: '$42.50', fill: 0.5, level: 'normal', resetsAtMs: null },
    days: [
      {
        day: '2026-12-12',
        value: { 'claude-code': 12.5, codex: 3.2, pi: 0, acp: 0 },
        paid: 1.5,
        tokens: 2_500_000,
        hasAcpTokens: true,
        unpriced: true,
      },
    ],
    models: [{ name: 'Claude Opus 4.7', harness: 'claude-code', value: 12.5, tokens: 2_000_000 }],
  };
}

describe('providerUsageCache', () => {
  afterEach(() => {
    endAccountStoreSignOut('global:u1');
  });

  it('round-trips sanitized device reads and overview while dropping failedProviderIds', () => {
    const storage = createMemoryStorage();
    const cache = createProviderUsageCachePort(storage);
    const scope = 'global:u1:orgA';
    const read = makeRead('mac', 1_900_000_100_000);
    const overview = makeOverview();

    cache.saveDevice(scope, read);
    cache.saveOverview(scope, overview, 'mac', 1_900_000_200_000);

    const loaded = cache.load(scope);
    expect(loaded).not.toBeNull();
    expect(loaded!.devices.mac).toEqual({
      deviceId: 'mac',
      accounts: read.accounts,
      failedProviderIds: [],
      readAtMs: 1_900_000_100_000,
    });
    expect(loaded!.overview).toEqual(overview);
    expect(loaded!.overviewSourceId).toBe('mac');
    expect(loaded!.overviewReadAtMs).toBe(1_900_000_200_000);
  });

  it('isolates distinct orgs of the same user and wipes all orgs on user-scoped invalidation', () => {
    const storage = createMemoryStorage();
    const cache = createProviderUsageCachePort(storage);

    cache.saveDevice('global:u1:orgA', makeRead('mac', 10_000));
    cache.saveDevice('global:u1:orgB', makeRead('pc', 20_000));
    cache.saveDevice('global:u1:', makeRead('mini', 30_000));
    cache.saveDevice('global:u10:orgA', makeRead('other', 40_000));

    expect(Object.keys(cache.load('global:u1:orgA')!.devices)).toEqual(['mac']);
    expect(Object.keys(cache.load('global:u1:orgB')!.devices)).toEqual(['pc']);
    expect(Object.keys(cache.load('global:u1:')!.devices)).toEqual(['mini']);
    expect(providerUsageCacheKey('')).toBeNull();
    expect(providerUsageCacheKey('global::')).toBeNull();

    invalidateAccountStores('global:u1', { storage });

    expect(cache.load('global:u1:orgA')).toBeNull();
    expect(cache.load('global:u1:orgB')).toBeNull();
    expect(cache.load('global:u1:')).toBeNull();
    expect(Object.keys(cache.load('global:u10:orgA')!.devices)).toEqual(['other']);
  });

  it('rejects stale writes captured before invalidation and blocks writes during sign-out', () => {
    const storage = createMemoryStorage();
    const cache = createProviderUsageCachePort(storage);
    const scope = 'global:u1:orgA';
    const token = cache.captureWriteToken!(scope);

    bumpInvalidationGeneration('global:u1', undefined, storage);
    invalidateAccountStores('global:u1', { storage });

    cache.saveDevice(scope, makeRead('mac', 10_000), token);
    cache.saveOverview(scope, makeOverview(), 'mac', 10_000, token);
    expect(cache.load(scope)).toBeNull();

    beginAccountStoreSignOut('global:u1');
    cache.saveDevice(scope, makeRead('mac', 20_000));
    expect(cache.load(scope)).toBeNull();
  });

  it('keeps provider balances across a reload and drops tampered ones', () => {
    const storage = createMemoryStorage();
    const scope = 'global:u1:orgA';
    const balance = { providerId: 'ds', name: 'DeepSeek', currency: 'CNY', totalBalance: '8.20', fetchedAtMs: 1_900_000_000_000 };
    const overview: UsageOverview = {
      ...makeOverview(),
      providerBalances: [balance, { ...balance, currency: 'USD', totalBalance: 'lots' }],
    };

    createProviderUsageCachePort(storage).saveOverview(scope, overview, 'mac', 1_900_000_200_000);

    expect(createProviderUsageCachePort(storage).load(scope)!.overview!.providerBalances).toEqual([balance]);
  });

  it('merges devices and overview monotonically without letting older reads overwrite newer ones', () => {
    const storage = createMemoryStorage();
    const cache = createProviderUsageCachePort(storage);
    const scope = 'global:u1:';

    cache.saveDevice(scope, makeRead('mac', 50_000, [makeAccount('mac', { identity: 'new@acme.dev' })]));
    cache.saveDevice(scope, makeRead('mac', 40_000, [makeAccount('mac', { identity: 'old@acme.dev' })]));
    cache.saveDevice(scope, makeRead('pc', 45_000, [makeAccount('pc', { identity: 'pc@acme.dev' })]));

    cache.saveOverview(scope, makeOverview(200), 'mac', 60_000);
    cache.saveOverview(scope, makeOverview(100), 'pc', 55_000);

    const loaded = cache.load(scope)!;
    expect(loaded.devices.mac!.accounts[0]!.identity).toBe('new@acme.dev');
    expect(loaded.devices.pc!.accounts[0]!.identity).toBe('pc@acme.dev');
    expect(loaded.overview?.generatedAtMs).toBe(200);
    expect(loaded.overviewSourceId).toBe('mac');
  });

  it('enforces the max device count cap by evicting oldest reads while preserving the newest write', () => {
    const storage = createMemoryStorage();
    const cache = createProviderUsageCachePort(storage);
    const scope = 'global:u1:';

    for (let i = 1; i <= MAX_CACHED_USAGE_DEVICES + 3; i += 1) {
      cache.saveDevice(scope, makeRead(`dev-${i}`, i * 1_000));
    }

    const loaded = cache.load(scope)!;
    const keys = Object.keys(loaded.devices);
    expect(keys).toHaveLength(MAX_CACHED_USAGE_DEVICES);
    expect(keys).not.toContain('dev-1');
    expect(keys).not.toContain('dev-2');
    expect(keys).not.toContain('dev-3');
    expect(keys).toContain(`dev-${MAX_CACHED_USAGE_DEVICES + 3}`);
  });

  it('removes a single device and drops overview only when sourced from that device', () => {
    const storage = createMemoryStorage();
    const cache = createProviderUsageCachePort(storage);
    const scope = 'global:u1:';

    cache.saveDevice(scope, makeRead('mac', 10_000));
    cache.saveDevice(scope, makeRead('pc', 20_000));
    cache.saveOverview(scope, makeOverview(), 'mac', 25_000);

    cache.removeDevice!(scope, 'mac');
    const afterMac = cache.load(scope)!;
    expect(Object.keys(afterMac.devices)).toEqual(['pc']);
    expect(afterMac.overview).toBeNull();
    expect(afterMac.overviewSourceId).toBeNull();

    cache.removeDevice!(scope, 'pc');
    expect(cache.load(scope)).toBeNull();
    expect(storage.getItem(`${PROVIDER_USAGE_CACHE_PREFIX}${scope}`)).toBeNull();
  });

  it('handles corrupted JSON and strips invalid or unsafe keys safely', () => {
    const storage = createMemoryStorage();
    const cache = createProviderUsageCachePort(storage);
    const scope = 'global:u1:';
    const key = providerUsageCacheKey(scope)!;

    storage.setItem(key, '{not-json');
    expect(cache.load(scope)).toBeNull();

    storage.setItem(
      key,
      JSON.stringify({
        v: 1,
        scopeGen: 0,
        globalGen: 0,
        data: {
          devices: {
            __proto__: { deviceId: '__proto__', readAtMs: 1000, accounts: [] },
            mac: {
              deviceId: 'mac',
              readAtMs: 5_000,
              accounts: [
                { id: 'bad', family: 'unknown', providerId: 'x', brand: 'X', status: 'ready' },
                makeAccount('mac', {
                  coolingScopes: JSON.parse('{"__proto__":123,"opus":999}'),
                }),
              ],
            },
          },
          overview: { generatedAtMs: -1, moneySymbol: '$', scope: 'all', days: [], models: [] },
          overviewSourceId: 'mac',
          overviewReadAtMs: 5_000,
        },
      }),
    );

    const loaded = cache.load(scope)!;
    expect(Object.keys(loaded.devices)).toEqual(['mac']);
    expect(loaded.devices.mac!.accounts).toHaveLength(1);
    expect(Object.keys(loaded.devices.mac!.accounts[0]!.coolingScopes ?? {})).toEqual(['opus']);
    expect(loaded.overview).toBeNull();
  });

  it('preserves account-wide cooldowns and Claude rejection/overage state across cache round-trips', () => {
    const storage = createMemoryStorage();
    const cache = createProviderUsageCachePort(storage);
    const now = 1_900_000_000_000;
    const target = { providerId: 'anthropic', modelId: 'claude-sonnet-4-6', displayName: 'Claude Sonnet 4.6' };

    const coolingAccount = makeAccount('mac', {
      id: 'mac:anthropic:cooling',
      coolingScopes: { '': now + 3_600_000 },
      usage: {
        claude: {
          sevenDay: { utilization: 30, resetsAt: (now + 86_400_000) / 1000 },
        },
      },
    });
    const rejectedAccount = makeAccount('mac', {
      id: 'mac:anthropic:rejected',
      coolingScopes: undefined,
      usage: {
        claude: {
          sevenDay: { utilization: 30, resetsAt: (now + 86_400_000) / 1000 },
          rateLimitStatus: 'rejected',
          representativeClaim: 'seven_day',
        } as NonNullable<UsageAccount['usage']>['claude'],
      },
    });
    const overageAccount = makeAccount('mac', {
      id: 'mac:anthropic:overage',
      coolingScopes: undefined,
      usage: {
        claude: {
          sevenDay: { utilization: 30, resetsAt: (now + 86_400_000) / 1000 },
          usingOverage: true,
        } as NonNullable<UsageAccount['usage']>['claude'],
      },
    });

    const scope = 'global:u1:';
    cache.saveDevice(scope, makeRead('mac', now, [coolingAccount, rejectedAccount, overageAccount]));
    const hydrated = cache.load(scope)!.devices.mac!.accounts;

    expect(hydrated[0]!.coolingScopes).toEqual({ '': now + 3_600_000 });
    expect(modelQuota([hydrated[0]!], target, now)?.remaining).toBe(0);
    expect(modelQuota([hydrated[1]!], target, now)?.remaining).toBe(0);
    expect(modelQuota([hydrated[2]!], target, now)?.remaining).toBe(0);
  });

  it('repairs future-dated cached device and overview entries when live reads arrive with nowMs', () => {
    const storage = createMemoryStorage();
    const cache = createProviderUsageCachePort(storage);
    const scope = 'global:u1:';
    const now = 1_900_000_000_000;

    cache.saveDevice(scope, makeRead('mac', now + 3_600_000, [makeAccount('mac', { identity: 'future@acme.dev' })]));
    cache.saveOverview(scope, makeOverview(now + 3_600_000), 'mac', now + 3_600_000);

    cache.saveDevice(
      scope,
      makeRead('mac', now, [makeAccount('mac', { identity: 'live@acme.dev' })]),
      undefined,
      now,
    );
    cache.saveOverview(scope, makeOverview(now), 'mac', now, undefined, now);

    const loaded = cache.load(scope)!;
    expect(loaded.devices.mac!.readAtMs).toBe(now);
    expect(loaded.devices.mac!.accounts[0]!.identity).toBe('live@acme.dev');
    expect(loaded.overviewReadAtMs).toBe(now);
    expect(loaded.overview?.generatedAtMs).toBe(now);
  });

  it('prunes expired devices, retained accounts, and overview from storage before merging and budgeting', () => {
    const storage = createMemoryStorage();
    const cache = createProviderUsageCachePort(storage);
    const scope = 'global:u1:';
    const now = 1_900_000_000_000;
    const expiredAt = now - USAGE_CACHE_MAX_AGE_MS - 1_000;

    cache.saveDevice(scope, makeRead('ancient', expiredAt), undefined, expiredAt);
    cache.saveOverview(scope, makeOverview(expiredAt), 'ancient', expiredAt, undefined, expiredAt);
    for (let i = 1; i < MAX_CACHED_USAGE_DEVICES; i += 1) {
      cache.saveDevice(scope, makeRead(`fresh-${i}`, now - i * 1_000), undefined, now);
    }

    const withExpiredRetained = makeRead('mac', now, [
      makeAccount('mac', { id: 'mac:live' }),
      makeAccount('mac', { id: 'mac:stale-retained', lastSeenAtMs: expiredAt }),
    ]);
    cache.saveDevice(scope, withExpiredRetained, undefined, now);

    const afterDevice = cache.load(scope)!;
    expect(afterDevice.devices.ancient).toBeUndefined();
    expect(Object.keys(afterDevice.devices)).toHaveLength(MAX_CACHED_USAGE_DEVICES);
    expect(afterDevice.devices['fresh-1']).toBeDefined();
    expect(afterDevice.devices.mac!.accounts.map((account) => account.id)).toEqual(['mac:live']);
    expect(afterDevice.overview).toBeNull();

    const later = now + USAGE_CACHE_MAX_AGE_MS + 60_000;
    cache.saveOverview(scope, makeOverview(later), 'mac', later, undefined, later);
    const afterOverview = cache.load(scope)!;
    expect(Object.keys(afterOverview.devices)).toEqual([]);
    expect(afterOverview.overview?.generatedAtMs).toBe(later);

    const muchLater = later + USAGE_CACHE_MAX_AGE_MS + 60_000;
    expect(cache.load(scope, muchLater)).toBeNull();
    expect(storage.getItem(`${PROVIDER_USAGE_CACHE_PREFIX}${scope}`)).toBeNull();
  });

  it('prunes partially expired entries on load and rewrites only live entries to storage', () => {
    const storage = createMemoryStorage();
    const cache = createProviderUsageCachePort(storage);
    const scope = 'global:u1:';
    const now = 1_900_000_000_000;
    const oldAt = now - 60_000;

    cache.saveDevice(scope, makeRead('old', oldAt), undefined, oldAt);
    cache.saveDevice(scope, makeRead('newer', now), undefined, now);

    const checkAt = oldAt + USAGE_CACHE_MAX_AGE_MS + 1_000;
    const loaded = cache.load(scope, checkAt)!;
    expect(Object.keys(loaded.devices)).toEqual(['newer']);
    const raw = storage.getItem(`${PROVIDER_USAGE_CACHE_PREFIX}${scope}`)!;
    expect(raw).not.toContain('"old"');
    expect(raw).toContain('"newer"');
  });
});
