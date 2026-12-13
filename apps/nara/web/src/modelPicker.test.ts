/**
 * Tests for the Amp-style New Thread model picker catalog and selection logic.
 *
 * 测试价值
 * - 生产入口与可观察结果：通过公开入口 `buildModelPickerCatalog`、`selectionForItem`、
 *   `switchSelectionHarness`、`reconcileModelSelection`、`resolveSelectedModel` 验证模型列表分栏
 *   （仅收藏模型 + Antigravity 启用 Gemini 模型在主列表，其余归入 Other Models）、Harness/Effort/Speed
 *   随模型和引擎切换的联动，以及最终发往 `maker:create-session` 的 wireModelId/providerId。
 * - Bug／规则依据：runcindy.com 网页版新建任务模型优先选择器需求（仅选模型不选 Harness；主列表仅展示
 *   收藏 + 检测 Antigravity 插件已启用 Gemini 模型；下方按模型动态提供 Harness/Effort/Speed/Other Models）。
 * - 现有覆盖缺口：此前 Nara 仅有 `reconcileAgentSelection`，无 provider/favorites/plugin-engine 解析覆盖。
 * - 最小失败输入：包含重复收藏、bridge 前缀 wireModelId（`chatgpt/gpt-6.2-astra`）、Antigravity 插件启用
 *   单模型 `gemini-4-neon` + 不可用/隐藏插件、以及跨设备复合收藏键的 RunnerMetaResponse。
 * - tier：unit（纯函数，零网络/DOM 依赖，单文件耗时 < 10ms）。
 */
import { describe, expect, it } from 'vitest';
import { ANTIGRAVITY_MARK_DATA_URL, GOOGLE_GEMINI_MARK_DATA_URL } from '@cindy/maker-shared/branding';
import type { UnifiedModelEntry } from '@cindy/model-providers';
import { buildBuiltinHarnesses, buildPluginHarness, resolveDefaultEffort } from './modelPicker/items';
import { parseCapabilityModels } from './net/deviceConfig/parsers';
import {
  buildModelPickerCatalog,
  filterCatalogForThread,
  filterModelItems,
  findLastThreadModelSelectionForDir,
  formatFallbackModelDisplay,
  isPureHostRoutedPluginEngine,
  listedModelCatalog,
  matchThreadModelSelection,
  normalizePluginEngines,
  parseProviderListPayload,
  planThreadModelSwitch,
  reconcileModelSelection,
  resolveSelectedModel,
  selectionForItem,
  switchSelectionHarness,
  usesUnavailableSourceCopy,
} from './modelPicker';
import type { RunnerMetaResponse } from './types';

function makeBaseMeta(overrides: Partial<RunnerMetaResponse> = {}): RunnerMetaResponse {
  return {
    workdirs: ['/workspace/cindy'],
    agents: [
      { id: 'claude-code', name: 'Claude Code' },
      { id: 'codex', name: 'Codex' },
      { id: 'pi', name: 'Pi' },
    ],
    providers: [
      {
        id: 'anthropic',
        name: 'Claude',
        connected: true,
        agents: ['claude-code', 'codex', 'pi'],
        routing: {
          'claude-code': { wireProtocol: 'anthropic-messages' },
          codex: { wireProtocol: 'anthropic-messages' },
          pi: {},
        },
        models: {
          'claude-code': [
            {
              id: 'claude-opus-5-5',
              name: 'Opus 5.5',
              description: 'Feature work, best at front-end',
              group: 'anthropic',
              efforts: ['low', 'medium', 'high', 'max'],
              defaultEffort: 'medium',
              supportsFastMode: true,
              contextWindow: 200_000,
            },
            {
              id: 'claude-sonnet-4-5',
              name: 'Sonnet 4.5',
              group: 'anthropic',
              efforts: ['low', 'medium', 'high'],
              defaultEffort: 'medium',
              supportsFastMode: true,
              contextWindow: 200_000,
            },
          ],
          codex: [
            {
              id: 'claude-opus-5-5',
              name: 'Opus 5.5',
              group: 'anthropic',
              efforts: ['low', 'medium', 'high'],
              defaultEffort: 'medium',
              supportsFastMode: false,
              contextWindow: 200_000,
            },
          ],
          pi: [
            {
              id: 'claude-opus-5-5',
              name: 'Opus 5.5',
              group: 'anthropic',
              efforts: ['low', 'medium', 'high'],
              defaultEffort: 'medium',
              supportsFastMode: false,
              contextWindow: 200_000,
            },
          ],
        },
      },
      {
        id: 'openai',
        name: 'OpenAI',
        connected: true,
        agents: ['codex', 'claude-code'],
        routing: {
          codex: { wireProtocol: 'openai-responses' },
          'claude-code': { wireProtocol: 'openai-responses' },
        },
        models: {
          codex: [
            {
              id: 'gpt-6.2-astra',
              name: 'GPT-6.2 Astra',
              group: 'gpt',
              efforts: ['low', 'medium', 'high', 'xhigh'],
              defaultEffort: 'high',
              supportsFastMode: true,
              supportsUltrafastMode: true,
              contextWindow: 272_000,
            },
            {
              id: 'gpt-6.2-sol',
              name: 'GPT-6.2 Sol',
              group: 'gpt',
              efforts: ['low', 'medium', 'high'],
              defaultEffort: 'medium',
              supportsFastMode: true,
              contextWindow: 272_000,
            },
          ],
          'claude-code': [
            {
              id: 'chatgpt/gpt-6.2-astra',
              name: 'GPT-6.2 Astra',
              group: 'gpt',
              efforts: ['low', 'medium', 'high'],
              defaultEffort: 'high',
              supportsFastMode: false,
              contextWindow: 272_000,
            },
          ],
        },
      },
    ],
    providerOrder: ['anthropic', 'openai'],
    favorites: [
      {
        uid: 'fav-opus',
        providerId: 'anthropic',
        modelId: 'claude-opus-5-5',
        agent: 'cc',
        effort: 'high',
        fast: true,
      },
      {
        uid: 'fav-astra',
        providerId: 'openai',
        modelId: 'gpt-6.2-astra',
        agent: 'codex',
        effort: 'xhigh',
        fast: 'ultrafast',
      },
    ],
    favoritesLoaded: true,
    pluginEngines: [],
    agentFastModeCaps: {
      'claude-code': true,
      codex: true,
      pi: false,
    },
    ...overrides,
  };
}

