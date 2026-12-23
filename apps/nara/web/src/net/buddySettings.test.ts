import { COMPANION_DELETE_KEEP_PROJECT_PRIMITIVE } from '@cindy/device-link';
import { describe, expect, it, vi } from 'vitest';
import { createDemoBuddySettings } from '../dev/demoBuddySettings';
import {
  BOT_SETTINGS_ACTION_ID,
  BOT_SETTINGS_PROTOCOL_VERSION,
  TEAMMATES_COLLECTION_ID,
  deleteBuddyMemory,
  isBuddyMemoryUpdateWithinLimit,
  listBuddyMemories,
  loadBuddySettings,
  parseBuddySettingsError,
  readBuddyMemory,
  runBuddyLifecycle,
  saveBuddyMemorySettings,
  saveBuddyModel,
  saveBuddyPermissions,
  saveBuddyProfile,
  splitProfilePatch,
  updateBuddyMemory,
  uploadBuddyAvatar,
  type BuddySettingsSnapshot,
  type BuddySettingsTransport,
} from './buddySettings';

function makeStructuredTransport(overrides: Partial<BuddySettingsTransport> = {}): BuddySettingsTransport {
  let profile = {
    id: 'bot-clara',
    name: 'Clara',
    description: 'Finance & Ops',
    identitySource: 'Precise and calm',
    userContextSource: 'Monthly closing on the 25th',
    avatar: 'cindy://avatar/preset/cindy',
    avatarColor: 'teal',
    status: 'active',
    currentVersion: 4,
    capabilities: {
      harness: 'claude',
      model: 'claude-opus-5-5',
      providerId: 'anthropic',
      effort: 'medium',
      fastMode: false,
      modelChain: [
        {
          harness: 'claude',
          model: 'claude-opus-5-5',
          providerId: 'anthropic',
          effort: 'medium',
          fastMode: false,
        },
      ],
      modelChainOverride: null as unknown,
      modelOverride: null as unknown,
      memory: true,
      permissions: 'auto',
    },
  };

  return {
    remoteResourceManifest: vi.fn(async () => ({
      protocolVersion: 1,
      collections: [
        {
          id: TEAMMATES_COLLECTION_ID,
          resourceKind: 'bot',
          title: 'Buddies',
          actions: [{ id: BOT_SETTINGS_ACTION_ID, label: 'Settings' }],
        },
      ],
    })),
    remoteResourceGet: vi.fn(async () => ({
      ref: { collectionId: TEAMMATES_COLLECTION_ID, kind: 'bot', id: 'bot-clara' },
      revision: String(profile.currentVersion),
      display: { title: profile.name },
      links: [],
      blocks: [
        {
          id: 'permissions',
          primitive: 'form',
          fallbackMarkdown: profile.capabilities.permissions,
          data: {
            actionId: 'perm-grant-1',
            values: { permissions: profile.capabilities.permissions },
          },
        },
        {
          id: 'delete',
          primitive: 'action',
          fallbackMarkdown: 'Delete Buddy',
          data: { actionId: 'del-grant-1' },
        },
      ],
      actions: [
        { id: 'perm-grant-1', label: 'Permissions' },
        {
          id: 'del-grant-1',
          label: 'Delete Buddy',
          tone: 'destructive' as const,
          fields: [
            {
              id: 'keepLocalProject',
              label: 'Keep local project folder and automations',
              kind: 'toggle' as const,
            },
          ],
        },
      ],
    })),
    remoteResourceInvoke: vi.fn(async (_deviceId, request) => {
      if (request.actionId === 'perm-grant-1') {
        profile = {
          ...profile,
          currentVersion: profile.currentVersion + 1,
          capabilities: {
            ...profile.capabilities,
            permissions: String(request.input?.permissions ?? 'ask'),
          },
        };
        return { effects: [] };
      }
      const input = request.input ?? {};
      const op = String(input.op ?? '');
      const args = (input.args ?? {}) as Record<string, unknown>;
      if (op === 'caps') {
        return {
          effects: [],
          result: {
            ok: true,
            value: {
              version: BOT_SETTINGS_PROTOCOL_VERSION,
              ops: [
                'caps',
                'profile.get',
                'profile.update',
                'profile.acceptModelSelection',
                'profile.chooseAvatar',
                'models.default',
                'memory.list',
                'memory.read',
                'memory.update',
                'memory.delete',
                'lifecycle.run',
              ],
            },
          },
        };
      }
      if (op === 'profile.get') {
        return { effects: [], result: { ok: true, value: { profile } } };
      }
      if (op === 'models.default') {
        return {
          effects: [],
          result: {
            ok: true,
            value: {
              modelChain: [
                {
                  harness: 'claude',
                  model: 'claude-opus-5-5',
                  providerId: 'anthropic',
                  effort: 'medium',
                  fastMode: false,
                },
              ],
            },
          },
        };
      }
      if (op === 'profile.update' || op === 'profile.acceptModelSelection') {
        const patch = (args.patch ?? {}) as Record<string, unknown>;
        profile = {
          ...profile,
          ...(typeof patch.name === 'string' ? { name: patch.name } : {}),
          ...(typeof patch.description === 'string' ? { description: patch.description } : {}),
          ...(typeof patch.identitySource === 'string' ? { identitySource: patch.identitySource } : {}),
          ...(typeof patch.userContextSource === 'string'
            ? { userContextSource: patch.userContextSource }
            : {}),
          ...(typeof patch.avatar === 'string' ? { avatar: patch.avatar } : {}),
          ...(typeof patch.avatarColor === 'string' ? { avatarColor: patch.avatarColor } : {}),
          currentVersion: profile.currentVersion + 1,
          capabilities: {
            ...profile.capabilities,
            ...(patch.capabilities && typeof patch.capabilities === 'object'
              ? (patch.capabilities as Record<string, unknown>)
              : {}),
          },
        };
        return { effects: [], result: { ok: true, value: { profile } } };
      }
      if (op === 'profile.chooseAvatar') {
        profile = { ...profile, avatar: 'cindy-media://blobs/uploaded.jpg', currentVersion: profile.currentVersion + 1 };
        return { effects: [], result: { ok: true, value: { profile } } };
      }
      if (op === 'memory.list') {
        return {
          effects: [],
          result: {
            ok: true,
            value: [
              {
                filename: 'user_notes.md',
                type: 'user',
                title: 'Notes',
                preview: 'Short preview',
                updatedAt: '2026-12-10T10:00:00.000Z',
              },
            ],
          },
        };
      }
      if (op === 'memory.read') {
        return {
          effects: [],
          result: {
            ok: true,
            value: {
              filename: 'user_notes.md',
              type: 'user',
              title: 'Notes',
              body: 'Full body',
              updatedAt: '2026-12-10T10:00:00.000Z',
            },
          },
        };
      }
      if (op === 'memory.update') {
        return {
          effects: [],
          result: {
            ok: true,
            value: {
              filename: 'user_notes.md',
              type: 'user',
              title: String(args.title ?? ''),
              body: String(args.body ?? ''),
              updatedAt: '2026-12-11T10:00:00.000Z',
            },
          },
        };
      }
      if (op === 'memory.delete') {
        return { effects: [], result: { ok: true, value: null } };
      }
      if (op === 'lifecycle.run') {
        return {
          effects: [],
          result: {
            ok: true,
            value: { status: args.action === 'delete' ? 'deleted' : 'active', warnings: [] },
          },
        };
      }
      return { effects: [], result: { ok: false, code: 'UNSUPPORTED_CAPABILITY', message: 'No op' } };
    }),
    ...overrides,
  };
}

