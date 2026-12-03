import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_PERMISSION_MODE,
  defaultPermissionModeStorageKey,
  findLastThreadPermissionModeForDir,
  getSupportedPermissionModes,
  loadDefaultPermissionMode,
  normalizeDefaultPermissionMode,
  resolveEffectivePermissionMode,
  saveDefaultPermissionMode,
  shouldShowPermissionMenu,
} from './permissionMode';
import type { RunnerMetaResponse } from './types';

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string) {
      return map.get(key) ?? null;
    },
    key(index: number) {
      return [...map.keys()][index] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      map.set(key, value);
    },
  };
}

describe('permissionMode helpers', () => {
  const originalLocalStorage = globalThis.localStorage;

  beforeEach(() => {
    Object.defineProperty(globalThis, 'localStorage', {
      value: createMemoryStorage(),
      configurable: true,
      writable: true,
    });
  });

  afterEach(() => {
    Object.defineProperty(globalThis, 'localStorage', {
      value: originalLocalStorage,
      configurable: true,
      writable: true,
    });
  });

  // Test value:
  // - Production entry & observable result: `loadDefaultPermissionMode`, `saveDefaultPermissionMode`, `normalizeDefaultPermissionMode`, `shouldShowPermissionMenu`.
  // - Rule basis: Personal Settings default permission defaults to `auto` (hiding composer permission menu) and reveals the menu whenever changed to any non-auto mode.
  // - Coverage gap: New settings storage and menu visibility gate had no unit tests.
  // - Minimal failing input: Unset storage returning non-auto, or `shouldShowPermissionMenu('auto') === true`.
  // - Tier: unit
  it('defaults to auto approval, scopes overrides per account, and gates composer menu visibility', () => {
    expect(loadDefaultPermissionMode('cn:user-a')).toBe(DEFAULT_PERMISSION_MODE);
    expect(loadDefaultPermissionMode('')).toBe('auto');
    expect(DEFAULT_PERMISSION_MODE).toBe('auto');
    expect(shouldShowPermissionMenu('auto')).toBe(false);
    expect(shouldShowPermissionMenu('auto', 'auto')).toBe(false);
    expect(shouldShowPermissionMenu('auto', 'ask')).toBe(true);
    expect(shouldShowPermissionMenu('auto', 'default')).toBe(true);
    expect(shouldShowPermissionMenu('auto', 'acceptEdits')).toBe(true);
    expect(shouldShowPermissionMenu('auto', 'plan')).toBe(true);
    expect(shouldShowPermissionMenu('auto', 'bypassPermissions')).toBe(true);
    expect(shouldShowPermissionMenu('ask')).toBe(true);
    expect(shouldShowPermissionMenu('acceptEdits')).toBe(true);
    expect(shouldShowPermissionMenu('bypassPermissions')).toBe(true);

    saveDefaultPermissionMode('cn:user-a', 'bypassPermissions');
    expect(globalThis.localStorage.getItem(defaultPermissionModeStorageKey('cn:user-a')!)).toBe(
      'bypassPermissions',
    );
    expect(loadDefaultPermissionMode('cn:user-a')).toBe('bypassPermissions');
    // Different signed-in account must never inherit another account's Full access default.
    expect(loadDefaultPermissionMode('cn:user-b')).toBe('auto');

    saveDefaultPermissionMode('cn:user-a', 'auto');
    expect(globalThis.localStorage.getItem(defaultPermissionModeStorageKey('cn:user-a')!)).toBeNull();
    expect(loadDefaultPermissionMode('cn:user-a')).toBe('auto');

    expect(normalizeDefaultPermissionMode('default')).toBe('ask');
    expect(normalizeDefaultPermissionMode('plan')).toBe('auto');
    expect(normalizeDefaultPermissionMode('unknown-future-mode')).toBe('auto');
  });

  // Test value:
  // - Production entry & observable result: `getSupportedPermissionModes` and `resolveEffectivePermissionMode`.
  // - Rule basis: Each harness/plugin exposes only its supported permission modes and unsupported requests fail closed without silently widening to `bypassPermissions`.
  // - Coverage gap: Per-harness capability parsing and cross-engine fallback had no unit coverage in Nara.
  // - Minimal failing input: Requesting `plan` on Codex or `auto` on an ask/bypass-only ACP engine.
  // - Tier: unit
  it('resolves supported modes per harness/plugin and fails closed on unsupported requests', () => {
    const runnerMeta: RunnerMetaResponse = {
      workdirs: [],
      agents: [],
      providers: [],
      agentCapabilities: {
        'claude-code': {
          permissionModes: ['ask', 'acceptEdits', 'auto', 'bypassPermissions'],
        },
      },
      pluginEngines: [
        {
          key: 'antigravity:default',
          providerId: 'acp-plugin:antigravity:default',
          name: 'Antigravity',
          availability: { state: 'available' },
          models: [],
          permissionModes: [
            { id: 'default', displayName: 'Default permissions' },
            { id: 'acceptEdits', displayName: 'Auto accept edits' },
            { id: 'auto', displayName: 'Auto-review' },
            { id: 'plan', displayName: 'Plan mode' },
            { id: 'bypassPermissions', displayName: 'Full access' },
          ],
          defaultPermissionMode: 'default',
        },
      ],
    };

    expect(getSupportedPermissionModes({ harness: 'claude-code', runnerMeta })).toEqual([
      'ask',
      'acceptEdits',
      'auto',
      'bypassPermissions',
    ]);
    expect(getSupportedPermissionModes({ harness: 'codex', runnerMeta })).toEqual([
      'ask',
      'auto',
      'bypassPermissions',
    ]);
    expect(
      getSupportedPermissionModes({
        harness: 'acp',
        providerId: 'acp-plugin:antigravity:default',
        runnerMeta,
      }),
    ).toEqual(['default', 'acceptEdits', 'auto', 'plan', 'bypassPermissions']);

    // Remote ACP engine must NOT fall back to local installation's modes when remote catalog is absent.
    expect(
      getSupportedPermissionModes({
        harness: 'acp',
        providerId: 'acp-plugin:antigravity:default',
        agentDeviceId: 'remote-dev-2',
        localDeviceId: 'local-dev-1',
        runnerMeta,
      }),
    ).toEqual([]);

    // `plan` on Codex falls back safely to `ask` (never widens to bypassPermissions).
    expect(
      resolveEffectivePermissionMode({
        requested: 'plan',
        supportedModes: ['ask', 'auto', 'bypassPermissions'],
      }),
    ).toBe('ask');

    // `ask` maps to ACP's equivalent `default` mode.
    expect(
      resolveEffectivePermissionMode({
        requested: 'ask',
        supportedModes: ['default', 'acceptEdits', 'auto', 'plan', 'bypassPermissions'],
      }),
    ).toBe('default');

    // `auto` on an ask/bypass-only ACP plugin falls back safely to `ask`.
    expect(
      resolveEffectivePermissionMode({
        requested: 'auto',
        supportedModes: ['ask', 'bypassPermissions'],
      }),
    ).toBe('ask');
  });

  // Test value:
  // - Production entry & observable result: `findLastThreadPermissionModeForDir`.
  // - Rule basis: Directory memory restores the most recent local user thread's permission mode when no explicit per-directory preference is saved yet, ignoring SSH/buddy/automation/worker/bot threads.
  // - Coverage gap: Directory thread permission fallback had no tests.
  // - Minimal failing input: A newer SSH/worker thread with `bypassPermissions` shadowing an older local thread with `acceptEdits`.
  // - Tier: unit
  it('picks the most recent local user thread permission mode for a directory', () => {
    const mode = findLastThreadPermissionModeForDir({
      executorId: 'dev-mac',
      workingDir: '/workspace/repo-a/',
      threads: [
        {
          executorId: 'dev-mac',
          workingDir: '/workspace/repo-a',
          projectDir: '/workspace/repo-a',
          workspaceKind: 'project',
          remoteHostId: 'ssh-box',
          permissionMode: 'bypassPermissions',
          createdAt: 5000,
          updatedAt: 5000,
        },
        {
          executorId: 'dev-mac',
          workingDir: '/workspace/repo-a',
          projectDir: '/workspace/repo-a',
          workspaceKind: 'project',
          orcaRole: 'worker',
          permissionMode: 'bypassPermissions',
          createdAt: 4000,
          updatedAt: 4000,
        },
        {
          executorId: 'dev-mac',
          workingDir: '/workspace/repo-a',
          projectDir: '/workspace/repo-a',
          workspaceKind: 'project',
          permissionMode: 'acceptEdits',
          createdAt: 3000,
          updatedAt: 3000,
        },
        {
          executorId: 'dev-mac',
          workingDir: '/workspace/repo-a',
          projectDir: '/workspace/repo-a',
          workspaceKind: 'project',
          permissionMode: 'ask',
          createdAt: 2000,
          updatedAt: 2000,
        },
      ],
    });
    expect(mode).toBe('acceptEdits');

    const dialogueMode = findLastThreadPermissionModeForDir({
      executorId: 'dev-mac',
      workingDir: '',
      threads: [
        {
          executorId: 'dev-mac',
          workingDir: '/workspace/repo-a',
          projectDir: '/workspace/repo-a',
          workspaceKind: 'project',
          permissionMode: 'bypassPermissions',
          createdAt: 5000,
          updatedAt: 5000,
        },
        {
          executorId: 'dev-mac',
          workingDir: '/tmp/dialogue-1',
          projectDir: null,
          workspaceKind: 'dialogue',
          permissionMode: 'ask',
          createdAt: 2000,
          updatedAt: 2000,
        },
      ],
    });
    expect(dialogueMode).toBe('ask');
  });
});