describe('modelPicker catalog & selection', () => {
  it('shows only user favorites in primary list and keeps full provider rows in Other Models', () => {
    const catalog = buildModelPickerCatalog(makeBaseMeta());
    expect(catalog.hasPrimarySplit).toBe(true);
    expect(catalog.primaryItems.map((i) => i.displayName)).toEqual(['Opus 5.5', 'GPT-6.2 Astra']);
    // Base model rows remain in Other Models alongside favorite presets so favoriting a selected model
    // never breaks its saved `model:` ID.
    expect(catalog.otherItems.map((i) => i.displayName)).toEqual([
      'Opus 5.5',
      'Sonnet 4.5',
      'GPT-6.2 Astra',
      'GPT-6.2 Sol',
    ]);

    const opus = catalog.primaryItems[0]!;
    expect(opus.defaultHarness).toBe('claude-code');
    expect(opus.defaultEffort).toBe('high');
    expect(opus.defaultSpeed).toBe(true);
    expect(opus.harnesses.map((h) => h.id)).toEqual(['claude-code', 'codex', 'pi']);

    const astra = catalog.primaryItems[1]!;
    expect(astra.defaultHarness).toBe('codex');
    expect(astra.defaultEffort).toBe('xhigh');
    expect(astra.defaultSpeed).toBe('ultrafast');
  });

  it('appends enabled Antigravity Gemini model(s) at the bottom of the primary list and puts non-Gemini plugin models in Other Models', () => {
    const catalog = buildModelPickerCatalog(
      makeBaseMeta({
        pluginEngines: [
          {
            key: '_ns__local__cindy-antigravity-acp:agy',
            ghostId: '_ns__local__cindy-antigravity-acp',
            providerId: 'acp-plugin:_ns__local__cindy-antigravity-acp:agy',
            name: 'Antigravity',
            availability: { state: 'available' },
            models: [
              {
                id: 'gemini-4-neon',
                displayName: 'Gemini 4 Neon',
                efforts: ['low', 'medium', 'high'],
                defaultEffort: 'high',
              },
              {
                id: 'claude-via-agy',
                displayName: 'Claude via Antigravity',
                efforts: ['medium', 'high'],
                defaultEffort: 'medium',
              },
            ],
            permissionModes: [{ id: 'ask', displayName: 'Ask' }],
            defaultPermissionMode: 'ask',
          },
          {
            key: '_ns__local__other-plugin:eng',
            ghostId: '_ns__local__other-plugin',
            providerId: 'acp-plugin:_ns__local__other-plugin:eng',
            name: 'Other Plugin',
            availability: { state: 'available' },
            models: [
              {
                id: 'gemini-other',
                displayName: 'Gemini Other',
                efforts: ['medium'],
                defaultEffort: 'medium',
              },
            ],
            permissionModes: [{ id: 'ask', displayName: 'Ask' }],
            defaultPermissionMode: 'ask',
          },
        ],
      }),
    );

    expect(catalog.primaryItems.map((i) => ({ name: i.displayName, section: i.section }))).toEqual([
      { name: 'Opus 5.5', section: 'favorite' },
      { name: 'GPT-6.2 Astra', section: 'favorite' },
      { name: 'Gemini 4 Neon', section: 'antigravity' },
    ]);

    const neon = catalog.primaryItems[2]!;
    expect(neon.kind).toBe('plugin');
    expect(neon.defaultHarness).toBe('acp');
    expect(neon.harnesses).toHaveLength(1);
    expect(neon.harnesses[0]!.wireModelId).toBe('gemini-4-neon');
    expect(neon.harnesses[0]!.supportsFastMode).toBe(false);
    expect(neon.defaultEffort).toBe('high');
    expect(neon.defaultPermissionMode).toBe('ask');

    expect(catalog.otherItems.map((i) => i.displayName)).toContain('Claude via Antigravity');
    expect(catalog.otherItems.map((i) => i.displayName)).toContain('Gemini Other');
    expect(catalog.otherItems.map((i) => i.displayName)).not.toContain('Gemini 4 Neon');
  });

  it('skips unavailable or hidden Antigravity plugins and deduplicates favorited Antigravity models', () => {
    const unavailable = buildModelPickerCatalog(
      makeBaseMeta({
        pluginEngines: [
          {
            key: 'antigravity:agy',
            providerId: 'acp-plugin:antigravity:agy',
            name: 'Antigravity',
            availability: { state: 'unavailable' },
            models: [{ id: 'gemini-4-neon', displayName: 'Gemini 4 Neon', efforts: ['high'] }],
            permissionModes: [{ id: 'ask', displayName: 'Ask' }],
            defaultPermissionMode: 'ask',
          },
        ],
      }),
    );
    expect(unavailable.primaryItems.some((i) => i.modelId === 'gemini-4-neon')).toBe(false);

    const hidden = buildModelPickerCatalog(
      makeBaseMeta({
        pluginEngines: [
          {
            key: 'antigravity:agy',
            providerId: 'acp-plugin:antigravity:agy',
            name: 'Antigravity',
            availability: { state: 'available' },
            hidden: true,
            models: [{ id: 'gemini-4-neon', displayName: 'Gemini 4 Neon', efforts: ['high'] }],
            permissionModes: [{ id: 'ask', displayName: 'Ask' }],
            defaultPermissionMode: 'ask',
          },
        ],
      }),
    );
    expect(hidden.primaryItems.some((i) => i.modelId === 'gemini-4-neon')).toBe(false);

    const alreadyFavorited = buildModelPickerCatalog(
      makeBaseMeta({
        favorites: [
          {
            uid: 'fav-agy-neon',
            providerId: 'acp-plugin:antigravity:agy',
            modelId: 'gemini-4-neon',
            agent: 'cc',
            effort: 'low',
          },
        ],
        pluginEngines: [
          {
            key: 'antigravity:agy',
            providerId: 'acp-plugin:antigravity:agy',
            name: 'Antigravity',
            availability: { state: 'available' },
            models: [
              {
                id: 'gemini-4-neon',
                displayName: 'Gemini 4 Neon',
                efforts: ['low', 'high'],
                defaultEffort: 'high',
              },
            ],
            permissionModes: [{ id: 'ask', displayName: 'Ask' }],
            defaultPermissionMode: 'ask',
          },
        ],
      }),
    );
    expect(alreadyFavorited.primaryItems.filter((i) => i.modelId === 'gemini-4-neon')).toHaveLength(1);
    expect(alreadyFavorited.primaryItems[0]!.defaultEffort).toBe('low');
  });

  it('reconciles wireModelId, effort, and speed when switching harnesses on a model', () => {
    const catalog = buildModelPickerCatalog(makeBaseMeta());
    const astra = catalog.primaryItems.find((i) => i.modelId === 'gpt-6.2-astra')!;
    const initial = selectionForItem(astra);

    const resolvedCodex = resolveSelectedModel(initial, catalog)!;
    expect(resolvedCodex.harness.id).toBe('codex');
    expect(resolvedCodex.harness.wireModelId).toBe('gpt-6.2-astra');
    expect(resolvedCodex.effort).toBe('xhigh');
    expect(resolvedCodex.speed).toBe('ultrafast');

    const switched = switchSelectionHarness(astra, initial, 'claude-code');
    const resolvedCc = resolveSelectedModel(switched, catalog)!;
    expect(resolvedCc.harness.id).toBe('claude-code');
    expect(resolvedCc.harness.wireModelId).toBe('chatgpt/gpt-6.2-astra');
    // Claude Code bridge only supports up to 'high' and has supportsFastMode: false
    expect(resolvedCc.effort).toBe('high');
    expect(resolvedCc.speed).toBe(false);
  });

  it('marks duplicate favorite display names for localized disambiguation and ignores unknown remote composite favorites', () => {
    const catalog = buildModelPickerCatalog(
      makeBaseMeta({
        favorites: [
          {
            uid: 'fav-1',
            providerId: 'anthropic',
            modelId: 'claude-opus-5-5',
            agent: 'cc',
            effort: 'low',
          },
          {
            uid: 'fav-2',
            providerId: 'anthropic',
            modelId: 'claude-opus-5-5',
            agent: 'cc',
            effort: 'max',
            fast: true,
          },
          {
            uid: 'fav-remote',
            providerId: 'agent-device-favorite:["other-mac","anthropic"]',
            modelId: 'claude-opus-5-5',
            agent: 'cc',
          },
        ],
      }),
    );
    expect(catalog.primaryItems).toHaveLength(2);
    expect(catalog.primaryItems[0]!.needsDisambiguation).toBe(true);
    expect(catalog.primaryItems[0]!.defaultEffort).toBe('low');
    expect(catalog.primaryItems[1]!.needsDisambiguation).toBe(true);
    expect(catalog.primaryItems[1]!.defaultEffort).toBe('max');
    expect(catalog.primaryItems[1]!.defaultSpeed).toBe(true);
  });

  it('falls back cleanly when user has no favorites and respects visibility overrides and search', () => {
    const catalog = buildModelPickerCatalog(
      makeBaseMeta({
        favorites: [],
        modelVisibilityOverrides: {
          'claude-code:anthropic:claude-sonnet-4-5': false,
        },
      }),
    );
    expect(catalog.hasPrimarySplit).toBe(false);
    expect(catalog.primaryItems).toEqual([]);
    expect(catalog.otherItems.map((i) => i.displayName)).toEqual([
      'Opus 5.5',
      'GPT-6.2 Astra',
      'GPT-6.2 Sol',
    ]);

    const reconciled = reconcileModelSelection(
      { itemId: 'deleted-item', harness: 'codex', effort: 'high', speed: false },
      catalog,
    );
    expect(reconciled?.itemId).toBe(catalog.otherItems[0]!.id);
    expect(filterModelItems(catalog.otherItems, 'astra').map((i) => i.displayName)).toEqual([
      'GPT-6.2 Astra',
    ]);
  });

  it('parses provider-list object payloads with custom providerOrder and normalizes raw plugin engine payloads defensively', () => {
    const parsed = parseProviderListPayload({
      providers: [
        { id: 'openai', name: 'OpenAI', connected: true, agents: ['codex'], models: { codex: [] } },
        { id: 'anthropic', name: 'Claude', connected: true, agents: ['claude-code'], models: { 'claude-code': [] } },
      ],
      providerOrder: ['anthropic', 'openai'],
      modelVisibilityOverrides: { 'codex:openai:gpt-6.2-sol': false, invalid: 'nope' },
    });
    expect(parsed.providers.map((p) => p.id)).toEqual(['anthropic', 'openai']);
    expect(parsed.modelVisibilityOverrides).toEqual({ 'codex:openai:gpt-6.2-sol': false });

    const engines = normalizePluginEngines([
      {
        providerId: 'not-a-plugin',
        name: 'Bad',
      },
      {
        providerId: 'acp-plugin:antigravity:agy',
        name: 'Antigravity',
        availability: { state: 'available' },
        remoteUse: { supported: true, enabled: true },
        models: [
          {
            id: 'gemini-4-neon',
            displayName: 'Gemini 4 Neon',
            efforts: ['low', 'invalid-tier', 'high'],
            defaultEffort: 'high',
          },
        ],
      },
    ]);
    expect(engines).toHaveLength(1);
    expect(engines[0]!.models[0]!.efforts).toEqual(['low', 'high']);
    expect(engines[0]!.remoteUse).toEqual({ supported: true, enabled: true });
    expect(engines[0]!.iconDataUrl).toContain('data:image/svg+xml');
  });

  it('resolves cross-device agent-device-favorite entries, sibling fallback favorites, and remote Antigravity Gemini 4 Neon', () => {
    const catalog = buildModelPickerCatalog(
      makeBaseMeta({
        deviceId: 'siena-nara',
        favorites: [
          {
            uid: 'fav-local',
            providerId: 'anthropic',
            modelId: 'claude-opus-5-5',
            agent: 'cc',
            effort: 'medium',
          },
          {
            uid: 'fav-remote-openai',
            providerId: 'agent-device-favorite:["siena","openai-remote"]',
            modelId: 'gpt-6.2-astra',
            agent: 'codex',
            effort: 'high',
          },
        ],
        pluginEngines: [],
        remoteCatalogs: [
          {
            deviceId: 'siena',
            deviceName: 'siena',
            providers: [
              {
                id: 'openai-remote',
                name: 'OpenAI (siena)',
                connected: true,
                remoteInvocationEnabled: true,
                agents: ['codex'],
                routing: { codex: { wireProtocol: 'openai-responses' } },
                models: {
                  codex: [
                    {
                      id: 'gpt-6.2-astra',
                      name: 'GPT-6.2 Astra',
                      group: 'gpt',
                      efforts: ['low', 'medium', 'high'],
                      defaultEffort: 'high',
                      supportsFastMode: true,
                      contextWindow: 272_000,
                    },
                  ],
                },
              },
            ],
            pluginEngines: [
              {
                key: '_ns__local__antigravity:agy',
                ghostId: '_ns__local__antigravity',
                providerId: 'acp-plugin:_ns__local__antigravity:agy',
                name: 'Antigravity',
                availability: { state: 'available' },
                remoteUse: { supported: true, enabled: true },
                models: [
                  {
                    id: 'gemini-4-neon',
                    displayName: 'Gemini 4 Neon',
                    efforts: ['low', 'medium', 'high'],
                    defaultEffort: 'high',
                  },
                ],
                permissionModes: [{ id: 'ask', displayName: 'Ask' }],
                defaultPermissionMode: 'ask',
              },
            ],
          },
        ],
      }),
    );

    expect(catalog.hasPrimarySplit).toBe(true);
    expect(
      catalog.primaryItems.map((i) => ({
        name: i.displayName,
        section: i.section,
        agentDeviceId: i.agentDeviceId,
      })),
    ).toEqual([
      { name: 'Opus 5.5', section: 'favorite', agentDeviceId: undefined },
      { name: 'GPT-6.2 Astra', section: 'favorite', agentDeviceId: 'siena' },
      { name: 'Gemini 4 Neon', section: 'antigravity', agentDeviceId: 'siena' },
    ]);

    // Antigravity with availability.state === 'unknown' (no active Google AI subscription) is NOT promoted
    const unsubscribed = buildModelPickerCatalog(
      makeBaseMeta({
        deviceId: 'siena-nara',
        favorites: [],
        pluginEngines: [
          {
            key: 'antigravity:agy',
            providerId: 'acp-plugin:antigravity:agy',
            name: 'Antigravity',
            availability: { state: 'unknown' },
            models: [{ id: 'gemini-4-neon', displayName: 'Gemini 4 Neon', efforts: ['high'] }],
            permissionModes: [{ id: 'ask', displayName: 'Ask' }],
            defaultPermissionMode: 'ask',
          },
        ],
      }),
    );
    expect(unsubscribed.primaryItems).toEqual([]);
  });

  it('keeps unavailable local plugin favorites unbound, offers default model for empty-catalog plugins, and resolves accepted provider shares', () => {
    const shareFavoriteSource = {
      shareId: 'sh-1',
      memberId: 'mem-1',
      providerId: 'anthropic',
      owner: { region: 'global' as const },
    };
    const shareFavKey = `provider-share-favorite:${JSON.stringify([
      shareFavoriteSource.shareId,
      shareFavoriteSource.memberId,
      shareFavoriteSource.providerId,
      shareFavoriteSource.owner.region,
    ])}`;

    const catalog = buildModelPickerCatalog(
      makeBaseMeta({
        deviceId: 'local-mac',
        favorites: [
          // Local plugin favorite whose local engine is unavailable must NOT silently rebind to sibling
          {
            uid: 'fav-local-plugin',
            providerId: 'acp-plugin:sample:eng',
            modelId: 'custom-model',
            agent: 'cc',
          },
          // Accepted provider share favorite
          {
            uid: 'fav-shared-opus',
            providerId: shareFavKey,
            modelId: 'claude-opus-5-5',
            agent: 'cc',
            effort: 'high',
          },
        ],
        pluginEngines: [
          {
            key: 'sample:eng',
            providerId: 'acp-plugin:sample:eng',
            name: 'Sample Plugin',
            availability: { state: 'unavailable' },
            models: [{ id: 'custom-model', displayName: 'Custom Model', efforts: [] }],
            permissionModes: [{ id: 'ask', displayName: 'Ask' }],
            defaultPermissionMode: 'ask',
          },
          // Empty catalog plugin with defaultModelAllowed (implicit true) -> should emit 'default' row
          {
            key: 'minimal:eng',
            providerId: 'acp-plugin:minimal:eng',
            name: 'Minimal Engine',
            availability: { state: 'available' },
            models: [],
            permissionModes: [{ id: 'ask', displayName: 'Ask' }],
            defaultPermissionMode: 'ask',
          },
          // Empty catalog plugin with defaultModelAllowed: false -> must NOT emit 'default' row
          {
            key: 'blocked:eng',
            providerId: 'acp-plugin:blocked:eng',
            name: 'Blocked Engine',
            availability: { state: 'available' },
            defaultModelAllowed: false,
            models: [],
            permissionModes: [{ id: 'ask', displayName: 'Ask' }],
            defaultPermissionMode: 'ask',
          },
        ],
        remoteCatalogs: [
          {
            deviceId: 'sibling-mac',
            deviceName: 'Sibling Mac',
            providers: [],
            pluginEngines: [
              {
                key: 'sample:eng',
                providerId: 'acp-plugin:sample:eng',
                name: 'Sample Plugin',
                availability: { state: 'available' },
                remoteUse: { supported: true, enabled: true },
                models: [{ id: 'custom-model', displayName: 'Custom Model', efforts: [] }],
                permissionModes: [{ id: 'ask', displayName: 'Ask' }],
                defaultPermissionMode: 'ask',
              },
            ],
          },
          {
            deviceId: 'share:sh-1',
            deviceName: 'Alice',
            isShare: true,
            favoriteSource: shareFavoriteSource,
            providers: [
              {
                id: 'anthropic',
                name: 'Claude',
                connected: true,
                agents: ['claude-code'],
                routing: { 'claude-code': { wireProtocol: 'anthropic-messages' } },
                models: {
                  'claude-code': [
                    {
                      id: 'claude-opus-5-5',
                      name: 'Opus 5.5',
                      group: 'anthropic',
                      efforts: ['medium', 'high'],
                      defaultEffort: 'medium',
                      supportsFastMode: true,
                      contextWindow: 200_000,
                    },
                  ],
                },
              },
            ],
            pluginEngines: [],
          },
        ],
      }),
    );

    // Local unavailable plugin favorite was NOT silently rebound to sibling-mac
    expect(catalog.primaryItems.some((i) => i.favoriteUid === 'fav-local-plugin')).toBe(false);
    // Shared favorite resolved to share:sh-1
    expect(catalog.primaryItems).toHaveLength(1);
    expect(catalog.primaryItems[0]).toMatchObject({
      favoriteUid: 'fav-shared-opus',
      agentDeviceId: 'share:sh-1',
      agentDeviceName: 'Alice',
      modelId: 'claude-opus-5-5',
    });
    // Empty catalog plugin with defaultModelAllowed emits default row; disallowed one does not
    expect(
      catalog.otherItems.some(
        (i) => i.providerId === 'acp-plugin:minimal:eng' && i.modelId === 'default',
      ),
    ).toBe(true);
    expect(catalog.otherItems.some((i) => i.providerId === 'acp-plugin:blocked:eng')).toBe(false);
  });

  it('scopes favorite item IDs by owner device and avoids emitting empty-model engine fallbacks', () => {
    const devA = buildModelPickerCatalog(
      makeBaseMeta({
        deviceId: 'dev-a',
        favorites: [
          { uid: 'fav-1', providerId: 'anthropic', modelId: 'claude-opus-5-5', agent: 'cc' },
        ],
      }),
    );
    const devB = buildModelPickerCatalog(
      makeBaseMeta({
        deviceId: 'dev-b',
        favorites: [
          { uid: 'fav-1', providerId: 'openai', modelId: 'gpt-6.2-astra', agent: 'codex' },
        ],
      }),
    );
    expect(devA.primaryItems[0]!.id).not.toBe(devB.primaryItems[0]!.id);

    // Provider list failed/empty and capabilities empty -> do NOT emit empty-wireModelId rows
    // that `maker:create-session` rejects, so providersLoadError surfaces cleanly.
    const engineOnly = buildModelPickerCatalog({
      deviceId: 'legacy-mac',
      workdirs: [],
      agents: [
        { id: 'claude-code', name: 'Claude Code' },
        { id: 'codex', name: 'Codex' },
      ],
      providers: [],
      providersLoadError: '[CHANNEL_NOT_ALLOWED] maker:provider:list',
      favorites: [],
      pluginEngines: [],
    });
    expect(engineOnly.allItems).toEqual([]);
  });

  it('keeps favorites task-scoped, excludes hidden local plugins, shows offline shares as disabled, and refuses silent model/harness substitution', () => {
    const base = makeBaseMeta();
    const catalogWithRemote = buildModelPickerCatalog(
      makeBaseMeta({
        deviceId: 'dev-local',
        favorites: [
          // Explicit remote favorite targeting dev-siena
          {
            uid: 'fav-sib',
            providerId: 'agent-device-favorite:["dev-siena","anthropic"]',
            modelId: 'claude-opus-5-5',
            agent: 'codex',
          },
          // Local favorite targeting a hidden plugin engine MUST be excluded from new drafts
          {
            uid: 'fav-hidden-plugin',
            providerId: 'acp-plugin:hidden-eng:main',
            modelId: 'hidden-model',
            agent: 'cc',
          },
        ],
        pluginEngines: [
          {
            key: 'hidden-eng:main',
            providerId: 'acp-plugin:hidden-eng:main',
            name: 'Hidden Engine',
            availability: { state: 'available' },
            hidden: true,
            models: [{ id: 'hidden-model', displayName: 'Hidden Model', efforts: ['high'] }],
            permissionModes: [{ id: 'ask', displayName: 'Ask' }],
            defaultPermissionMode: 'ask',
          },
        ],
        remoteCatalogs: [
          {
            deviceId: 'dev-siena',
            deviceName: 'siena',
            providers: base.providers.map((p) => ({
              ...(p as Record<string, unknown>),
              remoteInvocationEnabled: true,
            })),
            pluginEngines: [],
          },
          {
            deviceId: 'share:offline-1',
            deviceName: 'Bob',
            isShare: true,
            offline: true,
            providerLabel: 'Claude Max',
            providers: [],
            pluginEngines: [],
          },
        ],
      }),
    );

    expect(catalogWithRemote.primaryItems).toHaveLength(1);
    expect(catalogWithRemote.primaryItems[0]).toMatchObject({
      favoriteUid: 'fav-sib',
      agentDeviceId: 'dev-siena',
      agentDeviceName: 'siena',
      providerId: 'anthropic',
      modelId: 'claude-opus-5-5',
      defaultHarness: 'codex',
    });
    // Hidden local plugin excluded
    expect(catalogWithRemote.allItems.some((i) => i.providerId === 'acp-plugin:hidden-eng:main')).toBe(false);
    // Offline share stays visible as non-selectable
    const offlineRow = catalogWithRemote.otherItems.find((i) => i.id === 'share-offline:share:offline-1');
    expect(offlineRow?.offline).toBe(true);
    expect(resolveSelectedModel({ itemId: offlineRow!.id, harness: 'claude-code', effort: '', speed: false }, catalogWithRemote)).toBeNull();

    // Before remote discovery completes, allowFallback: false keeps the saved remote route pending
    const savedRemoteSelection = selectionForItem(catalogWithRemote.primaryItems[0]!);
    const primaryOnly = buildModelPickerCatalog(
      makeBaseMeta({
        deviceId: 'dev-local',
        favorites: [],
      }),
    );
    const pending = reconcileModelSelection(savedRemoteSelection, primaryOnly, {
      allowFallback: false,
    });
    expect(pending?.itemId).toBe(savedRemoteSelection.itemId);
    expect(resolveSelectedModel(pending, primaryOnly)).toBeNull();

    // If the selected harness (`codex`) disappears from an available model, allowFallback: false
    // must NOT silently switch to `claude-code`.
    const claudeOnlyCatalog = buildModelPickerCatalog(
      makeBaseMeta({
        deviceId: 'dev-local',
        agents: [{ id: 'claude-code', name: 'Claude Code' }],
        favorites: [],
      }),
    );
    const savedCodexOnOpus = {
      itemId: 'model:anthropic:claude-opus-5-5',
      harness: 'codex' as const,
      effort: 'high',
      speed: false as const,
    };
    const unreconciledHarness = reconcileModelSelection(savedCodexOnOpus, claudeOnlyCatalog, {
      allowFallback: false,
    });
    expect(unreconciledHarness?.harness).toBe('codex');
    expect(resolveSelectedModel(unreconciledHarness, claudeOnlyCatalog)).toBeNull();

    // Once remote discovery arrives, the exact saved remote route resolves immediately.
    const resolvedAfterRemote = reconcileModelSelection(pending, catalogWithRemote, {
      allowFallback: false,
    });
    expect(resolveSelectedModel(resolvedAfterRemote, catalogWithRemote)?.item.agentDeviceId).toBe(
      'dev-siena',
    );

    // Remote Codex models remain selectable even when the task computer only has claude-code installed.
    const localClaudeOnlyWithRemoteCodex = buildModelPickerCatalog(
      makeBaseMeta({
        deviceId: 'dev-local',
        agents: [{ id: 'claude-code', name: 'Claude Code' }],
        favorites: [],
        remoteCatalogs: [
          {
            deviceId: 'dev-siena',
            deviceName: 'siena',
            providers: base.providers.map((p) => ({
              ...(p as Record<string, unknown>),
              remoteInvocationEnabled: true,
            })),
            pluginEngines: [],
          },
        ],
      }),
    );
    const remoteAstra = localClaudeOnlyWithRemoteCodex.otherItems.find(
      (i) => i.agentDeviceId === 'dev-siena' && i.modelId === 'gpt-6.2-astra',
    );
    expect(remoteAstra?.harnesses.some((h) => h.id === 'codex')).toBe(true);
  });

  it('matches active thread routes (including DB cc alias, acp plugins, and effort/speed) and plans mid-conversation switches', () => {
    const meta = makeBaseMeta({
      deviceId: 'dev-local',
      favorites: [
        {
          uid: 'fav-opus',
          providerId: 'anthropic',
          modelId: 'claude-opus-5-5',
          agent: 'cc',
          effort: 'medium',
        },
      ],
      pluginEngines: [
        {
          key: '_ns__local__antigravity:agy',
          ghostId: '_ns__local__antigravity',
          providerId: 'acp-plugin:_ns__local__antigravity:agy',
          name: 'Antigravity',
          availability: { state: 'available' },
          models: [
            {
              id: 'gemini-4-neon',
              displayName: 'Gemini 4 Neon',
              efforts: ['low', 'medium', 'high'],
              defaultEffort: 'high',
            },
          ],
          permissionModes: [{ id: 'ask', displayName: 'Default' }],
          defaultPermissionMode: 'ask',
        },
      ],
    });
    const catalog = buildModelPickerCatalog(meta);

    // DB `cc` normalizes to `claude-code` and prefers primary favorite while keeping live effort/speed.
    const matchedCc = matchThreadModelSelection(
      {
        agentKind: 'cc',
        model: 'claude-opus-5-5',
        providerId: 'anthropic',
        effort: 'high',
        fastMode: true,
      },
      catalog,
      { localDeviceId: 'dev-local' },
    );
    expect(matchedCc).toEqual({
      itemId: expect.stringContaining('fav:dev-local:local:anthropic:claude-opus-5-5:fav-opus'),
      harness: 'claude-code',
      effort: 'high',
      speed: true,
    });

    // ACP plugin matching enforces exact plugin providerId.
    const matchedAcp = matchThreadModelSelection(
      {
        agentKind: 'acp',
        model: 'gemini-4-neon',
        providerId: 'acp-plugin:_ns__local__antigravity:agy',
        effort: 'medium',
      },
      catalog,
      { localDeviceId: 'dev-local' },
    );
    expect(matchedAcp).toEqual({
      itemId: 'plugin:acp-plugin:_ns__local__antigravity:agy:gemini-4-neon',
      harness: 'acp',
      effort: 'medium',
      speed: false,
    });
    expect(
      matchThreadModelSelection(
        {
          agentKind: 'acp',
          model: 'gemini-4-neon',
          providerId: 'acp-plugin:other:engine',
        },
        catalog,
      ),
    ).toBeNull();

    // Fallback display provides icon + effort/speed when catalog is empty or model is unlisted.
    expect(
      formatFallbackModelDisplay({
        agentKind: 'acp',
        model: 'gemini-4-neon',
        providerId: 'acp-plugin:_ns__local__antigravity:agy',
        effort: 'high',
      }),
    ).toEqual({
      displayName: 'gemini-4-neon',
      iconKind: 'gemini',
      effort: 'high',
    });

    // Cached human-readable display name overrides the raw slug while keeping route effort/speed.
    expect(
      formatFallbackModelDisplay(
        {
          agentKind: 'claude-code',
          model: 'claude-opus-5-5',
          providerId: 'anthropic',
          effort: 'high',
          fastMode: true,
        },
        { displayName: 'Claude Opus 5.5', iconKind: 'anthropic' },
      ),
    ).toEqual({
      displayName: 'Claude Opus 5.5',
      iconKind: 'anthropic',
      effort: 'high',
      speed: true,
    });

    const committedCc = {
      agentKind: 'cc',
      model: 'claude-opus-5-5',
      providerId: 'anthropic',
      agentDeviceId: null,
      effort: 'medium',
      fastMode: false as const,
    };

    // Identical effective selection -> noop
    expect(
      planThreadModelSwitch({
        committed: committedCc,
        pendingIntent: null,
        target: {
          targetAgentKind: 'claude-code',
          model: 'claude-opus-5-5',
          providerId: 'anthropic',
          effort: 'medium',
          fastMode: false,
        },
      }).kind,
    ).toBe('noop');

    // Only effort changed -> set-effort
    expect(
      planThreadModelSwitch({
        committed: committedCc,
        pendingIntent: null,
        target: {
          targetAgentKind: 'claude-code',
          model: 'claude-opus-5-5',
          providerId: 'anthropic',
          effort: 'high',
          fastMode: false,
        },
      }),
    ).toMatchObject({ kind: 'set-effort', effort: 'high' });

    // Only speed changed -> set-fast-mode
    expect(
      planThreadModelSwitch({
        committed: committedCc,
        pendingIntent: null,
        target: {
          targetAgentKind: 'claude-code',
          model: 'claude-opus-5-5',
          providerId: 'anthropic',
          effort: 'medium',
          fastMode: true,
        },
      }),
    ).toMatchObject({ kind: 'set-fast-mode', fastMode: true });

    // Same engine, different model -> set-model
    expect(
      planThreadModelSwitch({
        committed: committedCc,
        pendingIntent: null,
        target: {
          targetAgentKind: 'claude-code',
          model: 'claude-sonnet-4-5',
          providerId: 'anthropic',
          effort: 'medium',
          fastMode: false,
        },
      }),
    ).toMatchObject({ kind: 'set-model', model: 'claude-sonnet-4-5', providerId: 'anthropic' });

    // Cross-engine switch -> switch-agent
    expect(
      planThreadModelSwitch({
        committed: committedCc,
        pendingIntent: null,
        target: {
          targetAgentKind: 'codex',
          model: 'gpt-6.2-astra',
          providerId: 'openai',
          effort: 'high',
          fastMode: true,
        },
      }),
    ).toMatchObject({
      kind: 'switch-agent',
      targetAgentKind: 'codex',
      model: 'gpt-6.2-astra',
      relocateAgentDevice: false,
    });

    // Switching back to committed engine while a cross-engine intent is staged -> set-model (clears intent)
    expect(
      planThreadModelSwitch({
        committed: committedCc,
        pendingIntent: {
          targetAgentKind: 'codex',
          model: 'gpt-6.2-astra',
          providerId: 'openai',
          effort: 'high',
          fastMode: true,
        },
        target: {
          targetAgentKind: 'claude-code',
          model: 'claude-opus-5-5',
          providerId: 'anthropic',
          effort: 'medium',
          fastMode: false,
        },
      }).kind,
    ).toBe('set-model');

    // Cross-device switch -> switch-agent with relocateAgentDevice: true
    expect(
      planThreadModelSwitch({
        committed: committedCc,
        pendingIntent: null,
        target: {
          targetAgentKind: 'claude-code',
          model: 'claude-opus-5-5',
          providerId: 'anthropic',
          agentDeviceId: 'dev-remote',
          effort: 'medium',
          fastMode: false,
        },
        localDeviceId: 'dev-local',
      }),
    ).toMatchObject({
      kind: 'switch-agent',
      agentDeviceId: 'dev-remote',
      relocateAgentDevice: true,
    });

    // Switching between two different ACP plugin engines -> switch-agent (never set-model)
    expect(
      planThreadModelSwitch({
        committed: {
          agentKind: 'acp',
          model: 'gemini-4-neon',
          providerId: 'acp-plugin:_ns__local__antigravity:agy',
          effort: 'high',
          fastMode: false,
        },
        pendingIntent: null,
        target: {
          targetAgentKind: 'acp',
          model: 'default',
          providerId: 'acp-plugin:other:harness',
          effort: null,
          fastMode: false,
        },
      }).kind,
    ).toBe('switch-agent');

    // Reselecting the committed ACP plugin engine while a cross-engine intent is staged
    // must mark cancelPendingIntentFirst so the runtime cancels via switch-session-agent first.
    expect(
      planThreadModelSwitch({
        committed: {
          agentKind: 'acp',
          model: 'gemini-4-neon',
          providerId: 'acp-plugin:_ns__local__antigravity:agy',
          effort: 'high',
          fastMode: false,
        },
        pendingIntent: {
          targetAgentKind: 'codex',
          model: 'gpt-6.2-astra',
          providerId: 'openai',
          effort: 'high',
          fastMode: true,
        },
        target: {
          targetAgentKind: 'acp',
          model: 'gemini-4-neon',
          providerId: 'acp-plugin:_ns__local__antigravity:agy',
          effort: 'high',
          fastMode: false,
        },
      }),
    ).toMatchObject({
      kind: 'set-model',
      cancelPendingIntentFirst: true,
      sameCommittedAcpRoute: true,
    });

    // SSH threads omit cross-engine and cross-device choices while preserving same-engine models.
    const catalogWithRemote = buildModelPickerCatalog(
      makeBaseMeta({
        deviceId: 'dev-local',
        favorites: [
          {
            uid: 'fav-opus',
            providerId: 'anthropic',
            modelId: 'claude-opus-5-5',
            agent: 'cc',
          },
          {
            uid: 'fav-astra',
            providerId: 'openai',
            modelId: 'gpt-6.2-astra',
            agent: 'codex',
          },
        ],
        remoteCatalogs: [
          {
            deviceId: 'dev-siena',
            deviceName: 'siena',
            providers: makeBaseMeta().providers.map((p) => ({
              ...(p as Record<string, unknown>),
              remoteInvocationEnabled: true,
            })),
            pluginEngines: [],
          },
        ],
      }),
    );
    const sshCatalog = filterCatalogForThread(catalogWithRemote, {
      remoteHostId: 'ssh-prod',
      agentKind: 'cc',
    });
    expect(sshCatalog.allItems.length).toBeGreaterThan(0);
    expect(sshCatalog.allItems.every((item) => !item.agentDeviceId)).toBe(true);
    expect(
      sshCatalog.allItems.every(
        (item) => item.harnesses.length === 1 && item.harnesses[0]?.id === 'claude-code',
      ),
    ).toBe(true);
    expect(sshCatalog.primaryItems.map((i) => i.modelId)).toEqual(['claude-opus-5-5']);
  });

  // Basis: NewThreadModal falls back to the latest local user thread in a selected directory when
  // no explicit per-directory model preference has been saved yet.
  // Coverage gap: Existing modelPicker tests covered single-thread matching but not directory-scoped
  // candidate filtering (worktree projectDir, Dialogue `""`, excluding SSH/buddy/automation/worker/bot).
  // Minimal failing input: Selecting a directory whose newest thread is an SSH/buddy/worker or
  // unavailable-model thread alongside an older local user thread with Codex + xhigh.
  // Tier: unit
  it('resolves the latest local user thread model/harness/effort for a directory while excluding SSH, buddy, automation, worker, and bot threads', () => {
    const catalog = buildModelPickerCatalog(makeBaseMeta({ deviceId: 'dev-1' }));
    const threads = [
      // Excluded: SSH thread with newer timestamp
      {
        executorId: 'dev-1',
        workingDir: '/workspace/repo-a',
        projectDir: '/workspace/repo-a',
        remoteHostId: 'ssh-prod',
        agentKind: 'claude-code',
        model: 'claude-opus-5-5',
        providerId: 'anthropic',
        effort: 'low',
        createdAt: 9_000,
        updatedAt: 9_000,
      },
      // Excluded: buddy thread
      {
        executorId: 'dev-1',
        workingDir: '/workspace/repo-a',
        projectDir: '/workspace/repo-a',
        isBuddyThread: true,
        agentKind: 'claude-code',
        model: 'claude-opus-5-5',
        providerId: 'anthropic',
        effort: 'low',
        createdAt: 8_500,
        updatedAt: 8_500,
      },
      // Excluded: automation & worker & bot threads
      {
        executorId: 'dev-1',
        workingDir: '/workspace/repo-a',
        projectDir: '/workspace/repo-a',
        isAutomationThread: true,
        agentKind: 'claude-code',
        model: 'claude-opus-5-5',
        providerId: 'anthropic',
        effort: 'low',
        createdAt: 8_400,
        updatedAt: 8_400,
      },
      {
        executorId: 'dev-1',
        workingDir: '/workspace/repo-a',
        projectDir: '/workspace/repo-a',
        orcaRole: 'worker',
        agentKind: 'claude-code',
        model: 'claude-opus-5-5',
        providerId: 'anthropic',
        effort: 'low',
        createdAt: 8_300,
        updatedAt: 8_300,
      },
      {
        executorId: 'dev-1',
        workingDir: '/workspace/repo-a',
        projectDir: '/workspace/repo-a',
        source: 'bot',
        agentKind: 'claude-code',
        model: 'claude-opus-5-5',
        providerId: 'anthropic',
        effort: 'low',
        createdAt: 8_200,
        updatedAt: 8_200,
      },
      // Newer local thread whose model is no longer in the catalog -> skipped
      {
        executorId: 'dev-1',
        workingDir: '/workspace/repo-a',
        projectDir: '/workspace/repo-a',
        agentKind: 'codex',
        model: 'deleted-legacy-model',
        providerId: 'openai',
        effort: 'high',
        createdAt: 8_000,
        updatedAt: 8_000,
      },
      // Valid worktree thread belonging to /workspace/repo-a -> should match
      {
        executorId: 'dev-1',
        workingDir: '/workspace/repo-a/.worktrees/feat-x',
        projectDir: '/workspace/repo-a',
        agentKind: 'codex',
        model: 'gpt-6.2-astra',
        providerId: 'openai',
        effort: 'xhigh',
        fastMode: true as const,
        createdAt: 5_000,
        updatedAt: 6_000,
      },
      // Older thread in /workspace/repo-a
      {
        executorId: 'dev-1',
        workingDir: '/workspace/repo-a',
        projectDir: '/workspace/repo-a',
        agentKind: 'claude-code',
        model: 'claude-opus-5-5',
        providerId: 'anthropic',
        effort: 'medium',
        createdAt: 2_000,
        updatedAt: 2_000,
      },
      // Dialogue (no directory) thread that still carries a runtime workingDir on disk
      {
        executorId: 'dev-1',
        workingDir: '/Users/dev/.cindy/dialogue',
        projectDir: null,
        workspaceKind: 'dialogue',
        agentKind: 'pi',
        model: 'claude-opus-5-5',
        providerId: 'anthropic',
        effort: 'low',
        createdAt: 4_000,
        updatedAt: 4_000,
      },
    ];

    const repoAMatch = findLastThreadModelSelectionForDir({
      threads,
      executorId: 'dev-1',
      workingDir: '/workspace/repo-a/',
      catalog,
    });
    expect(repoAMatch).toMatchObject({
      harness: 'codex',
      effort: 'xhigh',
      speed: true,
    });
    expect(resolveSelectedModel(repoAMatch, catalog)?.item.modelId).toBe('gpt-6.2-astra');

    const dialogueMatch = findLastThreadModelSelectionForDir({
      threads,
      executorId: 'dev-1',
      workingDir: '',
      catalog,
    });
    expect(dialogueMatch).toMatchObject({
      harness: 'pi',
      effort: 'low',
    });

    // A dialogue thread's runtime workingDir must not leak into a directory lookup.
    expect(
      findLastThreadModelSelectionForDir({
        threads,
        executorId: 'dev-1',
        workingDir: '/Users/dev/.cindy/dialogue',
        catalog,
      }),
    ).toBeNull();

    expect(
      findLastThreadModelSelectionForDir({
        threads,
        executorId: 'dev-1',
        workingDir: '/workspace/unseen',
        catalog,
      }),
    ).toBeNull();
  });
});

