/**
 * 测试价值
 * - 生产入口与可观察结果：通过公开入口 `recordRunnerMetaModelNames`、`recordResolvedModelDisplay`、
 *   `resolveCachedModelDisplay`、`subscribeModelNameCache`、`clearScopedModelNameCache` 与
 *   `clearAllScopedModelNameCache`，验证 Nara 浏览器本地模型名缓存在新建会话/重载/离线等目录未就绪场景下
 *   可同步返回按执行设备隔离的人类可读名称与品牌图标，遵守远端目录信任窗口与撤销语义、抵御原型键与满配额抖动，
 *   并在切号或登出后严格隔离清理。
 * - Bug／规则依据：新建会话在 `creationPending` 或页面重载目录未加载时，输入框模型选择器回退展示原始 slug（如 `claude-opus-5-5`）；同时满足 `engineering-conventions.md` 缓存隔离/写入稳定性与 `remote-and-mobile-adaptation.md` 远端目录失效边界。
 * - 现有覆盖缺口：`modelPicker.test.ts` 仅验证无缓存时的 `formatFallbackModelDisplay`，未覆盖浏览器本地缓存的设备隔离、远端目录过期/撤销、原型属性名安全、跨 Tab 过期写入拦截、配额满降级与上限稳定性。
 * - 最小失败输入：自定义模型 ID 为 `constructor`、双设备同名模型不同标签、远端目录超时/撤销、登出后旧代次写入、已有持久化记录时 `QuotaExceededError`、以及 501 条模型的重复刷新。
 * - 目录函数晚到：Thin Shell 不再打包模型目录，`unifiedModelEntries` 等由 UI 包经 `installModelNameCatalog` 交入。
 *   Shell 在 UI 包下载期间就开始水合，此前到达的 `recordRunnerMetaModelNames` 必须留到目录就绪后按原顺序补记，
 *   且期间发生的登出／失效代次递增仍要拦住它。最小失败输入：未安装目录时记录两个账号，其中一个随后失效。
 * - tier：unit（纯内存 fake Storage，无网络或 DOM 依赖）
 */