describe('buddySettings remote client', () => {
  it('splits oversized profile patches cleanly across text fields and rejects oversized single parts before mutating', async () => {
    const partA = 'x'.repeat(32_000);
    const partB = 'y'.repeat(32_000);
    const parts = splitProfilePatch({
      avatarColor: 'amber',
      identitySource: partA,
      userContextSource: partB,
    });
    expect(parts).toEqual([
      { avatarColor: 'amber' },
      { identitySource: partA },
      { userContextSource: partB },
    ]);

    const transport = makeStructuredTransport();
    const snap = await loadBuddySettings('dev-1', 'bot-clara', 'en', transport);
    vi.mocked(transport.remoteResourceInvoke).mockClear();
    await expect(
      saveBuddyProfile(
        'dev-1',
        'bot-clara',
        { name: 'Clara New', identitySource: 'z'.repeat(60_000) },
        snap,
        'en',
        transport,
      ),
    ).rejects.toMatchObject({ code: 'PAYLOAD_TOO_LARGE' });
    expect(transport.remoteResourceInvoke).not.toHaveBeenCalled();
  });

  it('preserves configured fallback model routes when editing the primary model', async () => {
    const transport = makeStructuredTransport();
    const snap = await loadBuddySettings('dev-1', 'bot-clara', 'en', transport);
    const fallbackRoute = {
      harness: 'codex' as const,
      model: 'gpt-6.2-sol',
      providerId: 'openai',
      effort: 'medium',
      fastMode: false,
    };
    const snapWithFallback: BuddySettingsSnapshot = {
      ...snap,
      profile: {
        ...snap.profile,
        modelChain: [snap.profile.modelRoute!, fallbackRoute],
      },
    };
    const nextPrimary = {
      harness: 'claude' as const,
      model: 'claude-opus-5-5',
      providerId: 'anthropic',
      effort: 'high',
      fastMode: true,
    };
    await saveBuddyModel(
      'dev-1',
      'bot-clara',
      { followsDefault: false, modelRoute: nextPrimary },
      snapWithFallback,
      'en',
      transport,
    );
    expect(transport.remoteResourceInvoke).toHaveBeenCalledWith(
      'dev-1',
      expect.objectContaining({
        input: expect.objectContaining({
          op: 'profile.acceptModelSelection',
          args: expect.objectContaining({
            patch: expect.objectContaining({
              capabilities: expect.objectContaining({
                modelChain: [nextPrimary, fallbackRoute],
                modelChainOverride: [nextPrimary, fallbackRoute],
              }),
            }),
          }),
        }),
      }),
    );
  });

  it('loads structured settings and saves profile, avatar, model, memory, permissions, and lifecycle', async () => {
    const transport = makeStructuredTransport();
    const snap = await loadBuddySettings('dev-1', 'bot-clara', 'en', transport);

    expect(snap.capabilities.mode).toBe('structured');
    expect(snap.capabilities.canEditPermissions).toBe(true);
    expect(snap.capabilities.canKeepLocalProjectOnDelete).toBe(true);
    expect(transport.remoteResourceGet).toHaveBeenCalledWith(
      'dev-1',
      expect.objectContaining({
        client: expect.objectContaining({
          primitives: expect.arrayContaining([COMPANION_DELETE_KEEP_PROJECT_PRIMITIVE]),
        }),
      }),
    );
    expect(snap.profile.name).toBe('Clara');
    expect(snap.profile.permissions).toBe('auto');
    expect(snap.defaultModelRoute?.model).toBe('claude-opus-5-5');

    const afterProfile = await saveBuddyProfile(
      'dev-1',
      'bot-clara',
      { name: 'Clara Ops', avatar: 'cindy://avatar/preset/dash' },
      snap,
      'en',
      transport,
    );
    expect(afterProfile.profile.name).toBe('Clara Ops');
    expect(transport.remoteResourceInvoke).toHaveBeenCalledWith(
      'dev-1',
      expect.objectContaining({
        input: expect.objectContaining({
          op: 'profile.update',
          args: {
            patch: {
              name: 'Clara Ops',
              avatar: 'cindy://avatar/preset/dash',
              expectedAvatar: 'cindy://avatar/preset/cindy',
            },
          },
        }),
      }),
    );

    const afterAvatar = await uploadBuddyAvatar(
      'dev-1',
      'bot-clara',
      'AAAA',
      afterProfile,
      'en',
      transport,
    );
    expect(afterAvatar.profile.avatar).toBe('cindy-media://blobs/uploaded.jpg');

    const afterModel = await saveBuddyModel(
      'dev-1',
      'bot-clara',
      {
        followsDefault: false,
        modelRoute: {
          harness: 'codex',
          model: 'gpt-6.2-astra',
          providerId: 'openai',
          effort: 'high',
          fastMode: true,
        },
      },
      afterAvatar,
      'en',
      transport,
    );
    expect(afterModel.profile.followsDefaultModel).toBe(false);
    expect(afterModel.profile.modelRoute?.model).toBe('gpt-6.2-astra');

    const afterMemory = await saveBuddyMemorySettings(
      'dev-1',
      'bot-clara',
      { memoryEnabled: false, userContextSource: 'Updated notes' },
      afterModel,
      'en',
      transport,
    );
    expect(afterMemory.profile.memoryEnabled).toBe(false);
    expect(afterMemory.profile.userContextSource).toBe('Updated notes');

    const afterPerms = await saveBuddyPermissions(
      'dev-1',
      'bot-clara',
      'trusted',
      afterMemory,
      'en',
      transport,
    );
    expect(afterPerms.profile.permissions).toBe('trusted');
    expect(afterPerms.profile.currentVersion).toBeGreaterThan(afterMemory.profile.currentVersion);

    const list = await listBuddyMemories('dev-1', 'bot-clara', '', afterPerms, 'en', transport);
    expect(list).toHaveLength(1);
    const detail = await readBuddyMemory('dev-1', 'bot-clara', list[0]!, afterPerms, 'en', transport);
    expect(detail.body).toBe('Full body');
    const updated = await updateBuddyMemory(
      'dev-1',
      'bot-clara',
      {
        filename: detail.filename,
        type: detail.type,
        title: 'Updated Notes',
        body: 'New content',
        expectedUpdatedAt: detail.updatedAt,
      },
      afterPerms,
      'en',
      transport,
    );
    expect(updated.title).toBe('Updated Notes');
    await deleteBuddyMemory(
      'dev-1',
      'bot-clara',
      { filename: updated.filename, expectedUpdatedAt: updated.updatedAt },
      afterPerms,
      'en',
      transport,
    );

    const lifecycleRes = await runBuddyLifecycle(
      'dev-1',
      'bot-clara',
      { action: 'delete', keepLocalProject: false },
      afterPerms,
      'en',
      transport,
    );
    expect(lifecycleRes.status).toBe('deleted');
    expect(transport.remoteResourceInvoke).toHaveBeenLastCalledWith(
      'dev-1',
      expect.objectContaining({
        input: {
          v: BOT_SETTINGS_PROTOCOL_VERSION,
          op: 'lifecycle.run',
          args: {
            action: 'delete',
            confirmName: 'Clara Ops',
            keepLocalProject: false,
            keepTaskHistory: false,
            worktreeDisposition: 'recycle',
          },
        },
      }),
    );

    await runBuddyLifecycle(
      'dev-1',
      'bot-clara',
      { action: 'delete', keepLocalProject: true },
      afterPerms,
      'en',
      transport,
    );
    expect(transport.remoteResourceInvoke).toHaveBeenLastCalledWith(
      'dev-1',
      expect.objectContaining({
        input: {
          v: BOT_SETTINGS_PROTOCOL_VERSION,
          op: 'lifecycle.run',
          args: {
            action: 'delete',
            keepLocalProject: true,
            keepTaskHistory: true,
            worktreeDisposition: 'retain',
          },
        },
      }),
    );

    await runBuddyLifecycle(
      'dev-1',
      'bot-clara',
      { action: 'restart' },
      afterPerms,
      'en',
      transport,
    );
    expect(transport.remoteResourceInvoke).toHaveBeenLastCalledWith(
      'dev-1',
      expect.objectContaining({
        input: {
          v: BOT_SETTINGS_PROTOCOL_VERSION,
          op: 'lifecycle.run',
          args: { action: 'restart' },
        },
      }),
    );
  });

  it('falls back to resource form actions on legacy hosts and degrades cleanly on headless hosts', async () => {
    const legacyTransport: BuddySettingsTransport = {
      remoteResourceManifest: vi.fn(async () => ({
        protocolVersion: 1,
        collections: [{ id: TEAMMATES_COLLECTION_ID, resourceKind: 'bot', title: 'Buddies', actions: [] }],
      })),
      remoteResourceGet: vi.fn(async () => ({
        ref: { collectionId: TEAMMATES_COLLECTION_ID, kind: 'bot', id: 'bot-1' },
        revision: '1',
        display: { title: 'Headless Bot', status: { label: 'Needs attention', tone: 'warning' as const } },
        links: [],
        blocks: [
          { id: 'delete', primitive: 'action', fallbackMarkdown: 'Delete', data: { actionId: 'del-1' } },
        ],
        actions: [{ id: 'del-1', label: 'Delete Buddy', tone: 'destructive' }],
      })),
      remoteResourceInvoke: vi.fn(async () => ({
        effects: [{ kind: 'toast' as const, message: 'Deleted with cleanup pending' }],
      })),
    };

    const snap = await loadBuddySettings('dev-headless', 'bot-1', 'en', legacyTransport);
    expect(snap.capabilities.mode).toBe('resource');
    expect(snap.capabilities.canEditProfile).toBe(false);
    expect(snap.capabilities.canDelete).toBe(true);
    expect(snap.capabilities.canKeepLocalProjectOnDelete).toBe(false);
    expect(snap.capabilities.permissionsReported).toBe(false);
    expect(snap.capabilities.modelReported).toBe(false);
    expect(snap.capabilities.memoryReported).toBe(false);
    expect(snap.profile.permissions).toBeNull();
    expect(snap.profile.status).toBeNull();
    expect(snap.profile.statusDisplayLabel).toBe('Needs attention');

    const res = await runBuddyLifecycle(
      'dev-headless',
      'bot-1',
      { action: 'delete' },
      snap,
      'en',
      legacyTransport,
    );
    expect(res.status).toBe('deleted');
    expect(res.hostMessage).toBe('Deleted with cleanup pending');
    expect(legacyTransport.remoteResourceGet).toHaveBeenCalledTimes(1);
    expect(legacyTransport.remoteResourceInvoke).toHaveBeenCalledWith(
      'dev-headless',
      expect.objectContaining({
        actionId: 'del-1',
        input: { confirmName: 'Headless Bot' },
      }),
    );

    await expect(
      runBuddyLifecycle(
        'dev-headless',
        'bot-1',
        { action: 'delete', keepLocalProject: true },
        snap,
        'en',
        legacyTransport,
      ),
    ).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
  });

  it('sends keepLocalProject on upgraded resource hosts and falls back on legacy structured hosts', async () => {
    const upgradedResourceTransport: BuddySettingsTransport = {
      remoteResourceManifest: vi.fn(async () => ({
        protocolVersion: 1,
        collections: [{ id: TEAMMATES_COLLECTION_ID, resourceKind: 'bot', title: 'Buddies', actions: [] }],
      })),
      remoteResourceGet: vi.fn(async () => ({
        ref: { collectionId: TEAMMATES_COLLECTION_ID, kind: 'bot', id: 'bot-2' },
        revision: '2',
        display: { title: 'Upgraded Resource Bot' },
        links: [],
        blocks: [
          { id: 'delete', primitive: 'action', fallbackMarkdown: 'Delete', data: { actionId: 'del-2' } },
        ],
        actions: [
          {
            id: 'del-2',
            label: 'Delete Buddy',
            tone: 'destructive' as const,
            fields: [{ id: 'keepLocalProject', label: 'Keep local project', kind: 'toggle' as const }],
          },
        ],
      })),
      remoteResourceInvoke: vi.fn(async () => ({
        effects: [{ kind: 'toast' as const, message: 'Buddy deleted' }],
      })),
    };

    const upgradedSnap = await loadBuddySettings('dev-upgraded', 'bot-2', 'en', upgradedResourceTransport);
    expect(upgradedSnap.capabilities.canKeepLocalProjectOnDelete).toBe(true);

    await runBuddyLifecycle(
      'dev-upgraded',
      'bot-2',
      { action: 'delete', keepLocalProject: true },
      upgradedSnap,
      'en',
      upgradedResourceTransport,
    );
    expect(upgradedResourceTransport.remoteResourceInvoke).toHaveBeenLastCalledWith(
      'dev-upgraded',
      expect.objectContaining({
        actionId: 'del-2',
        input: { keepLocalProject: true },
      }),
    );

    await runBuddyLifecycle(
      'dev-upgraded',
      'bot-2',
      { action: 'delete', keepLocalProject: false },
      { ...upgradedSnap, resourceActionIds: undefined },
      'en',
      upgradedResourceTransport,
    );
    expect(upgradedResourceTransport.remoteResourceInvoke).toHaveBeenLastCalledWith(
      'dev-upgraded',
      expect.objectContaining({
        actionId: 'del-2',
        input: { keepLocalProject: false },
      }),
    );

    const legacyStructuredTransport = makeStructuredTransport({
      remoteResourceGet: vi.fn(async () => ({
        ref: { collectionId: TEAMMATES_COLLECTION_ID, kind: 'bot', id: 'bot-clara' },
        revision: '4',
        display: { title: 'Clara' },
        links: [],
        blocks: [{ id: 'delete', primitive: 'action', fallbackMarkdown: 'Delete', data: { actionId: 'del-old' } }],
        actions: [
          {
            id: 'del-old',
            label: 'Delete Buddy',
            tone: 'destructive' as const,
            fields: [{ id: 'confirmName', label: 'Name', kind: 'text' as const, required: true }],
          },
        ],
      })),
    });

    const legacySnap = await loadBuddySettings('dev-legacy', 'bot-clara', 'en', legacyStructuredTransport);
    expect(legacySnap.capabilities.mode).toBe('structured');
    expect(legacySnap.capabilities.canKeepLocalProjectOnDelete).toBe(false);
    await expect(
      runBuddyLifecycle('dev-legacy', 'bot-clara', { action: 'delete', keepLocalProject: true }, legacySnap, 'en', legacyStructuredTransport),
    ).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });

    const downgradedResourceGet = vi
      .fn<BuddySettingsTransport['remoteResourceGet']>()
      .mockResolvedValueOnce({
        ref: { collectionId: TEAMMATES_COLLECTION_ID, kind: 'bot', id: 'bot-clara' },
        revision: '4',
        display: { title: 'Clara' },
        links: [],
        blocks: [{ id: 'delete', primitive: 'action', fallbackMarkdown: 'Delete', data: { actionId: 'del-1' } }],
        actions: [
          {
            id: 'del-1',
            label: 'Delete Buddy',
            tone: 'destructive' as const,
            fields: [{ id: 'keepLocalProject', label: 'Keep local project', kind: 'toggle' as const }],
          },
        ],
      })
      .mockResolvedValueOnce({
        ref: { collectionId: TEAMMATES_COLLECTION_ID, kind: 'bot', id: 'bot-clara' },
        revision: '4',
        display: { title: 'Clara' },
        links: [],
        blocks: [{ id: 'delete', primitive: 'action', fallbackMarkdown: 'Delete', data: { actionId: 'del-1' } }],
        actions: [
          {
            id: 'del-1',
            label: 'Delete Buddy',
            tone: 'destructive' as const,
            fields: [{ id: 'confirmName', label: 'Name', kind: 'text' as const, required: true }],
          },
        ],
      });
    const downgradedTransport = makeStructuredTransport({ remoteResourceGet: downgradedResourceGet });
    const downgradedSnap = await loadBuddySettings('dev-downgrade', 'bot-clara', 'en', downgradedTransport);
    expect(downgradedSnap.capabilities.canKeepLocalProjectOnDelete).toBe(true);
    const invokeCountBeforeDowngradeDelete = vi.mocked(downgradedTransport.remoteResourceInvoke).mock.calls.length;
    await expect(
      runBuddyLifecycle(
        'dev-downgrade',
        'bot-clara',
        { action: 'delete', keepLocalProject: true },
        downgradedSnap,
        'en',
        downgradedTransport,
      ),
    ).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    expect(vi.mocked(downgradedTransport.remoteResourceInvoke).mock.calls.length).toBe(invokeCountBeforeDowngradeDelete);

    await runBuddyLifecycle(
      'dev-legacy',
      'bot-clara',
      { action: 'delete' },
      legacySnap,
      'en',
      legacyStructuredTransport,
    );
    expect(legacyStructuredTransport.remoteResourceInvoke).toHaveBeenLastCalledWith(
      'dev-legacy',
      expect.objectContaining({
        input: {
          v: BOT_SETTINGS_PROTOCOL_VERSION,
          op: 'lifecycle.run',
          args: {
            action: 'delete',
            confirmName: 'Clara',
            keepLocalProject: false,
            keepTaskHistory: false,
            worktreeDisposition: 'recycle',
          },
        },
      }),
    );
  });

  it('supports keepLocalProject in default demo mode and preserves legacy fallback in legacy demo mode', async () => {
    const deletedEvents: Array<{ botId: string; keepLocalProject: boolean }> = [];
    const demo = createDemoBuddySettings('default', Date.now(), vi.fn(), (_dev, botId, _sessions, opts) => {
      deletedEvents.push({ botId, keepLocalProject: opts?.keepLocalProject === true });
    });
    const demoTransport: BuddySettingsTransport = {
      remoteResourceManifest: async (dev) => demo.handleManifest(dev),
      remoteResourceGet: async (dev, req) => demo.handleGet(dev, req),
      remoteResourceInvoke: async (dev, req) => demo.handleInvoke(dev, req),
    };

    const claraSnap = await loadBuddySettings('runner-studio', 'bot-clara', 'en', demoTransport);
    expect(claraSnap.capabilities.canKeepLocalProjectOnDelete).toBe(true);
    await runBuddyLifecycle('runner-studio', 'bot-clara', { action: 'delete', keepLocalProject: true }, claraSnap, 'en', demoTransport);

    const dashSnap = await loadBuddySettings('runner-studio', 'bot-dash', 'en', demoTransport);
    await runBuddyLifecycle('runner-studio', 'bot-dash', { action: 'delete', keepLocalProject: false }, dashSnap, 'en', demoTransport);

    expect(deletedEvents).toEqual([
      { botId: 'bot-clara', keepLocalProject: true },
      { botId: 'bot-dash', keepLocalProject: false },
    ]);

    const legacyDemo = createDemoBuddySettings('legacy', Date.now(), vi.fn());
    const legacyDemoTransport: BuddySettingsTransport = {
      remoteResourceManifest: async (dev) => legacyDemo.handleManifest(dev),
      remoteResourceGet: async (dev, req) => legacyDemo.handleGet(dev, req),
      remoteResourceInvoke: async (dev, req) => legacyDemo.handleInvoke(dev, req),
    };
    const legacySnap = await loadBuddySettings('runner-studio', 'bot-clara', 'en', legacyDemoTransport);
    expect(legacySnap.capabilities.mode).toBe('resource');
    expect(legacySnap.capabilities.canKeepLocalProjectOnDelete).toBe(false);
    const legacyDeleteRes = await runBuddyLifecycle('runner-studio', 'bot-clara', { action: 'delete' }, legacySnap, 'en', legacyDemoTransport);
    expect(legacyDeleteRes.status).toBe('deleted');
  });

  it('rejects resource-mode memory update when revision changed without a held grant', async () => {
    const resourceSnap: BuddySettingsSnapshot = {
      profile: {
        id: 'bot-1',
        name: 'Legacy',
        description: '',
        identitySource: '',
        userContextSource: '',
        avatar: '',
        avatarColor: '',
        status: null,
        currentVersion: 1,
        followsDefaultModel: true,
        modelRoute: null,
        memoryEnabled: true,
        permissions: null,
      },
      defaultModelRoute: null,
      capabilities: {
        mode: 'resource',
        canEditProfile: false,
        canChooseAvatar: false,
        canEditAvatarPreset: false,
        canEditModel: false,
        canEditMemory: false,
        canManageMemories: true,
        canEditPermissions: false,
        canRestart: false,
        canResume: false,
        canDelete: false,
        ops: new Set(),
      },
    };
    const transport: BuddySettingsTransport = {
      remoteResourceManifest: vi.fn(async () => null),
      remoteResourceGet: vi.fn(async () => ({
        ref: { collectionId: TEAMMATES_COLLECTION_ID, kind: 'bot', id: 'settings:bot-1/memory/a.md' },
        revision: '2026-12-11T12:00:00.000Z',
        display: { title: 'Note' },
        links: [],
        blocks: [
          { id: 'entry', primitive: 'form', fallbackMarkdown: '', data: { actionId: 'entry-new', values: { title: 'Note', body: 'Newer' } } },
        ],
        actions: [{ id: 'entry-new', label: 'Save' }],
      })),
      remoteResourceInvoke: vi.fn(async () => ({ effects: [] })),
    };

    await expect(
      updateBuddyMemory(
        'dev-1',
        'bot-1',
        {
          filename: 'a.md',
          type: 'user',
          title: 'Edited',
          body: 'Stale edit',
          expectedUpdatedAt: '2026-12-11T09:00:00.000Z',
          resourceId: 'settings:bot-1/memory/a.md',
        },
        resourceSnap,
        'en',
        transport,
      ),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(transport.remoteResourceInvoke).not.toHaveBeenCalled();
  });

  it('extracts structured error codes from IPC error messages', () => {
    const duplicate = parseBuddySettingsError(
      new Error('[IPC_ERROR] [ALREADY_EXISTS] Duplicate name'),
    );
    expect(duplicate.code).toBe('ALREADY_EXISTS');
    expect(duplicate.message).toBe('Duplicate name');
  });

  it('recognizes legacy explicit model selections when override markers are omitted', async () => {
    const legacyStructured = makeStructuredTransport({
      remoteResourceGet: vi.fn(async () => null),
      remoteResourceInvoke: vi.fn(async (_deviceId, request) => {
        const input = request.input as { op?: string };
        if (input.op === 'caps') {
          return { effects: [], result: { ok: true, value: { version: 1, ops: ['profile.get', 'profile.update'] } } };
        }
        return {
          effects: [],
          result: {
            ok: true,
            value: {
              profile: {
                id: 'bot-legacy',
                name: 'Legacy',
                status: 'active',
                currentVersion: 2,
                capabilities: {
                  harness: 'codex',
                  model: 'gpt-6.2-astra',
                  providerId: 'openai',
                  modelChain: [
                    {
                      harness: 'codex',
                      model: 'gpt-6.2-astra',
                      providerId: 'openai',
                      effort: 'high',
                      fastMode: false,
                    },
                  ],
                },
              },
            },
          },
        };
      }),
    });

    const snap = await loadBuddySettings('dev-1', 'bot-legacy', 'en', legacyStructured);
    expect(snap.profile.followsDefaultModel).toBe(false);
    expect(snap.profile.modelRoute?.model).toBe('gpt-6.2-astra');
  });

  it('honors resource followsDefault for projected null override markers and clears on model save', async () => {
    const projectedProfile = {
      id: 'bot-projected',
      name: 'Projected',
      description: 'Legacy chain',
      status: 'active',
      currentVersion: 3,
      capabilities: {
        harness: 'codex',
        model: 'gpt-6.2-astra',
        providerId: 'openai',
        modelOverride: null,
        modelChainOverride: null,
        modelChain: [
          {
            harness: 'codex',
            model: 'gpt-6.2-astra',
            providerId: 'openai',
            effort: 'high',
            fastMode: false,
          },
        ],
      },
    };
    const projectedTransport = makeStructuredTransport({
      remoteResourceGet: vi.fn(async () => ({
        ref: { collectionId: TEAMMATES_COLLECTION_ID, kind: 'bot', id: 'bot-projected' },
        revision: 'rev-projected',
        display: { title: 'Projected' },
        links: [],
        blocks: [
          {
            id: 'models',
            primitive: 'form',
            fallbackMarkdown: '',
            data: { actionId: 'models-1', values: { followsDefault: false } },
          },
        ],
        actions: [{ id: 'models-1', label: 'Save' }],
      })),
      remoteResourceInvoke: vi.fn(async (_deviceId, request) => {
        const input = request.input as { op?: string };
        if (input.op === 'caps') {
          return {
            effects: [],
            result: {
              ok: true,
              value: { version: 1, ops: ['profile.get', 'profile.update', 'profile.acceptModelSelection'] },
            },
          };
        }
        if (input.op === 'profile.update') {
          return {
            effects: [],
            result: { ok: true, value: { profile: { ...projectedProfile, name: 'Projected Renamed', currentVersion: 4 } } },
          };
        }
        if (input.op === 'profile.acceptModelSelection') {
          return {
            effects: [],
            result: { ok: true, value: { profile: { ...projectedProfile, currentVersion: 5 } } },
          };
        }
        return { effects: [], result: { ok: true, value: { profile: projectedProfile } } };
      }),
    });

    const loaded = await loadBuddySettings('dev-1', 'bot-projected', 'en', projectedTransport);
    expect(loaded.profile.followsDefaultModel).toBe(false);

    const afterProfileSave = await saveBuddyProfile(
      'dev-1',
      'bot-projected',
      { name: 'Projected Renamed' },
      loaded,
      'en',
      projectedTransport,
    );
    expect(afterProfileSave.profile.followsDefaultModel).toBe(false);

    const afterModelReset = await saveBuddyModel(
      'dev-1',
      'bot-projected',
      { followsDefault: true, route: null },
      afterProfileSave,
      'en',
      projectedTransport,
    );
    expect(afterModelReset.profile.followsDefaultModel).toBe(true);
  });

  it('checks serialized structured memory payload size alongside byte and char limits', () => {
    const projectSnap: BuddySettingsSnapshot = {
      profile: {
        id: 'bot-project',
        name: 'Project',
        description: '',
        identitySource: '',
        userContextSource: '',
        avatar: '',
        avatarColor: '',
        status: 'active',
        currentVersion: 1,
        followsDefaultModel: true,
        modelRoute: null,
        memoryEnabled: true,
        projectMode: true,
        permissions: 'ask',
      },
      defaultModelRoute: null,
      capabilities: {
        mode: 'structured',
        canEditProfile: true,
        canChooseAvatar: true,
        canEditAvatarPreset: true,
        canEditModel: true,
        canEditMemory: true,
        canManageMemories: true,
        canEditPermissions: true,
        canRestart: true,
        canResume: false,
        canDelete: true,
        ops: new Set(['memory.update']),
      },
    };
    const entry = { filename: 'user_note.md', updatedAt: '2026-12-10T00:00:00.000Z' };
    expect(isBuddyMemoryUpdateWithinLimit(projectSnap, entry, 'Note', 'a'.repeat(30_000))).toBe(true);
    expect(isBuddyMemoryUpdateWithinLimit(projectSnap, entry, 'Note', '"'.repeat(30_000))).toBe(false);
  });

  it('surfaces policy refusals instead of falling back as unsupported channels', async () => {
    const transport = makeStructuredTransport({
      remoteResourceInvoke: vi.fn(async () => {
        throw Object.assign(new Error('Caller is not allowed'), { code: 'audience_denied' });
      }),
    });
    await expect(loadBuddySettings('dev-policy', 'bot-clara', 'en', transport)).rejects.toMatchObject({
      code: 'audience_denied',
      message: 'Caller is not allowed',
    });
    expect(transport.remoteResourceGet).not.toHaveBeenCalled();
  });
});