describe('pure host-routed plugin Harnesses', () => {
  const pureHarness = {
    key: 'grok-harness:grok',
    ghostId: 'grok-harness',
    providerId: 'acp-plugin:grok-harness:grok',
    name: 'Grok Harness',
    availability: { state: 'available' },
    hostModelRouting: { protocols: ['openai-responses', 'bogus'], providers: ['xai', 'Bad Slug'] },
    models: [],
    permissionModes: [{ id: 'ask', displayName: 'Ask' }],
    defaultPermissionMode: 'ask',
  };
  const declaredOnlyHarness = {
    key: 'declared:main',
    providerId: 'acp-plugin:declared:main',
    name: 'Declared Harness',
    availability: { state: 'available' },
    hostModelRoutingDeclared: true,
    hidden: true,
    models: [],
    permissionModes: [{ id: 'ask', displayName: 'Ask' }],
    defaultPermissionMode: 'ask',
  };
  const accountHarness = {
    key: 'gemini-cli:gemini',
    providerId: 'acp-plugin:gemini-cli:gemini',
    name: 'Gemini Account',
    availability: { state: 'available' },
    hostModelRouting: { protocols: ['openai-chat'] },
    accounts: { methods: [] },
    models: [],
    permissionModes: [{ id: 'ask', displayName: 'Ask' }],
    defaultPermissionMode: 'ask',
  };
  const plainEngine = {
    key: 'plain:main',
    providerId: 'acp-plugin:plain:main',
    name: 'Plain Engine',
    availability: { state: 'available' },
    models: [],
    permissionModes: [{ id: 'ask', displayName: 'Ask' }],
    defaultPermissionMode: 'ask',
  };

  it('parses host routing fields and survives a cache round trip', () => {
    const [pure, declared, account, plain] = normalizePluginEngines([
      pureHarness,
      declaredOnlyHarness,
      accountHarness,
      plainEngine,
    ]);
    expect(pure!.hostModelRouting).toEqual({ protocols: ['openai-responses'], providers: ['xai'] });
    expect(declared!.hostModelRoutingDeclared).toBe(true);
    expect(account!.hasAccounts).toBe(true);
    expect(isPureHostRoutedPluginEngine(pure!)).toBe(true);
    expect(isPureHostRoutedPluginEngine(declared!)).toBe(true);
    expect(isPureHostRoutedPluginEngine(account!)).toBe(false);
    expect(isPureHostRoutedPluginEngine(plain!)).toBe(false);

    const roundTripped = normalizePluginEngines([pure, declared, account, plain]);
    expect(roundTripped.map(isPureHostRoutedPluginEngine)).toEqual([true, true, false, false]);
  });

  it('treats a Harness with its own models or disabled models as a standalone provider', () => {
    const [withModels, withDisabled, flagged] = normalizePluginEngines([
      {
        ...pureHarness,
        models: [{ id: 'grok-4', displayName: 'Grok 4', efforts: [] }],
      },
      { ...pureHarness, providerId: 'acp-plugin:grok-harness:off', disabledModels: [{ id: 'x' }] },
      { ...pureHarness, providerId: 'acp-plugin:grok-harness:own', standaloneProvider: true },
    ]);
    expect(isPureHostRoutedPluginEngine(withModels!)).toBe(false);
    expect(isPureHostRoutedPluginEngine(withDisabled!)).toBe(false);
    expect(isPureHostRoutedPluginEngine(flagged!)).toBe(false);
  });

  it('never lists a pure Harness as a provider, locally, remotely, or via a favorite', () => {
    const catalog = buildModelPickerCatalog(
      makeBaseMeta({
        deviceId: 'dev-local',
        favorites: [
          {
            uid: 'fav-pure',
            providerId: 'acp-plugin:grok-harness:grok',
            modelId: 'default',
            agent: 'cc',
          },
        ],
        pluginEngines: [
          pureHarness,
          declaredOnlyHarness,
          accountHarness,
          plainEngine,
        ] as unknown as RunnerMetaResponse['pluginEngines'],
        remoteCatalogs: [
          {
            deviceId: 'dev-siena',
            deviceName: 'siena',
            providers: [],
            pluginEngines: [
              { ...pureHarness, remoteUse: { supported: true, enabled: true } },
            ] as unknown as RunnerMetaResponse['pluginEngines'],
          },
        ],
      }),
    );
    const pluginProviders = catalog.allItems
      .filter((item) => item.kind === 'plugin')
      .map((item) => item.providerId);
    expect(pluginProviders).toEqual(['acp-plugin:gemini-cli:gemini', 'acp-plugin:plain:main']);
    expect(catalog.primaryItems).toEqual([]);
  });

  it('falls back from a remembered pure Harness selection and keeps its running thread readable', () => {
    const meta = makeBaseMeta({
      favorites: [],
      pluginEngines: [pureHarness] as unknown as RunnerMetaResponse['pluginEngines'],
    });
    const catalog = buildModelPickerCatalog(meta);
    const remembered = reconcileModelSelection(
      {
        itemId: 'plugin:acp-plugin:grok-harness:grok:default',
        harness: 'acp',
        effort: '',
        speed: false,
      },
      catalog,
    );
    expect(remembered).not.toBeNull();
    expect(remembered!.itemId).not.toContain('grok-harness');

    const runningRoute = {
      agentKind: 'acp',
      model: 'default',
      providerId: 'acp-plugin:grok-harness:grok',
    };
    expect(matchThreadModelSelection(runningRoute, catalog)).toBeNull();
    expect(
      formatFallbackModelDisplay(runningRoute, { displayName: 'Grok Harness', iconKind: 'other' }),
    ).toEqual({ displayName: 'Grok Harness', iconKind: 'other' });
  });
});

