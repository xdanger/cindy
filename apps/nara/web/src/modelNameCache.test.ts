import './modelNameCatalog';
import type { ProviderView } from '@cindy/model-providers';
import { describe, expect, it, vi } from 'vitest';
import {
  MAX_CACHED_DEVICES,
  MAX_MODEL_ENTRIES,
  MAX_SERIALIZED_CACHE_CHARS,
  REMOTE_MODEL_NAME_TRUST_TTL_MS,
  clearAllScopedModelNameCache,
  clearScopedModelNameCache,
  modelNameCacheStorageKey,
  readModelNameInvalidationGenerations,
  recordResolvedModelDisplay,
  recordRunnerMetaModelNames,
  resolveCachedModelDisplay,
  subscribeModelNameCache,
} from './modelNameCache';
import { buildModelPickerCatalog, resolveSelectedModel } from './modelPicker';
import { beginAccountStoreSignOut, endAccountStoreSignOut, invalidateAccountStores } from './scopedStorage';
import type { RunnerMetaResponse } from './types';

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => void map.set(k, String(v)),
    removeItem: (k: string) => void map.delete(k),
    clear: () => map.clear(),
    key: (i: number) => [...map.keys()][i] ?? null,
    get length() {
      return map.size;
    },
  };
}

function makeProvider(overrides: Partial<ProviderView> & { id: string }): ProviderView {
  return {
    name: overrides.id,
    kind: 'builtin',
    connected: true,
    agents: ['claude-code', 'codex'],
    routing: {
      'claude-code': { wireProtocol: 'anthropic-messages' },
      codex: { wireProtocol: 'openai-responses' },
    },
    models: {},
    ...overrides,
  } as ProviderView;
}

function makeRunnerMeta(opts?: {
  deviceId?: string;
  opusLabel?: string;
  remoteFetchedAt?: number;
  includeRemote?: boolean;
}): RunnerMetaResponse {
  const deviceId = opts?.deviceId ?? 'dev-1';
  const opusLabel = opts?.opusLabel ?? 'Claude Opus 5.5';
  const remoteFetchedAt = opts?.remoteFetchedAt ?? 100_000;
  return {
    deviceId,
    workdirs: [],
    agents: [
      { id: 'claude-code', name: 'Claude Code' },
      { id: 'codex', name: 'Codex' },
    ],
    agentCapabilities: {
      'claude-code': {
        availableModels: [
          { id: 'claude-opus-5-5', label: 'claude-opus-5-5', efforts: ['medium', 'high'] },
          { id: 'legacy-cli-model', label: 'Legacy CLI Model', efforts: [] },
        ],
      },
    },
    providers: [
      makeProvider({
        id: 'anthropic',
        name: 'Anthropic',
        models: {
          'claude-code': [
            { id: 'claude-opus-5-5', name: opusLabel, group: 'anthropic', efforts: ['medium', 'high'], defaultEnabled: true },
          ],
        },
      }),
      makeProvider({
        id: 'xd',
        name: 'Cindy AI',
        routing: {
          codex: {
            upstream: 'openai',
            modelIdRewrite: { stripPrefix: 'codex/' },
          } as unknown as NonNullable<ProviderView['routing']>['codex'],
        },
        models: {
          codex: [
            { id: 'codex/gpt-5.4', name: 'GPT-5.4', group: 'gpt', efforts: ['medium', 'high'], defaultEnabled: true },
          ],
        },
      }),
    ],
    pluginEngines: [
      {
        key: 'antigravity:agy',
        ghostId: 'antigravity',
        providerId: 'acp-plugin:antigravity:agy',
        name: 'Antigravity',
        availability: { state: 'available' },
        models: [
          { id: 'default', displayName: 'Antigravity Auto', efforts: [] },
          { id: 'gemini-4-neon', displayName: 'Gemini 4 Neon', efforts: ['high'] },
        ],
        permissionModes: [{ id: 'ask', displayName: 'Ask' }],
        defaultPermissionMode: 'ask',
      },
      {
        key: 'cursor:agent',
        providerId: 'acp-plugin:cursor:agent',
        name: 'Cursor Agent',
        availability: { state: 'unavailable' },
        hidden: true,
        models: [],
        permissionModes: [{ id: 'ask', displayName: 'Ask' }],
        defaultPermissionMode: 'ask',
      },
    ],
    remoteCatalogs:
      opts?.includeRemote === false
        ? []
        : [
            {
              deviceId: 'dev-2',
              deviceName: 'Mac Studio',
              fetchedAt: remoteFetchedAt,
              providers: [
                makeProvider({
                  id: 'xai',
                  name: 'xAI',
                  remoteInvocationEnabled: true,
                  models: {
                    'claude-code': [
                      { id: 'grok-4', name: 'Grok 4', group: 'grok', efforts: ['medium', 'high'], defaultEnabled: true },
                    ],
                  },
                }),
              ],
            },
          ],
  };
}

