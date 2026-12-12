import { describe, expect, it, vi } from 'vitest';
import { PLUGIN_COLLECTION, type PluginPageDocument } from '@cindy/device-link';
import { uint8ArrayToBase64 } from '../net/browserCrypto';
import {
  isModelPickerResultRejected,
  isPluginLeaseInvalidatedError,
  isRemotePluginActionUnsupportedError,
  listRunnerPlugins,
  loadPluginPageAssets,
  pluginApprovalToken,
  type PluginApiPort,
} from './pluginClient';
import {
  isPluginSettingsFetch,
  openPluginSettingsClient,
  type PluginSettingsSession,
} from './pluginSettingsClient';

describe('pluginClient', () => {
  it('merges remoteResourceList and management:snapshot, detects headless runners, partial loads, and source conflicts', async () => {
    const conflictPort: PluginApiPort = {
      remoteResourceGet: vi.fn(async () => null),
      remoteResourceList: vi.fn(async () => ({
        collectionId: PLUGIN_COLLECTION,
        revision: 'rev-1',
        items: [
          {
            ref: { collectionId: PLUGIN_COLLECTION, kind: 'plugin', id: 'cindy-github' },
            display: { title: 'GitHub', subtitle: 'PR tools' },
            links: [],
            actions: [
              { id: 'disable', label: 'Disable' },
              { id: 'open:mainView', label: 'Main view' },
            ],
            revision: 'r1',
          },
        ],
      })),
      remoteResourceInvoke: vi.fn(async () => ({
        effects: [],
        result: {
          version: 1,
          settingsPage: true,
          ghosts: [
            {
              instanceKey: 'cindy-github',
              manifest: {
                schemaVersion: 3,
                id: 'cindy-github',
                name: 'GitHub',
                version: '2.4.0',
                settingsHtml: 'settings/index.html',
              },
              enabled: false,
              approval: { state: 'approved', revision: 'rev-1' },
            },
          ],
          market: {
            items: [],
            unavailableReason: null,
            customSourceNames: [],
            unavailableCustomSourceNames: [],
          },
        },
      })),
    };

    const conflictResult = await listRunnerPlugins('runner-studio', { port: conflictPort });
    expect(conflictResult.status).toBe('supported');
    expect(conflictResult.partial).toBe(false);
    expect(conflictResult.supportsSettingsWebview).toBe(true);
    expect(conflictResult.plugins).toHaveLength(1);
    expect(conflictResult.plugins[0]!.enabled).toBe(false);
    expect(conflictResult.plugins[0]!.sourceConflict).toBe(true);
    expect(conflictResult.plugins[0]!.canToggle).toBe(false);
    expect(conflictResult.plugins[0]!.hasSettingsPage).toBe(false);
    expect(conflictResult.plugins[0]!.approvalToken).toBe('approved:rev-1');

    const partialPort: PluginApiPort = {
      remoteResourceGet: vi.fn(async () => null),
      remoteResourceList: vi.fn(async () => ({
        collectionId: PLUGIN_COLLECTION,
        revision: 'rev-2',
        items: [
          {
            ref: { collectionId: PLUGIN_COLLECTION, kind: 'plugin', id: 'cindy-mobile-settings' },
            display: {
              title: 'Mobile Plugin',
              subtitle: 'Has mobile settings',
              avatar: {
                kind: 'asset',
                value: 'data:image/svg+xml;utf8,<svg/>',
                fallbackText: 'M',
              },
            },
            links: [],
            actions: [
              { id: 'disable', label: 'Disable' },
              { id: 'open:settings', label: 'Settings' },
            ],
            revision: 'r2',
          },
          {
            ref: { collectionId: PLUGIN_COLLECTION, kind: 'plugin', id: 'cindy-locked-disabled' },
            display: { title: 'Locked Disabled', subtitle: 'Disabled enable action' },
            links: [],
            actions: [{ id: 'enable', label: 'Enable', disabled: true }],
            revision: 'r3',
          },
        ],
      })),
      remoteResourceInvoke: vi.fn(async () => {
        throw Object.assign(new Error('CHANNEL_NOT_ALLOWED'), { code: 'CHANNEL_NOT_ALLOWED' });
      }),
    };
    const partialResult = await listRunnerPlugins('runner-linux', { port: partialPort });
    expect(partialResult.status).toBe('supported');
    expect(partialResult.partial).toBe(true);
    expect(partialResult.snapshotTransientError).toBeUndefined();
    expect(partialResult.supportsSettingsWebview).toBe(false);
    expect(partialResult.plugins[0]!.hasSettingsPage).toBe(false);
    expect(partialResult.plugins[0]!.hasMobileSettingsPage).toBe(true);
    expect(partialResult.plugins[0]!.iconDataUrl).toBe('data:image/svg+xml;utf8,<svg/>');
    expect(partialResult.plugins[0]!.canToggle).toBe(true);
    expect(partialResult.plugins[0]!.approval).toEqual({ state: 'unknown' });
    expect(partialResult.plugins[1]!.enabled).toBe(false);
    expect(partialResult.plugins[1]!.canToggle).toBe(false);
    expect(partialResult.plugins[1]!.approval).toEqual({ state: 'unknown' });

    expect(isPluginLeaseInvalidatedError(Object.assign(new Error('gone'), { code: 'NOT_FOUND' }))).toBe(
      true,
    );
    expect(isPluginLeaseInvalidatedError(new Error('Plugin page is no longer available'))).toBe(true);
    expect(isPluginLeaseInvalidatedError(new Error('NETWORK_TIMEOUT'))).toBe(false);
    expect(isModelPickerResultRejected({ handled: true, accepted: false })).toBe(true);
    expect(isModelPickerResultRejected({ handled: true, accepted: true })).toBe(false);
    expect(isModelPickerResultRejected({ handled: false, accepted: false })).toBe(false);

    const unsupportedPort: PluginApiPort = {
      remoteResourceGet: vi.fn(async () => null),
      remoteResourceList: vi.fn(async () => {
        throw Object.assign(new Error('CHANNEL_NOT_ALLOWED'), { code: 'CHANNEL_NOT_ALLOWED' });
      }),
      remoteResourceInvoke: vi.fn(async () => {
        throw Object.assign(new Error('CHANNEL_NOT_ALLOWED'), { code: 'CHANNEL_NOT_ALLOWED' });
      }),
    };
    const unsupportedResult = await listRunnerPlugins('runner-old', { port: unsupportedPort });
    expect(unsupportedResult.status).toBe('unsupported');

    const transientSnapshotPort: PluginApiPort = {
      remoteResourceGet: vi.fn(async () => null),
      remoteResourceList: vi.fn(async () => ({
        collectionId: PLUGIN_COLLECTION,
        revision: 'rev-transient',
        items: [
          {
            ref: { collectionId: PLUGIN_COLLECTION, kind: 'plugin', id: 'cindy-github' },
            display: { title: 'GitHub', subtitle: 'PR tools' },
            links: [],
            actions: [{ id: 'disable', label: 'Disable' }],
            revision: 'r1',
          },
        ],
      })),
      remoteResourceInvoke: vi.fn(async () => {
        throw new Error('SNAPSHOT_TIMEOUT');
      }),
    };
    const transientSnapshotResult = await listRunnerPlugins('runner-studio', {
      port: transientSnapshotPort,
    });
    expect(transientSnapshotResult.status).toBe('supported');
    expect(transientSnapshotResult.partial).toBe(true);
    expect(transientSnapshotResult.snapshotAvailable).toBe(false);
    expect(transientSnapshotResult.snapshotTransientError).toBe(true);

    const unsupportedCapabilitySnapshotPort: PluginApiPort = {
      ...transientSnapshotPort,
      remoteResourceInvoke: vi.fn(async () => {
        throw Object.assign(new Error('Update Cindy on the target computer'), {
          code: 'UNSUPPORTED_CAPABILITY',
        });
      }),
    };
    const unsupportedCapabilityResult = await listRunnerPlugins('runner-legacy', {
      port: unsupportedCapabilitySnapshotPort,
    });
    expect(unsupportedCapabilityResult.status).toBe('supported');
    expect(unsupportedCapabilityResult.partial).toBe(true);
    expect(unsupportedCapabilityResult.snapshotAvailable).toBe(false);
    expect(unsupportedCapabilityResult.snapshotTransientError).toBeUndefined();

    const legacyTransientListPort: PluginApiPort = {
      remoteResourceGet: vi.fn(async () => null),
      remoteResourceList: vi.fn(async () => {
        throw new Error('LIST_TIMEOUT');
      }),
      remoteResourceInvoke: vi.fn(async () => {
        throw Object.assign(new Error('Method not found'), { code: 'METHOD_NOT_FOUND' });
      }),
    };
    const legacyTransientListResult = await listRunnerPlugins('runner-legacy', {
      port: legacyTransientListPort,
    });
    expect(legacyTransientListResult.status).toBe('error');
    expect(legacyTransientListResult.errorCode).toBe('LIST_TIMEOUT');

    const legacyMethodNotFoundPort: PluginApiPort = {
      remoteResourceGet: vi.fn(async () => null),
      remoteResourceList: vi.fn(async () => {
        throw Object.assign(new Error('Method not found'), { code: 'METHOD_NOT_FOUND' });
      }),
      remoteResourceInvoke: vi.fn(async () => {
        throw Object.assign(new Error('Method not found'), { code: 'METHOD_NOT_FOUND' });
      }),
    };
    const legacyMethodNotFoundResult = await listRunnerPlugins('runner-legacy-old', {
      port: legacyMethodNotFoundPort,
    });
    expect(legacyMethodNotFoundResult.status).toBe('unsupported');
    expect(
      isRemotePluginActionUnsupportedError(
        Object.assign(new Error('Action not found'), { code: 'ACTION_NOT_FOUND' }),
      ),
    ).toBe(true);
    expect(
      isRemotePluginActionUnsupportedError(
        Object.assign(new Error('Update Cindy'), { code: 'UNSUPPORTED_CAPABILITY' }),
      ),
    ).toBe(true);
  });

  it('reassembles multi-chunk plugin page assets and aborts cleanly when superseded', async () => {
    const htmlBytes = new TextEncoder().encode('<!doctype html><html><body>Hello World</body></html>');
    const half = Math.floor(htmlBytes.length / 2);
    const doc: PluginPageDocument = {
      pageId: 'p-1',
      pluginId: 'cindy-github',
      title: 'GitHub',
      surface: 'mainView',
      entry: 'index.html',
      channels: [],
      files: [{ path: 'index.html', mime: 'text/html', size: htmlBytes.length }],
    };

    const port = {
      remoteResourceInvoke: vi.fn(async (_deviceId: string, req: { input?: Record<string, unknown> }) => {
        const offset = Number(req.input?.offset ?? 0);
        const slice = offset === 0 ? htmlBytes.subarray(0, half) : htmlBytes.subarray(half);
        return {
          effects: [],
          result: { mime: 'text/html', base64: uint8ArrayToBase64(slice) },
        };
      }),
    };

    const loaded = await loadPluginPageAssets('runner-studio', 'cindy-github', doc, () => undefined, {
      port: port as unknown as Pick<PluginApiPort, 'remoteResourceInvoke'>,
    });
    expect(loaded.entryHtml).toBe('<!doctype html><html><body>Hello World</body></html>');
    expect(port.remoteResourceInvoke).toHaveBeenCalledTimes(2);

    let active = true;
    await expect(
      loadPluginPageAssets(
        'runner-studio',
        'cindy-github',
        doc,
        () => {
          if (!active) throw new Error('STALE');
          active = false;
        },
        { port: port as unknown as Pick<PluginApiPort, 'remoteResourceInvoke'> },
      ),
    ).rejects.toThrow('STALE');
  });

  it('formats approval tokens and validates settings fetch paths strictly', () => {
    expect(pluginApprovalToken({ state: 'approved', revision: 'r-9' })).toBe('approved:r-9');
    expect(pluginApprovalToken({ state: 'invalid', fingerprint: 'abc' })).toBe('invalid:abc');
    expect(pluginApprovalToken({ state: 'legacy-unapproved' })).toBe('legacy-unapproved');

    expect(isPluginSettingsFetch('/kv', 'GET')).toBe(true);
    expect(isPluginSettingsFetch('/kv', 'PUT')).toBe(true);
    expect(isPluginSettingsFetch('/secrets/token', 'GET')).toBe(false);
    expect(isPluginSettingsFetch('/secrets/token', 'PUT')).toBe(true);
    expect(isPluginSettingsFetch('/secrets/token/check', 'POST')).toBe(true);
    expect(isPluginSettingsFetch('/secrets/token/check', 'GET')).toBe(false);
    expect(isPluginSettingsFetch('/oauth/github/connect', 'POST')).toBe(true);
    expect(isPluginSettingsFetch('https://evil.example/kv', 'GET')).toBe(false);
    expect(isPluginSettingsFetch('//evil.example/kv', 'GET')).toBe(false);
  });

  it('releases allocated settings pages when navigation interrupts initial authentication before session creation', async () => {
    const makeDoc = (pageId: string) => ({
      result: {
        pageId,
        pluginId: 'cindy-github',
        manifestId: 'cindy-github',
        name: 'GitHub',
        entry: 'settings/index.html',
        files: [{ path: 'settings/index.html', mime: 'text/html', size: 12 }],
      },
    });

    let active = true;
    const closeRequests: unknown[] = [];
    const disposed = vi.fn();
    const cleanupSession: PluginSettingsSession = {
      request: vi.fn(async (req) => {
        closeRequests.push(req);
        return { ok: true };
      }),
      dispose: disposed,
    };
    const openSession = vi.fn(async (_action, opts?: { forCleanup?: boolean }) => {
      if (opts?.forCleanup) {
        return cleanupSession;
      }
      active = false;
      throw new Error('PLUGIN_SETTINGS_STALE');
    });

    await expect(
      openPluginSettingsClient({
        identity: {
          deviceId: 'runner-studio',
          instanceId: 'cindy-github',
          expectedInstalledApproval: 'approved:rev-1',
        },
        invokeSettingsOpen: vi.fn(async () => makeDoc('settings-page-interrupted-1')),
        openSession,
        assertCurrent: () => {
          if (!active) throw new Error('PLUGIN_SETTINGS_STALE');
        },
        assertCleanupCurrent: () => undefined,
      }),
    ).rejects.toThrow('PLUGIN_SETTINGS_STALE');

    await Promise.resolve();
    await Promise.resolve();
    expect(openSession).toHaveBeenCalledTimes(2);
    expect(openSession).toHaveBeenLastCalledWith(
      expect.objectContaining({ requestId: 'settings-page-interrupted-1' }),
      { forCleanup: true },
    );
    expect(closeRequests).toEqual([
      {
        op: 'settings',
        id: 'settings-page-interrupted-1',
        command: { kind: 'close' },
      },
    ]);
    expect(disposed).toHaveBeenCalledTimes(1);

    let staleActive = true;
    const staleCloseRequests: unknown[] = [];
    const staleOpenSession = vi.fn(
      async (
        _action,
        opts?: {
          onStaleSession?: (session: PluginSettingsSession) => void;
          forCleanup?: boolean;
        },
      ) => {
        staleActive = false;
        const staleSession: PluginSettingsSession = {
          request: vi.fn(async (req) => {
            staleCloseRequests.push(req);
            return { ok: true };
          }),
          dispose: vi.fn(),
        };
        opts?.onStaleSession?.(staleSession);
        throw new Error('PLUGIN_SETTINGS_STALE');
      },
    );

    await expect(
      openPluginSettingsClient({
        identity: {
          deviceId: 'runner-studio',
          instanceId: 'cindy-github',
          expectedInstalledApproval: 'approved:rev-1',
        },
        invokeSettingsOpen: vi.fn(async () => makeDoc('settings-page-stale-handoff-2')),
        openSession: staleOpenSession,
        assertCurrent: () => {
          if (!staleActive) throw new Error('PLUGIN_SETTINGS_STALE');
        },
        assertCleanupCurrent: () => undefined,
      }),
    ).rejects.toThrow('PLUGIN_SETTINGS_STALE');

    await Promise.resolve();
    await Promise.resolve();
    expect(staleOpenSession).toHaveBeenCalledTimes(1);
    expect(staleCloseRequests).toHaveLength(1);

    const untrustedOpenSession = vi.fn(async () => {
      throw new Error('PLUGIN_AUTHORIZATION_IDENTITY_CHANGED');
    });
    await expect(
      openPluginSettingsClient({
        identity: {
          deviceId: 'runner-studio',
          instanceId: 'cindy-github',
          expectedInstalledApproval: 'approved:rev-1',
        },
        invokeSettingsOpen: vi.fn(async () => makeDoc('settings-page-untrusted-3')),
        openSession: untrustedOpenSession,
        assertCurrent: () => undefined,
        assertCleanupCurrent: () => undefined,
      }),
    ).rejects.toThrow('PLUGIN_AUTHORIZATION_IDENTITY_CHANGED');

    await Promise.resolve();
    expect(untrustedOpenSession).toHaveBeenCalledTimes(1);

    let clock = 1_000;
    let renewalResolver: ((session: PluginSettingsSession) => void) | null = null;
    const oldSessionDisposed = vi.fn();
    const newSessionDisposed = vi.fn();
    const newSessionCloseRequests: unknown[] = [];
    const oldSession: PluginSettingsSession = {
      request: vi.fn(async (req) => {
        if (req.op === 'settings' && req.command.kind === 'close') {
          throw new Error('SESSION_SUPERSEDED_BY_RENEWAL');
        }
        return { events: [] };
      }),
      dispose: oldSessionDisposed,
    };
    const replacementSession: PluginSettingsSession = {
      request: vi.fn(async (req) => {
        newSessionCloseRequests.push(req);
        return { ok: true };
      }),
      dispose: newSessionDisposed,
    };
    let openCalls = 0;
    const renewalClient = await openPluginSettingsClient({
      identity: {
        deviceId: 'runner-studio',
        instanceId: 'cindy-github',
        expectedInstalledApproval: 'approved:rev-1',
      },
      now: () => clock,
      invokeSettingsOpen: vi.fn(async () => makeDoc('settings-page-renewal-4')),
      openSession: vi.fn(async () => {
        openCalls += 1;
        if (openCalls === 1) return oldSession;
        return new Promise<PluginSettingsSession>((resolve) => {
          renewalResolver = resolve;
        });
      }),
      assertCurrent: () => undefined,
      assertCleanupCurrent: () => undefined,
    });

    clock += 240_001;
    const pendingSend = renewalClient.send({ kind: 'poll', after: 0 }).catch(() => undefined);
    await Promise.resolve();
    expect(renewalResolver).not.toBeNull();

    await renewalClient.close();
    expect(oldSessionDisposed).toHaveBeenCalledTimes(1);

    renewalResolver!(replacementSession);
    await pendingSend;
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(newSessionCloseRequests).toEqual([
      {
        op: 'settings',
        id: 'settings-page-renewal-4',
        command: { kind: 'close' },
      },
    ]);
    expect(newSessionDisposed).toHaveBeenCalledTimes(1);
  });
});