describe('Antigravity provider versus Harness identity', () => {
  const legacyAntigravity = {
    key: 'legacy-agy:cli',
    providerId: 'acp-plugin:legacy-agy:cli',
    name: 'Antigravity',
    iconDataUrl: ANTIGRAVITY_MARK_DATA_URL,
    availability: { state: 'available' },
    models: [
      { id: 'gemini-4-neon', displayName: 'Gemini 4 Neon', efforts: ['high'] },
      { id: 'agy-claude-sonnet', displayName: 'Claude via Antigravity', efforts: [] },
    ],
    permissionModes: [{ id: 'ask', displayName: 'Ask' }],
    defaultPermissionMode: 'ask',
  };

  it('names the provider Google Gemini with the Gemini mark across cache round trips', () => {
    const [engine] = normalizePluginEngines([legacyAntigravity]);
    expect(engine).toMatchObject({
      name: 'Google Gemini',
      harnessBrand: 'antigravity',
      iconDataUrl: GOOGLE_GEMINI_MARK_DATA_URL,
    });
    const [roundTripped] = normalizePluginEngines([engine]);
    expect(roundTripped).toMatchObject({ name: 'Google Gemini', harnessBrand: 'antigravity' });

    const [fromNewHost] = normalizePluginEngines([
      {
        ...legacyAntigravity,
        name: 'Google Gemini',
        harnessBrand: 'antigravity',
        iconDataUrl: GOOGLE_GEMINI_MARK_DATA_URL,
      },
    ]);
    expect(fromNewHost).toMatchObject({ name: 'Google Gemini', harnessBrand: 'antigravity' });

    const [renamed] = normalizePluginEngines([{ ...legacyAntigravity, name: 'Work Gemini', harnessBrand: 'antigravity' }]);
    expect(renamed!.name).toBe('Work Gemini');
  });

  it('groups models under Google Gemini while the Harness keeps the Antigravity name', () => {
    const catalog = buildModelPickerCatalog(
      makeBaseMeta({
        favorites: [],
        pluginEngines: [legacyAntigravity] as unknown as RunnerMetaResponse['pluginEngines'],
      }),
    );
    const neon = catalog.primaryItems.find((item) => item.modelId === 'gemini-4-neon');
    expect(neon).toMatchObject({
      section: 'antigravity',
      providerName: 'Google Gemini',
      iconKind: 'gemini',
      harnessBrand: 'antigravity',
    });
    expect(neon!.harnesses[0]!.label).toBe('Antigravity');

    const claude = catalog.otherItems.find((item) => item.modelId === 'agy-claude-sonnet');
    expect(claude).toMatchObject({ providerName: 'Google Gemini', iconKind: 'gemini' });
    expect(claude!.harnesses[0]!.label).toBe('Antigravity');
  });

  it('finds Antigravity-served models by their Harness name and upgrades cached Antigravity marks', () => {
    const catalog = buildModelPickerCatalog(
      makeBaseMeta({
        favorites: [],
        pluginEngines: [legacyAntigravity] as unknown as RunnerMetaResponse['pluginEngines'],
      }),
    );
    expect(filterModelItems(catalog.allItems, 'antigravity').map((item) => item.modelId).sort()).toEqual([
      'agy-claude-sonnet',
      'gemini-4-neon',
    ]);
    expect(filterModelItems(catalog.allItems, 'codex').some((item) => item.kind === 'builtin')).toBe(false);
    expect(
      formatFallbackModelDisplay(
        { agentKind: 'acp', model: 'default', providerId: 'acp-plugin:legacy-agy:cli' },
        { displayName: 'Antigravity Auto', iconKind: 'antigravity' },
      ),
    ).toEqual({ displayName: 'Antigravity Auto', iconKind: 'gemini' });
  });
});