describe('modelNameCache', () => {
  it('isolates cached provider, plugin, and alias names across accounts, devices, and explicit providers', () => {
    const storage = createMemoryStorage();
    const now = 100_000;

    expect(
      recordRunnerMetaModelNames('cn:user-1', makeRunnerMeta({ deviceId: 'dev-1', opusLabel: 'Opus on MacBook', remoteFetchedAt: now }), { storage, now }),
    ).toBe(true);
    expect(
      recordRunnerMetaModelNames('cn:user-1', makeRunnerMeta({ deviceId: 'dev-1', opusLabel: 'Opus on MacBook', remoteFetchedAt: now }), { storage, now }),
    ).toBe(false);
    expect(
      recordRunnerMetaModelNames('cn:user-1', makeRunnerMeta({ deviceId: 'dev-2', opusLabel: 'Opus on Studio', includeRemote: false }), { storage, now }),
    ).toBe(true);
    expect(
      recordRunnerMetaModelNames('cn:user-1', makeRunnerMeta({ deviceId: 'dev-1' }), { deviceId: 'dev-2', storage, now }),
    ).toBe(false);

    expect(
      resolveCachedModelDisplay('cn:user-1:org-abc', { agentKind: 'claude-code', model: 'claude-opus-5-5', providerId: 'anthropic' }, { executorId: 'dev-1', storage, now }),
    ).toEqual({ displayName: 'Opus on MacBook', iconKind: 'anthropic' });
    expect(
      resolveCachedModelDisplay('cn:user-1:org-abc', { agentKind: 'claude-code', model: 'claude-opus-5-5', providerId: 'anthropic' }, { executorId: 'dev-2', storage, now }),
    ).toEqual({ displayName: 'Opus on Studio', iconKind: 'anthropic' });
    expect(
      resolveCachedModelDisplay('cn:user-1', { agentKind: 'claude-code', model: 'claude-opus-5-5', providerId: 'anthropic' }, { executorId: 'dev-3', storage, now }),
    ).toBeNull();
    expect(
      resolveCachedModelDisplay('cn:user-1', { agentKind: 'claude-code', model: 'claude-opus-5-5', providerId: 'other-provider' }, { executorId: 'dev-1', storage, now }),
    ).toBeNull();
    expect(
      resolveCachedModelDisplay('cn:user-1', { agentKind: 'claude-code', model: 'claude-opus-5-5[1m]', providerId: 'anthropic' }, { executorId: 'dev-1', storage, now }),
    ).toEqual({ displayName: 'Opus on MacBook', iconKind: 'anthropic' });
    expect(
      resolveCachedModelDisplay('cn:user-1', { agentKind: 'claude-code', model: 'claude-opus-5-5', providerId: null }, { executorId: 'dev-1', storage, now }),
    ).toEqual({ displayName: 'Opus on MacBook', iconKind: 'anthropic' });
    expect(
      resolveCachedModelDisplay('cn:user-1', { agentKind: 'codex', model: 'gpt-5.4', providerId: 'xd' }, { executorId: 'dev-1', storage, now }),
    ).toEqual({ displayName: 'GPT-5.4', iconKind: 'openai' });
    expect(
      resolveCachedModelDisplay('cn:user-1', { agentKind: 'acp', model: 'default', providerId: 'acp-plugin:antigravity:agy' }, { executorId: 'dev-1', storage, now }),
    ).toEqual({ displayName: 'Antigravity Auto', iconKind: 'gemini' });
    expect(
      resolveCachedModelDisplay('cn:user-1', { agentKind: 'acp', model: 'default', providerId: 'acp-plugin:cursor:agent' }, { executorId: 'dev-1', storage, now }),
    ).toEqual({ displayName: 'Cursor Agent', iconKind: 'other' });
    expect(
      resolveCachedModelDisplay('cn:user-1', { agentKind: 'acp', model: 'default', providerId: 'acp-plugin:unknown:engine' }, { executorId: 'dev-1', storage, now }),
    ).toBeNull();
    expect(
      resolveCachedModelDisplay('cn:user-1', { agentKind: 'claude-code', model: 'legacy-cli-model' }, { executorId: 'dev-1', storage, now }),
    ).toEqual({ displayName: 'Legacy CLI Model', iconKind: 'other' });
    expect(
      resolveCachedModelDisplay('cn:user-2', { agentKind: 'claude-code', model: 'claude-opus-5-5', providerId: 'anthropic' }, { executorId: 'dev-1', storage, now }),
    ).toBeNull();
  });

  it('enforces remote trust TTL, retains unexpired offline peers, and drops revoked remotes without resurrection', () => {
    const storage = createMemoryStorage();
    const fetchedAt = 100_000;
    const remoteRoute = { agentKind: 'claude-code', model: 'grok-4', providerId: 'xai', agentDeviceId: 'dev-2' };

    recordRunnerMetaModelNames('cn:u-remote', makeRunnerMeta({ deviceId: 'dev-1', remoteFetchedAt: fetchedAt }), {
      storage,
      now: fetchedAt,
    });

    expect(
      resolveCachedModelDisplay('cn:u-remote', remoteRoute, {
        executorId: 'dev-1',
        storage,
        now: fetchedAt + REMOTE_MODEL_NAME_TRUST_TTL_MS - 1,
      }),
    ).toEqual({ displayName: 'Grok 4', iconKind: 'xai', expiresAt: fetchedAt + REMOTE_MODEL_NAME_TRUST_TTL_MS });

    expect(
      resolveCachedModelDisplay('cn:u-remote', remoteRoute, {
        executorId: 'dev-1',
        storage,
        now: fetchedAt + REMOTE_MODEL_NAME_TRUST_TTL_MS,
      }),
    ).toBeNull();

    recordRunnerMetaModelNames(
      'cn:u-remote',
      {
        deviceId: 'dev-1',
        workdirs: [],
        agents: [{ id: 'claude-code', name: 'Claude Code' }],
        providers: [],
        remoteCatalogs: [{ deviceId: 'dev-2', deviceName: 'Mac Studio', offline: true, fetchedAt: fetchedAt + 60_000, providers: [], pluginEngines: [] }],
      },
      { storage, now: fetchedAt + 60_000, replaceRemoteCatalogs: true },
    );
    expect(
      resolveCachedModelDisplay('cn:u-remote', remoteRoute, { executorId: 'dev-1', storage, now: fetchedAt + 60_000 }),
    ).toEqual({ displayName: 'Grok 4', iconKind: 'xai', expiresAt: fetchedAt + REMOTE_MODEL_NAME_TRUST_TTL_MS });

    recordRunnerMetaModelNames('cn:u-remote', makeRunnerMeta({ deviceId: 'dev-1', includeRemote: false }), {
      storage,
      now: fetchedAt + 1_000,
      replaceRemoteCatalogs: true,
    });
    recordRunnerMetaModelNames('cn:u-remote', makeRunnerMeta({ deviceId: 'dev-1', remoteFetchedAt: fetchedAt }), {
      storage,
      now: fetchedAt + 1_500,
      fromCacheHydration: true,
    });
    expect(
      resolveCachedModelDisplay('cn:u-remote', remoteRoute, { executorId: 'dev-1', storage, now: fetchedAt + 1_500 }),
    ).toBeNull();

    const staleCatalog = buildModelPickerCatalog(makeRunnerMeta({ deviceId: 'dev-1', remoteFetchedAt: fetchedAt }));
    const remoteItem = staleCatalog.allItems.find((i) => i.agentDeviceId === 'dev-2')!;
    const staleResolved = resolveSelectedModel({ itemId: remoteItem.id, harness: 'claude-code', effort: 'high', speed: false }, staleCatalog)!;
    expect(recordResolvedModelDisplay('cn:u-remote', staleResolved, { executorId: 'dev-1', storage, now: fetchedAt + 2_000 })).toBe(false);
    expect(resolveCachedModelDisplay('cn:u-remote', remoteRoute, { executorId: 'dev-1', storage, now: fetchedAt + 2_000 })).toBeNull();
  });

  it('handles prototype-named model IDs safely and records local resolved selections with subscriber notifications', () => {
    const storage = createMemoryStorage();
    const listener = vi.fn();
    const unsub = subscribeModelNameCache('global:u-sub:org-1', listener);

    const protoMeta: RunnerMetaResponse = {
      deviceId: 'dev-proto',
      workdirs: [],
      agents: [{ id: 'claude-code', name: 'Claude Code' }],
      providers: [
        makeProvider({
          id: 'custom',
          models: {
            'claude-code': [
              { id: 'constructor', name: 'constructor', efforts: [] },
              { id: '__proto__', name: 'Proto Model', efforts: [] },
            ],
          },
        }),
      ],
    };
    expect(() => recordRunnerMetaModelNames('cn:u-proto', protoMeta, { storage })).not.toThrow();
    expect(resolveCachedModelDisplay('cn:u-proto', { agentKind: 'claude-code', model: 'constructor', providerId: 'custom' }, { executorId: 'dev-proto', storage })).toEqual({
      displayName: 'constructor',
      iconKind: 'other',
    });
    expect(resolveCachedModelDisplay('cn:u-proto', { agentKind: 'claude-code', model: '__proto__', providerId: 'custom' }, { executorId: 'dev-proto', storage })).toEqual({
      displayName: 'Proto Model',
      iconKind: 'other',
    });

    const catalog = buildModelPickerCatalog(makeRunnerMeta({ deviceId: 'dev-1' }));
    const item = catalog.allItems.find((i) => i.modelId === 'claude-opus-5-5')!;
    const resolved = resolveSelectedModel({ itemId: item.id, harness: 'claude-code', effort: 'high', speed: false }, catalog)!;
    expect(recordResolvedModelDisplay('global:u-sub:org-1', resolved, { executorId: 'dev-1', storage })).toBe(true);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(resolveCachedModelDisplay('global:u-sub', { agentKind: 'claude-code', model: 'claude-opus-5-5', providerId: 'anthropic' }, { executorId: 'dev-1', storage })).toEqual({
      displayName: 'Claude Opus 5.5',
      iconKind: 'anthropic',
    });
    unsub();
  });

  it('caps device and model entry counts stably without rewriting identical oversized catalogs', () => {
    const backing = createMemoryStorage();
    const setItemSpy = vi.fn((k: string, v: string) => backing.setItem(k, v));
    const storage: Storage = { ...backing, getItem: (k) => backing.getItem(k), setItem: setItemSpy, removeItem: (k) => backing.removeItem(k), key: (i) => backing.key(i), get length() { return backing.length; } };

    for (let d = 0; d < MAX_CACHED_DEVICES + 3; d += 1) {
      recordRunnerMetaModelNames('cn:u-cap', makeRunnerMeta({ deviceId: `dev-${d}`, includeRemote: false }), { storage });
    }
    expect(resolveCachedModelDisplay('cn:u-cap', { agentKind: 'claude-code', model: 'claude-opus-5-5', providerId: 'anthropic' }, { executorId: 'dev-0', storage })).toBeNull();
    expect(resolveCachedModelDisplay('cn:u-cap', { agentKind: 'claude-code', model: 'claude-opus-5-5', providerId: 'anthropic' }, { executorId: `dev-${MAX_CACHED_DEVICES + 2}`, storage })).not.toBeNull();

    setItemSpy.mockClear();
    const bigMeta: RunnerMetaResponse = {
      deviceId: 'dev-big',
      workdirs: [],
      agents: [{ id: 'claude-code', name: 'Claude Code' }],
      providers: [
        makeProvider({
          id: 'bulk',
          models: {
            'claude-code': Array.from({ length: MAX_MODEL_ENTRIES + 10 }, (_, idx) => ({
              id: `model-${idx}`,
              name: `Model ${idx}`,
              efforts: [],
            })),
          },
        }),
      ],
    };
    expect(recordRunnerMetaModelNames('cn:u-big', bigMeta, { storage })).toBe(true);
    expect(setItemSpy).toHaveBeenCalledTimes(1);
    expect(recordRunnerMetaModelNames('cn:u-big', bigMeta, { storage })).toBe(false);
    expect(setItemSpy).toHaveBeenCalledTimes(1);

    const longModels = Array.from({ length: 250 }, (_, idx) => ({
      id: `very-long-model-slug-${idx}-${'x'.repeat(30)}`,
      name: `Human Readable Long Model Name ${idx} ${'Y'.repeat(40)}`,
      efforts: [],
    }));
    for (let d = 0; d < 10; d += 1) {
      recordRunnerMetaModelNames(
        'cn:u-budget',
        { deviceId: `dev-${d}`, workdirs: [], agents: [{ id: 'claude-code', name: 'Claude Code' }], providers: [makeProvider({ id: `prov-${d}`, models: { 'claude-code': longModels } })] },
        { storage },
      );
    }
    expect(storage.getItem(modelNameCacheStorageKey('cn:u-budget')!)!.length).toBeLessThanOrEqual(MAX_SERIALIZED_CACHE_CHARS + 128);
  });

  it('skips malformed non-array model lists and keeps cached provider names across capability-only refreshes', () => {
    const storage = createMemoryStorage();
    recordRunnerMetaModelNames('cn:u-safe', makeRunnerMeta({ deviceId: 'dev-1', opusLabel: 'Opus Provider', includeRemote: false }), { storage });
    const malformed = {
      deviceId: 'dev-1',
      workdirs: [],
      agents: [{ id: 'claude-code', name: 'Claude Code' }],
      agentCapabilities: {
        'claude-code': { availableModels: [{ id: 'claude-opus-5-5', label: 'Opus CLI', efforts: [] }] },
        codex: { availableModels: { bad: true } },
      },
      providers: [makeProvider({ id: 'anthropic', models: { codex: { bad: true } as unknown as [] } })],
    } as unknown as RunnerMetaResponse;
    expect(() => recordRunnerMetaModelNames('cn:u-safe', malformed, { storage })).not.toThrow();
    expect(resolveCachedModelDisplay('cn:u-safe', { agentKind: 'claude-code', model: 'claude-opus-5-5' }, { executorId: 'dev-1', storage })).toEqual({
      displayName: 'Opus Provider',
      iconKind: 'anthropic',
    });
  });

  it('integrates with account sign-out locking, invalidation generations, and central store cleanup', () => {
    const storage = createMemoryStorage();
    const scopeA = 'cn:u-a';
    const scopeB = 'cn:u-b';
    const keyA = modelNameCacheStorageKey(scopeA)!;
    const keyB = modelNameCacheStorageKey(scopeB)!;

    const preLogoutGens = readModelNameInvalidationGenerations(scopeA, storage);
    recordRunnerMetaModelNames(scopeA, makeRunnerMeta(), { storage, expectedGenerations: preLogoutGens });
    recordRunnerMetaModelNames(scopeB, makeRunnerMeta(), { storage });

    beginAccountStoreSignOut(scopeA);
    invalidateAccountStores(scopeA, { storage });
    expect(recordRunnerMetaModelNames(scopeA, makeRunnerMeta(), { storage })).toBe(false);
    expect(storage.getItem(keyA)).toBeNull();
    endAccountStoreSignOut(scopeA);
    expect(storage.getItem(keyB)).not.toBeNull();

    storage.setItem('nara_local_cache_invalidation_v1', JSON.stringify({ [scopeA]: 1, [scopeB]: 1 }));
    expect(recordRunnerMetaModelNames(scopeA, makeRunnerMeta(), { storage, expectedGenerations: preLogoutGens })).toBe(false);
    expect(resolveCachedModelDisplay(scopeB, { agentKind: 'claude-code', model: 'claude-opus-5-5', providerId: 'anthropic' }, { executorId: 'dev-1', storage })).toBeNull();

    const postLogoutGens = readModelNameInvalidationGenerations(scopeA, storage);
    expect(recordRunnerMetaModelNames(scopeA, makeRunnerMeta(), { storage, expectedGenerations: postLogoutGens })).toBe(true);
    clearAllScopedModelNameCache(storage, { onlyIfStale: true });
    expect(storage.getItem(keyB)).toBeNull();
    expect(storage.getItem(keyA)).not.toBeNull();

    clearScopedModelNameCache(scopeA, storage);
    expect(storage.getItem(keyA)).toBeNull();
  });

  it('queues runner records emitted before installModelNameCatalog and drops invalidated or cleared scopes on replay', async () => {
    // reset-modules: catalog helpers live in module state with no uninstall hook
    vi.resetModules();
    const shellCache = await import('./modelNameCache');
    const scoped = await import('./scopedStorage');
    const catalog = await import('@cindy/model-providers');
    const storage = createMemoryStorage();
    const route = { agentKind: 'claude-code', model: 'claude-opus-5-5', providerId: 'anthropic' };
    const resolve = (scope: string) => shellCache.resolveCachedModelDisplay(scope, route, { executorId: 'dev-1', storage });

    expect(shellCache.recordRunnerMetaModelNames('cn:u-early', makeRunnerMeta({ opusLabel: 'Opus Early' }), { storage })).toBe(false);
    expect(shellCache.recordRunnerMetaModelNames('cn:u-gone', makeRunnerMeta({ opusLabel: 'Opus Gone' }), { storage })).toBe(false);
    expect(shellCache.recordRunnerMetaModelNames('cn:u-cleared', makeRunnerMeta({ opusLabel: 'Opus Cleared' }), { storage })).toBe(false);

    storage.setItem('nara_local_cache_invalidation_v1', JSON.stringify({ 'cn:u-gone': 1 }));
    scoped.invalidateAccountStores('cn:u-cleared', { storage });

    shellCache.installModelNameCatalog({
      catalogModelIdCandidates: catalog.catalogModelIdCandidates,
      unifiedModelEntries: catalog.unifiedModelEntries,
      unifiedModelKeyId: catalog.unifiedModelKeyId,
    });

    expect(resolve('cn:u-early')).toEqual({ displayName: 'Opus Early', iconKind: 'anthropic' });
    expect(resolve('cn:u-gone')).toBeNull();
    expect(resolve('cn:u-cleared')).toBeNull();
    expect(storage.getItem(shellCache.modelNameCacheStorageKey('cn:u-gone')!)).toBeNull();
  });

  it('serves in-memory fallback after QuotaExceededError and retains host-routed harness names', () => {
    const backing = createMemoryStorage();
    let failWrites = false;
    const quotaStorage: Storage = {
      getItem: (k) => backing.getItem(k),
      setItem: (k, v) => {
        if (failWrites) throw new Error('QuotaExceededError');
        backing.setItem(k, v);
      },
      removeItem: (k) => backing.removeItem(k),
      clear: () => backing.clear(),
      key: (i) => backing.key(i),
      get length() {
        return backing.length;
      },
    };

    const meta = makeRunnerMeta({ opusLabel: 'Opus Old', includeRemote: false });
    meta.pluginEngines = [
      {
        key: 'grok-harness:grok',
        providerId: 'acp-plugin:grok-harness:grok',
        name: 'Relay Harness',
        availability: { state: 'available' },
        hostModelRouting: { protocols: ['openai-responses'] },
        models: [],
        permissionModes: [{ id: 'ask', displayName: 'Ask' }],
        defaultPermissionMode: 'ask',
      },
    ];
    expect(recordRunnerMetaModelNames('cn:u-quota', meta, { storage: quotaStorage })).toBe(true);
    expect(resolveCachedModelDisplay('cn:u-quota', { agentKind: 'acp', model: 'default', providerId: 'acp-plugin:grok-harness:grok' }, { executorId: 'dev-1', storage: quotaStorage })).toEqual({
      displayName: 'Relay Harness',
      iconKind: 'other',
    });

    failWrites = true;
    expect(recordRunnerMetaModelNames('cn:u-quota', makeRunnerMeta({ opusLabel: 'Opus New' }), { storage: quotaStorage })).toBe(true);
    expect(resolveCachedModelDisplay('cn:u-quota', { agentKind: 'claude-code', model: 'claude-opus-5-5', providerId: 'anthropic' }, { executorId: 'dev-1', storage: quotaStorage })).toEqual({
      displayName: 'Opus New',
      iconKind: 'anthropic',
    });

    clearScopedModelNameCache('cn:u-quota', quotaStorage);
    expect(resolveCachedModelDisplay('cn:u-quota', { agentKind: 'claude-code', model: 'claude-opus-5-5', providerId: 'anthropic' }, { executorId: 'dev-1', storage: quotaStorage })).toBeNull();
  });
});