// The UI bundle hands the model catalog helpers to the Thin Shell's name cache on load.
import './modelNameCatalog';
import { describe, expect, it, vi } from 'vitest';
import type { ProviderView } from '@cindy/model-providers';
import {
  MAX_PROVIDER_MODEL_ENTRIES,
  MAX_SERIALIZED_CACHE_CHARS,
  REMOTE_MODEL_NAME_TRUST_TTL_MS,
  beginModelNameCacheSignOut,
  clearAllScopedModelNameCache,
  clearScopedModelNameCache,
  endModelNameCacheSignOut,
  modelNameCacheStorageKey,
  readModelNameInvalidationGenerations,
  recordCatalogModelNames,
  recordResolvedModelDisplay,
  recordRunnerMetaModelNames,
  resolveCachedModelDisplay,
  subscribeModelNameCache,
} from './modelNameCache';
import { buildModelPickerCatalog, resolveSelectedModel } from './modelPicker';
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
          {
            id: 'claude-opus-5-5',
            label: 'claude-opus-5-5',
            efforts: ['medium', 'high'],
          },
          {
            id: 'legacy-cli-model',
            label: 'Legacy CLI Model',
            efforts: [],
          },
        ],
      },
    },
    providers: [
      makeProvider({
        id: 'anthropic',
        name: 'Anthropic',
        models: {
          'claude-code': [
            {
              id: 'claude-opus-5-5',
              name: opusLabel,
              group: 'anthropic',
              efforts: ['medium', 'high'],
              defaultEnabled: true,
            },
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
            {
              id: 'codex/gpt-5.4',
              name: 'GPT-5.4',
              group: 'gpt',
              efforts: ['medium', 'high'],
              defaultEnabled: true,
            },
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
              providersFetchedAt: remoteFetchedAt,
              providers: [
                makeProvider({
                  id: 'xai',
                  name: 'xAI',
                  remoteInvocationEnabled: true,
                  models: {
                    'claude-code': [
                      {
                        id: 'grok-4',
                        name: 'Grok 4',
                        group: 'grok',
                        efforts: ['medium', 'high'],
                        defaultEnabled: true,
                      },
                    ],
                  },
                }),
              ],
            },
          ],
  };
}

describe('modelNameCache', () => {
  it('persists provider, remote, plugin, and alias model display names and isolates accounts and execution devices', () => {
    const storage = createMemoryStorage();
    const now = 100_000;

    expect(
      recordRunnerMetaModelNames('cn:user-1', makeRunnerMeta({ deviceId: 'dev-1', opusLabel: 'Opus on MacBook', remoteFetchedAt: now }), {
        storage,
        now,
      }),
    ).toBe(true);
    // Repeated identical record is a no-op (no unnecessary localStorage churn).
    expect(
      recordRunnerMetaModelNames('cn:user-1', makeRunnerMeta({ deviceId: 'dev-1', opusLabel: 'Opus on MacBook', remoteFetchedAt: now }), {
        storage,
        now,
      }),
    ).toBe(false);

    // Runner B publishes a different label for the same provider + model ID.
    expect(
      recordRunnerMetaModelNames('cn:user-1', makeRunnerMeta({ deviceId: 'dev-2', opusLabel: 'Opus on Studio', includeRemote: false }), {
        storage,
        now,
      }),
    ).toBe(true);

    // Each runner strictly resolves its own label, including across org-qualified scopes.
    expect(
      resolveCachedModelDisplay(
        'cn:user-1:org-abc',
        { agentKind: 'claude-code', model: 'claude-opus-5-5', providerId: 'anthropic' },
        { executorId: 'dev-1', storage, now },
      ),
    ).toEqual({ displayName: 'Opus on MacBook', iconKind: 'anthropic' });
    expect(
      resolveCachedModelDisplay(
        'cn:user-1:org-abc',
        { agentKind: 'claude-code', model: 'claude-opus-5-5', providerId: 'anthropic' },
        { executorId: 'dev-2', storage, now },
      ),
    ).toEqual({ displayName: 'Opus on Studio', iconKind: 'anthropic' });
    // An uncached runner does NOT inherit another runner's custom label.
    expect(
      resolveCachedModelDisplay(
        'cn:user-1',
        { agentKind: 'claude-code', model: 'claude-opus-5-5', providerId: 'anthropic' },
        { executorId: 'dev-3', storage, now },
      ),
    ).toBeNull();

    // `[1m]` long-context variant and missing providerId resolve within the same device.
    expect(
      resolveCachedModelDisplay(
        'cn:user-1',
        { agentKind: 'claude-code', model: 'claude-opus-5-5[1m]', providerId: 'anthropic' },
        { executorId: 'dev-1', storage, now },
      ),
    ).toEqual({ displayName: 'Opus on MacBook', iconKind: 'anthropic' });
    expect(
      resolveCachedModelDisplay(
        'cn:user-1',
        { agentKind: 'claude-code', model: 'claude-opus-5-5', providerId: null },
        { executorId: 'dev-1', storage, now },
      ),
    ).toEqual({ displayName: 'Opus on MacBook', iconKind: 'anthropic' });

    // `modelIdRewrite.stripPrefix` stores both wire id (`codex/gpt-5.4`) and stripped id (`gpt-5.4`).
    expect(
      resolveCachedModelDisplay(
        'cn:user-1',
        { agentKind: 'codex', model: 'codex/gpt-5.4', providerId: 'xd' },
        { executorId: 'dev-1', storage, now },
      ),
    ).toEqual({ displayName: 'GPT-5.4', iconKind: 'openai' });
    expect(
      resolveCachedModelDisplay(
        'cn:user-1',
        { agentKind: 'codex', model: 'gpt-5.4', providerId: 'xd' },
        { executorId: 'dev-1', storage, now },
      ),
    ).toEqual({ displayName: 'GPT-5.4', iconKind: 'openai' });

    // Plugin engine `default` models stay strictly isolated per plugin providerId.
    expect(
      resolveCachedModelDisplay(
        'cn:user-1',
        { agentKind: 'acp', model: 'default', providerId: 'acp-plugin:antigravity:agy' },
        { executorId: 'dev-1', storage, now },
      ),
    ).toEqual({ displayName: 'Antigravity Auto', iconKind: 'antigravity' });
    expect(
      resolveCachedModelDisplay(
        'cn:user-1',
        { agentKind: 'acp', model: 'default', providerId: 'acp-plugin:cursor:agent' },
        { executorId: 'dev-1', storage, now },
      ),
    ).toEqual({ displayName: 'Cursor Agent', iconKind: 'other' });
    expect(
      resolveCachedModelDisplay(
        'cn:user-1',
        { agentKind: 'acp', model: 'default', providerId: 'acp-plugin:unknown:engine' },
        { executorId: 'dev-1', storage, now },
      ),
    ).toBeNull();
    expect(
      resolveCachedModelDisplay(
        'cn:user-1',
        { agentKind: 'acp', model: 'gemini-4-neon', providerId: 'acp-plugin:antigravity:agy' },
        { executorId: 'dev-1', storage, now },
      ),
    ).toEqual({ displayName: 'Gemini 4 Neon', iconKind: 'gemini' });

    // Low-priority agentCapabilities supply labels for unknown models without clobbering provider names.
    expect(
      resolveCachedModelDisplay(
        'cn:user-1',
        { agentKind: 'claude-code', model: 'legacy-cli-model' },
        { executorId: 'dev-1', storage, now },
      ),
    ).toEqual({ displayName: 'Legacy CLI Model', iconKind: 'other' });

    // Different account is strictly isolated.
    expect(
      resolveCachedModelDisplay(
        'cn:user-2',
        { agentKind: 'claude-code', model: 'claude-opus-5-5', providerId: 'anthropic' },
        { executorId: 'dev-1', storage, now },
      ),
    ).toBeNull();
  });

  it('expires remote model labels with their source trust window and removes them on confirmed revocation', () => {
    const storage = createMemoryStorage();
    const fetchedAt = 100_000;

    recordRunnerMetaModelNames('cn:u-remote', makeRunnerMeta({ deviceId: 'dev-1', remoteFetchedAt: fetchedAt }), {
      storage,
      now: fetchedAt,
    });

    // Trusted within 5-minute window.
    expect(
      resolveCachedModelDisplay(
        'cn:u-remote',
        { agentKind: 'claude-code', model: 'grok-4', providerId: 'xai', agentDeviceId: 'dev-2' },
        { executorId: 'dev-1', storage, now: fetchedAt + REMOTE_MODEL_NAME_TRUST_TTL_MS - 1 },
      ),
    ).toEqual({
      displayName: 'Grok 4',
      iconKind: 'xai',
      expiresAt: fetchedAt + REMOTE_MODEL_NAME_TRUST_TTL_MS,
    });

    // Expired once the trust window elapses.
    expect(
      resolveCachedModelDisplay(
        'cn:u-remote',
        { agentKind: 'claude-code', model: 'grok-4', providerId: 'xai', agentDeviceId: 'dev-2' },
        { executorId: 'dev-1', storage, now: fetchedAt + REMOTE_MODEL_NAME_TRUST_TTL_MS },
      ),
    ).toBeNull();

    // Temporarily offline active share keeps unexpired display-only labels at their original deadline.
    recordRunnerMetaModelNames(
      'cn:u-remote',
      {
        deviceId: 'dev-1',
        workdirs: [],
        agents: [{ id: 'claude-code', name: 'Claude Code' }],
        providers: [],
        remoteCatalogs: [
          {
            deviceId: 'dev-2',
            deviceName: 'Mac Studio',
            offline: true,
            fetchedAt: fetchedAt + 60_000,
            providers: [],
            pluginEngines: [],
          },
        ],
      },
      { storage, now: fetchedAt + 60_000, replaceRemoteCatalogs: true },
    );
    expect(
      resolveCachedModelDisplay(
        'cn:u-remote',
        { agentKind: 'claude-code', model: 'grok-4', providerId: 'xai', agentDeviceId: 'dev-2' },
        { executorId: 'dev-1', storage, now: fetchedAt + 60_000 },
      ),
    ).toEqual({
      displayName: 'Grok 4',
      iconKind: 'xai',
      expiresAt: fetchedAt + REMOTE_MODEL_NAME_TRUST_TTL_MS,
    });

    // Confirmed revocation (`replaceRemoteCatalogs: true` with empty `remoteCatalogs`) drops remote immediately
    // and blocks an older IndexedDB hydration (`fromCacheHydration: true`) from restoring it.
    recordRunnerMetaModelNames(
      'cn:u-remote',
      makeRunnerMeta({ deviceId: 'dev-1', includeRemote: false }),
      { storage, now: fetchedAt + 1_000, replaceRemoteCatalogs: true },
    );
    recordRunnerMetaModelNames(
      'cn:u-remote',
      makeRunnerMeta({ deviceId: 'dev-1', remoteFetchedAt: fetchedAt }),
      { storage, now: fetchedAt + 1_500, fromCacheHydration: true },
    );
    expect(
      resolveCachedModelDisplay(
        'cn:u-remote',
        { agentKind: 'claude-code', model: 'grok-4', providerId: 'xai', agentDeviceId: 'dev-2' },
        { executorId: 'dev-1', storage, now: fetchedAt + 1_500 },
      ),
    ).toBeNull();

    // Submitting a stale remote `ResolvedModelSelection` after revocation/expiry MUST NOT resurrect or extend trust.
    const staleCatalog = buildModelPickerCatalog(
      makeRunnerMeta({ deviceId: 'dev-1', remoteFetchedAt: fetchedAt }),
    );
    const remoteItem = staleCatalog.allItems.find((i) => i.agentDeviceId === 'dev-2')!;
    const staleResolved = resolveSelectedModel(
      { itemId: remoteItem.id, harness: 'claude-code', effort: 'high', speed: false },
      staleCatalog,
    )!;
    expect(
      recordResolvedModelDisplay('cn:u-remote', staleResolved, {
        executorId: 'dev-1',
        storage,
        now: fetchedAt + 2_000,
      }),
    ).toBe(false);
    expect(
      resolveCachedModelDisplay(
        'cn:u-remote',
        { agentKind: 'claude-code', model: 'grok-4', providerId: 'xai', agentDeviceId: 'dev-2' },
        { executorId: 'dev-1', storage, now: fetchedAt + 2_000 },
      ),
    ).toBeNull();

    // Separate provider vs plugin expiry deadlines: a newer plugin refresh stays valid after an older provider snapshot expires.
    const provTs = 200_000;
    const pluginTs = 260_000;
    recordRunnerMetaModelNames(
      'cn:u-split',
      {
        deviceId: 'dev-1',
        workdirs: [],
        agents: [{ id: 'claude-code', name: 'Claude Code' }],
        providers: [],
        remoteCatalogs: [
          {
            deviceId: 'dev-2',
            deviceName: 'Studio',
            fetchedAt: provTs,
            providersFetchedAt: provTs,
            pluginsFetchedAt: pluginTs,
            providers: [
              makeProvider({
                id: 'xai',
                name: 'xAI',
                remoteInvocationEnabled: true,
                models: {
                  'claude-code': [{ id: 'grok-4', name: 'Grok 4', group: 'grok', efforts: [] }],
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
                models: [{ id: 'gemini-4-neon', displayName: 'Gemini 4 Neon', efforts: [] }],
                permissionModes: [{ id: 'ask', displayName: 'Ask' }],
                defaultPermissionMode: 'ask',
              },
            ],
          },
        ],
      },
      { storage, now: pluginTs },
    );
    const afterProvExpiry = provTs + REMOTE_MODEL_NAME_TRUST_TTL_MS + 1;
    expect(
      resolveCachedModelDisplay(
        'cn:u-split',
        { agentKind: 'claude-code', model: 'grok-4', providerId: 'xai', agentDeviceId: 'dev-2' },
        { executorId: 'dev-1', storage, now: afterProvExpiry },
      ),
    ).toBeNull();
    expect(
      resolveCachedModelDisplay(
        'cn:u-split',
        {
          agentKind: 'acp',
          model: 'gemini-4-neon',
          providerId: 'acp-plugin:antigravity:agy',
          agentDeviceId: 'dev-2',
        },
        { executorId: 'dev-1', storage, now: afterProvExpiry },
      ),
    ).toEqual({
      displayName: 'Gemini 4 Neon',
      iconKind: 'gemini',
      expiresAt: pluginTs + REMOTE_MODEL_NAME_TRUST_TTL_MS,
    });
  });

  it('does not substitute another provider label on explicit provider miss, rejects mismatched deviceId, and bounds serialized size', () => {
    const storage = createMemoryStorage();
    recordRunnerMetaModelNames(
      'cn:u-iso',
      {
        deviceId: 'dev-1',
        workdirs: [],
        agents: [{ id: 'claude-code', name: 'Claude Code' }],
        providers: [
          makeProvider({
            id: 'provider-b',
            name: 'Provider B',
            models: {
              'claude-code': [{ id: 'shared-slug', name: 'Provider B Custom', efforts: [] }],
            },
          }),
        ],
      },
      { storage },
    );
    // Explicit provider A misses and MUST NOT display Provider B's label.
    expect(
      resolveCachedModelDisplay(
        'cn:u-iso',
        { agentKind: 'claude-code', model: 'shared-slug', providerId: 'provider-a' },
        { executorId: 'dev-1', storage },
      ),
    ).toBeNull();
    // Mismatched meta.deviceId vs explicit opts.deviceId is rejected.
    expect(
      recordRunnerMetaModelNames('cn:u-iso', makeRunnerMeta({ deviceId: 'dev-1' }), {
        deviceId: 'dev-2',
        storage,
      }),
    ).toBe(false);

    // Account-wide serialized size budget caps multi-runner caches under MAX_SERIALIZED_CACHE_CHARS.
    const longModels = Array.from({ length: 250 }, (_, idx) => ({
      id: `very-long-model-identifier-slug-${idx}-${'x'.repeat(30)}`,
      name: `Human Readable Long Model Display Name ${idx} ${'Y'.repeat(40)}`,
      efforts: [],
    }));
    for (let d = 0; d < 12; d += 1) {
      recordRunnerMetaModelNames(
        'cn:u-budget',
        {
          deviceId: `dev-${d}`,
          workdirs: [],
          agents: [{ id: 'claude-code', name: 'Claude Code' }],
          providers: [
            makeProvider({
              id: `prov-${d}`,
              name: `Prov ${d}`,
              models: { 'claude-code': longModels },
            }),
          ],
        },
        { storage },
      );
    }
    const raw = storage.getItem(modelNameCacheStorageKey('cn:u-budget')!);
    expect(raw).not.toBeNull();
    expect(raw!.length).toBeLessThanOrEqual(MAX_SERIALIZED_CACHE_CHARS);
  });

  it('handles prototype-named model IDs like constructor and __proto__ as plain data without throwing', () => {
    const storage = createMemoryStorage();
    const meta: RunnerMetaResponse = {
      deviceId: 'dev-proto',
      workdirs: [],
      agents: [{ id: 'claude-code', name: 'Claude Code' }],
      providers: [
        makeProvider({
          id: 'custom',
          name: 'Custom',
          models: {
            'claude-code': [
              { id: 'constructor', name: 'constructor', efforts: [] },
              { id: '__proto__', name: 'Proto Model', efforts: [] },
              { id: 'toString', name: 'ToString Model', efforts: [] },
            ],
          },
        }),
      ],
    };

    expect(() =>
      recordRunnerMetaModelNames('cn:u-proto', meta, { storage }),
    ).not.toThrow();
    expect(
      resolveCachedModelDisplay(
        'cn:u-proto',
        { agentKind: 'claude-code', model: 'constructor', providerId: 'custom' },
        { executorId: 'dev-proto', storage },
      ),
    ).toEqual({ displayName: 'constructor', iconKind: 'other' });
    expect(
      resolveCachedModelDisplay(
        'cn:u-proto',
        { agentKind: 'claude-code', model: '__proto__', providerId: 'custom' },
        { executorId: 'dev-proto', storage },
      ),
    ).toEqual({ displayName: 'Proto Model', iconKind: 'other' });
  });

  it('records submitted ResolvedModelSelection and ModelPickerCatalog and notifies scope subscribers', () => {
    const storage = createMemoryStorage();
    const listener = vi.fn();
    const unsub = subscribeModelNameCache('global:u-sub:org-1', listener);

    const catalog = buildModelPickerCatalog(makeRunnerMeta({ deviceId: 'dev-1' }));
    const item = catalog.allItems.find((i) => i.modelId === 'claude-opus-5-5')!;
    const resolved = resolveSelectedModel(
      { itemId: item.id, harness: 'claude-code', effort: 'high', speed: false },
      catalog,
    )!;

    expect(
      recordResolvedModelDisplay('global:u-sub:org-1', resolved, { executorId: 'dev-1', storage }),
    ).toBe(true);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(
      resolveCachedModelDisplay(
        'global:u-sub',
        { agentKind: 'claude-code', model: 'claude-opus-5-5', providerId: 'anthropic' },
        { executorId: 'dev-1', storage },
      ),
    ).toEqual({ displayName: 'Claude Opus 5.5', iconKind: 'anthropic' });

    expect(
      recordCatalogModelNames('global:u-sub', catalog, { deviceId: 'dev-1', storage }),
    ).toBe(true);
    expect(listener).toHaveBeenCalledTimes(2);

    unsub();
  });

  it('rejects queued stale-generation writes after cross-tab logout and preserves fresh re-login entries', () => {
    const storage = createMemoryStorage();
    const scopeA = 'cn:u-a';
    const scopeB = 'cn:u-b';
    const keyA = modelNameCacheStorageKey(scopeA)!;
    const keyB = modelNameCacheStorageKey(scopeB)!;

    const preLogoutGens = readModelNameInvalidationGenerations(scopeA, storage);
    recordRunnerMetaModelNames(scopeA, makeRunnerMeta(), { storage, expectedGenerations: preLogoutGens });
    recordRunnerMetaModelNames(scopeB, makeRunnerMeta(), { storage });

    // Writes while signing out are ignored.
    beginModelNameCacheSignOut(scopeA);
    clearScopedModelNameCache(scopeA, storage);
    expect(recordRunnerMetaModelNames(scopeA, makeRunnerMeta(), { storage })).toBe(false);
    expect(storage.getItem(keyA)).toBeNull();
    endModelNameCacheSignOut(scopeA);
    expect(storage.getItem(keyB)).not.toBeNull();

    // Leader bumps invalidation generation for scopeA; a queued follower write bound to preLogoutGens MUST be rejected.
    storage.setItem('nara_local_cache_invalidation_v1', JSON.stringify({ [scopeA]: 1, [scopeB]: 1 }));
    expect(
      recordRunnerMetaModelNames(scopeA, makeRunnerMeta(), {
        storage,
        expectedGenerations: preLogoutGens,
      }),
    ).toBe(false);
    expect(storage.getItem(keyA)).toBeNull();

    // Reads treat stale scopeB entry as empty without mutating storage.
    expect(
      resolveCachedModelDisplay(
        scopeB,
        { agentKind: 'claude-code', model: 'claude-opus-5-5', providerId: 'anthropic' },
        { executorId: 'dev-1', storage },
      ),
    ).toBeNull();
    expect(storage.getItem(keyB)).not.toBeNull();

    // Fresh re-login write for scopeA is stamped at gen 1 and survives onlyIfStale cleanup while stale scopeB is purged.
    const postLogoutGens = readModelNameInvalidationGenerations(scopeA, storage);
    expect(
      recordRunnerMetaModelNames(scopeA, makeRunnerMeta(), {
        storage,
        expectedGenerations: postLogoutGens,
      }),
    ).toBe(true);
    clearAllScopedModelNameCache(storage, { onlyIfStale: true });
    expect(storage.getItem(keyB)).toBeNull();
    expect(storage.getItem(keyA)).not.toBeNull();
  });

  it('holds runner records made before the UI bundle installs the catalog, applies them on install, and drops one that was invalidated meanwhile', async () => {
    // reset-modules: the installed catalog is module state with no uninstall; this case needs the cache as a page has it before the UI bundle loads
    vi.resetModules();
    const shellCache = await import('./modelNameCache');
    const catalog = await import('@cindy/model-providers');
    const storage = createMemoryStorage();
    const route = { agentKind: 'claude-code', model: 'claude-opus-5-5', providerId: 'anthropic' };
    const resolve = (scope: string) =>
      shellCache.resolveCachedModelDisplay(scope, route, { executorId: 'dev-1', storage });

    // The Thin Shell hydrates runner metadata while the UI bundle is still downloading.
    expect(
      shellCache.recordRunnerMetaModelNames(
        'cn:u-early',
        makeRunnerMeta({ deviceId: 'dev-1', opusLabel: 'Opus Early' }),
        { storage },
      ),
    ).toBe(false);
    expect(
      shellCache.recordRunnerMetaModelNames(
        'cn:u-gone',
        makeRunnerMeta({ deviceId: 'dev-1', opusLabel: 'Opus Gone' }),
        { storage },
      ),
    ).toBe(false);
    expect(resolve('cn:u-early')).toBeNull();

    // The second account is signed out (its invalidation generation moves on) before the UI loads.
    storage.setItem('nara_local_cache_invalidation_v1', JSON.stringify({ 'cn:u-gone': 1 }));

    shellCache.installModelNameCatalog({
      catalogModelIdCandidates: catalog.catalogModelIdCandidates,
      unifiedModelEntries: catalog.unifiedModelEntries,
      unifiedModelKeyId: catalog.unifiedModelKeyId,
    });

    expect(resolve('cn:u-early')).toEqual({ displayName: 'Opus Early', iconKind: 'anthropic' });
    expect(resolve('cn:u-gone')).toBeNull();
    expect(storage.getItem(shellCache.modelNameCacheStorageKey('cn:u-gone')!)).toBeNull();
  });

  it('serves the newer in-memory update when localStorage throws QuotaExceededError on an existing record', () => {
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

    // Initial write succeeds into localStorage.
    expect(
      recordRunnerMetaModelNames('cn:u-quota', makeRunnerMeta({ opusLabel: 'Opus Old' }), {
        storage: quotaStorage,
      }),
    ).toBe(true);

    // Subsequent write hits QuotaExceededError while old record remains in localStorage.
    failWrites = true;
    expect(
      recordRunnerMetaModelNames('cn:u-quota', makeRunnerMeta({ opusLabel: 'Opus New' }), {
        storage: quotaStorage,
      }),
    ).toBe(true);

    // Current tab reads the newer in-memory label instead of the stale persisted record.
    expect(
      resolveCachedModelDisplay(
        'cn:u-quota',
        { agentKind: 'claude-code', model: 'claude-opus-5-5', providerId: 'anthropic' },
        { executorId: 'dev-1', storage: quotaStorage },
      ),
    ).toEqual({ displayName: 'Opus New', iconKind: 'anthropic' });

    clearScopedModelNameCache('cn:u-quota', quotaStorage);
    expect(
      resolveCachedModelDisplay(
        'cn:u-quota',
        { agentKind: 'claude-code', model: 'claude-opus-5-5', providerId: 'anthropic' },
        { executorId: 'dev-1', storage: quotaStorage },
      ),
    ).toBeNull();
  });

  it('stays stable without rewriting localStorage when a catalog exceeds MAX_PROVIDER_MODEL_ENTRIES', () => {
    const backing = createMemoryStorage();
    const setItemSpy = vi.fn((k: string, v: string) => backing.setItem(k, v));
    const spyStorage: Storage = {
      getItem: (k) => backing.getItem(k),
      setItem: setItemSpy,
      removeItem: (k) => backing.removeItem(k),
      clear: () => backing.clear(),
      key: (i) => backing.key(i),
      get length() {
        return backing.length;
      },
    };

    const models = Array.from({ length: MAX_PROVIDER_MODEL_ENTRIES + 5 }, (_, idx) => ({
      id: `model-${idx}`,
      name: `Model ${idx}`,
      efforts: [],
    }));
    const bigMeta: RunnerMetaResponse = {
      deviceId: 'dev-big',
      workdirs: [],
      agents: [{ id: 'claude-code', name: 'Claude Code' }],
      providers: [
        makeProvider({
          id: 'bulk',
          name: 'Bulk',
          models: { 'claude-code': models },
        }),
      ],
    };

    expect(recordRunnerMetaModelNames('cn:u-big', bigMeta, { storage: spyStorage })).toBe(true);
    expect(setItemSpy).toHaveBeenCalledTimes(1);

    // Unchanged refresh of the exact same >500-model catalog must be a strict no-op (zero writes, no thrashing).
    expect(recordRunnerMetaModelNames('cn:u-big', bigMeta, { storage: spyStorage })).toBe(false);
    expect(setItemSpy).toHaveBeenCalledTimes(1);
    expect(
      resolveCachedModelDisplay(
        'cn:u-big',
        { agentKind: 'claude-code', model: 'model-0', providerId: 'bulk' },
        { executorId: 'dev-big', storage: spyStorage },
      ),
    ).toEqual({ displayName: 'Model 0', iconKind: 'other' });
  });

  it('keeps the name of a pure host-routed Harness a thread already runs on', () => {
    const storage = createMemoryStorage();
    const meta = makeRunnerMeta({ deviceId: 'dev-1', includeRemote: false });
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
    recordRunnerMetaModelNames('cn:user-1', meta, { storage, now: 100_000 });
    expect(
      buildModelPickerCatalog(meta).allItems.some((item) => item.providerId.includes('grok-harness')),
    ).toBe(false);
    expect(
      resolveCachedModelDisplay(
        'cn:user-1',
        { agentKind: 'acp', model: 'default', providerId: 'acp-plugin:grok-harness:grok' },
        { executorId: 'dev-1', storage, now: 100_000 },
      ),
    ).toEqual({ displayName: 'Relay Harness', iconKind: 'other' });
  });
});