describe('one entry per subscription login', () => {
  const claudeModels = {
    'claude-code': [
      {
        id: 'claude-opus-5-5',
        name: 'Opus 5.5',
        group: 'anthropic',
        efforts: ['low', 'medium', 'high'],
        defaultEffort: 'medium',
        supportsFastMode: true,
        contextWindow: 200_000,
      },
    ],
  };
  const claude = (overrides: Record<string, unknown> = {}) => ({
    id: 'anthropic',
    name: 'Claude',
    connected: true,
    subscriptionAccountKeys: ['anthropic:acct-1'],
    agents: ['claude-code'],
    routing: { 'claude-code': { wireProtocol: 'anthropic-messages' } },
    models: claudeModels,
    ...overrides,
  });
  const deepseek = {
    id: 'deepseek',
    name: 'DeepSeek',
    connected: true,
    remoteInvocationEnabled: true,
    agents: ['claude-code'],
    routing: { 'claude-code': { wireProtocol: 'anthropic-messages' } },
    models: {
      'claude-code': [
        { id: 'deepseek-v4', name: 'DeepSeek V4', efforts: [], contextWindow: 128_000 },
      ],
    },
  };
  const kimiEngine = {
    key: 'kimi:main',
    providerId: 'acp-plugin:kimi:main',
    name: 'Kimi',
    availability: { state: 'available' },
    remoteUse: { supported: true, enabled: true },
    models: [{ id: 'kimi-k3', displayName: 'Kimi K3', efforts: ['high'] }],
    permissionModes: [{ id: 'ask', displayName: 'Ask' }],
    defaultPermissionMode: 'ask',
  };
  const meta = (
    localProviders: unknown[],
    macbookProviders: unknown[] = [claude({ remoteInvocationEnabled: true }), deepseek],
  ): RunnerMetaResponse =>
    makeBaseMeta({
      deviceId: 'studio',
      favorites: [],
      pluginEngines: [],
      providers: localProviders,
      providerOrder: undefined,
      remoteCatalogs: [
        {
          deviceId: 'macbook',
          deviceName: 'MacBook',
          providers: macbookProviders,
          pluginEngines: [kimiEngine],
        },
        {
          deviceId: 'share:s1',
          deviceName: 'Ana',
          isShare: true,
          providers: [claude()],
          pluginEngines: [],
        },
      ],
    });
  const ids = (catalog: { otherItems: { id: string }[] }) => catalog.otherItems.map((i) => i.id);

  it('folds other computer copies and same-computer duplicates into the task computer entry', () => {
    const catalog = buildModelPickerCatalog(
      meta([claude(), claude({ id: 'anthropic-2', name: 'Claude 2' })]),
    );
    const listed = listedModelCatalog(catalog, null);
    expect(ids(listed)).toEqual([
      'model:anthropic:claude-opus-5-5',
      'remote:macbook:deepseek:deepseek-v4',
      'plugin:macbook:acp-plugin:kimi:main:kimi-k3',
      'remote:share:s1:anthropic:claude-opus-5-5',
    ]);
    expect(listed.allItems.every((item) => !item.askBeforeUse)).toBe(true);
    expect(catalog.allItems.map((i) => i.id)).toContain('remote:macbook:anthropic:claude-opus-5-5');
    expect(catalog.allItems.map((i) => i.id)).toContain('model:anthropic-2:claude-opus-5-5');
  });

  it('keeps the entry the task uses and folds the task computer entry into it', () => {
    const catalog = buildModelPickerCatalog(meta([claude()]));
    const remoteCopy = catalog.allItems.find(
      (i) => i.id === 'remote:macbook:anthropic:claude-opus-5-5',
    )!;
    expect(ids(listedModelCatalog(catalog, remoteCopy))).toEqual([
      'remote:macbook:anthropic:claude-opus-5-5',
      'remote:macbook:deepseek:deepseek-v4',
      'plugin:macbook:acp-plugin:kimi:main:kimi-k3',
      'remote:share:s1:anthropic:claude-opus-5-5',
    ]);

    const dupCatalog = buildModelPickerCatalog(
      meta([claude(), claude({ id: 'anthropic-2', name: 'Claude 2' })]),
    );
    const duplicate = dupCatalog.allItems.find((i) => i.id === 'model:anthropic-2:claude-opus-5-5')!;
    expect(ids(listedModelCatalog(dupCatalog, duplicate))).toContain(
      'model:anthropic-2:claude-opus-5-5',
    );
    expect(ids(listedModelCatalog(dupCatalog, duplicate))).not.toContain(
      'model:anthropic:claude-opus-5-5',
    );
  });

  it('lists the other computer copy with a question when this copy is signed out', () => {
    const signedOut = claude({
      connected: false,
      subscriptionAccount: { source: 'oauth', reconnectRequired: true },
    });
    const catalog = buildModelPickerCatalog(meta([signedOut]));
    const listed = listedModelCatalog(catalog, null);
    const askOf = (id: string) => listed.allItems.find((i) => i.id === id)?.askBeforeUse;
    expect(askOf('remote:macbook:anthropic:claude-opus-5-5')).toEqual({ providerName: 'Claude' });
    expect(askOf('remote:share:s1:anthropic:claude-opus-5-5')).toBeUndefined();
    expect(askOf('remote:macbook:deepseek:deepseek-v4')).toBeUndefined();
    expect(reconcileModelSelection(null, catalog)?.itemId).toBe(
      'remote:macbook:deepseek:deepseek-v4',
    );

    const onlyCopy = buildModelPickerCatalog(
      makeBaseMeta({
        deviceId: 'studio',
        favorites: [],
        pluginEngines: [],
        providers: [claude({ connected: false })],
        remoteCatalogs: [
          {
            deviceId: 'macbook',
            deviceName: 'MacBook',
            providers: [claude({ remoteInvocationEnabled: true })],
            pluginEngines: [],
          },
        ],
      }),
    );
    expect(onlyCopy.allItems.map((i) => i.id)).toEqual(['remote:macbook:anthropic:claude-opus-5-5']);
    expect(reconcileModelSelection(null, onlyCopy)).toBeNull();

    const remoteCopy = catalog.allItems.find(
      (i) => i.id === 'remote:macbook:anthropic:claude-opus-5-5',
    )!;
    const inUse = listedModelCatalog(catalog, remoteCopy).allItems.find(
      (i) => i.id === remoteCopy.id,
    );
    expect(inUse?.askBeforeUse).toBeUndefined();
  });

  it('keeps both entries when the other computer offers models this one lacks', () => {
    const wider = {
      'claude-code': [
        ...claudeModels['claude-code'],
        { id: 'claude-haiku-5', name: 'Haiku 5', efforts: [], contextWindow: 200_000 },
      ],
    };
    const catalog = buildModelPickerCatalog(
      meta([claude()], [claude({ remoteInvocationEnabled: true, models: wider })]),
    );
    expect(ids(listedModelCatalog(catalog, null))).toEqual(
      expect.arrayContaining([
        'model:anthropic:claude-opus-5-5',
        'remote:macbook:anthropic:claude-opus-5-5',
        'remote:macbook:anthropic:claude-haiku-5',
      ]),
    );
  });

  it('leaves the other computer copy listed when the task computer hides its own', () => {
    const catalog = buildModelPickerCatalog(meta([claude({ hidden: true })]));
    expect(ids(listedModelCatalog(catalog, null))).toContain(
      'remote:macbook:anthropic:claude-opus-5-5',
    );
  });

  it('keeps the listing rule through SSH thread filtering', () => {
    const catalog = buildModelPickerCatalog(
      meta([claude(), claude({ id: 'anthropic-2', name: 'Claude 2' })]),
    );
    const ssh = filterCatalogForThread(catalog, {
      remoteHostId: 'host-1',
      agentKind: 'claude-code',
    });
    expect(ids(listedModelCatalog(ssh, null))).toEqual(['model:anthropic:claude-opus-5-5']);
    expect(ssh.sources?.others).toEqual([]);
  });

  it('keeps API-key connections on each computer selectable', () => {
    const catalog = buildModelPickerCatalog(
      meta([claude(), { ...deepseek, remoteInvocationEnabled: undefined }]),
    );
    expect(ids(listedModelCatalog(catalog, null))).toEqual(
      expect.arrayContaining(['model:deepseek:deepseek-v4', 'remote:macbook:deepseek:deepseek-v4']),
    );
  });

  it('asks before a peer subscription that omits account metadata', () => {
    const catalog = buildModelPickerCatalog(
      meta(
        [claude({ connected: false })],
        [claude({ remoteInvocationEnabled: true, subscriptionAccountKeys: undefined })],
      ),
    );
    const copy = listedModelCatalog(catalog, null).allItems.find(
      (i) => i.id === 'remote:macbook:anthropic:claude-opus-5-5',
    );
    expect(copy?.askBeforeUse).toEqual({ providerName: 'Claude' });
  });

  it('leaves a provider group on the task computer out of folding', () => {
    const catalog = buildModelPickerCatalog(meta([claude({ group: { id: 'g1' } })]));
    expect(ids(listedModelCatalog(catalog, null))).toContain(
      'remote:macbook:anthropic:claude-opus-5-5',
    );
  });

  it('does not infer a peer copy that needs a question from directory history', () => {
    const catalog = buildModelPickerCatalog(meta([claude({ connected: false })]));
    const thread = {
      executorId: 'studio',
      workingDir: '/workspace/cindy',
      projectDir: '/workspace/cindy',
      agentKind: 'claude-code',
      model: 'claude-opus-5-5',
      providerId: 'anthropic',
      agentDeviceId: 'macbook',
      createdAt: 1,
      updatedAt: 1,
    };
    const find = (threads: (typeof thread)[]) =>
      findLastThreadModelSelectionForDir({
        threads,
        executorId: 'studio',
        workingDir: '/workspace/cindy',
        catalog,
      });
    expect(find([thread])).toBeNull();

    const twoPeers = buildModelPickerCatalog({
      ...meta([claude({ connected: false })]),
      remoteCatalogs: ['macbook', 'mini'].map((deviceId) => ({
        deviceId,
        deviceName: deviceId,
        providers: [claude({ remoteInvocationEnabled: true })],
        pluginEngines: [],
      })),
    });
    expect(
      findLastThreadModelSelectionForDir({
        threads: [{ ...thread, agentDeviceId: 'mini' }],
        executorId: 'studio',
        workingDir: '/workspace/cindy',
        catalog: twoPeers,
      }),
    ).toBeNull();
    expect(
      find([{ ...thread, providerId: 'deepseek', model: 'deepseek-v4' }])?.itemId,
    ).toBe('remote:macbook:deepseek:deepseek-v4');
  });

  it('keeps the reason whichever peer alias of the login is listed', () => {
    const local = claude({
      connected: false,
      subscriptionAccountKeys: undefined,
      subscriptionAccount: { source: 'oauth', reconnectRequired: true },
    });
    for (const order of [['anthropic-2', 'anthropic'], ['anthropic', 'anthropic-2']]) {
      const catalog = buildModelPickerCatalog(
        meta(
          [local],
          order.map((id) => claude({ id, remoteInvocationEnabled: true })),
        ),
      );
      const peerRows = listedModelCatalog(catalog, null).allItems.filter(
        (item) => item.agentDeviceId === 'macbook' && item.providerId.startsWith('anthropic'),
      );
      expect(peerRows).toHaveLength(1);
      expect(peerRows[0]!.askBeforeUse).toEqual({ providerName: 'Claude' });
      expect(reconcileModelSelection(null, catalog)?.itemId).toBe(
        'plugin:macbook:acp-plugin:kimi:main:kimi-k3',
      );
      expect(usesUnavailableSourceCopy(selectionForItem(peerRows[0]!), catalog)).toBe(true);
    }
  });

  it('gives a favorite on a folded peer alias the same reason as its listed entry', () => {
    const local = claude({
      connected: false,
      subscriptionAccountKeys: undefined,
      subscriptionAccount: { source: 'oauth', reconnectRequired: true },
    });
    const catalog = buildModelPickerCatalog({
      ...meta(
        [local],
        ['anthropic', 'anthropic-2'].map((id) => claude({ id, remoteInvocationEnabled: true })),
      ),
      favorites: [
        {
          uid: 'fav-alias',
          providerId: 'agent-device-favorite:["macbook","anthropic-2"]',
          modelId: 'claude-opus-5-5',
          agent: 'cc',
        },
      ],
    });
    const favorite = listedModelCatalog(catalog, null).primaryItems.find(
      (item) => item.favoriteUid === 'fav-alias',
    );
    expect(favorite?.providerId).toBe('anthropic-2');
    expect(favorite?.askBeforeUse).toEqual({ providerName: 'Claude' });
    expect(reconcileModelSelection(null, catalog)?.itemId).not.toBe(favorite?.id);
    expect(usesUnavailableSourceCopy(selectionForItem(favorite!), catalog)).toBe(true);
  });

  it('never treats a non-subscription connection as an unavailable copy of a signed-out login', () => {
    const peerRow = (localAuth: unknown, remoteAuth: unknown) => {
      const catalog = buildModelPickerCatalog(
        meta(
          [{ ...deepseek, auth: localAuth, connected: false, remoteInvocationEnabled: undefined }],
          [{ ...deepseek, auth: remoteAuth }],
        ),
      );
      return {
        catalog,
        row: listedModelCatalog(catalog, null).allItems.find(
          (item) => item.id === 'remote:macbook:deepseek:deepseek-v4',
        ),
      };
    };
    for (const method of ['apiKey', 'none', 'managed']) {
      for (const [localAuth, remoteAuth] of [
        [{ method }, { method }],
        [{ method }, undefined],
        [undefined, { method }],
      ]) {
        const { catalog, row } = peerRow(localAuth, remoteAuth);
        expect(row).toBeTruthy();
        expect(row?.askBeforeUse).toBeUndefined();
        expect(reconcileModelSelection(null, catalog)?.itemId).toBe(
          'remote:macbook:deepseek:deepseek-v4',
        );
      }
    }
    expect(peerRow({ method: 'oauth' }, { method: 'oauth' }).row?.askBeforeUse).toEqual({
      providerName: 'DeepSeek',
    });
    expect(peerRow(undefined, undefined).row?.askBeforeUse).toEqual({ providerName: 'DeepSeek' });
  });

  it('keeps a second peer login listed while the task uses the first', () => {
    const catalog = buildModelPickerCatalog(
      makeBaseMeta({
        deviceId: 'studio',
        favorites: [],
        pluginEngines: [],
        providers: [claude({ connected: false, subscriptionAccountKeys: undefined })],
        remoteCatalogs: [
          ['macbook', 'anthropic:work'],
          ['mini', 'anthropic:home'],
        ].map(([deviceId, key]) => ({
          deviceId: deviceId!,
          deviceName: deviceId!,
          providers: [claude({ remoteInvocationEnabled: true, subscriptionAccountKeys: [key!] })],
          pluginEngines: [],
        })),
      }),
    );
    const listed = ids(listedModelCatalog(catalog, { agentDeviceId: 'macbook', providerId: 'anthropic' }));
    expect(listed).toContain('remote:macbook:anthropic:claude-opus-5-5');
    expect(listed).toContain('remote:mini:anthropic:claude-opus-5-5');
  });

  it('keeps an other computer row whose model the task computer hides', () => {
    const wider = {
      'claude-code': [
        ...claudeModels['claude-code'],
        { id: 'claude-haiku-5', name: 'Haiku 5', efforts: [], contextWindow: 200_000 },
      ],
    };
    const catalog = buildModelPickerCatalog({
      ...meta([claude({ models: wider })], [claude({ remoteInvocationEnabled: true, models: wider })]),
      modelVisibilityOverrides: { 'claude-code:anthropic:claude-haiku-5': false },
    });
    const listed = ids(listedModelCatalog(catalog, null));
    expect(listed).toContain('model:anthropic:claude-opus-5-5');
    expect(listed).not.toContain('remote:macbook:anthropic:claude-opus-5-5');
    expect(listed).toContain('remote:macbook:anthropic:claude-haiku-5');
  });

  it('asks before a favorite pinned to a second equivalent computer', () => {
    const catalog = buildModelPickerCatalog(
      makeBaseMeta({
        deviceId: 'studio',
        favorites: [
          {
            uid: 'fav-mini',
            providerId: 'agent-device-favorite:["mini","anthropic"]',
            modelId: 'claude-opus-5-5',
            agent: 'cc',
          },
        ],
        pluginEngines: [],
        providers: [claude({ connected: false })],
        remoteCatalogs: ['macbook', 'mini'].map((deviceId) => ({
          deviceId,
          deviceName: deviceId,
          providers: [claude({ remoteInvocationEnabled: true })],
          pluginEngines: [],
        })),
      }),
    );
    const listed = listedModelCatalog(catalog, null);
    const favorite = listed.primaryItems.find((item) => item.favoriteUid === 'fav-mini');
    expect(favorite?.agentDeviceId).toBe('mini');
    expect(favorite?.askBeforeUse).toEqual({ providerName: 'Claude' });
    expect(ids(listed)).toEqual(['remote:macbook:anthropic:claude-opus-5-5']);
    expect(reconcileModelSelection(null, catalog)).toBeNull();

    const onMacbook = listedModelCatalog(catalog, { agentDeviceId: 'macbook', providerId: 'anthropic' });
    expect(
      onMacbook.primaryItems.find((item) => item.favoriteUid === 'fav-mini')?.askBeforeUse,
    ).toEqual({ providerName: 'Claude' });
    expect(
      onMacbook.allItems.find((item) => item.id === 'remote:macbook:anthropic:claude-opus-5-5')
        ?.askBeforeUse,
    ).toBeUndefined();
  });

  it('asks for a signed-out built-in slot only while the task still names it', () => {
    const slot = claude({ connected: false, source: 'builtin', subscriptionAccountKeys: undefined });
    const catalog = buildModelPickerCatalog(meta([slot]));
    const askOf = (current: { agentDeviceId: null; providerId: string } | null) =>
      listedModelCatalog(catalog, current).allItems.find(
        (item) => item.id === 'remote:macbook:anthropic:claude-opus-5-5',
      )?.askBeforeUse;
    expect(askOf(null)).toBeUndefined();
    expect(askOf({ agentDeviceId: null, providerId: 'anthropic' })).toEqual({
      providerName: 'Claude',
    });
  });
});

