import { describe, expect, it, vi } from 'vitest';
import { PLUGIN_COLLECTION, type PluginPageDocument } from '@cindy/device-link';
import { uint8ArrayToBase64 } from '../net/browserCrypto';
import {
  isModelPickerResultRejected,
  isPluginLeaseInvalidatedError,
  listRunnerPlugins,
  loadPluginPageAssets,
  pluginApprovalToken,
  type PluginApiPort,
} from './pluginClient';
import { isPluginSettingsFetch } from './pluginSettingsClient';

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
});