describe('effort display ordering', () => {
  it('preserves runner effort order through parseCapabilityModels so fallback defaultEffort stays unchanged when displayed in order', () => {
    const availableModels = parseCapabilityModels([
      { id: 'm-known', label: 'Known', efforts: ['ultra', 'max', 'minimal', 'xhigh'], defaultEffort: 'max' },
      { id: 'm-fallback', label: 'Fallback', efforts: ['high', 'low'], defaultEffort: null },
      { id: 'm-custom', label: 'Custom', efforts: ['high', 'adaptive', 'low'], defaultEffort: null },
    ]);
    expect(availableModels?.[1]?.efforts).toEqual(['high', 'low']);
    expect(availableModels?.[1]?.defaultEffort).toBeNull();

    const catalog = buildModelPickerCatalog(
      makeBaseMeta({
        providers: [],
        favorites: [],
        pluginEngines: [],
        agentCapabilities: { codex: { availableModels } },
      }),
    );
    const known = catalog.otherItems.find((item) => item.modelId === 'm-known')!;
    const fallback = catalog.otherItems.find((item) => item.modelId === 'm-fallback')!;
    const custom = catalog.otherItems.find((item) => item.modelId === 'm-custom')!;
    expect(known.harnesses[0]?.efforts).toEqual(['minimal', 'xhigh', 'max', 'ultra']);
    expect(known.defaultEffort).toBe('max');
    expect(fallback.harnesses[0]?.efforts).toEqual(['low', 'high']);
    expect(fallback.defaultEffort).toBe('high');
    expect(selectionForItem(fallback).effort).toBe('high');
    expect(custom.harnesses[0]?.efforts).toEqual(['high', 'adaptive', 'low']);
    expect(custom.defaultEffort).toBe('high');
  });

  it('orders builtin and plugin harness efforts for display and resolves defaultEffort via defaultEffortForCapabilities', () => {
    const entry = {
      providerId: 'relay',
      modelId: 'sub2api-model',
      displayName: 'Sub2API Model',
      candidates: ['codex', 'pi'],
      recommended: 'codex',
      capabilities: {
        codex: {
          agent: 'codex',
          wireModelId: 'sub2api-model',
          protocolMode: 'matching',
          nativeApi: null,
          outboundApi: null,
          efforts: ['max', 'low', 'high'],
          defaultEffort: null,
          defaultEffortSource: 'none',
          supportsFastMode: false,
          supportsUltrafastMode: false,
          contextWindow: 200_000,
          contextWindowVerified: true,
        },
        pi: {
          agent: 'pi',
          wireModelId: 'sub2api-model',
          protocolMode: 'matching',
          nativeApi: null,
          outboundApi: null,
          efforts: ['high', 'adaptive', 'low'],
          defaultEffort: null,
          defaultEffortSource: 'none',
          supportsFastMode: false,
          supportsUltrafastMode: false,
          contextWindow: 200_000,
          contextWindowVerified: true,
        },
      },
    } as unknown as UnifiedModelEntry;
    const builtin = buildBuiltinHarnesses(entry);
    expect(builtin[0]?.efforts).toEqual(['low', 'high', 'max']);
    expect(builtin[0]?.defaultEffort).toBe('high');
    expect(builtin[1]?.efforts).toEqual(['high', 'adaptive', 'low']);
    expect(builtin[1]?.defaultEffort).toBe('high');

    const engine = {
      key: 'demo:main',
      providerId: 'acp-plugin:demo:main',
      name: 'Demo',
      availability: { state: 'available' as const },
      models: [],
      permissionModes: [],
      defaultPermissionMode: 'ask',
    };
    const orderedPlugin = buildPluginHarness(engine, {
      id: 'p1',
      displayName: 'P1',
      efforts: ['xhigh', 'low', 'medium'],
    });
    expect(orderedPlugin.efforts).toEqual(['low', 'medium', 'xhigh']);
    expect(orderedPlugin.defaultEffort).toBe('medium');
    expect(
      buildPluginHarness(engine, {
        id: 'p2',
        displayName: 'P2',
        efforts: ['high', 'adaptive', 'low'],
      }).efforts,
    ).toEqual(['high', 'adaptive', 'low']);
  });
});

describe('user-sourced Pi context window verification flag', () => {
  const makePiProvider = (overrides: Record<string, unknown> = {}) => ({
    id: 'custom-pi',
    name: 'Custom Relay',
    source: 'user',
    connected: true,
    agents: ['codex', 'pi'],
    routing: { codex: {}, pi: {} },
    models: {
      codex: [{ id: 'shared-model', name: 'Shared Model', efforts: [], contextWindow: 500_000 }],
      pi: [
        { id: 'shared-model', name: 'Shared Model', efforts: [], contextWindow: 500_000 },
        {
          id: 'verified-model',
          name: 'Verified Model',
          efforts: [],
          contextWindow: 500_000,
          contextWindowVerified: true,
        },
        {
          id: 'override-model',
          name: 'Override Model',
          efforts: [],
          contextWindow: 500_000,
          contextWindowOverride: 256_000,
        },
      ],
    },
    ...overrides,
  });

  it('flags only unverified user Pi harnesses lacking a positive finite override across local, favorite, and remote items', () => {
    const catalog = buildModelPickerCatalog(
      makeBaseMeta({
        deviceId: 'studio',
        providers: [
          makePiProvider(),
          makePiProvider({ id: 'builtin-pi', name: 'Built-in', source: 'builtin' }),
        ],
        favorites: [
          { uid: 'fav-pi', providerId: 'custom-pi', modelId: 'shared-model', agent: 'pi' },
          { uid: 'fav-builtin', providerId: 'builtin-pi', modelId: 'shared-model', agent: 'pi' },
        ],
        pluginEngines: [],
        remoteCatalogs: [
          {
            deviceId: 'macbook',
            deviceName: 'MacBook',
            providers: [makePiProvider({ remoteInvocationEnabled: true })],
            pluginEngines: [],
          },
        ],
      }),
    );
    const harnessOf = (itemId: string, harnessId: 'codex' | 'pi') =>
      catalog.allItems.find((item) => item.id === itemId)?.harnesses.find((h) => h.id === harnessId);

    expect(harnessOf('model:custom-pi:shared-model', 'pi')?.contextWindowUnverified).toBe(true);
    expect(harnessOf('model:custom-pi:shared-model', 'codex')?.contextWindowUnverified).toBeUndefined();
    expect(harnessOf('model:custom-pi:verified-model', 'pi')?.contextWindowUnverified).toBeUndefined();
    expect(harnessOf('model:custom-pi:override-model', 'pi')?.contextWindowUnverified).toBeUndefined();
    expect(harnessOf('model:builtin-pi:shared-model', 'pi')?.contextWindowUnverified).toBeUndefined();
    expect(harnessOf('remote:macbook:custom-pi:shared-model', 'pi')?.contextWindowUnverified).toBe(true);

    const userFav = catalog.primaryItems.find((item) => item.favoriteUid === 'fav-pi');
    const builtinFav = catalog.primaryItems.find((item) => item.favoriteUid === 'fav-builtin');
    expect(userFav?.harnesses.find((h) => h.id === 'pi')?.contextWindowUnverified).toBe(true);
    expect(builtinFav?.harnesses.find((h) => h.id === 'pi')?.contextWindowUnverified).toBeUndefined();
  });

  it('omits unverified warning for synthetic standby share catalogs while keeping it on direct user shares', () => {
    const catalog = buildModelPickerCatalog(
      makeBaseMeta({
        deviceId: 'studio',
        providers: [],
        favorites: [],
        pluginEngines: [],
        remoteCatalogs: [
          {
            deviceId: 'share:standby-1',
            deviceName: 'Cindy',
            isShare: true,
            providers: [
              {
                id: 'shared-pi',
                name: 'Shared Pi',
                source: 'user',
                auth: { method: 'none' },
                routing: {},
                connected: true,
                remoteInvocationEnabled: true,
                agents: ['pi'],
                models: {
                  pi: [{ id: 'standby-model', name: 'Standby Model', efforts: [], contextWindow: 500_000 }],
                },
              },
            ],
            pluginEngines: [],
          },
          {
            deviceId: 'share:direct-1',
            deviceName: 'Studio',
            isShare: true,
            providers: [
              {
                id: 'direct-pi',
                name: 'Direct Pi',
                source: 'user',
                auth: { method: 'apiKey' },
                routing: { pi: {} },
                connected: true,
                remoteInvocationEnabled: true,
                agents: ['pi'],
                models: {
                  pi: [{ id: 'direct-model', name: 'Direct Model', efforts: [], contextWindow: 500_000 }],
                },
              },
            ],
            pluginEngines: [],
          },
        ],
      }),
    );
    const standbyHarness = catalog.allItems
      .find((item) => item.id === 'remote:share:standby-1:shared-pi:standby-model')
      ?.harnesses.find((h) => h.id === 'pi');
    const directHarness = catalog.allItems
      .find((item) => item.id === 'remote:share:direct-1:direct-pi:direct-model')
      ?.harnesses.find((h) => h.id === 'pi');
    expect(standbyHarness?.contextWindowUnverified).toBeUndefined();
    expect(directHarness?.contextWindowUnverified).toBe(true);
  });
});

describe('recommended default model tuple and effort fallback', () => {
  it('resolves default effort using defaultEffortForCapabilities preference order when preferredEffort is absent', () => {
    expect(resolveDefaultEffort(null, ['low', 'medium', 'high', 'xhigh'])).toBe('high');
    expect(resolveDefaultEffort(undefined, ['low', 'medium', 'xhigh'])).toBe('medium');
    expect(resolveDefaultEffort('', ['max', 'low', 'xhigh'])).toBe('low');
    expect(resolveDefaultEffort(null, ['custom-a', 'custom-b'])).toBe('custom-a');
    expect(resolveDefaultEffort('low', ['low', 'medium', 'high'])).toBe('low');
    expect(resolveDefaultEffort('unsupported', ['low', 'medium', 'high'])).toBe('high');
    expect(resolveDefaultEffort('high', [])).toBe('');
  });

  it('prefers OpenAI subscription codex flagship tuple order before Anthropic subscription and XD managed', () => {
    const makeProviders = (openAiModelIds: string[]) => [
      {
        id: 'anthropic',
        name: 'Claude',
        connected: true,
        access: { kind: 'subscription' as const },
        auth: { method: 'oauth' as const, native: 'anthropic' },
        agents: ['claude-code' as const],
        routing: { 'claude-code': { wireProtocol: 'anthropic-messages' as const } },
        models: {
          'claude-code': [
            {
              id: 'claude-opus-5-5',
              name: 'Opus 5.5',
              efforts: ['low', 'medium', 'high', 'max'],
              supportsFastMode: true,
            },
          ],
        },
      },
      {
        id: 'openai',
        name: 'Codex',
        connected: true,
        access: { kind: 'subscription' as const },
        auth: { method: 'oauth' as const, native: 'openai' },
        agents: ['codex' as const],
        routing: { codex: { wireProtocol: 'openai-responses' as const } },
        models: {
          codex: openAiModelIds.map((id, idx) => ({
            id,
            name: id,
            sortOrder: idx,
            efforts: ['low', 'medium', 'high', 'xhigh'],
          })),
        },
      },
    ];

    const pick = (openAiModelIds: string[]) =>
      reconcileModelSelection(
        null,
        buildModelPickerCatalog(
          makeBaseMeta({
            providers: makeProviders(openAiModelIds),
            favorites: [],
            pluginEngines: [],
          }),
        ),
      );

    expect(pick(['gpt-6.2-sol', 'gpt-6-astra', 'gpt-6.2-astra', 'gpt-6.3-astra'])).toEqual({
      itemId: 'model:openai:gpt-6.3-astra',
      harness: 'codex',
      effort: 'high',
      speed: false,
    });
    expect(pick(['gpt-6.2-sol', 'gpt-6-astra', 'gpt-6.2-astra'])?.itemId).toBe(
      'model:openai:gpt-6.2-astra',
    );
    expect(pick(['gpt-6.2-sol', 'gpt-6-astra'])?.itemId).toBe('model:openai:gpt-6-astra');
    expect(pick(['gpt-5-mini', 'gpt-6.2-sol'])?.itemId).toBe('model:openai:gpt-6.2-sol');
    expect(pick(['gpt-5-mini'])?.itemId).toBe('model:openai:gpt-5-mini');
  });

  it('skips API-key OpenAI for subscription default and falls through to Anthropic subscription then XD managed', () => {
    const withAnthropicSub = buildModelPickerCatalog(
      makeBaseMeta({
        providers: [
          {
            id: 'openai',
            name: 'OpenAI API',
            connected: true,
            access: { kind: 'api-key' as const },
            auth: { method: 'apiKey' as const, native: 'openai' },
            agents: ['codex' as const],
            routing: { codex: { wireProtocol: 'openai-responses' as const } },
            models: {
              codex: [
                {
                  id: 'gpt-6.3-astra',
                  name: 'GPT-6.3 Astra',
                  efforts: ['low', 'medium', 'high'],
                },
              ],
            },
          },
          {
            id: 'anthropic',
            name: 'Claude',
            connected: true,
            access: { kind: 'subscription' as const },
            auth: { method: 'oauth' as const, native: 'anthropic' },
            agents: ['claude-code' as const],
            routing: { 'claude-code': { wireProtocol: 'anthropic-messages' as const } },
            models: {
              'claude-code': [
                {
                  id: 'claude-sonnet-4-5',
                  name: 'Sonnet 4.5',
                  efforts: ['low', 'medium'],
                },
                {
                  id: 'claude-opus-5-5',
                  name: 'Opus 5.5',
                  efforts: ['low', 'medium', 'high', 'max'],
                },
              ],
            },
          },
        ],
        favorites: [],
        pluginEngines: [],
      }),
    );
    expect(reconcileModelSelection(null, withAnthropicSub)).toEqual({
      itemId: 'model:anthropic:claude-opus-5-5',
      harness: 'claude-code',
      effort: 'high',
      speed: false,
    });

    const withXdManaged = buildModelPickerCatalog(
      makeBaseMeta({
        providers: [
          {
            id: 'custom-api',
            name: 'Custom',
            source: 'user' as const,
            connected: true,
            access: { kind: 'api-key' as const },
            auth: { method: 'apiKey' as const },
            agents: ['pi' as const],
            routing: { pi: {} },
            models: {
              pi: [{ id: 'aaa-first-model', name: 'AAA First', efforts: ['low'] }],
            },
          },
          {
            id: 'xd',
            name: 'Cindy',
            connected: true,
            access: { kind: 'managed' as const },
            auth: { method: 'oauth' as const, native: 'xd' },
            agents: ['pi' as const, 'codex' as const],
            routing: { pi: {}, codex: {} },
            models: {
              pi: [
                {
                  id: 'auto',
                  name: 'Auto',
                  sortOrder: 1,
                  efforts: ['low', 'medium', 'high'],
                },
                {
                  id: 'auto/pro',
                  name: 'Cindy Auto Pro',
                  sortOrder: 2,
                  newSessionDefault: ['pi' as const],
                  efforts: ['low', 'medium', 'high'],
                },
              ],
            },
          },
        ],
        favorites: [],
        pluginEngines: [],
      }),
    );
    expect(reconcileModelSelection(null, withXdManaged)).toEqual({
      itemId: 'model:xd:auto/pro',
      harness: 'pi',
      effort: 'high',
      speed: false,
    });
  });

  it('supports XD silentSwitch models on non-pi agents and keeps favorites higher priority than product defaults', () => {
    const silentSwitchCatalog = buildModelPickerCatalog(
      makeBaseMeta({
        providers: [
          {
            id: 'custom-api',
            name: 'Custom',
            source: 'user' as const,
            connected: true,
            access: { kind: 'api-key' as const },
            auth: { method: 'apiKey' as const },
            agents: ['pi' as const],
            routing: { pi: {} },
            models: {
              pi: [{ id: 'aaa-first', name: 'AAA First', efforts: ['low'] }],
            },
          },
          {
            id: 'xd',
            name: 'Cindy',
            connected: true,
            access: { kind: 'managed' as const },
            auth: { method: 'oauth' as const, native: 'xd' },
            agents: ['pi' as const, 'codex' as const],
            routing: { pi: {}, codex: {} },
            models: {
              pi: [],
              codex: [
                {
                  id: 'auto',
                  name: 'Auto Codex',
                  silentSwitch: true,
                  efforts: ['low', 'medium'],
                },
              ],
            },
          },
        ],
        favorites: [],
        pluginEngines: [],
      }),
    );
    expect(reconcileModelSelection(null, silentSwitchCatalog)).toEqual({
      itemId: 'model:xd:auto',
      harness: 'codex',
      effort: 'medium',
      speed: false,
    });

    const favoriteWinsCatalog = buildModelPickerCatalog(
      makeBaseMeta({
        providers: [
          {
            id: 'openai',
            name: 'Codex',
            connected: true,
            access: { kind: 'subscription' as const },
            auth: { method: 'oauth' as const, native: 'openai' },
            agents: ['codex' as const],
            routing: { codex: { wireProtocol: 'openai-responses' as const } },
            models: {
              codex: [
                {
                  id: 'gpt-6.3-astra',
                  name: 'GPT-6.3 Astra',
                  efforts: ['low', 'medium', 'high'],
                },
              ],
            },
          },
          {
            id: 'anthropic',
            name: 'Claude',
            connected: true,
            access: { kind: 'subscription' as const },
            auth: { method: 'oauth' as const, native: 'anthropic' },
            agents: ['claude-code' as const],
            routing: { 'claude-code': { wireProtocol: 'anthropic-messages' as const } },
            models: {
              'claude-code': [
                {
                  id: 'claude-sonnet-4-5',
                  name: 'Sonnet 4.5',
                  efforts: ['low', 'medium', 'high'],
                },
              ],
            },
          },
        ],
        favorites: [
          {
            uid: 'fav-sonnet',
            providerId: 'anthropic',
            modelId: 'claude-sonnet-4-5',
            agent: 'claude-code',
            effort: 'low',
          },
        ],
        pluginEngines: [],
      }),
    );
    expect(reconcileModelSelection(null, favoriteWinsCatalog)).toEqual({
      itemId: 'fav:local:local:anthropic:claude-sonnet-4-5:fav-sonnet',
      harness: 'claude-code',
      effort: 'low',
      speed: false,
    });
  });

  it('ignores hidden models and remote-only OpenAI copies when picking local product defaults', () => {
    const catalog = buildModelPickerCatalog(
      makeBaseMeta({
        deviceId: 'local-mac',
        providers: [
          {
            id: 'openai',
            name: 'Codex',
            connected: true,
            access: { kind: 'subscription' as const },
            auth: { method: 'oauth' as const, native: 'openai' },
            agents: ['codex' as const],
            routing: { codex: { wireProtocol: 'openai-responses' as const } },
            models: {
              codex: [
                {
                  id: 'gpt-6.3-astra',
                  name: 'Disabled Astra',
                  disabled: true,
                  efforts: ['low', 'medium', 'high'],
                },
                {
                  id: 'gpt-6.2-astra',
                  name: 'Hidden By Visibility 6.2 Astra',
                  efforts: ['low', 'medium', 'high'],
                },
                {
                  id: 'gpt-6-astra',
                  name: 'Visible 6 Astra',
                  efforts: ['low', 'medium', 'high'],
                },
              ],
            },
          },
        ],
        modelVisibilityOverrides: { 'codex:openai:gpt-6.2-astra': false },
        favorites: [],
        pluginEngines: [],
        remoteCatalogs: [
          {
            deviceId: 'peer-studio',
            deviceName: 'Peer Studio',
            providers: [
              {
                id: 'openai',
                name: 'Codex',
                connected: true,
                remoteInvocationEnabled: true,
                access: { kind: 'subscription' as const },
                auth: { method: 'oauth' as const, native: 'openai' },
                agents: ['codex' as const],
                routing: { codex: { wireProtocol: 'openai-responses' as const } },
                models: {
                  codex: [
                    {
                      id: 'gpt-6.3-astra',
                      name: 'Remote 6.3 Astra',
                      efforts: ['low', 'medium', 'high'],
                    },
                  ],
                },
              },
            ],
            pluginEngines: [],
          },
        ],
      }),
    );

    expect(reconcileModelSelection(null, catalog)).toEqual({
      itemId: 'model:openai:gpt-6-astra',
      harness: 'codex',
      effort: 'high',
      speed: false,
    });
  });
});
