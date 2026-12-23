import { guardPlaintextMediaSocket } from './controller/mediaGuard';
import { describe, expect, it, vi } from 'vitest';
import {
  CONTROLLER_CAPABILITY_ORCA_WORKER_ACTIVITY_V1,
  CONTROLLER_CAPABILITY_UNSENT_INPUTS_V1,
  DL_REMOTE_TERMINAL_CHANNEL,
  DL_UNSUBSCRIBE_CHANNEL,
  DL_VOICE_CALL_CHANNEL,
  FILE_PEER_CHANNEL,
  PROTOCOL_VERSION,
  REMOTE_DESKTOP_CHANNEL,
  RoutedDeviceLinkClient,
} from '@cindy/device-link';
import type { PresenceSnapshot } from '@cindy/device-link-protocol';
import { certificatePayload } from '@cindy/agent-net-protocol';
import { AgentNetSocket, toBase64Url, type PeerChannel, type TransportOptions } from '@cindy/agent-net/portable';
import { ed25519 } from '@noble/curves/ed25519';
import type { RunnerDevice } from '../types';
import {
  BrowserNaraController,
  getDeviceListSnapshotMeta,
  overlayPresenceOnDirectory,
} from './browserController';
import { createBrowserTransportModeProof, deriveIdentityFromSeed, signText } from './browserCrypto';
import {
  buildRemoteThumbCacheKey,
  computeOfficialAgentNetSlot,
  remoteMediaCache,
  uploadBrowserEncryptedMedia,
  type EncryptedMediaApiPort,
} from './browserMedia';
import { createBrowserCoreTransport } from './browserTransport';
import { BrowserThreadAggregator } from './threads';
import { diagnosticsReporter } from '../diagnosticsReporter';

// Pass-through by default; a test swaps in an in-memory transport to hand over Agent-Net connections.
vi.mock('./browserTransport', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./browserTransport')>();
  return { ...actual, createBrowserCoreTransport: vi.fn(actual.createBrowserCoreTransport) };
});

function makeRunner(overrides: Partial<RunnerDevice> & { deviceId: string }): RunnerDevice {
  return {
    name: 'Siena',
    online: true,
    remoteControlEnabled: true,
    busy: false,
    platform: 'darwin',
    appVersion: '0.1.149',
    lastSeenAt: 10_000,
    transport: 'agent-net',
    path: 'relay',
    rttMs: 120,
    linked: false,
    isSelf: false,
    ...overrides,
  };
}

function makePresence(overrides: Partial<PresenceSnapshot> & { deviceId: string }): PresenceSnapshot {
  return {
    deviceName: 'Siena',
    platform: 'darwin',
    appVersion: '0.1.149',
    online: false,
    remoteControlEnabled: false,
    busy: false,
    lastSeenAt: 5_000,
    ...overrides,
  };
}

describe('overlayPresenceOnDirectory', () => {
  it('evicts stale offline presence captured before a fresh directory read instead of clobbering online status', () => {
    const byId = new Map<string, RunnerDevice>([
      ['siena', makeRunner({ deviceId: 'siena', online: true, remoteControlEnabled: true })],
      ['cloud', makeRunner({ deviceId: 'cloud', name: 'Cloud Cindy', transport: 'device-link', online: true, remoteControlEnabled: true })],
    ]);
    const presenceById = new Map([
      ['siena', { snap: makePresence({ deviceId: 'siena', online: false, remoteControlEnabled: false }), epoch: 3 }],
      ['cloud', { snap: makePresence({ deviceId: 'cloud', deviceName: 'Cloud Cindy', online: false, remoteControlEnabled: false }), epoch: 4 }],
    ]);

    overlayPresenceOnDirectory({
      byId,
      freshDirectoryIds: new Set(['siena', 'cloud']),
      presenceById,
      listEpoch: 5,
      selfId: 'web-self',
      linkedDevices: new Set(),
      getRouteSnapshot: () => null,
      isAgentNetSupported: () => false,
    });

    expect(byId.get('siena')).toMatchObject({ online: true, remoteControlEnabled: true });
    expect(byId.get('cloud')).toMatchObject({ online: true, remoteControlEnabled: true });
    expect(presenceById.size).toBe(0);
  });

  it('applies live presence events that arrived AFTER the directory fetch started', () => {
    const byId = new Map<string, RunnerDevice>([
      ['siena', makeRunner({ deviceId: 'siena', online: true, remoteControlEnabled: true })],
    ]);
    const presenceById = new Map([
      ['siena', { snap: makePresence({ deviceId: 'siena', online: false, remoteControlEnabled: false }), epoch: 6 }],
    ]);

    overlayPresenceOnDirectory({
      byId,
      freshDirectoryIds: new Set(['siena']),
      presenceById,
      listEpoch: 5,
      selfId: 'web-self',
      linkedDevices: new Set(),
      getRouteSnapshot: () => null,
      isAgentNetSupported: () => false,
    });

    expect(byId.get('siena')?.online).toBe(false);
    expect(presenceById.has('siena')).toBe(true);
  });

  it('keeps an active Agent-Net peer online even if directory lagged behind, and evicts stale non-Agent-Net online snapshots', () => {
    const byId = new Map<string, RunnerDevice>([
      ['siena', makeRunner({ deviceId: 'siena', online: false, remoteControlEnabled: true })],
      ['evora', makeRunner({ deviceId: 'evora', name: 'evora', transport: 'device-link', online: false, remoteControlEnabled: true })],
    ]);
    const presenceById = new Map([
      ['siena', { snap: makePresence({ deviceId: 'siena', online: true, remoteControlEnabled: true }), epoch: 2 }],
      ['evora', { snap: makePresence({ deviceId: 'evora', deviceName: 'evora', online: true, remoteControlEnabled: true }), epoch: 2 }],
    ]);

    overlayPresenceOnDirectory({
      byId,
      freshDirectoryIds: new Set(['siena', 'evora']),
      presenceById,
      listEpoch: 5,
      selfId: 'web-self',
      linkedDevices: new Set(),
      getRouteSnapshot: (id) => (id === 'siena' ? { path: 'relay', rttMs: 95 } : null),
      isAgentNetSupported: (id) => id === 'siena',
    });

    expect(byId.get('siena')).toMatchObject({ online: true, transport: 'agent-net', rttMs: 95 });
    expect(byId.get('evora')?.online).toBe(false);
    expect(presenceById.has('evora')).toBe(false);
  });

  it('never clobbers a renamed directory name with presence selfName (hostname) or stale deviceName', () => {
    const byId = new Map<string, RunnerDevice>([
      ['siena-dev', makeRunner({ deviceId: 'siena-dev', name: 'Siena (dev)', online: true, remoteControlEnabled: true })],
    ]);
    const presenceById = new Map([
      [
        'siena-dev',
        {
          snap: makePresence({
            deviceId: 'siena-dev',
            deviceName: 'Siena',
            selfName: 'Siena',
            online: true,
            remoteControlEnabled: true,
          }),
          epoch: 4,
        },
      ],
    ]);

    overlayPresenceOnDirectory({
      byId,
      freshDirectoryIds: new Set(['siena-dev']),
      presenceById,
      listEpoch: 5,
      selfId: 'web-self',
      linkedDevices: new Set(),
      getRouteSnapshot: () => null,
      isAgentNetSupported: () => true,
    });

    expect(byId.get('siena-dev')?.name).toBe('Siena (dev)');
  });

  it('keeps fresh directory name even when a newer presence event carries a stale alias', () => {
    const byId = new Map<string, RunnerDevice>([
      ['siena-dev', makeRunner({ deviceId: 'siena-dev', name: 'Siena (dev)', online: true, remoteControlEnabled: true })],
    ]);
    const presenceById = new Map([
      [
        'siena-dev',
        {
          snap: makePresence({
            deviceId: 'siena-dev',
            deviceName: 'Old Cached Alias',
            selfName: 'Siena',
            online: true,
            remoteControlEnabled: true,
            busy: true,
          }),
          epoch: 8,
        },
      ],
    ]);

    overlayPresenceOnDirectory({
      byId,
      freshDirectoryIds: new Set(['siena-dev']),
      presenceById,
      listEpoch: 5,
      selfId: 'web-self',
      linkedDevices: new Set(),
      getRouteSnapshot: () => null,
      isAgentNetSupported: () => true,
    });
    expect(byId.get('siena-dev')).toMatchObject({ name: 'Siena (dev)', busy: true });
  });
});

describe('BrowserNaraController device naming & rename', () => {
  function makeControllerHarness() {
    let region: 'cn' | 'global' = 'cn';
    let userId: string | null = 'user-a';
    const auth = {
      deviceId: 'web-self',
      deviceName: 'Cindy Web',
      getRegion: () => region,
      getUserId: () => userId,
      getAccessToken: vi.fn(async () => 'tok'),
      refreshAccessToken: vi.fn(async () => 'tok'),
      getPublicEndpoints: () => ({
        agentNetApiBaseUrl: region === 'cn' ? 'https://agent-net.cindy.com.cn' : 'https://agent-net.cindy.app',
      }),
    };
    const controller = new BrowserNaraController(auth as never);
    return {
      controller,
      setRegion: (next: 'cn' | 'global') => {
        region = next;
      },
      setUserId: (next: string | null) => {
        userId = next;
      },
    };
  }

  it('preserves Device-Link custom name when Agent-Net directory still reports default hostname', async () => {
    const { controller } = makeControllerHarness();
    const internal = controller.state as unknown as {
      officialFetch: ReturnType<typeof vi.fn>;
      agentNetApi: { directory: ReturnType<typeof vi.fn>; request: ReturnType<typeof vi.fn> };
      presenceById: Map<string, { snap: PresenceSnapshot; epoch: number }>;
    };
    internal.officialFetch = vi.fn(async () => ({
      devices: [
        {
          deviceId: 'siena-dev',
          name: 'Siena (dev)',
          selfName: 'Siena',
          platform: 'darwin',
          appVersion: '0.1.151',
          online: true,
          remoteControlEnabled: true,
          lastSeenAt: 20_000,
        },
      ],
    }));
    internal.agentNetApi = {
      directory: vi.fn(async () => [
        {
          certificate: { deviceId: 'siena-dev' },
          name: 'Siena',
          selfName: 'Siena',
          platform: 'darwin',
          appVersion: '0.1.151',
          online: true,
          remoteControlEnabled: true,
          lastSeenAt: 20_000,
        },
      ]),
      request: vi.fn(),
    };
    internal.presenceById.set('siena-dev', {
      snap: makePresence({
        deviceId: 'siena-dev',
        deviceName: 'Siena (dev)',
        selfName: 'Siena',
        online: true,
        remoteControlEnabled: true,
      }),
      epoch: 0,
    });

    const devices = await controller.listDevices();
    expect(devices).toHaveLength(1);
    expect(devices[0]?.name).toBe('Siena (dev)');
  });

  it('dual-writes renameDevice to Agent-Net and Device-Link when enrolled in Agent-Net, and updates cached presence', async () => {
    const { controller } = makeControllerHarness();
    const internal = controller.state as unknown as {
      officialFetch: ReturnType<typeof vi.fn>;
      agentNetApi: { directory: ReturnType<typeof vi.fn>; request: ReturnType<typeof vi.fn> };
      presenceById: Map<string, { snap: PresenceSnapshot; epoch: number }>;
    };
    internal.agentNetApi = {
      directory: vi.fn(async () => [{ certificate: { deviceId: 'siena-dev' } }]),
      request: vi.fn(async () => ({ ok: true })),
    };
    internal.officialFetch = vi.fn(async () => ({ deviceId: 'siena-dev', name: 'Siena Dev' }));
    internal.presenceById.set('siena-dev', {
      snap: makePresence({
        deviceId: 'siena-dev',
        deviceName: 'Siena',
        selfName: 'Siena',
        online: true,
        remoteControlEnabled: true,
      }),
      epoch: 1,
    });

    const result = await controller.renameDevice('siena-dev', '  Siena Dev  ');
    expect(result).toEqual({ deviceId: 'siena-dev', name: 'Siena Dev' });
    expect(internal.agentNetApi.directory).toHaveBeenCalledTimes(1);
    expect(internal.agentNetApi.request).toHaveBeenCalledWith('PATCH', '/devices/siena-dev', { name: 'Siena Dev' });
    expect(internal.officialFetch).toHaveBeenCalledWith(
      'device-link',
      '/api/device-link/devices/siena-dev',
      expect.objectContaining({ method: 'PATCH', body: { name: 'Siena Dev' } }),
    );
    expect(internal.presenceById.get('siena-dev')?.snap.deviceName).toBe('Siena Dev');
    expect(internal.presenceById.get('siena-dev')?.snap.selfName).toBe('Siena');
  });

  type DeleteInternals = {
    officialFetch: ReturnType<typeof vi.fn>;
    agentNetApi: { directory: ReturnType<typeof vi.fn>; request: ReturnType<typeof vi.fn> } | null;
    presenceById: Map<string, { snap: PresenceSnapshot; epoch: number }>;
    knownAgentNetPeers: Map<string, unknown>;
  };

  it('deletes from Device Link first, then the verified Agent-Net member, like desktop', async () => {
    const { controller } = makeControllerHarness();
    const internal = controller.state as unknown as DeleteInternals;
    const calls: string[] = [];
    internal.agentNetApi = {
      directory: vi.fn(async () => [{ certificate: { deviceId: 'old-mac' } }]),
      request: vi.fn(async (method: string, path: string) => {
        calls.push(`agent-net ${method} ${path}`);
        return { deviceId: 'old-mac', deleted: true };
      }),
    };
    internal.officialFetch = vi.fn(async (_service: string, path: string, init?: { method?: string }) => {
      calls.push(`device-link ${init?.method} ${path}`);
      return { deviceId: 'old-mac', deleted: true };
    });
    internal.presenceById.set('old-mac', {
      snap: makePresence({ deviceId: 'old-mac', deviceName: 'Old Mac', online: false }),
      epoch: 0,
    });

    await expect(controller.deleteDevice(' old-mac ')).resolves.toEqual({ deviceId: 'old-mac', deleted: true });
    expect(calls).toEqual([
      'device-link DELETE /api/device-link/devices/old-mac',
      'agent-net DELETE /devices/old-mac',
    ]);
    expect(internal.presenceById.has('old-mac')).toBe(false);
  });

  it('refuses before either delete when Agent-Net reports the device online', async () => {
    const { controller } = makeControllerHarness();
    const internal = controller.state as unknown as DeleteInternals;
    internal.agentNetApi = {
      directory: vi.fn(async () => [{ certificate: { deviceId: 'back-online' }, online: true }]),
      request: vi.fn(),
    };
    internal.officialFetch = vi.fn();
    await expect(controller.deleteDevice('back-online')).rejects.toMatchObject({ code: 'DEVICE_ONLINE' });
    expect(internal.officialFetch).not.toHaveBeenCalled();
    expect(internal.agentNetApi.request).not.toHaveBeenCalled();
  });

  it('stops before any delete when Agent-Net cannot be checked, and finishes a delete that already landed', async () => {
    const { controller } = makeControllerHarness();
    const internal = controller.state as unknown as DeleteInternals & { agentNetRefused: boolean };
    internal.agentNetApi = null;
    internal.agentNetRefused = true;
    internal.officialFetch = vi.fn();
    await expect(controller.deleteDevice('old-mac')).rejects.toMatchObject({ code: 'AGENT_NET_UNAVAILABLE' });
    expect(internal.officialFetch).not.toHaveBeenCalled();

    // Gone from both directories (an earlier response was lost): treat it as done.
    internal.agentNetRefused = false;
    internal.agentNetApi = { directory: vi.fn(async () => []), request: vi.fn() };
    internal.officialFetch = vi.fn(async () => {
      throw Object.assign(new Error('NOT_FOUND'), { status: 404, code: 'NOT_FOUND' });
    });
    await expect(controller.deleteDevice('old-mac')).resolves.toEqual({ deviceId: 'old-mac', deleted: true });
    expect(internal.agentNetApi.request).not.toHaveBeenCalled();
  });

  it('removes an Agent-Net-only device when Device Link has no row for it', async () => {
    const { controller } = makeControllerHarness();
    const internal = controller.state as unknown as DeleteInternals;
    internal.agentNetApi = {
      directory: vi.fn(async () => [{ certificate: { deviceId: 'v2-only' } }]),
      request: vi.fn(async () => ({ deviceId: 'v2-only', deleted: true })),
    };
    internal.officialFetch = vi.fn(async () => {
      throw Object.assign(new Error('NOT_FOUND'), { status: 404, code: 'NOT_FOUND' });
    });
    await expect(controller.deleteDevice('v2-only')).resolves.toEqual({ deviceId: 'v2-only', deleted: true });
    expect(internal.agentNetApi.request).toHaveBeenCalledTimes(1);
    expect(internal.agentNetApi.request).toHaveBeenCalledWith('DELETE', '/devices/v2-only');
  });

  it('never revokes the Agent-Net member when Device Link refuses, and reports a half-finished delete', async () => {
    const { controller } = makeControllerHarness();
    const internal = controller.state as unknown as DeleteInternals;
    internal.agentNetApi = {
      directory: vi.fn(async () => [{ certificate: { deviceId: 'siena' } }]),
      request: vi.fn(async () => ({ deviceId: 'siena', deleted: true })),
    };
    internal.presenceById.set('siena', { snap: makePresence({ deviceId: 'siena', online: true }), epoch: 0 });

    internal.officialFetch = vi.fn(async () => {
      throw Object.assign(new Error('ALREADY_EXISTS: device is online'), { status: 409, code: 'ALREADY_EXISTS' });
    });
    await expect(controller.deleteDevice('siena')).rejects.toMatchObject({ code: 'DEVICE_ONLINE' });

    internal.officialFetch = vi.fn(async () => {
      throw Object.assign(new Error('HTTP_503'), { status: 503, code: 'HTTP_503' });
    });
    await expect(controller.deleteDevice('siena')).rejects.toMatchObject({ status: 503 });

    internal.officialFetch = vi.fn(async () => ({ deviceId: 'siena', deleted: false }));
    await expect(controller.deleteDevice('siena')).resolves.toEqual({ deviceId: 'siena', deleted: false });
    expect(internal.agentNetApi.request).not.toHaveBeenCalled();
    expect(internal.presenceById.has('siena')).toBe(true);

    internal.officialFetch = vi.fn(async () => ({ deviceId: 'siena', deleted: true }));
    internal.agentNetApi.request = vi.fn(async () => {
      throw Object.assign(new Error('timeout'), { code: 'TIMEOUT' });
    });
    await expect(controller.deleteDevice('siena')).rejects.toMatchObject({ code: 'DELETE_PARTIAL' });
  });

  it('keeps a directory read started before a delete from bringing the device back', async () => {
    const { controller } = makeControllerHarness();
    const internal = controller.state as unknown as DeleteInternals;
    let releaseList!: (value: unknown) => void;
    let releaseDirectory!: (value: unknown) => void;
    let deleting = false;
    internal.agentNetApi = {
      directory: vi.fn(() =>
        deleting
          ? Promise.resolve([{ certificate: { deviceId: 'old-mac' } }])
          : new Promise((resolve) => {
              releaseDirectory = resolve;
            }),
      ),
      request: vi.fn(async () => ({ deviceId: 'old-mac', deleted: true })),
    };
    internal.officialFetch = vi.fn((_service: string, _path: string, init?: { method?: string }) => {
      if (init?.method === 'DELETE') return Promise.resolve({ deviceId: 'old-mac', deleted: true });
      return new Promise((resolve) => {
        releaseList = resolve;
      });
    });

    const listing = controller.listDevices();
    deleting = true;
    await expect(controller.deleteDevice('old-mac')).resolves.toEqual({ deviceId: 'old-mac', deleted: true });
    deleting = false;

    releaseList({
      devices: [
        { deviceId: 'old-mac', name: 'Old Mac', online: false },
        { deviceId: 'siena', name: 'Siena', online: true, remoteControlEnabled: true },
      ],
    });
    releaseDirectory([{ certificate: { deviceId: 'old-mac' }, name: 'Old Mac', online: false }]);
    const devices = await listing;
    expect(devices.map((d) => d.deviceId)).toEqual(['siena']);
    expect(internal.knownAgentNetPeers.has('old-mac')).toBe(false);

    // A read that starts after the delete reports whatever the server returns (e.g. the device rejoined).
    internal.agentNetApi.directory = vi.fn(async () => []);
    internal.officialFetch = vi.fn(async () => ({
      devices: [{ deviceId: 'old-mac', name: 'Old Mac', online: true, remoteControlEnabled: true }],
    }));
    expect((await controller.listDevices()).map((d) => d.deviceId)).toEqual(['old-mac']);
  });

  it('skips Agent-Net PATCH for Device Link-only devices absent from directory, and supports V2-only 404 on Device Link', async () => {
    const { controller } = makeControllerHarness();
    const internal = controller.state as unknown as {
      officialFetch: ReturnType<typeof vi.fn>;
      agentNetApi: { directory: ReturnType<typeof vi.fn>; request: ReturnType<typeof vi.fn> };
    };

    // Device Link-only device ('evora') is NOT in Agent-Net directory: must not call PATCH /devices/evora (relay returns 401 DEVICE_UNKNOWN).
    internal.agentNetApi = {
      directory: vi.fn(async () => [{ certificate: { deviceId: 'siena-dev' } }]),
      request: vi.fn(async () => {
        throw Object.assign(new Error('DEVICE_UNKNOWN'), { status: 401, code: 'DEVICE_UNKNOWN' });
      }),
    };
    internal.officialFetch = vi.fn(async () => ({ deviceId: 'evora', name: 'Evora Mac' }));
    await expect(controller.renameDevice('evora', 'Evora Mac')).resolves.toEqual({
      deviceId: 'evora',
      name: 'Evora Mac',
    });
    expect(internal.agentNetApi.request).not.toHaveBeenCalled();

    // Agent-Net-only device ('v2-only') IS in Agent-Net directory, while Device Link returns 404.
    internal.agentNetApi = {
      directory: vi.fn(async () => [{ certificate: { deviceId: 'v2-only' } }]),
      request: vi.fn(async () => ({ ok: true })),
    };
    internal.officialFetch = vi.fn(async () => {
      throw Object.assign(new Error('NOT_FOUND'), { status: 404, code: 'NOT_FOUND' });
    });
    await expect(controller.renameDevice('v2-only', 'V2 Box')).resolves.toEqual({
      deviceId: 'v2-only',
      name: 'V2 Box',
    });
    expect(internal.agentNetApi.request).toHaveBeenCalledWith('PATCH', '/devices/v2-only', { name: 'V2 Box' });
  });

  it('surfaces RENAME_PARTIAL with appliedName when Agent-Net saves but Device Link fails', async () => {
    const { controller } = makeControllerHarness();
    const internal = controller.state as unknown as {
      officialFetch: ReturnType<typeof vi.fn>;
      agentNetApi: { directory: ReturnType<typeof vi.fn>; request: ReturnType<typeof vi.fn> };
      presenceById: Map<string, { snap: PresenceSnapshot; epoch: number }>;
    };
    internal.agentNetApi = {
      directory: vi.fn(async () => [{ certificate: { deviceId: 'siena-dev' } }]),
      request: vi.fn(async () => ({ ok: true })),
    };
    internal.officialFetch = vi.fn(async () => {
      throw Object.assign(new Error('HTTP_503'), { status: 503 });
    });
    internal.presenceById.set('siena-dev', {
      snap: makePresence({ deviceId: 'siena-dev', deviceName: 'Siena', selfName: 'Siena', online: true }),
      epoch: 1,
    });

    await expect(controller.renameDevice('siena-dev', 'Siena Dev')).rejects.toMatchObject({
      code: 'RENAME_PARTIAL',
      appliedName: 'Siena Dev',
    });
    expect(internal.presenceById.get('siena-dev')?.snap.deviceName).toBe('Siena Dev');

    // Unstructured proxy/route 404 (without code === 'NOT_FOUND') must also surface RENAME_PARTIAL rather than treating V1 as absent.
    internal.officialFetch = vi.fn(async () => {
      throw Object.assign(new Error('HTTP_404'), { status: 404, code: 'HTTP_404' });
    });
    await expect(controller.renameDevice('siena-dev', 'Siena Dev')).rejects.toMatchObject({
      code: 'RENAME_PARTIAL',
      appliedName: 'Siena Dev',
    });
  });

  it('rejects renameDevice with AGENT_NET_UNAVAILABLE instead of writing Device-Link-only when Agent-Net is unavailable', async () => {
    const { controller } = makeControllerHarness();
    const internal = controller.state as unknown as {
      officialFetch: ReturnType<typeof vi.fn>;
      agentNetApi: unknown;
      agentNetRefused: boolean;
    };
    internal.agentNetApi = null;
    internal.agentNetRefused = true;
    internal.officialFetch = vi.fn();

    await expect(controller.renameDevice('siena-dev', 'Siena Dev')).rejects.toMatchObject({
      code: 'AGENT_NET_UNAVAILABLE',
    });
    expect(internal.officialFetch).not.toHaveBeenCalled();
  });

  it('marks Agent-Net and Device-Link-only transport failures as RENAME_UNCERTAIN', async () => {
    const { controller } = makeControllerHarness();
    const internal = controller.state as unknown as {
      officialFetch: ReturnType<typeof vi.fn>;
      agentNetApi: { directory: ReturnType<typeof vi.fn>; request: ReturnType<typeof vi.fn> };
    };
    internal.agentNetApi = {
      directory: vi.fn(async () => [{ certificate: { deviceId: 'siena-dev' } }]),
      request: vi.fn(async () => {
        throw Object.assign(new Error('timeout'), { status: 0, code: 'AGENT_NET_REQUEST_TIMEOUT' });
      }),
    };
    internal.officialFetch = vi.fn();

    await expect(controller.renameDevice('siena-dev', 'Siena Dev')).rejects.toMatchObject({
      code: 'RENAME_UNCERTAIN',
    });
    expect(internal.officialFetch).not.toHaveBeenCalled();

    // Device-Link-only device timeout must also classify as RENAME_UNCERTAIN
    internal.agentNetApi = {
      directory: vi.fn(async () => []),
      request: vi.fn(),
    };
    internal.officialFetch = vi.fn(async () => {
      throw new Error('network timeout');
    });
    await expect(controller.renameDevice('evora', 'Evora Mac')).rejects.toMatchObject({
      code: 'RENAME_UNCERTAIN',
    });
  });

  it('preserves a confirmed partial Agent-Net hostname rename against stale Device-Link custom alias until reconciled', async () => {
    const { controller } = makeControllerHarness();
    const internal = controller.state as unknown as {
      officialFetch: ReturnType<typeof vi.fn>;
      agentNetApi: { directory: ReturnType<typeof vi.fn>; request: ReturnType<typeof vi.fn> };
    };
    internal.agentNetApi = {
      directory: vi.fn(async () => [
        {
          certificate: { deviceId: 'siena-dev' },
          name: 'Siena',
          selfName: 'Siena',
          platform: 'darwin',
          appVersion: '0.1.151',
          online: true,
          remoteControlEnabled: true,
          lastSeenAt: 20_000,
        },
      ]),
      request: vi.fn(async () => ({ ok: true })),
    };
    internal.officialFetch = vi.fn(async (_service: string, _path: string, opts?: { method?: string }) => {
      if (opts?.method === 'PATCH') {
        throw Object.assign(new Error('HTTP_503'), { status: 503 });
      }
      return {
        devices: [
          {
            deviceId: 'siena-dev',
            name: 'Old Alias',
            selfName: 'Siena',
            platform: 'darwin',
            appVersion: '0.1.151',
            online: true,
            remoteControlEnabled: true,
            lastSeenAt: 20_000,
          },
        ],
      };
    });

    await expect(controller.renameDevice('siena-dev', 'Siena')).rejects.toMatchObject({
      code: 'RENAME_PARTIAL',
      appliedName: 'Siena',
    });

    // Next directory read sees V2='Siena' (===selfName) and V1='Old Alias': must keep confirmed 'Siena'.
    const listed = await controller.listDevices();
    expect(listed[0]?.name).toBe('Siena');
  });

  it('does not let an in-flight pre-rename listDevices clear partialV2Renames protection', async () => {
    const { controller } = makeControllerHarness();
    const internal = controller.state as unknown as {
      officialFetch: ReturnType<typeof vi.fn>;
      agentNetApi: { directory: ReturnType<typeof vi.fn>; request: ReturnType<typeof vi.fn> };
    };
    let resolveStaleDl!: (value: unknown) => void;
    let agentNetName = 'Old Alias';

    internal.agentNetApi = {
      directory: vi.fn(async () => [
        {
          certificate: { deviceId: 'siena-dev' },
          name: agentNetName,
          selfName: 'Siena',
          platform: 'darwin',
          appVersion: '0.1.151',
          online: true,
          remoteControlEnabled: true,
          lastSeenAt: 20_000,
        },
      ]),
      request: vi.fn(async (_method: string, _path: string, body: { name: string }) => {
        agentNetName = body.name;
        return { ok: true };
      }),
    };
    let getCount = 0;
    internal.officialFetch = vi.fn(async (_service: string, _path: string, opts?: { method?: string }) => {
      if (opts?.method === 'PATCH') {
        throw Object.assign(new Error('HTTP_503'), { status: 503 });
      }
      getCount += 1;
      if (getCount === 1) {
        return new Promise((resolve) => {
          resolveStaleDl = resolve;
        });
      }
      return {
        devices: [
          {
            deviceId: 'siena-dev',
            name: 'Old Alias',
            selfName: 'Siena',
            platform: 'darwin',
            appVersion: '0.1.151',
            online: true,
            remoteControlEnabled: true,
            lastSeenAt: 20_000,
          },
        ],
      };
    });

    // Start listDevices BEFORE rename (captures stale V2='Old Alias')
    const staleListPromise = controller.listDevices();
    await new Promise((r) => setTimeout(r, 5));

    // Rename back to hostname 'Siena' succeeds on Agent-Net, fails on Device Link
    await expect(controller.renameDevice('siena-dev', 'Siena')).rejects.toMatchObject({
      code: 'RENAME_PARTIAL',
      appliedName: 'Siena',
    });

    // Resolve the pre-rename directory read: must NOT clear partialV2Renames
    resolveStaleDl({
      devices: [
        {
          deviceId: 'siena-dev',
          name: 'Old Alias',
          selfName: 'Siena',
          platform: 'darwin',
          appVersion: '0.1.151',
          online: true,
          remoteControlEnabled: true,
          lastSeenAt: 20_000,
        },
      ],
    });
    const staleListed = await staleListPromise;
    expect(staleListed[0]?.name).toBe('Siena');

    // Subsequent directory read must still protect 'Siena' against stale Device-Link 'Old Alias'
    const nextListed = await controller.listDevices();
    expect(nextListed[0]?.name).toBe('Siena');
  });

  it('normalizes ISO string lastSeenAt values from the Device-Link REST directory to epoch ms', async () => {
    const { controller } = makeControllerHarness();
    const internal = controller.state as unknown as {
      officialFetch: ReturnType<typeof vi.fn>;
      agentNetApi: unknown;
    };
    const iso = '2026-11-29T12:00:00.000Z';
    internal.agentNetApi = null;
    internal.officialFetch = vi.fn(async () => ({
      devices: [
        {
          deviceId: 'cloud-1',
          name: 'Cloud Cindy',
          platform: 'linux',
          appVersion: '0.1.151',
          online: false,
          remoteControlEnabled: true,
          lastSeenAt: iso,
        },
      ],
    }));

    const devices = await controller.listDevices();
    expect(devices).toHaveLength(1);
    expect(devices[0]?.lastSeenAt).toBe(Date.parse(iso));
  });

  it('keeps the newest lastSeenAt across Device-Link and Agent-Net and preserves Agent-Net busy flag', async () => {
    const { controller } = makeControllerHarness();
    const internal = controller.state as unknown as {
      officialFetch: ReturnType<typeof vi.fn>;
      agentNetApi: { directory: ReturnType<typeof vi.fn>; request: ReturnType<typeof vi.fn> };
    };
    const newerIso = '2026-11-29T18:00:00.000Z';
    const olderMs = Date.parse('2026-11-29T12:00:00.000Z');
    internal.officialFetch = vi.fn(async () => ({
      devices: [
        {
          deviceId: 'siena-1',
          name: 'Siena',
          platform: 'darwin',
          appVersion: '0.1.151',
          online: true,
          remoteControlEnabled: true,
          busy: false,
          lastSeenAt: newerIso,
        },
      ],
    }));
    internal.agentNetApi = {
      directory: vi.fn(async () => [
        {
          certificate: { deviceId: 'siena-1' },
          name: 'Siena',
          selfName: 'Siena',
          platform: 'darwin',
          appVersion: '0.1.151',
          online: true,
          remoteControlEnabled: true,
          busy: true,
          lastSeenAt: olderMs,
        },
      ]),
      request: vi.fn(),
    };

    const devices = await controller.listDevices();
    expect(devices).toHaveLength(1);
    expect(devices[0]?.lastSeenAt).toBe(Date.parse(newerIso));
    expect(devices[0]?.busy).toBe(true);
  });

  it('never moves lastSeenAt backward when an offline presence event carries an older timestamp', () => {
    const newerTs = Date.parse('2026-11-29T18:00:00.000Z');
    const olderTs = Date.parse('2026-11-29T12:00:00.000Z');
    const byId = new Map<string, RunnerDevice>([
      ['siena', makeRunner({ deviceId: 'siena', online: true, lastSeenAt: newerTs })],
    ]);
    const presenceById = new Map([
      [
        'siena',
        {
          snap: makePresence({
            deviceId: 'siena',
            online: false,
            remoteControlEnabled: false,
            lastSeenAt: olderTs,
          }),
          epoch: 6,
        },
      ],
    ]);

    overlayPresenceOnDirectory({
      byId,
      freshDirectoryIds: new Set(['siena']),
      presenceById,
      listEpoch: 5,
      selfId: 'web-self',
      linkedDevices: new Set(),
      getRouteSnapshot: () => null,
      isAgentNetSupported: () => false,
    });

    expect(byId.get('siena')?.online).toBe(false);
    expect(byId.get('siena')?.lastSeenAt).toBe(newerTs);
  });

  it('aborts renameDevice with SESSION_CHANGED if account switches mid-flight before Device Link write', async () => {
    const { controller, setUserId } = makeControllerHarness();
    const internal = controller.state as unknown as {
      officialFetch: ReturnType<typeof vi.fn>;
      agentNetApi: { directory: ReturnType<typeof vi.fn>; request: ReturnType<typeof vi.fn> };
    };
    internal.agentNetApi = {
      directory: vi.fn(async () => {
        setUserId('user-b');
        return [{ certificate: { deviceId: 'siena-dev' } }];
      }),
      request: vi.fn(),
    };
    internal.officialFetch = vi.fn();

    await expect(controller.renameDevice('siena-dev', 'Siena Dev')).rejects.toMatchObject({
      code: 'SESSION_CHANGED',
    });
    expect(internal.agentNetApi.request).not.toHaveBeenCalled();
    expect(internal.officialFetch).not.toHaveBeenCalled();
  });

  it('rejects empty, oversized, or control-character device names before issuing requests', async () => {
    const { controller } = makeControllerHarness();
    const internal = controller.state as unknown as {
      officialFetch: ReturnType<typeof vi.fn>;
      agentNetApi: { directory: ReturnType<typeof vi.fn>; request: ReturnType<typeof vi.fn> };
    };
    internal.officialFetch = vi.fn();
    internal.agentNetApi = { directory: vi.fn(), request: vi.fn() };

    await expect(controller.renameDevice('siena-dev', '   ')).rejects.toMatchObject({
      code: 'DEVICE_NAME_REQUIRED',
    });
    await expect(controller.renameDevice('siena-dev', 'a'.repeat(65))).rejects.toMatchObject({
      code: 'DEVICE_NAME_TOO_LONG',
    });
    await expect(controller.renameDevice('siena-dev', 'bad\nname')).rejects.toMatchObject({
      code: 'DEVICE_NAME_INVALID',
    });
    expect(internal.officialFetch).not.toHaveBeenCalled();
    expect(internal.agentNetApi.directory).not.toHaveBeenCalled();
    expect(internal.agentNetApi.request).not.toHaveBeenCalled();
  });

  // Coverage gap: concurrent `subscribe(['sessions'])` calls during cold composer open
  // previously sent duplicate `device-link:subscribe` invokes before the first resolved.
  it('coalesces concurrent in-flight subscribe calls for overlapping topics on the same device', async () => {
    const { controller } = makeControllerHarness();
    let resolveInvoke!: () => void;
    const invokeSpy = vi.spyOn(controller, 'invoke').mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveInvoke = () => resolve(undefined);
        }),
    );
    const internal = controller.state as unknown as {
      client: { needsLinkRecovery: () => boolean };
      linkedDevices: Map<string, { accepted: unknown; topics: Set<string> }>;
    };
    internal.client = { needsLinkRecovery: () => false };
    internal.linkedDevices.set('siena-dev', { accepted: {}, topics: new Set() });

    const p1 = controller.subscribe('siena-dev', ['sessions']);
    const p2 = controller.subscribe('siena-dev', ['sessions']);
    expect(invokeSpy).toHaveBeenCalledTimes(1);

    resolveInvoke();
    await Promise.all([p1, p2]);
    // Already subscribed -> third call incurs 0 invokes
    await controller.subscribe('siena-dev', ['sessions']);
    expect(invokeSpy).toHaveBeenCalledTimes(1);
  });

  // Basis: Agent-Net peers must never silently downgrade remote image previews to plaintext legacy OSS.
  // Coverage gap: prior tests did not exercise BrowserNaraController.fetchRemoteMedia encryption guard.
  // Minimal failing input: Agent-Net peer returns a legacy ossKey without inlineBase64.
  // Tier: unit
  it('refuses legacy OSS fallback on Agent-Net peers and accepts inline E2EE thumbnails in fetchRemoteMedia', async () => {
    const { controller } = makeControllerHarness();
    const internal = controller.state as unknown as {
      agentNetSocket: { knowsPeer: (id: string) => boolean };
      officialFetch: ReturnType<typeof vi.fn>;
    };
    internal.agentNetSocket = { knowsPeer: (id: string) => id === 'an-peer' };
    internal.officialFetch = vi.fn();

    // 1. Inline thumbnail over E2EE Noise session succeeds with zero OSS calls and caches repeat reads
    const invokeSpy = vi.spyOn(controller, 'invoke').mockResolvedValueOnce({
      ossKey: '',
      mimeType: 'image/webp',
      size: 123,
      inlineBase64: 'UklGRg==',
    });
    const [inline1, inline2] = await Promise.all([
      controller.fetchRemoteMedia('an-peer', 'cindy-media://sha256/abc.png'),
      controller.fetchRemoteMedia('an-peer', 'cindy-media://sha256/abc.png'),
    ]);
    const inline3 = await controller.fetchRemoteMedia('an-peer', 'cindy-media://sha256/abc.png');
    expect(inline1.url).toBe('data:image/webp;base64,UklGRg==');
    expect(inline2.url).toBe(inline1.url);
    expect(inline3.url).toBe(inline1.url);
    expect(invokeSpy).toHaveBeenCalledTimes(1);
    expect(invokeSpy).toHaveBeenCalledWith(
      'an-peer',
      'device-link:media:fetch',
      [{ url: 'cindy-media://sha256/abc.png', prepareOnly: true, thumbnail: true }],
      expect.objectContaining({
        beforeDispatch: expect.any(Function),
        preSend: expect.any(Function),
      }),
    );
    expect(internal.officialFetch).not.toHaveBeenCalled();

    // 2. Non-Agent-Net ossKey on an Agent-Net peer fails closed without calling legacy presign-get
    invokeSpy.mockResolvedValueOnce({
      ossKey: 'legacy/plaintext/key.png',
      mimeType: 'image/png',
      size: 4096,
    });
    await expect(
      controller.fetchRemoteMedia('an-peer', 'cindy-media://sha256/def.png'),
    ).rejects.toThrow('AGENT_NET_ENCRYPTED_MEDIA_REQUIRED');
    expect(internal.officialFetch).not.toHaveBeenCalled();
  });

  // Basis: A peer discovered via the signed Agent-Net directory must never downgrade uploads
  // to plaintext legacy OSS when agentNetSocket is closed and certificate lookup fails.
  // Coverage gap: prior tests only checked agentNetSocket.knowsPeer.
  // Minimal failing input: listDevices records an Agent-Net peer, socket is null, directory() rejects during upload.
  // Tier: unit
  it('fails closed on attachment uploads for directory-discovered Agent-Net peers when socket is unavailable', async () => {
    const { controller } = makeControllerHarness();
    const internal = controller.state as unknown as {
      officialFetch: ReturnType<typeof vi.fn>;
      agentNetApi: { rootPublicKey: string; directory: ReturnType<typeof vi.fn> };
      agentNetIdentity: { transportKey: string };
      agentNetSocket: null;
    };
    internal.agentNetSocket = null;
    internal.officialFetch = vi.fn(async () => ({ devices: [] }));
    internal.agentNetApi = {
      rootPublicKey: 'root-pub',
      directory: vi.fn(async () => [
        {
          certificate: { deviceId: 'an-dir-only' },
          name: 'Studio',
          online: true,
          remoteControlEnabled: true,
        },
      ]),
    };
    internal.agentNetIdentity = { transportKey: 'self-transport' };

    await controller.listDevices();

    // Subsequent directory fetch fails during upload; upload must fail closed, never call legacy presign-put
    internal.agentNetApi.directory.mockRejectedValueOnce(new Error('DIRECTORY_OFFLINE'));
    internal.officialFetch.mockClear();

    const file = new File([new Uint8Array([1, 2, 3, 4])], 'secret.txt', { type: 'text/plain' });
    await expect(controller.uploadAttachment('an-dir-only', file)).rejects.toThrow(
      'AGENT_NET_MEDIA_PEER_UNAVAILABLE',
    );
    expect(internal.officialFetch).not.toHaveBeenCalled();
  });

  // Basis: Dropping multiple files for a non-Agent-Net legacy peer must share in-flight and
  // batch-scoped directory discovery instead of sending N /directory requests.
  // Coverage gap: prior tests did not assert single-flight / batch directory reuse across uploads.
  // Minimal failing input: 2 concurrent + 1 follow-up legacy uploads with Agent-Net enabled.
  // Tier: unit
  it('shares directory discovery across concurrent and batch uploads to a legacy peer', async () => {
    const { controller } = makeControllerHarness();
    const internal = controller.state as unknown as {
      officialFetch: ReturnType<typeof vi.fn>;
      agentNetApi: { rootPublicKey: string; directory: ReturnType<typeof vi.fn> };
      agentNetIdentity: { transportKey: string };
      agentNetSocket: null;
    };
    internal.agentNetSocket = null;
    internal.agentNetIdentity = { transportKey: 'self-transport' };
    let resolveDir!: (value: unknown[]) => void;
    internal.agentNetApi = {
      rootPublicKey: 'root-pub',
      directory: vi.fn(
        () =>
          new Promise<unknown[]>((resolve) => {
            resolveDir = resolve;
          }),
      ),
    };
    let keySeq = 0;
    const seenUrls: string[] = [];
    internal.officialFetch = vi.fn();
    const originalFetch = globalThis.fetch;
    vi.stubGlobal('window', { location: { origin: 'https://runcindy.com', protocol: 'https:' } });
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      seenUrls.push(url);
      expect(init?.method).toBe('PUT');
      expect(init?.credentials).toBe('same-origin');
      const headers = new Headers(init?.headers);
      expect(headers.get('authorization')).toBe('Bearer tok');
      keySeq += 1;
      return new Response(JSON.stringify({ key: `dl/legacy/file-${keySeq}.txt` }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as unknown as typeof fetch;
    try {
      const f1 = new File([new Uint8Array([1, 2])], 'a.txt', { type: 'text/plain' });
      const f2 = new File([new Uint8Array([3, 4])], 'b.txt', { type: 'text/plain' });
      const p1 = controller.uploadAttachment('legacy-peer', f1);
      const p2 = controller.uploadAttachment('legacy-peer', f2);
      await Promise.resolve();
      await Promise.resolve();
      resolveDir([]);
      const [r1, r2] = await Promise.all([p1, p2]);
      expect(r1.path).toMatch(/^xdt-oss-attach:\/\/m\//);
      expect(r2.path).toMatch(/^xdt-oss-attach:\/\/m\//);

      const f3 = new File([new Uint8Array([5, 6])], 'c.txt', { type: 'text/plain' });
      const r3 = await controller.uploadAttachment('legacy-peer', f3);
      expect(r3.path).toMatch(/^xdt-oss-attach:\/\/m\//);
      expect(internal.agentNetApi.directory).toHaveBeenCalledTimes(1);
      expect(seenUrls).toEqual([
        'https://runcindy.com/proxy/cn/device-link/media-upload?ext=txt',
        'https://runcindy.com/proxy/cn/device-link/media-upload?ext=txt',
        'https://runcindy.com/proxy/cn/device-link/media-upload?ext=txt',
      ]);
      expect(internal.officialFetch).not.toHaveBeenCalledWith(
        'device-link',
        '/api/device-link/media/presign-put',
        expect.anything(),
      );
    } finally {
      globalThis.fetch = originalFetch;
      vi.unstubAllGlobals();
    }
  });

  it('aborts in-flight proxied legacy upload cleanly, cleans up late-completed keys, and skips failure diagnostics on cancel', async () => {
    const { controller } = makeControllerHarness();
    const internal = controller.state as unknown as {
      officialFetch: ReturnType<typeof vi.fn>;
      agentNetApi: null;
      agentNetIdentity: null;
      agentNetSocket: null;
    };
    internal.agentNetApi = null;
    internal.agentNetIdentity = null;
    internal.agentNetSocket = null;
    internal.officialFetch = vi.fn(async (_service: string, path: string, opts?: { method?: string }) => {
      if (path === '/api/device-link/media' && opts?.method === 'DELETE') {
        return { deleted: true };
      }
      return {};
    });

    const recordSpy = vi.spyOn(diagnosticsReporter, 'record');
    const ac = new AbortController();
    const originalFetch = globalThis.fetch;
    vi.stubGlobal('window', { location: { origin: 'https://runcindy.com', protocol: 'https:' } });
    globalThis.fetch = vi.fn(
      (_url: string, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new DOMException('Aborted', 'AbortError'));
          });
        }),
    ) as unknown as typeof fetch;

    try {
      const file = new File([new Uint8Array([9, 8, 7])], 'cancel.txt', { type: 'text/plain' });
      const uploadPromise = controller.uploadAttachment('legacy-peer', file, { signal: ac.signal });
      await vi.waitFor(() => {
        expect(globalThis.fetch).toHaveBeenCalledTimes(1);
      });
      ac.abort();
      await expect(uploadPromise).rejects.toMatchObject({ name: 'AbortError' });
      expect(recordSpy).not.toHaveBeenCalled();

      const lateAc = new AbortController();
      globalThis.fetch = vi.fn(async () => {
        lateAc.abort();
        return new Response(JSON.stringify({ key: 'dl/legacy/late-cancel.txt' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }) as unknown as typeof fetch;
      await expect(
        controller.uploadAttachment('legacy-peer', file, { signal: lateAc.signal }),
      ).rejects.toMatchObject({ name: 'AbortError' });
      expect(internal.officialFetch).toHaveBeenCalledWith(
        'device-link',
        '/api/device-link/media',
        expect.objectContaining({
          method: 'DELETE',
          body: { key: 'dl/legacy/late-cancel.txt' },
        }),
      );
      expect(recordSpy).not.toHaveBeenCalled();
    } finally {
      globalThis.fetch = originalFetch;
      vi.unstubAllGlobals();
      recordSpy.mockRestore();
    }
  });

  it('refreshes tokens on 401, retries via accelerate route on transient proxy errors, and records redacted diagnostics on failure', async () => {
    const { controller } = makeControllerHarness();
    const internal = controller.state as unknown as {
      auth: { getAccessToken: ReturnType<typeof vi.fn>; refreshAccessToken: ReturnType<typeof vi.fn> };
      agentNetApi: null;
      agentNetIdentity: null;
      agentNetSocket: null;
    };
    internal.agentNetApi = null;
    internal.agentNetIdentity = null;
    internal.agentNetSocket = null;
    internal.auth.getAccessToken.mockResolvedValue('tok-old');
    internal.auth.refreshAccessToken.mockResolvedValue('tok-fresh');

    const recordSpy = vi.spyOn(diagnosticsReporter, 'record');
    const originalFetch = globalThis.fetch;
    vi.stubGlobal('window', { location: { origin: 'https://runcindy.com', protocol: 'https:' } });
    const seen: Array<{ url: string; auth: string | null }> = [];
    let step = 0;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      seen.push({ url: String(input), auth: headers.get('authorization') });
      step += 1;
      if (step === 1) {
        return new Response(JSON.stringify({ error: 'Expired' }), { status: 401 });
      }
      if (step === 2) {
        return new Response(
          JSON.stringify({
            code: 'OSS_PUT_UPSTREAM_ERROR',
            error: 'Attachment upload failed (HTTP 503)',
            upstreamStatus: 503,
            retryable: true,
            hasAccelerate: true,
          }),
          { status: 502, headers: { 'content-type': 'application/json' } },
        );
      }
      if (step === 3) {
        return new Response(JSON.stringify({ key: 'dl/legacy/recovered.las' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(
        JSON.stringify({
          code: 'OSS_PUT_REJECTED',
          error: 'Attachment upload rejected (HTTP 403)',
          upstreamStatus: 403,
          retryable: false,
          hasAccelerate: true,
        }),
        { status: 502, headers: { 'content-type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    try {
      const lasFile = new File([new Uint8Array([1, 2, 3, 4])], 'secret-site.las', {
        type: 'application/octet-stream',
      });
      const uploaded = await controller.uploadAttachment('legacy-peer', lasFile);
      expect(uploaded.id).toBe('nara-upload:dl/legacy/recovered.las');
      expect(uploaded.path).toMatch(/^xdt-oss-attach:\/\/m\//);
      expect(seen).toEqual([
        { url: 'https://runcindy.com/proxy/cn/device-link/media-upload?ext=las', auth: 'Bearer tok-old' },
        { url: 'https://runcindy.com/proxy/cn/device-link/media-upload?ext=las', auth: 'Bearer tok-fresh' },
        {
          url: 'https://runcindy.com/proxy/cn/device-link/media-upload?ext=las&route=accelerate',
          auth: 'Bearer tok-fresh',
        },
      ]);
      expect(recordSpy).not.toHaveBeenCalled();

      await expect(controller.uploadAttachment('legacy-peer', lasFile)).rejects.toMatchObject({
        code: 'OSS_PUT_REJECTED',
        status: 502,
      });
      expect(seen).toHaveLength(4);
      expect(recordSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          level: 'error',
          category: 'media-error',
          code: 'UPLOAD_STORAGE_REJECTED',
          message: 'Attachment upload failed (UPLOAD_STORAGE_REJECTED)',
          runnerId: 'legacy-peer',
          meta: expect.objectContaining({
            transport: 'legacy-oss',
            stage: 'legacy-oss',
            status: 502,
            upstreamStatus: 403,
            errorCode: 'OSS_PUT_REJECTED',
            sizeBucket: '<1MB',
          }),
        }),
      );
      const recordedArg = JSON.stringify(recordSpy.mock.calls[0]?.[0] ?? {});
      expect(recordedArg).not.toContain('secret-site.las');
    } finally {
      globalThis.fetch = originalFetch;
      vi.unstubAllGlobals();
      recordSpy.mockRestore();
    }
  });

  it('uses direct presigned PUT above 95 MiB, never replays lost proxy responses, honors Retry-After, and guards cross-session diagnostics', async () => {
    const { controller } = makeControllerHarness();
    const internal = controller.state as unknown as {
      auth: {
        getAccessToken: ReturnType<typeof vi.fn>;
        refreshAccessToken: ReturnType<typeof vi.fn>;
        getUserId: ReturnType<typeof vi.fn>;
      };
      officialFetch: ReturnType<typeof vi.fn>;
      agentNetApi: null;
      agentNetIdentity: null;
      agentNetSocket: null;
    };
    internal.agentNetApi = null;
    internal.agentNetIdentity = null;
    internal.agentNetSocket = null;

    const recordSpy = vi.spyOn(diagnosticsReporter, 'record');
    const originalFetch = globalThis.fetch;
    vi.stubGlobal('window', { location: { origin: 'https://runcindy.com', protocol: 'https:' } });

    try {
      const directPutUrls: string[] = [];
      internal.officialFetch = vi.fn(async (_service: string, path: string) => {
        if (path === '/api/device-link/media/presign-put') {
          return {
            putUrl: 'https://cindy-prod-private.oss-cn-shanghai.aliyuncs.com/dl/large.las?sig=1',
            key: 'dl/legacy/large.las',
          };
        }
        return { deleted: true };
      });
      globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
        directPutUrls.push(String(input));
        return new Response('', { status: 200 });
      }) as unknown as typeof fetch;

      const largeSize = 96 * 1024 * 1024;
      const largeFile = {
        name: 'huge.las',
        type: 'application/octet-stream',
        size: largeSize,
        slice: () => ({ arrayBuffer: async () => new ArrayBuffer(0) }),
      } as unknown as File;
      const largeUploaded = await controller.uploadAttachment('legacy-peer', largeFile);
      expect(largeUploaded.id).toBe('nara-upload:dl/legacy/large.las');
      expect(internal.officialFetch).toHaveBeenCalledWith(
        'device-link',
        '/api/device-link/media/presign-put',
        expect.objectContaining({
          method: 'POST',
          body: { size: largeSize, contentType: 'application/octet-stream', ext: 'las' },
        }),
      );
      expect(directPutUrls).toEqual(['https://cindy-prod-private.oss-cn-shanghai.aliyuncs.com/dl/large.las?sig=1']);

      const smallFile = new File([new Uint8Array([1, 2, 3])], 'probe.las', { type: 'application/octet-stream' });

      const lostFetch = vi.fn(async () => {
        throw new TypeError('Load failed');
      });
      globalThis.fetch = lostFetch as unknown as typeof fetch;
      await expect(controller.uploadAttachment('legacy-peer', smallFile)).rejects.toThrow('Load failed');
      expect(lostFetch).toHaveBeenCalledTimes(1);

      const longRetryAfterFetch = vi.fn(async () =>
        new Response(
          JSON.stringify({
            code: 'OSS_PUT_RATE_LIMITED',
            error: 'Rate limited',
            retryable: true,
          }),
          { status: 429, headers: { 'content-type': 'application/json', 'retry-after': '60' } },
        ),
      );
      globalThis.fetch = longRetryAfterFetch as unknown as typeof fetch;
      await expect(controller.uploadAttachment('legacy-peer', smallFile)).rejects.toMatchObject({
        code: 'OSS_PUT_RATE_LIMITED',
        status: 429,
      });
      expect(longRetryAfterFetch).toHaveBeenCalledTimes(1);

      let shortRetryAttempt = 0;
      const shortRetryFetch = vi.fn(async () => {
        shortRetryAttempt += 1;
        if (shortRetryAttempt === 1) {
          return new Response(
            JSON.stringify({
              code: 'OSS_PUT_RATE_LIMITED',
              error: 'Try again',
              retryable: true,
              hasAccelerate: true,
            }),
            { status: 429, headers: { 'content-type': 'application/json', 'retry-after': '0' } },
          );
        }
        return new Response(JSON.stringify({ key: 'dl/legacy/after-retry-after.las' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      });
      globalThis.fetch = shortRetryFetch as unknown as typeof fetch;
      const retryAfterUploaded = await controller.uploadAttachment('legacy-peer', smallFile);
      expect(retryAfterUploaded.id).toBe('nara-upload:dl/legacy/after-retry-after.las');
      expect(shortRetryFetch).toHaveBeenCalledTimes(2);

      recordSpy.mockClear();
      globalThis.fetch = vi.fn(async () =>
        new Response(
          JSON.stringify({
            code: 'LEAKED_SECRET_IDENTIFIER_42',
            error: 'Server rejected',
            retryable: false,
          }),
          { status: 400, headers: { 'content-type': 'application/json' } },
        ),
      ) as unknown as typeof fetch;
      await expect(controller.uploadAttachment('legacy-peer', smallFile)).rejects.toMatchObject({
        code: 'LEAKED_SECRET_IDENTIFIER_42',
      });
      expect(recordSpy).toHaveBeenCalledTimes(1);
      const sanitizedMeta = (recordSpy.mock.calls[0]?.[0] as { meta?: Record<string, unknown> })?.meta;
      expect(sanitizedMeta?.errorCode).toBeUndefined();
      expect(JSON.stringify(recordSpy.mock.calls[0]?.[0])).not.toContain('LEAKED_SECRET_IDENTIFIER_42');

      recordSpy.mockClear();
      let currentUser = 'user-a';
      const userIdSpy = vi.spyOn(internal.auth, 'getUserId').mockImplementation(() => currentUser);
      globalThis.fetch = vi.fn(async () => {
        currentUser = 'user-b';
        return new Response(JSON.stringify({ code: 'OSS_PUT_REJECTED', retryable: false }), {
          status: 502,
          headers: { 'content-type': 'application/json' },
        });
      }) as unknown as typeof fetch;
      await expect(controller.uploadAttachment('legacy-peer', smallFile)).rejects.toMatchObject({
        code: 'SESSION_CHANGED',
      });
      expect(recordSpy).not.toHaveBeenCalled();
      userIdSpy.mockRestore();

      internal.officialFetch.mockClear();
      globalThis.fetch = vi.fn(async () => ({
        ok: true,
        status: 200,
        headers: new Headers({ 'x-nara-media-key': 'dl/legacy/header-recovered.las' }),
        text: async () => {
          throw new TypeError('body truncated');
        },
      })) as unknown as typeof fetch;
      const recoveredViaHeader = await controller.uploadAttachment('legacy-peer', smallFile);
      expect(recoveredViaHeader.id).toBe('nara-upload:dl/legacy/header-recovered.las');

      internal.officialFetch.mockClear();
      const bodyAbortAc = new AbortController();
      globalThis.fetch = vi.fn(async () => ({
        ok: true,
        status: 200,
        headers: new Headers({ 'x-nara-media-key': 'dl/legacy/body-aborted.las' }),
        text: async () => {
          bodyAbortAc.abort();
          throw new DOMException('Aborted', 'AbortError');
        },
      })) as unknown as typeof fetch;
      await expect(
        controller.uploadAttachment('legacy-peer', smallFile, { signal: bodyAbortAc.signal }),
      ).rejects.toMatchObject({ name: 'AbortError' });
      expect(internal.officialFetch).toHaveBeenCalledWith(
        'device-link',
        '/api/device-link/media',
        expect.objectContaining({
          method: 'DELETE',
          body: { key: 'dl/legacy/body-aborted.las' },
        }),
      );

      internal.officialFetch.mockClear();
      globalThis.fetch = vi.fn(async () =>
        new Response(JSON.stringify({ key: 'dl/legacy/progress-throw.las' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      ) as unknown as typeof fetch;
      await expect(
        controller.uploadAttachment('legacy-peer', smallFile, {
          onProgress: () => {
            throw new Error('progress listener failed');
          },
        }),
      ).rejects.toThrow('progress listener failed');
      expect(internal.officialFetch).toHaveBeenCalledWith(
        'device-link',
        '/api/device-link/media',
        expect.objectContaining({
          method: 'DELETE',
          body: { key: 'dl/legacy/progress-throw.las' },
        }),
      );

      internal.officialFetch.mockClear();
      let cleanupAttempt = 0;
      globalThis.fetch = vi.fn(async () => {
        cleanupAttempt += 1;
        if (cleanupAttempt === 1) {
          return new Response(
            JSON.stringify({
              code: 'OSS_PUT_UPSTREAM_ERROR',
              error: 'Attachment upload failed (HTTP 503)',
              upstreamStatus: 503,
              retryable: true,
              cleanupPendingKey: 'dl/legacy/uncleaned-401.las',
            }),
            { status: 502, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response(JSON.stringify({ key: 'dl/legacy/after-client-cleanup.las' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }) as unknown as typeof fetch;
      const cleanedAndRecovered = await controller.uploadAttachment('legacy-peer', smallFile);
      expect(cleanedAndRecovered.id).toBe('nara-upload:dl/legacy/after-client-cleanup.las');
      expect(internal.officialFetch).toHaveBeenCalledWith(
        'device-link',
        '/api/device-link/media',
        expect.objectContaining({
          method: 'DELETE',
          body: { key: 'dl/legacy/uncleaned-401.las' },
        }),
      );

      recordSpy.mockClear();
      internal.officialFetch = vi.fn(async (_service: string, path: string) => {
        if (path === '/api/device-link/media/presign-put') {
          return {
            putUrl: 'https://cindy-prod-private.oss-cn-shanghai.aliyuncs.com/dl/large-403.las?sig=1',
            key: 'dl/legacy/large-403.las',
          };
        }
        return { deleted: true };
      });
      globalThis.fetch = vi.fn(async () => new Response('<Error>Denied</Error>', { status: 403 })) as unknown as typeof fetch;
      await expect(controller.uploadAttachment('legacy-peer', largeFile)).rejects.toMatchObject({
        code: 'OSS_PUT_REJECTED',
        status: 403,
      });
      expect(recordSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          category: 'media-error',
          code: 'UPLOAD_STORAGE_REJECTED',
        }),
      );
    } finally {
      globalThis.fetch = originalFetch;
      vi.unstubAllGlobals();
      recordSpy.mockRestore();
    }
  });

  // Basis: fetchRemoteMedia must allow legacy OSS fallback for a historical Agent-Net peer only
  // when that peer has authenticated disabled Agent-Net mode (not enabled or unknown).
  // Coverage gap: prior tests only checked fail-closed when mode was unknown.
  // Minimal failing input: historical Agent-Net peer authenticates disabled mode and returns legacy ossKey.
  // Tier: unit
  it('allows legacy media fallback only for peers with authenticated disabled Agent-Net mode', async () => {
    const { controller } = makeControllerHarness();
    const internal = controller.state as unknown as {
      officialFetch: ReturnType<typeof vi.fn>;
      agentNetSocket: { knowsPeer: (id: string) => boolean; supports: (id: string) => boolean };
      authenticatedPeerAgentNetMode: Map<string, boolean>;
    };
    internal.agentNetSocket = {
      knowsPeer: (id) => id === 'an-fallback-peer',
      supports: () => false,
    };
    internal.officialFetch = vi.fn(async () => ({ getUrl: 'https://oss.example/signed/anim.gif' }));
    const invokeSpy = vi.spyOn(controller, 'invoke').mockResolvedValue({
      ossKey: 'legacy/anim.gif',
      mimeType: 'image/gif',
      size: 2048,
    });

    // Unknown mode stays fail-closed
    await expect(
      controller.fetchRemoteMedia('an-fallback-peer', 'cindy-media://sha256/anim.gif', { thumbnail: false }),
    ).rejects.toThrow('AGENT_NET_ENCRYPTED_MEDIA_REQUIRED');

    // Enabled mode stays fail-closed
    internal.authenticatedPeerAgentNetMode.set('an-fallback-peer', true);
    await expect(
      controller.fetchRemoteMedia('an-fallback-peer', 'cindy-media://sha256/anim.gif', { thumbnail: false }),
    ).rejects.toThrow('AGENT_NET_ENCRYPTED_MEDIA_REQUIRED');

    // Authenticated disabled mode allows legitimate legacy media fallback
    internal.authenticatedPeerAgentNetMode.set('an-fallback-peer', false);
    const res = await controller.fetchRemoteMedia('an-fallback-peer', 'cindy-media://sha256/anim.gif', {
      thumbnail: false,
    });
    expect(res.url).toBe('https://oss.example/signed/anim.gif');
    expect(res.mimeType).toBe('image/gif');
    expect(invokeSpy).toHaveBeenCalledTimes(3);
  });

  // Basis: Full media/file fetches (videos, HTML files, full-res images) against Agent-Net Desktop
  // hosts must succeed over prepareOnly inline replies (<=1MiB) and direct FILE_PEER_CHANNEL
  // stream-read (>1MiB) without falling back to plaintext legacy OSS, and honor maxBytes caps
  // before streaming bytes.
  // Coverage gap: prior fetchRemoteMedia tests only covered inline thumbnails and legacy OSS rejection.
  // Minimal failing input: Agent-Net peer answers prepareOnly with inlineBase64 or transferRequired
  // followed by FILE_PEER_CHANNEL caps/stream-open/open/stream-read/close.
  // Tier: unit
  it('fetches full remote media via prepareOnly inline and FILE_PEER_CHANNEL stream-read on Agent-Net peers', async () => {
    const { controller } = makeControllerHarness();
    const internal = controller.state as unknown as {
      officialFetch: ReturnType<typeof vi.fn>;
      agentNetSocket: { knowsPeer: (id: string) => boolean; supports: (id: string) => boolean };
      routedClient: {
        isLinkReady: (id: string) => boolean;
        needsLinkRecovery: (id: string) => boolean;
        getReliableSendQueueDepth: (id: string) => number;
      };
      sessionLinks: {
        ownsOutbound: (id: string) => boolean;
        available: (id: string) => boolean;
      };
    };
    internal.agentNetSocket = {
      knowsPeer: (id) => id === 'an-stream-peer',
      supports: (id) => id === 'an-stream-peer',
    };
    internal.routedClient = {
      isLinkReady: () => false,
      needsLinkRecovery: () => false,
      getReliableSendQueueDepth: () => 0,
    };
    internal.sessionLinks = {
      ownsOutbound: (id) => id === 'an-stream-peer',
      available: (id) => id === 'an-stream-peer',
    };
    internal.officialFetch = vi.fn();

    const createdBlobs: Blob[] = [];
    const revokedUrls: string[] = [];
    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn((blob: Blob | MediaSource) => {
      createdBlobs.push(blob as Blob);
      return `blob:test-${createdBlobs.length}`;
    });
    URL.revokeObjectURL = vi.fn((u: string) => {
      revokedUrls.push(u);
    });

    try {
      // 1. Small file (<=1MiB): prepareOnly returns inlineBase64 in 1 RPC, zero OSS calls
      const invokeSpy = vi.spyOn(controller, 'invoke').mockImplementation(async (_dev, channel, args) => {
        if (channel === 'device-link:media:fetch') {
          const req = (args?.[0] ?? {}) as { url?: string; prepareOnly?: boolean; thumbnail?: boolean };
          if (req.url === 'xdt-file://open?path=%2Fwork%2Fsmall.html' && req.prepareOnly) {
            return {
              ossKey: '',
              mimeType: 'text/html',
              size: 11,
              inlineBase64: btoa('<h1>hi</h1>'),
            };
          }
          if (req.url === 'cindy-media://blobs/video.mp4' && req.prepareOnly) {
            return {
              ossKey: '',
              mimeType: 'video/mp4',
              size: 6,
              transferRequired: true,
            };
          }
          if (req.url === 'cindy-media://blobs/huge.mp4' && req.prepareOnly) {
            return {
              ossKey: '',
              mimeType: 'video/mp4',
              size: 30 * 1024 * 1024,
              transferRequired: true,
            };
          }
          if (req.url === 'cindy-media://blobs/anim.gif' && req.thumbnail) {
            // Simulates existing Desktop builds returning legacy OSS key when thumbnailing skips GIF
            return {
              ossKey: 'cindy/device-link/user/legacy.gif',
              mimeType: 'image/gif',
              size: 4,
            };
          }
          if (req.url === 'cindy-media://blobs/anim.gif' && req.prepareOnly) {
            return {
              ossKey: '',
              mimeType: 'image/gif',
              size: 4,
              inlineBase64: btoa('GIF8'),
            };
          }
        }
        if (channel === 'device-link:file-peer') {
          const req = (args?.[0] ?? {}) as {
            action?: string;
            connection?: string;
            ticket?: string;
            offset?: number;
            maxBytes?: number;
          };
          if (req.action === 'caps') return { version: 1, streamTransport: true };
          if (req.action === 'stream-open') return { connection: 'conn-1' };
          if (req.action === 'open') {
            return { ticket: 'ticket-1', size: 6, mimeType: 'video/mp4', version: 'v1' };
          }
          if (req.action === 'stream-read') {
            if (req.offset === 0) return btoa('MP4BIN');
            if (req.offset === 6) return '';
          }
          if (req.action === 'close') return { ok: true };
        }
        throw new Error(`Unexpected invoke: ${channel} ${JSON.stringify(args)}`);
      });

      const htmlRes = await controller.fetchRemoteMedia(
        'an-stream-peer',
        'xdt-file://open?path=%2Fwork%2Fsmall.html',
        { thumbnail: false },
      );
      expect(htmlRes.mimeType).toContain('text/html');
      expect(htmlRes.size).toBe(11);
      expect(await createdBlobs[0]!.text()).toBe('<h1>hi</h1>');
      htmlRes.revoke?.();
      expect(revokedUrls).toContain(htmlRes.url);

      // 2. Large file (transferRequired): streams via FILE_PEER_CHANNEL and closes connection
      const videoRes = await controller.fetchRemoteMedia(
        'an-stream-peer',
        'cindy-media://blobs/video.mp4',
        { thumbnail: false },
      );
      expect(videoRes.mimeType).toContain('video/mp4');
      expect(videoRes.size).toBe(6);
      expect(await createdBlobs[1]!.text()).toBe('MP4BIN');
      expect(invokeSpy).toHaveBeenCalledWith('an-stream-peer', 'device-link:file-peer', [
        { action: 'close', connection: 'conn-1' },
      ]);

      // 3. maxBytes stops oversized auto-preview before opening file-peer
      await expect(
        controller.fetchRemoteMedia('an-stream-peer', 'cindy-media://blobs/huge.mp4', {
          thumbnail: false,
          maxBytes: 24 * 1024 * 1024,
        }),
      ).rejects.toMatchObject({ code: 'MEDIA_EXCEEDS_MAX_BYTES', size: 30 * 1024 * 1024 });

      // 4. Thumbnail fallback rescues non-thumbnailable GIF when Desktop returned legacy ossKey
      const gifRes = await controller.fetchRemoteMedia(
        'an-stream-peer',
        'cindy-media://blobs/anim.gif',
        { thumbnail: true },
      );
      expect(gifRes.mimeType).toContain('image/gif');
      expect(await createdBlobs[2]!.text()).toBe('GIF8');
      expect(internal.officialFetch).not.toHaveBeenCalled();
    } finally {
      URL.createObjectURL = origCreateObjectURL;
      URL.revokeObjectURL = origRevokeObjectURL;
    }
  });

  // Basis: Thumbnail fetches (default `thumbnail: true`) must send `prepareOnly: true` so current
  // Desktop hosts (>= #16218) return `inlineBase64` (<= 1 MiB) or `transferRequired: true` (> 1 MiB)
  // for non-thumbnailable media (e.g. GIFs) instead of uploading to plaintext OSS for 60s+, stream
  // via `FILE_PEER_CHANNEL` with opt-in WebP preview while preserving full-res `thumbnail: false`
  // reads without `preview`, fall back cleanly on legacy peers without redundant rescue loops on
  // non-session Agent-Net peers, and still rescue pre-#16218 hosts throwing
  // `AGENT_NET_ENCRYPTED_MEDIA_TARGET_REQUIRED`.
  // Coverage gap: prior tests sent `{ url, thumbnail: true }` without `prepareOnly` and did not cover
  // `prepareOnly: true + thumbnail: true` `transferRequired`, `filePeer` `open.preview`, or
  // non-redundant fail-closed handling after `transferRequired`.
  // Minimal failing input: Agent-Net peer replying `transferRequired: true` to a large GIF thumbnail.
  // Tier: unit
  it('uses prepareOnly + filePeer preview for thumbnail fetches without triggering plaintext OSS uploads', async () => {
    const { controller } = makeControllerHarness();
    const internal = controller.state as unknown as {
      officialFetch: ReturnType<typeof vi.fn>;
      agentNetSocket: { knowsPeer: (id: string) => boolean; supports: (id: string) => boolean } | null;
      sessionLinks: { ownsOutbound: (id: string) => boolean; available: (id: string) => boolean } | null;
      routedClient: {
        isLinkReady: (id: string) => boolean;
        needsLinkRecovery: (id: string) => boolean;
        getReliableSendQueueDepth: (id: string) => number;
      };
    };
    internal.agentNetSocket = {
      knowsPeer: (id) => id === 'an-session-peer' || id === 'an-dl-peer',
      supports: (id) => id === 'an-session-peer' || id === 'an-dl-peer',
    };
    internal.sessionLinks = {
      ownsOutbound: (id) => id === 'an-session-peer',
      available: (id) => id === 'an-session-peer' || id === 'an-dl-peer',
    };
    internal.routedClient = {
      isLinkReady: (id) => id === 'an-dl-peer',
      needsLinkRecovery: () => false,
      getReliableSendQueueDepth: () => 0,
    };
    internal.officialFetch = vi.fn(async (_service: string, path: string) => {
      if (path === '/api/device-link/media/presign-get') {
        return { getUrl: 'https://oss.example/signed/legacy-large.gif' };
      }
      return {};
    });

    const createdBlobs: Blob[] = [];
    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn((blob: Blob) => {
      createdBlobs.push(blob);
      return `blob:thumb-prepare-${createdBlobs.length}`;
    });
    URL.revokeObjectURL = vi.fn();

    try {
      const openRequests: Array<Record<string, unknown>> = [];
      const mediaFetchCalls: Array<{ dev: string; req: Record<string, unknown> }> = [];

      vi.spyOn(controller, 'invoke').mockImplementation(async (dev, channel, args, invokeOpts) => {
        invokeOpts?.beforeDispatch?.();
        invokeOpts?.preSend?.();
        if (channel === 'device-link:media:fetch') {
          const req = (args?.[0] ?? {}) as Record<string, unknown>;
          mediaFetchCalls.push({ dev, req });
          if (req.url === 'cindy-media://blobs/large.gif' && req.prepareOnly === true) {
            return {
              ossKey: '',
              mimeType: 'image/gif',
              size: 1_720_686,
              transferRequired: true,
            };
          }
          if (req.url === 'cindy-media://blobs/small.gif' && req.prepareOnly === true && req.thumbnail === true) {
            return {
              ossKey: '',
              mimeType: 'image/gif',
              size: 4,
              inlineBase64: btoa('GIF8'),
            };
          }
          if (req.url === 'cindy-media://blobs/full-photo.png' && req.prepareOnly === true && !req.thumbnail) {
            return {
              ossKey: '',
              mimeType: 'image/png',
              size: 6,
              transferRequired: true,
            };
          }
          if (dev === 'an-dl-peer' && req.url === 'cindy-media://blobs/dl-large.gif') {
            if (req.prepareOnly === true) {
              return { ossKey: '', mimeType: 'image/gif', size: 2_000_000, transferRequired: true };
            }
            return { ossKey: 'cindy/device-link/user/plain.gif', mimeType: 'image/gif', size: 2_000_000 };
          }
          if (dev === 'legacy-peer' && req.url === 'cindy-media://blobs/legacy-large.gif') {
            if (req.prepareOnly === true) {
              return { ossKey: '', mimeType: 'image/gif', size: 2_000_000, transferRequired: true };
            }
            return { ossKey: 'cindy/device-link/user/legacy-large.gif', mimeType: 'image/gif', size: 2_000_000 };
          }
          if (req.url === 'cindy-media://blobs/pre16218.gif') {
            if (req.thumbnail === true) {
              throw new Error('AGENT_NET_ENCRYPTED_MEDIA_TARGET_REQUIRED');
            }
            if (req.prepareOnly === true) {
              return { ossKey: '', mimeType: 'image/gif', size: 4, inlineBase64: btoa('OLDG') };
            }
          }
          throw new Error(`Unexpected media:fetch ${dev} ${JSON.stringify(req)}`);
        }
        if (channel === 'device-link:file-peer') {
          const req = (args?.[0] ?? {}) as Record<string, unknown>;
          if (req.action === 'caps') return { version: 1, streamTransport: true };
          if (req.action === 'stream-open') return { connection: 'conn-preview-1' };
          if (req.action === 'open') {
            openRequests.push(req);
            if (req.url === 'cindy-media://blobs/large.gif') {
              return { ticket: 't-gif', size: 6, mimeType: 'image/gif', version: 'v1' };
            }
            if (req.url === 'cindy-media://blobs/full-photo.png') {
              return { ticket: 't-png', size: 6, mimeType: 'image/png', version: 'v1' };
            }
          }
          if (req.action === 'stream-read') {
            if (req.offset === 0) return req.ticket === 't-gif' ? btoa('GIFDAT') : btoa('PNGDAT');
            return '';
          }
          if (req.action === 'close') return { ok: true };
        }
        throw new Error(`Unexpected invoke: ${dev} ${channel} ${JSON.stringify(args)}`);
      });

      // 1. Large GIF thumbnail streams directly via filePeer with preview hint, zero OSS upload
      const largeGif = await controller.fetchRemoteMedia(
        'an-session-peer',
        'cindy-media://blobs/large.gif',
        { thumbnail: true },
      );
      expect(largeGif.mimeType).toBe('image/gif');
      expect(await createdBlobs[0]!.text()).toBe('GIFDAT');
      expect(openRequests[0]).toEqual({
        action: 'open',
        connection: 'conn-preview-1',
        url: 'cindy-media://blobs/large.gif',
        preview: { maxWidth: 1024, format: 'webp' },
      });
      expect(
        mediaFetchCalls.filter((c) => c.req.url === 'cindy-media://blobs/large.gif'),
      ).toEqual([
        {
          dev: 'an-session-peer',
          req: { url: 'cindy-media://blobs/large.gif', prepareOnly: true, thumbnail: true },
        },
      ]);
      expect(internal.officialFetch).not.toHaveBeenCalled();

      // 2. Small inline GIF thumbnail returns data URL in 1 prepareOnly RPC, zero OSS upload
      const smallGif = await controller.fetchRemoteMedia(
        'an-session-peer',
        'cindy-media://blobs/small.gif',
        { thumbnail: true },
      );
      expect(smallGif.url).toBe(`data:image/gif;base64,${btoa('GIF8')}`);
      expect(smallGif.mimeType).toBe('image/gif');
      expect(smallGif.size).toBe(4);

      // 3. Full-res fetch (thumbnail: false) omits `preview` on filePeer open
      const fullPng = await controller.fetchRemoteMedia(
        'an-session-peer',
        'cindy-media://blobs/full-photo.png',
        { thumbnail: false },
      );
      expect(fullPng.mimeType).toBe('image/png');
      expect(await createdBlobs[1]!.text()).toBe('PNGDAT');
      expect(openRequests[1]).toEqual({
        action: 'open',
        connection: 'conn-preview-1',
        url: 'cindy-media://blobs/full-photo.png',
      });

      // 4. Non-session, non-encrypted Agent-Net peer fails closed BEFORE even the initial prepareOnly RPC
      await expect(
        controller.fetchRemoteMedia('an-dl-peer', 'cindy-media://blobs/dl-large.gif', {
          thumbnail: true,
        }),
      ).rejects.toThrow('AGENT_NET_ENCRYPTED_MEDIA_REQUIRED');
      expect(mediaFetchCalls.filter((c) => c.dev === 'an-dl-peer')).toEqual([]);

      // 5. Legacy Device-Link peer seeing transferRequired falls back to OSS upload (omitting thumbnail to avoid re-render) + presign-get
      const legacyGif = await controller.fetchRemoteMedia(
        'legacy-peer',
        'cindy-media://blobs/legacy-large.gif',
        { thumbnail: true },
      );
      expect(legacyGif.url).toBe('https://oss.example/signed/legacy-large.gif');
      expect(
        mediaFetchCalls.filter((c) => c.dev === 'legacy-peer'),
      ).toEqual([
        {
          dev: 'legacy-peer',
          req: { url: 'cindy-media://blobs/legacy-large.gif', prepareOnly: true, thumbnail: true },
        },
        {
          dev: 'legacy-peer',
          req: { url: 'cindy-media://blobs/legacy-large.gif', prepareOnly: false },
        },
      ]);

      // 6. Pre-#16218 host rejecting thumbnail+prepareOnly with TARGET_REQUIRED rescues via prepareOnly without thumbnail
      const pre16218Gif = await controller.fetchRemoteMedia(
        'an-session-peer',
        'cindy-media://blobs/pre16218.gif',
        { thumbnail: true },
      );
      expect(pre16218Gif.mimeType).toBe('image/gif');
      expect(await createdBlobs[2]!.text()).toBe('OLDG');
      expect(
        mediaFetchCalls.filter((c) => c.req.url === 'cindy-media://blobs/pre16218.gif'),
      ).toEqual([
        {
          dev: 'an-session-peer',
          req: { url: 'cindy-media://blobs/pre16218.gif', prepareOnly: true, thumbnail: true },
        },
        {
          dev: 'an-session-peer',
          req: { url: 'cindy-media://blobs/pre16218.gif', prepareOnly: true },
        },
      ]);
    } finally {
      URL.createObjectURL = origCreateObjectURL;
      URL.revokeObjectURL = origRevokeObjectURL;
    }
  });

  // Basis: Cached thumbnail transfers share the per-device filePeer queue with explicit downloads,
  // so `remoteMediaCache.acquireOrLoad` must keep a transfer alive when one of multiple viewers
  // leaves, yet cancel the transfer and release the queue as soon as the last viewer leaves.
  // Also, a recoverable filePeer failure on a known Agent-Net peer must not fall back to an
  // upload-capable `media:fetch` RPC that could publish plaintext bytes to OSS.
  // Coverage gap: prior tests ran thumbnail cache loads with `runFetch(undefined)`, preventing
  // last-viewer cancellation from freeing `filePeerQueues`, and did not test filePeer error fail-closed.
  // Minimal failing input: viewer aborts a stalled GIF thumbnail while an explicit download waits behind it.
  // Tier: unit
  it('cancels thumbnail filePeer transfers when the last viewer leaves and refuses upload fallback on filePeer errors', async () => {
    const { controller } = makeControllerHarness();
    const internal = controller.state as unknown as {
      officialFetch: ReturnType<typeof vi.fn>;
      agentNetSocket: { knowsPeer: (id: string) => boolean; supports: (id: string) => boolean } | null;
      sessionLinks: { ownsOutbound: (id: string) => boolean; available: (id: string) => boolean } | null;
      routedClient: {
        isLinkReady: (id: string) => boolean;
        needsLinkRecovery: (id: string) => boolean;
        getReliableSendQueueDepth: (id: string) => number;
      };
    };
    internal.agentNetSocket = {
      knowsPeer: (id) => id === 'an-cancel-peer' || id === 'an-fp-fail-peer',
      supports: (id) => id === 'an-cancel-peer' || id === 'an-fp-fail-peer',
    };
    internal.sessionLinks = {
      ownsOutbound: (id) => id === 'an-cancel-peer' || id === 'an-fp-fail-peer',
      available: (id) => id === 'an-cancel-peer' || id === 'an-fp-fail-peer',
    };
    internal.routedClient = {
      isLinkReady: () => false,
      needsLinkRecovery: () => false,
      getReliableSendQueueDepth: () => 0,
    };
    internal.officialFetch = vi.fn();

    const createdBlobs: Blob[] = [];
    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn((blob: Blob) => {
      createdBlobs.push(blob);
      return `blob:thumb-cancel-${createdBlobs.length}`;
    });
    URL.revokeObjectURL = vi.fn();

    try {
      let releaseSharedThumbRead!: (v: string) => void;
      let markAbandonedReading!: () => void;
      const abandonedReading = new Promise<void>((resolve) => {
        markAbandonedReading = resolve;
      });
      let explicitOpened = false;
      const closedConns: string[] = [];
      const failPeerMediaCalls: Array<Record<string, unknown>> = [];
      let connSeq = 0;

      vi.spyOn(controller, 'invoke').mockImplementation(async (dev, channel, args) => {
        if (channel === 'device-link:media:fetch') {
          const req = (args?.[0] ?? {}) as Record<string, unknown>;
          if (dev === 'an-fp-fail-peer') {
            failPeerMediaCalls.push(req);
            if (req.prepareOnly === true) {
              return { ossKey: '', mimeType: 'image/gif', size: 2_000_000, transferRequired: true };
            }
            throw new Error('UPLOAD_RPC_MUST_NOT_BE_SENT');
          }
          if (req.prepareOnly === true) {
            return { ossKey: '', mimeType: 'image/gif', size: 2_000_000, transferRequired: true };
          }
          throw new Error(`Unexpected media:fetch ${JSON.stringify(req)}`);
        }
        if (channel === 'device-link:file-peer') {
          const req = (args?.[0] ?? {}) as Record<string, unknown>;
          if (req.action === 'caps') return { version: 1, streamTransport: true };
          if (dev === 'an-fp-fail-peer') {
            if (req.action === 'stream-open') return { connection: 'conn-fail' };
            if (req.action === 'open') return { ticket: 't-fail', size: 6, mimeType: 'image/gif' };
            if (req.action === 'stream-read') throw new Error('FILE_PEER_BLOCK');
            if (req.action === 'close') return { ok: true };
          }
          if (req.action === 'stream-open') return { connection: `conn-c-${++connSeq}` };
          if (req.action === 'open') {
            const u = String(req.url ?? '');
            if (u.includes('shared.gif')) return { ticket: 't-shared', size: 6, mimeType: 'image/gif' };
            if (u.includes('abandoned.gif')) return { ticket: 't-abandoned', size: 6, mimeType: 'image/gif' };
            if (u.includes('explicit.bin')) {
              explicitOpened = true;
              return { ticket: 't-explicit', size: 4, mimeType: 'application/octet-stream' };
            }
          }
          if (req.action === 'stream-read') {
            if (req.ticket === 't-shared') {
              if (req.offset === 0) {
                return new Promise<string>((resolve) => {
                  releaseSharedThumbRead = resolve;
                });
              }
              return '';
            }
            if (req.ticket === 't-abandoned') {
              markAbandonedReading();
              return new Promise<string>(() => {
                // Intentionally never settles unless aborted by last viewer leaving.
              });
            }
            if (req.ticket === 't-explicit') {
              return req.offset === 0 ? btoa('DONE') : '';
            }
          }
          if (req.action === 'close' && typeof req.connection === 'string') {
            closedConns.push(req.connection);
            return { ok: true };
          }
        }
        throw new Error(`Unexpected invoke: ${dev} ${channel} ${JSON.stringify(args)}`);
      });

      // 1. Two viewers share one thumbnail transfer: first viewer aborting does NOT cancel the second
      const ac1 = new AbortController();
      const ac2 = new AbortController();
      const p1 = controller.fetchRemoteMedia('an-cancel-peer', 'cindy-media://blobs/shared.gif', {
        thumbnail: true,
        signal: ac1.signal,
      });
      const p2 = controller.fetchRemoteMedia('an-cancel-peer', 'cindy-media://blobs/shared.gif', {
        thumbnail: true,
        signal: ac2.signal,
      });
      await vi.waitFor(() => {
        expect(releaseSharedThumbRead).toBeTypeOf('function');
      });
      ac1.abort();
      await expect(p1).rejects.toMatchObject({ name: 'AbortError' });
      releaseSharedThumbRead(btoa('SHARED'));
      const res2 = await p2;
      expect(res2.mimeType).toBe('image/gif');
      expect(await createdBlobs[0]!.text()).toBe('SHARED');

      // 2. Last viewer aborting an abandoned thumbnail frees filePeerQueues for an explicit download
      const abandonedAc = new AbortController();
      const abandonedPromise = controller.fetchRemoteMedia(
        'an-cancel-peer',
        'cindy-media://blobs/abandoned.gif',
        { thumbnail: true, signal: abandonedAc.signal },
      );
      await abandonedReading;
      const explicitPromise = controller.fetchRemoteMedia(
        'an-cancel-peer',
        'cindy-media://blobs/explicit.bin',
        { thumbnail: false },
      );
      await Promise.resolve();
      await Promise.resolve();
      expect(explicitOpened).toBe(false);
      abandonedAc.abort();
      await expect(abandonedPromise).rejects.toMatchObject({ name: 'AbortError' });
      const explicitRes = await explicitPromise;
      expect(explicitOpened).toBe(true);
      expect(await createdBlobs[1]!.text()).toBe('DONE');
      expect(explicitRes.size).toBe(4);
      expect(closedConns).toContain('conn-c-2');

      // 3. Recoverable filePeer error on a known Agent-Net peer without encrypted media client must NOT issue an upload-capable RPC
      await expect(
        controller.fetchRemoteMedia('an-fp-fail-peer', 'cindy-media://blobs/fail.gif', {
          thumbnail: true,
        }),
      ).rejects.toThrow('FILE_PEER_BLOCK');
      expect(failPeerMediaCalls).toEqual([
        { url: 'cindy-media://blobs/fail.gif', prepareOnly: true, thumbnail: true },
      ]);
      expect(internal.officialFetch).not.toHaveBeenCalled();
    } finally {
      URL.createObjectURL = origCreateObjectURL;
      URL.revokeObjectURL = origRevokeObjectURL;
    }
  });

  // Basis: (1) Known Agent-Net peers on Agent-Net with encrypted media identity must preserve the
  // encrypted upload fallback when `streamTransport` is unavailable (while Device-Link-routed
  // Agent-Net peers still fail closed before upload); (2) non-cancellable thumbnail `media:fetch`
  // RPCs must stay coalesced across scroll-away/scroll-back until the host RPC settles; and
  // (3) thumbnail `maxBytes` must be enforced on `openedFile.size` (preview size) rather than the
  // larger original `transferRequired.size`.
  // Coverage gap: prior tests did not cover Agent-Net non-streamTransport fallback, scroll-away
  // coalescing of non-cancellable thumbnail RPCs, or preview-vs-original `maxBytes` enforcement.
  // Minimal failing input: each scenario exercised deterministically on BrowserNaraController.
  // Tier: unit
  it('preserves encrypted fallback without streamTransport, coalesces non-cancellable thumbnail RPCs, and checks preview maxBytes on open', async () => {
    const { controller } = makeControllerHarness();
    const legacyConn = { id: 'legacy-conn' };
    const primaryConn = { id: 'primary-conn' };
    const internal = controller.state as unknown as {
      officialFetch: ReturnType<typeof vi.fn>;
      agentNetApi: { request: ReturnType<typeof vi.fn> } | null;
      agentNetIdentity: { deviceId: string; transportKey: string } | null;
      agentNetSocket: { knowsPeer: (id: string) => boolean; supports: (id: string) => boolean } | null;
      sessionLinks: { ownsOutbound: (id: string) => boolean; available: (id: string) => boolean } | null;
      routedClient: {
        isLinkReady: (id: string) => boolean;
        needsLinkRecovery: (id: string) => boolean;
        getReliableSendQueueDepth: (id: string) => number;
        connectionFor: (id: string) => unknown;
        legacyConnection: () => unknown;
      };
    };
    internal.agentNetApi = { request: vi.fn(async () => ({})) };
    internal.agentNetIdentity = { deviceId: 'self-browser', transportKey: 'self-key' };
    internal.agentNetSocket = {
      knowsPeer: (id) =>
        id === 'an-no-stream-peer' || id === 'an-legacy-routed-peer' || id === 'an-preview-budget-peer',
      supports: (id) => id === 'an-no-stream-peer' || id === 'an-preview-budget-peer',
    };
    internal.sessionLinks = {
      ownsOutbound: (id) => id === 'an-no-stream-peer' || id === 'an-preview-budget-peer',
      available: (id) => id === 'an-no-stream-peer' || id === 'an-preview-budget-peer',
    };
    internal.routedClient = {
      isLinkReady: () => true,
      needsLinkRecovery: () => false,
      getReliableSendQueueDepth: () => 0,
      connectionFor: (id) => (id === 'an-legacy-routed-peer' ? legacyConn : primaryConn),
      legacyConnection: () => legacyConn,
    };
    internal.officialFetch = vi.fn(async (_service: string, path: string) => {
      if (path === '/api/device-link/media/presign-get') {
        return { getUrl: 'https://oss.example/signed/coalesced.gif' };
      }
      return {};
    });

    const createdBlobs: Blob[] = [];
    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn((blob: Blob) => {
      createdBlobs.push(blob);
      return `blob:round2-${createdBlobs.length}`;
    });
    URL.revokeObjectURL = vi.fn();

    try {
      let resolveSlowLegacyRpc!: (v: Record<string, unknown>) => void;
      let slowLegacyRpcCalls = 0;
      const legacyRoutedCalls: Array<Record<string, unknown>> = [];
      const noStreamCalls: Array<Record<string, unknown>> = [];
      const streamReadTickets: string[] = [];
      const closedConns: string[] = [];
      let connSeq = 0;

      vi.spyOn(controller, 'invoke').mockImplementation(async (dev, channel, args, invokeOpts) => {
        invokeOpts?.beforeDispatch?.();
        invokeOpts?.preSend?.();
        if (channel === 'device-link:media:fetch') {
          const req = (args?.[0] ?? {}) as Record<string, unknown>;
          if (dev === 'an-no-stream-peer') {
            noStreamCalls.push(req);
            if (req.prepareOnly === true) {
              return { ossKey: '', mimeType: 'image/png', size: 2_000_000, transferRequired: true };
            }
            // Returns a plaintext key here so resolveOssKey proves the upload fallback WAS reached
            // (real Agent-Net hosts return an `an-media://` reference which resolveOssKey decrypts).
            return { ossKey: 'legacy/unexpected-plain.png', mimeType: 'image/png', size: 2_000_000 };
          }
          if (dev === 'an-legacy-routed-peer') {
            legacyRoutedCalls.push(req);
            if (req.prepareOnly === true) {
              return { ossKey: '', mimeType: 'image/gif', size: 2_000_000, transferRequired: true };
            }
            throw new Error('UPLOAD_RPC_MUST_NOT_BE_SENT_ON_LEGACY_ROUTE');
          }
          if (dev === 'legacy-coalesce-peer') {
            slowLegacyRpcCalls += 1;
            return new Promise<Record<string, unknown>>((resolve) => {
              resolveSlowLegacyRpc = resolve;
            });
          }
          if (dev === 'an-preview-budget-peer' && req.prepareOnly === true) {
            return { ossKey: '', mimeType: 'image/png', size: 10_000_000, transferRequired: true };
          }
          throw new Error(`Unexpected media:fetch ${dev} ${JSON.stringify(req)}`);
        }
        if (channel === 'device-link:file-peer') {
          const req = (args?.[0] ?? {}) as Record<string, unknown>;
          if (req.action === 'caps') {
            return { version: 1, streamTransport: dev === 'an-preview-budget-peer' };
          }
          if (req.action === 'stream-open') return { connection: `conn-r2-${++connSeq}` };
          if (req.action === 'open') {
            const u = String(req.url ?? '');
            if (u.includes('big-photo.png')) {
              return { ticket: 't-small-preview', size: 4, mimeType: 'image/webp', preview: true };
            }
            if (u.includes('big-anim.gif')) {
              return { ticket: 't-oversize-gif', size: 10_000_000, mimeType: 'image/gif' };
            }
          }
          if (req.action === 'stream-read') {
            streamReadTickets.push(String(req.ticket ?? ''));
            if (req.ticket === 't-small-preview') return req.offset === 0 ? btoa('WEBP') : '';
          }
          if (req.action === 'close' && typeof req.connection === 'string') {
            closedConns.push(req.connection);
            return { ok: true };
          }
        }
        throw new Error(`Unexpected invoke: ${dev} ${channel} ${JSON.stringify(args)}`);
      });

      // 1a. On-session Agent-Net peer lacking streamTransport preserves upload fallback (without thumbnail re-render)
      await expect(
        controller.fetchRemoteMedia('an-no-stream-peer', 'cindy-media://blobs/full.png', {
          thumbnail: false,
        }),
      ).rejects.toThrow('AGENT_NET_ENCRYPTED_MEDIA_REQUIRED');
      expect(noStreamCalls).toEqual([
        { url: 'cindy-media://blobs/full.png', prepareOnly: true },
        { url: 'cindy-media://blobs/full.png', prepareOnly: false },
      ]);

      // 1b. Known Agent-Net peer already on an active legacy Device Link fails closed BEFORE even the initial prepareOnly RPC
      await expect(
        controller.fetchRemoteMedia('an-legacy-routed-peer', 'cindy-media://blobs/secret.gif', {
          thumbnail: true,
        }),
      ).rejects.toThrow('AGENT_NET_ENCRYPTED_MEDIA_REQUIRED');
      expect(legacyRoutedCalls).toEqual([]);

      // 2. Non-cancellable legacy thumbnail RPC stays coalesced when last viewer scrolls away and back
      const acAway = new AbortController();
      const firstView = controller.fetchRemoteMedia(
        'legacy-coalesce-peer',
        'cindy-media://blobs/slow.gif',
        { thumbnail: true, signal: acAway.signal },
      );
      await vi.waitFor(() => {
        expect(slowLegacyRpcCalls).toBe(1);
      });
      acAway.abort();
      await expect(firstView).rejects.toMatchObject({ name: 'AbortError' });

      const returnView = controller.fetchRemoteMedia(
        'legacy-coalesce-peer',
        'cindy-media://blobs/slow.gif',
        { thumbnail: true },
      );
      await Promise.resolve();
      await Promise.resolve();
      expect(slowLegacyRpcCalls).toBe(1);
      resolveSlowLegacyRpc({
        ossKey: 'legacy/coalesced.gif',
        mimeType: 'image/gif',
        size: 1024,
      });
      const coalescedRes = await returnView;
      expect(coalescedRes.url).toBe('https://oss.example/signed/coalesced.gif');
      expect(slowLegacyRpcCalls).toBe(1);

      // 3a. Thumbnail maxBytes checks opened preview size (4B WebP preview of 10MB PNG succeeds under 1MB cap)
      const previewRes = await controller.fetchRemoteMedia(
        'an-preview-budget-peer',
        'cindy-media://blobs/big-photo.png',
        { thumbnail: true, maxBytes: 1_000_000 },
      );
      expect(previewRes.mimeType).toBe('image/webp');
      expect(await createdBlobs[0]!.text()).toBe('WEBP');

      // 3b. Oversized non-thumbnailable GIF rejects on opened size BEFORE any stream-read and closes conn
      await expect(
        controller.fetchRemoteMedia('an-preview-budget-peer', 'cindy-media://blobs/big-anim.gif', {
          thumbnail: true,
          maxBytes: 1_000_000,
        }),
      ).rejects.toMatchObject({ code: 'MEDIA_EXCEEDS_MAX_BYTES', size: 10_000_000 });
      expect(streamReadTickets).not.toContain('t-oversize-gif');
      expect(closedConns).toContain('conn-r2-2');
    } finally {
      URL.createObjectURL = origCreateObjectURL;
      URL.revokeObjectURL = origRevokeObjectURL;
    }
  });

  // Basis: (1) Encrypted upload fallback must re-verify the live route both after a filePeer
  // failure and via `beforeDispatch` on upload-capable RPCs (blocking mid-queue session drops);
  // (2) mutable `xdt-file://` thumbnail RPC coalescing must key on `cacheVersion` so a new
  // revision never joins an older revision's in-flight RPC; (3) `FILE_PEER_BUSY` must retry
  // once after 400 ms and remain recoverable; and (4) abort racing with RPC fulfillment must
  // still DELETE a one-off encrypted media object when no waiter consumes it.
  // Coverage gap: prior tests did not exercise mid-transfer session drops, `beforeDispatch` on
  // upload RPCs, `cacheVersion` RPC coalescing isolation, `FILE_PEER_BUSY`, or same-turn
  // fulfill+abort cleanup.
  // Minimal failing input: each race/error simulated deterministically on BrowserNaraController.
  // Tier: unit
  it('rechecks live encrypted route at dispatch, isolates cacheVersion RPC coalescing, retries FILE_PEER_BUSY, and cleans up fulfill+abort races', async () => {
    const { controller } = makeControllerHarness();
    const legacyConn = { id: 'legacy-conn' };
    const primaryConn = { id: 'primary-conn' };
    let sessionAlive = true;
    const internal = controller.state as unknown as {
      officialFetch: ReturnType<typeof vi.fn>;
      agentNetApi: { request: ReturnType<typeof vi.fn> } | null;
      agentNetIdentity: { deviceId: string; transportKey: string } | null;
      agentNetSocket: { knowsPeer: (id: string) => boolean; supports: (id: string) => boolean } | null;
      sessionLinks: { ownsOutbound: (id: string) => boolean; available: (id: string) => boolean } | null;
      routedClient: {
        isLinkReady: (id: string) => boolean;
        needsLinkRecovery: (id: string) => boolean;
        getReliableSendQueueDepth: (id: string) => number;
        connectionFor: (id: string) => unknown;
        legacyConnection: () => unknown;
      };
    };
    const deleteCalls: string[] = [];
    internal.agentNetApi = {
      request: vi.fn(async (method: string, path: string) => {
        if (method === 'DELETE') deleteCalls.push(path);
        return {};
      }),
    };
    internal.agentNetIdentity = { deviceId: 'self-browser', transportKey: 'self-key' };
    internal.agentNetSocket = {
      knowsPeer: (id) =>
        id === 'an-drop-peer' || id === 'an-drop-dispatch-peer' || id === 'an-busy-peer',
      supports: (id) =>
        id === 'an-drop-peer' || id === 'an-drop-dispatch-peer'
          ? sessionAlive
          : id === 'an-busy-peer',
    };
    internal.sessionLinks = {
      ownsOutbound: (id) =>
        id === 'an-drop-peer' || id === 'an-drop-dispatch-peer'
          ? sessionAlive
          : id === 'an-busy-peer',
      available: (id) =>
        id === 'an-drop-peer' || id === 'an-drop-dispatch-peer'
          ? sessionAlive
          : id === 'an-busy-peer',
    };
    internal.routedClient = {
      isLinkReady: () => true,
      needsLinkRecovery: () => false,
      getReliableSendQueueDepth: () => 0,
      connectionFor: (id) => {
        if (id === 'an-drop-peer' || id === 'an-drop-dispatch-peer') {
          return sessionAlive ? primaryConn : legacyConn;
        }
        return primaryConn;
      },
      legacyConnection: () => legacyConn,
    };
    internal.officialFetch = vi.fn(async (_service: string, path: string, opts?: { body?: { key?: string } }) => {
      if (path === '/api/device-link/media/presign-get') {
        return { getUrl: `https://oss.example/signed/${opts?.body?.key ?? 'x'}` };
      }
      return {};
    });

    const createdBlobs: Blob[] = [];
    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn((blob: Blob) => {
      createdBlobs.push(blob);
      return `blob:round3-${createdBlobs.length}`;
    });
    URL.revokeObjectURL = vi.fn();

    try {
      const dropMediaCalls: Array<Record<string, unknown>> = [];
      let revCalls = 0;
      const revResolvers: Array<(v: Record<string, unknown>) => void> = [];
      let busyOpenAttempts = 0;
      let capturedBeforeDispatch: (() => void) | undefined;
      let resolveRaceUpload!: (v: Record<string, unknown>) => void;

      vi.spyOn(controller, 'invoke').mockImplementation(async (dev, channel, args, opts) => {
        if (channel === 'device-link:media:fetch') {
          const req = (args?.[0] ?? {}) as Record<string, unknown>;
          if (dev === 'an-drop-peer') {
            dropMediaCalls.push(req);
            if (req.prepareOnly === true) {
              return { ossKey: '', mimeType: 'image/gif', size: 2_000_000, transferRequired: true };
            }
            capturedBeforeDispatch = opts?.beforeDispatch;
            throw new Error('UPLOAD_RPC_MUST_NOT_BE_SENT_AFTER_SESSION_DROP');
          }
          if (dev === 'an-busy-peer') {
            if (req.prepareOnly === true) {
              return { ossKey: '', mimeType: 'image/gif', size: 2_000_000, transferRequired: true };
            }
            capturedBeforeDispatch = opts?.beforeDispatch;
            opts?.beforeDispatch?.();
            return { ossKey: 'legacy/not-expected', mimeType: 'image/gif', size: 2_000_000 };
          }
          if (dev === 'legacy-rev-peer') {
            revCalls += 1;
            return new Promise<Record<string, unknown>>((resolve) => {
              revResolvers.push(resolve);
            });
          }
          if (dev === 'legacy-race-peer') {
            return new Promise<Record<string, unknown>>((resolve) => {
              resolveRaceUpload = resolve;
            });
          }
        }
        if (channel === 'device-link:file-peer') {
          const req = (args?.[0] ?? {}) as Record<string, unknown>;
          if (req.action === 'caps') return { version: 1, streamTransport: true };
          if (dev === 'an-drop-peer' && req.action === 'stream-open') {
            // Simulate Agent-Net session dropping onto Device Link while transfer is starting
            sessionAlive = false;
            throw new Error('FILE_PEER_UNAVAILABLE');
          }
          if (dev === 'an-busy-peer') {
            if (req.action === 'stream-open') {
              busyOpenAttempts += 1;
              if (busyOpenAttempts === 1) {
                throw Object.assign(new Error('[FILE_PEER_BUSY] host slots full'), {
                  code: 'FILE_PEER_BUSY',
                });
              }
              return { connection: 'conn-busy-ok' };
            }
            if (req.action === 'open') {
              return { ticket: 't-busy', size: 4, mimeType: 'image/gif' };
            }
            if (req.action === 'stream-read') {
              return req.offset === 0 ? btoa('BUSY') : '';
            }
            if (req.action === 'close') return { ok: true };
          }
        }
        throw new Error(`Unexpected invoke: ${dev} ${channel} ${JSON.stringify(args)}`);
      });

      // 1a. Mid-transfer session drop re-checks live route and fails closed without sending upload RPC
      await expect(
        controller.fetchRemoteMedia('an-drop-peer', 'cindy-media://blobs/drop.gif', {
          thumbnail: true,
        }),
      ).rejects.toThrow('FILE_PEER_UNAVAILABLE');
      expect(dropMediaCalls).toEqual([
        { url: 'cindy-media://blobs/drop.gif', prepareOnly: true, thumbnail: true },
      ]);
      expect(capturedBeforeDispatch).toBeUndefined();

      // 1b. Upload-capable fallback passes `beforeDispatch` so a route flip during ensureLink/retry fails closed
      sessionAlive = true;
      let busyDropPhase = false;
      vi.mocked(controller.invoke).mockImplementationOnce(async () => ({
        ossKey: '',
        mimeType: 'image/gif',
        size: 2_000_000,
        transferRequired: true,
      }));
      vi.mocked(controller.invoke).mockImplementationOnce(async () => ({
        version: 1,
        streamTransport: false,
      }));
      vi.mocked(controller.invoke).mockImplementationOnce(async (_dev, _ch, _args, opts) => {
        busyDropPhase = true;
        capturedBeforeDispatch = opts?.beforeDispatch;
        // Simulate Agent-Net session dropping onto legacy Device Link while ensureLink runs
        sessionAlive = false;
        opts?.beforeDispatch?.();
        return { ossKey: 'legacy/must-not-reach', mimeType: 'image/gif', size: 2_000_000 };
      });
      await expect(
        controller.fetchRemoteMedia('an-drop-dispatch-peer', 'cindy-media://blobs/drop-at-dispatch.gif', {
          thumbnail: true,
        }),
      ).rejects.toThrow('AGENT_NET_ENCRYPTED_MEDIA_REQUIRED');
      expect(busyDropPhase).toBe(true);
      expect(capturedBeforeDispatch).toBeTypeOf('function');

      // 2. Mutable xdt-file:// thumbnails isolate coalescing by cacheVersion
      const rev1A = controller.fetchRemoteMedia(
        'legacy-rev-peer',
        'xdt-file://open?path=%2Fwork%2Fchart.png',
        { thumbnail: true, cacheVersion: 'rev-1' },
      );
      const rev2 = controller.fetchRemoteMedia(
        'legacy-rev-peer',
        'xdt-file://open?path=%2Fwork%2Fchart.png',
        { thumbnail: true, cacheVersion: 'rev-2' },
      );
      await vi.waitFor(() => {
        expect(revCalls).toBe(2);
      });
      revResolvers[0]!({ ossKey: 'rev-1.png', mimeType: 'image/png', size: 100 });
      revResolvers[1]!({ ossKey: 'rev-2.png', mimeType: 'image/png', size: 100 });
      const [resRev1, resRev2] = await Promise.all([rev1A, rev2]);
      expect(resRev1.url).toBe('https://oss.example/signed/rev-1.png');
      expect(resRev2.url).toBe('https://oss.example/signed/rev-2.png');

      // 3. FILE_PEER_BUSY retries once after 400 ms and succeeds without falling back to OSS
      vi.useFakeTimers();
      try {
        const busyPromise = controller.fetchRemoteMedia(
          'an-busy-peer',
          'cindy-media://blobs/busy.gif',
          { thumbnail: true },
        );
        await vi.advanceTimersByTimeAsync(450);
        const busyRes = await busyPromise;
        expect(busyOpenAttempts).toBe(2);
        expect(await createdBlobs[0]!.text()).toBe('BUSY');
        expect(busyRes.mimeType).toBe('image/gif');
      } finally {
        vi.useRealTimers();
      }

      // 4. Same-turn fulfill + abort race still DELETEs one-off encrypted an-media object once
      const raceAc = new AbortController();
      const racePromise = controller.fetchRemoteMedia(
        'legacy-race-peer',
        'xdt-file://open?path=%2Fwork%2Frace.html',
        { thumbnail: false, signal: raceAc.signal },
      );
      await vi.waitFor(() => {
        expect(resolveRaceUpload).toBeTypeOf('function');
      });
      const fakeHeader = 'a'.repeat(64);
      const oneOffKey = `agent-net-v3/00000000-0000-4000-8000-000000000001/net-1/-/00000000-0000-4000-8000-000000000088/${fakeHeader}/text%2Fhtml`;
      // Fulfill and immediately abort in the same synchronous turn before microtasks run
      resolveRaceUpload({ ossKey: oneOffKey, mimeType: 'text/html', size: 12 });
      raceAc.abort();
      await expect(racePromise).rejects.toMatchObject({ name: 'AbortError' });
      await vi.waitFor(() => {
        expect(deleteCalls).toEqual(['/media/00000000-0000-4000-8000-000000000088']);
      });
    } finally {
      URL.createObjectURL = origCreateObjectURL;
      URL.revokeObjectURL = origRevokeObjectURL;
    }
  });

  // Basis: (1) Initial thumbnail `prepareOnly` RPC must enforce the encrypted-route guard via
  // `beforeDispatch` (even when the link was not ready before `ensureLink`); (2) concurrent and
  // cached thumbnail callers with different `maxBytes` caps must enforce each caller's cap
  // independently without poisoning or bypassing limits; and (3) revocable `blob:` thumbnails must
  // stay pinned in `remoteMediaCache` across cache eviction until every viewer calls `revoke()`.
  // Coverage gap: prior tests released the cache lease before returning to callers, shared one
  // cache key across different `maxBytes` limits, and did not test `beforeDispatch` on the initial
  // `prepareOnly` RPC when a legacy link activates during `ensureLink`.
  // Minimal failing input: each scenario exercised deterministically on BrowserNaraController.
  // Tier: unit
  it('guards initial thumbnail RPC via beforeDispatch, isolates per-caller maxBytes, and leases streamed thumbnail blob URLs across cache eviction', async () => {
    const { controller } = makeControllerHarness();
    const legacyConn = { id: 'legacy-conn' };
    const primaryConn = { id: 'primary-conn' };
    let legacyLinkReady = false;
    let routeOnLegacy = false;
    const internal = controller.state as unknown as {
      officialFetch: ReturnType<typeof vi.fn>;
      agentNetSocket: { knowsPeer: (id: string) => boolean; supports: (id: string) => boolean } | null;
      sessionLinks: { ownsOutbound: (id: string) => boolean; available: (id: string) => boolean } | null;
      routedClient: {
        isLinkReady: (id: string) => boolean;
        needsLinkRecovery: (id: string) => boolean;
        getReliableSendQueueDepth: (id: string) => number;
        connectionFor: (id: string) => unknown;
        legacyConnection: () => unknown;
      };
    };
    internal.agentNetSocket = {
      knowsPeer: (id) => id === 'an-init-legacy-peer' || id === 'an-lease-peer',
      supports: (id) => (id === 'an-init-legacy-peer' ? !routeOnLegacy : id === 'an-lease-peer'),
    };
    internal.sessionLinks = {
      ownsOutbound: (id) => id === 'an-lease-peer',
      available: (id) => id === 'an-lease-peer',
    };
    internal.routedClient = {
      isLinkReady: (id) => (id === 'an-init-legacy-peer' ? legacyLinkReady : true),
      needsLinkRecovery: () => false,
      getReliableSendQueueDepth: () => 0,
      connectionFor: (id) => (id === 'an-init-legacy-peer' && routeOnLegacy ? legacyConn : primaryConn),
      legacyConnection: () => legacyConn,
    };
    internal.officialFetch = vi.fn();

    const createdUrls: string[] = [];
    const revokedUrls: string[] = [];
    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn(() => {
      const u = `blob:lease-${createdUrls.length + 1}`;
      createdUrls.push(u);
      return u;
    });
    URL.revokeObjectURL = vi.fn((u: string) => {
      revokedUrls.push(u);
    });

    try {
      let connSeq = 0;
      let leasePrepareCalls = 0;
      vi.spyOn(controller, 'invoke').mockImplementation(async (dev, channel, args, opts) => {
        if (dev === 'an-init-legacy-peer' && channel === 'device-link:media:fetch') {
          // Simulate ensureLink falling onto an unauthenticated legacy Device Link before dispatch
          routeOnLegacy = true;
          legacyLinkReady = true;
          opts?.beforeDispatch?.();
          return { ossKey: '', mimeType: 'image/gif', size: 4, inlineBase64: btoa('LEAK') };
        }
        if (dev === 'an-lease-peer' && channel === 'device-link:media:fetch') {
          leasePrepareCalls += 1;
          return { ossKey: '', mimeType: 'image/gif', size: 4_000, transferRequired: true };
        }
        if (dev === 'an-lease-peer' && channel === 'device-link:file-peer') {
          const req = (args?.[0] ?? {}) as Record<string, unknown>;
          if (req.action === 'caps') return { version: 1, streamTransport: true };
          if (req.action === 'stream-open') return { connection: `conn-l-${++connSeq}` };
          if (req.action === 'open') {
            return { ticket: 't-lease', size: 4_000, mimeType: 'image/gif' };
          }
          if (req.action === 'stream-read') {
            return req.offset === 0 ? btoa('A'.repeat(4_000)) : '';
          }
          if (req.action === 'close') return { ok: true };
        }
        throw new Error(`Unexpected invoke: ${dev} ${channel} ${JSON.stringify(args)}`);
      });

      // 1. Initial prepareOnly RPC enforces beforeDispatch after ensureLink falls onto legacy route
      await expect(
        controller.fetchRemoteMedia('an-init-legacy-peer', 'cindy-media://blobs/tiny.gif', {
          thumbnail: true,
        }),
      ).rejects.toThrow('AGENT_NET_ENCRYPTED_MEDIA_REQUIRED');

      // 2. Concurrent bounded (1 KiB) and unrestricted viewers on 4 KiB GIF enforce limits independently
      //    (bounded fails with MEDIA_EXCEEDS_MAX_BYTES without failing the unrestricted viewer)
      const boundedPromise = controller.fetchRemoteMedia(
        'an-lease-peer',
        'cindy-media://blobs/2mb.gif',
        { thumbnail: true, maxBytes: 1_000 },
      );
      const unrestrictedPromise = controller.fetchRemoteMedia(
        'an-lease-peer',
        'cindy-media://blobs/2mb.gif',
        { thumbnail: true },
      );
      const [boundedSettled, unrestrictedRes] = await Promise.all([
        boundedPromise.catch((e) => e),
        unrestrictedPromise,
      ]);
      expect(boundedSettled).toMatchObject({ code: 'MEDIA_EXCEEDS_MAX_BYTES', size: 4_000 });
      expect(unrestrictedRes.url).toBe('blob:lease-1');
      expect(unrestrictedRes.revoke).toBeTypeOf('function');

      // 2b. Later bounded caller hitting cache still rejects on size > maxBytes
      await expect(
        controller.fetchRemoteMedia('an-lease-peer', 'cindy-media://blobs/2mb.gif', {
          thumbnail: true,
          maxBytes: 1_000,
        }),
      ).rejects.toMatchObject({ code: 'MEDIA_EXCEEDS_MAX_BYTES', size: 4_000 });

      // 2c. Later viewer within budget gets cache hit (0 new RPCs) with its own lease
      const callsBeforeCacheHit = leasePrepareCalls;
      const cacheHitRes = await controller.fetchRemoteMedia(
        'an-lease-peer',
        'cindy-media://blobs/2mb.gif',
        { thumbnail: true, maxBytes: 5_000 },
      );
      expect(leasePrepareCalls).toBe(callsBeforeCacheHit);
      expect(cacheHitRes.url).toBe('blob:lease-1');
      expect(cacheHitRes.revoke).toBeTypeOf('function');

      // 3. Evicting the entry from remoteMediaCache does NOT revoke the blob URL while viewers hold leases
      remoteMediaCache.delete(buildRemoteThumbCacheKey('an-lease-peer', 'cindy-media://blobs/2mb.gif'));
      expect(revokedUrls).toEqual([]);
      unrestrictedRes.revoke?.();
      expect(revokedUrls).toEqual([]);
      cacheHitRes.revoke?.();
      expect(revokedUrls).toEqual(['blob:lease-1']);

      // 4. Understated inline prepared.size caches the validated decoded size so subsequent bounded cache hits reject
      vi.mocked(controller.invoke).mockResolvedValueOnce({
        ossKey: '',
        mimeType: 'image/webp',
        size: 10,
        inlineBase64: btoa('B'.repeat(1_200)),
      });
      const inlineThumb = await controller.fetchRemoteMedia(
        'an-lease-peer',
        'cindy-media://blobs/understated.png',
        { thumbnail: true },
      );
      expect(inlineThumb.size).toBe(1_200);
      await expect(
        controller.fetchRemoteMedia('an-lease-peer', 'cindy-media://blobs/understated.png', {
          thumbnail: true,
          maxBytes: 1_000,
        }),
      ).rejects.toMatchObject({ code: 'MEDIA_EXCEEDS_MAX_BYTES', size: 1_200 });

      // 5. Transient Agent-Net init failure putting primary on legacy relay (primaryEncrypted=false,
      //    agentNetSocket=null, legacyConnection=null) still blocks directory-known peers before dispatch
      const { controller: fallbackCtrl } = makeControllerHarness();
      const fbInternal = fallbackCtrl.state as unknown as {
        primaryEncrypted: boolean;
        agentNetSocket: null;
        knownAgentNetPeerIds: Set<string>;
        routedClient: {
          isLinkReady: () => boolean;
          connectionFor: () => unknown;
          legacyConnection: () => null;
        };
      };
      fbInternal.primaryEncrypted = false;
      fbInternal.agentNetSocket = null;
      fbInternal.knownAgentNetPeerIds.add('an-dir-peer');
      let fbLinkReady = false;
      fbInternal.routedClient = {
        isLinkReady: () => fbLinkReady,
        connectionFor: () => ({ id: 'unencrypted-primary' }),
        legacyConnection: () => null,
      };
      const fbInvokeSpy = vi.spyOn(fallbackCtrl, 'invoke').mockImplementation(async (_d, _c, _a, opts) => {
        expect(opts?.preSend).toBeTypeOf('function');
        opts?.preSend?.();
        opts?.beforeDispatch?.();
        return { ossKey: '', mimeType: 'image/gif', size: 4, inlineBase64: btoa('LEAK') };
      });
      // When link not yet ready, preSend/beforeDispatch blocks before wire write
      await expect(
        fallbackCtrl.fetchRemoteMedia('an-dir-peer', 'cindy-media://blobs/secret-tiny.gif', {
          thumbnail: true,
        }),
      ).rejects.toThrow('AGENT_NET_ENCRYPTED_MEDIA_REQUIRED');
      // When link is already active on unencrypted primary, invoke() still runs so any in-progress
      // link handshake/probe can finish first, then preSend/beforeDispatch rejects before wire write.
      fbInvokeSpy.mockClear();
      fbLinkReady = true;
      await expect(
        fallbackCtrl.fetchRemoteMedia('an-dir-peer', 'cindy-media://blobs/secret-tiny.gif', {
          thumbnail: true,
        }),
      ).rejects.toThrow('AGENT_NET_ENCRYPTED_MEDIA_REQUIRED');
      expect(fbInvokeSpy).toHaveBeenCalledTimes(1);

      // If an in-progress handshake promotes the peer onto an encrypted Agent-Net session before
      // dispatch (even though `isLinkReady` was already true), fetchRemoteMedia succeeds instead of
      // rejecting prematurely before `ensureLink`.
      let promoteToEncryptedSession = false;
      (fbInternal as unknown as {
        sessionLinks: { ownsOutbound: () => boolean; available: () => boolean };
      }).sessionLinks = {
        ownsOutbound: () => promoteToEncryptedSession,
        available: () => promoteToEncryptedSession,
      };
      fbInvokeSpy.mockImplementationOnce(async (_d, _c, _a, opts) => {
        promoteToEncryptedSession = true;
        opts?.preSend?.();
        opts?.beforeDispatch?.();
        return { ossKey: '', mimeType: 'image/webp', size: 4, inlineBase64: btoa('SAFE') };
      });
      const promotedThumb = await fallbackCtrl.fetchRemoteMedia(
        'an-dir-peer',
        'cindy-media://blobs/promoted-safe.gif',
        { thumbnail: true },
      );
      expect(promotedThumb.url).toBe(`data:image/webp;base64,${btoa('SAFE')}`);

      // 6. Oversized original (>128 MiB) on an Agent-Net peer lacking streamTransport rejects BEFORE upload fallback
      const { controller: hugeCtrl } = makeControllerHarness();
      const hugeInternal = hugeCtrl.state as unknown as {
        primaryEncrypted: boolean;
        agentNetApi: { request: ReturnType<typeof vi.fn> };
        agentNetIdentity: { deviceId: string; transportKey: string };
        agentNetSocket: { knowsPeer: (id: string) => boolean; supports: (id: string) => boolean };
        sessionLinks: { ownsOutbound: (id: string) => boolean; available: (id: string) => boolean };
        routedClient: {
          isLinkReady: () => boolean;
          connectionFor: () => unknown;
          legacyConnection: () => null;
        };
      };
      hugeInternal.primaryEncrypted = true;
      hugeInternal.agentNetApi = { request: vi.fn(async () => ({})) };
      hugeInternal.agentNetIdentity = { deviceId: 'self-b', transportKey: 'k' };
      hugeInternal.agentNetSocket = { knowsPeer: () => true, supports: () => true };
      hugeInternal.sessionLinks = { ownsOutbound: () => true, available: () => true };
      hugeInternal.routedClient = {
        isLinkReady: () => true,
        connectionFor: () => ({ id: 'enc-primary' }),
        legacyConnection: () => null,
      };
      const hugeMediaCalls: Array<Record<string, unknown>> = [];
      vi.spyOn(hugeCtrl, 'invoke').mockImplementation(async (_d, ch, args) => {
        if (ch === 'device-link:media:fetch') {
          const req = (args?.[0] ?? {}) as Record<string, unknown>;
          hugeMediaCalls.push(req);
          if (req.prepareOnly === true) {
            return {
              ossKey: '',
              mimeType: 'image/gif',
              size: 140 * 1024 * 1024,
              transferRequired: true,
            };
          }
          throw new Error('OVERSIZED_UPLOAD_MUST_NOT_BE_REQUESTED');
        }
        if (ch === 'device-link:file-peer') return { version: 1, streamTransport: false };
        throw new Error(`Unexpected invoke: ${ch}`);
      });
      await expect(
        hugeCtrl.fetchRemoteMedia('an-huge-peer', 'cindy-media://blobs/140mb.gif', {
          thumbnail: true,
        }),
      ).rejects.toThrow('MEDIA_TOO_LARGE_FOR_BROWSER');
      expect(hugeMediaCalls).toEqual([
        { url: 'cindy-media://blobs/140mb.gif', prepareOnly: true, thumbnail: true },
      ]);

      // 7. Retiring an abandoned encrypted upload RPC before deleting its one-off key prevents a
      // returning viewer in the settlement microtask window from joining the deleting ossKey.
      remoteMediaCache.clear();
      const { controller: raceCtrl } = makeControllerHarness();
      const raceInternal = raceCtrl.state as unknown as {
        primaryEncrypted: boolean;
        agentNetApi: { request: ReturnType<typeof vi.fn> };
        agentNetIdentity: { deviceId: string; transportKey: string };
        agentNetSocket: { knowsPeer: (id: string) => boolean; supports: (id: string) => boolean };
        sessionLinks: { ownsOutbound: (id: string) => boolean; available: (id: string) => boolean };
        routedClient: {
          isLinkReady: () => boolean;
          connectionFor: () => unknown;
          legacyConnection: () => null;
        };
      };
      const deletedMediaIds: string[] = [];
      raceInternal.primaryEncrypted = true;
      raceInternal.agentNetApi = {
        request: vi.fn(async (method: string, path: string) => {
          if (method === 'DELETE' && path.startsWith('/media/')) {
            deletedMediaIds.push(decodeURIComponent(path.slice('/media/'.length)));
          }
          return { deleted: true };
        }),
      };
      raceInternal.agentNetIdentity = { deviceId: 'self-race', transportKey: 'k' };
      raceInternal.agentNetSocket = { knowsPeer: () => true, supports: () => true };
      raceInternal.sessionLinks = { ownsOutbound: () => true, available: () => true };
      raceInternal.routedClient = {
        isLinkReady: () => true,
        connectionFor: () => ({ id: 'enc-race' }),
        legacyConnection: () => null,
      };
      const oneOffHex = 'a'.repeat(64);
      const deletingObjId = '00000000-0000-4000-8000-000000000077';
      const deletingKey = `agent-net-v3/00000000-0000-4000-8000-000000000001/net-1/-/${deletingObjId}/${oneOffHex}/image%2Fgif`;
      let uploadCount = 0;
      let resolveFirstUpload!: (v: Record<string, unknown>) => void;
      vi.spyOn(raceCtrl, 'invoke').mockImplementation(async (_d, ch, args) => {
        if (ch === 'device-link:file-peer') return { version: 1, streamTransport: false };
        if (ch === 'device-link:media:fetch') {
          const req = (args?.[0] ?? {}) as Record<string, unknown>;
          if (req.prepareOnly === true) {
            return { ossKey: '', mimeType: 'image/gif', size: 2048, transferRequired: true };
          }
          uploadCount += 1;
          if (uploadCount === 1) {
            return new Promise((r) => {
              resolveFirstUpload = r;
            });
          }
          return {
            ossKey: '',
            mimeType: 'image/gif',
            size: 3,
            inlineBase64: btoa('GIF'),
          };
        }
        throw new Error(`Unexpected invoke: ${ch}`);
      });

      const abandonCtrl = new AbortController();
      const abandonedFetch = raceCtrl.fetchRemoteMedia('an-retire-peer', 'xdt-file:///tmp/retire.gif', {
        thumbnail: true,
        signal: abandonCtrl.signal,
      });
      await new Promise((r) => setTimeout(r, 0));
      expect(uploadCount).toBe(1);
      abandonCtrl.abort(new DOMException('Scrolled away', 'AbortError'));
      await expect(abandonedFetch).rejects.toThrow();

      // Resolve the abandoned upload and immediately re-request in the next microtask (where a
      // deferred `.finally()` would still have left the deleting flight in the map).
      resolveFirstUpload({ ossKey: deletingKey, mimeType: 'image/gif', size: 2048 });
      const returningFetch = Promise.resolve().then(() =>
        raceCtrl.fetchRemoteMedia('an-retire-peer', 'xdt-file:///tmp/retire.gif', {
          thumbnail: true,
        }),
      );
      const returningRes = await returningFetch;
      expect(deletedMediaIds).toEqual([deletingObjId]);
      expect(uploadCount).toBe(2);
      expect(returningRes.url).toBe(`data:image/gif;base64,${btoa('GIF')}`);

      // 8. Abandoned thumbnail RPCs cancel before their first wire write (while already-written
      // RPCs stay coalesced), and carrier-bound preSend rejects a legacy-queued invoke even if
      // `routedClient.connectionFor(deviceId)` later switches to the encrypted primary.
      remoteMediaCache.clear();
      const { controller: preWriteCtrl } = makeControllerHarness();
      const preWriteInternal = preWriteCtrl.state as unknown as {
        primaryEncrypted: boolean;
        agentNetSocket: { knowsPeer: (id: string) => boolean; supports: (id: string) => boolean };
        routedClient: {
          isLinkReady: () => boolean;
          connectionFor: () => unknown;
          legacyConnection: () => null;
        };
      };
      preWriteInternal.primaryEncrypted = true;
      preWriteInternal.agentNetSocket = { knowsPeer: () => true, supports: () => true };
      preWriteInternal.routedClient = {
        isLinkReady: () => true,
        connectionFor: () => ({ id: 'enc-primary' }),
        legacyConnection: () => null,
      };
      let capturedPreSend: (() => void) | undefined;
      let capturedOnWritten: (() => void) | undefined;
      let resolvePreWriteRpc!: (v: Record<string, unknown>) => void;
      let preWriteInvokeCount = 0;
      vi.spyOn(preWriteCtrl, 'invoke').mockImplementation(async (_d, ch, _a, opts) => {
        if (ch !== 'device-link:media:fetch') throw new Error(`Unexpected: ${ch}`);
        preWriteInvokeCount += 1;
        capturedPreSend = opts?.preSend;
        capturedOnWritten = opts?.onRequestWritten;
        if (preWriteInvokeCount === 1) {
          return new Promise((r, reject) => {
            resolvePreWriteRpc = (v) => {
              try {
                opts?.preSend?.();
                r(v);
              } catch (err) {
                reject(err);
              }
            };
          });
        }
        opts?.onRequestWritten?.();
        return { ossKey: '', mimeType: 'image/webp', size: 4, inlineBase64: btoa('WEBP') };
      });

      const cancelBeforeWrite = new AbortController();
      const pendingPreWrite = preWriteCtrl.fetchRemoteMedia(
        'an-prewrite-peer',
        'cindy-media://blobs/prewrite.gif',
        { thumbnail: true, signal: cancelBeforeWrite.signal },
      );
      await new Promise((r) => setTimeout(r, 0));
      cancelBeforeWrite.abort(new DOMException('Left before write', 'AbortError'));
      await expect(pendingPreWrite).rejects.toThrow();
      // Firing preSend after the last waiter left (and before onRequestWritten) must abort!
      expect(() => capturedPreSend?.()).toThrow(/Aborted/);
      resolvePreWriteRpc({ ossKey: '', mimeType: 'image/webp', size: 4, inlineBase64: btoa('LATE') });
      await new Promise((r) => setTimeout(r, 0));
      // Subsequent viewer starts cleanly instead of joining the aborted unwritten flight
      const freshAfterAbort = await preWriteCtrl.fetchRemoteMedia(
        'an-prewrite-peer',
        'cindy-media://blobs/prewrite.gif',
        { thumbnail: true },
      );
      expect(preWriteInvokeCount).toBe(2);
      expect(capturedOnWritten).toBeTypeOf('function');
      expect(freshAfterAbort.url).toBe(`data:image/webp;base64,${btoa('WEBP')}`);

      // 8a. Aborting synchronously on an already-open link decrements `waiters` immediately in the
      // abort listener so `ensureLink()`'s continuation sees `waiters === 0` before dispatching.
      remoteMediaCache.clear();
      const { controller: syncAbortCtrl } = makeControllerHarness();
      const syncAbortInternal = syncAbortCtrl.state as unknown as {
        primaryEncrypted: boolean;
        agentNetSocket: { knowsPeer: (id: string) => boolean; supports: (id: string) => boolean };
        routedClient: {
          isLinkReady: () => boolean;
          connectionFor: () => unknown;
          legacyConnection: () => null;
        };
        ensureLink: ReturnType<typeof vi.fn>;
        client: { invoke: ReturnType<typeof vi.fn> };
      };
      syncAbortInternal.primaryEncrypted = true;
      syncAbortInternal.agentNetSocket = { knowsPeer: () => true, supports: () => true };
      syncAbortInternal.routedClient = {
        isLinkReady: () => true,
        connectionFor: () => ({ id: 'enc-primary' }),
        legacyConnection: () => null,
      };
      syncAbortInternal.ensureLink = vi.fn(() => Promise.resolve({ capabilities: [] }));
      const syncClientInvoke = vi.fn(async () => ({
        ok: true,
        result: { ossKey: '', mimeType: 'image/webp', size: 4, inlineBase64: btoa('LATE') },
      }));
      syncAbortInternal.client = { invoke: syncClientInvoke };
      const syncAbortAc = new AbortController();
      const syncAbortPromise = syncAbortCtrl.fetchRemoteMedia(
        'an-sync-abort-peer',
        'cindy-media://blobs/sync-abort.gif',
        { thumbnail: true, signal: syncAbortAc.signal },
      );
      // Abort synchronously BEFORE ensureLink()'s resolved microtask continuation runs!
      syncAbortAc.abort(new DOMException('Left immediately', 'AbortError'));
      await expect(syncAbortPromise).rejects.toMatchObject({ name: 'AbortError' });
      await new Promise((r) => setTimeout(r, 0));
      expect(syncAbortInternal.ensureLink).toHaveBeenCalledTimes(1);
      expect(syncClientInvoke).not.toHaveBeenCalled();
    } finally {
      URL.createObjectURL = origCreateObjectURL;
      URL.revokeObjectURL = origRevokeObjectURL;
    }
  });

  // Basis: FILE_PEER_CHANNEL stream transfers must follow protocol-compatibility and queue invariants:
  // (1) never stream blocks when outbound traffic is still on Device Link, (2) close host slots when a
  // cancelled stream-open replies late, (3) keep the per-device queue serialized when a queued waiter
  // cancels, (4) refuse unbounded auto-previews on older hosts without file-peer caps, (5) retry stale
  // 404 legacy OSS keys with skipCache: true, and (6) keep >128 MiB presigned OSS downloads working.
  // Coverage gap: prior tests did not exercise Device-Link route gating, late stream-open cancellation,
  // waiter-cancel queue retention, bounded preflight refusal, legacy 404 retry, or >128 MiB OSS downloads.
  // Minimal failing input: each scenario simulated with controlled invoke/route mocks on BrowserNaraController.
  // Tier: unit
  it('enforces session-only streaming, late open cleanup, queue serialization, bounded preflight, 404 retry, and >128MiB OSS downloads', async () => {
    const { controller } = makeControllerHarness();
    const internal = controller.state as unknown as {
      officialFetch: ReturnType<typeof vi.fn>;
      agentNetSocket: { knowsPeer: (id: string) => boolean; supports: (id: string) => boolean } | null;
      routedClient: {
        isLinkReady: (id: string) => boolean;
        needsLinkRecovery: (id: string) => boolean;
        getReliableSendQueueDepth: (id: string) => number;
      };
      sessionLinks: {
        ownsOutbound: (id: string) => boolean;
        available: (id: string) => boolean;
      };
    };

    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;
    let blobSeq = 0;
    URL.createObjectURL = vi.fn(() => `blob:guard-${++blobSeq}`);
    URL.revokeObjectURL = vi.fn();

    try {
      // (1) Known Agent-Net peer still routed on Device Link must NOT stream over FILE_PEER_CHANNEL
      internal.agentNetSocket = {
        knowsPeer: (id) => id === 'dl-routed-an-peer' || id === 'an-queue-peer',
        supports: (id) => id === 'dl-routed-an-peer' || id === 'an-queue-peer',
      };
      internal.routedClient = {
        isLinkReady: (id) => id === 'dl-routed-an-peer',
        needsLinkRecovery: () => false,
        getReliableSendQueueDepth: () => 0,
      };
      internal.sessionLinks = {
        ownsOutbound: (id) => id === 'an-queue-peer',
        available: (id) => id === 'dl-routed-an-peer' || id === 'an-queue-peer',
      };
      internal.officialFetch = vi.fn(async () => ({ getUrl: 'https://oss.example/signed/ok' }));

      const invokeSpy = vi.spyOn(controller, 'invoke').mockImplementation(async (dev, channel, args) => {
        if (dev === 'dl-routed-an-peer' && channel === 'device-link:media:fetch') {
          const req = (args?.[0] ?? {}) as { prepareOnly?: boolean };
          if (req.prepareOnly) return { ossKey: '', mimeType: 'video/mp4', size: 2048, transferRequired: true };
          return { ossKey: 'cindy/device-link/user/plain.mp4', mimeType: 'video/mp4', size: 2048 };
        }
        if (dev === 'dl-routed-an-peer' && channel === 'device-link:file-peer') {
          throw new Error('FILE_PEER_MUST_NOT_RUN_OVER_DEVICE_LINK');
        }
        throw new Error(`Unexpected invoke: ${dev} ${channel}`);
      });

      await expect(
        controller.fetchRemoteMedia('dl-routed-an-peer', 'cindy-media://blobs/v.mp4', { thumbnail: false }),
      ).rejects.toThrow('AGENT_NET_ENCRYPTED_MEDIA_REQUIRED');
      expect(
        invokeSpy.mock.calls.some(([dev, ch]) => dev === 'dl-routed-an-peer' && ch === 'device-link:file-peer'),
      ).toBe(false);

      // (2) Late stream-open reply after abort still sends close on host
      let resolveLateOpen!: (v: { connection: string }) => void;
      const closedConns: string[] = [];
      invokeSpy.mockImplementation(async (_dev, channel, args) => {
        if (channel === 'device-link:media:fetch') {
          return { ossKey: '', mimeType: 'video/mp4', size: 6, transferRequired: true };
        }
        if (channel === 'device-link:file-peer') {
          const req = (args?.[0] ?? {}) as { action?: string; connection?: string };
          if (req.action === 'caps') return { version: 1, streamTransport: true };
          if (req.action === 'stream-open') {
            return new Promise((resolve) => {
              resolveLateOpen = resolve;
            });
          }
          if (req.action === 'close' && req.connection) {
            closedConns.push(req.connection);
            return { ok: true };
          }
        }
        throw new Error(`Unexpected invoke: ${channel}`);
      });

      const lateAbort = new AbortController();
      const latePromise = controller.fetchRemoteMedia('an-queue-peer', 'cindy-media://blobs/late.mp4', {
        thumbnail: false,
        signal: lateAbort.signal,
      });
      // Wait for stream-open to be invoked
      await new Promise((r) => setTimeout(r, 0));
      lateAbort.abort(new DOMException('Cancelled', 'AbortError'));
      await expect(latePromise).rejects.toThrow();
      resolveLateOpen({ connection: 'conn-late-1' });
      await new Promise((r) => setTimeout(r, 0));
      expect(closedConns).toContain('conn-late-1');

      // (3) Cancelling queued waiter B while transfer A is active does NOT let C overlap A
      let releaseReadA!: (v: string) => void;
      let activeOpens = 0;
      let maxConcurrentOpens = 0;
      let openSeq = 0;
      invokeSpy.mockImplementation(async (_dev, channel, args) => {
        if (channel === 'device-link:media:fetch') {
          return { ossKey: '', mimeType: 'video/mp4', size: 4, transferRequired: true };
        }
        if (channel === 'device-link:file-peer') {
          const req = (args?.[0] ?? {}) as { action?: string; connection?: string; offset?: number };
          if (req.action === 'caps') return { version: 1, streamTransport: true };
          if (req.action === 'stream-open') {
            activeOpens += 1;
            maxConcurrentOpens = Math.max(maxConcurrentOpens, activeOpens);
            return { connection: `conn-q-${++openSeq}` };
          }
          if (req.action === 'open') return { ticket: req.connection, size: 4, mimeType: 'video/mp4' };
          if (req.action === 'stream-read') {
            if (req.offset === 4) return '';
            if (req.connection === 'conn-q-1') {
              return new Promise((resolve) => {
                releaseReadA = resolve;
              });
            }
            return btoa('CCCC');
          }
          if (req.action === 'close') {
            activeOpens -= 1;
            return { ok: true };
          }
        }
        throw new Error(`Unexpected invoke: ${channel}`);
      });

      const transferA = controller.fetchRemoteMedia('an-queue-peer', 'cindy-media://blobs/a.mp4', {
        thumbnail: false,
      });
      await new Promise((r) => setTimeout(r, 0));
      const abortB = new AbortController();
      const transferB = controller.fetchRemoteMedia('an-queue-peer', 'cindy-media://blobs/b.mp4', {
        thumbnail: false,
        signal: abortB.signal,
      });
      await new Promise((r) => setTimeout(r, 0));
      abortB.abort();
      await expect(transferB).rejects.toThrow();

      const transferC = controller.fetchRemoteMedia('an-queue-peer', 'cindy-media://blobs/c.mp4', {
        thumbnail: false,
      });
      await new Promise((r) => setTimeout(r, 0));
      // C must still be waiting behind A (never overlapping)
      expect(maxConcurrentOpens).toBe(1);
      releaseReadA(btoa('AAAA'));
      await Promise.all([transferA, transferC]);
      expect(maxConcurrentOpens).toBe(1);

      // (4) requireBoundedPreflight refuses ancient hosts without file-peer caps BEFORE prepareOnly
      invokeSpy.mockImplementation(async (_dev, channel, args) => {
        if (channel === 'device-link:file-peer') {
          throw Object.assign(new Error('CHANNEL_NOT_ALLOWED'), { code: 'CHANNEL_NOT_ALLOWED' });
        }
        throw new Error(`Unexpected invoke on ancient host: ${channel} ${JSON.stringify(args)}`);
      });
      await expect(
        controller.fetchRemoteMedia('ancient-peer', 'cindy-media://blobs/big.mp4', {
          thumbnail: false,
          maxBytes: 24 * 1024 * 1024,
          requireBoundedPreflight: true,
        }),
      ).rejects.toMatchObject({ code: 'MEDIA_PREFLIGHT_UNSUPPORTED' });

      // (5) Legacy host ignoring prepareOnly + returning stale cached ossKey (404) retries with skipCache: true
      internal.agentNetSocket = null;
      let presignAttempts = 0;
      internal.officialFetch = vi.fn(async () => {
        presignAttempts += 1;
        if (presignAttempts === 1) {
          throw Object.assign(new Error('Not Found'), { status: 404 });
        }
        return { getUrl: 'https://oss.example/signed/fresh.mp4' };
      });
      const legacyInvokeArgs: unknown[] = [];
      invokeSpy.mockImplementation(async (_dev, channel, args) => {
        if (channel === 'device-link:media:fetch') {
          legacyInvokeArgs.push(args?.[0]);
          const req = (args?.[0] ?? {}) as { skipCache?: boolean };
          return {
            ossKey: req.skipCache ? 'legacy/fresh.mp4' : 'legacy/stale.mp4',
            mimeType: 'video/mp4',
            size: 1024,
          };
        }
        throw new Error(`Unexpected invoke: ${channel}`);
      });
      const recovered = await controller.fetchRemoteMedia('legacy-peer', 'cindy-media://blobs/stale.mp4', {
        thumbnail: false,
      });
      expect(recovered.url).toBe('https://oss.example/signed/fresh.mp4');
      expect(legacyInvokeArgs).toEqual([
        { url: 'cindy-media://blobs/stale.mp4', prepareOnly: true },
        { url: 'cindy-media://blobs/stale.mp4', skipCache: true, prepareOnly: false },
      ]);

      // (6) Non-Agent-Net presigned OSS download above 128 MiB succeeds when maxBytes is unset
      internal.officialFetch = vi.fn(async () => ({ getUrl: 'https://oss.example/signed/huge-200mb.mp4' }));
      invokeSpy.mockImplementation(async (_dev, channel, args) => {
        if (channel === 'device-link:media:fetch') {
          const req = (args?.[0] ?? {}) as { prepareOnly?: boolean };
          if (req.prepareOnly) {
            return { ossKey: '', mimeType: 'video/mp4', size: 200 * 1024 * 1024, transferRequired: true };
          }
          return { ossKey: 'legacy/huge-200mb.mp4', mimeType: 'video/mp4', size: 200 * 1024 * 1024 };
        }
        throw new Error(`Unexpected invoke: ${channel}`);
      });
      const hugeRes = await controller.fetchRemoteMedia('legacy-peer', 'cindy-media://blobs/huge-200mb.mp4', {
        thumbnail: false,
      });
      expect(hugeRes.url).toBe('https://oss.example/signed/huge-200mb.mp4');
      expect(hugeRes.size).toBe(200 * 1024 * 1024);

      // (7) Concurrent caps probes share one RPC and transient errors are NOT misclassified as unsupported
      let capsCalls = 0;
      let resolveSharedCaps!: (v: { version: number; streamTransport: boolean }) => void;
      invokeSpy.mockImplementation(async (dev, channel, args) => {
        if (dev === 'shared-caps-peer' && channel === 'device-link:file-peer') {
          capsCalls += 1;
          return new Promise((resolve) => {
            resolveSharedCaps = resolve;
          });
        }
        if (dev === 'shared-caps-peer' && channel === 'device-link:media:fetch') {
          return { ossKey: '', mimeType: 'video/mp4', size: 4, inlineBase64: btoa('MP41') };
        }
        if (dev === 'flaky-caps-peer' && channel === 'device-link:file-peer') {
          throw Object.assign(new Error('INVOKE_TIMEOUT'), { code: 'INVOKE_TIMEOUT' });
        }
        throw new Error(`Unexpected invoke: ${dev} ${channel} ${JSON.stringify(args)}`);
      });

      const pCaps1 = controller.fetchRemoteMedia('shared-caps-peer', 'cindy-media://blobs/1.mp4', {
        thumbnail: false,
        maxBytes: 24 * 1024 * 1024,
        requireBoundedPreflight: true,
      });
      const pCaps2 = controller.fetchRemoteMedia('shared-caps-peer', 'cindy-media://blobs/2.mp4', {
        thumbnail: false,
        maxBytes: 24 * 1024 * 1024,
        requireBoundedPreflight: true,
      });
      await new Promise((r) => setTimeout(r, 0));
      expect(capsCalls).toBe(1);
      resolveSharedCaps({ version: 1, streamTransport: true });
      await Promise.all([pCaps1, pCaps2]);
      expect(capsCalls).toBe(1);

      await expect(
        controller.fetchRemoteMedia('flaky-caps-peer', 'cindy-media://blobs/flaky.mp4', {
          thumbnail: false,
          maxBytes: 24 * 1024 * 1024,
          requireBoundedPreflight: true,
        }),
      ).rejects.toMatchObject({ code: 'INVOKE_TIMEOUT' });

      // (8) Aborting while host uploads a one-off encrypted object still cleans up the late ossKey via DELETE
      const deletedMedia: string[] = [];
      (internal as unknown as { agentNetApi: { request: (m: string, r: string) => Promise<unknown> } }).agentNetApi = {
        request: async (method: string, resource: string) => {
          if (method === 'DELETE') deletedMedia.push(resource);
          return { deleted: true };
        },
      };
      let resolveLateUpload!: (v: { ossKey: string; mimeType: string; size: number }) => void;
      invokeSpy.mockImplementation(async (_dev, channel) => {
        if (channel === 'device-link:media:fetch') {
          return new Promise((resolve) => {
            resolveLateUpload = resolve;
          });
        }
        throw new Error(`Unexpected invoke: ${channel}`);
      });
      const uploadAbort = new AbortController();
      const uploadPromise = controller.fetchRemoteMedia(
        'legacy-peer',
        'xdt-file://open?path=%2Fwork%2Fbig.html',
        { thumbnail: false, signal: uploadAbort.signal },
      );
      await new Promise((r) => setTimeout(r, 0));
      uploadAbort.abort(new DOMException('Closed modal', 'AbortError'));
      await expect(uploadPromise).rejects.toThrow();
      resolveLateUpload({
        ossKey: `agent-net-v3/00000000-0000-4000-8000-000000000001/net-1/-/00000000-0000-4000-8000-000000000099/${'a'.repeat(64)}/text%2Fhtml`,
        mimeType: 'text/html',
        size: 100,
      });
      await new Promise((r) => setTimeout(r, 0));
      expect(deletedMedia).toContain('/media/00000000-0000-4000-8000-000000000099');
    } finally {
      URL.createObjectURL = origCreateObjectURL;
      URL.revokeObjectURL = origRevokeObjectURL;
    }
  });

  it('caps filePeer stream-read pipelining on relay paths and recovers INVOKE_TIMEOUT / BACKPRESSURE via encrypted upload fallback', async () => {
    const { controller } = makeControllerHarness();
    const primaryConn = { id: 'primary-conn' };
    const legacyConn = { id: 'legacy-conn' };
    let currentPath: 'direct' | 'relay' = 'relay';
    let hasEncryptedClient = true;
    const browserIdentity = deriveIdentityFromSeed(
      'fp-fallback-browser',
      toBase64Url(new Uint8Array(32).fill(17)),
      'self-browser',
    );
    const desktopIdentity = deriveIdentityFromSeed(
      'fp-fallback-desktop',
      toBase64Url(new Uint8Array(32).fill(29)),
      'desktop-host',
    );
    const encryptedObjects = new Map<string, { size: number; data: Uint8Array; written: number }>();
    let mediaSeq = 1;
    const encryptedApi: EncryptedMediaApiPort = {
      certificate: { networkId: 'account:fp-test' },
      async createMedia(_recipient, size) {
        const id = `00000000-0000-4000-8000-${String(mediaSeq++).padStart(12, '0')}`;
        encryptedObjects.set(id, { size, data: new Uint8Array(size), written: 0 });
        return { id, chunkBytes: 2 * 1024 * 1024 };
      },
      async putMediaChunk(id, offset, body) {
        const entry = encryptedObjects.get(id);
        if (!entry) throw new Error('NOT_FOUND');
        entry.data.set(body, offset);
        entry.written += body.byteLength;
        return { received: entry.written, complete: entry.written === entry.size };
      },
      async withMediaResponse(id, range, consume) {
        const entry = encryptedObjects.get(id);
        if (!entry) throw Object.assign(new Error('NOT_FOUND'), { status: 404 });
        const match = /^bytes=(\d+)-(\d+)$/.exec(range);
        if (!match) throw new Error('BAD_RANGE');
        const start = Number(match[1]);
        const end = Number(match[2]);
        const response = new Response(entry.data.slice(start, end + 1), {
          status: 206,
          headers: {
            'content-range': `bytes ${start}-${end}/${entry.size}`,
            'content-type': 'application/octet-stream',
          },
        });
        return consume(response);
      },
      async request() {
        return { deleted: true } as never;
      },
    };
    const internal = controller.state as unknown as {
      primaryEncrypted: boolean;
      agentNetApi: EncryptedMediaApiPort | null;
      agentNetIdentity: typeof browserIdentity | null;
      agentNetSocket: {
        knowsPeer: (id: string) => boolean;
        supports: (id: string) => boolean;
        pathTo: (id: string) => 'direct' | 'relay' | null;
        peerSnapshot: ReturnType<typeof vi.fn>;
      } | null;
      sessionLinks: {
        ownsOutbound: (id: string) => boolean;
        available: (id: string) => boolean;
        sessionStreamId: (id: string) => string;
        invoke: ReturnType<typeof vi.fn>;
      } | null;
      routedClient: {
        isLinkReady: (id: string) => boolean;
        needsLinkRecovery: (id: string) => boolean;
        getReliableSendQueueDepth: (id: string) => number;
        connectionFor: (id: string) => unknown;
        legacyConnection: () => unknown;
      };
    };
    const syncEncryptedClient = () => {
      internal.agentNetApi = hasEncryptedClient ? encryptedApi : null;
      internal.agentNetIdentity = hasEncryptedClient ? browserIdentity : null;
    };
    internal.primaryEncrypted = true;
    syncEncryptedClient();
    const peerSnapshotSpy = vi.fn(() => ({ path: currentPath }));
    internal.agentNetSocket = {
      knowsPeer: () => true,
      supports: () => true,
      pathTo: () => currentPath,
      peerSnapshot: peerSnapshotSpy,
    };

    const sessionInvoke = vi.fn();
    internal.sessionLinks = {
      ownsOutbound: () => true,
      available: () => true,
      sessionStreamId: () => 'stream-fp-1',
      invoke: sessionInvoke,
    };
    internal.routedClient = {
      isLinkReady: () => true,
      needsLinkRecovery: () => false,
      getReliableSendQueueDepth: () => 0,
      connectionFor: () => primaryConn,
      legacyConnection: () => legacyConn,
    };

    const createdBlobs: Blob[] = [];
    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn((blob: Blob) => {
      createdBlobs.push(blob);
      return `blob:fp-resilience-${createdBlobs.length}`;
    });
    URL.revokeObjectURL = vi.fn();

    try {
      const BLOCK_BYTES = 256 * 1024;
      const TOTAL_BLOCKS = 6;
      const TOTAL_BYTES = BLOCK_BYTES * TOTAL_BLOCKS;
      const blockB64 = Buffer.alloc(BLOCK_BYTES, 0x41).toString('base64');

      const measureMaxInFlight = async (
        path: 'direct' | 'relay',
        switchToRelayAfterFirst = false,
      ): Promise<{ maxInFlight: number; afterDropInFlight: number }> => {
        currentPath = path;
        let inFlight = 0;
        let maxInFlight = 0;
        let afterDropInFlight = 0;
        let settledBlocks = 0;
        const pendingReads: Array<{
          offset: number;
          resolve: (v: { ok: true; result: string }) => void;
        }> = [];

        const mediaSpy = vi.spyOn(controller, 'invoke').mockImplementation(async (_d, ch, args) => {
          if (ch === 'device-link:file-peer') {
            const req = (args?.[0] ?? {}) as Record<string, unknown>;
            if (req.action === 'caps') return { version: 1, streamTransport: true };
          }
          if (ch === 'device-link:media:fetch') {
            return { ossKey: '', mimeType: 'video/mp4', size: TOTAL_BYTES, transferRequired: true };
          }
          throw new Error(`Unexpected invoke: ${ch}`);
        });
        sessionInvoke.mockImplementation(async (_d, payload: { args?: unknown[] }) => {
          const req = (payload.args?.[0] ?? {}) as Record<string, unknown>;
          if (req.action === 'stream-open') return { ok: true, result: { connection: `conn-${path}` } };
          if (req.action === 'open') {
            return { ok: true, result: { ticket: `t-${path}`, size: TOTAL_BYTES, mimeType: 'video/mp4' } };
          }
          if (req.action === 'stream-read') {
            inFlight += 1;
            if (inFlight > maxInFlight) maxInFlight = inFlight;
            if (switchToRelayAfterFirst && settledBlocks >= 2 && inFlight > afterDropInFlight) {
              afterDropInFlight = inFlight;
            }
            return new Promise((resolve) => {
              pendingReads.push({
                offset: Number(req.offset),
                resolve: (res) => {
                  inFlight -= 1;
                  resolve(res);
                },
              });
            });
          }
          if (req.action === 'close') return { ok: true, result: { ok: true } };
          throw new Error(`Unexpected session invoke: ${JSON.stringify(req)}`);
        });

        const fetchPromise = controller.fetchRemoteMedia(
          `an-pipe-${path}-${switchToRelayAfterFirst ? 'drop' : 'steady'}`,
          'cindy-media://blobs/clip.mp4',
          { thumbnail: false },
        );
        while (true) {
          await new Promise((r) => setTimeout(r, 0));
          if (pendingReads.length === 0) break;
          const nextRead = pendingReads.shift()!;
          settledBlocks += 1;
          if (switchToRelayAfterFirst && settledBlocks === 1) {
            currentPath = 'relay';
          }
          nextRead.resolve({
            ok: true,
            result: nextRead.offset >= TOTAL_BYTES ? '' : blockB64,
          });
        }
        const res = await fetchPromise;
        expect(res.size).toBe(TOTAL_BYTES);
        res.revoke?.();
        mediaSpy.mockRestore();
        return { maxInFlight, afterDropInFlight };
      };

      expect((await measureMaxInFlight('relay')).maxInFlight).toBe(2);
      expect((await measureMaxInFlight('direct')).maxInFlight).toBe(4);
      const adapted = await measureMaxInFlight('direct', true);
      expect(adapted.maxInFlight).toBe(4);
      expect(adapted.afterDropInFlight).toBe(2);
      expect(peerSnapshotSpy).not.toHaveBeenCalled();

      const slot = computeOfficialAgentNetSlot('global', 'https://agent-net.cindy.app');
      for (const errCode of ['INVOKE_TIMEOUT', 'BACKPRESSURE'] as const) {
        hasEncryptedClient = true;
        syncEncryptedClient();
        const payloadText = `encrypted-video-recovered-after-${errCode}`;
        const payloadBytes = new TextEncoder().encode(payloadText);
        const uploaded = await uploadBrowserEncryptedMedia({
          api: encryptedApi,
          identity: desktopIdentity,
          slot,
          recipientDeviceId: browserIdentity.deviceId,
          recipientTransportKey: browserIdentity.transportKey,
          size: payloadBytes.byteLength,
          contentType: 'video/mp4',
          read: async (offset, length) => payloadBytes.subarray(offset, offset + length),
        });
        const mediaCalls: Array<Record<string, unknown>> = [];
        const closedConns: string[] = [];
        const spy = vi.spyOn(controller, 'invoke').mockImplementation(async (_d, ch, args) => {
          if (ch === 'device-link:file-peer') {
            return { version: 1, streamTransport: true };
          }
          if (ch === 'device-link:media:fetch') {
            const req = (args?.[0] ?? {}) as Record<string, unknown>;
            mediaCalls.push(req);
            if (req.prepareOnly === true) {
              return { ossKey: '', mimeType: 'video/mp4', size: 13_138_513, transferRequired: true };
            }
            return { ossKey: uploaded.key, mimeType: 'video/mp4', size: payloadBytes.byteLength };
          }
          throw new Error(`Unexpected invoke: ${ch}`);
        });
        sessionInvoke.mockImplementation(async (_d, payload: { args?: unknown[] }) => {
          const req = (payload.args?.[0] ?? {}) as Record<string, unknown>;
          if (req.action === 'stream-open') return { ok: true, result: { connection: `conn-${errCode}` } };
          if (req.action === 'open') {
            return { ok: true, result: { ticket: `t-${errCode}`, size: 13_138_513, mimeType: 'video/mp4' } };
          }
          if (req.action === 'stream-read') {
            throw Object.assign(new Error(`stream-read ${errCode}`), { code: errCode });
          }
          if (req.action === 'close' && typeof req.connection === 'string') {
            closedConns.push(req.connection);
            return { ok: true, result: { ok: true } };
          }
          throw new Error(`Unexpected session invoke: ${JSON.stringify(req)}`);
        });

        const blobsBefore = createdBlobs.length;
        const recovered = await controller.fetchRemoteMedia(
          `an-stall-${errCode}`,
          'cindy-media://blobs/video-13m.mp4',
          {
            thumbnail: false,
            maxBytes: 24 * 1024 * 1024,
          },
        );
        expect(closedConns).toContain(`conn-${errCode}`);
        expect(mediaCalls).toEqual([
          { url: 'cindy-media://blobs/video-13m.mp4', prepareOnly: true },
          { url: 'cindy-media://blobs/video-13m.mp4', prepareOnly: false },
        ]);
        expect(recovered.mimeType).toContain('video/mp4');
        expect(recovered.size).toBe(payloadBytes.byteLength);
        expect(await createdBlobs[blobsBefore]!.text()).toBe(payloadText);
        recovered.revoke?.();
        spy.mockRestore();
      }

      const plaintextFallbackCalls: Array<Record<string, unknown>> = [];
      const plaintextFallbackSpy = vi.spyOn(controller, 'invoke').mockImplementation(async (_d, ch, args) => {
        if (ch === 'device-link:file-peer') return { version: 1, streamTransport: true };
        if (ch === 'device-link:media:fetch') {
          const req = (args?.[0] ?? {}) as Record<string, unknown>;
          plaintextFallbackCalls.push(req);
          if (req.prepareOnly === true) {
            return { ossKey: '', mimeType: 'video/mp4', size: 2_000_000, transferRequired: true };
          }
          return { ossKey: 'legacy/plaintext-rejected.mp4', mimeType: 'video/mp4', size: 2_000_000 };
        }
        throw new Error(`Unexpected invoke: ${ch}`);
      });
      sessionInvoke.mockImplementation(async (_d, payload: { args?: unknown[] }) => {
        const req = (payload.args?.[0] ?? {}) as Record<string, unknown>;
        if (req.action === 'stream-open') return { ok: true, result: { connection: 'conn-plain' } };
        if (req.action === 'open') {
          return { ok: true, result: { ticket: 't-plain', size: 2_000_000, mimeType: 'video/mp4' } };
        }
        if (req.action === 'stream-read') {
          throw Object.assign(new Error('stream-read INVOKE_TIMEOUT'), { code: 'INVOKE_TIMEOUT' });
        }
        if (req.action === 'close') return { ok: true, result: { ok: true } };
        throw new Error(`Unexpected session invoke: ${JSON.stringify(req)}`);
      });
      await expect(
        controller.fetchRemoteMedia('an-stall-plain', 'cindy-media://blobs/plain-reject.mp4', {
          thumbnail: false,
        }),
      ).rejects.toThrow('AGENT_NET_ENCRYPTED_MEDIA_REQUIRED');
      expect(plaintextFallbackCalls).toEqual([
        { url: 'cindy-media://blobs/plain-reject.mp4', prepareOnly: true },
        { url: 'cindy-media://blobs/plain-reject.mp4', prepareOnly: false },
      ]);
      plaintextFallbackSpy.mockRestore();

      hasEncryptedClient = false;
      syncEncryptedClient();
      const failClosedCalls: Array<Record<string, unknown>> = [];
      const failClosedSpy = vi.spyOn(controller, 'invoke').mockImplementation(async (_d, ch, args) => {
        if (ch === 'device-link:file-peer') return { version: 1, streamTransport: true };
        if (ch === 'device-link:media:fetch') {
          const req = (args?.[0] ?? {}) as Record<string, unknown>;
          failClosedCalls.push(req);
          if (req.prepareOnly === true) {
            return { ossKey: '', mimeType: 'video/mp4', size: 2_000_000, transferRequired: true };
          }
          throw new Error('UPLOAD_MUST_NOT_RUN_WITHOUT_ENCRYPTED_CLIENT');
        }
        throw new Error(`Unexpected invoke: ${ch}`);
      });
      sessionInvoke.mockImplementation(async (_d, payload: { args?: unknown[] }) => {
        const req = (payload.args?.[0] ?? {}) as Record<string, unknown>;
        if (req.action === 'stream-open') return { ok: true, result: { connection: 'conn-fc' } };
        if (req.action === 'open') {
          return { ok: true, result: { ticket: 't-fc', size: 2_000_000, mimeType: 'video/mp4' } };
        }
        if (req.action === 'stream-read') {
          throw Object.assign(new Error('result stalled for 15000ms'), { code: 'INVOKE_TIMEOUT' });
        }
        if (req.action === 'close') return { ok: true, result: { ok: true } };
        throw new Error(`Unexpected session invoke: ${JSON.stringify(req)}`);
      });
      await expect(
        controller.fetchRemoteMedia('an-stall-no-enc', 'cindy-media://blobs/no-enc.mp4', {
          thumbnail: false,
        }),
      ).rejects.toMatchObject({ code: 'INVOKE_TIMEOUT' });
      expect(failClosedCalls).toEqual([{ url: 'cindy-media://blobs/no-enc.mp4', prepareOnly: true }]);
      failClosedSpy.mockRestore();

      hasEncryptedClient = true;
      syncEncryptedClient();
      const oversizePreviewCalls: Array<Record<string, unknown>> = [];
      const oversizePreviewSpy = vi.spyOn(controller, 'invoke').mockImplementation(async (_d, ch, args) => {
        if (ch === 'device-link:file-peer') return { version: 1, streamTransport: true };
        if (ch === 'device-link:media:fetch') {
          const req = (args?.[0] ?? {}) as Record<string, unknown>;
          oversizePreviewCalls.push(req);
          if (req.prepareOnly === true) {
            return { ossKey: '', mimeType: 'image/png', size: 30 * 1024 * 1024, transferRequired: true };
          }
          throw new Error('UPLOAD_MUST_NOT_RUN_WHEN_ORIGINAL_EXCEEDS_MAX_BYTES');
        }
        throw new Error(`Unexpected invoke: ${ch}`);
      });
      sessionInvoke.mockImplementation(async (_d, payload: { args?: unknown[] }) => {
        const req = (payload.args?.[0] ?? {}) as Record<string, unknown>;
        if (req.action === 'stream-open') return { ok: true, result: { connection: 'conn-ov' } };
        if (req.action === 'open') {
          throw Object.assign(new Error('no result within 30000ms'), { code: 'INVOKE_TIMEOUT' });
        }
        if (req.action === 'close') return { ok: true, result: { ok: true } };
        throw new Error(`Unexpected session invoke: ${JSON.stringify(req)}`);
      });
      await expect(
        controller.fetchRemoteMedia('an-stall-preview', 'cindy-media://blobs/huge-photo.png', {
          thumbnail: true,
          maxBytes: 1_000_000,
        }),
      ).rejects.toMatchObject({ code: 'INVOKE_TIMEOUT' });
      expect(oversizePreviewCalls).toEqual([
        { url: 'cindy-media://blobs/huge-photo.png', prepareOnly: true, thumbnail: true },
      ]);
      oversizePreviewSpy.mockRestore();

      const hugeOriginalCalls: Array<Record<string, unknown>> = [];
      const hugeOriginalSpy = vi.spyOn(controller, 'invoke').mockImplementation(async (_d, ch, args) => {
        if (ch === 'device-link:file-peer') return { version: 1, streamTransport: true };
        if (ch === 'device-link:media:fetch') {
          const req = (args?.[0] ?? {}) as Record<string, unknown>;
          hugeOriginalCalls.push(req);
          if (req.prepareOnly === true) {
            return { ossKey: '', mimeType: 'image/png', size: 150 * 1024 * 1024, transferRequired: true };
          }
          throw new Error('UPLOAD_MUST_NOT_RUN_WHEN_ORIGINAL_EXCEEDS_IN_MEMORY_LIMIT');
        }
        throw new Error(`Unexpected invoke: ${ch}`);
      });
      sessionInvoke.mockImplementation(async (_d, payload: { args?: unknown[] }) => {
        const req = (payload.args?.[0] ?? {}) as Record<string, unknown>;
        if (req.action === 'stream-open') return { ok: true, result: { connection: 'conn-bp' } };
        if (req.action === 'open') {
          return { ok: false, error: { code: 'BACKPRESSURE', message: 'queue full' } };
        }
        if (req.action === 'close') return { ok: true, result: { ok: true } };
        throw new Error(`Unexpected session invoke: ${JSON.stringify(req)}`);
      });
      await expect(
        controller.fetchRemoteMedia('an-stall-huge-preview', 'cindy-media://blobs/raw-150m.png', {
          thumbnail: true,
        }),
      ).rejects.toMatchObject({ code: 'BACKPRESSURE' });
      expect(hugeOriginalCalls).toEqual([
        { url: 'cindy-media://blobs/raw-150m.png', prepareOnly: true, thumbnail: true },
      ]);
      hugeOriginalSpy.mockRestore();
    } finally {
      remoteMediaCache.clear();
      URL.createObjectURL = origCreateObjectURL;
      URL.revokeObjectURL = origRevokeObjectURL;
    }
  });

  // Basis: Cached presign-get URLs for non-inline media (e.g., GIFs on legacy peers) must expire
  // so reopening a thread after signature expiry requests a fresh signed URL instead of serving a stale one.
  // Coverage gap: prior tests did not exercise expiresAt eviction in remoteMediaCache.
  // Minimal failing input: thumbnail fetch returns legacy ossKey -> presign-get, clock advances 5+ min, re-fetched.
  // Tier: unit
  it('expires cached presigned media URLs after their TTL and fetches a fresh signed URL', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-11-30T12:00:00Z'));
      const { controller } = makeControllerHarness();
      const internal = controller.state as unknown as {
        officialFetch: ReturnType<typeof vi.fn>;
        agentNetSocket: null;
      };
      internal.agentNetSocket = null;
      let signCount = 0;
      internal.officialFetch = vi.fn(async () => {
        signCount += 1;
        return { getUrl: `https://oss.example/signed/gif-${signCount}` };
      });
      const invokeSpy = vi.spyOn(controller, 'invoke').mockResolvedValue({
        ossKey: 'legacy/anim.gif',
        mimeType: 'image/gif',
        size: 1024,
      });

      const first = await controller.fetchRemoteMedia('legacy-gif-peer', 'cindy-media://sha256/gif-ttl.gif');
      expect(first.url).toBe('https://oss.example/signed/gif-1');

      // Within TTL: served from cache
      vi.advanceTimersByTime(60_000);
      const cached = await controller.fetchRemoteMedia('legacy-gif-peer', 'cindy-media://sha256/gif-ttl.gif');
      expect(cached.url).toBe('https://oss.example/signed/gif-1');
      expect(invokeSpy).toHaveBeenCalledTimes(1);

      // Past 5-minute TTL: evicted and re-signed
      vi.advanceTimersByTime(5 * 60_000);
      const refreshed = await controller.fetchRemoteMedia('legacy-gif-peer', 'cindy-media://sha256/gif-ttl.gif');
      expect(refreshed.url).toBe('https://oss.example/signed/gif-2');
      expect(invokeSpy).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  // Basis: Pasting or attaching a file right after reload/reconnect while Agent-Net member init
  // is still in flight must wait for member initialization instead of falling through to legacy
  // OSS presign-put (which fails CORS in browsers).
  // Coverage gap: prior tests only tested uploadAttachment with agentNetApi already set or permanently null.
  // Minimal failing input: uploadAttachment invoked while agentNetMemberInFlight is pending.
  // Tier: unit
  it('waits for in-flight Agent-Net member initialization before deciding upload transport', async () => {
    const { controller } = makeControllerHarness();
    const rootPriv = new Uint8Array(32).fill(7);
    const rootPub = toBase64Url(ed25519.getPublicKey(rootPriv));
    const selfIdentity = deriveIdentityFromSeed('ctx-self', toBase64Url(new Uint8Array(32).fill(1)), 'web-self');
    const peerIdentity = deriveIdentityFromSeed('ctx-peer', toBase64Url(new Uint8Array(32).fill(2)), 'peer-mac');
    const now = Date.now();
    const peerCertPlain = {
      v: 2 as const,
      serial: '00000000-0000-4000-8000-000000000011',
      networkId: '00000000-0000-4000-8000-000000000001',
      subject: 'user-a',
      deviceId: 'peer-mac',
      role: 'member' as const,
      signingKey: peerIdentity.signingKey,
      transportKey: peerIdentity.transportKey,
      issuedAt: now - 10_000,
      expiresAt: now + 60 * 60_000,
    };
    const peerCert = {
      ...peerCertPlain,
      signature: signText(rootPriv, certificatePayload(peerCertPlain)),
    };

    const mockApi = {
      rootPublicKey: rootPub,
      certificate: { networkId: peerCert.networkId },
      directory: vi.fn(async () => [{ certificate: peerCert }]),
      createMedia: vi.fn(async () => ({
        id: '00000000-0000-4000-8000-0000000000aa',
        chunkBytes: 2 * 1024 * 1024,
      })),
      putMediaChunk: vi.fn(async (_id: string, offset: number, body: Uint8Array) => ({
        received: offset + body.byteLength,
        complete: true,
      })),
      withMediaResponse: vi.fn(),
      request: vi.fn(async () => ({})),
    };

    const internal = controller.state as unknown as {
      officialFetch: ReturnType<typeof vi.fn>;
      agentNetApi: unknown;
      agentNetIdentity: unknown;
      agentNetMemberInFlight: Promise<{ api: unknown; identity: unknown }> | null;
      mediaRetryDelayMs: number;
    };
    internal.mediaRetryDelayMs = 0;
    internal.officialFetch = vi.fn();

    let finishInit!: () => void;
    internal.agentNetMemberInFlight = new Promise((resolve) => {
      finishInit = () => {
        internal.agentNetApi = mockApi;
        internal.agentNetIdentity = selfIdentity;
        internal.agentNetMemberInFlight = null;
        resolve({ api: mockApi, identity: selfIdentity });
      };
    });

    const file = new File([new Uint8Array([1, 2, 3, 4])], 'clip.txt', { type: 'text/plain' });
    const uploadPromise = controller.uploadAttachment('peer-mac', file);
    await Promise.resolve();
    await Promise.resolve();
    expect(internal.officialFetch).not.toHaveBeenCalled();

    finishInit();
    const attachment = await uploadPromise;
    expect(attachment.path).toContain('xdt-oss-attach://m/');
    expect(mockApi.createMedia).toHaveBeenCalledTimes(1);
    expect(mockApi.putMediaChunk).toHaveBeenCalledTimes(1);
    expect(internal.officialFetch).not.toHaveBeenCalled();
  });

  // Basis: Transient directory deadlines and definite pre-write chunk PUT rejections (429 busy)
  // must retry once in-place without duplicating POST /media reservations; ambiguous POST /media
  // timeouts, post-write-capable 503/520 chunk errors, and permanent 403 errors must fail fast
  // without retrying; upload logs must include HTTP status while omitting user filenames.
  // Coverage gap: prior tests did not cover pre-write chunk retry, non-retry of ambiguous writes,
  // or filename redaction in upload error logs.
  // Minimal failing input: directory times out once, putMediaChunk hits 429 busy then 503/520, createMedia times out, then 403.
  // Tier: unit
  it('retries transient directory and pre-write chunk failures in-place, never replays ambiguous writes, and redacts filenames in logs', async () => {
    const { controller } = makeControllerHarness();
    const rootPriv = new Uint8Array(32).fill(9);
    const rootPub = toBase64Url(ed25519.getPublicKey(rootPriv));
    const selfIdentity = deriveIdentityFromSeed('ctx-self-2', toBase64Url(new Uint8Array(32).fill(3)), 'web-self');
    const peerIdentity = deriveIdentityFromSeed('ctx-peer-2', toBase64Url(new Uint8Array(32).fill(4)), 'peer-retry');
    const now = Date.now();
    const peerCertPlain = {
      v: 2 as const,
      serial: '00000000-0000-4000-8000-000000000022',
      networkId: '00000000-0000-4000-8000-000000000002',
      subject: 'user-a',
      deviceId: 'peer-retry',
      role: 'member' as const,
      signingKey: peerIdentity.signingKey,
      transportKey: peerIdentity.transportKey,
      issuedAt: now - 10_000,
      expiresAt: now + 60 * 60_000,
    };
    const peerCert = {
      ...peerCertPlain,
      signature: signText(rootPriv, certificatePayload(peerCertPlain)),
    };

    let mediaSeq = 0;
    let putCalls = 0;
    const mockApi = {
      rootPublicKey: rootPub,
      certificate: { networkId: peerCert.networkId, expiresAt: now + 48 * 60 * 60_000 },
      directory: vi
        .fn()
        .mockRejectedValueOnce(new DOMException('Directory timeout', 'TimeoutError'))
        .mockResolvedValueOnce([{ certificate: peerCert }]),
      createMedia: vi.fn(async () => {
        mediaSeq += 1;
        return {
          id: `00000000-0000-4000-8000-${String(mediaSeq).padStart(12, '0')}`,
          chunkBytes: 2 * 1024 * 1024,
        };
      }),
      putMediaChunk: vi.fn(async (_id: string, offset: number, body: Uint8Array) => {
        putCalls += 1;
        if (putCalls === 1) {
          throw Object.assign(new Error('AGENT_NET_MEDIA_REQUEST_FAILED'), {
            status: 429,
            code: 'AGENT_NET_MEDIA_REQUEST_FAILED',
          });
        }
        if (putCalls === 3) {
          throw Object.assign(new Error('AGENT_NET_MEDIA_REQUEST_FAILED'), {
            status: 503,
            code: 'AGENT_NET_MEDIA_REQUEST_FAILED',
          });
        }
        return { received: offset + body.byteLength, complete: true };
      }),
      withMediaResponse: vi.fn(),
      request: vi.fn(async () => ({ deleted: true })),
    };

    const internal = controller.state as unknown as {
      agentNetApi: unknown;
      agentNetIdentity: unknown;
      mediaRetryDelayMs: number;
    };
    internal.agentNetApi = mockApi;
    internal.agentNetIdentity = selfIdentity;
    internal.mediaRetryDelayMs = 0;

    const file = new File([new Uint8Array([5, 6, 7, 8])], 'private-payroll.txt', { type: 'text/plain' });

    // 1. Directory TimeoutError + pre-write chunk 429 busy retry in-place with only 1 POST /media allocation
    const uploaded1 = await controller.uploadAttachment('peer-retry', file);
    expect(uploaded1.path).toContain('xdt-oss-attach://m/');
    expect(mockApi.directory).toHaveBeenCalledTimes(2);
    expect(mockApi.createMedia).toHaveBeenCalledTimes(1);
    expect(mockApi.putMediaChunk).toHaveBeenCalledTimes(2);

    // 2. Post-write-capable 503 chunk error must NOT replay blindly (relay may have appended before tx failed)
    await expect(controller.uploadAttachment('peer-retry', file)).rejects.toThrow('AGENT_NET_MEDIA_REQUEST_FAILED');
    expect(mockApi.createMedia).toHaveBeenCalledTimes(2);
    expect(mockApi.putMediaChunk).toHaveBeenCalledTimes(3);

    // 3. Ambiguous POST /media timeout must NOT retry (prevents leaking 8 GiB quota)
    mockApi.createMedia.mockRejectedValueOnce(
      Object.assign(new Error('AGENT_NET_REQUEST_TIMEOUT'), { status: 0, code: 'AGENT_NET_REQUEST_TIMEOUT' }),
    );
    await expect(controller.uploadAttachment('peer-retry', file)).rejects.toThrow('AGENT_NET_REQUEST_TIMEOUT');
    expect(mockApi.createMedia).toHaveBeenCalledTimes(3);

    // 4. Permanent 403 fails fast, logs HTTP status, and omits user filename from logs
    mockApi.createMedia.mockRejectedValueOnce(
      Object.assign(new Error('FORBIDDEN'), { status: 403, code: 'FORBIDDEN' }),
    );
    await expect(controller.uploadAttachment('peer-retry', file)).rejects.toThrow('FORBIDDEN');
    expect(mockApi.createMedia).toHaveBeenCalledTimes(4);
    const logs = controller.getStatusSnapshot().recentLogs;
    expect(logs.some((entry) => entry.level === 'warn' && entry.message.includes('FORBIDDEN (HTTP 403)'))).toBe(true);
    expect(logs.some((entry) => entry.message.includes('private-payroll.txt'))).toBe(false);
  });

  // Basis: If all callers waiting on directory discovery cancel before the first lookup fails
  // transiently, the shared promise must skip the retry rather than issuing an orphaned request.
  // Coverage gap: prior tests did not check waiter-aware cancellation of the directory retry.
  // Minimal failing input: single upload aborts while directory() is pending, then directory() fails with TimeoutError.
  // Tier: unit
  it('skips directory retry when all waiting uploads have canceled', async () => {
    const { controller } = makeControllerHarness();
    const internal = controller.state as unknown as {
      agentNetApi: { rootPublicKey: string; directory: ReturnType<typeof vi.fn> };
      agentNetIdentity: { transportKey: string };
      mediaRetryDelayMs: number;
    };
    let rejectDir!: (err: unknown) => void;
    internal.agentNetApi = {
      rootPublicKey: 'root-pub',
      directory: vi.fn(
        () =>
          new Promise<unknown[]>((_resolve, reject) => {
            rejectDir = reject;
          }),
      ),
    };
    internal.agentNetIdentity = { transportKey: 'self-transport' };
    internal.mediaRetryDelayMs = 0;

    const ac = new AbortController();
    const file = new File([new Uint8Array([1, 2])], 'cancel-dir.txt', { type: 'text/plain' });
    const uploadPromise = controller.uploadAttachment('peer-cancel', file, { signal: ac.signal });
    await vi.waitFor(() => {
      expect(internal.agentNetApi.directory).toHaveBeenCalledTimes(1);
    });
    ac.abort();
    await expect(uploadPromise).rejects.toMatchObject({ name: 'AbortError' });

    rejectDir(new DOMException('Directory timeout', 'TimeoutError'));
    await Promise.resolve();
    await Promise.resolve();
    expect(internal.agentNetApi.directory).toHaveBeenCalledTimes(1);
  });

  // Basis: Stopping the controller while an upload awaits startup must reject with SESSION_CHANGED
  // instead of adopting the post-stop generation and falling through to legacy OSS; and an expiring
  // cached Agent-Net certificate must trigger renewal instead of reusing the stale API on reconnect.
  // Coverage gap: prior tests did not cover stop-during-startInFlight or certificate renewal check.
  // Minimal failing input: uploadAttachment while startInFlight is pending then stop(); single-flight call with near-expiry cert.
  // Tier: unit
  it('rejects uploads with SESSION_CHANGED if stopped during startup and renews near-expiry Agent-Net certificates', async () => {
    const { controller } = makeControllerHarness();
    const internal = controller.state as unknown as {
      startInFlight: Promise<void> | null;
      officialFetch: ReturnType<typeof vi.fn>;
      agentNetApi: { certificate: { expiresAt: number } } | null;
      agentNetIdentity: { deviceId: string } | null;
      startGeneration: number;
      ensureAgentNetMember: ReturnType<typeof vi.fn>;
      ensureAgentNetMemberSingleFlight: (region: string, userId: string, gen: number) => Promise<unknown>;
    };
    internal.officialFetch = vi.fn();
    let finishStart!: () => void;
    internal.startInFlight = new Promise<void>((resolve) => {
      finishStart = resolve;
    });

    const file = new File([new Uint8Array([1, 2, 3])], 'stop-race.txt', { type: 'text/plain' });
    const uploadPromise = controller.uploadAttachment('peer-1', file);
    await Promise.resolve();
    await controller.stop();
    finishStart();
    await expect(uploadPromise).rejects.toMatchObject({ code: 'SESSION_CHANGED' });
    expect(internal.officialFetch).not.toHaveBeenCalled();

    // Near-expiry certificate (within 24 h renewal window) must invoke ensureAgentNetMember instead of returning cache
    const renewed = {
      api: { certificate: { expiresAt: Date.now() + 72 * 60 * 60_000 }, clockOffsetMs: () => 0 },
      identity: { deviceId: 'web-self' },
    };
    internal.agentNetApi = { certificate: { expiresAt: Date.now() + 60_000 } };
    internal.agentNetIdentity = { deviceId: 'web-self' };
    internal.ensureAgentNetMember = vi.fn(async () => renewed);

    const result = await internal.ensureAgentNetMemberSingleFlight('cn', 'user-a', internal.startGeneration);
    expect(internal.ensureAgentNetMember).toHaveBeenCalledTimes(1);
    expect(result).toBe(renewed);
  });

  // Basis: Emitting `devices` snapshots directly from `listDevices()` must not overwrite a
  // device rename that succeeded while that directory read was still in flight.
  // Coverage gap: Prior tests only verified rename override reconciliation inside runtime wrappers,
  // not on controller-emitted `devices` events or direct `listDevices()` callers.
  // Minimal failing input: Start `listDevices()` while online, complete `renameDevice()` before
  // the stale directory response resolves, and inspect both the emitted `devices` event and result.
  // Tier: unit
  it('preserves mid-flight device renames in listDevices results and emitted devices snapshots', async () => {
    const { controller } = makeControllerHarness();
    const internal = controller.state as unknown as {
      status: string;
      officialFetch: ReturnType<typeof vi.fn>;
      agentNetApi: {
        directory: ReturnType<typeof vi.fn>;
        request: ReturnType<typeof vi.fn>;
      };
    };
    internal.status = 'online';

    let releaseStaleDir!: (value: { devices: Array<Record<string, unknown>> }) => void;
    internal.officialFetch = vi.fn((_service: string, path: string, opts?: { method?: string }) => {
      if (opts?.method === 'PATCH') {
        return Promise.resolve({ deviceId: 'dev-1', name: 'Studio Renamed' });
      }
      if (path === '/api/device-link/devices') {
        return new Promise((resolve) => {
          releaseStaleDir = resolve;
        });
      }
      return Promise.resolve({ devices: [] });
    });
    internal.agentNetApi = {
      directory: vi.fn(async () => [
        {
          certificate: { deviceId: 'dev-1' },
          name: 'Old Name',
          online: true,
          remoteControlEnabled: true,
        },
      ]),
      request: vi.fn(async () => ({})),
    };

    const emitted: Array<{ runners: Array<{ deviceId: string; name: string }>; directoryConfirmed: boolean }> = [];
    controller.onEvent((ev) => {
      if (ev.type === 'devices') {
        emitted.push(
          ev.data as { runners: Array<{ deviceId: string; name: string }>; directoryConfirmed: boolean },
        );
      }
    });

    const pendingList = controller.listDevices();
    await controller.renameDevice('dev-1', 'Studio Renamed');
    releaseStaleDir({
      devices: [
        {
          deviceId: 'dev-1',
          name: 'Old Name',
          online: true,
          remoteControlEnabled: true,
        },
      ],
    });

    const devices = await pendingList;
    expect(devices[0]?.name).toBe('Studio Renamed');
    expect(emitted).toHaveLength(1);
    expect(emitted[0]?.directoryConfirmed).toBe(true);
    expect(emitted[0]?.runners[0]?.name).toBe('Studio Renamed');
  });
});

describe('BrowserNaraController foreground resume & network recovery', () => {
  interface FakeRelaySocket {
    readonly index: number;
    readonly url: string;
    readyState: number;
    bufferedAmount: number;
    blackhole: boolean;
    closed: boolean;
    pings: number;
    onopen: (() => void) | null;
    onmessage: ((ev: { data: string }) => void) | null;
    onerror: ((ev: unknown) => void) | null;
    onclose: ((ev: { code: number; reason: string }) => void) | null;
    send(raw: string): void;
    close(code?: number, reason?: string): void;
    serverClose(code: number, reason?: string): void;
  }

  function installInMemoryRelayEnv(
    initialVisibility: DocumentVisibilityState = 'visible',
    opts?: { requireLinkReadyForInvoke?: boolean; enableCoreWasm?: boolean; reliableTransport?: boolean },
  ) {
    const winTarget = new EventTarget();
    const docTarget = new EventTarget();
    let visibilityState: DocumentVisibilityState = initialVisibility;
    const winCounts = new Map<string, number>();
    const docCounts = new Map<string, number>();
    const storageMap = new Map<string, string>();
    const sockets: FakeRelaySocket[] = [];
    let ticketSeq = 0;
    const requireLinkReady = opts?.requireLinkReadyForInvoke === true;
    const reliableTransport = opts?.reliableTransport === true;
    const hostLinkReady = new Set<string>();
    const hostLinkOpenCounts = new Map<string, number>();
    const hostLinkOpenCapabilities = new Map<string, unknown>();
    const hostSubscribedTopics = new Map<string, Set<string>>();
    const hostExtraAcceptCapabilities = new Map<string, string[]>();
    const hostLinkAcceptAttestation = new Map<string, (requestId: string) => unknown>();
    const hostLinkAcceptDelayMs = new Map<string, number>();
    const hostOutSeq = new Map<string, number>();
    const hostDeliveredSeq = new Map<string, number>();
    const hostReceivedSeqs = new Map<string, Set<number>>();
    let hostDroppedBeforeLinkCount = 0;
    let lostLinkOpens = 0;
    let holdSocketOpens = false;
    const heldSocketOpens: Array<() => void> = [];

    const wrapTarget = (target: EventTarget, counts: Map<string, number>) => ({
      addEventListener: (
        type: string,
        listener: EventListenerOrEventListenerObject,
        options?: boolean | AddEventListenerOptions,
      ) => {
        counts.set(type, (counts.get(type) ?? 0) + 1);
        target.addEventListener(type, listener, options);
      },
      removeEventListener: (
        type: string,
        listener: EventListenerOrEventListenerObject,
        options?: boolean | EventListenerOptions,
      ) => {
        counts.set(type, Math.max(0, (counts.get(type) ?? 0) - 1));
        target.removeEventListener(type, listener, options);
      },
      dispatchEvent: (event: Event) => target.dispatchEvent(event),
    });

    const fakeWindow = {
      ...wrapTarget(winTarget, winCounts),
      location: { origin: 'https://runcindy.com', protocol: 'https:' },
    };
    const fakeDocument = {
      ...wrapTarget(docTarget, docCounts),
      get visibilityState() {
        return visibilityState;
      },
    };
    const fakeLocalStorage = {
      getItem: (k: string) => storageMap.get(k) ?? null,
      setItem: (k: string, v: string) => {
        storageMap.set(k, v);
      },
      removeItem: (k: string) => {
        storageMap.delete(k);
      },
    };

    class InMemoryWebSocket implements FakeRelaySocket {
      static readonly CONNECTING = 0;
      static readonly OPEN = 1;
      static readonly CLOSING = 2;
      static readonly CLOSED = 3;
      readonly index: number;
      readonly url: string;
      readyState = 0;
      bufferedAmount = 0;
      binaryType = 'arraybuffer';
      blackhole = false;
      closed = false;
      pings = 0;
      onopen: (() => void) | null = null;
      onmessage: ((ev: { data: string }) => void) | null = null;
      onerror: ((ev: unknown) => void) | null = null;
      onclose: ((ev: { code: number; reason: string }) => void) | null = null;

      constructor(url: string) {
        this.index = sockets.length;
        this.url = url;
        sockets.push(this);
        const openNow = () => {
          if (this.closed) return;
          this.readyState = 1;
          this.onopen?.();
        };
        if (holdSocketOpens) {
          heldSocketOpens.push(openNow);
        } else {
          setTimeout(openNow, 1);
        }
      }

      private deliver(envelope: Record<string, unknown>) {
        queueMicrotask(() => {
          if (this.closed) return;
          this.onmessage?.({ data: JSON.stringify(envelope) });
        });
      }

      send(raw: string) {
        if (this.closed || this.blackhole) return;
        const env = JSON.parse(raw) as {
          kind?: string;
          id?: string;
          dst?: string;
          payload?: { channel?: string; args?: unknown[] };
        };
        if (env.kind === 'hello') {
          this.deliver({
            v: PROTOCOL_VERSION,
            kind: 'hello-ack',
            payload: {
              serverProtocolVersion: PROTOCOL_VERSION,
              deviceId: 'web-self',
              userId: 'user-a',
            },
          });
        } else if (env.kind === 'ping') {
          this.pings += 1;
          this.deliver({ v: PROTOCOL_VERSION, kind: 'pong' });
        } else if (env.kind === 'link-open' && env.id && env.dst) {
          if (lostLinkOpens > 0) {
            lostLinkOpens -= 1;
            return;
          }
          hostLinkReady.add(env.dst);
          hostLinkOpenCounts.set(env.dst, (hostLinkOpenCounts.get(env.dst) ?? 0) + 1);
          hostLinkOpenCapabilities.set(
            env.dst,
            (env.payload as { capabilities?: unknown } | undefined)?.capabilities,
          );
          const acceptPayload: Record<string, unknown> = {
            appVersion: '0.1.151',
            allowlistHash: 'test-hash',
          };
          const extraCaps = hostExtraAcceptCapabilities.get(env.dst) ?? [];
          if (reliableTransport || extraCaps.length > 0) {
            acceptPayload.capabilities = [
              ...(reliableTransport ? ['reliable-transport-v1'] : []),
              ...extraCaps,
            ];
          }
          if (reliableTransport) {
            acceptPayload.transportStreamId = `host-stream-${env.dst}`;
            acceptPayload.transportBaseSeq = (hostOutSeq.get(env.dst) ?? 0) + 1;
          }
          const attestationProvider = hostLinkAcceptAttestation.get(env.dst);
          if (attestationProvider) {
            acceptPayload.transportAttestation = attestationProvider(env.id);
          }
          const acceptEnvelope = {
            v: PROTOCOL_VERSION,
            kind: 'link-accept',
            id: env.id,
            src: env.dst,
            dst: 'web-self',
            payload: acceptPayload,
          };
          const acceptDelay = hostLinkAcceptDelayMs.get(env.dst) ?? 0;
          if (acceptDelay > 0) {
            setTimeout(() => this.deliver(acceptEnvelope), acceptDelay);
          } else {
            this.deliver(acceptEnvelope);
          }
        } else if (env.kind === 'invoke' && env.id && env.dst) {
          if (requireLinkReady && !hostLinkReady.has(env.dst)) {
            hostDroppedBeforeLinkCount += 1;
            return;
          }
          let invokePayload = env.payload as
            | {
                channel?: string;
                args?: unknown[];
                __cindyDeviceLinkTransport?: { version?: number; streamId?: string; seq?: number };
                data?: string;
              }
            | undefined;
          const transportMeta = reliableTransport ? invokePayload?.__cindyDeviceLinkTransport : undefined;
          if (transportMeta && typeof transportMeta.streamId === 'string' && typeof transportMeta.seq === 'number') {
            let received = hostReceivedSeqs.get(env.dst);
            if (!received) {
              received = new Set();
              hostReceivedSeqs.set(env.dst, received);
            }
            received.add(transportMeta.seq);
            let delivered = hostDeliveredSeq.get(env.dst) ?? 0;
            while (received.has(delivered + 1)) {
              delivered += 1;
            }
            hostDeliveredSeq.set(env.dst, delivered);
            this.deliver({
              v: PROTOCOL_VERSION,
              kind: 'push',
              src: env.dst,
              dst: 'web-self',
              payload: {
                channel: '__cindy/device-link/transport-ack',
                payload: { streamId: transportMeta.streamId, ackSeq: delivered },
              },
            });
            if (typeof invokePayload?.data === 'string') {
              invokePayload = JSON.parse(invokePayload.data) as { channel?: string; args?: unknown[] };
            }
          }
          const channel = invokePayload?.channel ?? '';
          if (channel === 'device-link:subscribe') {
            const topics = (invokePayload?.args?.[0] as { topics?: string[] } | undefined)?.topics ?? [];
            let set = hostSubscribedTopics.get(env.dst);
            if (!set) {
              set = new Set();
              hostSubscribedTopics.set(env.dst, set);
            }
            for (const topic of topics) set.add(topic);
          } else if (channel === 'device-link:unsubscribe') {
            const topics = (invokePayload?.args?.[0] as { topics?: string[] } | undefined)?.topics ?? [];
            const set = hostSubscribedTopics.get(env.dst);
            if (set) {
              for (const topic of topics) set.delete(topic);
            }
          }
          const rawResult = {
            ok: true,
            result: { socketIndex: this.index, channel },
          };
          const outPayload = reliableTransport
            ? (() => {
                const nextSeq = (hostOutSeq.get(env.dst) ?? 0) + 1;
                hostOutSeq.set(env.dst, nextSeq);
                return {
                  __cindyDeviceLinkTransport: {
                    version: 1,
                    streamId: `host-stream-${env.dst}`,
                    seq: nextSeq,
                  },
                  data: JSON.stringify(rawResult),
                };
              })()
            : rawResult;
          this.deliver({
            v: PROTOCOL_VERSION,
            kind: 'invoke-result',
            id: env.id,
            src: env.dst,
            dst: 'web-self',
            payload: outPayload,
          });
        }
      }

      close(code = 1000, reason = '') {
        if (this.closed) return;
        this.closed = true;
        this.readyState = 3;
        const cb = this.onclose;
        queueMicrotask(() => cb?.({ code, reason }));
      }

      serverClose(code: number, reason = '') {
        if (this.closed) return;
        this.closed = true;
        this.readyState = 3;
        this.onclose?.({ code, reason });
      }
    }

    const prevWindow = globalThis.window;
    const prevDocument = globalThis.document;
    const prevLocalStorage = globalThis.localStorage;
    const prevFetch = globalThis.fetch;
    const prevWebSocket = globalThis.WebSocket;

    Object.defineProperty(globalThis, 'window', { value: fakeWindow, configurable: true, writable: true });
    Object.defineProperty(globalThis, 'document', { value: fakeDocument, configurable: true, writable: true });
    Object.defineProperty(globalThis, 'localStorage', { value: fakeLocalStorage, configurable: true, writable: true });
    Object.defineProperty(globalThis, 'WebSocket', { value: InMemoryWebSocket, configurable: true, writable: true });
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/proxy/ws-ticket')) {
        ticketSeq += 1;
        return new Response(JSON.stringify({ ticketId: `ticket-${ticketSeq}` }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (opts?.enableCoreWasm && url.endsWith('/core.wasm')) {
        // Minimal valid 8-byte WebAssembly module (magic + version 1)
        return new Response(new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]), {
          status: 200,
          headers: { 'content-type': 'application/wasm' },
        });
      }
      // Refuse Agent-Net enrollment so BrowserNaraController exercises the in-memory Device-Link WebSocket directly.
      return new Response(JSON.stringify({ code: 'FORBIDDEN', message: 'test fallback' }), {
        status: 403,
        headers: { 'content-type': 'application/json' },
      });
    }) as unknown as typeof fetch;

    const flushMicrotasks = async (rounds = 8) => {
      for (let i = 0; i < rounds; i += 1) {
        await vi.advanceTimersByTimeAsync(2);
      }
    };

    return {
      sockets,
      createSocket(url = 'wss://agent-net.local/test') {
        return new InMemoryWebSocket(url);
      },
      flushMicrotasks,
      resetHostPeer(deviceId: string) {
        hostLinkReady.delete(deviceId);
        hostSubscribedTopics.delete(deviceId);
      },
      /** The next link-opens never reach the host, as when written to a connection it already dropped. */
      loseNextLinkOpens(count: number) {
        lostLinkOpens = count;
      },
      setHostExtraAcceptCapabilities(deviceId: string, capabilities: string[] | null) {
        if (!capabilities || capabilities.length === 0) {
          hostExtraAcceptCapabilities.delete(deviceId);
        } else {
          hostExtraAcceptCapabilities.set(deviceId, [...capabilities]);
        }
      },
      setHostLinkAcceptDelay(deviceId: string, delayMs: number) {
        if (delayMs <= 0) {
          hostLinkAcceptDelayMs.delete(deviceId);
        } else {
          hostLinkAcceptDelayMs.set(deviceId, delayMs);
        }
      },
      setHostLinkAcceptAttestation(deviceId: string, provider: ((requestId: string) => unknown) | null) {
        if (!provider) {
          hostLinkAcceptAttestation.delete(deviceId);
        } else {
          hostLinkAcceptAttestation.set(deviceId, provider);
        }
      },
      setHoldSocketOpens(hold: boolean) {
        holdSocketOpens = hold;
      },
      releaseHeldSocketOpens() {
        holdSocketOpens = false;
        while (heldSocketOpens.length > 0) {
          heldSocketOpens.shift()!();
        }
      },
      deliverServerFrame(socketIndex: number, envelope: Record<string, unknown>) {
        const sock = sockets[socketIndex];
        if (!sock || sock.closed) return;
        sock.onmessage?.({ data: JSON.stringify(envelope) });
      },
      getHostLinkOpenCount(deviceId: string) {
        return hostLinkOpenCounts.get(deviceId) ?? 0;
      },
      getHostLinkOpenCapabilities(deviceId: string) {
        return hostLinkOpenCapabilities.get(deviceId);
      },
      getHostDroppedBeforeLinkCount() {
        return hostDroppedBeforeLinkCount;
      },
      getHostSubscribedTopics(deviceId: string) {
        return [...(hostSubscribedTopics.get(deviceId) ?? [])].sort();
      },
      setVisibility(next: DocumentVisibilityState) {
        visibilityState = next;
        fakeDocument.dispatchEvent(new Event('visibilitychange'));
      },
      dispatchFreeze() {
        fakeDocument.dispatchEvent(new Event('freeze'));
      },
      dispatchPageHide() {
        fakeWindow.dispatchEvent(new Event('pagehide'));
      },
      dispatchPageShow(persisted: boolean) {
        fakeWindow.dispatchEvent(Object.assign(new Event('pageshow'), { persisted }));
      },
      dispatchOffline() {
        fakeWindow.dispatchEvent(new Event('offline'));
      },
      dispatchOnline() {
        fakeWindow.dispatchEvent(new Event('online'));
      },
      totalActiveListeners() {
        let sum = 0;
        for (const n of winCounts.values()) sum += n;
        for (const n of docCounts.values()) sum += n;
        return sum;
      },
      restore() {
        if (prevWindow === undefined) {
          delete (globalThis as Record<string, unknown>).window;
        } else {
          Object.defineProperty(globalThis, 'window', { value: prevWindow, configurable: true, writable: true });
        }
        if (prevDocument === undefined) {
          delete (globalThis as Record<string, unknown>).document;
        } else {
          Object.defineProperty(globalThis, 'document', { value: prevDocument, configurable: true, writable: true });
        }
        if (prevLocalStorage === undefined) {
          delete (globalThis as Record<string, unknown>).localStorage;
        } else {
          Object.defineProperty(globalThis, 'localStorage', { value: prevLocalStorage, configurable: true, writable: true });
        }
        Object.defineProperty(globalThis, 'WebSocket', { value: prevWebSocket, configurable: true, writable: true });
        globalThis.fetch = prevFetch;
      },
    };
  }

  function makeLiveController() {
    const auth = {
      deviceId: 'web-self',
      deviceName: 'Cindy Web',
      getRegion: () => 'cn' as const,
      getUserId: () => 'user-a',
      getAccessToken: vi.fn(async () => 'tok-live'),
      refreshAccessToken: vi.fn(async () => 'tok-live'),
      getPublicEndpoints: () => ({ agentNetApiBaseUrl: 'https://agent-net.cindy.com.cn' }),
    };
    return new BrowserNaraController(auth as never);
  }

  /**
   * Agent-Net primary whose Device Link frames reach the in-memory host. `createTransport` creates
   * the Agent-Net transport the way AgentNetSocket does; `connected` reports a connection to a peer
   * and `connectFromHost` hands over one the peer dialed, which the socket adopts (reporting its
   * path, as AgentNetSocket.adopt does) or refuses.
   */
  function installFakeAgentNetPrimary(
    env: ReturnType<typeof installInMemoryRelayEnv>,
    controller: BrowserNaraController,
  ) {
      const fakeAnWs = env.createSocket('wss://agent-net.local/primary');
      const wsListeners = new Map<string, Set<(...args: unknown[]) => void>>();
      const emitWs = (event: string, ...args: unknown[]) => {
        for (const fn of [...(wsListeners.get(event) ?? [])]) fn(...args);
      };
      fakeAnWs.onopen = () => emitWs('open');
      fakeAnWs.onmessage = (ev) => emitWs('message', ev.data);
      fakeAnWs.onerror = (err) => emitWs('error', err);
      fakeAnWs.onclose = (ev) => emitWs('close', ev.code, ev.reason);
      const fakeAnSocket = Object.assign(fakeAnWs, {
        on(event: string, fn: (...args: unknown[]) => void) {
          let set = wsListeners.get(event);
          if (!set) {
            set = new Set();
            wsListeners.set(event, set);
          }
          set.add(fn);
          return fakeAnSocket;
        },
        off(event: string, fn: (...args: unknown[]) => void) {
          wsListeners.get(event)?.delete(fn);
          return fakeAnSocket;
        },
        removeAllListeners() {
          wsListeners.clear();
          return fakeAnSocket;
        },
        terminate() {
          fakeAnWs.close(1006, 'terminated');
        },
        useSessions: vi.fn(),
        relayConnected: vi.fn(() => true),
        networkChanged: vi.fn(),
        relayStalled: vi.fn(),
        directStalled: vi.fn(),
        replaceRelayConnection: vi.fn(),
        resetSessionsAfterSuspend: vi.fn(),
        setDuplicateIdentityCooldown: vi.fn(),
        connectSession: vi.fn(async (peer: string) => fakeAnSocket.session(peer) != null),
        pathTo: vi.fn(() => 'direct' as const),
        session: vi.fn(() => null),
        knowsPeer: vi.fn(() => true),
        supports: vi.fn(() => true),
        canConnectSession: vi.fn(() => false),
        peerSnapshot: vi.fn(() => null),
        certificateFor: vi.fn(() => undefined),
      });
    let openOptions: Parameters<typeof AgentNetSocket.openWithBindings>[0] | undefined;
    const openBindingsSpy = vi.spyOn(AgentNetSocket, 'openWithBindings').mockImplementation(async (options) => {
      openOptions = options;
      return fakeAnSocket as unknown as AgentNetSocket;
    });
    (controller.state as unknown as { ensureAgentNetMember: unknown }).ensureAgentNetMember = vi.fn(async () => ({
      api: { certificate: { expiresAt: Date.now() + 72 * 60 * 60_000 }, clockOffsetMs: () => 0 },
      identity: { deviceId: 'web-self', transportPrivateKey: new Uint8Array(32) },
    }));
    return {
      fakeAnSocket,
      openBindingsSpy,
      async createTransport() {
        let transportOptions: TransportOptions | undefined;
        vi.mocked(createBrowserCoreTransport).mockImplementationOnce(async (options) => {
          transportOptions = options;
          return {
            id: 'web-self-key',
            dial: {},
            connect: async () => {
              throw new Error('this browser does not dial in these tests');
            },
            close: async () => undefined,
          };
        });
        const deviceIdOf = (key: string) => key.replace(/-key$/, '');
        let refuseNextDial = false;
        let nextBeforeAdopt: (() => void) | undefined;
        await openOptions!.bindings.createTransport({
          admit: () => true,
          onIncoming: (channel) => {
            if (refuseNextDial) {
              refuseNextDial = false;
              nextBeforeAdopt = undefined;
              return;
            }
            const beforeAdopt = nextBeforeAdopt;
            nextBeforeAdopt = undefined;
            beforeAdopt?.();
            openOptions!.onPathChanged?.(deviceIdOf(channel.remoteId), 'relay');
          },
          relayIdOf: deviceIdOf,
        });
        return {
          connected(deviceId: string) {
            openOptions!.onPathChanged?.(deviceId, 'direct');
          },
          connectedRelay(deviceId: string, opts?: { emitOnlinePresence?: boolean; remoteControlEnabled?: boolean }) {
            openOptions!.onPathChanged?.(deviceId, 'relay');
            if (opts?.emitOnlinePresence) {
              emitWs(
                'message',
                JSON.stringify({
                  v: PROTOCOL_VERSION,
                  kind: 'presence-changed',
                  payload: {
                    deviceId,
                    deviceName: deviceId,
                    platform: 'darwin',
                    appVersion: '0.1.151',
                    online: true,
                    remoteControlEnabled: opts.remoteControlEnabled ?? true,
                    busy: false,
                    lastSeenAt: Date.now(),
                  },
                }),
              );
            }
          },
          disconnected(deviceId: string, opts?: { emitOfflinePresence?: boolean }) {
            if (opts?.emitOfflinePresence) {
              emitWs(
                'message',
                JSON.stringify({
                  v: PROTOCOL_VERSION,
                  kind: 'presence-changed',
                  payload: {
                    deviceId,
                    deviceName: deviceId,
                    platform: 'darwin',
                    appVersion: '0.1.151',
                    online: false,
                    remoteControlEnabled: false,
                    busy: false,
                    lastSeenAt: Date.now(),
                  },
                }),
              );
            }
            openOptions!.onPathChanged?.(deviceId, null);
          },
          connectFromHost(deviceId: string, opts?: { refused?: boolean; reportLostLinkOpenId?: string }) {
            refuseNextDial = opts?.refused === true;
            nextBeforeAdopt = opts?.reportLostLinkOpenId
              ? () => {
                  emitWs(
                    'message',
                    JSON.stringify({
                      v: PROTOCOL_VERSION,
                      kind: 'relay-error',
                      id: opts.reportLostLinkOpenId,
                      payload: {
                        code: 'LINK_OPEN_LOST',
                        message: 'link-open written to a replaced connection',
                        dst: deviceId,
                      },
                    }),
                  );
                }
              : undefined;
            transportOptions!.onIncoming({ remoteId: `${deviceId}-key` } as PeerChannel);
          },
        };
      },
    };
  }

  // Basis: Healthy background tabs (even hidden > 20s while JS timers keep running) must probe
  // without tearing down the live socket, while a silently dead socket is detected by the urgent
  // probe and replaced so invokes succeed.
  // Coverage gap: healthy hidden tab > 20s vs silently dead socket probe recovery.
  // Minimal failing input: healthy socket hidden 25s with active timers (keeps socket); black-holed socket hidden 5s -> probe recovers.
  // Tier: unit
  it('probes on non-suspended foreground return without dropping a healthy socket, and recovers if the socket is silently dead', async () => {
    vi.useFakeTimers();
    const env = installInMemoryRelayEnv('visible');
    const controller = makeLiveController();
    try {
      vi.setSystemTime(new Date('2026-12-01T12:00:00.000Z'));
      await controller.start();
      await env.flushMicrotasks();
      expect(controller.getStatusSnapshot().status).toBe('online');
      expect(env.sockets).toHaveLength(1);

      // Healthy desktop tab hidden for 25s (JS timers keep ticking, no OS suspension): probes without tearing down socket #0
      env.setVisibility('hidden');
      await vi.advanceTimersByTimeAsync(25_000);
      const pingsBeforeReturn = env.sockets[0]!.pings;
      env.setVisibility('visible');
      await vi.advanceTimersByTimeAsync(10);

      expect(env.sockets).toHaveLength(1);
      expect(env.sockets[0]!.closed).toBe(false);
      expect(env.sockets[0]!.pings).toBeGreaterThan(pingsBeforeReturn);
      const ok1 = await controller.invoke<{ socketIndex: number }>('siena', 'local-db:sessions:list', []);
      expect(ok1.socketIndex).toBe(0);

      // Silent black-hole during a brief 5s tab switch: urgent probe receives no pong -> restarts onto socket #1
      env.sockets[0]!.blackhole = true;
      env.setVisibility('hidden');
      await vi.advanceTimersByTimeAsync(5_000);
      env.setVisibility('visible');
      await vi.advanceTimersByTimeAsync(15_000);
      await env.flushMicrotasks();

      expect(env.sockets).toHaveLength(2);
      expect(env.sockets[0]!.closed).toBe(true);
      expect(controller.getStatusSnapshot().status).toBe('online');
      const ok2 = await controller.invoke<{ socketIndex: number }>('siena', 'local-db:sessions:list', []);
      expect(ok2.socketIndex).toBe(1);
    } finally {
      await controller.stop();
      env.restore();
      vi.useRealTimers();
    }
  });

  // Basis: When iOS Safari or OS sleep freezes JS timers for >= 20s, or on document freeze /
  // bfcache pageshow(persisted), WebSockets become half-open while status stays 'online';
  // immediate recovery replaces the dead socket so foreground invokes succeed.
  // Coverage gap: wall-clock suspension jump, document freeze, pageshow(persisted), and paired deduplication.
  // Minimal failing input: wall clock jumps 25s without timer ticks (frozen JS), pageshow(persisted=true) + paired visibilitychange.
  // Tier: unit
  it('immediately recovers a half-open socket after JS suspension, freeze, or persisted pageshow, deduplicating paired events', async () => {
    vi.useFakeTimers();
    const env = installInMemoryRelayEnv('visible');
    const controller = makeLiveController();
    try {
      vi.setSystemTime(new Date('2026-12-01T12:00:00.000Z'));
      await controller.start();
      await env.flushMicrotasks();
      expect(controller.getStatusSnapshot().status).toBe('online');
      expect(env.sockets).toHaveLength(1);

      // Non-persisted initial pageshow must be ignored
      env.dispatchPageShow(false);
      await env.flushMicrotasks();
      expect(env.sockets).toHaveLength(1);

      // Frozen JS suspension (wall clock jumps 25s while iOS Safari suspends timers) -> immediately replaces socket #0
      env.sockets[0]!.blackhole = true;
      env.setVisibility('hidden');
      vi.setSystemTime(Date.now() + 25_000);
      env.setVisibility('visible');
      await env.flushMicrotasks();

      expect(env.sockets).toHaveLength(2);
      expect(env.sockets[0]!.closed).toBe(true);
      expect(controller.getStatusSnapshot().status).toBe('online');
      const res1 = await controller.invoke<{ socketIndex: number }>('siena', 'local-db:sessions:list', []);
      expect(res1.socketIndex).toBe(1);

      // Paired pageshow(persisted=true) right after the same resume must not double-restart
      await vi.advanceTimersByTimeAsync(20);
      env.dispatchPageShow(true);
      await env.flushMicrotasks();
      expect(env.sockets).toHaveLength(2);

      // Bfcache restore: pageshow(persisted=true) followed immediately by visibilitychange(visible)
      await vi.advanceTimersByTimeAsync(10_000);
      env.sockets[1]!.blackhole = true;
      env.dispatchPageHide();
      vi.setSystemTime(Date.now() + 2_000);
      env.dispatchPageShow(true);
      env.setVisibility('visible');
      await env.flushMicrotasks();

      expect(env.sockets).toHaveLength(3);
      expect(env.sockets[1]!.closed).toBe(true);
      const res2 = await controller.invoke<{ socketIndex: number }>('siena', 'local-db:sessions:list', []);
      expect(res2.socketIndex).toBe(2);

      // Reverse order: brief visibility probe immediately followed by pageshow(persisted=true) upgrades to recovery
      await vi.advanceTimersByTimeAsync(10_000);
      env.sockets[2]!.blackhole = true;
      env.setVisibility('hidden');
      await vi.advanceTimersByTimeAsync(3_000);
      env.setVisibility('visible');
      await vi.advanceTimersByTimeAsync(10);
      env.dispatchPageShow(true);
      await env.flushMicrotasks();

      expect(env.sockets).toHaveLength(4);
      expect(env.sockets[2]!.closed).toBe(true);
      const res3 = await controller.invoke<{ socketIndex: number }>('siena', 'local-db:sessions:list', []);
      expect(res3.socketIndex).toBe(3);

      // Explicit Page Lifecycle 'freeze' event also triggers immediate recovery on return
      await vi.advanceTimersByTimeAsync(10_000);
      env.sockets[3]!.blackhole = true;
      env.dispatchFreeze();
      env.setVisibility('visible');
      await env.flushMicrotasks();

      expect(env.sockets).toHaveLength(5);
      expect(env.sockets[3]!.closed).toBe(true);
      const res4 = await controller.invoke<{ socketIndex: number }>('siena', 'local-db:sessions:list', []);
      expect(res4.socketIndex).toBe(4);

      // System wakes while user stays on another tab: first tick detects the >=20s jump and a
      // subsequent normal 5s tick must retain detectedSuspendWhileHidden until foreground return
      await vi.advanceTimersByTimeAsync(10_000);
      env.sockets[4]!.blackhole = true;
      env.setVisibility('hidden');
      vi.setSystemTime(Date.now() + 25_000);
      await vi.advanceTimersByTimeAsync(5_000);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(env.sockets).toHaveLength(5);
      env.setVisibility('visible');
      await env.flushMicrotasks();

      expect(env.sockets).toHaveLength(6);
      expect(env.sockets[4]!.closed).toBe(true);
      const res5 = await controller.invoke<{ socketIndex: number }>('siena', 'local-db:sessions:list', []);
      expect(res5.socketIndex).toBe(5);
    } finally {
      await controller.stop();
      env.restore();
      vi.useRealTimers();
    }
  });

  // Basis: When Agent-Net is the encrypted primary transport, brief tab switches must probe only
  // the relay (leaving WebRTC backoff intact), suspended/offline recovery must replace only the
  // relay uplink without tearing down encrypted sessions, and a reconnecting legacy socket must
  // keep its cooldowns instead of being force-restarted.
  // Coverage gap: Agent-Net WebRTC preservation, replaceRelayConnection, and legacy cooldown handling.
  // Minimal failing input: primaryEncrypted=true with online relayConnected() and a connecting legacy socket.
  // Tier: unit
  it('preserves Agent-Net encrypted sessions, WebRTC backoff on brief switches, and legacy cooldowns during recovery', async () => {
    vi.useFakeTimers();
    const env = installInMemoryRelayEnv('visible');
    const restartPrimarySpy = vi.spyOn(RoutedDeviceLinkClient.prototype, 'restartConnection');
    const controller = makeLiveController();
    try {
      vi.setSystemTime(new Date('2026-12-01T12:00:00.000Z'));
      await controller.start();
      await env.flushMicrotasks();
      expect(controller.getStatusSnapshot().status).toBe('online');

      const fakeAnSocket = {
        relayConnected: vi.fn(() => true),
        networkChanged: vi.fn(),
        relayStalled: vi.fn(),
        directStalled: vi.fn(),
        replaceRelayConnection: vi.fn(),
        resetSessionsAfterSuspend: vi.fn(),
        close: vi.fn(),
      };
      const fakeLegacy = {
        getStatus: vi.fn(() => 'connecting' as const),
        restartConnection: vi.fn(),
        connectNow: vi.fn(),
      };
      const internal = controller.state as unknown as {
        primaryEncrypted: boolean;
        agentNetRefused: boolean;
        agentNetSocket: typeof fakeAnSocket | null;
        routedClient: { legacyConnection: () => typeof fakeLegacy | null } | null;
      };
      internal.primaryEncrypted = true;
      internal.agentNetRefused = false;
      internal.agentNetSocket = fakeAnSocket;
      const legacySpy = vi
        .spyOn(internal.routedClient!, 'legacyConnection')
        .mockReturnValue(fakeLegacy as never);

      // Brief hidden -> visible probes Agent-Net relay ONLY (does NOT reset WebRTC retry backoff via networkChanged)
      env.setVisibility('hidden');
      await vi.advanceTimersByTimeAsync(5_000);
      env.setVisibility('visible');
      expect(fakeAnSocket.relayStalled).toHaveBeenCalledTimes(1);
      expect(fakeAnSocket.networkChanged).not.toHaveBeenCalled();
      expect(fakeAnSocket.resetSessionsAfterSuspend).not.toHaveBeenCalled();
      expect(restartPrimarySpy).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(2_000);
      env.setVisibility('hidden');
      vi.setSystemTime(Date.now() + 25_000);
      env.setVisibility('visible');
      expect(fakeAnSocket.resetSessionsAfterSuspend).toHaveBeenCalledTimes(1);
      expect(fakeAnSocket.resetSessionsAfterSuspend).toHaveBeenLastCalledWith(undefined);
      expect(restartPrimarySpy).not.toHaveBeenCalled();
      expect(fakeAnSocket.close).not.toHaveBeenCalled();
      expect(fakeLegacy.restartConnection).not.toHaveBeenCalled();
      expect(fakeLegacy.connectNow).toHaveBeenCalledWith('foreground-resume', { keepInFlightAttempt: true });

      fakeLegacy.getStatus.mockReturnValue('online' as never);
      await vi.advanceTimersByTimeAsync(2_000);
      env.dispatchOffline();
      await vi.advanceTimersByTimeAsync(1_000);
      env.dispatchOnline();
      expect(fakeAnSocket.resetSessionsAfterSuspend).toHaveBeenCalledTimes(2);
      expect(fakeAnSocket.resetSessionsAfterSuspend).toHaveBeenLastCalledWith({ resetWebRtcBackoff: true });
      expect(restartPrimarySpy).not.toHaveBeenCalled();
      expect(fakeAnSocket.close).not.toHaveBeenCalled();
      expect(fakeLegacy.restartConnection).toHaveBeenCalledWith('network-online');

      await vi.advanceTimersByTimeAsync(2_000);
      env.setVisibility('hidden');
      vi.setSystemTime(Date.now() + 25_000);
      env.setVisibility('visible');
      expect(fakeAnSocket.resetSessionsAfterSuspend).toHaveBeenCalledTimes(3);
      expect(fakeAnSocket.resetSessionsAfterSuspend).toHaveBeenLastCalledWith(undefined);
      const networkChangedBeforeOverlap = fakeAnSocket.networkChanged.mock.calls.length;
      await vi.advanceTimersByTimeAsync(200);
      env.dispatchOffline();
      env.dispatchOnline();
      expect(fakeAnSocket.resetSessionsAfterSuspend).toHaveBeenCalledTimes(3);
      expect(fakeAnSocket.networkChanged).toHaveBeenCalledTimes(networkChangedBeforeOverlap + 1);

      legacySpy.mockRestore();
    } finally {
      await controller.stop();
      restartPrimarySpy.mockRestore();
      env.restore();
      vi.useRealTimers();
    }
  });

  // Basis: Foreground resume wakes ordinary 1006 backoff and 1013 congestion cooldown (explicit user intent)
  // while preserving 4409 duplicate-identity cooldown; automatic browser 'online' wakes ordinary 1006 backoff
  // without bypassing 1013 congestion cooldown.
  // Coverage gap: real reconnect backoff vs 1013 congestion vs 4409 replaced cooldown under foreground and online events.
  // Minimal failing input: 1006 -> visibility/online wake; 1013 -> online honors, visibility wakes; 4409 -> visibility honors.
  // Tier: unit
  it('wakes parked backoff on foreground/online while honoring 1013 on automatic online and 4409 on foreground', async () => {
    vi.useFakeTimers();
    const env = installInMemoryRelayEnv('visible');
    const controller = makeLiveController();
    try {
      vi.setSystemTime(new Date('2026-12-01T12:00:00.000Z'));
      await controller.start();
      await env.flushMicrotasks();
      expect(controller.getStatusSnapshot().status).toBe('online');
      expect(env.sockets).toHaveLength(1);

      // Ordinary 1006 disconnect parks in reconnect backoff -> foreground resume wakes immediately
      env.sockets[0]!.serverClose(1006, 'tcp dropped');
      expect(controller.getStatusSnapshot().status).toBe('connecting');
      env.setVisibility('hidden');
      env.setVisibility('visible');
      await env.flushMicrotasks();
      expect(env.sockets).toHaveLength(2);
      expect(controller.getStatusSnapshot().status).toBe('online');

      // Ordinary 1006 disconnect -> automatic browser 'online' wakes ordinary backoff immediately
      env.sockets[1]!.serverClose(1006, 'network flap');
      expect(controller.getStatusSnapshot().status).toBe('connecting');
      env.dispatchOnline();
      await env.flushMicrotasks();
      expect(env.sockets).toHaveLength(3);
      expect(controller.getStatusSnapshot().status).toBe('online');

      // Relay 1013 congestion close parks in congestion cooldown -> automatic 'online' MUST honor cooldown
      env.sockets[2]!.serverClose(1013, 'inbound backpressure');
      expect(controller.getStatusSnapshot().status).toBe('connecting');
      await vi.advanceTimersByTimeAsync(2_000);
      env.dispatchOnline();
      await env.flushMicrotasks();
      expect(env.sockets).toHaveLength(3);
      expect(controller.getStatusSnapshot().status).toBe('connecting');

      // Explicit user foreground return IS allowed to override 1013 congestion cooldown and reconnect immediately
      env.setVisibility('hidden');
      env.setVisibility('visible');
      await env.flushMicrotasks();
      expect(env.sockets).toHaveLength(4);
      expect(controller.getStatusSnapshot().status).toBe('online');

      // 4409 duplicate-identity replacement cooldown -> foreground return MUST NOT evict the winning session
      env.sockets[3]!.serverClose(4409, 'replaced by another session');
      expect(controller.getStatusSnapshot().status).toBe('connecting');
      expect(controller.getStatusSnapshot().issue?.kind).toBe('replaced');
      await vi.advanceTimersByTimeAsync(2_000);
      env.setVisibility('hidden');
      env.setVisibility('visible');
      await env.flushMicrotasks();
      expect(env.sockets).toHaveLength(4);
      expect(controller.getStatusSnapshot().status).toBe('connecting');
    } finally {
      await controller.stop();
      env.restore();
      vi.useRealTimers();
    }
  });

  // Basis: Confirmed offline -> online must recover a half-open socket, hidden spurious online events
  // must not probe in background, and stop() must remove every lifecycle listener to prevent leaks.
  // Coverage gap: offline -> online recovery, hidden-tab online guard, and stop() cleanup.
  // Minimal failing input: hidden online (ignored), offline -> online on black-holed socket (recovers), stop() -> zero listeners.
  // Tier: unit
  it('recovers after confirmed offline->online, ignores hidden background online hints, and cleans up listeners on stop()', async () => {
    vi.useFakeTimers();
    const env = installInMemoryRelayEnv('visible');
    const controller = makeLiveController();
    try {
      vi.setSystemTime(new Date('2026-12-01T12:00:00.000Z'));
      await controller.start();
      await env.flushMicrotasks();
      expect(env.totalActiveListeners()).toBeGreaterThan(0);
      expect(env.sockets).toHaveLength(1);

      // Spurious 'online' while hidden (without prior 'offline') does not send background probes
      env.setVisibility('hidden');
      env.dispatchOnline();
      vi.advanceTimersByTime(0);
      await env.flushMicrotasks();
      expect(env.sockets[0]!.pings).toBe(0);
      expect(env.sockets).toHaveLength(1);

      // Direct 'online' while visible probes without tearing down a healthy socket
      env.setVisibility('visible');
      vi.advanceTimersByTime(2_000);
      env.dispatchOnline();
      vi.advanceTimersByTime(0);
      await env.flushMicrotasks();
      expect(env.sockets).toHaveLength(1);
      expect(env.sockets[0]!.pings).toBeGreaterThanOrEqual(1);

      // Confirmed offline -> online on a black-holed socket immediately replaces it so invokes succeed
      env.sockets[0]!.blackhole = true;
      env.dispatchOffline();
      vi.advanceTimersByTime(2_000);
      env.dispatchOnline();
      await env.flushMicrotasks();
      expect(env.sockets).toHaveLength(2);
      expect(env.sockets[0]!.closed).toBe(true);
      expect(controller.getStatusSnapshot().status).toBe('online');
      const res = await controller.invoke<{ socketIndex: number }>('siena', 'local-db:sessions:list', []);
      expect(res.socketIndex).toBe(1);

      // stop() removes every listener so subsequent browser events are ignored
      await controller.stop();
      expect(env.totalActiveListeners()).toBe(0);

      env.setVisibility('hidden');
      vi.advanceTimersByTime(30_000);
      env.setVisibility('visible');
      env.dispatchPageShow(true);
      env.dispatchOffline();
      env.dispatchOnline();
      await env.flushMicrotasks();
      expect(env.sockets).toHaveLength(2);
    } finally {
      await controller.stop();
      env.restore();
      vi.useRealTimers();
    }
  });

  // Basis: When Agent-Net is the encrypted primary transport, recoverStaleOnlineConnections()
  // replaces only the relay uplink while keeping controller status === 'online'. If the remote
  // host deactivated this controller while the tab was suspended or offline, keeping cached
  // linkedDevices causes foreground invokes to skip link-open and get dropped by the host until
  // the 30s reliable ACK timeout fires (production 2026-12-01 SYNC_TIMEOUT + SYNC_PEER_RESET).
  // Coverage gap: primaryEncrypted suspended/offline recovery with a linked peer whose host reset
  // its inbound link, concurrent invoke coalescing on re-open, and active topic rehydration.
  // Minimal failing input: primaryEncrypted=true, linked+subscribed peer 'siena', 35s suspended
  // visibility return (and offline->online) while host drops payloads before link-open.
  // Tier: unit
  it('re-opens Agent-Net peer links and rehydrates active topics after suspended resume or offline recovery when host reset link state', async () => {
    vi.useFakeTimers();
    const env = installInMemoryRelayEnv('visible', {
      requireLinkReadyForInvoke: true,
      enableCoreWasm: true,
    });
    const restartPrimarySpy = vi.spyOn(RoutedDeviceLinkClient.prototype, 'restartConnection');
    const controller = makeLiveController();
    const { fakeAnSocket, openBindingsSpy } = installFakeAgentNetPrimary(env, controller);
    const closeSpy = vi.spyOn(fakeAnSocket, 'close');
    try {
      vi.setSystemTime(new Date('2026-12-01T16:38:00.000Z'));
      await controller.start();
      await env.flushMicrotasks();
      expect(controller.getStatusSnapshot().status).toBe('online');
      expect(controller.getStatusSnapshot().primaryEncrypted).toBe(true);

      // 1. Initial link + invoke + subscribe('sessions', 'session:t-1') succeeds over Agent-Net primary
      const initial = await controller.invoke<{ channel: string }>('siena', 'local-db:sessions:list', []);
      expect(initial.channel).toBe('local-db:sessions:list');
      await controller.subscribe('siena', ['sessions', 'session:t-1']);
      expect(env.getHostLinkOpenCount('siena')).toBe(1);
      expect(env.getHostSubscribedTopics('siena')).toEqual(['session:t-1', 'sessions']);
      expect(env.getHostDroppedBeforeLinkCount()).toBe(0);

      // 2. iPhone Safari background suspension (35s wall-clock jump) while Desktop deactivates
      // controller (presence-offline / ACK timeout) and resets inbound link & subscriptions
      env.setVisibility('hidden');
      vi.setSystemTime(Date.now() + 35_000);
      env.resetHostPeer('siena');
      env.setVisibility('visible');

      expect(fakeAnSocket.resetSessionsAfterSuspend).toHaveBeenCalledTimes(1);
      expect(closeSpy).not.toHaveBeenCalled();
      expect(restartPrimarySpy).not.toHaveBeenCalled();
      expect(controller.getStatusSnapshot().status).toBe('online');

      // 3. Concurrent foreground invokes must share ONE fresh link-open (no dropped frames, no timeout)
      // and automatically rehydrate previously subscribed topics ('sessions', 'session:t-1')
      const pList = controller.invoke<{ channel: string }>('siena', 'local-db:sessions:list', [], {
        timeoutMs: 2_000,
      });
      const pMsgs = controller.invoke<{ channel: string }>('siena', 'local-db:messages:list', ['t-1'], {
        timeoutMs: 2_000,
      });
      pList.catch(() => undefined);
      pMsgs.catch(() => undefined);
      await env.flushMicrotasks();
      expect(env.getHostDroppedBeforeLinkCount()).toBe(0);
      expect(env.getHostLinkOpenCount('siena')).toBe(2);
      const [resList, resMsgs] = await Promise.all([pList, pMsgs]);
      expect(resList.channel).toBe('local-db:sessions:list');
      expect(resMsgs.channel).toBe('local-db:messages:list');
      expect(env.getHostSubscribedTopics('siena')).toEqual(['session:t-1', 'sessions']);

      // 4. Unsubscribing 'session:t-1' before a subsequent offline->online recovery must NOT
      // re-subscribe the closed thread; only 'sessions' should be rehydrated
      await controller.unsubscribe('siena', ['session:t-1']);
      expect(env.getHostSubscribedTopics('siena')).toEqual(['sessions']);

      await vi.advanceTimersByTimeAsync(2_000);
      env.dispatchOffline();
      await vi.advanceTimersByTimeAsync(1_000);
      env.resetHostPeer('siena');
      env.dispatchOnline();
      expect(fakeAnSocket.resetSessionsAfterSuspend).toHaveBeenCalledTimes(2);

      const pAfterOnline = controller.invoke<{ channel: string }>('siena', 'local-db:sessions:list', [], {
        timeoutMs: 2_000,
      });
      pAfterOnline.catch(() => undefined);
      await env.flushMicrotasks();
      expect(env.getHostDroppedBeforeLinkCount()).toBe(0);
      expect(env.getHostLinkOpenCount('siena')).toBe(3);
      const resAfterOnline = await pAfterOnline;
      expect(resAfterOnline.channel).toBe('local-db:sessions:list');
      expect(env.getHostSubscribedTopics('siena')).toEqual(['sessions']);
    } finally {
      await controller.stop();
      openBindingsSpy.mockRestore();
      restartPrimarySpy.mockRestore();
      env.restore();
      vi.useRealTimers();
    }
  });

  it('declares unsent inputs when opening a link', async () => {
    vi.useFakeTimers();
    const env = installInMemoryRelayEnv('visible', { requireLinkReadyForInvoke: true });
    const controller = makeLiveController();
    try {
      await controller.start();
      await env.flushMicrotasks();
      await controller.invoke('new-host', 'local-db:sessions:list', []);
      expect(env.getHostLinkOpenCapabilities('new-host')).toContain(CONTROLLER_CAPABILITY_UNSENT_INPUTS_V1);
    } finally {
      await controller.stop();
      env.restore();
      vi.useRealTimers();
    }
  });

  it('declares Orca Worker activity and marks activity pushes only from computers that accepted it', async () => {
    vi.useFakeTimers();
    const env = installInMemoryRelayEnv('visible', { requireLinkReadyForInvoke: true });
    const controller = makeLiveController();
    const pushes: Array<Record<string, unknown>> = [];
    controller.onEvent((ev) => {
      if (ev.type === 'remote-push') pushes.push(ev.data as Record<string, unknown>);
    });
    const deliverActivity = (src: string) =>
      env.deliverServerFrame(0, {
        v: PROTOCOL_VERSION,
        kind: 'push',
        src,
        dst: 'web-self',
        payload: {
          channel: 'local-db:sessions:activity',
          payload: { sessionId: 'worker-1', phase: 'running', compactDetail: '', attention: false },
        },
      });
    try {
      env.setHostExtraAcceptCapabilities('new-host', [CONTROLLER_CAPABILITY_ORCA_WORKER_ACTIVITY_V1]);
      await controller.start();
      await env.flushMicrotasks();
      await controller.invoke('new-host', 'local-db:sessions:list', []);
      await controller.invoke('old-host', 'local-db:sessions:list', []);
      expect(env.getHostLinkOpenCapabilities('new-host')).toContain(CONTROLLER_CAPABILITY_ORCA_WORKER_ACTIVITY_V1);
      expect(env.getHostLinkOpenCapabilities('old-host')).toContain(CONTROLLER_CAPABILITY_ORCA_WORKER_ACTIVITY_V1);

      deliverActivity('new-host');
      deliverActivity('old-host');
      await env.flushMicrotasks();
      expect(pushes).toEqual([
        expect.objectContaining({ deviceId: 'new-host', orcaWorkerActivityHost: true }),
        expect.not.objectContaining({ orcaWorkerActivityHost: expect.anything() }),
      ]);

      env.resetHostPeer('new-host');
      env.deliverServerFrame(0, {
        v: PROTOCOL_VERSION,
        kind: 'link-close',
        src: 'new-host',
        dst: 'web-self',
        payload: { reason: 'revoked' },
      });
      await env.flushMicrotasks();
      pushes.length = 0;
      deliverActivity('new-host');
      await env.flushMicrotasks();
      expect(pushes).toEqual([expect.not.objectContaining({ orcaWorkerActivityHost: expect.anything() })]);
    } finally {
      env.setHostExtraAcceptCapabilities('new-host', null);
      await controller.stop();
      env.restore();
      vi.useRealTimers();
    }
  });

  // Basis: Transient peer resets (link-close transport-timeout, PEER_RESET invoke failure) must
  // invalidate cached link state, re-open the peer link, and rehydrate active topics; permanent
  // link-close (revoked) must drop rehydration topics and must NOT auto-reopen.
  // Coverage gap: transient vs permanent link-close and PEER_RESET cache invalidation on BrowserNaraController.
  // Minimal failing input: inbound link-close(transport-timeout) vs link-close(revoked), and PEER_RESET error on invoke.
  // Tier: unit
  it('re-opens and rehydrates on transient link-close/PEER_RESET while never auto-reopening after revoked link-close', async () => {
    vi.useFakeTimers();
    const env = installInMemoryRelayEnv('visible', { requireLinkReadyForInvoke: true });
    const controller = makeLiveController();
    try {
      vi.setSystemTime(new Date('2026-12-01T16:40:00.000Z'));
      await controller.start();
      await env.flushMicrotasks();

      await controller.invoke('siena', 'local-db:sessions:list', []);
      await controller.subscribe('siena', ['sessions', 'session:t-2']);
      expect(env.getHostLinkOpenCount('siena')).toBe(1);
      expect(env.getHostSubscribedTopics('siena')).toEqual(['session:t-2', 'sessions']);

      // 1. Transient link-close(transport-timeout) from Desktop resets link -> controller proactively
      // re-opens and rehydrates ['sessions', 'session:t-2'] without waiting for a 30s heartbeat
      env.resetHostPeer('siena');
      env.deliverServerFrame(0, {
        v: PROTOCOL_VERSION,
        kind: 'link-close',
        src: 'siena',
        dst: 'web-self',
        payload: { reason: 'transport-timeout' },
      });
      await env.flushMicrotasks();
      expect(env.getHostLinkOpenCount('siena')).toBe(2);
      expect(env.getHostSubscribedTopics('siena')).toEqual(['session:t-2', 'sessions']);

      // 2. PEER_RESET error on invoke invalidates cached link so next invoke immediately re-opens
      // and rehydrates active topics with zero dropped frames
      const internal = controller.state as unknown as {
        client: { invoke: (...args: unknown[]) => Promise<unknown> };
      };
      env.resetHostPeer('siena');
      const invokeOnceSpy = vi
        .spyOn(internal.client, 'invoke')
        .mockRejectedValueOnce(Object.assign(new Error('peer reset'), { code: 'PEER_RESET' }));
      await expect(controller.invoke('siena', 'local-db:sessions:list', [])).rejects.toMatchObject({
        code: 'PEER_RESET',
      });
      invokeOnceSpy.mockRestore();

      const recovered = await controller.invoke<{ channel: string }>('siena', 'local-db:sessions:list', []);
      await env.flushMicrotasks();
      expect(recovered.channel).toBe('local-db:sessions:list');
      expect(env.getHostLinkOpenCount('siena')).toBe(3);
      expect(env.getHostDroppedBeforeLinkCount()).toBe(0);
      expect(env.getHostSubscribedTopics('siena')).toEqual(['session:t-2', 'sessions']);

      // 3. Permanent link-close(revoked) clears rehydration topics and must NOT auto-reopen
      env.resetHostPeer('siena');
      env.deliverServerFrame(0, {
        v: PROTOCOL_VERSION,
        kind: 'link-close',
        src: 'siena',
        dst: 'web-self',
        payload: { reason: 'revoked' },
      });
      await env.flushMicrotasks();
      expect(env.getHostLinkOpenCount('siena')).toBe(3);
      expect(env.getHostSubscribedTopics('siena')).toEqual([]);
    } finally {
      await controller.stop();
      env.restore();
      vi.useRealTimers();
    }
  });

  // Basis: Subscriptions that trigger a relink must still be tracked for subsequent recoveries,
  // transiently failed topic restorations must retry on the next healthy link use, and a permanent
  // close during connectSession() must abort before sending a stale link-open.
  // Coverage gap: subscribe-triggered relink tracking, restore retry after transient error, and
  // mid-connectSession close cancellation.
  // Minimal failing input: needsLinkRecovery()=true during subscribe(), one-shot BACKPRESSURE on
  // restore subscribe, and link-close(revoked) while connectSession() is pending.
  // Tier: unit
  it('tracks subscribe-triggered relinks, retries failed topic restores on next healthy use, and cancels superseded connectSession opens', async () => {
    vi.useFakeTimers();
    const env = installInMemoryRelayEnv('visible', {
      requireLinkReadyForInvoke: true,
      enableCoreWasm: true,
    });
    const controller = makeLiveController();
    const { fakeAnSocket, openBindingsSpy } = installFakeAgentNetPrimary(env, controller);
    const internal = controller.state as unknown as {
      client: {
        needsLinkRecovery: (id: string) => boolean;
        invoke: (...args: unknown[]) => Promise<unknown>;
      };
    };
    try {
      vi.setSystemTime(new Date('2026-12-01T16:45:00.000Z'));
      await controller.start();
      await env.flushMicrotasks();

      // 1. Initial link established, then client reports needsLinkRecovery(true) right before subscribe()
      await controller.invoke('siena', 'local-db:sessions:list', []);
      env.resetHostPeer('siena');
      const needsRecoverySpy = vi
        .spyOn(internal.client, 'needsLinkRecovery')
        .mockReturnValueOnce(true)
        .mockReturnValueOnce(true);
      await controller.subscribe('siena', ['sessions', 'session:t-3']);
      needsRecoverySpy.mockRestore();
      expect(env.getHostLinkOpenCount('siena')).toBe(2);
      expect(env.getHostSubscribedTopics('siena')).toEqual(['session:t-3', 'sessions']);

      // 2. Subsequent suspended recovery restores ['session:t-3', 'sessions']; if that restore
      // fails transiently (BACKPRESSURE), the next healthy invoke retries and restores them
      env.setVisibility('hidden');
      vi.setSystemTime(Date.now() + 35_000);
      env.resetHostPeer('siena');
      env.setVisibility('visible');

      const realInvoke = internal.client.invoke.bind(internal.client);
      let failOneSubscribe = true;
      const invokeSpy = vi.spyOn(internal.client, 'invoke').mockImplementation((...args: unknown[]) => {
        const payload = args[1] as { channel?: string } | undefined;
        if (failOneSubscribe && payload?.channel === 'device-link:subscribe') {
          failOneSubscribe = false;
          return Promise.reject(Object.assign(new Error('backpressure'), { code: 'BACKPRESSURE' }));
        }
        return realInvoke(...args);
      });
      await controller.invoke('siena', 'local-db:sessions:list', []);
      await env.flushMicrotasks();
      expect(env.getHostLinkOpenCount('siena')).toBe(3);
      // Restore subscribe failed once, so host does not have topics yet
      expect(env.getHostSubscribedTopics('siena')).toEqual([]);

      // Next healthy invoke retries pending rehydration topics without sending another link-open
      await controller.invoke('siena', 'local-db:sessions:list', []);
      await env.flushMicrotasks();
      invokeSpy.mockRestore();
      expect(env.getHostLinkOpenCount('siena')).toBe(3);
      expect(env.getHostSubscribedTopics('siena')).toEqual(['session:t-3', 'sessions']);

      // 3. Session reopen arriving while ensureLink() is awaiting connectSession() must reuse the
      // in-flight open instead of bumping peerLinkEpochs and aborting the caller's invoke
      const reopenCb = fakeAnSocket.useSessions.mock.calls[0]?.[0] as
        | { handlers?: (peer: string) => { onBroken?: (code: string) => void } }
        | undefined;
      expect(reopenCb?.handlers).toBeTypeOf('function');

      const makeFakeSession = () => ({
        closedReason: null as string | null,
        open: vi.fn(async () => ({ appVersion: '0.1.151', allowlistHash: 'session-hash' })),
        request: vi.fn(async (channel: string) => ({
          ok: true,
          result: { ok: true, result: { channel } },
        })),
        close: vi.fn(),
        cancelRequest: vi.fn(),
        bufferedAmount: 0,
      });

      const session1 = makeFakeSession();
      fakeAnSocket.session.mockImplementation((peer: string) => (peer === 'sess-peer' ? session1 : null));
      const sessHandlers1 = reopenCb!.handlers!('sess-peer');
      await expect(
        controller.invoke<{ channel: string }>('sess-peer', 'local-db:sessions:list', []),
      ).resolves.toEqual({ channel: 'local-db:sessions:list' });
      expect(session1.open).toHaveBeenCalledTimes(1);

      // Old session drops -> outboundLost becomes true; caller starts invoke() awaiting connectSession()
      fakeAnSocket.session.mockImplementation(() => null);
      sessHandlers1.onBroken?.('DEVICE_OFFLINE');

      let releaseReopenConnect!: (v: boolean) => void;
      fakeAnSocket.connectSession.mockImplementationOnce(
        () =>
          new Promise<boolean>((resolve) => {
            releaseReopenConnect = resolve;
          }),
      );
      const pendingInvoke = controller.invoke<{ channel: string }>('sess-peer', 'local-db:sessions:list', []);
      await Promise.resolve();
      // New session arrives while connectSession() is still pending -> AgentNetSessionLinks.handlers()
      // triggers reopenLink('sess-peer') on microtask; in-flight ensureLink must be reused, not canceled
      const session2 = makeFakeSession();
      fakeAnSocket.session.mockImplementation((peer: string) => (peer === 'sess-peer' ? session2 : null));
      reopenCb!.handlers!('sess-peer');
      await Promise.resolve();
      await Promise.resolve();
      releaseReopenConnect(true);
      await env.flushMicrotasks();
      await expect(pendingInvoke).resolves.toEqual({ channel: 'local-db:sessions:list' });
      expect(session2.open).toHaveBeenCalledTimes(1);
      fakeAnSocket.session.mockImplementation(() => null);

      // 4. Permanent link-close(revoked) while connectSession() is pending cancels before link-open
      // with ACCESS_REVOKED (matching post-commit invalidation classification).
      env.resetHostPeer('siena');
      await vi.advanceTimersByTimeAsync(2_000);
      env.setVisibility('hidden');
      vi.setSystemTime(Date.now() + 35_000);
      env.setVisibility('visible');

      let releaseConnect!: (v: boolean) => void;
      fakeAnSocket.connectSession.mockImplementationOnce(
        () =>
          new Promise<boolean>((resolve) => {
            releaseConnect = resolve;
          }),
      );
      const pendingOpen = controller.ensureLink('siena');
      await Promise.resolve();
      // Permanent close arrives while connectSession() is still awaiting
      env.deliverServerFrame(0, {
        v: PROTOCOL_VERSION,
        kind: 'link-close',
        src: 'siena',
        dst: 'web-self',
        payload: { reason: 'revoked' },
      });
      releaseConnect(true);
      await expect(pendingOpen).rejects.toMatchObject({ code: 'ACCESS_REVOKED' });
      // No stale link-open was sent on the wire
      expect(env.getHostLinkOpenCount('siena')).toBe(3);

      // 4b. Offline presence arriving while connectSession() is pending:
      // - Confirmed offline peer (`!supports`): rejects with DEVICE_OFFLINE.
      // - Agent-Net peer still online in the directory (`knowsPeer && supports`, e.g. synthetic
      //   presence(false) from an initial dialOnline timeout): rejects with LINK_NOT_OPEN instead
      //   of misreporting an online runner as DEVICE_OFFLINE.
      fakeAnSocket.supports.mockImplementation((peer: string) => peer !== 'offline-dial-peer');
      let releaseOfflineConnect!: (v: boolean) => void;
      fakeAnSocket.connectSession.mockImplementationOnce(
        () =>
          new Promise<boolean>((resolve) => {
            releaseOfflineConnect = resolve;
          }),
      );
      const pendingOfflineOpen = controller.ensureLink('offline-dial-peer');
      await Promise.resolve();
      env.deliverServerFrame(0, {
        v: PROTOCOL_VERSION,
        kind: 'presence-changed',
        payload: {
          deviceId: 'offline-dial-peer',
          online: false,
          remoteControlEnabled: true,
        },
      });
      releaseOfflineConnect(false);
      await expect(pendingOfflineOpen).rejects.toMatchObject({ code: 'DEVICE_OFFLINE' });
      expect(env.getHostLinkOpenCount('offline-dial-peer')).toBe(0);

      let releaseDialTimeoutConnect!: (v: boolean) => void;
      fakeAnSocket.connectSession.mockImplementationOnce(
        () =>
          new Promise<boolean>((resolve) => {
            releaseDialTimeoutConnect = resolve;
          }),
      );
      const pendingDialTimeoutOpen = controller.ensureLink('online-dial-timeout-peer');
      await Promise.resolve();
      env.deliverServerFrame(0, {
        v: PROTOCOL_VERSION,
        kind: 'presence-changed',
        payload: {
          deviceId: 'online-dial-timeout-peer',
          online: false,
          remoteControlEnabled: true,
        },
      });
      releaseDialTimeoutConnect(false);
      await expect(pendingDialTimeoutOpen).rejects.toMatchObject({ code: 'LINK_NOT_OPEN' });
      expect(env.getHostLinkOpenCount('online-dial-timeout-peer')).toBe(0);
      fakeAnSocket.supports.mockImplementation(() => true);

      // 5. closeDevice() during an in-flight client.openLink() (e.g. routeSessionPeers.sessionWait)
      // undoes the stray open via closeLink() and rejects with LINK_NOT_OPEN
      const clientWithOpenClose = internal.client as unknown as {
        openLink: (...args: unknown[]) => Promise<unknown>;
        closeLink: (...args: unknown[]) => void;
      };
      let resolveDelayedOpen!: (v: unknown) => void;
      const delayedOpenSpy = vi
        .spyOn(clientWithOpenClose, 'openLink')
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              resolveDelayedOpen = resolve;
            }),
        );
      const closeLinkSpy = vi.spyOn(clientWithOpenClose, 'closeLink');
      const delayedOpenPromise = controller.ensureLink('siena');
      await Promise.resolve();
      await Promise.resolve();
      await controller.closeDevice('siena');
      closeLinkSpy.mockClear();
      resolveDelayedOpen({ appVersion: '0.1.151', allowlistHash: 'test-hash' });
      await expect(delayedOpenPromise).rejects.toMatchObject({ code: 'LINK_NOT_OPEN' });
      expect(closeLinkSpy).toHaveBeenCalledWith('siena', 'user', 'outbound');
      delayedOpenSpy.mockRestore();
      closeLinkSpy.mockRestore();

      // 6. closeDevice() while a subscribe() / rehydrate is yielding on await ensureLink() aborts
      // via beforeDispatch so device-link:subscribe is never sent for the closed peer
      await controller.invoke('siena', 'local-db:sessions:list', []);
      env.resetHostPeer('siena');
      const subPromise = controller.subscribe('siena', ['sessions', 'session:t-4']);
      // Yield right before invoke's beforeDispatch runs by closing synchronously after subscribe starts
      await controller.closeDevice('siena');
      await expect(subPromise).rejects.toMatchObject({ code: 'LINK_NOT_OPEN' });
      await env.flushMicrotasks();
      expect(env.getHostSubscribedTopics('siena')).toEqual([]);
    } finally {
      await controller.stop();
      openBindingsSpy.mockRestore();
      env.restore();
      vi.useRealTimers();
    }
  });

  // Basis: production 2026-12-01T21:42Z (build d40ee05cb4, already with #64): after an iPhone
  // Safari resume, the fresh link-open went out on the Agent-Net connection Desktop had dropped while
  // the tab was suspended. Desktop re-dialed, received only reliable frames (34 x "dropping reliable
  // payload before link is ready" over 28s) and no link-open until the 30s request timed out, so the
  // sync failed with SYNC_TIMEOUT.
  // Coverage gap: the #64 tests deliver every link-open; none loses one with its connection.
  // Minimal failing input: the first link-open after resume is lost; the host then re-dials and
  // its connection replaces ours while the controller waits for the link-accept.
  // Tier: unit
  it('re-sends an unanswered link-open only when the peer replaces the Agent-Net connection it went out on', async () => {
    // Connection age (performance.now) follows the fake clock, as it follows real time in production.
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'setImmediate', 'clearImmediate', 'Date', 'performance'],
    });
    const env = installInMemoryRelayEnv('visible', {
      requireLinkReadyForInvoke: true,
      enableCoreWasm: true,
    });
    const controller = makeLiveController();
    const { fakeAnSocket, openBindingsSpy, createTransport } = installFakeAgentNetPrimary(env, controller);
    try {
      vi.setSystemTime(new Date('2026-12-01T21:40:00.000Z'));
      await controller.start();
      await env.flushMicrotasks();
      expect(controller.getStatusSnapshot().primaryEncrypted).toBe(true);
      const transport = await createTransport();
      await controller.invoke('siena', 'local-db:sessions:list', []);
      expect(env.getHostLinkOpenCount('siena')).toBe(1);
      transport.connected('siena');
      // The connection has been up for a while before the tab is suspended.
      await vi.advanceTimersByTimeAsync(10_000);

      env.setVisibility('hidden');
      vi.setSystemTime(Date.now() + 90_000);
      env.resetHostPeer('siena');
      env.setVisibility('visible');
      env.loseNextLinkOpens(1);
      let settled: { channel: string } | Error | undefined;
      void controller
        .invoke<{ channel: string }>('siena', 'local-db:sessions:list', [])
        .then((value) => (settled = value), (error: Error) => (settled = error));
      // Covers the wait for an Agent-Net session on a fresh connection before the link-open goes out.
      await vi.advanceTimersByTimeAsync(2_000);
      expect(settled).toBeUndefined();

      // Neither a dial the socket refuses nor another peer's connection replaces this one.
      transport.connectFromHost('siena', { refused: true });
      transport.connectFromHost('other-runner');
      await vi.advanceTimersByTimeAsync(2_000);
      expect(settled).toBeUndefined();
      expect(env.getHostLinkOpenCount('siena')).toBe(1);

      transport.connectFromHost('siena');
      await vi.advanceTimersByTimeAsync(2_000);
      // Well inside the 30s link-open request timeout.
      expect(settled).toMatchObject({ channel: 'local-db:sessions:list' });
      expect(env.getHostLinkOpenCount('siena')).toBe(2);
      expect(env.getHostDroppedBeforeLinkCount()).toBe(0);

      // On a connection younger than the session grace the link-open waits for routing and goes out
      // on whichever connection is current, so replacing that one sends no second handshake.
      env.setVisibility('hidden');
      vi.setSystemTime(Date.now() + 90_000);
      env.resetHostPeer('siena');
      env.setVisibility('visible');
      fakeAnSocket.pathTo.mockReturnValue('relay' as 'direct');
      const onFreshConnection = controller.invoke<{ channel: string }>('siena', 'local-db:sessions:list', []);
      await vi.advanceTimersByTimeAsync(100);
      transport.connectFromHost('siena');
      await vi.advanceTimersByTimeAsync(5_000);
      await expect(onFreshConnection).resolves.toMatchObject({ channel: 'local-db:sessions:list' });
      expect(env.getHostLinkOpenCount('siena')).toBe(3);
    } finally {
      await controller.stop();
      openBindingsSpy.mockRestore();
      env.restore();
      vi.useRealTimers();
    }
  });

  // Basis: production 2026-12-02T02:29Z (build 0d5affb06f, iPhone Safari visibility:visible) and
  // 2026-12-02T01:58Z (Chrome tab:leader): ensureLink() called client.openLink() immediately while
  // the primary relay or restarted legacy compatibility connection was still `connecting`, failing
  // in ~2.3s with NOT_CONNECTED ~0.9s before the peer connected.
  // Coverage gap: prior foreground-resume tests flushed reconnect microtasks before calling invoke();
  // none invoked ensureLink() while primary or legacy-probe connections were mid-reconnect.
  // Minimal failing input: call ensureLink() immediately while primary (or legacy probe after
  // foreground resume) is `connecting`, then complete the connection or Agent-Net peer path.
  // Tier: unit
  it('waits for reconnecting primary or legacy-probe links before openLink, waking early when Agent-Net connects', async () => {
    vi.useFakeTimers();

    // 1. Non-encrypted primary relay mid-reconnect after foreground resume waits for online instead of NOT_CONNECTED.
    const env1 = installInMemoryRelayEnv('visible');
    const controller1 = makeLiveController();
    try {
      vi.setSystemTime(new Date('2026-12-02T02:29:00.000Z'));
      await controller1.start();
      await env1.flushMicrotasks();
      expect(controller1.getStatusSnapshot().status).toBe('online');

      env1.setVisibility('hidden');
      vi.setSystemTime(Date.now() + 90_000);
      env1.setVisibility('visible');
      // Immediately after restartConnections('foreground-resume'), status is 'connecting'.
      expect(controller1.getStatusSnapshot().status).not.toBe('online');

      const invokePromise = controller1.invoke<{ channel: string }>('siena', 'local-db:sessions:list', []);
      await env1.flushMicrotasks();
      await expect(invokePromise).resolves.toMatchObject({ channel: 'local-db:sessions:list', socketIndex: 1 });
      expect(controller1.getStatusSnapshot().status).toBe('online');
    } finally {
      await controller1.stop();
      env1.restore();
    }

    // 2. Real legacy-relay reconnect scenarios with Agent-Net primary online.
    const env2 = installInMemoryRelayEnv('visible', {
      requireLinkReadyForInvoke: true,
      enableCoreWasm: true,
    });
    const controller2 = makeLiveController();
    const { fakeAnSocket, openBindingsSpy, createTransport } = installFakeAgentNetPrimary(env2, controller2);
    try {
      vi.setSystemTime(new Date('2026-12-02T02:29:26.000Z'));
      await controller2.start();
      await env2.flushMicrotasks();
      expect(controller2.getStatusSnapshot().primaryEncrypted).toBe(true);
      const transport = await createTransport();
      const routed = (controller2.state as unknown as {
        routedClient: {
          connectionFor: (id: string) => unknown;
          legacyConnection: () => {
            getStatus: () => string;
            restartConnection: (reason?: string) => void;
            waitUntilOnline: (ms?: number) => Promise<void>;
          } | null;
        } | null;
      }).routedClient!;
      const legacy = routed.legacyConnection()!;
      expect(legacy.getStatus()).toBe('online');

      // 2a. Probe-legacy peer (`knowsPeer && !supports`) while legacy is genuinely reconnecting:
      // waits and wakes early as soon as Agent-Net connects the peer, opening on primary.
      env2.setHoldSocketOpens(true);
      legacy.restartConnection('foreground-resume');
      expect(legacy.getStatus()).not.toBe('online');

      let peerSupported = false;
      fakeAnSocket.supports.mockImplementation(() => peerSupported);
      fakeAnSocket.connectSession.mockResolvedValueOnce(false);
      const legacyWaitSpy = vi.spyOn(legacy, 'waitUntilOnline');

      let settled: { channel: string } | Error | undefined;
      void controller2
        .invoke<{ channel: string }>('siena', 'local-db:sessions:list', [])
        .then((v) => (settled = v), (e: Error) => (settled = e));
      await vi.advanceTimersByTimeAsync(500);
      expect(legacyWaitSpy).toHaveBeenCalledTimes(1);
      expect(settled).toBeUndefined();

      // 900ms later Agent-Net connects to `siena` while legacy is still connecting: wakes early and opens on primary.
      peerSupported = true;
      transport.connected('siena');
      await vi.advanceTimersByTimeAsync(2_000);
      await env2.flushMicrotasks();
      expect(settled).toMatchObject({ channel: 'local-db:sessions:list' });
      expect(env2.getHostLinkOpenCount('siena')).toBe(1);

      // 2b. Legacy-routed peer (`knowsPeer === false`) whose Agent-Net session arrives while
      // legacy stays reconnecting wakes immediately and completes over the Agent-Net session.
      const useSessionsArg = fakeAnSocket.useSessions.mock.calls.at(-1)?.[0] as
        | { handlers: (peer: string) => unknown }
        | undefined;
      expect(useSessionsArg).toBeDefined();
      fakeAnSocket.knowsPeer.mockImplementation((peer: string) => peer !== 'legacy-upgrade');
      fakeAnSocket.supports.mockImplementation((peer: string) => peer !== 'legacy-upgrade');
      fakeAnSocket.connectSession.mockResolvedValueOnce(false);
      let upgradeSession: Record<string, unknown> | null = null;
      fakeAnSocket.session.mockImplementation((peer: string) => (peer === 'legacy-upgrade' ? upgradeSession : null));
      legacyWaitSpy.mockClear();

      let upgradeSettled: { channel: string } | Error | undefined;
      void controller2
        .invoke<{ channel: string }>('legacy-upgrade', 'local-db:sessions:list', [])
        .then((v) => (upgradeSettled = v), (e: Error) => (upgradeSettled = e));
      await vi.advanceTimersByTimeAsync(500);
      expect(legacyWaitSpy).toHaveBeenCalledTimes(1);
      expect(upgradeSettled).toBeUndefined();

      upgradeSession = {
        closedReason: null,
        open: vi.fn(async () => ({ appVersion: '0.1.151', allowlistHash: 'session-hash' })),
        request: vi.fn(async (channel: string) => ({
          ok: true,
          result: { ok: true, result: { channel } },
        })),
        close: vi.fn(),
        cancelRequest: vi.fn(),
        bufferedAmount: 0,
      };
      useSessionsArg!.handlers('legacy-upgrade');
      await env2.flushMicrotasks();
      expect(upgradeSettled).toEqual({ channel: 'local-db:sessions:list' });
      expect(upgradeSession.open).toHaveBeenCalledTimes(1);

      // 2c. A peer initially unknown to Agent-Net (waiting on legacy) that Agent-Net subsequently
      // discovers and connects to (without a session) wakes immediately and opens on primary.
      let discoveredOnAn = false;
      fakeAnSocket.knowsPeer.mockImplementation((peer: string) =>
        peer === 'late-an-discovery' ? discoveredOnAn : true,
      );
      fakeAnSocket.supports.mockImplementation((peer: string) =>
        peer === 'late-an-discovery' ? discoveredOnAn : true,
      );
      fakeAnSocket.session.mockImplementation(() => null);
      fakeAnSocket.connectSession.mockResolvedValueOnce(false);
      legacyWaitSpy.mockClear();

      let discSettled: unknown;
      void controller2
        .ensureLink('late-an-discovery')
        .then((v) => (discSettled = v), (e) => (discSettled = e));
      await vi.advanceTimersByTimeAsync(100);
      expect(legacyWaitSpy).toHaveBeenCalledTimes(1);
      expect(discSettled).toBeUndefined();

      discoveredOnAn = true;
      transport.connected('late-an-discovery');
      await vi.advanceTimersByTimeAsync(2_000);
      await env2.flushMicrotasks();
      expect(discSettled).toMatchObject({ appVersion: expect.any(String) });

      // 2d. Bring legacy online, cache a REMOTE_DISABLED denial on legacy (probe carrier), then
      // restart legacy: openLink fails immediately with REMOTE_DISABLED without waiting 5s.
      env2.releaseHeldSocketOpens();
      await env2.flushMicrotasks();
      expect(legacy.getStatus()).toBe('online');
      const legacySockIdx = env2.sockets.length - 1;
      env2.deliverServerFrame(legacySockIdx, {
        v: PROTOCOL_VERSION,
        kind: 'presence-changed',
        payload: {
          deviceId: 'disabled-probe-peer',
          online: true,
          remoteControlEnabled: false,
        },
      });
      await env2.flushMicrotasks();

      env2.setHoldSocketOpens(true);
      legacy.restartConnection('foreground-resume');
      expect(legacy.getStatus()).not.toBe('online');
      fakeAnSocket.knowsPeer.mockImplementation(() => true);
      fakeAnSocket.supports.mockImplementation((peer: string) => peer !== 'disabled-probe-peer');
      fakeAnSocket.connectSession.mockResolvedValueOnce(false);
      legacyWaitSpy.mockClear();
      await expect(controller2.ensureLink('disabled-probe-peer')).rejects.toMatchObject({ code: 'REMOTE_DISABLED' });
      expect(legacyWaitSpy).not.toHaveBeenCalled();

      // 2e. A peer genuinely pinned to legacy (`legacyRoutes`) whose Agent-Net path flips
      // `supports()` true WITHOUT a session must keep waiting on legacy until legacy comes online,
      // and must send its retried `link-open` over the reconnected legacy socket.
      env2.releaseHeldSocketOpens();
      await env2.flushMicrotasks();
      expect(legacy.getStatus()).toBe('online');
      fakeAnSocket.knowsPeer.mockImplementation((peer: string) => peer !== 'legacy-pinned');
      fakeAnSocket.supports.mockImplementation((peer: string) => peer !== 'legacy-pinned');
      fakeAnSocket.connectSession.mockResolvedValueOnce(false);
      await controller2.ensureLink('legacy-pinned');
      expect(routed.connectionFor('legacy-pinned')).toBe(legacy);
      const opensBeforePinnedReconnect = env2.getHostLinkOpenCount('legacy-pinned');

      // Invalidate link and hold legacy's reconnect socket.
      env2.resetHostPeer('legacy-pinned');
      env2.setHoldSocketOpens(true);
      legacy.restartConnection('foreground-resume');
      (controller2.state as unknown as { invalidateAllPeerLinks: (opts: { preserveTopics: boolean }) => void }).invalidateAllPeerLinks({
        preserveTopics: false,
      });
      expect(legacy.getStatus()).not.toBe('online');

      let pinnedSupported = false;
      fakeAnSocket.knowsPeer.mockImplementation((peer: string) => peer !== 'legacy-pinned');
      fakeAnSocket.supports.mockImplementation((peer: string) =>
        peer === 'legacy-pinned' ? pinnedSupported : true,
      );
      fakeAnSocket.connectSession.mockResolvedValueOnce(false);
      legacyWaitSpy.mockClear();

      let pinnedSettled: unknown;
      void controller2
        .ensureLink('legacy-pinned')
        .then((v) => (pinnedSettled = v), (e) => (pinnedSettled = e));
      await vi.advanceTimersByTimeAsync(100);
      expect(legacyWaitSpy).toHaveBeenCalledTimes(1);
      expect(pinnedSettled).toBeUndefined();

      // Agent-Net path appears without a session: must keep waiting on legacy.
      pinnedSupported = true;
      transport.connected('legacy-pinned');
      await env2.flushMicrotasks();
      expect(pinnedSettled).toBeUndefined();
      expect(env2.getHostLinkOpenCount('legacy-pinned')).toBe(opensBeforePinnedReconnect);

      // Once legacy finishes reconnecting, ensureLink sends link-open on the reconnected legacy socket.
      const legacyReconnectSockIdx = env2.sockets.length - 1;
      const legacyReconnectSendSpy = vi.spyOn(env2.sockets[legacyReconnectSockIdx]!, 'send');
      env2.releaseHeldSocketOpens();
      await vi.advanceTimersByTimeAsync(2_000);
      await env2.flushMicrotasks();
      expect(pinnedSettled).toMatchObject({ appVersion: expect.any(String) });
      expect(
        legacyReconnectSendSpy.mock.calls.some(([raw]) => {
          const env = JSON.parse(String(raw)) as { kind?: string; dst?: string };
          return env.kind === 'link-open' && env.dst === 'legacy-pinned';
        }),
      ).toBe(true);
      legacyReconnectSendSpy.mockRestore();

      legacyWaitSpy.mockRestore();
    } finally {
      await controller2.stop();
      openBindingsSpy.mockRestore();
      env2.restore();
      vi.useRealTimers();
    }
  });

  // Basis: production 2026-12-02T06:01Z and 2026-12-02T06:28Z (build 5d9962d4bb, iPhone Safari
  // visibility:visible): Desktop hit its 30s reliable ACK timeout and reset `receiveReady = false`
  // while iPhone returned without triggering `observedSuspend >= 20s`, leaving `linkedDevices`
  // cached. Desktop's incoming redial replaced the stale Agent-Net peer channel silently (no
  // offline presence), and `noteAgentNetConnectionReplaced` only notified in-flight link-opens,
  // so queued reliable invokes were dropped as before-link for 30s until `SYNC_TIMEOUT`.
  // Coverage gap: prior replaced-connection test (#85) invalidated `linkedDevices` via a 90s
  // hidden suspend so a link-open was already in flight; none tested a replacement arriving while
  // `linkedDevices` stayed cached or a double-bounce replacement while reliable invokes were queued.
  // Minimal failing input: establish link + subscribe, reset host peer without controller suspend
  // invalidation, queue invoke, then trigger host incoming redial (and a second bounce <4s later).
  // Tier: unit
  it('re-opens a cached Device-Link control link when a host redial replaces the Agent-Net connection', async () => {
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'setImmediate', 'clearImmediate', 'Date', 'performance'],
    });
    const env = installInMemoryRelayEnv('visible', {
      requireLinkReadyForInvoke: true,
      enableCoreWasm: true,
      reliableTransport: true,
    });
    const controller = makeLiveController();
    const { fakeAnSocket, openBindingsSpy, createTransport } = installFakeAgentNetPrimary(env, controller);
    try {
      vi.setSystemTime(new Date('2026-12-02T06:27:14.000Z'));
      await controller.start();
      await env.flushMicrotasks();
      expect(controller.getStatusSnapshot().primaryEncrypted).toBe(true);
      const transport = await createTransport();

      // 1. Establish initial link & topic subscription on primary Agent-Net Device-Link transport.
      await controller.subscribe('siena', ['sessions']);
      await controller.invoke('siena', 'local-db:sessions:list', []);
      expect(env.getHostLinkOpenCount('siena')).toBe(1);
      expect(env.getHostSubscribedTopics('siena')).toEqual(['sessions']);
      transport.connected('siena');
      await vi.advanceTimersByTimeAsync(10_000);

      // 2. Host resets peer link (receiveReady = false) while controller retains cached link
      // (simulating iPhone Safari returning without a >=20s JS freeze gap).
      env.resetHostPeer('siena');
      expect(env.getHostSubscribedTopics('siena')).toEqual([]);

      let settled1: { channel: string } | Error | undefined;
      void controller
        .invoke<{ channel: string }>('siena', 'local-db:sessions:list', [])
        .then((value) => (settled1 = value), (error: Error) => (settled1 = error));
      await vi.advanceTimersByTimeAsync(500);
      // Invoke was written without a fresh link-open and dropped by the reset host.
      expect(settled1).toBeUndefined();
      expect(env.getHostLinkOpenCount('siena')).toBe(1);
      expect(env.getHostDroppedBeforeLinkCount()).toBeGreaterThan(0);

      // 3. Host redials and replaces the Agent-Net connection: controller immediately re-opens
      // the link, allowing the queued invoke to resolve well within the 30s timeout and
      // rehydrating preserved subscriptions.
      transport.connectFromHost('siena');
      await vi.advanceTimersByTimeAsync(5_000);
      expect(env.getHostLinkOpenCount('siena')).toBe(2);
      expect(settled1).toMatchObject({ channel: 'local-db:sessions:list' });
      expect(env.getHostSubscribedTopics('siena')).toEqual(['sessions']);

      // 4. Double-bounce (<4s) while reliable invokes are queued: first replacement's link-open
      // is lost, second replacement 500ms later still re-sends link-open on the fresh connection.
      await vi.advanceTimersByTimeAsync(10_000);
      env.resetHostPeer('siena');
      let settled2: { channel: string } | Error | undefined;
      void controller
        .invoke<{ channel: string }>('siena', 'local-db:sessions:list', [])
        .then((value) => (settled2 = value), (error: Error) => (settled2 = error));
      await vi.advanceTimersByTimeAsync(500);
      expect(settled2).toBeUndefined();

      env.loseNextLinkOpens(1);
      transport.connectFromHost('siena');
      await vi.advanceTimersByTimeAsync(500);
      expect(settled2).toBeUndefined();
      // Second replacement arrives within AGENT_NET_SESSION_GRACE_MS (500ms < 4000ms).
      transport.connectFromHost('siena');
      await vi.advanceTimersByTimeAsync(5_000);
      expect(env.getHostLinkOpenCount('siena')).toBe(3);
      expect(settled2).toMatchObject({ channel: 'local-db:sessions:list' });

      // 4b. Idle cached peer on a direct path without session support: recovery writes link-open
      // after the 1.5s direct session grace (<4s); an in-place relay->direct path upgrade on that
      // same channel must preserve the connection identity so a subsequent redial still resends.
      await vi.advanceTimersByTimeAsync(10_000);
      env.resetHostPeer('siena');
      fakeAnSocket.pathTo.mockReturnValue('direct');
      env.loseNextLinkOpens(1);
      transport.connectFromHost('siena');
      // Advance past the 1.5s direct session grace so the recovery link-open is written and lost.
      await vi.advanceTimersByTimeAsync(2_000);
      expect(env.getHostLinkOpenCount('siena')).toBe(3);
      // In-place path upgrade (relay -> direct) on the SAME connection must not change its ID.
      transport.connected('siena');
      await vi.advanceTimersByTimeAsync(100);
      // Peer redials again at 2.1s (<4s): the lost recovery link-open must be resent immediately.
      transport.connectFromHost('siena');
      await vi.advanceTimersByTimeAsync(2_000);
      expect(env.getHostLinkOpenCount('siena')).toBe(4);
      const afterDirectRecovery = await controller.invoke<{ channel: string }>(
        'siena',
        'local-db:sessions:list',
        [],
      );
      expect(afterDirectRecovery).toMatchObject({ channel: 'local-db:sessions:list' });

      // 4c. Legacy-to-Agent-Net handoff: openLink starts on legacy probe, receives agent-net-node-v2,
      // promotes the same attempt to primary Agent-Net, loses that primary link-open on carrier
      // replacement, and resends on the new Agent-Net connection instead of timing out.
      fakeAnSocket.knowsPeer.mockImplementation((peer: string) => peer !== 'promoted-peer');
      fakeAnSocket.supports.mockImplementation((peer: string) => peer !== 'promoted-peer');
      env.setHostExtraAcceptCapabilities('promoted-peer', ['agent-net-node-v2']);
      transport.connected('promoted-peer');
      await vi.advanceTimersByTimeAsync(5_000);
      let promotedSettled: unknown;
      // Legacy probe accept succeeds, then promoted primary link-open is dropped on the old carrier.
      const originalSend = fakeAnSocket.send.bind(fakeAnSocket);
      let dropNextPrimaryPromoteOpen = true;
      fakeAnSocket.send = (text: string) => {
        if (
          dropNextPrimaryPromoteOpen &&
          text.includes('"link-open"') &&
          text.includes('"promoted-peer"')
        ) {
          dropNextPrimaryPromoteOpen = false;
          env.loseNextLinkOpens(1);
        }
        originalSend(text);
      };
      try {
        void controller
          .ensureLink('promoted-peer')
          .then((v) => (promotedSettled = v), (e) => (promotedSettled = e));
        // Advance past legacy probe accept + openOnPrimary wait so the promoted primary link-open goes out and is lost.
        await vi.advanceTimersByTimeAsync(4_500);
        expect(promotedSettled).toBeUndefined();
        // Host redials replacing the Agent-Net carrier onto which the promoted link-open was written.
        transport.connectFromHost('promoted-peer');
        await vi.advanceTimersByTimeAsync(2_000);
        expect(promotedSettled).toMatchObject({ appVersion: '0.1.151' });
      } finally {
        fakeAnSocket.send = originalSend;
        env.setHostExtraAcceptCapabilities('promoted-peer', null);
        fakeAnSocket.knowsPeer.mockImplementation(() => true);
        fakeAnSocket.supports.mockImplementation(() => true);
      }

      // 4d. Consecutive carrier replacements (3 carriers): both the initial recovery link-open AND
      // its first retry are lost on replaced carriers; the third carrier must still resend and succeed.
      await vi.advanceTimersByTimeAsync(10_000);
      env.resetHostPeer('siena');
      const opensBeforeTriple = env.getHostLinkOpenCount('siena');
      let settledTriple: { channel: string } | Error | undefined;
      void controller
        .invoke<{ channel: string }>('siena', 'local-db:sessions:list', [])
        .then((v) => (settledTriple = v), (e: Error) => (settledTriple = e));
      await vi.advanceTimersByTimeAsync(500);
      expect(settledTriple).toBeUndefined();
      // Lose both the 1st replacement link-open AND the 2nd replacement's retry link-open.
      env.loseNextLinkOpens(2);
      transport.connectFromHost('siena');
      await vi.advanceTimersByTimeAsync(500);
      transport.connectFromHost('siena');
      await vi.advanceTimersByTimeAsync(500);
      expect(settledTriple).toBeUndefined();
      // 3rd replacement must still be tracked within the original 30s deadline and succeed.
      transport.connectFromHost('siena');
      await vi.advanceTimersByTimeAsync(5_000);
      expect(env.getHostLinkOpenCount('siena')).toBe(opensBeforeTriple + 1);
      expect(settledTriple).toMatchObject({ channel: 'local-db:sessions:list' });

      // 4e. Delayed host `link-close(transport-timeout)` arriving while redial recovery is awaiting
      // its link-accept must coalesce into the in-flight recovery instead of failing joined callers.
      await vi.advanceTimersByTimeAsync(10_000);
      env.resetHostPeer('siena');
      const opensBeforeCoalesce = env.getHostLinkOpenCount('siena');
      fakeAnSocket.pathTo.mockReturnValue('direct');
      transport.connectFromHost('siena');
      // Join the in-flight redial recovery before the 1.5s direct session grace finishes.
      let joinedResult: { channel: string } | Error | undefined;
      void controller
        .invoke<{ channel: string }>('siena', 'local-db:sessions:list', [])
        .then((v) => (joinedResult = v), (e: Error) => (joinedResult = e));
      await vi.advanceTimersByTimeAsync(200);
      // Host's delayed transport-timeout notice arrives mid-recovery.
      env.sockets[0]!.onmessage?.({
        data: JSON.stringify({
          v: PROTOCOL_VERSION,
          kind: 'link-close',
          src: 'siena',
          dst: 'web-self',
          payload: { reason: 'transport-timeout' },
        }),
      });
      await vi.advanceTimersByTimeAsync(2_000);
      expect(env.getHostLinkOpenCount('siena')).toBe(opensBeforeCoalesce + 1);
      expect(joinedResult).toMatchObject({ channel: 'local-db:sessions:list' });

      // 4f. Lost link-open + host `link-close(transport-timeout)` WITHOUT another carrier
      // replacement: because the link-open was already dispatched, the timeout notice must trigger
      // an in-place resend within the same ensureLink promise instead of stranding the handshake.
      await vi.advanceTimersByTimeAsync(10_000);
      env.resetHostPeer('siena');
      const opensBeforeResetRetry = env.getHostLinkOpenCount('siena');
      env.loseNextLinkOpens(1);
      transport.connectFromHost('siena');
      let resetJoined: { channel: string } | Error | undefined;
      void controller
        .invoke<{ channel: string }>('siena', 'local-db:sessions:list', [])
        .then((v) => (resetJoined = v), (e: Error) => (resetJoined = e));
      // Advance past the 1.5s direct session grace so the first link-open is written and lost.
      await vi.advanceTimersByTimeAsync(2_000);
      expect(resetJoined).toBeUndefined();
      expect(env.getHostLinkOpenCount('siena')).toBe(opensBeforeResetRetry);
      // Host sends link-close(transport-timeout) with no further carrier replacement.
      env.sockets[0]!.onmessage?.({
        data: JSON.stringify({
          v: PROTOCOL_VERSION,
          kind: 'link-close',
          src: 'siena',
          dst: 'web-self',
          payload: { reason: 'transport-timeout' },
        }),
      });
      await vi.advanceTimersByTimeAsync(2_000);
      expect(env.getHostLinkOpenCount('siena')).toBe(opensBeforeResetRetry + 1);
      expect(resetJoined).toMatchObject({ channel: 'local-db:sessions:list' });

      // 4g. Session grace waits count against the original 30s handshake budget: after two lost
      // handshakes and a third replacement at 29.5s, the third link-open must never go out past 30s.
      await vi.advanceTimersByTimeAsync(10_000);
      env.resetHostPeer('siena');
      const opensBeforeBudget = env.getHostLinkOpenCount('siena');
      env.loseNextLinkOpens(4);
      fakeAnSocket.pathTo.mockReturnValue('direct');
      transport.connectFromHost('siena');
      let budgetResult: unknown;
      void controller
        .ensureLink('siena')
        .then((v) => (budgetResult = v), (e) => (budgetResult = e));
      // 1st link-open dispatched after 1.5s grace and lost.
      await vi.advanceTimersByTimeAsync(2_000);
      // 2nd carrier at t=2.0s; 2nd link-open dispatched at t=3.5s and lost.
      transport.connectFromHost('siena');
      await vi.advanceTimersByTimeAsync(27_500);
      // Now at t=29.5s (500ms remaining < 1500ms direct session grace): 3rd carrier arrives.
      transport.connectFromHost('siena');
      await vi.advanceTimersByTimeAsync(3_000);
      expect(budgetResult).toBeInstanceOf(Error);
      expect(env.getHostLinkOpenCount('siena')).toBe(opensBeforeBudget);
      // Restore link cleanly for subsequent guardrail checks.
      await controller.ensureLink('siena');

      // 4h. Failed Agent-Net session dial must fall through to Device-Link after one bounded wait
      // instead of spinning in waitForSessionRouteWithinBudget.
      fakeAnSocket.canConnectSession.mockImplementation((peer: string) => peer === 'dial-fail-peer');
      let dialFailCalls = 0;
      fakeAnSocket.connectSession.mockImplementation(async (peer: string) => {
        if (peer !== 'dial-fail-peer') return true;
        dialFailCalls += 1;
        await new Promise((resolve) => setTimeout(resolve, 250));
        return false;
      });
      try {
        const dialFailOpen = controller.ensureLink('dial-fail-peer');
        await vi.advanceTimersByTimeAsync(2_000);
        await expect(dialFailOpen).resolves.toMatchObject({ appVersion: '0.1.151' });
        // ensureLink calls connectSession once + sessionWait's connectFirst at most once (never loops).
        expect(dialFailCalls).toBeLessThanOrEqual(2);
      } finally {
        fakeAnSocket.canConnectSession.mockReturnValue(false);
        fakeAnSocket.connectSession.mockImplementation(async () => true);
      }

      // 4i. Delayed link-accept for the first link-open remains eligible after a transient
      // `link-close(transport-timeout)` triggers a resend whose own link-open is lost.
      await vi.advanceTimersByTimeAsync(10_000);
      env.resetHostPeer('siena');
      let capturedFirstOpenId: string | null = null;
      const origSendForDelayedAccept = fakeAnSocket.send.bind(fakeAnSocket);
      let holdFirstOpen = true;
      fakeAnSocket.send = (text: string) => {
        if (holdFirstOpen && text.includes('"link-open"') && text.includes('"siena"')) {
          holdFirstOpen = false;
          const parsed = JSON.parse(text) as { id?: string };
          capturedFirstOpenId = parsed.id ?? null;
          env.loseNextLinkOpens(1);
        }
        origSendForDelayedAccept(text);
      };
      try {
        transport.connectFromHost('siena');
        let delayedAcceptResult: unknown;
        void controller
          .ensureLink('siena')
          .then((v) => (delayedAcceptResult = v), (e) => (delayedAcceptResult = e));
        // Advance past direct 1.5s grace so 1st link-open is sent and held.
        await vi.advanceTimersByTimeAsync(2_000);
        expect(capturedFirstOpenId).toBeTruthy();
        expect(delayedAcceptResult).toBeUndefined();
        // Transient reset triggers a 2nd link-open whose own frame is lost.
        env.loseNextLinkOpens(1);
        env.sockets[0]!.onmessage?.({
          data: JSON.stringify({
            v: PROTOCOL_VERSION,
            kind: 'link-close',
            src: 'siena',
            dst: 'web-self',
            payload: { reason: 'transport-timeout' },
          }),
        });
        await vi.advanceTimersByTimeAsync(100);
        expect(delayedAcceptResult).toBeUndefined();
        // Now the delayed link-accept for the 1st link-open arrives: ensureLink must succeed.
        env.sockets[0]!.onmessage?.({
          data: JSON.stringify({
            v: PROTOCOL_VERSION,
            kind: 'link-accept',
            id: capturedFirstOpenId,
            src: 'siena',
            dst: 'web-self',
            payload: {
              appVersion: '0.1.151',
              allowlistHash: 'test-hash',
              capabilities: ['reliable-transport-v1'],
              transportStreamId: 'host-stream-siena',
              transportBaseSeq: 1,
            },
          }),
        });
        await env.flushMicrotasks();
        expect(delayedAcceptResult).toMatchObject({ appVersion: '0.1.151' });
      } finally {
        fakeAnSocket.send = origSendForDelayedAccept;
      }
      // Reset synthetic 4i host/queue state cleanly before subsequent checks.
      await controller.closeDevice('siena');
      await controller.ensureLink('siena');

      // 4i-2. Buffered link-accept from a REPLACED carrier must NOT prematurely satisfy recovery
      // during the replacement channel's session grace before a fresh link-open is sent.
      await vi.advanceTimersByTimeAsync(10_000);
      env.resetHostPeer('siena');
      let replacedOpenId: string | null = null;
      const origSendForReplacedAccept = fakeAnSocket.send.bind(fakeAnSocket);
      let holdReplacedOpen = true;
      fakeAnSocket.send = (text: string) => {
        if (holdReplacedOpen && text.includes('"link-open"') && text.includes('"siena"')) {
          holdReplacedOpen = false;
          const parsed = JSON.parse(text) as { id?: string };
          replacedOpenId = parsed.id ?? null;
          env.loseNextLinkOpens(1);
        }
        origSendForReplacedAccept(text);
      };
      try {
        transport.connectFromHost('siena');
        let replacedAcceptResult: unknown;
        void controller
          .ensureLink('siena')
          .then((v) => (replacedAcceptResult = v), (e) => (replacedAcceptResult = e));
        // Advance past direct 1.5s grace so 1st link-open is written on carrier #1.
        await vi.advanceTimersByTimeAsync(2_000);
        expect(replacedOpenId).toBeTruthy();
        expect(replacedAcceptResult).toBeUndefined();
        // Host redials (carrier #2): carrier #1 is now replaced and recovery enters 1.5s grace.
        transport.connectFromHost('siena');
        await vi.advanceTimersByTimeAsync(200);
        // Buffered accept from retired carrier #1 arrives mid-grace: must be ignored!
        env.sockets[0]!.onmessage?.({
          data: JSON.stringify({
            v: PROTOCOL_VERSION,
            kind: 'link-accept',
            id: replacedOpenId,
            src: 'siena',
            dst: 'web-self',
            payload: {
              appVersion: '0.1.151',
              allowlistHash: 'stale-retired-carrier',
              capabilities: ['reliable-transport-v1'],
              transportStreamId: 'host-stream-siena',
              transportBaseSeq: 1,
            },
          }),
        });
        await env.flushMicrotasks();
        expect(replacedAcceptResult).toBeUndefined();
        // After carrier #2's session grace finishes, fresh link-open succeeds with the live host.
        await vi.advanceTimersByTimeAsync(2_000);
        expect(replacedAcceptResult).toMatchObject({ allowlistHash: 'test-hash' });
      } finally {
        fakeAnSocket.send = origSendForReplacedAccept;
      }

      // 4i-3. After a transient `transport-timeout` triggers a retry (removing attempt #1's
      // watcher), a subsequent host redial retires carrier #1: a delayed accept for attempt #1
      // arriving during carrier #2's session grace must STILL be ignored via peerConnectionId.
      await vi.advanceTimersByTimeAsync(10_000);
      env.resetHostPeer('siena');
      let retainedFirstId: string | null = null;
      const origSendForRetained = fakeAnSocket.send.bind(fakeAnSocket);
      let holdRetainedFirst = true;
      fakeAnSocket.send = (text: string) => {
        if (holdRetainedFirst && text.includes('"link-open"') && text.includes('"siena"')) {
          holdRetainedFirst = false;
          const parsed = JSON.parse(text) as { id?: string };
          retainedFirstId = parsed.id ?? null;
          env.loseNextLinkOpens(1);
        }
        origSendForRetained(text);
      };
      try {
        transport.connectFromHost('siena');
        let retainedResult: unknown;
        void controller
          .ensureLink('siena')
          .then((v) => (retainedResult = v), (e) => (retainedResult = e));
        await vi.advanceTimersByTimeAsync(2_000);
        expect(retainedFirstId).toBeTruthy();
        // Transient reset triggers retry #2 on the same carrier (whose frame is also lost).
        env.loseNextLinkOpens(1);
        env.sockets[0]!.onmessage?.({
          data: JSON.stringify({
            v: PROTOCOL_VERSION,
            kind: 'link-close',
            src: 'siena',
            dst: 'web-self',
            payload: { reason: 'transport-timeout' },
          }),
        });
        await vi.advanceTimersByTimeAsync(100);
        // Now host redials, replacing carrier #1 with carrier #2.
        transport.connectFromHost('siena');
        await vi.advanceTimersByTimeAsync(200);
        // Delayed accept for attempt #1 arrives during carrier #2's grace: must NOT resolve!
        env.sockets[0]!.onmessage?.({
          data: JSON.stringify({
            v: PROTOCOL_VERSION,
            kind: 'link-accept',
            id: retainedFirstId,
            src: 'siena',
            dst: 'web-self',
            payload: {
              appVersion: '0.1.151',
              allowlistHash: 'stale-after-timeout-and-replace',
              capabilities: ['reliable-transport-v1'],
              transportStreamId: 'host-stream-siena',
              transportBaseSeq: 1,
            },
          }),
        });
        await env.flushMicrotasks();
        expect(retainedResult).toBeUndefined();
        // Carrier #2's fresh link-open completes cleanly after grace.
        await vi.advanceTimersByTimeAsync(2_000);
        expect(retainedResult).toMatchObject({ allowlistHash: 'test-hash' });
      } finally {
        fakeAnSocket.send = origSendForRetained;
      }

      // 4k. A link-open queued on AgentNetSocket before any peer channel exists binds to the
      // first adopted channel, so replacing that channel still triggers a resend.
      env.resetHostPeer('queued-open-peer');
      env.loseNextLinkOpens(1);
      let queuedResult: unknown;
      void controller
        .ensureLink('queued-open-peer')
        .then((v) => (queuedResult = v), (e) => (queuedResult = e));
      await env.flushMicrotasks();
      // First channel is adopted after link-open was already queued via socket.send.
      transport.connected('queued-open-peer');
      await vi.advanceTimersByTimeAsync(200);
      expect(queuedResult).toBeUndefined();
      // Replacing that first adopted channel must match its connectionId and resend link-open.
      transport.connectFromHost('queued-open-peer');
      await vi.advanceTimersByTimeAsync(2_000);
      expect(queuedResult).toMatchObject({ appVersion: '0.1.151' });

      // 4j. A legacy-to-Agent-Net promotion that enters openOnPrimary near the end of the 30s
      // handshake budget strictly enforces the monotonic deadline — even if the wall clock moves
      // backward and an Agent-Net session appears right after timeout.
      await vi.advanceTimersByTimeAsync(10_000);
      env.resetHostPeer('budget-promo');
      fakeAnSocket.knowsPeer.mockImplementation((peer: string) => peer !== 'budget-promo');
      fakeAnSocket.supports.mockImplementation((peer: string) => peer !== 'budget-promo');
      env.setHostExtraAcceptCapabilities('budget-promo', ['agent-net-node-v2']);
      env.setHostLinkAcceptDelay('budget-promo', 29_000);
      const lateSessionOpen = vi.fn(async () => ({ appVersion: '0.1.151', allowlistHash: 'late-session' }));
      const wallClockBeforeRollback = Date.now();
      try {
        let promoBudgetResult: unknown;
        void controller
          .ensureLink('budget-promo')
          .then((v) => (promoBudgetResult = v), (e) => (promoBudgetResult = e));
        // Legacy probe accepts at t=29.0s, entering openOnPrimary's 3s session grace wait with
        // only 1.0s left in the 30s monotonic budget.
        await vi.advanceTimersByTimeAsync(29_200);
        expect(promoBudgetResult).toBeUndefined();
        // Roll the wall clock backward while openOnPrimary is waiting: monotonic deadline must
        // still fire at t=30s without letting a post-timeout session or primary open run.
        vi.setSystemTime(Date.now() - 60_000);
        await vi.advanceTimersByTimeAsync(1_000);
        expect(promoBudgetResult).toMatchObject({ code: 'INVOKE_TIMEOUT' });
        // Install an Agent-Net session right after timeout (still inside the 3s grace window from
        // t=29.0s) and advance past the grace window: neither session.open nor primary link-open
        // may fire.
        fakeAnSocket.session.mockImplementation((peer: string) =>
          peer === 'budget-promo'
            ? ({
                closedReason: null,
                open: lateSessionOpen,
                request: vi.fn(async () => ({ ok: true, result: { ok: true, result: {} } })),
                push: vi.fn(),
                close: vi.fn(),
                bufferedAmount: 0,
              } as never)
            : null,
        );
        const opensAtTimeout = env.getHostLinkOpenCount('budget-promo');
        await vi.advanceTimersByTimeAsync(4_000);
        expect(env.getHostLinkOpenCount('budget-promo')).toBe(opensAtTimeout);
        expect(lateSessionOpen).not.toHaveBeenCalled();
      } finally {
        vi.setSystemTime(wallClockBeforeRollback + 34_200);
        fakeAnSocket.session.mockReturnValue(null);
        env.setHostLinkAcceptDelay('budget-promo', 0);
        env.setHostExtraAcceptCapabilities('budget-promo', null);
        fakeAnSocket.knowsPeer.mockImplementation(() => true);
        fakeAnSocket.supports.mockImplementation(() => true);
      }

      // 4k. If system sleep advances wall time past the 30s budget while performance.now() is
      // paused during openOnPrimary, waking must reject with INVOKE_TIMEOUT without sending a
      // late primary link-open.
      await vi.advanceTimersByTimeAsync(10_000);
      env.resetHostPeer('sleep-promo');
      fakeAnSocket.knowsPeer.mockImplementation((peer: string) => peer !== 'sleep-promo');
      fakeAnSocket.supports.mockImplementation((peer: string) => peer !== 'sleep-promo');
      env.setHostExtraAcceptCapabilities('sleep-promo', ['agent-net-node-v2']);
      const sleepPromoPrimaryOpens: string[] = [];
      const origSendForSleepPromo = fakeAnSocket.send.bind(fakeAnSocket);
      fakeAnSocket.send = (text: string) => {
        if (text.includes('"link-open"') && text.includes('"sleep-promo"')) {
          sleepPromoPrimaryOpens.push(text);
        }
        origSendForSleepPromo(text);
      };
      try {
        let sleepPromoResult: unknown;
        void controller
          .ensureLink('sleep-promo')
          .then((v) => (sleepPromoResult = v), (e) => (sleepPromoResult = e));
        // Legacy probe accepts immediately and enters openOnPrimary's 3s session wait.
        await vi.advanceTimersByTimeAsync(200);
        expect(sleepPromoPrimaryOpens).toHaveLength(0);
        // Simulate 60s system sleep (wall clock advances 60s without advancing monotonic timers).
        vi.setSystemTime(Date.now() + 60_000);
        await vi.advanceTimersByTimeAsync(200);
        expect(sleepPromoResult).toMatchObject({ code: 'INVOKE_TIMEOUT' });
        expect(sleepPromoPrimaryOpens).toHaveLength(0);
      } finally {
        fakeAnSocket.send = origSendForSleepPromo;
        env.setHostExtraAcceptCapabilities('sleep-promo', null);
        fakeAnSocket.knowsPeer.mockImplementation(() => true);
        fakeAnSocket.supports.mockImplementation(() => true);
      }

      // 4l. Disconnecting and immediately manually relinking during a legacy-to-Agent-Net
      // promotion wait must keep the canceled promotion from dispatching a duplicate link-open.
      await vi.advanceTimersByTimeAsync(10_000);
      env.resetHostPeer('promo-cancel');
      fakeAnSocket.knowsPeer.mockImplementation((peer: string) => peer !== 'promo-cancel');
      fakeAnSocket.supports.mockImplementation((peer: string) => peer !== 'promo-cancel');
      env.setHostExtraAcceptCapabilities('promo-cancel', ['agent-net-node-v2']);
      const primaryOpensForPromoCancel: string[] = [];
      const origSendForPromoCancel = fakeAnSocket.send.bind(fakeAnSocket);
      fakeAnSocket.send = (text: string) => {
        if (text.includes('"link-open"') && text.includes('"promo-cancel"')) {
          primaryOpensForPromoCancel.push(text);
        }
        origSendForPromoCancel(text);
      };
      try {
        const canceledPromo = controller.ensureLink('promo-cancel');
        canceledPromo.catch(() => undefined);
        // Legacy probe accepts immediately, entering openOnPrimary's 3s session wait.
        await vi.advanceTimersByTimeAsync(200);
        expect(primaryOpensForPromoCancel).toHaveLength(0);
        // User disconnects, then immediately manually relinks (clearing explicitlyClosedPeers).
        await controller.closeDevice('promo-cancel');
        const manualAfterPromo = controller.ensureLink('promo-cancel');
        await vi.advanceTimersByTimeAsync(4_000);
        await expect(manualAfterPromo).resolves.toMatchObject({ appVersion: '0.1.151' });
        await expect(canceledPromo).rejects.toMatchObject({ code: 'LINK_NOT_OPEN' });
        // Only the manual relink may dispatch on primary; the canceled promotion must not.
        expect(primaryOpensForPromoCancel).toHaveLength(1);
      } finally {
        fakeAnSocket.send = origSendForPromoCancel;
        env.setHostExtraAcceptCapabilities('promo-cancel', null);
        fakeAnSocket.knowsPeer.mockImplementation(() => true);
        fakeAnSocket.supports.mockImplementation(() => true);
      }

      // 4m. Closing a primary link and manually reconnecting over legacy leaves a stale close flag
      // on the unused primary transport; a later automatic recovery that promotes back to primary
      // must succeed and restore subscriptions instead of rejecting with LINK_NOT_OPEN.
      await vi.advanceTimersByTimeAsync(10_000);
      env.resetHostPeer('promo-stale-close');
      try {
        await controller.ensureLink('promo-stale-close');
        await controller.closeDevice('promo-stale-close');
        // Peer now connects via legacy (no agent-net-node-v2 yet); manual relink clears controller
        // explicit-close state while primary retains its old outboundExplicitlyClosed flag.
        fakeAnSocket.knowsPeer.mockImplementation((peer: string) => peer !== 'promo-stale-close');
        fakeAnSocket.supports.mockImplementation((peer: string) => peer !== 'promo-stale-close');
        await controller.ensureLink('promo-stale-close');
        await controller.subscribe('promo-stale-close', ['sessions']);
        expect(env.getHostSubscribedTopics('promo-stale-close')).toEqual(['sessions']);
        // Peer advertises Agent-Net again and legacy emits transient transport-timeout -> auto
        // recovery promotes to primary and must restore ['sessions'].
        env.setHostExtraAcceptCapabilities('promo-stale-close', ['agent-net-node-v2']);
        env.resetHostPeer('promo-stale-close');
        const legacySockIdx = env.sockets.findIndex(
          (sock) => !sock.closed && !sock.url.includes('agent-net'),
        );
        expect(legacySockIdx).toBeGreaterThanOrEqual(0);
        env.deliverServerFrame(legacySockIdx, {
          v: PROTOCOL_VERSION,
          kind: 'link-close',
          src: 'promo-stale-close',
          dst: 'web-self',
          payload: { reason: 'transport-timeout' },
        });
        await vi.advanceTimersByTimeAsync(5_000);
        expect(env.getHostSubscribedTopics('promo-stale-close')).toEqual(['sessions']);
      } finally {
        env.setHostExtraAcceptCapabilities('promo-stale-close', null);
        fakeAnSocket.knowsPeer.mockImplementation(() => true);
        fakeAnSocket.supports.mockImplementation(() => true);
      }

      // 5. Guardrails: never reopen explicitly closed peers, unlinked peers, or peers with
      // remoteControlEnabled=false — including disconnecting while a redial reopen is waiting in
      // sessionWait, even if the user manually reconnects before the grace period finishes.
      transport.connected('never-linked');
      await vi.advanceTimersByTimeAsync(5_000);
      transport.connectFromHost('never-linked');
      await vi.advanceTimersByTimeAsync(1_000);
      expect(env.getHostLinkOpenCount('never-linked')).toBe(0);

      // Start redial recovery (waiting in 1.5s sessionWait), then disconnect and immediately
      // reconnect manually: only the new manual ensureLink may send a single link-open.
      await vi.advanceTimersByTimeAsync(10_000);
      env.resetHostPeer('siena');
      const opensBeforeCloseAndRelink = env.getHostLinkOpenCount('siena');
      transport.connectFromHost('siena');
      await vi.advanceTimersByTimeAsync(200);
      await controller.closeDevice('siena');
      const manualRelink = controller.ensureLink('siena');
      await vi.advanceTimersByTimeAsync(3_000);
      await expect(manualRelink).resolves.toMatchObject({ appVersion: '0.1.151' });
      expect(env.getHostLinkOpenCount('siena')).toBe(opensBeforeCloseAndRelink + 1);

      // Start redial recovery (waiting in 1.5s sessionWait), then explicitly disconnect before it sends.
      await vi.advanceTimersByTimeAsync(10_000);
      env.resetHostPeer('siena');
      const opensBeforeCloseMidWait = env.getHostLinkOpenCount('siena');
      transport.connectFromHost('siena');
      await vi.advanceTimersByTimeAsync(200);
      await controller.closeDevice('siena');
      // Advance well past sessionWait: zero link-open may be sent after explicit disconnect.
      await vi.advanceTimersByTimeAsync(5_000);
      expect(env.getHostLinkOpenCount('siena')).toBe(opensBeforeCloseMidWait);
      transport.connectFromHost('siena');
      await vi.advanceTimersByTimeAsync(2_000);
      expect(env.getHostLinkOpenCount('siena')).toBe(opensBeforeCloseMidWait);

      // Re-link another peer, then mark remoteControlEnabled=false via presence; replacement must
      // not send a stray link-open.
      await controller.ensureLink('disabled-peer');
      transport.connected('disabled-peer');
      await vi.advanceTimersByTimeAsync(5_000);
      const opensBeforeDisable = env.getHostLinkOpenCount('disabled-peer');
      env.sockets[0]!.onmessage?.({
        data: JSON.stringify({
          v: PROTOCOL_VERSION,
          kind: 'presence-changed',
          payload: {
            deviceId: 'disabled-peer',
            deviceName: 'Disabled',
            platform: 'darwin',
            appVersion: '0.9.0',
            online: true,
            remoteControlEnabled: false,
            busy: false,
            lastSeenAt: Date.now(),
          },
        }),
      });
      await env.flushMicrotasks();
      transport.connectFromHost('disabled-peer');
      await vi.advanceTimersByTimeAsync(1_000);
      expect(env.getHostLinkOpenCount('disabled-peer')).toBe(opensBeforeDisable);

      // Agent-Net session peer: connection replacement is owned by sessionLinks (`SESSION_REPLACED`),
      // so Device-Link must not send a stray link-open.
      const sessionPeerOpen = vi.fn(async () => ({ appVersion: '0.1.151', allowlistHash: 'session-hash' }));
      const liveSession = {
        closedReason: null,
        open: sessionPeerOpen,
        request: vi.fn(async () => ({ ok: true, result: { ok: true, result: {} } })),
        push: vi.fn(),
        close: vi.fn(),
        bufferedAmount: 0,
      };
      fakeAnSocket.session.mockImplementation((peer: string) =>
        peer === 'session-peer' ? (liveSession as never) : null,
      );
      await controller.ensureLink('session-peer');
      expect(sessionPeerOpen).toHaveBeenCalledTimes(1);
      transport.connected('session-peer');
      await vi.advanceTimersByTimeAsync(5_000);
      transport.connectFromHost('session-peer');
      await vi.advanceTimersByTimeAsync(1_000);
      expect(sessionPeerOpen).toHaveBeenCalledTimes(1);
      expect(env.getHostLinkOpenCount('session-peer')).toBe(0);
      fakeAnSocket.session.mockReturnValue(null);

      // Legacy-pinned peer: Agent-Net connection replacement must not disturb its legacy link.
      fakeAnSocket.knowsPeer.mockImplementation((peer: string) => peer !== 'legacy-only');
      fakeAnSocket.supports.mockImplementation((peer: string) => peer !== 'legacy-only');
      await controller.ensureLink('legacy-only');
      transport.connected('legacy-only');
      await vi.advanceTimersByTimeAsync(5_000);
      const opensLegacy = env.getHostLinkOpenCount('legacy-only');
      transport.connectFromHost('legacy-only');
      await vi.advanceTimersByTimeAsync(1_000);
      expect(env.getHostLinkOpenCount('legacy-only')).toBe(opensLegacy);
    } finally {
      await controller.stop();
      openBindingsSpy.mockRestore();
      env.restore();
      vi.useRealTimers();
    }
  });

  // Basis: When an Agent-Net peer channel closes transiently while the peer stays online in the
  // directory, `AgentNetSocket` emits offline presence before `onPathChanged(deviceId, null)`.
  // Previously, offline presence killed the in-flight `ensureLink` and discarded saved topics, and
  // `peerConnectionId` was deleted on disconnect so adopting the replacement channel neither
  // resent `link-open` nor reopened cached links/subscriptions.
  // Coverage gap: prior tests only triggered in-place `connectFromHost` replacement while
  // `peerConnectionId` stayed populated, never production-order `presence(false) -> onPathChanged(null) -> onPathChanged('relay')`.
  // Minimal failing input: (1) write in-flight `link-open` on conn 1 (dropped), emit offline
  // presence + `onPathChanged(null)` while directory still supports peer, then `onPathChanged('relay')`
  // -> original `ensureLink` resends and resolves; (2) cache link + subscribe on conn 2, queue
  // invoke on reset host, emit offline presence + `onPathChanged(null)`, then `onPathChanged('relay')`
  // -> reopens link, restores topics, and resolves invoke; (3) true directory offline (`supports=false`)
  // clears topics and does not spuriously reopen.
  // Tier: unit
  it('resends in-flight link-open and reopens cached links after an Agent-Net channel disconnects and reconnects', async () => {
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'setImmediate', 'clearImmediate', 'Date', 'performance'],
    });
    const env = installInMemoryRelayEnv('visible', {
      requireLinkReadyForInvoke: true,
      enableCoreWasm: true,
      reliableTransport: true,
    });
    const controller = makeLiveController();
    const { fakeAnSocket, openBindingsSpy, createTransport } = installFakeAgentNetPrimary(env, controller);
    fakeAnSocket.canConnectSession.mockReturnValue(true);
    try {
      vi.setSystemTime(new Date('2026-12-02T19:09:07.000Z'));
      await controller.start();
      await env.flushMicrotasks();
      const transport = await createTransport();

      // 1. In-flight link-open written onto conn 1 is lost when conn 1 disconnects (production order:
      // offline presence BEFORE `onPathChanged(null)`), then conn 2 connects via outbound redial ->
      // must keep the original `ensureLink` alive and resend `link-open` on conn 2.
      transport.connectedRelay('siena');
      await vi.advanceTimersByTimeAsync(5_000);
      env.loseNextLinkOpens(1);
      let openSettled: unknown;
      void controller
        .ensureLink('siena')
        .then((v) => (openSettled = v), (e) => (openSettled = e));
      await vi.advanceTimersByTimeAsync(500);
      expect(openSettled).toBeUndefined();
      expect(env.getHostLinkOpenCount('siena')).toBe(0);

      transport.disconnected('siena', { emitOfflinePresence: true });
      await vi.advanceTimersByTimeAsync(1_000);
      // Simulate delayed online presence arriving AFTER the retried link-open already succeeded on
      // conn 2: must NOT invalidate the newly established link or send a duplicate link-open.
      transport.connectedRelay('siena');
      await vi.advanceTimersByTimeAsync(5_000);
      expect(env.getHostLinkOpenCount('siena')).toBe(1);
      expect(openSettled).toMatchObject({ appVersion: '0.1.151' });
      transport.connectedRelay('siena', { emitOnlinePresence: true });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(env.getHostLinkOpenCount('siena')).toBe(1);

      // 2. Cached link + subscription on conn 2: invoke is queued as host resets and conn 2 drops
      // (production order: offline presence BEFORE `onPathChanged(null)`, plus a second offline
      // snapshot from a failed intermediate redial), then conn 3 comes up -> controller preserves
      // topics across repeated transient offline reports, reopens `link-open` once connectable
      // presence arrives, rehydrates `sessions`, and resolves invoke.
      await controller.subscribe('siena', ['sessions']);
      expect(env.getHostSubscribedTopics('siena')).toEqual(['sessions']);
      env.resetHostPeer('siena');

      let invokeSettled: { channel: string } | Error | undefined;
      void controller
        .invoke<{ channel: string }>('siena', 'local-db:sessions:list', [])
        .then((v) => (invokeSettled = v), (e: Error) => (invokeSettled = e));
      await vi.advanceTimersByTimeAsync(500);
      expect(invokeSettled).toBeUndefined();

      transport.disconnected('siena', { emitOfflinePresence: true });
      await vi.advanceTimersByTimeAsync(250);
      // Second offline snapshot while still disconnected & eligible for redial must preserve topics.
      transport.disconnected('siena', { emitOfflinePresence: true });
      await vi.advanceTimersByTimeAsync(250);
      transport.connectedRelay('siena', { emitOnlinePresence: true });
      await vi.advanceTimersByTimeAsync(5_000);
      expect(env.getHostLinkOpenCount('siena')).toBe(2);
      expect(invokeSettled).toMatchObject({ channel: 'local-db:sessions:list' });
      expect(env.getHostSubscribedTopics('siena')).toEqual(['sessions']);

      // 3. True directory offline (`canConnectSession` and `supports` both false) clears saved
      // topics so a later reconnect does not spuriously reopen without caller intent.
      fakeAnSocket.canConnectSession.mockReturnValue(false);
      fakeAnSocket.supports.mockReturnValue(false);
      env.resetHostPeer('siena');
      transport.disconnected('siena', { emitOfflinePresence: true });
      await vi.advanceTimersByTimeAsync(500);
      fakeAnSocket.canConnectSession.mockReturnValue(true);
      fakeAnSocket.supports.mockReturnValue(true);
      transport.connectedRelay('siena', { emitOnlinePresence: true });
      await vi.advanceTimersByTimeAsync(5_000);
      expect(env.getHostLinkOpenCount('siena')).toBe(2);
      expect(env.getHostSubscribedTopics('siena')).toEqual([]);

      env.resetHostPeer('siena');
      env.loseNextLinkOpens(2);
      let outageOpenSettled: unknown;
      void controller
        .ensureLink('siena')
        .then((v) => (outageOpenSettled = v), (e) => (outageOpenSettled = e));
      await vi.advanceTimersByTimeAsync(500);
      expect(outageOpenSettled).toBeUndefined();
      transport.disconnected('siena', { emitOfflinePresence: true });
      await vi.advanceTimersByTimeAsync(6_000);
      expect(outageOpenSettled).toBeUndefined();
      transport.connectedRelay('siena', { emitOnlinePresence: true });
      await vi.advanceTimersByTimeAsync(5_000);
      expect(outageOpenSettled).toMatchObject({ appVersion: '0.1.151' });
    } finally {
      await controller.stop();
      openBindingsSpy.mockRestore();
      env.restore();
      vi.useRealTimers();
    }
  });

  // Basis: Production 2026-12-02T21:50:26Z (`f0a45e986d`, `heartbeat:30s`, `durationMs: 14093`,
  // `tabRole: "leader"`): when OS sleep froze a visible tab (so `visibilitychange` never fired),
  // `startHiddenSuspendWatch` was never running, leaving the half-open Agent-Net relay WebSocket
  // and stale cached `linkedDevices` intact so `local-db:sessions:list` timed out at 12s before
  // core.wasm's post-wake silence probe could redial.
  // Coverage gap: all prior suspend tests transitioned `visibilityState` to `'hidden'` first; none
  // tested a wall-clock jump while the tab stayed `'visible'` (both timer tick and immediate
  // `ensureLink`/`invoke` on the wake tick before the 5s interval runs).
  // Minimal failing input: keep tab `'visible'`, link + subscribe `'siena'`, reset host peer and
  // jump wall clock +30s without toggling visibility -> (1) 5s watch tick replaces relay, reopens
  // link, and rehydrates `'sessions'`; (2) immediate `invoke()` on wake tick synchronously recovers
  // before reusing stale `linkedDevices`; (3) healthy visible tab ticking 30s does not churn.
  // Tier: unit
  it('recovers stale Agent-Net relay and cached peer links after OS sleep even while the tab stays visible', async () => {
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'setImmediate', 'clearImmediate', 'Date', 'performance'],
    });
    const env = installInMemoryRelayEnv('visible', {
      requireLinkReadyForInvoke: true,
      enableCoreWasm: true,
      reliableTransport: true,
    });
    const controller = makeLiveController();
    const { fakeAnSocket, openBindingsSpy, createTransport } = installFakeAgentNetPrimary(env, controller);
    try {
      vi.setSystemTime(new Date('2026-12-02T21:50:00.000Z'));
      await controller.start();
      await env.flushMicrotasks();
      const transport = await createTransport();
      transport.connectedRelay('siena', { emitOnlinePresence: true });
      await vi.advanceTimersByTimeAsync(5_000);
      await controller.subscribe('siena', ['sessions']);
      expect(env.getHostLinkOpenCount('siena')).toBe(1);
      expect(env.getHostSubscribedTopics('siena')).toEqual(['sessions']);

      await vi.advanceTimersByTimeAsync(30_000);
      expect(fakeAnSocket.resetSessionsAfterSuspend).not.toHaveBeenCalled();
      expect(env.getHostLinkOpenCount('siena')).toBe(1);

      env.resetHostPeer('siena');
      vi.setSystemTime(Date.now() + 30_000);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(fakeAnSocket.resetSessionsAfterSuspend).toHaveBeenCalledTimes(1);
      expect(env.getHostLinkOpenCount('siena')).toBe(2);
      expect(env.getHostSubscribedTopics('siena')).toEqual(['sessions']);
      const res1 = await controller.invoke<{ channel: string }>('siena', 'local-db:sessions:list', []);
      expect(res1).toMatchObject({ channel: 'local-db:sessions:list' });

      await vi.advanceTimersByTimeAsync(2_000);
      env.resetHostPeer('siena');
      vi.setSystemTime(Date.now() + 30_000);
      const res2 = await controller.invoke<{ channel: string }>('siena', 'local-db:sessions:list', []);
      expect(res2).toMatchObject({ channel: 'local-db:sessions:list' });
      expect(fakeAnSocket.resetSessionsAfterSuspend).toHaveBeenCalledTimes(2);
      expect(env.getHostLinkOpenCount('siena')).toBe(3);
      expect(env.getHostSubscribedTopics('siena')).toEqual(['sessions']);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(fakeAnSocket.resetSessionsAfterSuspend).toHaveBeenCalledTimes(2);

      await vi.advanceTimersByTimeAsync(2_000);
      env.resetHostPeer('siena');
      vi.setSystemTime(Date.now() + 30_000);
      await controller.subscribe('siena', ['session:wake-1']);
      expect(fakeAnSocket.resetSessionsAfterSuspend).toHaveBeenCalledTimes(3);
      expect(env.getHostLinkOpenCount('siena')).toBe(4);
      expect(env.getHostSubscribedTopics('siena')).toEqual(['session:wake-1', 'sessions']);

      await vi.advanceTimersByTimeAsync(2_000);
      env.dispatchOffline();
      vi.setSystemTime(Date.now() + 30_000);
      env.dispatchOnline();
      expect(fakeAnSocket.resetSessionsAfterSuspend).toHaveBeenCalledTimes(4);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(fakeAnSocket.resetSessionsAfterSuspend).toHaveBeenCalledTimes(4);
    } finally {
      await controller.stop();
      openBindingsSpy.mockRestore();
      env.restore();
      vi.useRealTimers();
    }

    // 6. When parked in a 1013 congestion cooldown, an automatic visible-tab watchdog wake must
    // preserve the cooldown (unlike an explicit user foreground switch), letting the scheduled
    // retry run only once its delay elapses.
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'setImmediate', 'clearImmediate', 'Date', 'performance'],
    });
    const env1013 = installInMemoryRelayEnv('visible');
    const controller1013 = makeLiveController();
    try {
      vi.setSystemTime(new Date('2026-12-02T21:55:00.000Z'));
      await controller1013.start();
      await vi.advanceTimersByTimeAsync(4_900);
      expect(controller1013.getStatusSnapshot().status).toBe('online');
      expect(env1013.sockets).toHaveLength(1);
      env1013.sockets[0]!.serverClose(1013, 'server overloaded');
      await env1013.flushMicrotasks();
      expect(controller1013.getStatusSnapshot().status).toBe('connecting');
      // Fire the 5s suspend watchdog 100ms after the 1013 close (well before the 3.5–5s retry):
      // automatic wake must NOT bypass the active 1013 cooldown.
      vi.setSystemTime(Date.now() + 30_000);
      await vi.advanceTimersByTimeAsync(200);
      expect(env1013.sockets).toHaveLength(1);
      // Once the scheduled 1013 retry delay elapses, reconnect proceeds normally.
      await vi.advanceTimersByTimeAsync(6_000);
      expect(env1013.sockets).toHaveLength(2);
    } finally {
      await controller1013.stop();
      env1013.restore();
      vi.useRealTimers();
    }
  });

  // Basis: `BrowserNaraController` only wired `onRelayStall` on `AgentNetSessionLinks`, never on
  // `DeviceLinkClient`-routed Agent-Net peers; when a routed `invoke` or `ensureLink` timed out
  // over a silently half-open relay WebSocket (whose local Device-Link pings are fake-echoed by
  // `AgentNetSocket`), nothing called `relayStalled(deviceId)` to probe the uplink.
  // Coverage gap: no test verified `relayStalled` on `INVOKE_TIMEOUT` for routed Agent-Net peers
  // or that legacy-only / legacy-probe timeouts do not probe the unrelated Agent-Net uplink.
  // Minimal failing input: black-hole invoke/link-open on an Agent-Net peer until `INVOKE_TIMEOUT`
  // -> `fakeAnSocket.relayStalled('siena')` called; isolated controller with legacy-only and
  // legacy-probe (`knowsPeer=true, supports=false`) timeouts -> `relayStalled` never called.
  // Tier: unit
  it('probes Agent-Net relayStalled on INVOKE_TIMEOUT for routed Agent-Net peers but not legacy peers', async () => {
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'setImmediate', 'clearImmediate', 'Date', 'performance'],
    });
    const env = installInMemoryRelayEnv('visible', {
      requireLinkReadyForInvoke: true,
      enableCoreWasm: true,
      reliableTransport: true,
    });
    const controller = makeLiveController();
    const { fakeAnSocket, openBindingsSpy, createTransport } = installFakeAgentNetPrimary(env, controller);
    try {
      vi.setSystemTime(new Date('2026-12-02T21:50:00.000Z'));
      await controller.start();
      await env.flushMicrotasks();
      const transport = await createTransport();
      transport.connectedRelay('siena', { emitOnlinePresence: true });
      await vi.advanceTimersByTimeAsync(5_000);
      await controller.ensureLink('siena');
      fakeAnSocket.relayStalled.mockClear();

      // 1. Routed Agent-Net invoke timing out calls `agentNetSocket.relayStalled('siena')`.
      env.sockets[0]!.blackhole = true;
      let invokeErr: unknown;
      void controller
        .invoke('siena', 'local-db:sessions:list', [])
        .catch((err) => {
          invokeErr = err;
        });
      await vi.advanceTimersByTimeAsync(13_000);
      expect(invokeErr).toMatchObject({ code: 'INVOKE_TIMEOUT' });
      expect(fakeAnSocket.relayStalled).toHaveBeenCalledTimes(1);
      expect(fakeAnSocket.relayStalled).toHaveBeenCalledWith('siena');

      // 2. Routed Agent-Net ensureLink timing out also calls `agentNetSocket.relayStalled('siena-2')`.
      fakeAnSocket.relayStalled.mockClear();
      transport.connectedRelay('siena-2', { emitOnlinePresence: true });
      await vi.advanceTimersByTimeAsync(5_000);
      let openErr: unknown;
      void controller.ensureLink('siena-2').catch((err) => {
        openErr = err;
      });
      await vi.advanceTimersByTimeAsync(31_000);
      expect(openErr).toMatchObject({ code: 'INVOKE_TIMEOUT' });
      expect(fakeAnSocket.relayStalled).toHaveBeenCalledTimes(1);
      expect(fakeAnSocket.relayStalled).toHaveBeenCalledWith('siena-2');
    } finally {
      await controller.stop();
      openBindingsSpy.mockRestore();
      env.restore();
    }

    // 3. Isolated controller: neither a legacy-only peer nor a legacy-probe peer (`knowsPeer=true,
    // supports=false`) timing out on the legacy relay may call `agentNetSocket.relayStalled`.
    const envLegacy = installInMemoryRelayEnv('visible', {
      requireLinkReadyForInvoke: true,
      enableCoreWasm: true,
      reliableTransport: true,
    });
    const controllerLegacy = makeLiveController();
    const legacySetup = installFakeAgentNetPrimary(envLegacy, controllerLegacy);
    try {
      vi.setSystemTime(new Date('2026-12-02T21:52:00.000Z'));
      await controllerLegacy.start();
      await envLegacy.flushMicrotasks();
      await legacySetup.createTransport();
      legacySetup.fakeAnSocket.relayStalled.mockClear();

      legacySetup.fakeAnSocket.knowsPeer.mockImplementation((peer: string) => peer !== 'legacy-only');
      legacySetup.fakeAnSocket.supports.mockImplementation(
        (peer: string) => peer !== 'legacy-only' && peer !== 'legacy-probe-peer',
      );
      const legacyWs = envLegacy.sockets.find((s) => s !== envLegacy.sockets[0]);
      expect(legacyWs).toBeDefined();
      legacyWs!.blackhole = true;

      let legacyOnlyErr: unknown;
      let legacyProbeErr: unknown;
      void controllerLegacy.ensureLink('legacy-only').catch((err) => {
        legacyOnlyErr = err;
      });
      void controllerLegacy.ensureLink('legacy-probe-peer').catch((err) => {
        legacyProbeErr = err;
      });
      await vi.advanceTimersByTimeAsync(31_000);
      expect(legacyOnlyErr).toMatchObject({ code: 'INVOKE_TIMEOUT' });
      expect(legacyProbeErr).toMatchObject({ code: 'INVOKE_TIMEOUT' });
      expect(legacySetup.fakeAnSocket.relayStalled).not.toHaveBeenCalled();
    } finally {
      await controllerLegacy.stop();
      legacySetup.openBindingsSpy.mockRestore();
      envLegacy.restore();
      vi.useRealTimers();
    }
  });

  // Basis: Production Desktop log 2026-12-02 16:50:29–31 showed pairs of distinct `link-open`
  // requests arriving 0–1ms apart on incoming Agent-Net redials because `AgentNetSocket.adopt`
  // emitted `LINK_OPEN_LOST` (resending the original `link-open` synchronously onto the new
  // channel before `onPathChanged`), while `socket.send` recorded the OLD `peerConnectionId`,
  // causing `noteAgentNetChannelAdopted` to immediately dispatch a second `link-open`.
  // Coverage gap: prior incoming-replacement tests did not simulate `LINK_OPEN_LOST` firing
  // synchronously inside `onIncoming` before `onPathChanged`.
  // Minimal failing input: drop initial `link-open` on conn 1, trigger `connectFromHost` with
  // `reportLostLinkOpenId` set to that `link-open`'s id -> host receives exactly 1 resent
  // `link-open` on conn 2 (not 2) and `ensureLink` resolves cleanly.
  // Tier: unit
  it('avoids sending a duplicate link-open when AgentNetSocket.adopt already resends via LINK_OPEN_LOST', async () => {
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'setImmediate', 'clearImmediate', 'Date', 'performance'],
    });
    const env = installInMemoryRelayEnv('visible', {
      requireLinkReadyForInvoke: true,
      enableCoreWasm: true,
      reliableTransport: true,
    });
    const controller = makeLiveController();
    const { fakeAnSocket, openBindingsSpy, createTransport } = installFakeAgentNetPrimary(env, controller);
    try {
      vi.setSystemTime(new Date('2026-12-02T21:50:29.000Z'));
      await controller.start();
      await env.flushMicrotasks();
      const transport = await createTransport();
      transport.connectedRelay('siena', { emitOnlinePresence: true });
      await vi.advanceTimersByTimeAsync(5_000);

      const sentLinkOpenIds: string[] = [];
      const origSend = fakeAnSocket.send.bind(fakeAnSocket);
      fakeAnSocket.send = (text: string) => {
        if (typeof text === 'string' && text.includes('"link-open"')) {
          try {
            const parsed = JSON.parse(text) as { kind?: string; id?: string; dst?: string };
            if (parsed.kind === 'link-open' && parsed.dst === 'siena' && typeof parsed.id === 'string') {
              sentLinkOpenIds.push(parsed.id);
            }
          } catch {
            // ignore
          }
        }
        origSend(text);
      };

      env.loseNextLinkOpens(1);
      let openSettled: unknown;
      void controller
        .ensureLink('siena')
        .then((v) => (openSettled = v), (e) => (openSettled = e));
      await vi.advanceTimersByTimeAsync(500);
      expect(sentLinkOpenIds).toHaveLength(1);
      expect(env.getHostLinkOpenCount('siena')).toBe(0);

      // Incoming redial adopts conn 2 and emits LINK_OPEN_LOST synchronously before onPathChanged:
      // DeviceLinkClient resends the original link-open once onto conn 2, and BrowserNaraController
      // must bind it to conn 2 instead of dispatching a second link-open.
      transport.connectFromHost('siena', { reportLostLinkOpenId: sentLinkOpenIds[0] });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(env.getHostLinkOpenCount('siena')).toBe(1);
      expect(sentLinkOpenIds).toEqual([sentLinkOpenIds[0], sentLinkOpenIds[0]]);
      expect(openSettled).toMatchObject({ appVersion: '0.1.151' });
    } finally {
      await controller.stop();
      openBindingsSpy.mockRestore();
      env.restore();
      vi.useRealTimers();
    }
  });

  // Basis: Production 2026-12-02T23:14:07Z (`4eeb1768fc`, `SYNC_TIMEOUT`): hidden tabs can hit
  // Chrome's 1/min background timer throttling without OS sleep, so active traffic after a hidden
  // timer gap must probe relay health once (non-destructively) instead of tearing down a healthy
  // shared relay, canceling unrelated peers' link opens, or re-probing every 15s while timers are
  // ticking normally again; meanwhile `detectedSuspendWhileHidden` must stay armed for foreground
  // return and `wasFrozen` must be cleared once a reconnect recovers online.
  // Coverage gap: prior suspend tests only checked foreground visibility return or visible-tab
  // wall-clock jumps; none verified one-shot non-destructive probing on hidden timer gaps or
  // clearing `wasFrozen` after a hidden offline->online recovery.
  // Minimal failing input: link `'siena'` and `'florence'` while visible, hide tab, jump +60s ->
  // (1) passive hidden tick does nothing; (2) first hidden `invoke('siena')` probes `relayStalled`
  // once without replacing relay or invalidating links; (3) after 20s of normal ticks, a second
  // hidden `invoke('siena')` does NOT re-probe; (4) switching to `'visible'` still runs full
  // recovery; (5) hidden `freeze` followed by offline->online discards `wasFrozen` so returning
  // to `'visible'` does not double-replace.
  // Tier: unit
  it('probes relay health once on hidden timer gaps without tearing down healthy links, and clears freeze state on reconnect', async () => {
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'setImmediate', 'clearImmediate', 'Date', 'performance'],
    });
    const env = installInMemoryRelayEnv('visible', {
      requireLinkReadyForInvoke: true,
      enableCoreWasm: true,
      reliableTransport: true,
    });
    const controller = makeLiveController();
    const { fakeAnSocket, openBindingsSpy, createTransport } = installFakeAgentNetPrimary(env, controller);
    try {
      vi.setSystemTime(new Date('2026-12-02T23:09:00.000Z'));
      await controller.start();
      await env.flushMicrotasks();
      const transport = await createTransport();
      transport.connectedRelay('siena', { emitOnlinePresence: true });
      transport.connectedRelay('florence', { emitOnlinePresence: true });
      await vi.advanceTimersByTimeAsync(5_000);
      await controller.subscribe('siena', ['sessions']);
      await controller.subscribe('florence', ['sessions']);
      expect(env.getHostLinkOpenCount('siena')).toBe(1);
      expect(env.getHostLinkOpenCount('florence')).toBe(1);
      fakeAnSocket.relayStalled.mockClear();

      // 1. Tab becomes hidden and experiences a +60s timer gap (e.g. Chrome 1/min background
      // timer throttling without OS sleep): passive watchdog does not replace relay, probe, or
      // advance suspendWakeEpoch.
      const epochBeforeHiddenGap = controller.getSuspendWakeEpoch();
      env.setVisibility('hidden');
      vi.setSystemTime(Date.now() + 60_000);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(fakeAnSocket.resetSessionsAfterSuspend).not.toHaveBeenCalled();
      expect(fakeAnSocket.relayStalled).not.toHaveBeenCalled();
      expect(controller.getSuspendWakeEpoch()).toBe(epochBeforeHiddenGap);

      const res1 = await controller.invoke<{ channel: string }>(
        'siena',
        'maker:schedule:list-sidebar-index-runs',
        [],
      );
      expect(res1).toMatchObject({ channel: 'maker:schedule:list-sidebar-index-runs' });
      expect(fakeAnSocket.resetSessionsAfterSuspend).not.toHaveBeenCalled();
      expect(fakeAnSocket.relayStalled).toHaveBeenCalledTimes(1);
      expect(controller.getSuspendWakeEpoch()).toBe(epochBeforeHiddenGap);
      expect(env.getHostLinkOpenCount('siena')).toBe(1);
      expect(env.getHostLinkOpenCount('florence')).toBe(1);

      await vi.advanceTimersByTimeAsync(20_000);
      await controller.invoke<{ channel: string }>('siena', 'local-db:sessions:list', []);
      expect(fakeAnSocket.relayStalled).toHaveBeenCalledTimes(1);
      expect(fakeAnSocket.resetSessionsAfterSuspend).not.toHaveBeenCalled();

      env.resetHostPeer('siena');
      env.setVisibility('visible');
      expect(fakeAnSocket.resetSessionsAfterSuspend).toHaveBeenCalledTimes(1);
      expect(controller.getSuspendWakeEpoch()).toBe(epochBeforeHiddenGap + 1);
      await controller.ensureLink('siena');
      expect(env.getHostLinkOpenCount('siena')).toBe(2);

      await vi.advanceTimersByTimeAsync(2_000);
      const epochBeforeShortSleep = controller.getSuspendWakeEpoch();
      const resetBeforeShortSleep = fakeAnSocket.resetSessionsAfterSuspend.mock.calls.length;
      vi.setSystemTime(Date.now() + 13_000);
      expect(controller.checkSuspendWake()).toBe(epochBeforeShortSleep + 1);
      expect(controller.checkSuspendWake()).toBe(epochBeforeShortSleep + 1);
      expect(fakeAnSocket.resetSessionsAfterSuspend).toHaveBeenCalledTimes(resetBeforeShortSleep);

      await vi.advanceTimersByTimeAsync(2_000);
      const epochBeforeNotifyShortSleep = controller.getSuspendWakeEpoch();
      vi.setSystemTime(Date.now() + 13_000);
      controller.notifyForegroundResume();
      expect(controller.getSuspendWakeEpoch()).toBe(epochBeforeNotifyShortSleep + 1);
      expect(fakeAnSocket.resetSessionsAfterSuspend).toHaveBeenCalledTimes(resetBeforeShortSleep);

      await vi.advanceTimersByTimeAsync(2_000);
      const epochBeforeVisibleSleep = controller.getSuspendWakeEpoch();
      vi.setSystemTime(Date.now() + 30_000);
      expect(controller.checkSuspendWake()).toBe(epochBeforeVisibleSleep + 1);
      expect(controller.checkSuspendWake()).toBe(epochBeforeVisibleSleep + 1);

      await vi.advanceTimersByTimeAsync(2_000);
      const epochBeforeOnlineWake = controller.getSuspendWakeEpoch();
      env.dispatchOffline();
      vi.setSystemTime(Date.now() + 30_000);
      env.dispatchOnline();
      expect(controller.getSuspendWakeEpoch()).toBe(epochBeforeOnlineWake + 1);
      expect(controller.checkSuspendWake()).toBe(epochBeforeOnlineWake + 1);

      await vi.advanceTimersByTimeAsync(2_000);
      env.setVisibility('hidden');
      const epochBeforeHiddenThrottle = controller.getSuspendWakeEpoch();
      const resetCountBeforeHiddenSleep = fakeAnSocket.resetSessionsAfterSuspend.mock.calls.length;
      vi.setSystemTime(Date.now() + 60_000);
      expect(controller.checkSuspendWake()).toBe(epochBeforeHiddenThrottle);
      vi.setSystemTime(Date.now() + 115_000);
      expect(controller.checkSuspendWake()).toBe(epochBeforeHiddenThrottle + 1);
      expect(fakeAnSocket.resetSessionsAfterSuspend).toHaveBeenCalledTimes(resetCountBeforeHiddenSleep);
      env.setVisibility('visible');
      await vi.advanceTimersByTimeAsync(2_000);

      env.setVisibility('hidden');
      const epochBeforeShortHiddenVis = controller.getSuspendWakeEpoch();
      const resetBeforeShortHiddenVis = fakeAnSocket.resetSessionsAfterSuspend.mock.calls.length;
      vi.setSystemTime(Date.now() + 15_000);
      env.setVisibility('visible');
      expect(fakeAnSocket.resetSessionsAfterSuspend).toHaveBeenCalledTimes(resetBeforeShortHiddenVis);
      expect(controller.getSuspendWakeEpoch()).toBe(epochBeforeShortHiddenVis);
      await vi.advanceTimersByTimeAsync(2_000);

      env.setVisibility('hidden');
      const epochBeforeDirectVisRecover = controller.getSuspendWakeEpoch();
      const resetBeforeDirectVisRecover = fakeAnSocket.resetSessionsAfterSuspend.mock.calls.length;
      vi.setSystemTime(Date.now() + 30_000);
      env.setVisibility('visible');
      expect(fakeAnSocket.resetSessionsAfterSuspend).toHaveBeenCalledTimes(resetBeforeDirectVisRecover + 1);
      expect(controller.getSuspendWakeEpoch()).toBe(epochBeforeDirectVisRecover + 1);
      await vi.advanceTimersByTimeAsync(2_000);

      env.setVisibility('hidden');
      const epochBeforeDirectVisSleep = controller.getSuspendWakeEpoch();
      vi.setSystemTime(Date.now() + 115_000);
      env.setVisibility('visible');
      expect(controller.getSuspendWakeEpoch()).toBe(epochBeforeDirectVisSleep + 1);
      await vi.advanceTimersByTimeAsync(2_000);

      await vi.advanceTimersByTimeAsync(2_000);
      const epochBeforeFreeze = controller.getSuspendWakeEpoch();
      env.setVisibility('hidden');
      env.dispatchFreeze();
      expect(controller.getSuspendWakeEpoch()).toBe(epochBeforeFreeze + 1);
      env.dispatchOffline();
      env.dispatchOnline();
      expect(fakeAnSocket.resetSessionsAfterSuspend).toHaveBeenCalledTimes(7);
      await vi.advanceTimersByTimeAsync(2_000);
      env.setVisibility('visible');
      expect(fakeAnSocket.resetSessionsAfterSuspend).toHaveBeenCalledTimes(7);
    } finally {
      await controller.stop();
      openBindingsSpy.mockRestore();
      env.restore();
      vi.useRealTimers();
    }
  });

  // Basis: Production 2026-12-06T11:14:49Z (`8c697b13cd`, iPhone Safari `visibility:visible`,
  // `durationMs=94590`, `SYNC_OFFLINE` on two runners `184ms` before the fresh foreground sync):
  // when a hidden suspension was split across two <90s gaps (setting `detectedSuspendWhileHidden`
  // and resetting `lastSuspendTickAt`) or fell in 20–89s, `handleForegroundResume()` executed
  // `recoverStaleOnlineConnections()` (actively invalidating peer links and restarting relays)
  // without advancing `suspendWakeEpoch`, causing `BrowserThreadAggregator.syncAllDetailed()` to
  // emit false `SYNC_OFFLINE` errors and poison `runnerBackoff` for 15s.
  // Coverage gap: no test drove an in-flight `BrowserThreadAggregator.syncAllDetailed()` across
  // `handleForegroundResume()`'s online teardown on a split/sub-90s hidden gap, nor verified that
  // a non-online 30s hidden return still preserves `suspendWakeEpoch`.
  // Minimal failing input: start `syncAllDetailed()` while `ensureLink()` is in flight, hide tab,
  // simulate two 45s hidden gaps, return to visible -> teardown aborts the pre-resume sync as
  // `interruptedBySuspend` with 0 errors and 0 `runnerBackoff` poisoning.
  // Tier: unit
  it('classifies pre-resume sync aborted by foreground-resume teardown as interrupted without poisoning backoff', async () => {
    vi.useFakeTimers();
    const env = installInMemoryRelayEnv('visible', {
      requireLinkReadyForInvoke: true,
      enableCoreWasm: true,
      reliableTransport: true,
    });
    const controller = makeLiveController();
    const { openBindingsSpy, createTransport } = installFakeAgentNetPrimary(env, controller);
    try {
      vi.setSystemTime(new Date('2026-12-06T11:13:14.000Z'));
      await controller.start();
      await env.flushMicrotasks();
      const transport = await createTransport();
      transport.connectedRelay('siena', { emitOnlinePresence: true });
      await vi.advanceTimersByTimeAsync(5_000);

      const runner = makeRunner({ deviceId: 'siena', name: 'Siena' });
      vi.spyOn(controller, 'listDevices').mockResolvedValue([runner]);
      // Hold `link-open` so `syncAllDetailed()` stays in flight inside `ensureLink('siena')`
      // when the phone locks / backgrounds and wakes back to foreground.
      env.loseNextLinkOpens(1);
      const aggregator = new BrowserThreadAggregator(controller, () => Date.now());
      const preSleepSync = aggregator.syncAllDetailed({ status: 'active' });
      await vi.advanceTimersByTimeAsync(100);

      // Split 90s hidden sleep (45s + 45s): neither individual gap reaches 90s, yet
      // `detectedSuspendWhileHidden` triggers `recoverStaleOnlineConnections()` on wake.
      env.setVisibility('hidden');
      vi.setSystemTime(Date.now() + 45_000);
      await vi.advanceTimersByTimeAsync(5_000);
      vi.setSystemTime(Date.now() + 45_000);
      env.setVisibility('visible');

      const abortedResult = await preSleepSync;
      expect(abortedResult.response.interruptedBySuspend).toBe(true);
      expect(abortedResult.response.interruptedRunnerIds).toEqual(['siena']);
      expect(abortedResult.response.errors).toEqual([]);
      expect(abortedResult.response.unhealthyRunners).toEqual([]);

      // Immediate foreground `visibility:visible` sync (180ms later) must NOT be blocked by a 15s
      // `runnerBackoff` and must sync `siena` cleanly.
      await vi.advanceTimersByTimeAsync(200);
      const freshSync = await aggregator.syncAllDetailed({ status: 'active' });
      expect(freshSync.response.errors).toEqual([]);
      expect(freshSync.response.unhealthyRunners).toEqual([]);
      expect(freshSync.authoritativeRunnerIds).toEqual(['siena']);

      env.setVisibility('hidden');
      vi.setSystemTime(Date.now() + 25_000);
      await vi.advanceTimersByTimeAsync(5_000);
      env.resetHostPeer('siena');
      (
        controller.state as unknown as { invalidateAllPeerLinks: (opts: { preserveTopics: boolean }) => void }
      ).invalidateAllPeerLinks({ preserveTopics: false });
      env.loseNextLinkOpens(3);
      const postGapSync = aggregator.syncAllDetailed({ status: 'active' });
      await vi.advanceTimersByTimeAsync(31_000);
      const postGapResult = await postGapSync;
      expect(postGapResult.response.interruptedBySuspend).toBeUndefined();
      expect(postGapResult.response.errors).toHaveLength(1);
      env.setVisibility('visible');
      await vi.advanceTimersByTimeAsync(200);

      // When `status !== 'online'` (no `recoverStaleOnlineConnections()` teardown), a 30s hidden
      // return still requires confirmed OS sleep (>=90s/freeze/persisted) to advance `suspendWakeEpoch`.
      await vi.advanceTimersByTimeAsync(2_000);
      const clientStatusSpy = vi
        .spyOn(
          (controller.state as unknown as { client: { getStatus: () => string } }).client,
          'getStatus',
        )
        .mockReturnValue('connecting');
      const epochBeforeOfflineReturn = controller.getSuspendWakeEpoch();
      env.setVisibility('hidden');
      vi.setSystemTime(Date.now() + 30_000);
      env.setVisibility('visible');
      expect(controller.getSuspendWakeEpoch()).toBe(epochBeforeOfflineReturn);
      clientStatusSpy.mockRestore();
    } finally {
      await controller.stop();
      openBindingsSpy.mockRestore();
      env.restore();
      vi.useRealTimers();
    }
  });

  // Basis: Production 2026-12-06T11:03:26Z & 11:15:03Z (`8c697b13cd`, iPhone Safari SG->CN
  // `visibility:visible`): after `recoverStaleOnlineConnections()` called
  // `legacy.restartConnection('foreground-resume')`, all 3 legacy UUID runners failed together
  // with `SYNC_NOT_CONNECTED` because `CONNECT_READY_TIMEOUT_MS` (5s) expired before cross-border
  // mobile `/proxy/ws-ticket` + WebSocket handshake finished.
  // Coverage gap: prior legacy-reconnect tests released held sockets after 100ms (<5s); none
  // verified reconnects completing in 6–11s or failing cleanly after 12s.
  // Minimal failing input: hold `compatLegacy` reconnect socket for 8s after `foreground-resume`,
  // invoke `ensureLink('legacy-uuid-runner')` -> previously rejected with `NOT_CONNECTED` at 5s;
  // now resolves cleanly at 8s, while a stuck connecting socket still rejects at 12s.
  // Tier: unit
  it('waits up to 12s for reconnecting compat legacy relay after foreground resume before failing NOT_CONNECTED', async () => {
    vi.useFakeTimers();
    const env = installInMemoryRelayEnv('visible', {
      requireLinkReadyForInvoke: true,
      enableCoreWasm: true,
      reliableTransport: true,
    });
    const controller = makeLiveController();
    const { fakeAnSocket, openBindingsSpy, createTransport } = installFakeAgentNetPrimary(env, controller);
    try {
      vi.setSystemTime(new Date('2026-12-06T11:14:49.000Z'));
      await controller.start();
      await env.flushMicrotasks();
      const routed = (controller.state as unknown as {
        routedClient: {
          legacyConnection: () => {
            getStatus: () => string;
            restartConnection: (reason?: string) => void;
          } | null;
        } | null;
      }).routedClient!;
      const legacy = routed.legacyConnection()!;
      expect(legacy.getStatus()).toBe('online');

      fakeAnSocket.knowsPeer.mockImplementation((peer: string) => peer !== 'legacy-uuid-runner');
      fakeAnSocket.supports.mockImplementation((peer: string) => peer !== 'legacy-uuid-runner');
      fakeAnSocket.connectSession.mockResolvedValue(false);

      // 1. Slow cross-border legacy reconnect (8s > old 5s budget, < new 12s budget) succeeds.
      env.setHoldSocketOpens(true);
      legacy.restartConnection('foreground-resume');
      expect(legacy.getStatus()).toBe('connecting');

      let slowReconnectResult: unknown;
      void controller
        .ensureLink('legacy-uuid-runner')
        .then((v) => (slowReconnectResult = v), (e) => (slowReconnectResult = e));
      await vi.advanceTimersByTimeAsync(7_500);
      expect(slowReconnectResult).toBeUndefined();

      env.releaseHeldSocketOpens();
      await vi.advanceTimersByTimeAsync(1_000);
      await env.flushMicrotasks();
      expect(slowReconnectResult).toMatchObject({ appVersion: expect.any(String) });

      // 2. Permanently stalled connecting legacy socket still fails cleanly with NOT_CONNECTED at 12s.
      env.resetHostPeer('legacy-uuid-runner');
      env.setHoldSocketOpens(true);
      legacy.restartConnection('foreground-resume');
      (
        controller.state as unknown as { invalidateAllPeerLinks: (opts: { preserveTopics: boolean }) => void }
      ).invalidateAllPeerLinks({ preserveTopics: false });
      expect(legacy.getStatus()).toBe('connecting');

      let stalledErr: unknown;
      void controller
        .ensureLink('legacy-uuid-runner')
        .then((v) => (stalledErr = v), (e) => (stalledErr = e));
      await vi.advanceTimersByTimeAsync(11_500);
      expect(stalledErr).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1_000);
      await env.flushMicrotasks();
      expect(stalledErr).toMatchObject({ code: 'NOT_CONNECTED' });

      // 3. Reconnect wait and subsequent `link-open` share one 30s total budget so a slow
      // reconnect + silent link-open never exceeds the 35s cross-tab RPC timeout.
      env.releaseHeldSocketOpens();
      await env.flushMicrotasks();
      expect(legacy.getStatus()).toBe('online');

      env.setHoldSocketOpens(true);
      legacy.restartConnection('foreground-resume');
      expect(legacy.getStatus()).toBe('connecting');
      env.loseNextLinkOpens(3);

      let sharedBudgetErr: unknown;
      void controller
        .ensureLink('legacy-uuid-runner')
        .then((v) => (sharedBudgetErr = v), (e) => (sharedBudgetErr = e));
      await vi.advanceTimersByTimeAsync(8_000);
      expect(sharedBudgetErr).toBeUndefined();
      // Legacy finishes reconnecting at 8s; link-open is silently dropped and only has 22s left.
      env.releaseHeldSocketOpens();
      await vi.advanceTimersByTimeAsync(21_000);
      expect(sharedBudgetErr).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1_500);
      await env.flushMicrotasks();
      expect(sharedBudgetErr).toMatchObject({ code: 'INVOKE_TIMEOUT' });

      // 4. Initial `connectSession()` dial time is also charged against the shared 30s budget.
      fakeAnSocket.connectSession.mockImplementationOnce(
        () => new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 7_000)),
      );
      env.loseNextLinkOpens(3);

      let dialBudgetErr: unknown;
      void controller
        .ensureLink('legacy-uuid-runner')
        .then((v) => (dialBudgetErr = v), (e) => (dialBudgetErr = e));
      await vi.advanceTimersByTimeAsync(29_000);
      expect(dialBudgetErr).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1_500);
      await env.flushMicrotasks();
      expect(dialBudgetErr).toMatchObject({ code: 'INVOKE_TIMEOUT' });

      // 5. Peer revocation arriving while `openLinkWaitingForReconnect()` is awaiting legacy
      // readiness must settle IMMEDIATELY with `ACCESS_REVOKED` (without waiting out the
      // remaining 11s reconnect timer).
      env.setHoldSocketOpens(true);
      legacy.restartConnection('foreground-resume');
      expect(legacy.getStatus()).toBe('connecting');
      let revokedDuringReconnectErr: unknown;
      void controller
        .ensureLink('legacy-uuid-runner')
        .then((v) => (revokedDuringReconnectErr = v), (e) => (revokedDuringReconnectErr = e));
      await vi.advanceTimersByTimeAsync(1_000);
      expect(revokedDuringReconnectErr).toBeUndefined();
      (
        controller.state as unknown as {
          invalidatePeerLink: (id: string, opts?: { preserveTopics?: boolean; closeReason?: string }) => boolean;
        }
      ).invalidatePeerLink('legacy-uuid-runner', { preserveTopics: false, closeReason: 'revoked' });
      await env.flushMicrotasks();
      expect(revokedDuringReconnectErr).toMatchObject({ code: 'ACCESS_REVOKED' });

      // 6. A pending `connectSession()` dial is strictly bounded by the shared 30s deadline
      // (rejecting with pre-dispatch `NOT_CONNECTED`, never `INVOKE_TIMEOUT`, while still pending)
      // and also settles immediately with `ACCESS_REVOKED` on revocation.
      fakeAnSocket.connectSession.mockImplementationOnce(() => new Promise<boolean>(() => undefined));
      let pendingDialDeadlineErr: unknown;
      void controller
        .ensureLink('legacy-uuid-runner')
        .then((v) => (pendingDialDeadlineErr = v), (e) => (pendingDialDeadlineErr = e));
      await vi.advanceTimersByTimeAsync(29_500);
      expect(pendingDialDeadlineErr).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1_000);
      await env.flushMicrotasks();
      expect(pendingDialDeadlineErr).toMatchObject({ code: 'NOT_CONNECTED' });

      fakeAnSocket.connectSession.mockImplementationOnce(() => new Promise<boolean>(() => undefined));
      let revokedDuringDialErr: unknown;
      void controller
        .ensureLink('legacy-uuid-runner')
        .then((v) => (revokedDuringDialErr = v), (e) => (revokedDuringDialErr = e));
      await vi.advanceTimersByTimeAsync(1_000);
      expect(revokedDuringDialErr).toBeUndefined();
      (
        controller.state as unknown as {
          invalidatePeerLink: (id: string, opts?: { preserveTopics?: boolean; closeReason?: string }) => boolean;
        }
      ).invalidatePeerLink('legacy-uuid-runner', { preserveTopics: false, closeReason: 'revoked' });
      await env.flushMicrotasks();
      expect(revokedDuringDialErr).toMatchObject({ code: 'ACCESS_REVOKED' });

      // 7. If the shared 30s budget expires during pre-dispatch session-route grace (before
      // `client.openLink()` is ever called), reject with `NOT_CONNECTED` instead of `INVOKE_TIMEOUT`.
      const transport = await createTransport();
      fakeAnSocket.pathTo.mockReturnValue('relay');
      fakeAnSocket.knowsPeer.mockImplementation(() => true);
      fakeAnSocket.supports.mockImplementation(() => true);
      fakeAnSocket.connectSession.mockImplementationOnce(
        () => new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 28_000)),
      );
      let preDispatchGraceErr: unknown;
      void controller
        .ensureLink('siena-grace-expire')
        .then((v) => (preDispatchGraceErr = v), (e) => (preDispatchGraceErr = e));
      await vi.advanceTimersByTimeAsync(27_500);
      // Peer connects on relay 500ms before dial finishes -> 4s relay session-route grace exceeds remaining 2s.
      transport.connectedRelay('siena-grace-expire', { emitOnlinePresence: false });
      await vi.advanceTimersByTimeAsync(500);
      expect(preDispatchGraceErr).toBeUndefined();
      await vi.advanceTimersByTimeAsync(2_500);
      await env.flushMicrotasks();
      expect(preDispatchGraceErr).toMatchObject({ code: 'NOT_CONNECTED' });
    } finally {
      await controller.stop();
      openBindingsSpy.mockRestore();
      env.restore();
      vi.useRealTimers();
    }
  });

  // Basis: `listDevices()` sets `directoryConfirmed` when either Device-Link or Agent-Net
  // succeeds, so when Agent-Net fails while Device-Link succeeds, encrypted-only runners are
  // omitted without error; catch-up gates in `App.tsx` need `allDirectoriesConfirmed` to avoid
  // treating a partial directory lookup as complete.
  // Coverage gap: no test verified `DeviceListSnapshotMeta.allDirectoriesConfirmed` across
  // partial failure (Device-Link ok + Agent-Net fail) vs both ok vs Agent-Net inactive.
  // Minimal failing input: `agentNetApi.directory()` rejects while `officialFetch` succeeds ->
  // `directoryConfirmed` is `true` but `allDirectoriesConfirmed` is `false`; when both succeed
  // (or Agent-Net is absent), `allDirectoriesConfirmed` is `true`.
  // Tier: unit
  it('marks allDirectoriesConfirmed false when Agent-Net directory fails while Device-Link succeeds', async () => {
    const controller = makeLiveController();
    const internal = controller.state as unknown as {
      officialFetch: ReturnType<typeof vi.fn>;
      agentNetApi: { directory: ReturnType<typeof vi.fn>; request: ReturnType<typeof vi.fn> } | null;
    };
    internal.officialFetch = vi.fn(async () => ({
      devices: [{ deviceId: 'dl-1', name: 'DL', online: true, remoteControlEnabled: true }],
    }));
    internal.agentNetApi = {
      directory: vi.fn(async () => {
        throw new Error('agent-net timeout');
      }),
      request: vi.fn(),
    };

    const partial = await controller.listDevices();
    expect(getDeviceListSnapshotMeta(partial)).toMatchObject({
      directoryConfirmed: true,
      allDirectoriesConfirmed: false,
    });

    internal.agentNetApi.directory.mockResolvedValueOnce([
      {
        certificate: { deviceId: 'an-1' },
        name: 'AN',
        online: true,
        remoteControlEnabled: true,
      },
    ]);
    const complete = await controller.listDevices();
    expect(getDeviceListSnapshotMeta(complete)).toMatchObject({
      directoryConfirmed: true,
      allDirectoriesConfirmed: true,
    });

    internal.agentNetApi = null;
    const legacyOnly = await controller.listDevices();
    expect(getDeviceListSnapshotMeta(legacyOnly)).toMatchObject({
      directoryConfirmed: true,
      allDirectoriesConfirmed: true,
    });
    expect(controller.getLatestDirectorySnapshot()).toMatchObject({
      directoryConfirmed: true,
      directoryComplete: true,
    });

    // If a subsequent `listDevices()` (e.g. from schedules refresh) observes a runner offline,
    // `getLatestDirectorySnapshot()` reflects the newer offline state immediately.
    internal.officialFetch.mockResolvedValueOnce({
      devices: [{ deviceId: 'dl-1', name: 'DL', online: false, remoteControlEnabled: true }],
    });
    await controller.listDevices();
    expect(controller.getLatestDirectorySnapshot()?.runners[0]?.online).toBe(false);

    // If a subsequent `listDevices()` fails outright, the cached snapshot is cleared so retries refresh.
    internal.officialFetch.mockRejectedValueOnce(new Error('network down'));
    await controller.listDevices();
    expect(controller.getLatestDirectorySnapshot()).toBeNull();

    // A `listDevices()` started before a relay disconnect (`statusOnlineEpoch` bump) must NOT
    // repopulate `lastDirectorySnapshot` after the disconnect cleared it.
    let resolveStaleDir!: (value: { devices: Array<Record<string, unknown>> }) => void;
    internal.officialFetch.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveStaleDir = resolve;
        }),
    );
    const staleDirPromise = controller.listDevices();
    (controller.state as unknown as { statusOnlineEpoch: number; lastDirectorySnapshot: unknown }).statusOnlineEpoch += 1;
    (controller.state as unknown as { lastDirectorySnapshot: unknown }).lastDirectorySnapshot = null;
    resolveStaleDir({
      devices: [{ deviceId: 'dl-1', name: 'Stale', online: true, remoteControlEnabled: true }],
    });
    await staleDirPromise;
    expect(controller.getLatestDirectorySnapshot()).toBeNull();
  });

  it('does not emit a devices event for a directory read superseded by a newer one', async () => {
    const controller = makeLiveController();
    const events: Array<{ type: string; data: unknown }> = [];
    controller.onEvent((ev) => events.push(ev));
    const internal = controller.state as unknown as {
      status: string;
      officialFetch: ReturnType<typeof vi.fn>;
      agentNetApi: unknown;
    };
    internal.status = 'online';
    internal.agentNetApi = null;
    let resolveOlder!: (value: { devices: Array<Record<string, unknown>> }) => void;
    internal.officialFetch = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveOlder = resolve;
          }),
      )
      .mockResolvedValueOnce({
        devices: [{ deviceId: 'dl-1', name: 'DL', online: false, remoteControlEnabled: true }],
      });

    const older = controller.listDevices();
    await controller.listDevices();
    resolveOlder({ devices: [{ deviceId: 'dl-1', name: 'DL', online: true, remoteControlEnabled: true }] });
    await older;

    const emitted = events.filter((ev) => ev.type === 'devices') as Array<{
      data: { runners: Array<{ online: boolean }> };
    }>;
    expect(emitted).toHaveLength(1);
    expect(emitted[0]!.data.runners[0]!.online).toBe(false);
  });

  // Basis: When OS/browser sleep advances `suspendWakeEpoch` while `listDevices()` is pending,
  // `BrowserNaraController.listDevices()` must return an explicitly interrupted snapshot preserving
  // `lastDirectorySnapshot` without emitting a stale `devices` event or false `device-removed`,
  // while still honoring an explicit Agent-Net `DEVICE_REVOKED` by closing the revoked socket.
  // Coverage gap: Prior `listDevices()` tests never advanced `suspendWakeEpoch` while directory
  // fetches were pending.
  // Minimal failing input: Seed confirmed `[dl-1]`, start a pending `listDevices()`, advance
  // `suspendWakeEpoch` before the fetches settle -> returns `{ interruptedBySuspend: true,
  // directoryConfirmed: false, allDirectoriesConfirmed: false }`, preserves `[dl-1]`, emits no
  // `devices` event, and still closes `agentNetSocket` + emits `device-removed` on `DEVICE_REVOKED`.
  // Tier: unit
  it('short-circuits listDevices on suspend while preserving cache and honoring DEVICE_REVOKED', async () => {
    const controller = makeLiveController();
    const events: Array<{ type: string; data: unknown }> = [];
    controller.onEvent((ev) => events.push(ev));

    const fakeAgentNetSocket = {
      close: vi.fn(),
      peerSnapshot: vi.fn(() => null),
      supports: vi.fn(() => true),
      knowsPeer: vi.fn(() => true),
    };
    const internal = controller.state as unknown as {
      status: string;
      primaryEncrypted: boolean;
      suspendWakeEpoch: number;
      agentNetSocket: { close: ReturnType<typeof vi.fn> } | null;
      officialFetch: ReturnType<typeof vi.fn>;
      agentNetApi: { directory: ReturnType<typeof vi.fn>; request: ReturnType<typeof vi.fn> } | null;
    };
    internal.status = 'online';
    internal.primaryEncrypted = true;
    internal.agentNetSocket = fakeAgentNetSocket;
    internal.officialFetch = vi.fn(async () => ({
      devices: [{ deviceId: 'dl-1', name: 'DL', online: true, remoteControlEnabled: true }],
    }));
    internal.agentNetApi = {
      directory: vi.fn(async () => [
        {
          certificate: { deviceId: 'an-1' },
          name: 'AN',
          online: true,
          remoteControlEnabled: true,
        },
      ]),
      request: vi.fn(),
    };

    // 1. Seed a confirmed directory snapshot.
    const seeded = await controller.listDevices();
    expect(seeded.map((r) => r.deviceId).sort()).toEqual(['an-1', 'dl-1']);
    expect(controller.getLatestDirectorySnapshot()?.runners.map((r) => r.deviceId).sort()).toEqual([
      'an-1',
      'dl-1',
    ]);
    events.length = 0;

    // 2. Suspend occurs while `listDevices()` is pending (both fetches later fail or return stale):
    // must preserve the pre-sleep snapshot, emit no `devices` or `issue` event, and flag interrupted.
    let resolveDl!: (value: { devices: Array<Record<string, unknown>> }) => void;
    let rejectAn!: (err: Error) => void;
    internal.officialFetch.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveDl = resolve;
        }),
    );
    internal.agentNetApi.directory.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectAn = reject;
        }),
    );
    const interruptedPromise = controller.listDevices();
    internal.suspendWakeEpoch += 1;
    // Empty DL response (missing self) + failed Agent-Net must NOT emit device-removed or wipe cache.
    resolveDl({ devices: [] });
    rejectAn(new Error('network timeout'));
    const interrupted = await interruptedPromise;
    expect(getDeviceListSnapshotMeta(interrupted)).toMatchObject({
      interruptedBySuspend: true,
      directoryConfirmed: false,
      allDirectoriesConfirmed: false,
    });
    expect(interrupted.map((r) => r.deviceId).sort()).toEqual(['an-1', 'dl-1']);
    expect(controller.getLatestDirectorySnapshot()?.runners.map((r) => r.deviceId).sort()).toEqual([
      'an-1',
      'dl-1',
    ]);
    expect(events.filter((e) => e.type === 'devices')).toEqual([]);
    expect(events.filter((e) => e.type === 'issue')).toEqual([]);
    expect(fakeAgentNetSocket.close).not.toHaveBeenCalled();

    // 3. Explicit Agent-Net `DEVICE_REVOKED` during a sleep-interrupted `listDevices()` must still
    // close the revoked Agent-Net socket and emit `device-removed` while preserving the roster.
    let resolveDlRevoked!: (value: { devices: Array<Record<string, unknown>> }) => void;
    let rejectAnRevoked!: (err: Error) => void;
    internal.officialFetch.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveDlRevoked = resolve;
        }),
    );
    internal.agentNetApi.directory.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectAnRevoked = reject;
        }),
    );
    const revokedPromise = controller.listDevices();
    internal.suspendWakeEpoch += 1;
    resolveDlRevoked({ devices: [] });
    rejectAnRevoked(Object.assign(new Error('DEVICE_REVOKED'), { code: 'DEVICE_REVOKED' }));
    const revokedRes = await revokedPromise;
    expect(getDeviceListSnapshotMeta(revokedRes)).toMatchObject({
      interruptedBySuspend: true,
      directoryConfirmed: false,
      allDirectoriesConfirmed: false,
    });
    expect(revokedRes.map((r) => r.deviceId).sort()).toEqual(['an-1', 'dl-1']);
    expect(events.filter((e) => e.type === 'devices')).toEqual([]);
    expect(fakeAgentNetSocket.close).toHaveBeenCalledWith(1006);
    expect(internal.agentNetSocket).toBeNull();
    expect(events.some((e) => e.type === 'issue' && (e.data as { kind?: string })?.kind === 'device-removed')).toBe(
      true,
    );
  });

  // Basis: Device-Link reliable transport already collects passive peer-to-peer ACK srttMs
  // exposed via `routedClient.getPeerLinkSnapshots()`; `BrowserNaraController` must surface that
  // passive RTT for open Device-Link peers (and refresh it in `reconcileDevicesWithLivePresence`
  // after initial sync invokes) without sending any probe traffic or mixing transports.
  // Coverage gap: existing `listDevices()` and `reconcileDevicesWithLivePresence()` tests only
  // exercised Agent-Net `peerSnapshot` RTT and left Device-Link peers at `rttMs: null`.
  // Minimal failing input: `listDevices()` with an online Device-Link peer whose
  // `routedClient.getPeerLinkSnapshots()` has `{ deviceId: 'dl-open', open: true, rttMs: 42 }` ->
  // previously returned `rttMs: null`.
  // Tier: unit
  it('surfaces passive Device-Link peer RTT from routedClient.getPeerLinkSnapshots in listDevices and reconcileDevicesWithLivePresence', async () => {
    const controller = makeLiveController();
    let peerSnapshots: Array<{
      deviceId: string;
      path: 'direct' | 'relay';
      rttMs: number | null;
      open: boolean;
      sentAgoMs: number | null;
      receivedAgoMs: number | null;
    }> = [
      { deviceId: 'dl-open', path: 'relay', rttMs: 42, open: true, sentAgoMs: 10, receivedAgoMs: 5 },
      { deviceId: 'dl-closed', path: 'relay', rttMs: 99, open: false, sentAgoMs: 10, receivedAgoMs: 5 },
      { deviceId: 'dl-offline', path: 'relay', rttMs: 33, open: true, sentAgoMs: 10, receivedAgoMs: 5 },
      { deviceId: 'an-direct', path: 'relay', rttMs: 77, open: true, sentAgoMs: 10, receivedAgoMs: 5 },
      { deviceId: 'an-fallback', path: 'relay', rttMs: 65, open: true, sentAgoMs: 10, receivedAgoMs: 5 },
      { deviceId: 'an-disabled-fallback', path: 'relay', rttMs: 61, open: true, sentAgoMs: 10, receivedAgoMs: 5 },
    ];
    const internal = controller.state as unknown as {
      officialFetch: ReturnType<typeof vi.fn>;
      agentNetApi: { directory: ReturnType<typeof vi.fn>; request: ReturnType<typeof vi.fn> } | null;
      agentNetSocket: {
        peerSnapshot: ReturnType<typeof vi.fn>;
        supports: ReturnType<typeof vi.fn>;
      } | null;
      routedClient: { getPeerLinkSnapshots: ReturnType<typeof vi.fn> } | null;
      client: { getPeerLinkSnapshots: ReturnType<typeof vi.fn> } | null;
      presenceById: Map<string, { snap: PresenceSnapshot; epoch: number }>;
      authenticatedPeerAgentNetMode: Map<string, boolean>;
    };
    internal.officialFetch = vi.fn(async () => ({
      devices: [
        { deviceId: 'dl-open', name: 'DL Open', online: true, remoteControlEnabled: true },
        { deviceId: 'dl-closed', name: 'DL Closed', online: true, remoteControlEnabled: true },
        { deviceId: 'dl-offline', name: 'DL Offline', online: false, remoteControlEnabled: true },
        { deviceId: 'dl-later', name: 'DL Later', online: true, remoteControlEnabled: true },
        { deviceId: 'an-disabled-fallback', name: 'AN Disabled Fallback', online: true, remoteControlEnabled: true },
      ],
    }));
    internal.agentNetApi = {
      directory: vi.fn(async () => [
        { certificate: { deviceId: 'an-direct' }, name: 'AN Direct', online: true, remoteControlEnabled: true },
        { certificate: { deviceId: 'an-fallback' }, name: 'AN Fallback', online: true, remoteControlEnabled: true },
        { certificate: { deviceId: 'an-disabled-fallback' }, name: 'AN Disabled Fallback', online: true, remoteControlEnabled: true },
      ]),
      request: vi.fn(),
    };
    internal.agentNetSocket = {
      peerSnapshot: vi.fn((id: string) =>
        id === 'an-direct' ? { path: 'direct', directRttMs: 11, rttMs: 28 } : null,
      ),
      supports: vi.fn((id: string) => id === 'an-direct' || id === 'an-fallback'),
    };
    internal.authenticatedPeerAgentNetMode.set('an-disabled-fallback', false);
    internal.routedClient = {
      getPeerLinkSnapshots: vi.fn(() => peerSnapshots),
    };
    // Session-routing facade returning a masked/closed snapshot must not hide routedClient's Device-Link RTT.
    internal.client = {
      getPeerLinkSnapshots: vi.fn(() => [
        { deviceId: 'dl-open', path: 'relay', rttMs: null, open: false, sentAgoMs: null, receivedAgoMs: null },
      ]),
    };

    const devices = await controller.listDevices();
    const byId = new Map(devices.map((d) => [d.deviceId, d]));
    expect(byId.get('dl-open')).toMatchObject({ transport: 'device-link', path: null, rttMs: 42 });
    expect(byId.get('dl-closed')).toMatchObject({ transport: 'device-link', path: null, rttMs: null });
    expect(byId.get('dl-offline')).toMatchObject({ transport: 'device-link', online: false, rttMs: null });
    expect(byId.get('dl-later')).toMatchObject({ transport: 'device-link', path: null, rttMs: null });
    expect(byId.get('an-direct')).toMatchObject({ transport: 'agent-net', path: 'direct', rttMs: 11 });
    // Agent-Net rows without authenticated fallback must not borrow Device-Link RTT from another transport.
    expect(byId.get('an-fallback')).toMatchObject({ transport: 'agent-net', path: 'relay', rttMs: null });
    // Directory-listed peers with authenticated Agent-Net disabled fallback surface as Device Link with its RTT.
    expect(byId.get('an-disabled-fallback')).toMatchObject({ transport: 'device-link', path: null, rttMs: 61 });

    // After initial invokes complete:
    // - `dl-later` gains a passive ACK RTT once its link opens;
    // - `dl-open` stays online after its link closes, so its stale RTT is cleared;
    // - `an-direct` going offline via newer presence clears its RTT;
    // - an unobserved Agent-Net runner (`path: null`) keeps `path: null` instead of guessing `'relay'`.
    peerSnapshots = [
      { deviceId: 'dl-open', path: 'relay', rttMs: 42, open: false, sentAgoMs: 10, receivedAgoMs: 5 },
      { deviceId: 'dl-later', path: 'relay', rttMs: 58, open: true, sentAgoMs: 5, receivedAgoMs: 2 },
    ];
    internal.presenceById.set('an-direct', {
      snap: makePresence({ deviceId: 'an-direct', online: false, remoteControlEnabled: true }),
      epoch: 10,
    });
    const unobservedAgentNet = makeRunner({
      deviceId: 'an-unobserved',
      transport: 'agent-net',
      path: null,
      rttMs: null,
    });

    const reconciled = controller.reconcileDevicesWithLivePresence([...devices, unobservedAgentNet], 5);
    const reconciledById = new Map(reconciled.map((d) => [d.deviceId, d]));
    expect(reconciledById.get('dl-later')).toMatchObject({ transport: 'device-link', path: null, rttMs: 58 });
    expect(reconciledById.get('dl-open')).toMatchObject({ online: true, rttMs: null });
    expect(reconciledById.get('an-direct')).toMatchObject({ online: false, rttMs: null });
    expect(reconciledById.get('an-unobserved')).toMatchObject({ transport: 'agent-net', path: null, rttMs: null });
  });

  describe('Agent-Net session drop recovery', () => {
    const createFixture = async () => {
      vi.useFakeTimers({
        toFake: [
          'setTimeout',
          'clearTimeout',
          'setInterval',
          'clearInterval',
          'setImmediate',
          'clearImmediate',
          'Date',
          'performance',
        ],
      });
      const env = installInMemoryRelayEnv('visible', {
        requireLinkReadyForInvoke: true,
        enableCoreWasm: true,
        reliableTransport: true,
      });
      const controller = makeLiveController();
      const { fakeAnSocket, openBindingsSpy, createTransport } = installFakeAgentNetPrimary(
        env,
        controller,
      );
      const rawSentEnvelopes: Array<{ id?: string; kind?: string; dst?: string; payload?: unknown }> = [];
      const baseAnSend = fakeAnSocket.send.bind(fakeAnSocket);
      fakeAnSocket.send = (data: string) => {
        try {
          rawSentEnvelopes.push(
            JSON.parse(data) as { id?: string; kind?: string; dst?: string; payload?: unknown },
          );
        } catch {
          // ignore non-JSON test frames
        }
        baseAnSend(data);
      };
      fakeAnSocket.canConnectSession.mockReturnValue(true);
      fakeAnSocket.supports.mockReturnValue(true);
      vi.setSystemTime(new Date('2026-12-03T20:49:35.000Z'));
      await controller.start();
      await env.flushMicrotasks();
      const transport = await createTransport();

      const useSessionsArg = fakeAnSocket.useSessions.mock.calls[0]?.[0] as
        | {
            handlers?: (peer: string) => {
              onBroken?: (code: string) => void;
              onClose?: (reason: string) => void;
            };
          }
        | undefined;
      expect(useSessionsArg?.handlers).toBeTypeOf('function');
      const onDirectory = openBindingsSpy.mock.calls[0]?.[0]?.onDirectory;
      expect(onDirectory).toBeTypeOf('function');

      const subscribedChannels: string[][] = [];
      const makeSession = (version: string, opts?: { hangOpen?: boolean }) => {
        let resolveOpen: ((value: { appVersion: string; allowlistHash: string }) => void) | null =
          null;
        let rejectOpen: ((err: Error) => void) | null = null;
        const session = {
          closedReason: null as string | null,
          open: vi.fn(
            () =>
              opts?.hangOpen
                ? new Promise<{ appVersion: string; allowlistHash: string }>((resolve, reject) => {
                    resolveOpen = resolve;
                    rejectOpen = reject;
                  })
                : Promise.resolve({ appVersion: version, allowlistHash: `hash-${version}` }),
          ),
          request: vi.fn(async (channel: string, args: unknown[]) => {
            if (channel === 'device-link:subscribe') {
              const topics = (args[0] as { topics?: string[] } | undefined)?.topics ?? [];
              subscribedChannels.push(topics);
              return { ok: true, result: { ok: true, result: { subscribed: topics } } };
            }
            return { ok: true, result: { ok: true, result: { channel } } };
          }),
          close: vi.fn(),
          cancelRequest: vi.fn(),
          bufferedAmount: 0,
          acceptOpen(overrideVersion = version) {
            resolveOpen?.({ appVersion: overrideVersion, allowlistHash: `hash-${overrideVersion}` });
          },
          failOpen(code: string) {
            this.closedReason = code;
            rejectOpen?.(Object.assign(new Error(`session ${code}`), { code }));
          },
        };
        return session;
      };

      type FakeSession = ReturnType<typeof makeSession>;
      let activeSession: FakeSession | null = null;
      fakeAnSocket.session.mockImplementation((peer: string) =>
        peer === 'sess-peer' ? (activeSession as never) : null,
      );

      const attachSession = (
        session: FakeSession,
        opts?: { emitOnlinePresence?: boolean },
      ): { onBroken?: (code: string) => void; onClose?: (reason: string) => void } => {
        activeSession = session;
        transport.connectedRelay('sess-peer', opts);
        return useSessionsArg!.handlers!('sess-peer');
      };

      const dropSession = (
        session: FakeSession | null,
        handlers: { onBroken?: (code: string) => void } | null,
        opts?: { emitOfflinePresence?: boolean },
      ) => {
        activeSession = null;
        if (session) session.failOpen('DEVICE_OFFLINE');
        handlers?.onBroken?.('DEVICE_OFFLINE');
        transport.disconnected('sess-peer', opts ?? { emitOfflinePresence: true });
      };

      const deliverPresence = (remoteControlEnabled: boolean) => {
        env.deliverServerFrame(0, {
          v: PROTOCOL_VERSION,
          kind: 'presence-changed',
          payload: {
            deviceId: 'sess-peer',
            deviceName: 'Sess Peer',
            platform: 'desktop',
            online: true,
            remoteControlEnabled,
            lastSeenAt: Date.now(),
          },
        });
      };

      const deliverLinkClose = (reason: string) => {
        env.deliverServerFrame(0, {
          v: PROTOCOL_VERSION,
          kind: 'link-close',
          src: 'sess-peer',
          dst: 'web-self',
          payload: { reason },
        });
      };

      const deliverLinkAccept = (id: string, appVersion: string) => {
        env.deliverServerFrame(0, {
          v: PROTOCOL_VERSION,
          kind: 'link-accept',
          id,
          src: 'sess-peer',
          dst: 'web-self',
          payload: {
            appVersion,
            allowlistHash: `hash-${appVersion}`,
            capabilities: ['reliable-transport-v1'],
            transportStreamId: `host-stream-${appVersion}`,
            transportBaseSeq: 1,
          },
        });
      };

      const cleanup = async () => {
        await controller.stop();
        openBindingsSpy.mockRestore();
        env.restore();
        vi.useRealTimers();
      };

      return {
        env,
        controller,
        fakeAnSocket,
        transport,
        onDirectory: onDirectory!,
        subscribedChannels,
        rawSentEnvelopes,
        makeSession,
        setActiveSession: (s: FakeSession | null) => {
          activeSession = s;
        },
        attachSession,
        attachSessionHandlers: () => useSessionsArg!.handlers!('sess-peer'),
        dropSession,
        deliverPresence,
        deliverLinkClose,
        deliverLinkAccept,
        cleanup,
      };
    };

    // 测试价值
    // - 生产入口与可观察结果：`BrowserNaraController.ensureLink()` 与真实 `AgentNetSessionLinks` +
    //   `routeSessionPeers` 交互：陈旧会话在建链期间因旧通道断开抛 `DEVICE_OFFLINE` 且对端仍在目录
    //   在线时，被动等待重拨并在新会话上完成建链，不绕过 peer backoff 重复调 `connectSession()`；
    //   若旧会话接受后在结果处理前已断开，拒绝该陈旧 accept 并在新会话上继续恢复。
    // - Bug／规则依据：生产 2026-12-03T20:49:40Z（Chrome `7f9d9f15e5`, `heartbeat:30s`）与 20:49:58Z
    //   （iPhone Safari `be8634ddf9`, `visibility:visible`）两起 `SYNC_OFFLINE`。
    // - 现有覆盖缺口：此前瞬断测试未覆盖活跃 `AgentNetSessionLinks` 会话瞬断与旧会话晚到 accept。
    // - 最小失败输入：会话 `open()` 在途时触发 `onBroken('DEVICE_OFFLINE')` + `presence(false)` 且
    //   `canConnectSession=true`；或 `acceptOpen()` 后立即断开并替换新会话。
    // - tier：unit
    it('recovers an in-flight session link-open across transient drops without bypassing redial backoff', async () => {
      const fx = await createFixture();
      try {
        const session1 = fx.makeSession('0.1.151', { hangOpen: true });
        const session2 = fx.makeSession('0.1.152');
        const handlers1 = fx.attachSession(session1, { emitOnlinePresence: true });
        fx.fakeAnSocket.connectSession.mockClear();
        fx.fakeAnSocket.connectSession.mockResolvedValue(true);

        let openError: unknown;
        const openPromise = fx.controller.ensureLink('sess-peer').catch((err) => {
          openError = err;
          throw err;
        });
        await fx.env.flushMicrotasks();
        expect(session1.open).toHaveBeenCalledTimes(1);
        expect(fx.fakeAnSocket.connectSession).toHaveBeenCalledTimes(1);

        fx.dropSession(session1, handlers1);
        await fx.env.flushMicrotasks();
        expect(openError).toBeUndefined();
        expect(fx.fakeAnSocket.connectSession).toHaveBeenCalledTimes(1);

        const handlers2 = fx.attachSession(session2);
        await fx.env.flushMicrotasks();
        await expect(openPromise).resolves.toMatchObject({ appVersion: '0.1.152' });
        expect(session2.open).toHaveBeenCalledTimes(1);
        expect(fx.fakeAnSocket.connectSession).toHaveBeenCalledTimes(1);

        // The successful open must have consumed any deferred reopen marker so a later failed
        // reopen on the same session does NOT trigger an extra retry handshake.
        fx.deliverPresence(true);
        await fx.controller.subscribe('sess-peer', ['sessions']);
        session2.open.mockImplementation(() => new Promise(() => undefined));
        handlers2.onClose?.('transport-timeout');
        await fx.env.flushMicrotasks();
        expect(session2.open).toHaveBeenCalledTimes(2);
        await vi.advanceTimersByTimeAsync(31_000);
        await fx.env.flushMicrotasks();
        expect(session2.open).toHaveBeenCalledTimes(2);
      } finally {
        await fx.cleanup();
      }
    });

    it('rejects a stale accept from a dropped Agent-Net session and continues recovery on the replacement session', async () => {
      const fx = await createFixture();
      try {
        const session1 = fx.makeSession('0.1.151-dead', { hangOpen: true });
        const session2 = fx.makeSession('0.1.152-live');
        const handlers1 = fx.attachSession(session1, { emitOnlinePresence: true });

        const openPromise = fx.controller.ensureLink('sess-peer');
        await fx.env.flushMicrotasks();
        expect(session1.open).toHaveBeenCalledTimes(1);

        // Session 1 resolves accept and drops synchronously before microtasks process the accept.
        session1.acceptOpen('0.1.151-dead');
        session1.closedReason = 'DEVICE_OFFLINE';
        fx.setActiveSession(null);
        handlers1.onBroken?.('DEVICE_OFFLINE');
        fx.transport.disconnected('sess-peer', { emitOfflinePresence: true });
        await fx.env.flushMicrotasks();

        // Replacement session 2 attaches -> ensureLink must return session 2's accept, never dead session 1's.
        fx.attachSession(session2);
        await fx.env.flushMicrotasks();
        await expect(openPromise).resolves.toMatchObject({ appVersion: '0.1.152-live' });
        expect(session2.open).toHaveBeenCalledTimes(1);
      } finally {
        await fx.cleanup();
      }

      // Also verify when session1 drops on a later microtask (after attempt.then ran while still live,
      // before Promise.race's final return): final outcome revalidation rejects the dead accept and recovers.
      const fx2 = await createFixture();
      try {
        const session1 = fx2.makeSession('0.1.151-race-dead', { hangOpen: true });
        const session2 = fx2.makeSession('0.1.152-race-live');
        const handlers1 = fx2.attachSession(session1, { emitOnlinePresence: true });

        const openPromise = fx2.controller.ensureLink('sess-peer');
        await fx2.env.flushMicrotasks();
        session1.acceptOpen('0.1.151-race-dead');
        queueMicrotask(() => {
          session1.closedReason = 'DEVICE_OFFLINE';
          fx2.setActiveSession(null);
          handlers1.onBroken?.('DEVICE_OFFLINE');
          fx2.transport.disconnected('sess-peer', { emitOfflinePresence: true });
        });
        await fx2.env.flushMicrotasks();

        fx2.attachSession(session2);
        await fx2.env.flushMicrotasks();
        await expect(openPromise).resolves.toMatchObject({ appVersion: '0.1.152-race-live' });
        expect(session2.open).toHaveBeenCalledTimes(1);
      } finally {
        await fx2.cleanup();
      }
    });

    it('honors per-peer redial backoff when link-close transport-timeout wins right before the first session drops', async () => {
      const fx = await createFixture();
      try {
        const session1 = fx.makeSession('0.1.170-stale', { hangOpen: true });
        const session2 = fx.makeSession('0.1.170-live');
        const handlers1 = fx.attachSession(session1, { emitOnlinePresence: true });
        fx.fakeAnSocket.connectSession.mockClear();

        const openPromise = fx.controller.ensureLink('sess-peer');
        await fx.env.flushMicrotasks();
        expect(fx.fakeAnSocket.connectSession).toHaveBeenCalledTimes(1);

        // transport-timeout wins retrySignal right before session1 drops.
        handlers1.onClose?.('transport-timeout');
        fx.dropSession(session1, handlers1);
        await fx.env.flushMicrotasks();
        // Must enter passive recovery without calling connectSession() again.
        expect(fx.fakeAnSocket.connectSession).toHaveBeenCalledTimes(1);

        fx.attachSession(session2);
        await fx.env.flushMicrotasks();
        await expect(openPromise).resolves.toMatchObject({ appVersion: '0.1.170-live' });
        expect(session2.open).toHaveBeenCalledTimes(1);
        expect(fx.fakeAnSocket.connectSession).toHaveBeenCalledTimes(1);
      } finally {
        await fx.cleanup();
      }
    });

    it('restores saved subscriptions when a healthy replacement session arrives right before a retry-cap failure settles', async () => {
      const fx = await createFixture();
      try {
        const sessionInit = fx.makeSession('0.1.171-init');
        const sessionStale1 = fx.makeSession('0.1.171-stale-1', { hangOpen: true });
        const sessionStale2 = fx.makeSession('0.1.171-stale-2', { hangOpen: true });
        const sessionStale3 = fx.makeSession('0.1.171-stale-3', { hangOpen: true });
        const sessionHealthy = fx.makeSession('0.1.171-healthy');
        const initHandlers = fx.attachSession(sessionInit, { emitOnlinePresence: true });
        await fx.controller.subscribe('sess-peer', ['sessions']);
        fx.subscribedChannels.length = 0;

        fx.dropSession(null, initHandlers);
        await fx.env.flushMicrotasks();
        const h1 = fx.attachSession(sessionStale1);
        await fx.env.flushMicrotasks();
        const failingOpen = fx.controller.ensureLink('sess-peer');
        await fx.env.flushMicrotasks();

        // Retry 1 -> stale2, retry 2 (at cap) -> stale3.
        fx.dropSession(sessionStale1, h1);
        await fx.env.flushMicrotasks();
        const h2 = fx.attachSession(sessionStale2);
        await fx.env.flushMicrotasks();
        fx.dropSession(sessionStale2, h2);
        await fx.env.flushMicrotasks();
        const h3 = fx.attachSession(sessionStale3);
        await fx.env.flushMicrotasks();
        expect(sessionStale3.open).toHaveBeenCalledTimes(1);

        // Final retry fails with DEVICE_OFFLINE while healthy replacement + online presence arrive
        // in the same turn (before openingLinks clears).
        fx.dropSession(sessionStale3, h3);
        fx.attachSession(sessionHealthy, { emitOnlinePresence: true });
        await expect(failingOpen).rejects.toMatchObject({ code: 'DEVICE_OFFLINE' });
        await fx.env.flushMicrotasks();
        expect(sessionHealthy.open).toHaveBeenCalledTimes(1);
        expect(fx.subscribedChannels).toEqual([['sessions']]);
      } finally {
        await fx.cleanup();
      }

      // If no live replacement session exists when the retry-cap failure settles, deferred reopen
      // must NOT fire or call connectSession() (honoring per-peer redial backoff).
      const fxNoLive = await createFixture();
      try {
        const sessionInit = fxNoLive.makeSession('0.1.172-init');
        const sessionStale1 = fxNoLive.makeSession('0.1.172-stale-1', { hangOpen: true });
        const sessionStale2 = fxNoLive.makeSession('0.1.172-stale-2', { hangOpen: true });
        const sessionStale3 = fxNoLive.makeSession('0.1.172-stale-3', { hangOpen: true });
        const initHandlers = fxNoLive.attachSession(sessionInit, { emitOnlinePresence: true });
        await fxNoLive.controller.subscribe('sess-peer', ['sessions']);
        fxNoLive.dropSession(null, initHandlers);
        await fxNoLive.env.flushMicrotasks();
        const h1 = fxNoLive.attachSession(sessionStale1);
        await fxNoLive.env.flushMicrotasks();
        fxNoLive.fakeAnSocket.connectSession.mockClear();
        const failingOpen = fxNoLive.controller.ensureLink('sess-peer');
        await fxNoLive.env.flushMicrotasks();
        expect(fxNoLive.fakeAnSocket.connectSession).toHaveBeenCalledTimes(1);

        fxNoLive.dropSession(sessionStale1, h1);
        await fxNoLive.env.flushMicrotasks();
        const h2 = fxNoLive.attachSession(sessionStale2);
        await fxNoLive.env.flushMicrotasks();
        fxNoLive.dropSession(sessionStale2, h2);
        await fxNoLive.env.flushMicrotasks();
        const h3 = fxNoLive.attachSession(sessionStale3);
        await fxNoLive.env.flushMicrotasks();

        // Final retry fails with NO replacement session attached -> must NOT call connectSession().
        fxNoLive.dropSession(sessionStale3, h3);
        await expect(failingOpen).rejects.toMatchObject({ code: 'DEVICE_OFFLINE' });
        await fxNoLive.env.flushMicrotasks();
        expect(fxNoLive.fakeAnSocket.connectSession).toHaveBeenCalledTimes(1);
      } finally {
        await fxNoLive.cleanup();
      }

      // If in-flight recovery already tried the replacement session and that handshake timed out,
      // finally must NOT reopen that same session again with a fresh 30s budget.
      const fxTimedOut = await createFixture();
      try {
        const sessionInit = fxTimedOut.makeSession('0.1.173-init');
        const sessionStale = fxTimedOut.makeSession('0.1.173-stale', { hangOpen: true });
        const sessionHanging = fxTimedOut.makeSession('0.1.173-hang', { hangOpen: true });
        const initHandlers = fxTimedOut.attachSession(sessionInit, { emitOnlinePresence: true });
        await fxTimedOut.controller.subscribe('sess-peer', ['sessions']);

        fxTimedOut.dropSession(null, initHandlers);
        await fxTimedOut.env.flushMicrotasks();
        const hStale = fxTimedOut.attachSession(sessionStale);
        await fxTimedOut.env.flushMicrotasks();
        const openPromise = fxTimedOut.controller.ensureLink('sess-peer');
        const openExpect = expect(openPromise).rejects.toMatchObject({ code: 'INVOKE_TIMEOUT' });
        await fxTimedOut.env.flushMicrotasks();

        fxTimedOut.dropSession(sessionStale, hStale);
        await fxTimedOut.env.flushMicrotasks();
        fxTimedOut.attachSession(sessionHanging, { emitOnlinePresence: true });
        await fxTimedOut.env.flushMicrotasks();
        expect(sessionHanging.open).toHaveBeenCalledTimes(1);

        await vi.advanceTimersByTimeAsync(31_000);
        await openExpect;
        await fxTimedOut.env.flushMicrotasks();
        expect(sessionHanging.open).toHaveBeenCalledTimes(1);
      } finally {
        await fxTimedOut.cleanup();
      }
    });

    it('recovers across a flapping replacement channel during sessionWait and legacy-to-session handoff', async () => {
      const fx = await createFixture();
      try {
        const routedClient = (
          fx.controller.state as unknown as {
            routedClient: {
              legacyConnection: () => unknown;
              connectionFor: (peer: string) => unknown;
            };
          }
        ).routedClient;
        const legacyConn = routedClient.legacyConnection();
        expect(legacyConn).toBeTruthy();
        const connectionForSpy = vi
          .spyOn(routedClient, 'connectionFor')
          .mockImplementation((peer: string) => (peer === 'sess-peer' ? legacyConn : null));
        try {
          const sessionStale = fx.makeSession('0.1.164-stale', { hangOpen: true });
          const sessionLive = fx.makeSession('0.1.164');
          const handlers = fx.attachSession(sessionStale, { emitOnlinePresence: true });
          fx.fakeAnSocket.connectSession.mockClear();

          const handoffOpen = fx.controller.ensureLink('sess-peer');
          await fx.env.flushMicrotasks();
          expect(sessionStale.open).toHaveBeenCalledTimes(1);
          expect(fx.fakeAnSocket.connectSession).toHaveBeenCalledTimes(1);

          fx.dropSession(sessionStale, handlers);
          await fx.env.flushMicrotasks();

          // Replacement channel connects (enters sessionWait) and drops before session attaches:
          // must wait passively without calling connectSession() again.
          fx.transport.connectedRelay('sess-peer');
          await fx.env.flushMicrotasks();
          fx.transport.disconnected('sess-peer', { emitOfflinePresence: true });
          await vi.advanceTimersByTimeAsync(4_500);
          expect(fx.fakeAnSocket.connectSession).toHaveBeenCalledTimes(1);

          fx.attachSession(sessionLive);
          await fx.env.flushMicrotasks();
          await expect(handoffOpen).resolves.toMatchObject({ appVersion: '0.1.164' });
          expect(sessionLive.open).toHaveBeenCalledTimes(1);
          expect(fx.fakeAnSocket.connectSession).toHaveBeenCalledTimes(1);
        } finally {
          connectionForSpy.mockRestore();
        }
      } finally {
        await fx.cleanup();
      }
    });

    it('preserves and rehydrates cached subscriptions when a replacement session attaches before online presence', async () => {
      const fx = await createFixture();
      try {
        const session1 = fx.makeSession('0.1.152');
        const session2 = fx.makeSession('0.1.153');
        const handlers1 = fx.attachSession(session1, { emitOnlinePresence: true });
        await fx.controller.subscribe('sess-peer', ['sessions']);
        expect(fx.subscribedChannels).toEqual([['sessions']]);

        fx.dropSession(null, handlers1);
        await fx.env.flushMicrotasks();

        // Replacement channel + session2 attach BEFORE online presence arrives.
        fx.attachSession(session2);
        await fx.env.flushMicrotasks();
        expect(session2.open).toHaveBeenCalledTimes(0);

        // Online presence arrives on session2 -> reopens and rehydrates 'sessions'.
        fx.transport.connectedRelay('sess-peer', { emitOnlinePresence: true });
        await fx.env.flushMicrotasks();
        expect(session2.open).toHaveBeenCalledTimes(1);
        expect(fx.subscribedChannels).toEqual([['sessions'], ['sessions']]);
      } finally {
        await fx.cleanup();
      }
    });

    it('rejects immediately with DEVICE_OFFLINE on directory offline (waiting, during sessionWait, or while a direct channel is still alive) and on final first-drop offline', async () => {
      // 1. Directory offline during recovery wait even while a doomed redial keeps canConnectSession() true.
      const fx1 = await createFixture();
      try {
        const session = fx1.makeSession('0.1.155', { hangOpen: true });
        const handlers = fx1.attachSession(session, { emitOnlinePresence: true });
        fx1.fakeAnSocket.connectSession.mockClear();
        const offlineOpen = fx1.controller.ensureLink('sess-peer');
        await fx1.env.flushMicrotasks();
        fx1.dropSession(session, handlers);
        await fx1.env.flushMicrotasks();
        fx1.fakeAnSocket.canConnectSession.mockReturnValue(true);
        fx1.fakeAnSocket.supports.mockReturnValue(false);
        fx1.onDirectory([]);
        await expect(offlineOpen).rejects.toMatchObject({ code: 'DEVICE_OFFLINE' });
        expect(fx1.fakeAnSocket.connectSession).toHaveBeenCalledTimes(1);
      } finally {
        await fx1.cleanup();
      }

      // 2. Directory offline during sessionWait grace after replacement channel drops.
      const fx2 = await createFixture();
      try {
        const session = fx2.makeSession('0.1.160', { hangOpen: true });
        const handlers = fx2.attachSession(session, { emitOnlinePresence: true });
        const graceOfflineOpen = fx2.controller.ensureLink('sess-peer');
        const graceOfflineExpect = expect(graceOfflineOpen).rejects.toMatchObject({
          code: 'DEVICE_OFFLINE',
        });
        await fx2.env.flushMicrotasks();
        fx2.dropSession(session, handlers);
        await fx2.env.flushMicrotasks();
        fx2.transport.connectedRelay('sess-peer');
        await fx2.env.flushMicrotasks();
        fx2.transport.disconnected('sess-peer', { emitOfflinePresence: true });
        fx2.fakeAnSocket.canConnectSession.mockReturnValue(true);
        fx2.fakeAnSocket.supports.mockReturnValue(false);
        fx2.onDirectory([]);
        await graceOfflineExpect;
      } finally {
        await fx2.cleanup();
      }

      // 3. Roster offline (`online: false`) arriving while a direct channel is still alive
      // (`supports() === true`, `canConnectSession() === true`) is still honored when that channel drops.
      const fx3 = await createFixture();
      try {
        fx3.onDirectory([{ certificate: { deviceId: 'sess-peer' }, online: true } as never]);
        const session = fx3.makeSession('0.1.163', { hangOpen: true });
        const handlers = fx3.attachSession(session, { emitOnlinePresence: true });
        const directRosterOfflineOpen = fx3.controller.ensureLink('sess-peer');
        await fx3.env.flushMicrotasks();
        fx3.onDirectory([{ certificate: { deviceId: 'sess-peer' }, online: false } as never]);
        fx3.dropSession(session, handlers);
        await expect(directRosterOfflineOpen).rejects.toMatchObject({ code: 'DEVICE_OFFLINE' });
      } finally {
        await fx3.cleanup();
      }

      // 4. Final first-drop offline (`canConnectSession=false`, `supports=false`) preserves DEVICE_OFFLINE.
      const fx4 = await createFixture();
      try {
        const session = fx4.makeSession('0.1.162', { hangOpen: true });
        const handlers = fx4.attachSession(session, { emitOnlinePresence: true });
        const finalOfflineOpen = fx4.controller.ensureLink('sess-peer');
        await fx4.env.flushMicrotasks();
        fx4.fakeAnSocket.canConnectSession.mockReturnValue(false);
        fx4.fakeAnSocket.supports.mockReturnValue(false);
        fx4.dropSession(session, handlers);
        await expect(finalOfflineOpen).rejects.toMatchObject({ code: 'DEVICE_OFFLINE' });
      } finally {
        await fx4.cleanup();
      }

      // 5. Silently vanished runner (roster still says online, no replacement arrives): bounded
      // recovery wait rejects with DEVICE_OFFLINE after 6s instead of stalling the 30s budget,
      // even if a replacement channel briefly connects and drops before negotiating a session.
      const fx5 = await createFixture();
      try {
        fx5.fakeAnSocket.pathTo.mockReturnValue('relay' as 'direct');
        const session = fx5.makeSession('0.1.174', { hangOpen: true });
        const handlers = fx5.attachSession(session, { emitOnlinePresence: true });
        const vanishedOpen = fx5.controller.ensureLink('sess-peer');
        const vanishedExpect = expect(vanishedOpen).rejects.toMatchObject({ code: 'DEVICE_OFFLINE' });
        await fx5.env.flushMicrotasks();
        fx5.dropSession(session, handlers);
        await fx5.env.flushMicrotasks();
        // Replacement channel connects at t=1s, sits in sessionWait for 1.5s, then drops;
        // a second replacement connects at t=10.5s without negotiating a session:
        // total recovery wait across routeWait + redial wait must still reject at 11s instead of
        // handing an unready route to routeSessionPeers.openLink() with a fresh grace wait.
        await vi.advanceTimersByTimeAsync(1_000);
        fx5.transport.connectedRelay('sess-peer');
        await fx5.env.flushMicrotasks();
        // A brief OFF -> ON remote-control toggle during replacement routeWait must resume the
        // bounded recovery wait rather than falling through to an unbounded sessionWait.
        fx5.deliverPresence(false);
        fx5.deliverPresence(true);
        await vi.advanceTimersByTimeAsync(1_500);
        fx5.transport.disconnected('sess-peer', { emitOfflinePresence: true });
        await vi.advanceTimersByTimeAsync(8_000);
        fx5.transport.connectedRelay('sess-peer');
        await vi.advanceTimersByTimeAsync(1_000);
        await vanishedExpect;
      } finally {
        await fx5.cleanup();
      }

      // 5b. Roster offline arriving AFTER a retried openLink was dispatched over a relayed session
      // rejects immediately with DEVICE_OFFLINE instead of holding until the 30s deadline.
      const fx5b = await createFixture();
      try {
        fx5b.fakeAnSocket.pathTo.mockReturnValue('relay' as 'direct');
        const sessionStale = fx5b.makeSession('0.1.179-stale', { hangOpen: true });
        const sessionSilent = fx5b.makeSession('0.1.179-silent', { hangOpen: true });
        const handlers = fx5b.attachSession(sessionStale, { emitOnlinePresence: true });
        const retriedOpen = fx5b.controller.ensureLink('sess-peer');
        const retriedExpect = expect(retriedOpen).rejects.toMatchObject({ code: 'DEVICE_OFFLINE' });
        await fx5b.env.flushMicrotasks();
        fx5b.dropSession(sessionStale, handlers);
        await fx5b.env.flushMicrotasks();
        fx5b.attachSession(sessionSilent);
        await fx5b.env.flushMicrotasks();
        expect(sessionSilent.open).toHaveBeenCalledTimes(1);
        fx5b.onDirectory([{ certificate: { deviceId: 'sess-peer' }, online: false } as never]);
        await retriedExpect;
        // Canceling on offline roster uses 'transport-timeout' (preserving Desktop's pending
        // invoke result cache) rather than permanent 'user' close, and rejects any late accept.
        expect(sessionSilent.close).toHaveBeenCalledWith('transport-timeout');
        expect(sessionSilent.close).not.toHaveBeenCalledWith('user');
      } finally {
        await fx5b.cleanup();
      }
    });

    // Basis: Production 2026-12-07T06:13:44.837Z (`735a021d66`, `SYNC_TIMEOUT`, `durationMs=30004`):
    //   when Desktop fell back to shared relay and closed its Agent-Net socket during quit, an
    //   in-flight first-attempt `ensureLink()` over that session ignored the authoritative
    //   `onDirectory(online: false)` update (previously only raced when `inSessionRecovery` was
    //   true) and stalled for the full 30s `LINK_OPEN_BUDGET_MS` deadline.
    // Coverage gap: prior `fx5b` only tested `onDirectory(online: false)` on a retried session
    //   (`inSessionRecovery === true`), leaving first-attempt Agent-Net session opens uncovered.
    // Minimal failing input: first-attempt `ensureLink()` over a relayed Agent-Net session while
    //   a newer `onDirectory(online: false)` or peer removal arrives (plus stale pre-attach offline
    //   roster preservation and direct/TURN -> shared-relay fallback).
    // Tier: unit
    it('aborts first-attempt Agent-Net session openLink on newer directory offline while preserving fresher sessions and live direct paths', async () => {
      // 1. First-attempt relayed session open aborts promptly with DEVICE_OFFLINE when a newer
      //    authoritative directory update marks the peer offline (instead of stalling 30s).
      const fx1 = await createFixture();
      try {
        fx1.fakeAnSocket.pathTo.mockReturnValue('relay' as 'direct');
        fx1.onDirectory([{ certificate: { deviceId: 'sess-peer' }, online: true } as never]);
        const session = fx1.makeSession('0.1.191-first', { hangOpen: true });
        fx1.attachSession(session, { emitOnlinePresence: true });
        const openPromise = fx1.controller.ensureLink('sess-peer');
        const openExpect = expect(openPromise).rejects.toMatchObject({ code: 'DEVICE_OFFLINE' });
        await fx1.env.flushMicrotasks();
        expect(session.open).toHaveBeenCalledTimes(1);

        fx1.onDirectory([{ certificate: { deviceId: 'sess-peer' }, online: false } as never]);
        await openExpect;
        expect(session.close).toHaveBeenCalledWith('transport-timeout');
        expect(session.close).not.toHaveBeenCalledWith('user');
      } finally {
        await fx1.cleanup();
      }

      // 2. Stale pre-attach offline directory snapshot (`directoryOfflineSeq < sessionAttachedSeq`)
      //    does NOT falsely abort a fresher session; a subsequent directory removal (`seq > attach`)
      //    DOES abort promptly even when the peer previously had an older offline seq.
      const fx2 = await createFixture();
      try {
        fx2.fakeAnSocket.pathTo.mockReturnValue('relay' as 'direct');
        fx2.onDirectory([{ certificate: { deviceId: 'sess-peer' }, online: false } as never]);
        let resolveOpen!: (accepted: LinkAcceptPayload) => void;
        const session = fx2.makeSession('0.1.191-fresher');
        session.open.mockImplementationOnce(
          () =>
            new Promise<LinkAcceptPayload>((resolve) => {
              resolveOpen = resolve;
            }),
        );
        fx2.attachSession(session, { emitOnlinePresence: true });
        const openPromise = fx2.controller.ensureLink('sess-peer');
        await fx2.env.flushMicrotasks();
        expect(session.open).toHaveBeenCalledTimes(1);
        expect(session.close).not.toHaveBeenCalled();

        resolveOpen({ appVersion: '0.1.191-fresher', allowlistHash: 'hash-fresher' });
        await expect(openPromise).resolves.toMatchObject({ appVersion: '0.1.191-fresher' });

        // Now test removal after stale offline + newer attach:
        const session2 = fx2.makeSession('0.1.191-removed', { hangOpen: true });
        fx2.controller.closeDevice('sess-peer');
        fx2.onDirectory([{ certificate: { deviceId: 'sess-peer' }, online: false } as never]);
        fx2.attachSession(session2, { emitOnlinePresence: true });
        const openPromise2 = fx2.controller.ensureLink('sess-peer');
        const openExpect2 = expect(openPromise2).rejects.toMatchObject({ code: 'DEVICE_OFFLINE' });
        await fx2.env.flushMicrotasks();
        expect(session2.close).not.toHaveBeenCalled();

        fx2.onDirectory([]);
        await openExpect2;
        expect(session2.close).toHaveBeenCalledWith('transport-timeout');
      } finally {
        await fx2.cleanup();
      }

      // 3. Direct/TURN first-attempt session stays alive across directory offline until falling
      //    back to shared relay (`usesSharedRelay: true`), at which point it aborts promptly.
      const fx3 = await createFixture();
      try {
        fx3.fakeAnSocket.pathTo.mockReturnValue('relay' as 'direct');
        fx3.fakeAnSocket.peerSnapshot.mockReturnValue({
          path: 'relay',
          rttMs: 25,
          usesSharedRelay: false,
        } as never);
        fx3.onDirectory([{ certificate: { deviceId: 'sess-peer' }, online: true } as never]);
        const session = fx3.makeSession('0.1.191-turn', { hangOpen: true });
        fx3.attachSession(session, { emitOnlinePresence: true });
        const openPromise = fx3.controller.ensureLink('sess-peer');
        const openExpect = expect(openPromise).rejects.toMatchObject({ code: 'DEVICE_OFFLINE' });
        await fx3.env.flushMicrotasks();

        fx3.onDirectory([{ certificate: { deviceId: 'sess-peer' }, online: false } as never]);
        await fx3.env.flushMicrotasks();
        expect(session.close).not.toHaveBeenCalled();

        fx3.fakeAnSocket.peerSnapshot.mockReturnValue({
          path: 'relay',
          rttMs: 90,
          usesSharedRelay: true,
        } as never);
        fx3.transport.connectedRelay('sess-peer');
        await openExpect;
        expect(session.close).toHaveBeenCalledWith('transport-timeout');
      } finally {
        await fx3.cleanup();
      }

      // 4. First attempt that starts on legacy (`!willRouteToSession`) and promotes dynamically
      //    into `openOnPrimary` onto a newly attached Agent-Net session on shared relay arms its
      //    directory-offline watch against that promoted session's attach seq and aborts promptly.
      const fx4 = await createFixture();
      try {
        fx4.fakeAnSocket.pathTo.mockReturnValue('relay' as 'direct');
        fx4.fakeAnSocket.knowsPeer.mockReturnValue(false);
        fx4.fakeAnSocket.supports.mockReturnValue(false);
        fx4.fakeAnSocket.canConnectSession.mockReturnValue(false);
        fx4.env.setHostExtraAcceptCapabilities('sess-peer', ['agent-net-node-v2']);
        fx4.env.setHostLinkAcceptDelay('sess-peer', 50);

        const promotedSession = fx4.makeSession('0.1.191-promoted', { hangOpen: true });
        const openPromise = fx4.controller.ensureLink('sess-peer');
        const openExpect = expect(openPromise).rejects.toMatchObject({ code: 'DEVICE_OFFLINE' });
        await fx4.env.flushMicrotasks();

        // Advance past the 50ms legacy accept so `RoutedDeviceLinkClient` enters `openOnPrimary`
        // (waiting for an Agent-Net session), then attach `promotedSession` on shared relay.
        await vi.advanceTimersByTimeAsync(60);
        fx4.fakeAnSocket.knowsPeer.mockReturnValue(true);
        fx4.fakeAnSocket.supports.mockReturnValue(true);
        fx4.fakeAnSocket.canConnectSession.mockReturnValue(true);
        fx4.attachSession(promotedSession, { emitOnlinePresence: true });
        await vi.advanceTimersByTimeAsync(120);
        expect(promotedSession.open).toHaveBeenCalledTimes(1);

        // Newer offline directory update on shared relay must abort the promoted first attempt
        // immediately with DEVICE_OFFLINE instead of hanging until the 30s deadline.
        fx4.onDirectory([{ certificate: { deviceId: 'sess-peer' }, online: false } as never]);
        await openExpect;
        expect(promotedSession.close).toHaveBeenCalledWith('transport-timeout');
      } finally {
        await fx4.cleanup();
      }

      // 5. During recovery, if an in-flight raw fallback open is interrupted by `directory-offline`
      //    in the same turn a fresher replacement session attaches, the raw fallback is retired
      //    through `routedClient` before opening on the replacement session.
      const fx5 = await createFixture();
      try {
        fx5.fakeAnSocket.pathTo.mockReturnValue('relay' as 'direct');
        fx5.env.setHostLinkAcceptDelay('sess-peer', 60_000);
        const sessionStale = fx5.makeSession('0.1.191-stale', { hangOpen: true });
        const sessionReplacement = fx5.makeSession('0.1.191-replacement', { hangOpen: true });
        const staleHandlers = fx5.attachSession(sessionStale, { emitOnlinePresence: true });
        const openPromise = fx5.controller.ensureLink('sess-peer');
        await fx5.env.flushMicrotasks();

        // Drop initial session so recovery enters raw fallback after the 4s session grace.
        fx5.dropSession(sessionStale, staleHandlers);
        await fx5.env.flushMicrotasks();
        fx5.transport.connectedRelay('sess-peer');
        await vi.advanceTimersByTimeAsync(4_020);
        expect(
          fx5.rawSentEnvelopes.filter((env) => env.kind === 'link-open' && env.dst === 'sess-peer')
            .length,
        ).toBeGreaterThanOrEqual(1);

        const routedClient = (
          fx5.controller.state as unknown as {
            routedClient: {
              pending: Map<string, { expectKind?: string }>;
            };
          }
        ).routedClient;
        expect(
          [...routedClient.pending.values()].filter((p) => p.expectKind === 'link-accept'),
        ).toHaveLength(1);

        // Same turn: offline roster resolves `directory-offline`, then a fresher replacement
        // session attaches (`seq > directoryOfflineSeq`).
        fx5.onDirectory([{ certificate: { deviceId: 'sess-peer' }, online: false } as never]);
        fx5.setActiveSession(sessionReplacement);
        fx5.attachSessionHandlers();
        await fx5.env.flushMicrotasks();

        expect(
          [...routedClient.pending.values()].filter((p) => p.expectKind === 'link-accept'),
        ).toHaveLength(0);
        expect(sessionReplacement.open).toHaveBeenCalledTimes(1);
        expect(sessionReplacement.close).not.toHaveBeenCalled();
        sessionReplacement.acceptOpen('0.1.191-replacement');
        await expect(openPromise).resolves.toMatchObject({ appVersion: '0.1.191-replacement' });
      } finally {
        await fx5.cleanup();
      }

      // 6. First attempt where preliminary `connectSession()` fails and `routeSessionPeers`
      //    selects a newly attached session through its own `sessionWait()` -> `sessionLinks.openLink()`
      //    still arms the directory-offline watcher against that session's attach seq.
      const fx6 = await createFixture();
      try {
        fx6.fakeAnSocket.pathTo.mockReturnValue('relay' as 'direct');
        let resolveSessionWaitConnect!: (ok: boolean) => void;
        fx6.fakeAnSocket.connectSession
          .mockResolvedValueOnce(false)
          .mockImplementationOnce(
            () =>
              new Promise<boolean>((resolve) => {
                resolveSessionWaitConnect = resolve;
              }),
          );
        fx6.onDirectory([{ certificate: { deviceId: 'sess-peer' }, online: true } as never]);

        const delayedSession = fx6.makeSession('0.1.191-sessionwait', { hangOpen: true });
        const openPromise = fx6.controller.ensureLink('sess-peer');
        const openExpect = expect(openPromise).rejects.toMatchObject({ code: 'DEVICE_OFFLINE' });
        await fx6.env.flushMicrotasks();

        // Session attaches while `routeSessionPeers`'s internal `sessionWait()` awaits connect().
        fx6.attachSession(delayedSession, { emitOnlinePresence: true });
        resolveSessionWaitConnect(true);
        await fx6.env.flushMicrotasks();
        expect(delayedSession.open).toHaveBeenCalledTimes(1);

        // Newer offline directory update on shared relay must abort promptly (not hang 30s).
        fx6.onDirectory([{ certificate: { deviceId: 'sess-peer' }, online: false } as never]);
        await openExpect;
        expect(delayedSession.close).toHaveBeenCalledWith('transport-timeout');
      } finally {
        await fx6.cleanup();
      }

      // 7. Recovery raw fallback sent on the compatibility legacy carrier, whose route switches
      //    to primary before `directory-offline` + fresher replacement session attach, retires
      //    the legacy carrier's pending `link-accept` before opening on the replacement session.
      const fx7 = await createFixture();
      try {
        fx7.fakeAnSocket.pathTo.mockReturnValue('relay' as 'direct');
        fx7.env.setHostLinkAcceptDelay('sess-peer', 60_000);
        const sessionStale = fx7.makeSession('0.1.191-stale-leg', { hangOpen: true });
        const sessionReplacement = fx7.makeSession('0.1.191-next-leg', { hangOpen: true });
        const staleHandlers = fx7.attachSession(sessionStale, { emitOnlinePresence: true });
        const openPromise = fx7.controller.ensureLink('sess-peer');
        await fx7.env.flushMicrotasks();

        const routedClient = (
          fx7.controller.state as unknown as {
            routedClient: {
              legacyConnection: () => {
                pending: Map<string, { expectKind?: string }>;
                closeLink: (...args: unknown[]) => void;
              } | null;
            };
          }
        ).routedClient;
        const legacy = routedClient.legacyConnection();
        expect(legacy).not.toBeNull();
        const legacyCloseSpy = vi.spyOn(legacy!, 'closeLink');

        // Drop initial session and force fallback onto legacy carrier while primary is temporarily
        // unaware of the peer.
        fx7.dropSession(sessionStale, staleHandlers);
        await fx7.env.flushMicrotasks();
        fx7.fakeAnSocket.knowsPeer.mockReturnValue(false);
        fx7.transport.connectedRelay('sess-peer');
        await vi.advanceTimersByTimeAsync(4_020);
        expect(
          [...legacy!.pending.values()].filter((p) => p.expectKind === 'link-accept'),
        ).toHaveLength(1);

        // Route switches back to primary before `directory-offline` + fresher session attach.
        fx7.fakeAnSocket.knowsPeer.mockReturnValue(true);
        fx7.onDirectory([{ certificate: { deviceId: 'sess-peer' }, online: false } as never]);
        fx7.setActiveSession(sessionReplacement);
        fx7.attachSessionHandlers();
        await fx7.env.flushMicrotasks();

        expect(legacyCloseSpy).toHaveBeenCalledWith('sess-peer', 'transport-timeout', 'outbound');
        expect(
          [...legacy!.pending.values()].filter((p) => p.expectKind === 'link-accept'),
        ).toHaveLength(0);
        expect(sessionReplacement.open).toHaveBeenCalledTimes(1);
        sessionReplacement.acceptOpen('0.1.191-next-leg');
        await expect(openPromise).resolves.toMatchObject({ appVersion: '0.1.191-next-leg' });
        legacyCloseSpy.mockRestore();
      } finally {
        await fx7.cleanup();
      }

      // 8. Compatibility probe dispatched on legacy while `connectionFor()` still points to
      //    primary (`knowsPeer=true`, `supports=false`): retiring on `directory-offline` +
      //    fresher replacement session attach still clears the pending `link-accept` on legacy.
      const fx8 = await createFixture();
      try {
        fx8.fakeAnSocket.pathTo.mockReturnValue('relay' as 'direct');
        fx8.env.setHostLinkAcceptDelay('sess-peer', 60_000);
        const sessionStale = fx8.makeSession('0.1.191-stale-probe', { hangOpen: true });
        const sessionReplacement = fx8.makeSession('0.1.191-next-probe', { hangOpen: true });
        const staleHandlers = fx8.attachSession(sessionStale, { emitOnlinePresence: true });
        const openPromise = fx8.controller.ensureLink('sess-peer');
        await fx8.env.flushMicrotasks();

        const routedClient = (
          fx8.controller.state as unknown as {
            routedClient: {
              connectionFor: (peer: string) => unknown;
              legacyConnection: () => {
                pending: Map<string, { expectKind?: string }>;
                closeLink: (...args: unknown[]) => void;
              } | null;
            };
          }
        ).routedClient;
        const legacy = routedClient.legacyConnection();
        expect(legacy).not.toBeNull();

        fx8.dropSession(sessionStale, staleHandlers);
        await fx8.env.flushMicrotasks();
        // `knowsPeer=true` keeps `connectionFor('sess-peer') === routedClient` (primary), while
        // `supports=false` makes `probeForPeer('sess-peer')` send the fallback probe over legacy.
        fx8.fakeAnSocket.knowsPeer.mockReturnValue(true);
        fx8.fakeAnSocket.supports.mockReturnValue(false);
        expect(routedClient.connectionFor('sess-peer')).toBe(routedClient);
        fx8.transport.connectedRelay('sess-peer');
        await vi.advanceTimersByTimeAsync(4_020);
        expect(
          [...legacy!.pending.values()].filter((p) => p.expectKind === 'link-accept'),
        ).toHaveLength(1);

        fx8.fakeAnSocket.supports.mockReturnValue(true);
        fx8.onDirectory([{ certificate: { deviceId: 'sess-peer' }, online: false } as never]);
        fx8.setActiveSession(sessionReplacement);
        fx8.attachSessionHandlers();
        await fx8.env.flushMicrotasks();

        expect(
          [...legacy!.pending.values()].filter((p) => p.expectKind === 'link-accept'),
        ).toHaveLength(0);
        expect(sessionReplacement.open).toHaveBeenCalledTimes(1);
        sessionReplacement.acceptOpen('0.1.191-next-probe');
        await expect(openPromise).resolves.toMatchObject({ appVersion: '0.1.191-next-probe' });
      } finally {
        await fx8.cleanup();
      }

      // 9. Raw fallback sent on primary, then a legacy route change flips `connectionFor()` onto
      //    legacy before `directory-offline` + fresher replacement session attach: retiring must
      //    close primary directly (clearing primary's pending `link-accept`) instead of re-routing
      //    through `RoutedDeviceLinkClient.closeLink()` onto legacy.
      const fx9 = await createFixture();
      try {
        fx9.fakeAnSocket.pathTo.mockReturnValue('relay' as 'direct');
        fx9.env.setHostLinkAcceptDelay('sess-peer', 60_000);
        const sessionStale = fx9.makeSession('0.1.191-stale-pri', { hangOpen: true });
        const sessionReplacement = fx9.makeSession('0.1.191-next-pri', { hangOpen: true });
        const staleHandlers = fx9.attachSession(sessionStale, { emitOnlinePresence: true });
        const openPromise = fx9.controller.ensureLink('sess-peer');
        await fx9.env.flushMicrotasks();

        const routedClient = (
          fx9.controller.state as unknown as {
            routedClient: {
              pending: Map<string, { expectKind?: string }>;
              connectionFor: (peer: string) => unknown;
              legacyConnection: () => {
                closeLink: (...args: unknown[]) => void;
              } | null;
            };
          }
        ).routedClient;
        const legacy = routedClient.legacyConnection();
        expect(legacy).not.toBeNull();
        const legacyCloseSpy = vi.spyOn(legacy!, 'closeLink');

        fx9.dropSession(sessionStale, staleHandlers);
        await fx9.env.flushMicrotasks();
        fx9.transport.connectedRelay('sess-peer');
        await vi.advanceTimersByTimeAsync(4_020);
        expect(
          [...routedClient.pending.values()].filter((p) => p.expectKind === 'link-accept'),
        ).toHaveLength(1);

        // Route flips to legacy before `directory-offline` + replacement session attach.
        fx9.fakeAnSocket.knowsPeer.mockReturnValue(false);
        expect(routedClient.connectionFor('sess-peer')).toBe(legacy);
        fx9.onDirectory([{ certificate: { deviceId: 'sess-peer' }, online: false } as never]);
        fx9.setActiveSession(sessionReplacement);
        fx9.attachSessionHandlers();
        await fx9.env.flushMicrotasks();

        expect(
          [...routedClient.pending.values()].filter((p) => p.expectKind === 'link-accept'),
        ).toHaveLength(0);
        expect(legacyCloseSpy).not.toHaveBeenCalled();
        expect(sessionReplacement.open).toHaveBeenCalledTimes(1);
        sessionReplacement.acceptOpen('0.1.191-next-pri');
        await expect(openPromise).resolves.toMatchObject({ appVersion: '0.1.191-next-pri' });
        legacyCloseSpy.mockRestore();
      } finally {
        await fx9.cleanup();
      }
    });

    it('preserves resumable session writes across roster-offline aborts and grace expiry, and restores subscriptions on roster-only online transitions (including mid-cleanup)', async () => {
      // 1. If a write from the previous session is awaiting reopen (`hasPendingRequestsTo`),
      // aborting a replacement handshake on offline roster must NOT call closeLink (which sets
      // outboundClosed=true and aborts awaitReopened for the in-flight write).
      const fx5b2 = await createFixture();
      try {
        fx5b2.fakeAnSocket.pathTo.mockReturnValue('relay' as 'direct');
        const sessionOrig = fx5b2.makeSession('0.1.182-orig');
        sessionOrig.open.mockResolvedValueOnce({
          appVersion: '0.1.182-orig',
          allowlistHash: 'hash-0.1.182',
          agentNetInvokeEpoch: 'epoch-1',
          agentNetResumeOnly: true,
        } as never);
        let failWrite: ((res: { ok: false; error: { code: string; message: string } }) => void) | null =
          null;
        sessionOrig.request.mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              failWrite = resolve;
            }) as never,
        );
        const sessionSilent = fx5b2.makeSession('0.1.182-silent', { hangOpen: true });
        const sessionNext = fx5b2.makeSession('0.1.182-next');
        sessionNext.open.mockResolvedValueOnce({
          appVersion: '0.1.182-next',
          allowlistHash: 'hash-0.1.182',
          agentNetInvokeEpoch: 'epoch-1',
          agentNetResumeOnly: true,
        } as never);
        sessionNext.request.mockResolvedValueOnce({
          ok: true,
          result: { ok: true, result: { saved: true } },
        });
        const origH = fx5b2.attachSession(sessionOrig, { emitOnlinePresence: true });
        await fx5b2.controller.ensureLink('sess-peer');

        // Start a non-idempotent write on sessionOrig, then drop sessionOrig -> write waits in awaitReopened().
        const writePromise = fx5b2.controller.invoke<{ saved: boolean }>(
          'sess-peer',
          'maker:send',
          [{ text: 'hi' }],
        );
        await fx5b2.env.flushMicrotasks();
        expect(sessionOrig.request).toHaveBeenCalledTimes(1);
        fx5b2.dropSession(null, origH);
        failWrite!({ ok: false, error: { code: 'DEVICE_OFFLINE', message: 'dropped' } });
        await fx5b2.env.flushMicrotasks();

        // Trigger a retried ensureLink on sessionSilent, then abort it with offline roster:
        // sessionSilent.close must NOT be called (keeping outboundClosed=false for writePromise).
        const silentH = fx5b2.attachSession(sessionSilent);
        const retryOpen = fx5b2.controller.ensureLink('sess-peer');
        const retryExpect = expect(retryOpen).rejects.toMatchObject({ code: 'DEVICE_OFFLINE' });
        await fx5b2.env.flushMicrotasks();
        fx5b2.dropSession(sessionSilent, silentH);
        await fx5b2.env.flushMicrotasks();
        const sessionSilent2 = fx5b2.makeSession('0.1.182-silent2', { hangOpen: true });
        fx5b2.attachSession(sessionSilent2);
        await fx5b2.env.flushMicrotasks();
        fx5b2.onDirectory([{ certificate: { deviceId: 'sess-peer' }, online: false } as never]);
        await retryExpect;
        expect(sessionSilent2.close).not.toHaveBeenCalled();

        // Runner returns on sessionNext with the same invoke epoch -> automatically reopens even
        // with no saved subscriptions and recovers writePromise without any manual ensureLink().
        fx5b2.onDirectory([{ certificate: { deviceId: 'sess-peer' }, online: true } as never]);
        fx5b2.attachSession(sessionNext, { emitOnlinePresence: true });
        await fx5b2.env.flushMicrotasks();
        expect(sessionNext.open).toHaveBeenCalledTimes(1);
        await expect(writePromise).resolves.toEqual({ saved: true });
      } finally {
        await fx5b2.cleanup();
      }

      // 5c. After a roster-offline abort on a kept replacement channel, a roster-only offline ->
      // online transition (without a new presence-changed frame) automatically reopens and
      // restores saved subscriptions without ever sending a permanent 'user' close.
      const fx5c = await createFixture();
      try {
        fx5c.fakeAnSocket.pathTo.mockReturnValue('relay' as 'direct');
        const sInit = fx5c.makeSession('0.1.180-init');
        const sStale = fx5c.makeSession('0.1.180-stale', { hangOpen: true });
        const sLate = fx5c.makeSession('0.1.180-late', { hangOpen: true });
        const initH = fx5c.attachSession(sInit, { emitOnlinePresence: true });
        await fx5c.controller.subscribe('sess-peer', ['sessions']);
        fx5c.subscribedChannels.length = 0;

        fx5c.dropSession(null, initH);
        await fx5c.env.flushMicrotasks();
        const staleH = fx5c.attachSession(sStale, { emitOnlinePresence: true });
        await fx5c.env.flushMicrotasks();
        // Auto-reopen started on sStale; drop sStale and attach sLate (with online presence),
        // then abort on offline roster while channel stays attached.
        fx5c.dropSession(sStale, staleH);
        await fx5c.env.flushMicrotasks();
        fx5c.attachSession(sLate, { emitOnlinePresence: true });
        await fx5c.env.flushMicrotasks();
        expect(sLate.open).toHaveBeenCalledTimes(1);
        fx5c.onDirectory([{ certificate: { deviceId: 'sess-peer' }, online: false } as never]);
        await fx5c.env.flushMicrotasks();
        expect(sLate.close).toHaveBeenCalledWith('transport-timeout');
        expect(sLate.close).not.toHaveBeenCalledWith('user');

        // Roster flips back online WITHOUT a new presence-changed frame -> reopens & restores ['sessions'].
        sLate.open.mockResolvedValueOnce({
          appVersion: '0.1.180',
          allowlistHash: 'hash-0.1.180',
        });
        fx5c.onDirectory([{ certificate: { deviceId: 'sess-peer' }, online: true } as never]);
        await fx5c.env.flushMicrotasks();
        expect(sLate.open).toHaveBeenCalledTimes(2);
        expect(fx5c.subscribedChannels).toEqual([['sessions']]);
      } finally {
        await fx5c.cleanup();
      }

      // 2b. Roster flips back online MID-CLEANUP (synchronously during closeLink before openingLinks
      // unwinds) -> deferredDirectoryReopenPeers preserves the transition and restores ['sessions'].
      const fx5c2 = await createFixture();
      try {
        fx5c2.fakeAnSocket.pathTo.mockReturnValue('relay' as 'direct');
        const sInit = fx5c2.makeSession('0.1.180b-init');
        const sStale = fx5c2.makeSession('0.1.180b-stale', { hangOpen: true });
        const sLate = fx5c2.makeSession('0.1.180b-late', { hangOpen: true });
        const initH = fx5c2.attachSession(sInit, { emitOnlinePresence: true });
        await fx5c2.controller.subscribe('sess-peer', ['sessions']);
        fx5c2.subscribedChannels.length = 0;

        fx5c2.dropSession(null, initH);
        await fx5c2.env.flushMicrotasks();
        const staleH = fx5c2.attachSession(sStale, { emitOnlinePresence: true });
        await fx5c2.env.flushMicrotasks();
        fx5c2.dropSession(sStale, staleH);
        await fx5c2.env.flushMicrotasks();
        fx5c2.attachSession(sLate, { emitOnlinePresence: true });
        await fx5c2.env.flushMicrotasks();
        expect(sLate.open).toHaveBeenCalledTimes(1);

        // Emit online roster right inside closeLink('transport-timeout') while openingLinks still
        // holds the unwinding attempt.
        sLate.open.mockResolvedValueOnce({
          appVersion: '0.1.180b',
          allowlistHash: 'hash-0.1.180b',
        });
        sLate.close.mockImplementationOnce(() => {
          fx5c2.onDirectory([{ certificate: { deviceId: 'sess-peer' }, online: true } as never]);
        });
        fx5c2.onDirectory([{ certificate: { deviceId: 'sess-peer' }, online: false } as never]);
        await fx5c2.env.flushMicrotasks();
        expect(sLate.open).toHaveBeenCalledTimes(2);
        expect(fx5c2.subscribedChannels).toEqual([['sessions']]);
      } finally {
        await fx5c2.cleanup();
      }
    });

    it('handles raw Device-Link fallback drops, retired accepts, late session readiness, and legacy promotion backoff without dialing dropped routes', async () => {
      // 1. Replacement channel completes session grace without negotiating a session and falls
      // back to raw Device Link over Agent-Net; if that channel drops before accepting, recovery
      // returns to bounded passive redial (settling within 6s instead of waiting out 30s).
      const fx5d = await createFixture();
      try {
        fx5d.fakeAnSocket.pathTo.mockReturnValue('relay' as 'direct');
        fx5d.env.loseNextLinkOpens(2);
        const sessionStale = fx5d.makeSession('0.1.181-stale', { hangOpen: true });
        const handlers = fx5d.attachSession(sessionStale, { emitOnlinePresence: true });
        const fallbackDropOpen = fx5d.controller.ensureLink('sess-peer');
        const fallbackDropExpect = expect(fallbackDropOpen).rejects.toMatchObject({
          code: 'DEVICE_OFFLINE',
        });
        await fx5d.env.flushMicrotasks();
        fx5d.dropSession(sessionStale, handlers);
        await fx5d.env.flushMicrotasks();
        // Replacement channel connects and sits past the 4s relay session grace (no session attaches),
        // dispatching a raw Device Link link-open on Agent-Net, then drops 500ms later.
        fx5d.transport.connectedRelay('sess-peer');
        await vi.advanceTimersByTimeAsync(4_500);
        expect(
          fx5d.rawSentEnvelopes.filter((env) => env.kind === 'link-open' && env.dst === 'sess-peer'),
        ).toHaveLength(1);
        fx5d.transport.disconnected('sess-peer', { emitOfflinePresence: true });
        await vi.advanceTimersByTimeAsync(7_000);
        await fallbackDropExpect;
        // Canceling the dropped raw Device-Link handshake must stay local and never send a
        // link-close frame into AgentNetSocket.route() (which would trigger an immediate dial()
        // bypassing scheduled per-peer redial backoff).
        expect(
          fx5d.rawSentEnvelopes.filter((env) => env.kind === 'link-close' && env.dst === 'sess-peer'),
        ).toHaveLength(0);
        expect(
          fx5d.rawSentEnvelopes.filter((env) => env.kind === 'link-open' && env.dst === 'sess-peer'),
        ).toHaveLength(1);
      } finally {
        await fx5d.cleanup();
      }

      // 5e. While a resumable session write (maker:send) is waiting to recover its result, a
      // replacement channel that outlasts the 4s session grace must NOT fall through to raw
      // Device Link (which would invoke noteDeviceLinkLink() and fail the write with DEVICE_OFFLINE);
      // instead it preserves session recovery state so a later session retrieves the write result.
      const fx5e = await createFixture();
      try {
        fx5e.fakeAnSocket.pathTo.mockReturnValue('relay' as 'direct');
        const sessionOrig = fx5e.makeSession('0.1.183-orig');
        sessionOrig.open.mockResolvedValueOnce({
          appVersion: '0.1.183-orig',
          allowlistHash: 'hash-0.1.183',
          agentNetInvokeEpoch: 'epoch-grace',
          agentNetResumeOnly: true,
        } as never);
        let failWrite: ((res: { ok: false; error: { code: string; message: string } }) => void) | null =
          null;
        sessionOrig.request.mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              failWrite = resolve;
            }) as never,
        );
        const sessionNext = fx5e.makeSession('0.1.183-next');
        sessionNext.open.mockResolvedValueOnce({
          appVersion: '0.1.183-next',
          allowlistHash: 'hash-0.1.183',
          agentNetInvokeEpoch: 'epoch-grace',
          agentNetResumeOnly: true,
        } as never);
        sessionNext.request.mockResolvedValueOnce({
          ok: true,
          result: { ok: true, result: { saved: true } },
        });
        const origH = fx5e.attachSession(sessionOrig, { emitOnlinePresence: true });
        await fx5e.controller.ensureLink('sess-peer');

        let writeSettled = false;
        const writePromise = fx5e.controller
          .invoke<{ saved: boolean }>('sess-peer', 'maker:send', [{ text: 'preserve-me' }])
          .finally(() => {
            writeSettled = true;
          });
        await fx5e.env.flushMicrotasks();
        expect(sessionOrig.request).toHaveBeenCalledTimes(1);
        fx5e.dropSession(null, origH);
        failWrite!({ ok: false, error: { code: 'DEVICE_OFFLINE', message: 'dropped' } });
        await fx5e.env.flushMicrotasks();

        // Replacement channel connects and outlasts the 4s relay session grace without a session yet.
        fx5e.transport.connectedRelay('sess-peer');
        const reopenPromise = fx5e.controller.ensureLink('sess-peer');
        const reopenExpect = expect(reopenPromise).rejects.toMatchObject({ code: 'DEVICE_OFFLINE' });
        await vi.advanceTimersByTimeAsync(4_500);
        // Must NOT fall through to raw Device Link or fail the in-flight write.
        expect(
          fx5e.rawSentEnvelopes.filter((env) => env.kind === 'link-open' && env.dst === 'sess-peer'),
        ).toHaveLength(0);
        expect(writeSettled).toBe(false);

        // Even after the 11s recovery budget expires without a session, session recovery state stays intact.
        await vi.advanceTimersByTimeAsync(7_000);
        await reopenExpect;
        expect(
          fx5e.rawSentEnvelopes.filter((env) => env.kind === 'link-open' && env.dst === 'sess-peer'),
        ).toHaveLength(0);
        expect(writeSettled).toBe(false);

        // When the replacement session later attaches with the same invoke epoch, the controller
        // automatically reopens (even with zero subscriptions) and the write recovers.
        fx5e.attachSession(sessionNext, { emitOnlinePresence: true });
        await fx5e.env.flushMicrotasks();
        expect(sessionNext.open).toHaveBeenCalledTimes(1);
        await expect(writePromise).resolves.toEqual({ saved: true });
      } finally {
        await fx5e.cleanup();
      }

      // 5e2. If a pending session write expires during the 6s recovery wait while a replacement
      // channel stays live without negotiating a session, ensureLink() re-checks pending requests
      // and falls back to raw Device Link within the original handshake budget instead of throwing.
      const fx5e2 = await createFixture();
      try {
        fx5e2.fakeAnSocket.pathTo.mockReturnValue('relay' as 'direct');
        const sessionOrig = fx5e2.makeSession('0.1.183b-orig');
        sessionOrig.open.mockResolvedValueOnce({
          appVersion: '0.1.183b-orig',
          allowlistHash: 'hash-0.1.183b',
          agentNetInvokeEpoch: 'epoch-expire',
          agentNetResumeOnly: true,
        } as never);
        let failWrite: ((res: { ok: false; error: { code: string; message: string } }) => void) | null =
          null;
        sessionOrig.request.mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              failWrite = resolve;
            }) as never,
        );
        const origH = fx5e2.attachSession(sessionOrig, { emitOnlinePresence: true });
        await fx5e2.controller.ensureLink('sess-peer');

        // Start a write with a 5s deadline (expires during the 6s recovery wait, rethrowing DEVICE_OFFLINE).
        let writeSettled = false;
        const writePromise = fx5e2.controller
          .invoke<{ saved: boolean }>('sess-peer', 'maker:send', [{ text: 'short-deadline' }], {
            timeoutMs: 5_000,
          })
          .finally(() => {
            writeSettled = true;
          });
        const writeExpect = expect(writePromise).rejects.toMatchObject({ code: 'DEVICE_OFFLINE' });
        await fx5e2.env.flushMicrotasks();
        fx5e2.dropSession(null, origH);
        failWrite!({ ok: false, error: { code: 'DEVICE_OFFLINE', message: 'dropped' } });
        await fx5e2.env.flushMicrotasks();

        // Replacement channel stays live without a session. While the write is still alive (4.5s),
        // ensureLink() must NOT fall back to Device Link. Once the write expires (5s) and the 6s
        // recovery wait finishes, ensureLink() re-checks and succeeds on raw Device Link.
        fx5e2.transport.connectedRelay('sess-peer');
        const reopenPromise = fx5e2.controller.ensureLink('sess-peer');
        await vi.advanceTimersByTimeAsync(4_500);
        expect(writeSettled).toBe(false);
        expect(
          fx5e2.rawSentEnvelopes.filter((env) => env.kind === 'link-open' && env.dst === 'sess-peer'),
        ).toHaveLength(0);
        await vi.advanceTimersByTimeAsync(7_000);
        await writeExpect;
        expect(writeSettled).toBe(true);
        await expect(reopenPromise).resolves.toMatchObject({ appVersion: expect.any(String) });
        expect(
          fx5e2.rawSentEnvelopes.filter((env) => env.kind === 'link-open' && env.dst === 'sess-peer'),
        ).toHaveLength(1);
      } finally {
        await fx5e2.cleanup();
      }

      // 5f. If a raw Device Link fallback receives link-accept right before its Agent-Net channel
      // drops (making outcome.isLive() false when the race settles), ensureLink() must reject the
      // retired accept and continue recovery onto the replacement carrier instead of committing it.
      const fx5f = await createFixture();
      try {
        fx5f.fakeAnSocket.pathTo.mockReturnValue('relay' as 'direct');
        fx5f.env.loseNextLinkOpens(1);
        const sessionStale = fx5f.makeSession('0.1.184-stale', { hangOpen: true });
        const sessionNext = fx5f.makeSession('0.1.184-next');
        const handlers = fx5f.attachSession(sessionStale, { emitOnlinePresence: true });
        let settledAppVersion: string | null = null;
        const openPromise = fx5f.controller.ensureLink('sess-peer').then((accepted) => {
          settledAppVersion = accepted.appVersion;
          return accepted;
        });
        await fx5f.env.flushMicrotasks();
        fx5f.dropSession(sessionStale, handlers);
        await fx5f.env.flushMicrotasks();

        // Replacement channel outlasts 4s relay grace and sends raw Device Link link-open.
        fx5f.transport.connectedRelay('sess-peer');
        await vi.advanceTimersByTimeAsync(4_500);
        const rawOpen = fx5f.rawSentEnvelopes.find(
          (env) => env.kind === 'link-open' && env.dst === 'sess-peer' && typeof env.id === 'string',
        );
        expect(rawOpen?.id).toBeTypeOf('string');

        // Deliver link-accept and immediately drop the channel in the same synchronous turn so
        // outcome.isLive() is false when Promise.race resolves.
        fx5f.deliverLinkAccept(rawOpen!.id!, '0.1.184-retired-raw');
        fx5f.transport.disconnected('sess-peer', { emitOfflinePresence: true });
        await fx5f.env.flushMicrotasks();
        expect(settledAppVersion).toBeNull();

        // Replacement session attaches and satisfies ensureLink() cleanly.
        fx5f.attachSession(sessionNext, { emitOnlinePresence: true });
        await fx5f.env.flushMicrotasks();
        await expect(openPromise).resolves.toMatchObject({ appVersion: '0.1.184-next' });
        expect(sessionNext.open).toHaveBeenCalledTimes(1);
      } finally {
        await fx5f.cleanup();
      }

      // 5g. If a raw Device Link fallback open goes unanswered and the replacement Agent-Net session
      // finishes negotiating on that same channel after the grace period, session readiness wakes
      // the in-flight fallback and completes ensureLink() on the session within the existing deadline.
      const fx5g = await createFixture();
      try {
        fx5g.fakeAnSocket.pathTo.mockReturnValue('relay' as 'direct');
        fx5g.env.loseNextLinkOpens(1);
        const sessionStale = fx5g.makeSession('0.1.185-stale', { hangOpen: true });
        const sessionLate = fx5g.makeSession('0.1.185-late-session');
        const handlers = fx5g.attachSession(sessionStale, { emitOnlinePresence: true });
        const openPromise = fx5g.controller.ensureLink('sess-peer');
        await fx5g.env.flushMicrotasks();
        fx5g.dropSession(sessionStale, handlers);
        await fx5g.env.flushMicrotasks();

        // Replacement channel outlasts 4s relay grace and sends an unanswered raw Device Link open.
        fx5g.transport.connectedRelay('sess-peer');
        await vi.advanceTimersByTimeAsync(4_500);
        expect(
          fx5g.rawSentEnvelopes.filter((env) => env.kind === 'link-open' && env.dst === 'sess-peer'),
        ).toHaveLength(1);

        // Replacement Agent-Net session finishes negotiating on that same channel 500ms later.
        fx5g.setActiveSession(sessionLate);
        fx5g.attachSessionHandlers();
        await fx5g.env.flushMicrotasks();
        await expect(openPromise).resolves.toMatchObject({ appVersion: '0.1.185-late-session' });
        expect(sessionLate.open).toHaveBeenCalledTimes(1);
      } finally {
        await fx5g.cleanup();
      }

      // 5h. Legacy-to-Agent-Net promotion during session recovery must NOT send a raw Agent-Net
      // link-open (which would trigger an immediate dial() bypassing backoff) if the Agent-Net
      // channel dropped before the legacy accept arrived; instead it returns to passive recovery
      // and completes on the replacement session.
      const fx5h = await createFixture();
      try {
        fx5h.fakeAnSocket.pathTo.mockReturnValue('relay' as 'direct');
        const sessionStale = fx5h.makeSession('0.1.191-stale', { hangOpen: true });
        const sessionNext = fx5h.makeSession('0.1.191-next');
        const handlers = fx5h.attachSession(sessionStale, { emitOnlinePresence: true });
        const openPromise = fx5h.controller.ensureLink('sess-peer');
        await fx5h.env.flushMicrotasks();
        fx5h.dropSession(sessionStale, handlers);
        await fx5h.env.flushMicrotasks();

        // Simulate legacy routing whose delayed link-accept advertises agent-net-node-v2 and
        // triggers openOnPrimary promotion AFTER the Agent-Net channel has already dropped.
        fx5h.fakeAnSocket.knowsPeer.mockReturnValue(false);
        fx5h.env.setHostExtraAcceptCapabilities('sess-peer', ['agent-net-node-v2']);
        fx5h.env.setHostLinkAcceptDelay('sess-peer', 50);
        fx5h.transport.connectedRelay('sess-peer');
        await vi.advanceTimersByTimeAsync(4_020);
        // Drop Agent-Net channel before the 50ms legacy link-accept arrives.
        fx5h.transport.disconnected('sess-peer', { emitOfflinePresence: true });
        await vi.advanceTimersByTimeAsync(100);
        // openOnPrimary must NOT send a raw link-open to the disconnected Agent-Net peer.
        expect(
          fx5h.rawSentEnvelopes.filter((env) => env.kind === 'link-open' && env.dst === 'sess-peer'),
        ).toHaveLength(0);

        fx5h.fakeAnSocket.knowsPeer.mockReturnValue(true);
        fx5h.attachSession(sessionNext, { emitOnlinePresence: true });
        await fx5h.env.flushMicrotasks();
        await expect(openPromise).resolves.toMatchObject({ appVersion: '0.1.191-next' });
        expect(
          fx5h.rawSentEnvelopes.filter((env) => env.kind === 'link-open' && env.dst === 'sess-peer'),
        ).toHaveLength(0);
      } finally {
        await fx5h.cleanup();
      }
    });

    it('keeps live direct/TURN channels and live replacement sessions alive across stale offline directory snapshots', async () => {
      // 6. Offline roster update during sessionWait on a RELAYED replacement channel that has not
      // negotiated a session rejects immediately with DEVICE_OFFLINE without leaking into an untracked open.
      const fx6 = await createFixture();
      try {
        fx6.fakeAnSocket.pathTo.mockReturnValue('relay' as 'direct');
        const session = fx6.makeSession('0.1.175', { hangOpen: true });
        const handlers = fx6.attachSession(session, { emitOnlinePresence: true });
        const routeOfflineOpen = fx6.controller.ensureLink('sess-peer');
        const routeOfflineExpect = expect(routeOfflineOpen).rejects.toMatchObject({
          code: 'DEVICE_OFFLINE',
        });
        await fx6.env.flushMicrotasks();
        fx6.dropSession(session, handlers);
        await fx6.env.flushMicrotasks();
        // Relayed replacement channel connects (enters sessionWait, no session yet), then roster marks offline.
        fx6.transport.connectedRelay('sess-peer');
        await fx6.env.flushMicrotasks();
        fx6.onDirectory([{ certificate: { deviceId: 'sess-peer' }, online: false } as never]);
        await routeOfflineExpect;
      } finally {
        await fx6.cleanup();
      }

      // 7. Live replacement DIRECT or TURN (`pathTo === 'relay'` with `usesSharedRelay === false`)
      // channel negotiating a session is NOT aborted by an offline relay roster update.
      const fx7 = await createFixture();
      try {
        fx7.fakeAnSocket.pathTo.mockReturnValue('relay' as 'direct');
        fx7.fakeAnSocket.peerSnapshot.mockReturnValue({
          path: 'relay',
          rttMs: 25,
          usesSharedRelay: false,
        } as never);
        const sessionStale = fx7.makeSession('0.1.176-stale', { hangOpen: true });
        const sessionTurn = fx7.makeSession('0.1.176-turn');
        const handlers = fx7.attachSession(sessionStale, { emitOnlinePresence: true });
        const turnOpen = fx7.controller.ensureLink('sess-peer');
        await fx7.env.flushMicrotasks();
        fx7.dropSession(sessionStale, handlers);
        await fx7.env.flushMicrotasks();
        fx7.transport.connectedRelay('sess-peer');
        await fx7.env.flushMicrotasks();
        // Relay roster marks peer offline, but TURN path (`usesSharedRelay: false`) is live -> must keep waiting.
        fx7.onDirectory([{ certificate: { deviceId: 'sess-peer' }, online: false } as never]);
        await fx7.env.flushMicrotasks();
        fx7.setActiveSession(sessionTurn);
        fx7.attachSessionHandlers();
        await fx7.env.flushMicrotasks();
        await expect(turnOpen).resolves.toMatchObject({ appVersion: '0.1.176-turn' });
        expect(sessionTurn.open).toHaveBeenCalledTimes(1);
      } finally {
        await fx7.cleanup();
      }

      // 8. Live replacement session already available on the shared relay when old session fails
      // after an older offline roster snapshot still supersedes that older snapshot and completes
      // link-open (only a newer offline update may cancel the replacement handshake).
      const fx8 = await createFixture();
      try {
        fx8.fakeAnSocket.pathTo.mockReturnValue('relay' as 'direct');
        const sessionStale = fx8.makeSession('0.1.177-stale', { hangOpen: true });
        const sessionReplacement = fx8.makeSession('0.1.177-replacement', { hangOpen: true });
        const handlers = fx8.attachSession(sessionStale, { emitOnlinePresence: true });
        const openPromise = fx8.controller.ensureLink('sess-peer');
        await fx8.env.flushMicrotasks();
        // Older offline roster snapshot arrives, then stale session fails just as replacement attaches.
        fx8.onDirectory([{ certificate: { deviceId: 'sess-peer' }, online: false } as never]);
        fx8.dropSession(sessionStale, handlers);
        fx8.transport.connectedRelay('sess-peer');
        fx8.setActiveSession(sessionReplacement);
        fx8.attachSessionHandlers();
        await fx8.env.flushMicrotasks();
        expect(sessionReplacement.open).toHaveBeenCalledTimes(1);
        sessionReplacement.acceptOpen('0.1.177-replacement');
        await expect(openPromise).resolves.toMatchObject({ appVersion: '0.1.177-replacement' });
      } finally {
        await fx8.cleanup();
      }
    });

    it('preserves subscription recovery across remote-control toggle-off (including Desktop link-close toggle-off) and interim ensureLink calls', async () => {
      const fx = await createFixture();
      try {
        const sessionInit = fx.makeSession('0.1.159-init');
        const sessionStale = fx.makeSession('0.1.159-stale', { hangOpen: true });
        const sessionSilent = fx.makeSession('0.1.159-silent', { hangOpen: true });
        const initHandlers = fx.attachSession(sessionInit, { emitOnlinePresence: true });
        await fx.controller.subscribe('sess-peer', ['sessions']);
        expect(fx.subscribedChannels).toEqual([['sessions']]);

        fx.dropSession(null, initHandlers);
        await fx.env.flushMicrotasks();
        const staleHandlers = fx.attachSession(sessionStale);
        await fx.env.flushMicrotasks();
        const remoteDisabledOpen = fx.controller.ensureLink('sess-peer');
        await fx.env.flushMicrotasks();
        fx.dropSession(sessionStale, staleHandlers);
        await fx.env.flushMicrotasks();
        fx.attachSession(sessionSilent);
        await fx.env.flushMicrotasks();
        expect(sessionSilent.open).toHaveBeenCalledTimes(1);

        // Desktop sends disabled presence followed by link-close('toggle-off').
        fx.deliverPresence(false);
        await expect(remoteDisabledOpen).rejects.toMatchObject({ code: 'REMOTE_DISABLED' });
        fx.deliverLinkClose('toggle-off');
        await fx.env.flushMicrotasks();

        // An interim ensureLink() while still disabled must reject without disarming recovery.
        await expect(fx.controller.ensureLink('sess-peer')).rejects.toMatchObject({
          code: 'REMOTE_DISABLED',
        });

        // Re-enabling remote control automatically opens a fresh handshake and restores 'sessions'.
        sessionSilent.open.mockResolvedValueOnce({
          appVersion: '0.1.159',
          allowlistHash: 'hash-0.1.159',
        });
        fx.deliverPresence(true);
        await fx.env.flushMicrotasks();
        expect(sessionSilent.open).toHaveBeenCalledTimes(2);
        expect(fx.subscribedChannels).toEqual([['sessions'], ['sessions']]);
      } finally {
        await fx.cleanup();
      }
    });

    it('recovers cleanly when remote control toggles OFF -> ON during the first handshake or in the same batch during retry (including at the retry cap)', async () => {
      // 1. Toggle OFF -> ON while the first handshake is pending must not poison later session-drop recovery.
      const fx1 = await createFixture();
      try {
        const sessionStale = fx1.makeSession('0.1.165-stale', { hangOpen: true });
        const sessionLive = fx1.makeSession('0.1.165');
        const handlers = fx1.attachSession(sessionStale, { emitOnlinePresence: true });
        const openPromise = fx1.controller.ensureLink('sess-peer');
        await fx1.env.flushMicrotasks();
        fx1.deliverPresence(false);
        fx1.deliverPresence(true);
        fx1.dropSession(sessionStale, handlers);
        await fx1.env.flushMicrotasks();
        fx1.attachSession(sessionLive);
        await fx1.env.flushMicrotasks();
        await expect(openPromise).resolves.toMatchObject({ appVersion: '0.1.165' });
        expect(sessionLive.open).toHaveBeenCalledTimes(1);
      } finally {
        await fx1.cleanup();
      }

      // 2. Same-batch OFF -> ON during a retried open leaves the live handshake alone (never
      // sending a permanent 'toggle-off' close) and restores topics once the handshake accepts.
      const fx2 = await createFixture();
      try {
        const sessionInit = fx2.makeSession('0.1.166-init');
        const sessionStale = fx2.makeSession('0.1.166-stale', { hangOpen: true });
        const sessionLive = fx2.makeSession('0.1.166-live', { hangOpen: true });
        const initHandlers = fx2.attachSession(sessionInit, { emitOnlinePresence: true });
        await fx2.controller.subscribe('sess-peer', ['sessions']);
        fx2.dropSession(null, initHandlers);
        await fx2.env.flushMicrotasks();
        const staleHandlers = fx2.attachSession(sessionStale);
        await fx2.env.flushMicrotasks();
        const sameBatchOpen = fx2.controller.ensureLink('sess-peer');
        await fx2.env.flushMicrotasks();
        fx2.dropSession(sessionStale, staleHandlers);
        await fx2.env.flushMicrotasks();
        fx2.attachSession(sessionLive);
        await fx2.env.flushMicrotasks();
        expect(sessionLive.open).toHaveBeenCalledTimes(1);

        fx2.deliverPresence(false);
        fx2.deliverPresence(true);
        await fx2.env.flushMicrotasks();
        expect(sessionLive.close).not.toHaveBeenCalled();
        expect(sessionLive.open).toHaveBeenCalledTimes(1);
        sessionLive.acceptOpen('0.1.166');
        await expect(sameBatchOpen).resolves.toMatchObject({ appVersion: '0.1.166' });
        await fx2.env.flushMicrotasks();
        expect(sessionLive.close).not.toHaveBeenCalled();
        expect(sessionLive.open).toHaveBeenCalledTimes(1);
        expect(fx2.subscribedChannels).toEqual([['sessions'], ['sessions']]);
      } finally {
        await fx2.cleanup();
      }

      // 3. Same-batch OFF -> ON at the retry cap also leaves the live handshake alone (never
      // sending 'toggle-off' or failing with REMOTE_DISABLED) and completes cleanly on accept.
      const fx3 = await createFixture();
      try {
        const sessionInit = fx3.makeSession('0.1.167-init');
        const sessionStale1 = fx3.makeSession('0.1.167-stale-1', { hangOpen: true });
        const sessionStale2 = fx3.makeSession('0.1.167-stale-2', { hangOpen: true });
        const sessionLive = fx3.makeSession('0.1.167-live', { hangOpen: true });
        const initHandlers = fx3.attachSession(sessionInit, { emitOnlinePresence: true });
        await fx3.controller.subscribe('sess-peer', ['sessions']);
        fx3.subscribedChannels.length = 0;

        fx3.dropSession(null, initHandlers);
        await fx3.env.flushMicrotasks();
        const h1 = fx3.attachSession(sessionStale1);
        await fx3.env.flushMicrotasks();
        const capBatchOpen = fx3.controller.ensureLink('sess-peer');
        await fx3.env.flushMicrotasks();

        fx3.dropSession(sessionStale1, h1);
        await fx3.env.flushMicrotasks();
        const h2 = fx3.attachSession(sessionStale2);
        await fx3.env.flushMicrotasks();

        fx3.dropSession(sessionStale2, h2);
        await fx3.env.flushMicrotasks();
        fx3.attachSession(sessionLive);
        await fx3.env.flushMicrotasks();
        expect(sessionLive.open).toHaveBeenCalledTimes(1);

        fx3.deliverPresence(false);
        fx3.deliverPresence(true);
        await fx3.env.flushMicrotasks();
        expect(sessionLive.close).not.toHaveBeenCalled();
        expect(sessionLive.open).toHaveBeenCalledTimes(1);
        sessionLive.acceptOpen('0.1.167');
        await expect(capBatchOpen).resolves.toMatchObject({ appVersion: '0.1.167' });
        await fx3.env.flushMicrotasks();
        expect(sessionLive.close).not.toHaveBeenCalled();
        expect(sessionLive.open).toHaveBeenCalledTimes(1);
        expect(fx3.subscribedChannels).toEqual([['sessions']]);
      } finally {
        await fx3.cleanup();
      }

      // 4. Disabled presence + link-close('toggle-off') + enabled presence in one batch during retry:
      // the invalidated old attempt must NOT close the replacement handshake started by enabled presence.
      const fx4 = await createFixture();
      try {
        const sessionInit = fx4.makeSession('0.1.168-init');
        const sessionStale = fx4.makeSession('0.1.168-stale', { hangOpen: true });
        const sessionLive = fx4.makeSession('0.1.168-live', { hangOpen: true });
        const initHandlers = fx4.attachSession(sessionInit, { emitOnlinePresence: true });
        await fx4.controller.subscribe('sess-peer', ['sessions']);
        fx4.subscribedChannels.length = 0;

        fx4.dropSession(null, initHandlers);
        await fx4.env.flushMicrotasks();
        const staleHandlers = fx4.attachSession(sessionStale);
        await fx4.env.flushMicrotasks();
        const oldOpen = fx4.controller.ensureLink('sess-peer');
        await fx4.env.flushMicrotasks();
        fx4.dropSession(sessionStale, staleHandlers);
        await fx4.env.flushMicrotasks();
        const liveHandlers = fx4.attachSession(sessionLive);
        await fx4.env.flushMicrotasks();
        expect(sessionLive.open).toHaveBeenCalledTimes(1);

        sessionLive.open.mockResolvedValueOnce({
          appVersion: '0.1.168',
          allowlistHash: 'hash-0.1.168',
        });
        fx4.deliverPresence(false);
        liveHandlers.onClose?.('toggle-off');
        fx4.deliverPresence(true);
        await expect(oldOpen).rejects.toMatchObject({ code: 'LINK_NOT_OPEN' });
        await fx4.env.flushMicrotasks();
        expect(sessionLive.close).not.toHaveBeenCalled();
        expect(fx4.subscribedChannels).toEqual([['sessions']]);
      } finally {
        await fx4.cleanup();
      }

      // 5. Explicit remote-control disablement survives a subsequent channel drop (synthetic offline
      // presence) and rejects promptly with REMOTE_DISABLED instead of waiting for redial.
      const fx5 = await createFixture();
      try {
        const session = fx5.makeSession('0.1.169', { hangOpen: true });
        const handlers = fx5.attachSession(session, { emitOnlinePresence: true });
        const openPromise = fx5.controller.ensureLink('sess-peer');
        await fx5.env.flushMicrotasks();
        fx5.deliverPresence(false);
        fx5.dropSession(session, handlers);
        await expect(openPromise).rejects.toMatchObject({ code: 'REMOTE_DISABLED' });
      } finally {
        await fx5.cleanup();
      }
    });

    it('cancels session recovery immediately on closeDevice (sending user close frame) and preserves ACCESS_REVOKED on revocation', async () => {
      // 1. closeDevice() during recovery wait rejects with LINK_NOT_OPEN even if canConnectSession() is false.
      const fx1 = await createFixture();
      try {
        const session = fx1.makeSession('0.1.154', { hangOpen: true });
        const handlers = fx1.attachSession(session, { emitOnlinePresence: true });
        const canceledOpen = fx1.controller.ensureLink('sess-peer');
        await fx1.env.flushMicrotasks();
        fx1.dropSession(session, handlers);
        await fx1.env.flushMicrotasks();
        fx1.fakeAnSocket.canConnectSession.mockReturnValue(false);
        await fx1.controller.closeDevice('sess-peer');
        await expect(canceledOpen).rejects.toMatchObject({ code: 'LINK_NOT_OPEN' });
      } finally {
        await fx1.cleanup();
      }

      // 2. closeDevice() during sessionWait grace and after a retried session open() settles immediately
      // and sends the 'user' close frame over the live session before hiding it.
      const fx2 = await createFixture();
      try {
        const sessionStale = fx2.makeSession('0.1.157-stale', { hangOpen: true });
        const handlers = fx2.attachSession(sessionStale, { emitOnlinePresence: true });
        const graceCancelOpen = fx2.controller.ensureLink('sess-peer');
        await fx2.env.flushMicrotasks();
        fx2.dropSession(sessionStale, handlers);
        await fx2.env.flushMicrotasks();
        fx2.transport.connectedRelay('sess-peer');
        await fx2.env.flushMicrotasks();
        await fx2.controller.closeDevice('sess-peer');
        await expect(graceCancelOpen).rejects.toMatchObject({ code: 'LINK_NOT_OPEN' });
      } finally {
        await fx2.cleanup();
      }

      const fx3 = await createFixture();
      try {
        const sessionStale = fx3.makeSession('0.1.158-stale', { hangOpen: true });
        const sessionSilent = fx3.makeSession('0.1.158-silent', { hangOpen: true });
        const handlers = fx3.attachSession(sessionStale, { emitOnlinePresence: true });
        const dispatchedCancelOpen = fx3.controller.ensureLink('sess-peer');
        await fx3.env.flushMicrotasks();
        fx3.dropSession(sessionStale, handlers);
        await fx3.env.flushMicrotasks();
        fx3.attachSession(sessionSilent);
        await fx3.env.flushMicrotasks();
        expect(sessionSilent.open).toHaveBeenCalledTimes(1);
        await fx3.controller.closeDevice('sess-peer');
        await expect(dispatchedCancelOpen).rejects.toMatchObject({ code: 'LINK_NOT_OPEN' });
        expect(sessionSilent.close).toHaveBeenCalledWith('user');
      } finally {
        await fx3.cleanup();
      }

      // 3. Peer link-close('revoked') preserves ACCESS_REVOKED (both while open is pending and
      // when revocation arrives right after accept commits before a waiting invoke dispatches).
      const fx4 = await createFixture();
      try {
        const session = fx4.makeSession('0.1.161', { hangOpen: true });
        fx4.attachSession(session, { emitOnlinePresence: true });
        const revokedOpen = fx4.controller.ensureLink('sess-peer');
        await fx4.env.flushMicrotasks();
        fx4.deliverLinkClose('revoked');
        await expect(revokedOpen).rejects.toMatchObject({ code: 'ACCESS_REVOKED' });
      } finally {
        await fx4.cleanup();
      }

      const fx5 = await createFixture();
      try {
        const session = fx5.makeSession('0.1.178', { hangOpen: true });
        const handlers = fx5.attachSession(session, { emitOnlinePresence: true });
        const invokePromise = fx5.controller.invoke('sess-peer', 'local-db:sessions:list', []);
        const invokeExpect = expect(invokePromise).rejects.toMatchObject({
          code: 'ACCESS_REVOKED',
        });
        await fx5.env.flushMicrotasks();
        // Accept resolves, then revocation arrives right as accept commits before invoke dispatches.
        session.acceptOpen('0.1.178');
        queueMicrotask(() => {
          handlers.onClose?.('revoked');
        });
        await fx5.env.flushMicrotasks();
        await invokeExpect;
        expect(session.request).not.toHaveBeenCalled();
      } finally {
        await fx5.cleanup();
      }
    });

    it('restores subscriptions on mid-cleanup re-enable, maps confirmed offline after LINK_NOT_OPEN to DEVICE_OFFLINE, and leaves a second controller on the same runner undisturbed', async () => {
      // 1. Mid-cleanup re-enable: enabled presence arrives after REMOTE_DISABLED cancels a retried
      // handshake (inside closeLink) but before ensureLink()'s finally clears openingLinks.
      const fx1 = await createFixture();
      try {
        const sessionInit = fx1.makeSession('0.1.186-init');
        const sessionStale = fx1.makeSession('0.1.186-stale', { hangOpen: true });
        const sessionLive = fx1.makeSession('0.1.186-live', { hangOpen: true });
        const initH = fx1.attachSession(sessionInit, { emitOnlinePresence: true });
        await fx1.controller.subscribe('sess-peer', ['sessions']);
        fx1.subscribedChannels.length = 0;

        fx1.dropSession(null, initH);
        await fx1.env.flushMicrotasks();
        const staleH = fx1.attachSession(sessionStale);
        await fx1.env.flushMicrotasks();
        const openPromise = fx1.controller.ensureLink('sess-peer');
        const openExpect = expect(openPromise).rejects.toMatchObject({ code: 'REMOTE_DISABLED' });
        await fx1.env.flushMicrotasks();
        fx1.dropSession(sessionStale, staleH);
        await fx1.env.flushMicrotasks();
        fx1.attachSession(sessionLive);
        await fx1.env.flushMicrotasks();
        expect(sessionLive.open).toHaveBeenCalledTimes(1);

        // Simulate enabled presence arriving right as closeLink('toggle-off') runs, while
        // openingLinks still holds the unwinding attempt.
        sessionLive.open.mockResolvedValueOnce({
          appVersion: '0.1.186-live',
          allowlistHash: 'hash-0.1.186',
        });
        sessionLive.close.mockImplementationOnce(() => {
          fx1.deliverPresence(true);
        });
        fx1.deliverPresence(false);
        await openExpect;
        await fx1.env.flushMicrotasks();
        expect(sessionLive.open).toHaveBeenCalledTimes(2);
        expect(fx1.subscribedChannels).toEqual([['sessions']]);
      } finally {
        await fx1.cleanup();
      }

      // 2. Session drops with LINK_NOT_OPEN and relay directory confirms offline during recovery
      // wait -> must reject with DEVICE_OFFLINE (not stale LINK_NOT_OPEN).
      const fx2 = await createFixture();
      try {
        fx2.fakeAnSocket.pathTo.mockReturnValue('relay' as 'direct');
        const session = fx2.makeSession('0.1.187', { hangOpen: true });
        const handlers = fx2.attachSession(session, { emitOnlinePresence: true });
        const openPromise = fx2.controller.ensureLink('sess-peer');
        const openExpect = expect(openPromise).rejects.toMatchObject({ code: 'DEVICE_OFFLINE' });
        await fx2.env.flushMicrotasks();
        // Fail the in-flight open with LINK_NOT_OPEN and drop the session.
        session.failOpen('LINK_NOT_OPEN');
        fx2.dropSession(null, handlers);
        await fx2.env.flushMicrotasks();
        // Relay directory confirms peer offline while recovery is waiting.
        fx2.onDirectory([{ certificate: { deviceId: 'sess-peer' }, online: false } as never]);
        await openExpect;
      } finally {
        await fx2.cleanup();
      }

      // 3. Same-session recovery after roster-offline abort with a pending write: abandoning the
      // silent handshake without closeLink (keeping outboundClosed=false) still supersedes the
      // abandoned handshake when the runner returns on that same session, recovering the write.
      const fx3 = await createFixture();
      try {
        fx3.fakeAnSocket.pathTo.mockReturnValue('relay' as 'direct');
        const sessionOrig = fx3.makeSession('0.1.189-orig');
        sessionOrig.open.mockResolvedValueOnce({
          appVersion: '0.1.189-orig',
          allowlistHash: 'hash-0.1.189',
          agentNetInvokeEpoch: 'epoch-same-sess',
          agentNetResumeOnly: true,
        } as never);
        let failWrite: ((res: { ok: false; error: { code: string; message: string } }) => void) | null =
          null;
        sessionOrig.request.mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              failWrite = resolve;
            }) as never,
        );
        const sessionSilent = fx3.makeSession('0.1.189-silent', { hangOpen: true });
        const sessionKept = fx3.makeSession('0.1.189-kept', { hangOpen: true });
        const origH = fx3.attachSession(sessionOrig, { emitOnlinePresence: true });
        await fx3.controller.ensureLink('sess-peer');

        const writePromise = fx3.controller.invoke<{ recoveredSameSession: boolean }>(
          'sess-peer',
          'maker:send',
          [{ text: 'same-session' }],
        );
        await fx3.env.flushMicrotasks();
        fx3.dropSession(null, origH);
        failWrite!({ ok: false, error: { code: 'DEVICE_OFFLINE', message: 'dropped' } });
        await fx3.env.flushMicrotasks();

        const silentH = fx3.attachSession(sessionSilent);
        const retryOpen = fx3.controller.ensureLink('sess-peer');
        const retryExpect = expect(retryOpen).rejects.toMatchObject({ code: 'DEVICE_OFFLINE' });
        await fx3.env.flushMicrotasks();
        fx3.dropSession(sessionSilent, silentH);
        await fx3.env.flushMicrotasks();
        fx3.attachSession(sessionKept, { emitOnlinePresence: true });
        await fx3.env.flushMicrotasks();
        expect(sessionKept.open).toHaveBeenCalledTimes(1);

        // Roster goes offline while sessionKept.open() #1 is still hanging unanswered.
        fx3.onDirectory([{ certificate: { deviceId: 'sess-peer' }, online: false } as never]);
        await retryExpect;
        expect(sessionKept.close).not.toHaveBeenCalled();

        // Runner returns on the SAME sessionKept while open #1 is still hanging: auto-reopen
        // must supersede open #1 with a fresh open #2 and recover writePromise.
        sessionKept.open.mockResolvedValueOnce({
          appVersion: '0.1.189-kept',
          allowlistHash: 'hash-0.1.189',
          agentNetInvokeEpoch: 'epoch-same-sess',
          agentNetResumeOnly: true,
        } as never);
        sessionKept.request.mockResolvedValueOnce({
          ok: true,
          result: { ok: true, result: { recoveredSameSession: true } },
        });
        fx3.onDirectory([{ certificate: { deviceId: 'sess-peer' }, online: true } as never]);
        await fx3.env.flushMicrotasks();
        expect(sessionKept.open).toHaveBeenCalledTimes(2);
        await expect(writePromise).resolves.toEqual({ recoveredSameSession: true });
      } finally {
        await fx3.cleanup();
      }

      // 4. Direct/TURN -> shared-relay path fallback while roster is already marked offline wakes
      // the pending retried open immediately with DEVICE_OFFLINE (without waiting 30s).
      const fx4 = await createFixture();
      try {
        fx4.fakeAnSocket.pathTo.mockReturnValue('relay' as 'direct');
        fx4.fakeAnSocket.peerSnapshot.mockReturnValue({
          path: 'relay',
          rttMs: 20,
          usesSharedRelay: false,
        } as never);
        const sessionStale = fx4.makeSession('0.1.190-stale', { hangOpen: true });
        const sessionTurn = fx4.makeSession('0.1.190-turn', { hangOpen: true });
        const staleH = fx4.attachSession(sessionStale, { emitOnlinePresence: true });
        const openPromise = fx4.controller.ensureLink('sess-peer');
        const openExpect = expect(openPromise).rejects.toMatchObject({ code: 'DEVICE_OFFLINE' });
        await fx4.env.flushMicrotasks();
        fx4.dropSession(sessionStale, staleH);
        await fx4.env.flushMicrotasks();
        fx4.attachSession(sessionTurn);
        await fx4.env.flushMicrotasks();
        expect(sessionTurn.open).toHaveBeenCalledTimes(1);

        // Roster marks peer offline while TURN path (`usesSharedRelay: false`) is still active:
        // must keep waiting without aborting.
        fx4.onDirectory([{ certificate: { deviceId: 'sess-peer' }, online: false } as never]);
        await fx4.env.flushMicrotasks();
        expect(sessionTurn.close).not.toHaveBeenCalled();

        // Path falls back in-place to the shared relay (`usesSharedRelay: true`) with NO new
        // directory update -> must re-evaluate offline status immediately and reject DEVICE_OFFLINE.
        fx4.fakeAnSocket.peerSnapshot.mockReturnValue({
          path: 'relay',
          rttMs: 85,
          usesSharedRelay: true,
        } as never);
        fx4.transport.connectedRelay('sess-peer');
        await openExpect;
        expect(sessionTurn.close).toHaveBeenCalledWith('transport-timeout');
      } finally {
        await fx4.cleanup();
      }

      // 5. Recovery blast-radius through a single shared runner serving both Controller A and
      // Controller B: Controller A's session drops and recovers while Controller B's already-
      // dispatched invoke completes through the shared runner undisturbed.
      const fxA = await createFixture();
      const authB = {
        deviceId: 'web-peer-b',
        deviceName: 'Cindy Web B',
        getRegion: () => 'cn' as const,
        getUserId: () => 'user-a',
        getAccessToken: vi.fn(async () => 'tok-live-b'),
        refreshAccessToken: vi.fn(async () => 'tok-live-b'),
        getPublicEndpoints: () => ({ agentNetApiBaseUrl: 'https://agent-net.cindy.com.cn' }),
      };
      const controllerB = new BrowserNaraController(authB as never);
      const { fakeAnSocket: fakeAnSocketB, createTransport: createTransportB } =
        installFakeAgentNetPrimary(fxA.env, controllerB);
      fakeAnSocketB.canConnectSession.mockReturnValue(true);
      fakeAnSocketB.supports.mockReturnValue(true);
      try {
        const runnerLinks = new Map<string, { open: boolean; openCount: number; closeReasons: string[] }>();
        const runnerInFlight: Array<{
          controllerId: string;
          channel: string;
          resolve: (res: unknown) => void;
        }> = [];
        const createRunnerSession = (
          controllerId: string,
          version: string,
          opts?: { hangOpen?: boolean; deferRequests?: boolean },
        ) => {
          const base = fxA.makeSession(version, { hangOpen: opts?.hangOpen });
          const origOpen = base.open.getMockImplementation()!;
          base.open.mockImplementation(() => {
            const state = runnerLinks.get(controllerId) ?? {
              open: false,
              openCount: 0,
              closeReasons: [],
            };
            state.openCount += 1;
            runnerLinks.set(controllerId, state);
            if (opts?.hangOpen) {
              return origOpen();
            }
            state.open = true;
            return Promise.resolve({ appVersion: version, allowlistHash: `hash-${version}` });
          });
          base.close.mockImplementation((reason?: string) => {
            const state = runnerLinks.get(controllerId);
            if (state) {
              state.open = false;
              state.closeReasons.push(String(reason ?? 'unknown'));
            }
            if (reason !== 'transport-timeout') {
              for (let i = runnerInFlight.length - 1; i >= 0; i -= 1) {
                if (runnerInFlight[i]!.controllerId === controllerId) {
                  runnerInFlight[i]!.resolve({
                    ok: false,
                    error: { code: 'LINK_NOT_OPEN', message: `closed (${reason})` },
                  });
                  runnerInFlight.splice(i, 1);
                }
              }
            }
          });
          base.request.mockImplementation((channel: string) => {
            const state = runnerLinks.get(controllerId);
            if (!state?.open) {
              return Promise.resolve({
                ok: false,
                error: { code: 'LINK_NOT_OPEN', message: 'runner link not open' },
              }) as never;
            }
            if (opts?.deferRequests) {
              return new Promise((resolve) => {
                runnerInFlight.push({ controllerId, channel, resolve });
              }) as never;
            }
            return Promise.resolve({
              ok: true,
              result: { ok: true, result: { controllerId, channel } },
            }) as never;
          });
          return base;
        };
        const flushRunnerInvokes = () => {
          for (const item of runnerInFlight.splice(0)) {
            const state = runnerLinks.get(item.controllerId);
            if (!state?.open) {
              item.resolve({
                ok: false,
                error: { code: 'LINK_NOT_OPEN', message: 'runner link closed before reply' },
              });
            } else {
              item.resolve({
                ok: true,
                result: { ok: true, result: { controllerId: item.controllerId, channel: item.channel } },
              });
            }
          }
        };

        await controllerB.start();
        await fxA.env.flushMicrotasks();
        const transportB = await createTransportB();
        const useSessionsB = fakeAnSocketB.useSessions.mock.calls[0]?.[0] as
          | { handlers?: (peer: string) => { onBroken?: (code: string) => void } }
          | undefined;
        const sessionB = createRunnerSession('web-peer-b', '0.1.188-b', { deferRequests: true });
        fakeAnSocketB.session.mockImplementation((peer: string) =>
          peer === 'sess-peer' ? (sessionB as never) : null,
        );
        transportB.connectedRelay('sess-peer', { emitOnlinePresence: true });
        useSessionsB?.handlers?.('sess-peer');
        await fxA.env.flushMicrotasks();
        await controllerB.ensureLink('sess-peer');
        const invokeB = controllerB.invoke<{ controllerId: string; channel: string }>(
          'sess-peer',
          'local-db:sessions:list',
          [],
        );
        await fxA.env.flushMicrotasks();
        expect(runnerInFlight).toHaveLength(1);

        // Controller A's session drops mid-open and recovers onto a replacement session on the
        // same shared runner, then completes an invoke through it.
        const sessionA1 = createRunnerSession('web-self', '0.1.188-a1', { hangOpen: true });
        const sessionA2 = createRunnerSession('web-self', '0.1.188-a2');
        const handlersA1 = fxA.attachSession(sessionA1, { emitOnlinePresence: true });
        const openA = fxA.controller.ensureLink('sess-peer');
        await fxA.env.flushMicrotasks();
        fxA.dropSession(sessionA1, handlersA1);
        await fxA.env.flushMicrotasks();
        fxA.attachSession(sessionA2, { emitOnlinePresence: true });
        await expect(openA).resolves.toMatchObject({ appVersion: '0.1.188-a2' });
        await expect(
          fxA.controller.invoke<{ controllerId: string; channel: string }>(
            'sess-peer',
            'local-db:sessions:list',
            [],
          ),
        ).resolves.toEqual({ controllerId: 'web-self', channel: 'local-db:sessions:list' });

        // Shared runner completes Controller B's already-dispatched invoke cleanly; B's link was
        // never closed or re-opened.
        flushRunnerInvokes();
        await expect(invokeB).resolves.toEqual({
          controllerId: 'web-peer-b',
          channel: 'local-db:sessions:list',
        });
        expect(runnerLinks.get('web-peer-b')).toEqual({ open: true, openCount: 1, closeReasons: [] });
        expect(runnerLinks.get('web-self')?.open).toBe(true);
      } finally {
        await controllerB.stop();
        await fxA.cleanup();
      }
    });

    it('honors redial backoff after a pending write expires mid-negotiation and rechecks stale recovery-wait wakes in both orderings', async () => {
      // 1. Last pending write expires while a replacement channel is negotiating a session and
      // that channel then drops -> must stay in passive recovery (no connectSession() call).
      const fx1 = await createFixture();
      try {
        fx1.fakeAnSocket.pathTo.mockReturnValue('relay' as 'direct');
        const sessionOrig = fx1.makeSession('0.1.192-orig');
        sessionOrig.open.mockResolvedValueOnce({
          appVersion: '0.1.192-orig',
          allowlistHash: 'hash-0.1.192',
          agentNetInvokeEpoch: 'epoch-backoff',
          agentNetResumeOnly: true,
        } as never);
        let failWrite: ((res: { ok: false; error: { code: string; message: string } }) => void) | null =
          null;
        sessionOrig.request.mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              failWrite = resolve;
            }) as never,
        );
        const origH = fx1.attachSession(sessionOrig, { emitOnlinePresence: true });
        await fx1.controller.ensureLink('sess-peer');

        const writePromise = fx1.controller.invoke('sess-peer', 'maker:send', [{ text: 'expire' }], {
          timeoutMs: 1_000,
        });
        const writeExpect = expect(writePromise).rejects.toMatchObject({ code: 'DEVICE_OFFLINE' });
        await fx1.env.flushMicrotasks();
        fx1.dropSession(null, origH);
        failWrite!({ ok: false, error: { code: 'DEVICE_OFFLINE', message: 'dropped' } });
        await fx1.env.flushMicrotasks();
        fx1.fakeAnSocket.connectSession.mockClear();

        // Replacement channel connects (enters sessionWait), write expires at 1s, then channel
        // drops at 1.5s: recovery must NOT call connectSession() again after disconnect.
        fx1.transport.connectedRelay('sess-peer');
        const reopenPromise = fx1.controller.ensureLink('sess-peer');
        await vi.advanceTimersByTimeAsync(1_500);
        await writeExpect;
        fx1.fakeAnSocket.connectSession.mockClear();
        fx1.transport.disconnected('sess-peer', { emitOfflinePresence: true });
        await fx1.env.flushMicrotasks();
        expect(fx1.fakeAnSocket.connectSession).not.toHaveBeenCalled();

        const sessionNext = fx1.makeSession('0.1.192-next');
        fx1.attachSession(sessionNext, { emitOnlinePresence: true });
        await expect(reopenPromise).resolves.toMatchObject({ appVersion: '0.1.192-next' });
        expect(fx1.fakeAnSocket.connectSession).not.toHaveBeenCalled();
      } finally {
        await fx1.cleanup();
      }

      // 2. Same-turn offline -> online + replacement session while waiting in passive recovery
      // recovers cleanly instead of rejecting from the stale offline wake.
      const fx2 = await createFixture();
      try {
        fx2.fakeAnSocket.pathTo.mockReturnValue('relay' as 'direct');
        const sessionStale = fx2.makeSession('0.1.193-stale', { hangOpen: true });
        const sessionNext = fx2.makeSession('0.1.193-next');
        const handlers = fx2.attachSession(sessionStale, { emitOnlinePresence: true });
        const openPromise = fx2.controller.ensureLink('sess-peer');
        await fx2.env.flushMicrotasks();
        fx2.dropSession(sessionStale, handlers);
        await fx2.env.flushMicrotasks();

        // Offline directory fires first, then online directory + replacement session arrive in the
        // same synchronous turn before the wait resumes.
        fx2.onDirectory([{ certificate: { deviceId: 'sess-peer' }, online: false } as never]);
        fx2.onDirectory([{ certificate: { deviceId: 'sess-peer' }, online: true } as never]);
        fx2.attachSession(sessionNext, { emitOnlinePresence: true });
        await expect(openPromise).resolves.toMatchObject({ appVersion: '0.1.193-next' });
        expect(sessionNext.open).toHaveBeenCalledTimes(1);
      } finally {
        await fx2.cleanup();
      }

      // 3. Reverse ordering: shared-relay replacement session attaches, then offline directory
      // arrives in the same synchronous turn before the wait resumes -> rejects DEVICE_OFFLINE
      // without dispatching a doomed sessionNext.open().
      const fx3 = await createFixture();
      try {
        fx3.fakeAnSocket.pathTo.mockReturnValue('relay' as 'direct');
        const sessionStale = fx3.makeSession('0.1.194-stale', { hangOpen: true });
        const sessionNext = fx3.makeSession('0.1.194-next', { hangOpen: true });
        const handlers = fx3.attachSession(sessionStale, { emitOnlinePresence: true });
        const openPromise = fx3.controller.ensureLink('sess-peer');
        const openExpect = expect(openPromise).rejects.toMatchObject({ code: 'DEVICE_OFFLINE' });
        await fx3.env.flushMicrotasks();
        fx3.dropSession(sessionStale, handlers);
        await fx3.env.flushMicrotasks();

        fx3.transport.connectedRelay('sess-peer');
        fx3.setActiveSession(sessionNext);
        fx3.attachSessionHandlers();
        fx3.onDirectory([{ certificate: { deviceId: 'sess-peer' }, online: false } as never]);
        await openExpect;
        expect(sessionNext.open).not.toHaveBeenCalled();
      } finally {
        await fx3.cleanup();
      }
    });

    it('debits successful routeWait from recovery budget, watches fallback drops after pending-write expiry, and blocks newer offline roster from being cleared by an older replacement session', async () => {
      // 1. Successful routeWait (3.5s) still debits the shared 6s recovery budget: after 1s redial
      // + 3.5s session negotiation = 4.5s spent, a subsequent session drop only waits the
      // remaining 1.5s instead of 5s.
      const fx1 = await createFixture();
      try {
        fx1.fakeAnSocket.pathTo.mockReturnValue('relay' as 'direct');
        const session1 = fx1.makeSession('0.1.195-1', { hangOpen: true });
        const session2 = fx1.makeSession('0.1.195-2', { hangOpen: true });
        const h1 = fx1.attachSession(session1, { emitOnlinePresence: true });
        const openPromise = fx1.controller.ensureLink('sess-peer');
        const openExpect = expect(openPromise).rejects.toMatchObject({ code: 'DEVICE_OFFLINE' });
        await fx1.env.flushMicrotasks();

        // First drop: 1s passive redial wait, then replacement channel takes 3.5s to negotiate session2.
        fx1.dropSession(session1, h1);
        await vi.advanceTimersByTimeAsync(1_000);
        fx1.transport.connectedRelay('sess-peer');
        await vi.advanceTimersByTimeAsync(3_500);
        fx1.setActiveSession(session2);
        const h2 = fx1.attachSessionHandlers();
        await fx1.env.flushMicrotasks();
        expect(session2.open).toHaveBeenCalledTimes(1);

        // session2 drops immediately: only 6.5s of the 11s budget remains, so advancing 7s must settle.
        fx1.dropSession(session2, h2);
        await vi.advanceTimersByTimeAsync(7_000);
        await openExpect;
      } finally {
        await fx1.cleanup();
      }

      // 2. Pending write expires during the 6s wait (`lastAttemptUsedAgentNetSession=true`,
      // `sessionDropRetries=0`) -> raw Device-Link fallback still registers channel-dropped racer
      // and rejects DEVICE_OFFLINE immediately when the channel drops instead of hanging 30s.
      const fx2 = await createFixture();
      try {
        fx2.fakeAnSocket.pathTo.mockReturnValue('relay' as 'direct');
        fx2.env.loseNextLinkOpens(2);
        const sessionOrig = fx2.makeSession('0.1.196-orig');
        sessionOrig.open.mockResolvedValueOnce({
          appVersion: '0.1.196-orig',
          allowlistHash: 'hash-0.1.196',
          agentNetInvokeEpoch: 'epoch-raw-drop',
          agentNetResumeOnly: true,
        } as never);
        let failWrite: ((res: { ok: false; error: { code: string; message: string } }) => void) | null =
          null;
        sessionOrig.request.mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              failWrite = resolve;
            }) as never,
        );
        const origH = fx2.attachSession(sessionOrig, { emitOnlinePresence: true });
        await fx2.controller.ensureLink('sess-peer');

        const writePromise = fx2.controller.invoke('sess-peer', 'maker:send', [{ text: 'expire' }], {
          timeoutMs: 5_000,
        });
        const writeExpect = expect(writePromise).rejects.toMatchObject({ code: 'DEVICE_OFFLINE' });
        await fx2.env.flushMicrotasks();
        fx2.dropSession(null, origH);
        failWrite!({ ok: false, error: { code: 'DEVICE_OFFLINE', message: 'dropped' } });
        await fx2.env.flushMicrotasks();

        // Replacement channel stays live without a session; write expires at 5s and 11s recovery
        // wait finishes at 11s, falling back to unanswered raw Device Link. Dropping the channel
        // must wake immediately and reject DEVICE_OFFLINE (not wait out the 30s deadline).
        fx2.transport.connectedRelay('sess-peer');
        const reopenPromise = fx2.controller.ensureLink('sess-peer');
        const reopenExpect = expect(reopenPromise).rejects.toMatchObject({ code: 'DEVICE_OFFLINE' });
        await vi.advanceTimersByTimeAsync(11_500);
        await writeExpect;
        expect(
          fx2.rawSentEnvelopes.filter((env) => env.kind === 'link-open' && env.dst === 'sess-peer'),
        ).toHaveLength(1);
        fx2.transport.disconnected('sess-peer', { emitOfflinePresence: true });
        await reopenExpect;
      } finally {
        await fx2.cleanup();
      }

      // 3. Replacement shared-relay session attaches FIRST, then a newer offline directory update
      // arrives before the failed old handshake's catch runs -> must NOT clear directoryConfirmedOffline
      // or dispatch a doomed open on the replacement session.
      const fx3 = await createFixture();
      try {
        fx3.fakeAnSocket.pathTo.mockReturnValue('relay' as 'direct');
        const sessionStale = fx3.makeSession('0.1.197-stale', { hangOpen: true });
        const sessionReplacement = fx3.makeSession('0.1.197-replacement', { hangOpen: true });
        const staleH = fx3.attachSession(sessionStale, { emitOnlinePresence: true });
        const openPromise = fx3.controller.ensureLink('sess-peer');
        const openExpect = expect(openPromise).rejects.toMatchObject({ code: 'DEVICE_OFFLINE' });
        await fx3.env.flushMicrotasks();

        // Fail stale session, attach replacement session on shared relay, then receive a NEWER
        // offline directory update in the same synchronous turn before the catch resumes.
        fx3.dropSession(sessionStale, staleH);
        fx3.transport.connectedRelay('sess-peer');
        fx3.setActiveSession(sessionReplacement);
        fx3.attachSessionHandlers();
        fx3.onDirectory([{ certificate: { deviceId: 'sess-peer' }, online: false } as never]);
        await openExpect;
        expect(sessionReplacement.open).not.toHaveBeenCalled();
      } finally {
        await fx3.cleanup();
      }
    });

    // Basis: Production 2026-12-04T03:09:31.699Z (`4e68e218ff`, iPhone Safari `status:online`)
    //   investigation revealed that reconnecting `createWebSocket` replaced `AgentNetSocket`
    //   without clearing per-socket peer state (`peerConnectionId`, `connectedAt`,
    //   `disconnectedAgentNetPeers`, `peerSessionAttachedSeq`, `peerDirectoryOfflineSeq`) and
    //   without retiring the prior `agentNetSocket` / compatibility legacy socket on fallback.
    // Coverage gap: prior Agent-Net tests only verified a single `AgentNetSocket` lifetime and
    //   never exercised a primary reconnect replacing `AgentNetSocket` or falling back to legacy
    //   relay after an earlier Agent-Net primary session.
    // Minimal failing input:
    //   (1) connect peer on Agent-Net socket #1, advance 30s past session grace, restart primary
    //       into Agent-Net socket #2, adopt outbound channel, and call `ensureLink` before the new
    //       session arrives (+500ms);
    //   (2) restart primary from an active Agent-Net session into a failing `openWithBindings`
    //       (which emits `onDirectory` before throwing), verify clean legacy fallback, then fail
    //       fallback before `hello-ack` and verify a subsequent Agent-Net recovery restarts legacy
    //       compatibility cleanly;
    //   (3) call `connectAllNow` while `openWithBindings` is pending during reconnect and verify
    //       the compatibility legacy socket stays online and keeps routing legacy-only peers;
    //   (4) supersede an in-flight `createWebSocket` attempt before it falls back to legacy.
    // Tier: unit
    it('resets per-socket Agent-Net peer state on reconnect, reconciles compatibility legacy across fallback/recovery, and ignores superseded opens', async () => {
      vi.useFakeTimers();
      const compileSpy = vi
        .spyOn(WebAssembly, 'compile')
        .mockResolvedValue({} as unknown as WebAssembly.Module);
      const compileStreamingSpy =
        typeof WebAssembly.compileStreaming === 'function'
          ? vi
              .spyOn(WebAssembly, 'compileStreaming')
              .mockResolvedValue({} as unknown as WebAssembly.Module)
          : null;
      const createBarrier = () => {
        let release!: () => void;
        const promise = new Promise<void>((resolve) => {
          release = resolve;
        });
        return { promise, release };
      };
      try {

      const makeFakeSocket = (env: ReturnType<typeof installInMemoryRelayEnv>) => {
        const ws = env.createSocket('wss://agent-net.local/primary');
        const wsListeners = new Map<string, Set<(...args: unknown[]) => void>>();
        const emitWs = (event: string, ...args: unknown[]) => {
          for (const fn of [...(wsListeners.get(event) ?? [])]) fn(...args);
        };
        ws.onopen = () => emitWs('open');
        ws.onmessage = (ev) => emitWs('message', ev.data);
        ws.onerror = (err) => emitWs('error', err);
        ws.onclose = (ev) => emitWs('close', ev.code, ev.reason);
        const rawSentEnvelopes: Array<{ kind?: string; dst?: string }> = [];
        const rawSend = ws.send.bind(ws);
        ws.send = (data: string) => {
          try {
            rawSentEnvelopes.push(JSON.parse(data) as { kind?: string; dst?: string });
          } catch {
            // ignore non-JSON
          }
          rawSend(data);
        };
        const closeSpy = vi.spyOn(ws, 'close');
        const socket = Object.assign(ws, {
          on(event: string, fn: (...args: unknown[]) => void) {
            let set = wsListeners.get(event);
            if (!set) {
              set = new Set();
              wsListeners.set(event, set);
            }
            set.add(fn);
            return socket;
          },
          off(event: string, fn: (...args: unknown[]) => void) {
            wsListeners.get(event)?.delete(fn);
            return socket;
          },
          removeAllListeners() {
            wsListeners.clear();
            return socket;
          },
          terminate() {
            ws.close(1006, 'terminated');
          },
          useSessions: vi.fn(),
          relayConnected: vi.fn(() => true),
          networkChanged: vi.fn(),
          relayStalled: vi.fn(),
          directStalled: vi.fn(),
          replaceRelayConnection: vi.fn(),
          resetSessionsAfterSuspend: vi.fn(),
          setDuplicateIdentityCooldown: vi.fn(),
          connectSession: vi.fn(async (peer: string) => socket.session(peer) != null),
          pathTo: vi.fn(() => 'relay' as const),
          session: vi.fn(() => null as unknown),
          knowsPeer: vi.fn(() => true),
          knownPeers: vi.fn(() => [] as string[]),
          supports: vi.fn(() => true),
          canConnectSession: vi.fn(() => true),
          peerSnapshot: vi.fn(() => null),
          certificateFor: vi.fn(() => undefined),
        });
        return { socket, rawSentEnvelopes, closeSpy };
      };

      const makeSession = (version: string) => ({
        closedReason: null as string | null,
        open: vi.fn(async () => ({ appVersion: version, allowlistHash: `hash-${version}` })),
        request: vi.fn(async (channel: string) => ({
          ok: true,
          result: { ok: true, result: { channel, via: version } },
        })),
        close: vi.fn(),
        cancelRequest: vi.fn(),
        bufferedAmount: 0,
      });

      // 1. Primary reconnect into Agent-Net socket #2 clears stale peerConnectionId & connectedAt
      //    so outbound adoption records a fresh connectedAt and waits for the new Agent-Net session.
      const env1 = installInMemoryRelayEnv('visible', {
        requireLinkReadyForInvoke: true,
        enableCoreWasm: true,
      });
      const controller1 = makeLiveController();
      (controller1.state as unknown as { ensureAgentNetMember: unknown }).ensureAgentNetMember = vi.fn(async () => ({
        api: { certificate: { expiresAt: Date.now() + 72 * 60 * 60_000 }, clockOffsetMs: () => 0 },
        identity: { deviceId: 'web-self', transportPrivateKey: new Uint8Array(32) },
      }));
      let sock1!: ReturnType<typeof makeFakeSocket>;
      let sock2!: ReturnType<typeof makeFakeSocket>;
      let opts1: Parameters<typeof AgentNetSocket.openWithBindings>[0] | undefined;
      let opts2: Parameters<typeof AgentNetSocket.openWithBindings>[0] | undefined;
      const opened1 = createBarrier();
      const opened2 = createBarrier();
      const openSpy1 = vi
        .spyOn(AgentNetSocket, 'openWithBindings')
        .mockImplementationOnce(async (options) => {
          opts1 = options;
          sock1 = makeFakeSocket(env1);
          opened1.release();
          return sock1.socket as unknown as AgentNetSocket;
        })
        .mockImplementationOnce(async (options) => {
          opts2 = options;
          sock2 = makeFakeSocket(env1);
          opened2.release();
          return sock2.socket as unknown as AgentNetSocket;
        });
      try {
        vi.setSystemTime(new Date('2026-12-04T03:09:00.000Z'));
        await controller1.start();
        await opened1.promise;
        await env1.flushMicrotasks();
        expect(controller1.getStatusSnapshot().primaryEncrypted).toBe(true);

        // Connect peer on socket #1, establish session #1, then advance 30s past RELAY_SESSION_GRACE_MAX_MS.
        const session1 = makeSession('0.1.200-s1');
        opts1!.onPathChanged?.('sess-peer', 'relay');
        sock1.socket.session.mockImplementation((peer: string) => (peer === 'sess-peer' ? session1 : null));
        const useSess1 = sock1.socket.useSessions.mock.calls[0]?.[0] as {
          handlers: (peer: string) => { onBroken?: (code: string) => void };
        };
        useSess1.handlers('sess-peer');
        await controller1.ensureLink('sess-peer');
        expect(session1.open).toHaveBeenCalledTimes(1);

        await vi.advanceTimersByTimeAsync(30_000);

        // Trigger primary reconnect into socket #2 without emitting socket #1's onPathChanged(null).
        const routed1 = (controller1.state as unknown as {
          routedClient: { restartConnection: (reason?: string) => void };
        }).routedClient;
        routed1.restartConnection('foreground-resume');
        await opened2.promise;
        await env1.flushMicrotasks();
        expect(openSpy1).toHaveBeenCalledTimes(2);
        expect(sock1.closeSpy).toHaveBeenCalled();

        // Outbound channel adoption on socket #2 (isIncomingAdopt === false): without clearing stale
        // peerConnectionId/connectedAt, connectedAt would stay 30s old and ensureLink would bypass
        // sessionWait and send a raw Device-Link link-open immediately.
        opts2!.onPathChanged?.('sess-peer', 'relay');
        const ensurePromise = controller1.ensureLink('sess-peer');
        await vi.advanceTimersByTimeAsync(500);
        expect(
          sock2.rawSentEnvelopes.filter((env) => env.kind === 'link-open' && env.dst === 'sess-peer'),
        ).toHaveLength(0);

        // Agent-Net session #2 attaches 500ms after outbound adoption -> completes on session #2.
        const session2 = makeSession('0.1.200-s2');
        sock2.socket.session.mockImplementation((peer: string) => (peer === 'sess-peer' ? session2 : null));
        const useSess2 = sock2.socket.useSessions.mock.calls[0]?.[0] as {
          handlers: (peer: string) => { onBroken?: (code: string) => void };
        };
        useSess2.handlers('sess-peer');
        const accepted2 = await ensurePromise;
        expect(accepted2.appVersion).toBe('0.1.200-s2');
        expect(session2.open).toHaveBeenCalledTimes(1);
        expect(
          sock2.rawSentEnvelopes.filter((env) => env.kind === 'link-open' && env.dst === 'sess-peer'),
        ).toHaveLength(0);
      } finally {
        openSpy1.mockRestore();
        await controller1.stop();
        env1.restore();
      }

      // 2. Reconnect fallback from Agent-Net to legacy relay retires old AgentNetSocket, preserves
      //    known peer identities from the retired socket (fail-closed against silent downgrade),
      //    stops compatibility legacy BEFORE opening fallback primary WS WITHOUT restarting the
      //    primary attempt even past its wall-clock deadline, and restarts compatibility legacy
      //    if fallback fails before `hello-ack` and the next retry recovers Agent-Net.
      const env2 = installInMemoryRelayEnv('visible', {
        requireLinkReadyForInvoke: true,
        enableCoreWasm: true,
      });
      const controller2 = makeLiveController();
      (controller2.state as unknown as { ensureAgentNetMember: unknown }).ensureAgentNetMember = vi.fn(async () => ({
        api: { certificate: { expiresAt: Date.now() + 72 * 60 * 60_000 }, clockOffsetMs: () => 0 },
        identity: { deviceId: 'web-self', transportPrivateKey: new Uint8Array(32) },
      }));
      let sockA!: ReturnType<typeof makeFakeSocket>;
      let sockB!: ReturnType<typeof makeFakeSocket>;
      const openedA = createBarrier();
      const failedToFallback = createBarrier();
      const recoveredB = createBarrier();
      const failedToHeldFallback = createBarrier();
      const openSpy2 = vi
        .spyOn(AgentNetSocket, 'openWithBindings')
        .mockImplementationOnce(async () => {
          sockA = makeFakeSocket(env2);
          sockA.socket.knowsPeer.mockImplementation((peer: string) => peer !== 'legacy-route-peer');
          sockA.socket.knownPeers.mockReturnValue(['v2-only-peer']);
          openedA.release();
          return sockA.socket as unknown as AgentNetSocket;
        })
        .mockImplementationOnce(async (options) => {
          // Simulate browser sleeping past primary connectAttemptDeadlineWallAt before Agent-Net fails.
          vi.setSystemTime(Date.now() + 60_000);
          options.onDirectory?.([{ certificate: { deviceId: 'v2-dir-peer' }, online: false } as never]);
          failedToFallback.release();
          throw new Error('AGENT_NET_UPGRADE_503');
        })
        .mockImplementationOnce(async () => {
          sockB = makeFakeSocket(env2);
          sockB.socket.knowsPeer.mockImplementation(
            (peer: string) =>
              peer !== 'legacy-route-peer' &&
              peer !== 'legacy-handoff-peer' &&
              peer !== 'legacy-wake-on-restore',
          );
          recoveredB.release();
          return sockB.socket as unknown as AgentNetSocket;
        })
        .mockImplementationOnce(async () => {
          failedToHeldFallback.release();
          throw new Error('AGENT_NET_UPGRADE_503_HELD');
        })
        .mockImplementationOnce(async () => {
          throw new Error('AGENT_NET_UPGRADE_503_TIMEOUT');
        })
        .mockImplementationOnce(async () => {
          throw new Error('AGENT_NET_UPGRADE_503_HANDOFF');
        });
      try {
        await controller2.start();
        await openedA.promise;
        await env2.flushMicrotasks();
        expect(controller2.getStatusSnapshot().primaryEncrypted).toBe(true);
        expect(controller2.getStatusSnapshot().agentNetActive).toBe(true);

        // Pin `legacy-route-peer` onto RoutedDeviceLinkClient's compatibility legacy route before fallback.
        await expect(
          controller2.invoke<{ channel: string }>('legacy-route-peer', 'local-db:sessions:list', []),
        ).resolves.toMatchObject({ channel: 'local-db:sessions:list' });

        const routed2 = (controller2.state as unknown as {
          routedClient: {
            restartConnection: (reason?: string) => void;
            connectAllNow: (reason?: string, opts?: { keepInFlightAttempt?: boolean }) => void;
            legacyConnection: () => { stop: () => void; getStatus: () => string } | null;
          };
        }).routedClient;
        const legacyCompat = routed2.legacyConnection()!;
        expect(legacyCompat.getStatus()).toBe('online');

        const eventsOrder: string[] = [];
        const origLegacyStop = legacyCompat.stop.bind(legacyCompat);
        const legacyStopSpy = vi.spyOn(legacyCompat, 'stop').mockImplementation(() => {
          eventsOrder.push('legacy-compat-stop');
          origLegacyStop();
        });
        const OrigWs = globalThis.WebSocket;
        let failNextFallbackWs = true;
        const TrackedWs = function (this: unknown, url: string | URL, protocols?: string | string[]) {
          eventsOrder.push('fallback-primary-open');
          if (failNextFallbackWs) {
            failNextFallbackWs = false;
            throw new Error('FALLBACK_WS_DOWN_BEFORE_HELLO_ACK');
          }
          return new OrigWs(url, protocols);
        } as unknown as typeof WebSocket;
        Object.assign(TrackedWs, {
          CONNECTING: OrigWs.CONNECTING,
          OPEN: OrigWs.OPEN,
          CLOSING: OrigWs.CLOSING,
          CLOSED: OrigWs.CLOSED,
        });
        globalThis.WebSocket = TrackedWs;
        sockA.socket.connectSession.mockClear();

        try {
          routed2.restartConnection('foreground-resume');
          await failedToFallback.promise;
          await env2.flushMicrotasks();
        } finally {
          globalThis.WebSocket = OrigWs;
        }

        // Known peer identities from the retired socket stay pinned fail-closed across reconnects.
        const isKnownPeer = (controller2.state as unknown as { isKnownAgentNetPeer: (id: string) => boolean });
        expect(isKnownPeer.isKnownAgentNetPeer('v2-only-peer')).toBe(true);
        expect(isKnownPeer.isKnownAgentNetPeer('v2-dir-peer')).toBe(true);
        // Stopped compatibility legacy BEFORE opening fallback primary WS, without discarding the
        // ready fallback attempt even though wall time passed connectAttemptDeadlineWallAt.
        expect(sockA.closeSpy).toHaveBeenCalled();
        expect(legacyStopSpy).toHaveBeenCalled();
        expect(eventsOrder.indexOf('legacy-compat-stop')).toBeGreaterThanOrEqual(0);
        expect(eventsOrder.indexOf('fallback-primary-open')).toBeGreaterThan(
          eventsOrder.indexOf('legacy-compat-stop'),
        );
        // Because the fallback WebSocket threw before hello-ack, compatibility legacy must be
        // restored immediately so legacy-only runners stay reachable during primary backoff!
        expect(legacyCompat.getStatus()).toBe('online');
        expect(controller2.getStatusSnapshot().agentNetActive).toBe(false);
        await expect(
          controller2.invoke<{ channel: string }>('legacy-route-peer', 'local-db:sessions:list', []),
        ).resolves.toMatchObject({ channel: 'local-db:sessions:list' });

        // Next retry recovers Agent-Net and keeps legacy compat online.
        await vi.advanceTimersByTimeAsync(2_000);
        await recoveredB.promise;
        await env2.flushMicrotasks();
        expect(controller2.getStatusSnapshot().status).toBe('online');
        expect(controller2.getStatusSnapshot().primaryEncrypted).toBe(true);
        expect(controller2.getStatusSnapshot().agentNetActive).toBe(true);
        expect(routed2.legacyConnection()?.getStatus()).toBe('online');

        // Re-pin `legacy-route-peer` on compatibility legacy, then verify fallback handshake
        // timeout (where DeviceLinkClient increments connEpoch BEFORE closing the timed-out WS)
        // still restores compatibility legacy so legacy-only runners stay reachable across backoff.
        await expect(
          controller2.invoke<{ channel: string }>('legacy-route-peer', 'local-db:sessions:list', []),
        ).resolves.toMatchObject({ channel: 'local-db:sessions:list' });

        let releaseForegroundFailTicket!: (res: Response) => void;
        const foregroundFailTicketRequested = createBarrier();
        let releaseTimeoutTicket!: (res: Response) => void;
        const timeoutTicketRequested = createBarrier();
        let releaseFallbackTicket!: (res: Response) => void;
        const ticketRequested = createBarrier();
        const origFetch2 = globalThis.fetch;
        let ticketHoldStage: 'foreground-fail' | 'timeout' | 'handoff' | 'none' = 'foreground-fail';
        globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
          if (ticketHoldStage === 'foreground-fail' && url.includes('/proxy/ws-ticket')) {
            ticketHoldStage = 'none';
            foregroundFailTicketRequested.release();
            return new Promise<Response>((resolve) => {
              releaseForegroundFailTicket = resolve;
            });
          }
          if (ticketHoldStage === 'timeout' && url.includes('/proxy/ws-ticket')) {
            ticketHoldStage = 'none';
            timeoutTicketRequested.release();
            return new Promise<Response>((resolve) => {
              releaseTimeoutTicket = resolve;
            });
          }
          if (ticketHoldStage === 'handoff' && url.includes('/proxy/ws-ticket')) {
            ticketHoldStage = 'none';
            ticketRequested.release();
            return new Promise<Response>((resolve) => {
              releaseFallbackTicket = resolve;
            });
          }
          return origFetch2(input, init);
        }) as unknown as typeof fetch;

        try {
          routed2.restartConnection('foreground-resume');
          await failedToHeldFallback.promise;
          await foregroundFailTicketRequested.promise;
          expect(legacyCompat.getStatus()).toBe('online');

          // Hold only the opening fallback primary WS; allow subsequent sockets (restored compat)
          // to connect immediately.
          env2.setHoldSocketOpens(true);
          releaseForegroundFailTicket(
            new Response(JSON.stringify({ ticketId: 'ticket-fg-fail-fallback' }), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            }),
          );
          await env2.flushMicrotasks();
          env2.setHoldSocketOpens(false);
          expect(legacyCompat.getStatus()).toBe('stopped');

          // Foreground wake while fallback awaits hello-ack must keep the handoff reversible
          // (without prematurely restarting compatibility legacy and colliding 4409). Meanwhile, a
          // pending ensureLink() waiting on the connecting primary fallback must wake immediately
          // when the fallback fails before hello-ack and compatibility legacy returns online!
          const wakeOnRestoreOpen = controller2.ensureLink('legacy-wake-on-restore');
          let wakeOnRestoreSettled: unknown;
          void wakeOnRestoreOpen.then(
            (v) => (wakeOnRestoreSettled = v),
            (e) => (wakeOnRestoreSettled = e),
          );
          await vi.advanceTimersByTimeAsync(100);
          expect(wakeOnRestoreSettled).toBeUndefined();

          routed2.connectAllNow('foreground', { keepInFlightAttempt: true });
          expect(legacyCompat.getStatus()).toBe('stopped');
          expect(routed2.legacyConnection()).toBe(legacyCompat);

          const heldFallbackWs = env2.sockets[env2.sockets.length - 1]!;
          heldFallbackWs.close(1006, 'fallback-failed-before-hello-ack');
          await env2.flushMicrotasks();
          expect(legacyCompat.getStatus()).toBe('online');
          await expect(wakeOnRestoreOpen).resolves.toMatchObject({ appVersion: '0.1.151' });

          // Next test fallback handshake timeout: hold ONLY the primary fallback WS so it hits
          // DeviceLinkClient's 15s handshake timeout (which increments connEpoch before closing WS).
          ticketHoldStage = 'timeout';
          routed2.restartConnection('timeout-test');
          await timeoutTicketRequested.promise;
          expect(legacyCompat.getStatus()).toBe('online');

          env2.setHoldSocketOpens(true);
          releaseTimeoutTicket(
            new Response(JSON.stringify({ ticketId: 'ticket-timeout-fallback' }), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            }),
          );
          await env2.flushMicrotasks();
          env2.setHoldSocketOpens(false);
          expect(legacyCompat.getStatus()).toBe('stopped');

          // Advance past DeviceLinkClient's 15s handshake timeout (connEpoch++ before ws.close):
          // compatibility legacy MUST be restored immediately even though connEpoch advanced!
          await vi.advanceTimersByTimeAsync(15_100);
          await env2.flushMicrotasks();
          expect(legacyCompat.getStatus()).toBe('online');
          await expect(
            controller2.invoke<{ channel: string }>('legacy-route-peer', 'local-db:sessions:list', []),
          ).resolves.toMatchObject({ channel: 'local-db:sessions:list' });

          // Next reconnect awaits `/proxy/ws-ticket` while compatibility legacy is ONLINE with
          // published presence for `legacy-handoff-peer` and an in-flight ensureLink(): stopping
          // compatibility legacy during the handoff emits synthetic offline presence, which MUST
          // NOT invalidate the pending open so it moves onto the replacement primary fallback.
          ticketHoldStage = 'handoff';
          routed2.restartConnection('handoff-test');
          await ticketRequested.promise;
          expect(legacyCompat.getStatus()).toBe('online');
          const compatSockIdx = env2.sockets.length - 1;
          env2.deliverServerFrame(compatSockIdx, {
            v: PROTOCOL_VERSION,
            kind: 'presence-changed',
            payload: {
              deviceId: 'legacy-handoff-peer',
              online: true,
              remoteControlEnabled: true,
            },
          });
          await env2.flushMicrotasks();

          env2.setHostLinkAcceptDelay('legacy-handoff-peer', 500);
          const handoffLinkPromise = controller2.ensureLink('legacy-handoff-peer');
          let handoffLinkSettled: unknown;
          void handoffLinkPromise.then(
            (v) => (handoffLinkSettled = v),
            (e) => (handoffLinkSettled = e),
          );
          await env2.flushMicrotasks();
          expect(handoffLinkSettled).toBeUndefined();

          env2.setHoldSocketOpens(true);
          releaseFallbackTicket(
            new Response(JSON.stringify({ ticketId: 'ticket-held-fallback' }), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            }),
          );
          await env2.flushMicrotasks();
          expect(legacyCompat.getStatus()).toBe('stopped');
          expect(controller2.getStatusSnapshot().status).not.toBe('online');
          // Synthetic offline presence from compatLegacy.stop() must NOT have killed the open.
          expect(handoffLinkSettled).toBeUndefined();

          env2.setHostLinkAcceptDelay('legacy-handoff-peer', 0);
          env2.releaseHeldSocketOpens();
          await env2.flushMicrotasks();
          await expect(handoffLinkPromise).resolves.toMatchObject({ appVersion: '0.1.151' });
          expect(controller2.getStatusSnapshot().status).toBe('online');
          expect(controller2.getStatusSnapshot().primaryEncrypted).toBe(false);
          expect(routed2.legacyConnection()).toBeNull();
          expect(sockA.socket.connectSession).not.toHaveBeenCalled();

          // Once the fallback handoff reached `online`, a later close of that fallback socket must
          // NOT falsely restart the retired compatibility legacy client.
          const activePrimaryWs = env2.sockets[env2.sockets.length - 1]!;
          env2.setHoldSocketOpens(true);
          activePrimaryWs.close(1006, 'post-handoff-drop');
          await env2.flushMicrotasks();
          expect(routed2.legacyConnection()).toBeNull();
          expect(legacyCompat.getStatus()).toBe('stopped');
          env2.setHoldSocketOpens(false);
        } finally {
          globalThis.fetch = origFetch2;
        }
      } finally {
        openSpy2.mockRestore();
        await controller2.stop();
        env2.restore();
      }

      // 3. While Agent-Net reconnect (`openWithBindings`) is pending, `connectAllNow()` keeps the
      //    compatibility legacy relay alive, legacy-only peers stay reachable via previousSocket,
      //    and known V2 peers (registered with real Ed25519 certificates) succeed on signed-off
      //    legacy probe while rejecting unsigned legacy replies.
      const env3 = installInMemoryRelayEnv('visible', {
        requireLinkReadyForInvoke: true,
        enableCoreWasm: true,
      });
      const rootPriv3 = new Uint8Array(32).fill(0x51);
      const rootPub3 = toBase64Url(ed25519.getPublicKey(rootPriv3));
      const makeSignedPeerCert = (deviceId: string, seedByte: number) => {
        const peerId = deriveIdentityFromSeed(
          `ctx-${deviceId}`,
          toBase64Url(new Uint8Array(32).fill(seedByte)),
          deviceId,
        );
        const now = Date.now();
        const plain = {
          v: 2 as const,
          serial: `00000000-0000-4000-8000-0000000000${seedByte.toString(16).padStart(2, '0')}`,
          networkId: '00000000-0000-4000-8000-000000000009',
          subject: 'user-a',
          deviceId,
          role: 'member' as const,
          signingKey: peerId.signingKey,
          transportKey: peerId.transportKey,
          issuedAt: now - 10_000,
          expiresAt: now + 60 * 60_000,
        };
        return {
          identity: peerId,
          cert: { ...plain, signature: signText(rootPriv3, certificatePayload(plain)) },
        };
      };
      const signedDisabledPeer = makeSignedPeerCert('v2-disabled', 0x61);
      const unsignedPeer = makeSignedPeerCert('v2-unsigned', 0x62);
      const removedPeer = makeSignedPeerCert('v2-removed', 0x64);
      const reenabledPeer = makeSignedPeerCert('v2-reenabled', 0x65);
      env3.setHostLinkAcceptAttestation('v2-disabled', (requestId) =>
        createBrowserTransportModeProof(signedDisabledPeer.identity, 'web-self', requestId, false),
      );
      env3.setHostLinkAcceptAttestation('v2-removed', (requestId) =>
        createBrowserTransportModeProof(removedPeer.identity, 'web-self', requestId, true),
      );
      env3.setHostLinkAcceptAttestation('v2-reenabled', (requestId) =>
        createBrowserTransportModeProof(reenabledPeer.identity, 'web-self', requestId, false),
      );
      const controller3 = makeLiveController();
      const webSelfId3 = deriveIdentityFromSeed(
        'ctx-web-self',
        toBase64Url(new Uint8Array(32).fill(0x63)),
        'web-self',
      );
      const api3 = { rootPublicKey: rootPub3, certificate: { expiresAt: Date.now() + 72 * 60 * 60_000 }, clockOffsetMs: () => 0 };
      (controller3.state as unknown as { ensureAgentNetMember: unknown }).ensureAgentNetMember = vi.fn(async () => {
        (controller3.state as unknown as { agentNetApi: unknown; agentNetIdentity: unknown }).agentNetApi = api3;
        (controller3.state as unknown as { agentNetApi: unknown; agentNetIdentity: unknown }).agentNetIdentity = webSelfId3;
        return { api: api3, identity: webSelfId3 };
      });
      const openedFirst3 = createBarrier();
      const pendingReconnectEntered = createBarrier();
      const fallbackAfterRemoval3 = createBarrier();
      let resolveReconnect3!: (socket: AgentNetSocket) => void;
      let optsFirst3: Parameters<typeof AgentNetSocket.openWithBindings>[0] | undefined;
      let optsSecond3: Parameters<typeof AgentNetSocket.openWithBindings>[0] | undefined;
      const openSpy3 = vi
        .spyOn(AgentNetSocket, 'openWithBindings')
        .mockImplementationOnce(async (options) => {
          optsFirst3 = options;
          const s = makeFakeSocket(env3);
          s.socket.knowsPeer.mockImplementation((peer: string) => peer !== 'legacy-only');
          s.socket.knownPeers.mockReturnValue(['v2-disabled', 'v2-unsigned', 'v2-online-only', 'v2-removed', 'v2-reenabled']);
          s.socket.certificateFor.mockImplementation((peer: string) => {
            if (peer === 'v2-disabled') return signedDisabledPeer.cert as never;
            if (peer === 'v2-unsigned') return unsignedPeer.cert as never;
            if (peer === 'v2-removed') return removedPeer.cert as never;
            if (peer === 'v2-reenabled') return reenabledPeer.cert as never;
            return undefined;
          });
          s.socket.supports.mockImplementation(
            (peer: string) =>
              peer !== 'legacy-only' &&
              peer !== 'v2-disabled' &&
              peer !== 'v2-unsigned' &&
              peer !== 'v2-removed' &&
              peer !== 'v2-reenabled',
          );
          openedFirst3.release();
          return s.socket as unknown as AgentNetSocket;
        })
        .mockImplementationOnce(
          (options) => {
            optsSecond3 = options;
            return new Promise<AgentNetSocket>((resolve) => {
              resolveReconnect3 = resolve;
              pendingReconnectEntered.release();
            });
          },
        )
        .mockImplementationOnce(async () => {
          fallbackAfterRemoval3.release();
          throw new Error('AGENT_NET_FALLBACK_AFTER_REMOVAL');
        });
      try {
        await controller3.start();
        await openedFirst3.promise;
        await env3.flushMicrotasks();
        // Record `v2-removed` in initial live directory so its historical cert is cached.
        optsFirst3!.onDirectory?.([{ certificate: removedPeer.cert, online: false } as never]);

        const routed3 = (controller3.state as unknown as {
          routedClient: {
            restartConnection: (reason?: string) => void;
            connectAllNow: (reason?: string, opts?: { keepInFlightAttempt?: boolean }) => void;
            legacyConnection: () => { stop: () => void; getStatus: () => string } | null;
          };
        }).routedClient;
        const legacy3 = routed3.legacyConnection()!;
        expect(legacy3.getStatus()).toBe('online');
        const legacyStopSpy3 = vi.spyOn(legacy3, 'stop');

        // Start primary reconnect into pending openWithBindings; trigger connectAllNow while pending.
        routed3.restartConnection('foreground-resume');
        await pendingReconnectEntered.promise;
        routed3.connectAllNow('network-online', { keepInFlightAttempt: true });

        expect(legacyStopSpy3).not.toHaveBeenCalled();
        expect(routed3.legacyConnection()?.getStatus()).toBe('online');
        // Legacy-only peer remains reachable over the compatibility legacy relay during reconnect.
        await expect(
          controller3.invoke<{ channel: string }>('legacy-only', 'local-db:sessions:list', []),
        ).resolves.toMatchObject({ channel: 'local-db:sessions:list' });
        // Known V2 peer with signed disabled attestation succeeds via legacy probe during reconnect.
        const probeLegacyOpenSpy = vi.spyOn(
          legacy3 as unknown as { openLink: (...args: unknown[]) => Promise<unknown> },
          'openLink',
        );
        await expect(controller3.ensureLink('v2-disabled')).resolves.toMatchObject({
          appVersion: '0.1.151',
        });
        expect(probeLegacyOpenSpy).toHaveBeenCalledWith(
          'v2-disabled',
          expect.anything(),
          expect.any(Number),
          expect.objectContaining({ preSend: expect.any(Function) }),
        );
        // Known V2 peer returning an UNSIGNED legacy link-accept is rejected fail-closed.
        await expect(controller3.ensureLink('v2-unsigned')).rejects.toMatchObject({
          code: 'CHANNEL_NOT_ALLOWED',
        });
        // Peer that was ONLINE on Agent-Net prior to reconnect must wait for primary Agent-Net
        // instead of probing the online compatibility legacy relay.
        probeLegacyOpenSpy.mockClear();
        const onlineOnlyOpen = controller3.ensureLink('v2-online-only');
        let onlineOnlySettled: unknown;
        void onlineOnlyOpen.then(
          (v) => (onlineOnlySettled = v),
          (e) => (onlineOnlySettled = e),
        );
        await vi.advanceTimersByTimeAsync(100);
        expect(onlineOnlySettled).toBeUndefined();
        expect(probeLegacyOpenSpy).not.toHaveBeenCalled();

        // Complete Agent-Net reconnect cleanly while compatibility legacy is ALSO stuck reconnecting:
        // a known Agent-Net peer waiting during dual reconnect must wake as soon as the replacement
        // Agent-Net session attaches instead of timing out 5s on the stalled legacy relay.
        env3.setHoldSocketOpens(true);
        (legacy3 as unknown as { restartConnection: (reason?: string) => void }).restartConnection('dual-reconnect');
        expect(legacy3.getStatus()).not.toBe('online');

        const dualReconnectOpen = controller3.ensureLink('v2-wake-peer');
        let dualReconnectSettled: unknown;
        void dualReconnectOpen.then(
          (v) => (dualReconnectSettled = v),
          (e) => (dualReconnectSettled = e),
        );
        await vi.advanceTimersByTimeAsync(200);
        expect(dualReconnectSettled).toBeUndefined();

        env3.setHoldSocketOpens(false);
        const fresh3 = makeFakeSocket(env3);
        const wakeSession = makeSession('0.1.200-wake');
        const onlineOnlySession = makeSession('0.1.200-online-only');
        fresh3.socket.knowsPeer.mockImplementation((peer: string) => peer !== 'legacy-only');
        fresh3.socket.supports.mockImplementation(
          (peer: string) =>
            peer !== 'legacy-only' &&
            peer !== 'v2-disabled' &&
            peer !== 'v2-removed' &&
            peer !== 'v2-reenabled',
        );
        fresh3.socket.session.mockImplementation((peer: string) => {
          if (peer === 'v2-wake-peer') return wakeSession;
          if (peer === 'v2-online-only') return onlineOnlySession;
          return null;
        });
        resolveReconnect3(fresh3.socket as unknown as AgentNetSocket);
        await env3.flushMicrotasks();
        const useSessFresh3 = fresh3.socket.useSessions.mock.calls[0]?.[0] as {
          handlers: (peer: string) => { onBroken?: (code: string) => void };
        };
        useSessFresh3.handlers('v2-wake-peer');
        useSessFresh3.handlers('v2-online-only');
        await env3.flushMicrotasks();
        await expect(dualReconnectOpen).resolves.toMatchObject({ appVersion: '0.1.200-wake' });
        await expect(onlineOnlyOpen).resolves.toMatchObject({ appVersion: '0.1.200-online-only' });
        expect(controller3.getStatusSnapshot().primaryEncrypted).toBe(true);
        expect(legacyStopSpy3).not.toHaveBeenCalled();

        // A live signed roster update that removes `v2-removed` must reject an `enabled: true`
        // legacy attestation signed with its historical certificate, AND if `v2-reenabled` first
        // signed `enabled: false` and later came online on Agent-Net, clearing `agentNetSocket` on
        // reconnect must NOT let that stale `enabled: false` attestation bypass media encryption.
        env3.releaseHeldSocketOpens();
        await env3.flushMicrotasks();
        const isFallbackAuth = (controller3.state as unknown as {
          isPeerAgentNetFallbackAuthenticated: (id: string) => boolean;
        });
        await expect(controller3.ensureLink('v2-reenabled')).resolves.toMatchObject({
          appVersion: '0.1.151',
        });
        expect(isFallbackAuth.isPeerAgentNetFallbackAuthenticated('v2-reenabled')).toBe(true);

        // `v2-reenabled` comes online over Agent-Net while `v2-removed` is omitted from the roster.
        fresh3.socket.supports.mockImplementation(
          (peer: string) => peer !== 'legacy-only' && peer !== 'v2-disabled' && peer !== 'v2-removed',
        );
        optsSecond3!.onDirectory?.([
          { certificate: signedDisabledPeer.cert, online: false } as never,
          { certificate: reenabledPeer.cert, online: true } as never,
        ]);
        expect(isFallbackAuth.isPeerAgentNetFallbackAuthenticated('v2-reenabled')).toBe(false);
        await expect(controller3.ensureLink('v2-removed')).rejects.toMatchObject({
          code: 'CHANNEL_NOT_ALLOWED',
        });

        // Fall back to primary Device-Link (so `agentNetSocket` and `agentNetRosterOnline` are
        // both null): `v2-reenabled` must stay fail-closed for media encryption, and `v2-removed`
        // must STILL reject `enabled: true` backed only by its cached historical certificate while
        // still accepting a signed `enabled: false` statement.
        routed3.restartConnection('fallback-after-removal');
        await fallbackAfterRemoval3.promise;
        await env3.flushMicrotasks();
        expect(controller3.getStatusSnapshot().status).toBe('online');
        expect(controller3.getStatusSnapshot().primaryEncrypted).toBe(false);
        expect(isFallbackAuth.isPeerAgentNetFallbackAuthenticated('v2-reenabled')).toBe(false);
        await expect(controller3.ensureLink('v2-removed')).rejects.toMatchObject({
          code: 'CHANNEL_NOT_ALLOWED',
        });
        env3.setHostLinkAcceptAttestation('v2-removed', (requestId) =>
          createBrowserTransportModeProof(removedPeer.identity, 'web-self', requestId, false),
        );
        await expect(controller3.ensureLink('v2-removed')).resolves.toMatchObject({
          appVersion: '0.1.151',
        });
      } finally {
        openSpy3.mockRestore();
        await controller3.stop();
        env3.restore();
      }

      // 4. A superseded createWebSocket attempt (even when the newer restart is still awaiting its
      //    token so only the primary connection epoch advanced) must not stop the healthy
      //    compatibility legacy socket or open a stray fallback WebSocket.
      const env4 = installInMemoryRelayEnv('visible', {
        requireLinkReadyForInvoke: true,
        enableCoreWasm: true,
      });
      const controller4 = makeLiveController();
      (controller4.state as unknown as { ensureAgentNetMember: unknown }).ensureAgentNetMember = vi.fn(async () => ({
        api: { certificate: { expiresAt: Date.now() + 72 * 60 * 60_000 }, clockOffsetMs: () => 0 },
        identity: { deviceId: 'web-self', transportPrivateKey: new Uint8Array(32) },
      }));
      const firstAttemptEntered4 = createBarrier();
      const secondAttemptOpened4 = createBarrier();
      let rejectSuperseded!: (err: Error) => void;
      const openSpy4 = vi
        .spyOn(AgentNetSocket, 'openWithBindings')
        .mockImplementationOnce(async () => {
          const s = makeFakeSocket(env4);
          return s.socket as unknown as AgentNetSocket;
        })
        .mockImplementationOnce(
          () =>
            new Promise<AgentNetSocket>((_resolve, reject) => {
              rejectSuperseded = reject;
              firstAttemptEntered4.release();
            }),
        )
        .mockImplementationOnce(async () => {
          const s = makeFakeSocket(env4);
          secondAttemptOpened4.release();
          return s.socket as unknown as AgentNetSocket;
        })
        .mockImplementationOnce(async () => {
          throw new Error('AGENT_NET_4410_FALLBACK');
        });
      try {
        await controller4.start();
        await env4.flushMicrotasks();
        expect(controller4.getStatusSnapshot().primaryEncrypted).toBe(true);
        const routed4 = (controller4.state as unknown as {
          routedClient: {
            restartConnection: (reason?: string) => void;
            legacyConnection: () => { stop: () => void; getStatus: () => string } | null;
          };
        }).routedClient;
        const liveLegacy = routed4.legacyConnection()!;
        expect(liveLegacy.getStatus()).toBe('online');
        const liveLegacyStopSpy = vi.spyOn(liveLegacy, 'stop');

        // Start reconnect attempt #2 (blocked in openWithBindings).
        routed4.restartConnection('foreground-resume');
        await firstAttemptEntered4.promise;
        expect(openSpy4).toHaveBeenCalledTimes(2);

        // Supersede attempt #2 with restart #3 while holding getAccessToken so connEpoch advances
        // BEFORE attempt #3 enters createWebSocket (agentNetOpenAttempt has not bumped yet).
        const auth4 = (controller4.state as unknown as {
          auth: { getAccessToken: ReturnType<typeof vi.fn> };
        }).auth;
        let releaseNewToken!: (token: string) => void;
        auth4.getAccessToken.mockImplementationOnce(
          () =>
            new Promise<string>((resolve) => {
              releaseNewToken = resolve;
            }),
        );
        const socketsBeforeRestart = env4.sockets.length;
        routed4.restartConnection('network-online');

        // Reject superseded attempt #2 while attempt #3 is still awaiting getToken: connEpoch guard
        // must abort attempt #2 without stopping the live compatibility socket or opening fallback WS.
        rejectSuperseded(new Error('late-503'));
        await env4.flushMicrotasks();
        expect(liveLegacyStopSpy).not.toHaveBeenCalled();
        expect(env4.sockets.length).toBe(socketsBeforeRestart);

        // Release token for attempt #3: completes cleanly on Agent-Net with compatibility legacy intact.
        releaseNewToken('tok-fresh');
        await secondAttemptOpened4.promise;
        await env4.flushMicrotasks();
        expect(openSpy4).toHaveBeenCalledTimes(3);
        expect(liveLegacyStopSpy).not.toHaveBeenCalled();
        expect(controller4.getStatusSnapshot().primaryEncrypted).toBe(true);
        expect(controller4.getStatusSnapshot().agentNetActive).toBe(true);

        // If a primary fallback closes with 4410 (device removed) before hello-ack, compatibility
        // legacy MUST NOT be reopened for the removed device registration.
        env4.setHoldSocketOpens(true);
        routed4.restartConnection('device-removed-4410');
        await env4.flushMicrotasks();
        env4.setHoldSocketOpens(false);
        expect(liveLegacy.getStatus()).toBe('stopped');
        const removedFallbackWs = env4.sockets[env4.sockets.length - 1]!;
        const socketsBefore4410 = env4.sockets.length;
        removedFallbackWs.close(4410, 'device removed');
        await env4.flushMicrotasks();
        expect(liveLegacy.getStatus()).toBe('stopped');
        expect(env4.sockets.length).toBe(socketsBefore4410);
        expect(controller4.getStatusSnapshot().issue?.kind).toBe('device-removed');
      } finally {
        openSpy4.mockRestore();
        await controller4.stop();
        env4.restore();
      }
      } finally {
        compileSpy.mockRestore();
        compileStreamingSpy?.mockRestore();
      }
    });

    // Basis: Production 2026-12-04T16:19Z-16:22Z (`fd0c3d2106`, iPhone Safari SG -> CN) emitted
    // repeated `SYNC_NOT_CONNECTED` in ~440-505ms while Agent-Net primary was online because a
    // permanently stopped compatibility legacy socket (e.g. close code 4410 device-removed) caused
    // `selectOpenLinkWaitTarget` to treat the online primary as `ready`, firing a duplicate
    // immediate open attempt against the stopped socket.
    // Coverage gap: prior compatibility-legacy tests only stopped legacy during an intentional
    // primary fallback handoff (`stoppedLegacyForFallback`) and never tested a standalone 4410 stop
    // while Agent-Net primary stayed online.
    // Minimal failing input: close the compatibility legacy WebSocket with 4410 while Agent-Net
    // primary is online, then call `ensureLink()` for (1) a known offline Agent-Net peer
    // (`knowsPeer && !supports`) and (2) a legacy-only peer (`!knowsPeer`).
    // Tier: unit
    it('avoids duplicate retries against a permanently stopped compatibility legacy socket and classifies compatibility-routed peers', async () => {
      vi.useFakeTimers();
      const env = installInMemoryRelayEnv('visible', {
        requireLinkReadyForInvoke: true,
        enableCoreWasm: true,
      });
      const controller = makeLiveController();
      const { fakeAnSocket, openBindingsSpy } = installFakeAgentNetPrimary(env, controller);
      try {
        await controller.start();
        await env.flushMicrotasks();
        expect(controller.getStatusSnapshot().status).toBe('online');
        expect(controller.getStatusSnapshot().primaryEncrypted).toBe(true);

        const routed = (controller.state as unknown as {
          routedClient: {
            legacyConnection: () => {
              getStatus: () => string;
              restartConnection: (reason?: string) => void;
              openLink: (...args: unknown[]) => Promise<unknown>;
            } | null;
          } | null;
        }).routedClient!;
        const legacy = routed.legacyConnection()!;
        expect(legacy.getStatus()).toBe('online');

        // 0. When compatibility legacy reconnects while primary stays online, controller emits
        // `compat-legacy-online` and scopes `isPeerUsingCompatibilityRelay` to legacy/probe peers.
        fakeAnSocket.knowsPeer.mockImplementation(
          (peer: string) => peer === 'offline-an-peer' || peer === 'online-an-peer',
        );
        fakeAnSocket.supports.mockImplementation((peer: string) => peer === 'online-an-peer');
        expect(controller.isPeerUsingCompatibilityRelay('legacy-only-peer')).toBe(true);
        expect(controller.isPeerUsingCompatibilityRelay('offline-an-peer')).toBe(true);
        expect(controller.isPeerUsingCompatibilityRelay('online-an-peer')).toBe(false);

        let compatOnlineCount = 0;
        const offCompat = controller.onEvent((ev) => {
          if (ev.type === 'compat-legacy-online') compatOnlineCount += 1;
        });
        legacy.restartConnection('transient-drop');
        await env.flushMicrotasks();
        expect(legacy.getStatus()).toBe('online');
        expect(compatOnlineCount).toBe(1);
        offCompat();

        // Compatibility legacy socket receives 4410 (device removed on V1 relay) while Agent-Net
        // primary remains online.
        const legacyWs = env.sockets[env.sockets.length - 1]!;
        legacyWs.close(4410, 'device removed');
        await env.flushMicrotasks();
        expect(legacy.getStatus()).toBe('stopped');
        expect(controller.getStatusSnapshot().status).toBe('online');

        // 1. Known Agent-Net peer offline on Agent-Net (`knowsPeer && !supports`): preserves
        // NOT_CONNECTED (so a runner still online on Device Link is not misreported as offline),
        // fails in a single attempt without dialing Agent-Net primary or retrying in a tight loop.
        fakeAnSocket.connectSession.mockResolvedValue(false);
        const legacyOpenSpy = vi.spyOn(legacy, 'openLink');
        const primaryWs = env.sockets[0]!;
        const primarySendSpy = vi.spyOn(primaryWs, 'send');

        await expect(controller.ensureLink('offline-an-peer')).rejects.toMatchObject({
          code: 'NOT_CONNECTED',
        });
        expect(legacyOpenSpy).toHaveBeenCalledTimes(1);
        const primaryLinkOpens = primarySendSpy.mock.calls.filter(([raw]) => {
          try {
            const frame = JSON.parse(String(raw)) as { kind?: string; dst?: string };
            return frame.kind === 'link-open' && frame.dst === 'offline-an-peer';
          } catch {
            return false;
          }
        });
        expect(primaryLinkOpens).toHaveLength(0);
        primarySendSpy.mockRestore();

        // 2. Legacy-only peer (`!knowsPeer`): fails immediately with NOT_CONNECTED in a single
        // attempt (selectOpenLinkWaitTarget classifies the permanently stopped legacy carrier as
        // `unavailable` instead of rewriting to the online primary and retrying in a tight loop).
        legacyOpenSpy.mockClear();
        await expect(controller.ensureLink('legacy-only-peer')).rejects.toMatchObject({
          code: 'NOT_CONNECTED',
        });
        expect(legacyOpenSpy).toHaveBeenCalledTimes(1);
      } finally {
        await controller.stop();
        openBindingsSpy.mockRestore();
        env.restore();
        vi.useRealTimers();
      }
    });

    // Basis: Production 2026-12-04 (`fd0c3d2106`, iPhone Safari SG -> CN) showed green Agent-Net
    // E2EE while 6/6 Desktops rejected handshakes via `restrictPeers` (DEVICE_OFFLINE) and
    // compatibility legacy returned `not connected to relay` because Nara ignored `4410`
    // (`device-removed`) on `onLegacyConnectionIssue`, never detected self absence from
    // `/api/device-link/devices`, and had no `POST /api/device-link/rejoin` + `rejoin: true`
    // enrollment flow (docs/dev-rules/protocol-compatibility/agent-net-device-removal.md).
    // Coverage gap: prior tests only checked primary 4410 and never tested compatibility 4410,
    // missing-self detection in `listDevices()`, or `rejoinDevice()` end-to-end.
    // Minimal failing input: close compatibility legacy WS with 4410 while primary Agent-Net stays
    // online, check `issue.kind === 'device-removed'`, then call `rejoinDevice()`.
    // Tier: unit
    it('surfaces device-removed from compatibility 4410 or missing self in device list and completes official rejoin flow', async () => {
      vi.useFakeTimers();
      const origFetch = globalThis.fetch;
      const origLocalStorage = globalThis.localStorage;
      const store = new Map<string, string>();
      Object.defineProperty(globalThis, 'localStorage', {
        configurable: true,
        writable: true,
        value: {
          getItem: (k: string) => store.get(k) ?? null,
          setItem: (k: string, v: string) => {
            store.set(k, v);
          },
          removeItem: (k: string) => {
            store.delete(k);
          },
          clear: () => {
            store.clear();
          },
        },
      });
      const env = installInMemoryRelayEnv('visible', {
        requireLinkReadyForInvoke: true,
        enableCoreWasm: true,
      });
      const envFetch = globalThis.fetch;
      const controller = makeLiveController();
      const openBindingsSpy = vi.spyOn(AgentNetSocket, 'openWithBindings').mockImplementation(async () => {
        const fakeAnWs = env.createSocket('wss://agent-net.local/primary');
        const wsListeners = new Map<string, Set<(...args: unknown[]) => void>>();
        const emitWs = (event: string, ...args: unknown[]) => {
          for (const fn of [...(wsListeners.get(event) ?? [])]) fn(...args);
        };
        fakeAnWs.onopen = () => emitWs('open');
        fakeAnWs.onmessage = (ev) => emitWs('message', ev.data);
        fakeAnWs.onerror = (err) => emitWs('error', err);
        fakeAnWs.onclose = (ev) => emitWs('close', ev.code, ev.reason);
        const fakeAnSocket = Object.assign(fakeAnWs, {
          on(event: string, fn: (...args: unknown[]) => void) {
            let set = wsListeners.get(event);
            if (!set) {
              set = new Set();
              wsListeners.set(event, set);
            }
            set.add(fn);
            return fakeAnSocket;
          },
          off(event: string, fn: (...args: unknown[]) => void) {
            wsListeners.get(event)?.delete(fn);
            return fakeAnSocket;
          },
          removeAllListeners() {
            wsListeners.clear();
            return fakeAnSocket;
          },
          terminate() {
            fakeAnWs.close(1006, 'terminated');
          },
          useSessions: vi.fn(),
          relayConnected: vi.fn(() => true),
          networkChanged: vi.fn(),
          relayStalled: vi.fn(),
          directStalled: vi.fn(),
          replaceRelayConnection: vi.fn(),
          resetSessionsAfterSuspend: vi.fn(),
          setDuplicateIdentityCooldown: vi.fn(),
          connectSession: vi.fn(async () => true),
          pathTo: vi.fn(() => 'direct' as const),
          session: vi.fn(() => null),
          knowsPeer: vi.fn(() => true),
          supports: vi.fn(() => true),
          canConnectSession: vi.fn(() => false),
          peerSnapshot: vi.fn(() => null),
          certificateFor: vi.fn(() => undefined),
        });
        return fakeAnSocket as unknown as AgentNetSocket;
      });
      const rootPriv = ed25519.utils.randomPrivateKey();
      const rootPub = toBase64Url(ed25519.getPublicKey(rootPriv));
      let certSeq = 0;
      const issueCert = (body: {
        deviceId: string;
        signingKey: string;
        transportKey: string;
      }) => {
        certSeq += 1;
        const now = Date.now();
        const unsigned = {
          v: 2 as const,
          networkId: 'official-cn',
          subject: 'user-a',
          deviceId: body.deviceId,
          serial: `serial-${certSeq}`,
          signingKey: body.signingKey,
          transportKey: body.transportKey,
          role: 'owner' as const,
          issuedAt: now,
          expiresAt: now + 7 * 24 * 60 * 60_000,
        };
        const signature = signText(rootPriv, certificatePayload(unsigned));
        return { rootPublicKey: rootPub, certificate: { ...unsigned, signature } };
      };

      let rejoinStatus = 404;
      let enrollStatus = 200;
      let directoryStatus = 200;
      let directoryErrorCode = 'DEVICE_REVOKED';
      let enrollBodyOverride: Record<string, unknown> | null = null;
      let dlDevicesResponse: Array<{ deviceId: string; online: boolean; remoteControlEnabled: boolean }> = [
        { deviceId: 'other-mac', online: true, remoteControlEnabled: true },
      ];
      const pendingDlResponses: Array<() => Promise<Response>> = [];
      let releaseRejoin: (() => void) | null = null;
      const enrollRequests: Array<Record<string, unknown>> = [];
      let rejoinCalls = 0;

      const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes('/api/device-link/rejoin')) {
          rejoinCalls += 1;
          if (releaseRejoin) {
            await new Promise<void>((resolve) => {
              const prev = releaseRejoin!;
              releaseRejoin = () => {
                prev();
                resolve();
              };
            });
          }
          if (rejoinStatus !== 200) {
            return new Response(JSON.stringify({ code: 'NOT_FOUND', message: 'not found' }), {
              status: rejoinStatus,
              headers: { 'content-type': 'application/json' },
            });
          }
          return new Response(JSON.stringify({ deviceId: 'web-self', rejoined: true }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        if (url.includes('/api/agent-net/enroll')) {
          const parsed = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
          enrollRequests.push(parsed);
          if (enrollStatus !== 200) {
            return new Response(
              JSON.stringify(
                enrollBodyOverride ?? { code: 'DEVICE_REENROLLMENT_REQUIRES_APPROVAL', message: 'revoked' },
              ),
              { status: enrollStatus, headers: { 'content-type': 'application/json' } },
            );
          }
          return new Response(
            JSON.stringify(
              issueCert({
                deviceId: String(parsed.deviceId),
                signingKey: String(parsed.signingKey),
                transportKey: String(parsed.transportKey),
              }),
            ),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        if (url.includes('/api/device-link/devices')) {
          if (pendingDlResponses.length > 0) {
            return pendingDlResponses.shift()!();
          }
          return new Response(JSON.stringify({ devices: dlDevicesResponse }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        if (url.includes('/directory')) {
          if (directoryStatus !== 200) {
            return new Response(
              JSON.stringify({ error: { code: directoryErrorCode, message: directoryErrorCode } }),
              { status: directoryStatus, headers: { 'content-type': 'application/json' } },
            );
          }
          return new Response(JSON.stringify({ rootPublicKey: rootPub, devices: [] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        return envFetch(input, init);
      });
      globalThis.fetch = fetchMock as typeof fetch;

      const emittedIssues: Array<{ kind?: string; detail?: string } | null> = [];
      let statusOnlineEvents = 0;
      const offEvents = controller.onEvent((ev) => {
        if (ev.type === 'issue') {
          emittedIssues.push((ev.data as { kind?: string; detail?: string } | null) ?? null);
        } else if (ev.type === 'status' && (ev.data as { status?: string })?.status === 'online') {
          statusOnlineEvents += 1;
        }
      });

      try {
        await controller.start();
        await env.flushMicrotasks();
        expect(controller.getStatusSnapshot().status).toBe('online');
        expect(controller.getStatusSnapshot().primaryEncrypted).toBe(true);
        expect(controller.getStatusSnapshot().issue).toBeNull();
        expect(enrollRequests).toHaveLength(1);
        expect(enrollRequests[0]!.rejoin).toBeUndefined();

        const statusOnlineAfterStart = statusOnlineEvents;

        // 0. Before compatibility legacy has reached online, `/api/device-link/devices` omitting
        // `web-self` must NOT falsely flag device-removed (avoids cold-start registration races).
        (controller.state as unknown as { compatLegacyReachedOnline: boolean }).compatLegacyReachedOnline = false;
        await controller.listDevices();
        expect(controller.getStatusSnapshot().issue).toBeNull();
        (controller.state as unknown as { compatLegacyReachedOnline: boolean }).compatLegacyReachedOnline = true;

        // 1. After compatibility legacy has reached online, `/api/device-link/devices` omitting
        // `web-self` surfaces `device-removed` (`missing-from-device-list`) via `issue` event
        // without triggering a spurious `status:online` resync loop.
        await controller.listDevices();
        expect(controller.getStatusSnapshot().issue).toMatchObject({
          kind: 'device-removed',
          detail: 'missing-from-device-list',
        });
        expect(emittedIssues.at(-1)).toMatchObject({
          kind: 'device-removed',
          detail: 'missing-from-device-list',
        });
        expect(statusOnlineEvents).toBe(statusOnlineAfterStart);

        // Once `/api/device-link/devices` includes `web-self`, missing-self issue clears.
        dlDevicesResponse = [
          { deviceId: 'web-self', online: true, remoteControlEnabled: false },
          { deviceId: 'other-mac', online: true, remoteControlEnabled: true },
        ];
        await controller.listDevices();
        expect(controller.getStatusSnapshot().issue).toBeNull();

        // 2. Compatibility legacy socket closes with 4410 (`device-removed`) while Agent-Net
        // primary stays online -> surfaces `device-removed` on `getStatusSnapshot().issue` and
        // emits `{ type: 'issue' }` without spurious `status:online`.
        const legacyWs = env.sockets[env.sockets.length - 1]!;
        legacyWs.close(4410, 'device removed');
        await env.flushMicrotasks();
        expect(controller.getStatusSnapshot().status).toBe('online');
        expect(controller.getStatusSnapshot().issue).toMatchObject({ kind: 'device-removed' });
        expect(emittedIssues.at(-1)).toMatchObject({ kind: 'device-removed' });
        expect(statusOnlineEvents).toBe(statusOnlineAfterStart);

        // 3a. `rejoinDevice()` against an older server returning 404 rejects with
        // DEVICE_REJOIN_UNSUPPORTED without calling `/api/agent-net/enroll` or restarting.
        const enrollsBefore404 = enrollRequests.length;
        await expect(controller.rejoinDevice()).rejects.toMatchObject({
          code: 'DEVICE_REJOIN_UNSUPPORTED',
        });
        expect(enrollRequests).toHaveLength(enrollsBefore404);
        expect(controller.getStatusSnapshot().issue).toMatchObject({ kind: 'device-removed' });

        // 3b. `rejoinDevice()` happy path: single-flight guard rejects concurrent calls with
        // DEVICE_REJOIN_BUSY; forces `/api/agent-net/enroll` with `rejoin: true` even though the
        // cached cert is unexpired; clears `device-removed` and rebuilds the connection cleanly.
        rejoinStatus = 200;
        let released = false;
        releaseRejoin = () => {
          released = true;
        };
        const firstRejoin = controller.rejoinDevice();
        await Promise.resolve();
        await expect(controller.rejoinDevice()).rejects.toMatchObject({
          code: 'DEVICE_REJOIN_BUSY',
        });
        const triggerRelease = releaseRejoin;
        releaseRejoin = null;
        triggerRelease();
        const rejoinRes = await firstRejoin;
        expect(released).toBe(true);
        expect(rejoinRes).toEqual({ agentNet: 'rejoined' });
        expect(rejoinCalls).toBe(2);
        expect(enrollRequests.at(-1)).toMatchObject({
          deviceId: 'web-self',
          rejoin: true,
          reportRevocation: true,
        });
        await env.flushMicrotasks();
        expect(controller.getStatusSnapshot().status).toBe('online');
        expect(controller.getStatusSnapshot().issue).toBeNull();

        // 3c. `rejoinDevice()` when Agent-Net returns 409 CERTIFICATE_NOT_NEWER (or 403
        // DEVICE_REENROLLMENT_REQUIRES_APPROVAL) restores Device Link, skips Agent-Net on
        // reconnect (exactly 1 enroll attempt, never falls back to revoked cert), reloads local
        // signing identity for signed `enabled: false` transport proofs, and keeps the
        // `device-removed` issue active so the user can retry.
        enrollStatus = 409;
        enrollBodyOverride = { code: 'CERTIFICATE_NOT_NEWER', message: 'clock skew' };
        const enrollsBefore409 = enrollRequests.length;
        const fallbackRejoin = await controller.rejoinDevice({ region: 'cn', userId: 'user-a' });
        expect(fallbackRejoin).toEqual({ agentNet: 'unavailable' });
        await env.flushMicrotasks();
        expect(enrollRequests).toHaveLength(enrollsBefore409 + 1);
        expect(controller.getStatusSnapshot().status).toBe('online');
        expect(controller.getStatusSnapshot().primaryEncrypted).toBe(false);
        expect(controller.getStatusSnapshot().agentNetActive).toBe(false);
        expect(controller.getStatusSnapshot().issue).toMatchObject({
          kind: 'device-removed',
          detail: 'agent-net-rejoin-unavailable',
        });
        expect(
          (controller.state as unknown as { agentNetIdentity: unknown }).agentNetIdentity,
        ).not.toBeNull();

        enrollStatus = 403;
        enrollBodyOverride = {
          code: 'DEVICE_REENROLLMENT_REQUIRES_APPROVAL',
          message: 'active identity exists',
        };
        const enrollsBeforeApproval = enrollRequests.length;
        const approvalRejoin = await controller.rejoinDevice({ region: 'cn', userId: 'user-a' });
        expect(approvalRejoin).toEqual({ agentNet: 'requires-approval' });
        await env.flushMicrotasks();
        expect(enrollRequests).toHaveLength(enrollsBeforeApproval + 1);
        expect(controller.getStatusSnapshot().status).toBe('online');
        expect(controller.getStatusSnapshot().primaryEncrypted).toBe(false);
        expect(controller.getStatusSnapshot().agentNetActive).toBe(false);
        expect(controller.getStatusSnapshot().issue).toMatchObject({
          kind: 'device-removed',
          detail: 'agent-net-rejoin-requires-removal',
        });
        expect(
          (controller.state as unknown as { agentNetIdentity: unknown }).agentNetIdentity,
        ).not.toBeNull();

        enrollStatus = 200;
        enrollBodyOverride = null;
        const retryRejoin = await controller.rejoinDevice({ region: 'cn', userId: 'user-a' });
        expect(retryRejoin).toEqual({ agentNet: 'rejoined' });
        await env.flushMicrotasks();
        expect(controller.getStatusSnapshot().status).toBe('online');
        expect(controller.getStatusSnapshot().primaryEncrypted).toBe(true);
        expect(controller.getStatusSnapshot().issue).toBeNull();

        // 4. Out-of-order concurrent `listDevices()`: an older reply containing `web-self` that
        // finishes AFTER a newer reply omitting `web-self` must NOT clear `device-removed`.
        (controller.state as unknown as { compatLegacyReachedOnline: boolean }).compatLegacyReachedOnline = true;
        let resolveStaleList!: (res: Response) => void;
        pendingDlResponses.push(
          () =>
            new Promise<Response>((resolve) => {
              resolveStaleList = resolve;
            }),
        );
        dlDevicesResponse = [{ deviceId: 'other-mac', online: true, remoteControlEnabled: true }];
        const olderListPromise = controller.listDevices();
        const newerListPromise = controller.listDevices();
        await newerListPromise;
        expect(controller.getStatusSnapshot().issue).toMatchObject({
          kind: 'device-removed',
          detail: 'missing-from-device-list',
        });
        resolveStaleList(
          new Response(
            JSON.stringify({
              devices: [
                { deviceId: 'web-self', online: true, remoteControlEnabled: false },
                { deviceId: 'other-mac', online: true, remoteControlEnabled: true },
              ],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          ),
        );
        await olderListPromise;
        expect(controller.getStatusSnapshot().issue).toMatchObject({
          kind: 'device-removed',
          detail: 'missing-from-device-list',
        });

        // 5. Scope guard rejects cross-account/region rejoin before any network request.
        const rejoinCallsBeforeWrongScope = rejoinCalls;
        await expect(
          controller.rejoinDevice({ region: 'global', userId: 'user-a' }),
        ).rejects.toMatchObject({ code: 'SESSION_CHANGED' });
        expect(rejoinCalls).toBe(rejoinCallsBeforeWrongScope);

        // 6. Cold startup when Agent-Net enrollment returns explicit 403 DEVICE_REVOKED falls back
        // to Device Link while surfacing `device-removed` (`agent-net-revoked`) and keeping the
        // local signing identity available for signed `enabled: false` transport proofs.
        await controller.stop();
        localStorage.removeItem(
          (controller.state as unknown as { identityStorageKey: (r: string, u: string) => string }).identityStorageKey(
            'cn',
            'user-a',
          ),
        );
        enrollStatus = 403;
        enrollBodyOverride = { code: 'DEVICE_REVOKED', message: 'device revoked' };
        await controller.start();
        await env.flushMicrotasks();
        expect(controller.getStatusSnapshot().status).toBe('online');
        expect(controller.getStatusSnapshot().primaryEncrypted).toBe(false);
        expect(controller.getStatusSnapshot().issue).toMatchObject({
          kind: 'device-removed',
          detail: 'agent-net-revoked',
        });
        expect(
          (controller.state as unknown as { agentNetIdentity: unknown }).agentNetIdentity,
        ).not.toBeNull();

        await controller.stop();
        localStorage.removeItem(
          (controller.state as unknown as { identityStorageKey: (r: string, u: string) => string }).identityStorageKey(
            'cn',
            'user-a',
          ),
        );
        enrollStatus = 403;
        enrollBodyOverride = {
          code: 'DEVICE_REENROLLMENT_REQUIRES_APPROVAL',
          message: 'key mismatch',
        };
        await controller.start();
        await env.flushMicrotasks();
        expect(controller.getStatusSnapshot().status).toBe('online');
        expect(controller.getStatusSnapshot().primaryEncrypted).toBe(false);
        expect(controller.getStatusSnapshot().agentNetActive).toBe(false);
        expect(controller.getStatusSnapshot().issue).toMatchObject({
          kind: 'device-removed',
          detail: 'agent-net-reenrollment-required',
        });

        dlDevicesResponse = [{ deviceId: 'other-mac', online: true, remoteControlEnabled: true }];
        await controller.listDevices();
        expect(controller.getStatusSnapshot().issue).toMatchObject({
          kind: 'device-removed',
          detail: 'missing-from-device-list',
        });
        expect(emittedIssues.at(-1)).toMatchObject({
          kind: 'device-removed',
          detail: 'missing-from-device-list',
        });

        dlDevicesResponse = [
          { deviceId: 'web-self', online: true, remoteControlEnabled: false },
          { deviceId: 'other-mac', online: true, remoteControlEnabled: true },
        ];
        await controller.listDevices();
        expect(controller.getStatusSnapshot().issue).toMatchObject({
          kind: 'device-removed',
          detail: 'agent-net-reenrollment-required',
        });
        expect(emittedIssues.at(-1)).toMatchObject({
          kind: 'device-removed',
          detail: 'agent-net-reenrollment-required',
        });

        const requiresRemovalRejoin = await controller.rejoinDevice({ region: 'cn', userId: 'user-a' });
        expect(requiresRemovalRejoin).toEqual({ agentNet: 'requires-approval' });
        await env.flushMicrotasks();
        expect(controller.getStatusSnapshot().status).toBe('online');
        expect(controller.getStatusSnapshot().primaryEncrypted).toBe(false);
        expect(controller.getStatusSnapshot().agentNetActive).toBe(false);
        expect(controller.getStatusSnapshot().issue).toMatchObject({
          kind: 'device-removed',
          detail: 'agent-net-rejoin-requires-removal',
        });

        // 8. On `/directory`, non-revocation 401 (`CERTIFICATE_INVALID`) must NOT mark the
        // browser as removed; confirmed `401 DEVICE_REVOKED` closes the live revoked Agent-Net
        // socket, switches primary to Device Link, and surfaces `device-removed`.
        await controller.stop();
        enrollStatus = 200;
        enrollBodyOverride = null;
        await controller.start();
        await env.flushMicrotasks();
        expect(controller.getStatusSnapshot().primaryEncrypted).toBe(true);
        dlDevicesResponse = [
          { deviceId: 'web-self', online: true, remoteControlEnabled: false },
          { deviceId: 'other-mac', online: true, remoteControlEnabled: true },
        ];
        directoryStatus = 401;
        directoryErrorCode = 'CERTIFICATE_INVALID';
        await controller.listDevices();
        expect(controller.getStatusSnapshot().issue).toBeNull();
        expect(controller.getStatusSnapshot().primaryEncrypted).toBe(true);

        directoryErrorCode = 'DEVICE_REVOKED';
        await controller.listDevices();
        await vi.advanceTimersByTimeAsync(2_000);
        await env.flushMicrotasks();
        expect(controller.getStatusSnapshot().issue).toMatchObject({
          kind: 'device-removed',
          detail: 'agent-net-revoked',
        });
        expect(controller.getStatusSnapshot().primaryEncrypted).toBe(false);
        expect(controller.getStatusSnapshot().status).toBe('online');

        // 9. Aborted signal (e.g. standby RPC timeout) stops rejoin before dispatching any POST.
        const abortCtrl = new AbortController();
        abortCtrl.abort();
        const rejoinCallsBeforeAbort = rejoinCalls;
        await expect(
          controller.rejoinDevice({ region: 'cn', userId: 'user-a' }, { signal: abortCtrl.signal }),
        ).rejects.toMatchObject({ code: 'ABORTED' });
        expect(rejoinCalls).toBe(rejoinCallsBeforeAbort);
      } finally {
        offEvents();
        await controller.stop();
        openBindingsSpy.mockRestore();
        env.restore();
        globalThis.fetch = origFetch;
        Object.defineProperty(globalThis, 'localStorage', {
          configurable: true,
          writable: true,
          value: origLocalStorage,
        });
        vi.useRealTimers();
      }
    });

    it('fails closed on malformed or partial device-list 200 payloads and preserves 4410 issue detail transitions', async () => {
      vi.useFakeTimers();
      const origFetch = globalThis.fetch;
      const origLocalStorage = globalThis.localStorage;
      const store = new Map<string, string>();
      Object.defineProperty(globalThis, 'localStorage', {
        configurable: true,
        writable: true,
        value: {
          getItem: (k: string) => store.get(k) ?? null,
          setItem: (k: string, v: string) => {
            store.set(k, v);
          },
          removeItem: (k: string) => {
            store.delete(k);
          },
          clear: () => {
            store.clear();
          },
        },
      });
      const env = installInMemoryRelayEnv('visible', {
        requireLinkReadyForInvoke: true,
        enableCoreWasm: true,
      });
      const envFetch = globalThis.fetch;
      const controller = makeLiveController();
      const openBindingsSpy = vi.spyOn(AgentNetSocket, 'openWithBindings').mockImplementation(async () => {
        const fakeAnWs = env.createSocket('wss://agent-net.local/primary');
        const wsListeners = new Map<string, Set<(...args: unknown[]) => void>>();
        const emitWs = (event: string, ...args: unknown[]) => {
          for (const fn of [...(wsListeners.get(event) ?? [])]) fn(...args);
        };
        fakeAnWs.onopen = () => emitWs('open');
        fakeAnWs.onmessage = (ev) => emitWs('message', ev.data);
        fakeAnWs.onerror = (err) => emitWs('error', err);
        fakeAnWs.onclose = (ev) => emitWs('close', ev.code, ev.reason);
        const fakeAnSocket = Object.assign(fakeAnWs, {
          on(event: string, fn: (...args: unknown[]) => void) {
            let set = wsListeners.get(event);
            if (!set) {
              set = new Set();
              wsListeners.set(event, set);
            }
            set.add(fn);
            return fakeAnSocket;
          },
          off(event: string, fn: (...args: unknown[]) => void) {
            wsListeners.get(event)?.delete(fn);
            return fakeAnSocket;
          },
          removeAllListeners() {
            wsListeners.clear();
            return fakeAnSocket;
          },
          terminate() {
            fakeAnWs.close(1006, 'terminated');
          },
          useSessions: vi.fn(),
          relayConnected: vi.fn(() => true),
          networkChanged: vi.fn(),
          relayStalled: vi.fn(),
          directStalled: vi.fn(),
          replaceRelayConnection: vi.fn(),
          resetSessionsAfterSuspend: vi.fn(),
          setDuplicateIdentityCooldown: vi.fn(),
          connectSession: vi.fn(async () => true),
          pathTo: vi.fn(() => 'direct' as const),
          session: vi.fn(() => null),
          knowsPeer: vi.fn(() => true),
          supports: vi.fn(() => true),
          canConnectSession: vi.fn(() => false),
          peerSnapshot: vi.fn(() => null),
          certificateFor: vi.fn(() => undefined),
        });
        return fakeAnSocket as unknown as AgentNetSocket;
      });
      const rootPriv = ed25519.utils.randomPrivateKey();
      const rootPub = toBase64Url(ed25519.getPublicKey(rootPriv));
      const issueCert = (body: { deviceId: string; signingKey: string; transportKey: string }) => {
        const now = Date.now();
        const unsigned = {
          v: 2 as const,
          networkId: 'official-cn',
          subject: 'user-a',
          deviceId: body.deviceId,
          serial: 'serial-1',
          signingKey: body.signingKey,
          transportKey: body.transportKey,
          role: 'owner' as const,
          issuedAt: now,
          expiresAt: now + 7 * 24 * 60 * 60_000,
        };
        const signature = signText(rootPriv, certificatePayload(unsigned));
        return { rootPublicKey: rootPub, certificate: { ...unsigned, signature } };
      };

      const queuedDlResponses: Array<() => Response | Promise<Response>> = [];
      let agentNetDirectoryOk = false;
      let agentNetDirectoryRevoked = false;
      const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes('/api/agent-net/enroll')) {
          const parsed = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
          return new Response(
            JSON.stringify(
              issueCert({
                deviceId: String(parsed.deviceId),
                signingKey: String(parsed.signingKey),
                transportKey: String(parsed.transportKey),
              }),
            ),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        if (url.includes('/api/device-link/devices')) {
          if (queuedDlResponses.length > 0) {
            return queuedDlResponses.shift()!();
          }
          return new Response(
            JSON.stringify({
              devices: [
                { deviceId: 'web-self', online: true, remoteControlEnabled: false },
                { deviceId: 'other-mac', online: true, remoteControlEnabled: true },
              ],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        if (url.includes('/directory')) {
          if (agentNetDirectoryRevoked) {
            return new Response(
              JSON.stringify({ error: { code: 'DEVICE_REVOKED', message: 'DEVICE_REVOKED' } }),
              {
                status: 403,
                headers: { 'content-type': 'application/json' },
              },
            );
          }
          if (!agentNetDirectoryOk) {
            return new Response(JSON.stringify({ error: { code: 'HTTP_503', message: 'busy' } }), {
              status: 503,
              headers: { 'content-type': 'application/json' },
            });
          }
          return new Response(JSON.stringify({ rootPublicKey: rootPub, devices: [] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        return envFetch(input, init);
      });
      globalThis.fetch = fetchMock as typeof fetch;

      const emittedIssues: Array<{ kind?: string; detail?: string } | null> = [];
      const offEvents = controller.onEvent((ev) => {
        if (ev.type === 'issue') {
          emittedIssues.push((ev.data as { kind?: string; detail?: string } | null) ?? null);
        }
      });

      try {
        await controller.start();
        await env.flushMicrotasks();
        (controller.state as unknown as { compatLegacyReachedOnline: boolean }).compatLegacyReachedOnline = true;

        const initial = await controller.listDevices();
        expect(initial.map((d) => d.deviceId)).toEqual(['other-mac']);
        expect(controller.getStatusSnapshot().issue).toBeNull();

        const malformedBodies = [
          () => new Response('', { status: 200 }),
          () => new Response('<html>gateway</html>', { status: 200, headers: { 'content-type': 'text/html' } }),
          () => new Response(JSON.stringify({}), { status: 200, headers: { 'content-type': 'application/json' } }),
          () =>
            new Response(JSON.stringify({ devices: null }), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            }),
          () =>
            new Response(JSON.stringify({ devices: [{ deviceId: 17 }] }), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            }),
          () =>
            new Response(JSON.stringify({ devices: [{ deviceId: '   ', online: true }] }), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            }),
          () =>
            new Response(JSON.stringify({ devices: [{ deviceId: ' web-self ', online: true }] }), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            }),
          () =>
            new Response(JSON.stringify({ devices: [{ deviceId: 'peer' }] }), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            }),
          () =>
            new Response(
              JSON.stringify({
                devices: [{ deviceId: 'bad-online', online: 'false', remoteControlEnabled: true }],
              }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            ),
          () =>
            new Response(JSON.stringify({ devices: [], partial: 'true' }), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            }),
          () =>
            new Response(JSON.stringify({ devices: [], partial: true }), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            }),
          () =>
            new Response(
              JSON.stringify({
                devices: [{ deviceId: 'web-self', online: true, remoteControlEnabled: false }],
                partial: true,
              }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            ),
        ];
        for (const makeBad of malformedBodies) {
          queuedDlResponses.push(makeBad);
          const snap = await controller.listDevices();
          expect(controller.getStatusSnapshot().issue).toBeNull();
          expect(getDeviceListSnapshotMeta(snap)?.directoryConfirmed).toBe(false);
          expect(getDeviceListSnapshotMeta(snap)?.allDirectoriesConfirmed).toBe(false);
          expect(snap).toEqual([]);
        }
        expect(
          controller
            .getStatusSnapshot()
            .recentLogs.some((entry) => entry.message === 'Invalid device list response.'),
        ).toBe(true);

        queuedDlResponses.push(
          () =>
            new Response(
              JSON.stringify({
                devices: [
                  { deviceId: 'other-mac', online: true, remoteControlEnabled: true },
                  { deviceId: 17 },
                ],
              }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            ),
          () =>
            new Response(
              JSON.stringify({
                devices: [
                  { deviceId: 'bad-rc', online: true, remoteControlEnabled: 'true' },
                  { deviceId: 'bad-busy', online: false, busy: 'bad' },
                ],
              }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            ),
        );
        const mixedPartialSnap = await controller.listDevices();
        expect(controller.getStatusSnapshot().issue).toBeNull();
        expect(getDeviceListSnapshotMeta(mixedPartialSnap)?.directoryConfirmed).toBe(true);
        expect(getDeviceListSnapshotMeta(mixedPartialSnap)?.allDirectoriesConfirmed).toBe(false);
        expect(mixedPartialSnap.map((d) => d.deviceId)).toEqual(['other-mac']);

        const degradedFieldSnap = await controller.listDevices();
        expect(controller.getStatusSnapshot().issue).toBeNull();
        expect(getDeviceListSnapshotMeta(degradedFieldSnap)?.directoryConfirmed).toBe(true);
        expect(getDeviceListSnapshotMeta(degradedFieldSnap)?.allDirectoriesConfirmed).toBe(false);
        expect(degradedFieldSnap).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              deviceId: 'bad-rc',
              online: true,
              remoteControlEnabled: false,
              busy: false,
            }),
            expect.objectContaining({
              deviceId: 'bad-busy',
              online: false,
              remoteControlEnabled: false,
              busy: false,
            }),
          ]),
        );

        agentNetDirectoryOk = true;
        const completeSnap = await controller.listDevices();
        expect(controller.getStatusSnapshot().issue).toBeNull();
        expect(getDeviceListSnapshotMeta(completeSnap)?.allDirectoriesConfirmed).toBe(true);

        queuedDlResponses.push(
          () =>
            new Response(
              JSON.stringify({
                devices: [{ deviceId: 'other-mac', online: true, remoteControlEnabled: true }],
                partial: true,
              }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            ),
          () =>
            new Response(
              JSON.stringify({
                devices: [
                  { deviceId: 'web-self', online: true, remoteControlEnabled: false },
                  {
                    deviceId: 'weird-name-device',
                    name: { bad: 1 },
                    online: true,
                    remoteControlEnabled: true,
                    busy: null,
                  },
                ],
              }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            ),
          () =>
            new Response(
              JSON.stringify({
                devices: [{ deviceId: 'other-mac', online: true, remoteControlEnabled: true }],
              }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            ),
          () =>
            new Response(
              JSON.stringify({
                devices: [{ deviceId: 'web-self', online: true, remoteControlEnabled: false }],
                partial: true,
              }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            ),
          () =>
            new Response(
              JSON.stringify({
                devices: [{ deviceId: 'web-self', online: true, remoteControlEnabled: false }],
                encryptedOnly: true,
              }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            ),
        );
        agentNetDirectoryOk = false;
        const partialWithRunnerSnap = await controller.listDevices();
        expect(controller.getStatusSnapshot().issue).toBeNull();
        expect(getDeviceListSnapshotMeta(partialWithRunnerSnap)?.directoryConfirmed).toBe(true);
        expect(getDeviceListSnapshotMeta(partialWithRunnerSnap)?.allDirectoriesConfirmed).toBe(false);
        expect(partialWithRunnerSnap.map((d) => d.deviceId)).toEqual(['other-mac']);
        agentNetDirectoryOk = true;

        const normalizedRowSnap = await controller.listDevices();
        expect(controller.getStatusSnapshot().issue).toBeNull();
        expect(getDeviceListSnapshotMeta(normalizedRowSnap)?.allDirectoriesConfirmed).toBe(true);
        expect(normalizedRowSnap.map((d) => d.deviceId)).toEqual(['weird-name-device']);
        expect(normalizedRowSnap[0]).toMatchObject({
          deviceId: 'weird-name-device',
          name: 'weird-na',
          online: true,
          remoteControlEnabled: true,
          busy: false,
        });

        await controller.listDevices();
        expect(controller.getStatusSnapshot().issue).toMatchObject({
          kind: 'device-removed',
          detail: 'missing-from-device-list',
        });

        const partialWithSelfSnap = await controller.listDevices();
        expect(getDeviceListSnapshotMeta(partialWithSelfSnap)?.allDirectoriesConfirmed).toBe(false);
        expect(controller.getStatusSnapshot().issue).toMatchObject({
          kind: 'device-removed',
          detail: 'missing-from-device-list',
        });

        const encryptedOnlyWithSelfSnap = await controller.listDevices();
        expect(getDeviceListSnapshotMeta(encryptedOnlyWithSelfSnap)?.allDirectoriesConfirmed).toBe(false);
        expect(controller.getStatusSnapshot().issue).toMatchObject({
          kind: 'device-removed',
          detail: 'missing-from-device-list',
        });

        let resolveCompleteSelfClear!: (res: Response) => void;
        const completeSelfClearPromise = new Promise<Response>((resolve) => {
          resolveCompleteSelfClear = resolve;
        });
        queuedDlResponses.push(
          () => completeSelfClearPromise,
          () =>
            new Response(
              JSON.stringify({
                devices: [{ deviceId: 'web-self', online: true, remoteControlEnabled: false }],
                partial: true,
              }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            ),
        );
        const overlappingCompleteClear = controller.listDevices();
        await controller.listDevices();
        expect(controller.getStatusSnapshot().issue).toMatchObject({
          kind: 'device-removed',
          detail: 'missing-from-device-list',
        });
        resolveCompleteSelfClear(
          new Response(
            JSON.stringify({
              devices: [{ deviceId: 'web-self', online: true, remoteControlEnabled: false }],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          ),
        );
        const clearedAfterPartialSnap = await overlappingCompleteClear;
        expect(controller.getStatusSnapshot().issue).toBeNull();
        expect(getDeviceListSnapshotMeta(clearedAfterPartialSnap)?.allDirectoriesConfirmed).toBe(true);

        let resolveStaleMissingSelf!: (res: Response) => void;
        const staleMissingSelfPromise = new Promise<Response>((resolve) => {
          resolveStaleMissingSelf = resolve;
        });
        queuedDlResponses.push(
          () => staleMissingSelfPromise,
          () =>
            new Response(
              JSON.stringify({
                devices: [{ deviceId: 'web-self', online: true, remoteControlEnabled: false }],
                partial: true,
              }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            ),
        );
        const olderCompleteRead = controller.listDevices();
        const newerPartialSelfRead = await controller.listDevices();
        expect(getDeviceListSnapshotMeta(newerPartialSelfRead)?.allDirectoriesConfirmed).toBe(false);
        expect(controller.getStatusSnapshot().issue).toBeNull();
        resolveStaleMissingSelf(
          new Response(
            JSON.stringify({
              devices: [{ deviceId: 'other-mac', online: true, remoteControlEnabled: true }],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          ),
        );
        await olderCompleteRead;
        expect(controller.getStatusSnapshot().issue).toBeNull();

        (controller.state as unknown as { agentNetSocket: unknown; primaryEncrypted: boolean }).agentNetSocket = null;
        (controller.state as unknown as { primaryEncrypted: boolean }).primaryEncrypted = false;
        agentNetDirectoryRevoked = true;
        queuedDlResponses.push(
          () =>
            new Response(
              JSON.stringify({
                devices: [
                  { deviceId: 'web-self', online: true, remoteControlEnabled: false },
                  { deviceId: 'other-mac', online: false, busy: 'bad' },
                ],
              }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            ),
        );
        await controller.listDevices();
        expect(controller.getStatusSnapshot().issue).toMatchObject({
          kind: 'device-removed',
          detail: 'agent-net-rejoin-unavailable',
        });
        agentNetDirectoryRevoked = false;

        (controller.state as unknown as { agentNetRevokedIssue: { kind: string; detail: string; at: number } | null }).agentNetRevokedIssue = {
          kind: 'device-removed',
          detail: 'agent-net-rejoin-unavailable',
          at: Date.now(),
        };
        const legacyWs = env.sockets[env.sockets.length - 1]!;
        legacyWs.close(4410, 'device removed');
        await env.flushMicrotasks();
        expect(controller.getStatusSnapshot().issue).toMatchObject({
          kind: 'device-removed',
          detail: 'legacy-4410',
        });
        expect(emittedIssues.at(-1)).toMatchObject({
          kind: 'device-removed',
          detail: 'legacy-4410',
        });

        await controller.stop();
        openBindingsSpy.mockRejectedValueOnce(new Error('AGENT_NET_OFFLINE'));
        await controller.start();
        await env.flushMicrotasks();
        const primaryFallbackWs = env.sockets[env.sockets.length - 1]!;
        primaryFallbackWs.close(4410, 'device removed');
        await env.flushMicrotasks();
        expect(controller.getStatusSnapshot().issue).toMatchObject({
          kind: 'device-removed',
          detail: 'primary-4410',
        });
        expect(emittedIssues.at(-1)).toMatchObject({
          kind: 'device-removed',
          detail: 'primary-4410',
        });
      } finally {
        offEvents();
        await controller.stop();
        openBindingsSpy.mockRestore();
        env.restore();
        globalThis.fetch = origFetch;
        Object.defineProperty(globalThis, 'localStorage', {
          configurable: true,
          writable: true,
          value: origLocalStorage,
        });
        vi.useRealTimers();
      }
    });

    // Basis: Production `routed.invoke` wrapper must bind each queued media fetch to the concrete
    // transport selected at enqueue time (so a legacy-queued invoke cannot be authorized by a later
    // switch to encrypted primary), stateless plaintext socket guard must block unauthorized
    // `device-link:media:fetch` replays without touching unrelated invokes whose args mention the
    // channel name, and `requireBoundedPreflight` thumbnails must omit `thumbnail: true` on
    // `prepareOnly` so pre-#16218 hosts cannot perform an unbounded upload.
    // Coverage gap: prior tests did not exercise the production `routed.invoke` wrapper, plaintext
    // wire replay blocking, channel-vs-argument matching, or bounded-preflight thumbnail prepareOnly.
    // Minimal failing input: live `BrowserNaraController` queueing media fetch on legacy, replaying
    // an unauthorized media frame on a plaintext socket, and requesting a bounded-preflight thumbnail.
    // Tier: unit
    it('binds media preSend to the selected carrier in production routed.invoke, blocks plaintext media replays by channel, and keeps bounded-preflight thumbnails bounded', async () => {
      vi.useFakeTimers();
      remoteMediaCache.clear();
      const origCreateObjectURL = URL.createObjectURL;
      const origRevokeObjectURL = URL.revokeObjectURL;
      let blobSeq = 0;
      URL.createObjectURL = vi.fn(() => `blob:live-bound-${++blobSeq}`);
      URL.revokeObjectURL = vi.fn();

      const env = installInMemoryRelayEnv('visible');
      let currentIsLegacy = true;
      let queuedLegacyPreSend: (() => void) | undefined;
      let rejectLegacyInvoke!: (err: unknown) => void;
      const legacyCloseSpy = vi.fn();
      const fakeLegacyConn = {
        getStatus: () => 'online',
        isLinkReady: () => true,
        getReliableSendQueueDepth: () => 1,
        closeLink: legacyCloseSpy,
        invoke: vi.fn(
          (
            _dst: string,
            _payload: unknown,
            _t?: number,
            opts?: { preSend?: () => void },
          ) => {
            queuedLegacyPreSend = opts?.preSend;
            return new Promise((_res, rej) => {
              rejectLegacyInvoke = rej;
            });
          },
        ),
      };
      let primaryInvokeCalls = 0;
      const superInvokeSpy = vi
        .spyOn(RoutedDeviceLinkClient.prototype, 'invoke')
        .mockImplementation(function (this: RoutedDeviceLinkClient, dst, payload, timeoutMs, options) {
          if (currentIsLegacy) {
            return fakeLegacyConn.invoke(dst, payload, timeoutMs, options) as never;
          }
          primaryInvokeCalls += 1;
          options?.preSend?.();
          return Promise.resolve({
            ok: true,
            result: { ossKey: '', mimeType: 'image/gif', size: 3, inlineBase64: btoa('GIF') },
          });
        });

      const liveCtrl = makeLiveController();
      try {
        await liveCtrl.start();
        await env.flushMicrotasks();
        const liveInternal = liveCtrl.state as unknown as {
          primaryEncrypted: boolean;
          knownAgentNetPeerIds: Set<string>;
          authenticatedPeerAgentNetMode: Map<string, boolean>;
          linkedDevices: Map<string, { accepted: unknown; topics: Set<string> }>;
          rehydrateTopics: Map<string, Set<string>>;
          remoteDisabledClosedPeers: Set<string>;
          agentNetSocket: { knowsPeer: (id: string) => boolean; supports: (id: string) => boolean } | null;
          routedClient: RoutedDeviceLinkClient | null;
          ensureLink: ReturnType<typeof vi.fn>;
          guardPlaintextMediaSocket: <T extends { send: (data: string) => void }>(
            ws: T,
            resolveConn: () => unknown,
            isCurrent: () => boolean,
          ) => T;
        };
        const routed = liveInternal.routedClient!;
        let agentNetSupported = false;
        liveInternal.primaryEncrypted = true;
        liveInternal.knownAgentNetPeerIds.add('an-live-bound-peer');
        liveInternal.authenticatedPeerAgentNetMode.set('an-live-bound-peer', false);
        liveInternal.agentNetSocket = {
          knowsPeer: (id: string) => id === 'an-live-bound-peer',
          supports: () => agentNetSupported,
          session: () => null,
          canConnectSession: () => false,
          connectSession: async () => false,
          pathTo: () => null,
          peerSnapshot: () => null,
          relayStalled: () => undefined,
          close: () => undefined,
        } as never;
        liveInternal.ensureLink = vi.fn(async () => ({ capabilities: [] }));
        vi.spyOn(routed, 'legacyConnection').mockReturnValue(fakeLegacyConn as never);
        vi.spyOn(routed, 'connectionFor').mockImplementation(
          () => (currentIsLegacy ? (fakeLegacyConn as never) : routed),
        );

        // (1) Production `routed.invoke` wrapper binds `'legacy'` when queued while fallback-authenticated,
        // so withdrawing fallback auth AND switching `connectionFor` to encrypted primary still rejects
        // the queued legacy invoke via `preSend`.
        const boundFetch = liveCtrl.fetchRemoteMedia('an-live-bound-peer', 'cindy-media://blobs/bound.gif', {
          thumbnail: true,
        });
        await env.flushMicrotasks();
        expect(fakeLegacyConn.invoke).toHaveBeenCalledTimes(1);
        expect(queuedLegacyPreSend).toBeTypeOf('function');

        agentNetSupported = true;
        liveInternal.authenticatedPeerAgentNetMode.set('an-live-bound-peer', true);
        currentIsLegacy = false;

        let legacyWritten = false;
        let preSendErr: unknown = null;
        try {
          queuedLegacyPreSend!();
          legacyWritten = true;
        } catch (err) {
          preSendErr = err;
        }
        expect(legacyWritten).toBe(false);
        expect(preSendErr).toBeInstanceOf(Error);
        expect((preSendErr as Error).message).toBe('AGENT_NET_ENCRYPTED_MEDIA_REQUIRED');
        rejectLegacyInvoke(preSendErr);
        const recovered = await boundFetch;
        expect(primaryInvokeCalls).toBe(1);
        expect(recovered.url).toBe('blob:live-bound-1');
        recovered.revoke?.();

        // (2) Stateless plaintext wire guard blocks unauthorized `device-link:media:fetch` reliable
        // replays, retires the carrier while preserving topics & recovery eligibility, and NEVER
        // blocks unrelated invokes whose argument text mentions `device-link:media:fetch`.
        const rawSendSpy = vi.fn();
        const plaintextWs = guardPlaintextMediaSocket(liveCtrl.state, 
          { send: rawSendSpy },
          () => routed,
          () => true,
        );
        const dlProto = Object.getPrototypeOf(RoutedDeviceLinkClient.prototype);
        const dlProtoDepthSpy = vi
          .spyOn(dlProto, 'getReliableSendQueueDepth')
          .mockReturnValue(1);
        const dlProtoCloseSpy = vi
          .spyOn(dlProto, 'closeLink')
          .mockImplementation(() => undefined);

        // (2a) Unrelated chat invoke mentioning `"device-link:media:fetch"` in args passes through!
        const chatMentionFrame = JSON.stringify({
          v: PROTOCOL_VERSION,
          kind: 'invoke',
          id: 'req-chat-1',
          dst: 'an-live-bound-peer',
          payload: {
            __cindyDeviceLinkTransport: { version: 1, streamId: 's-1', seq: 4, baseSeq: 1 },
            data: JSON.stringify({
              channel: 'maker:input:enqueue',
              args: [{ text: 'debugging device-link:media:fetch replay' }],
            }),
          },
        });
        plaintextWs.send(chatMentionFrame);
        expect(rawSendSpy).toHaveBeenCalledTimes(1);
        expect(dlProtoCloseSpy).not.toHaveBeenCalled();

        // (2b) Unauthorized initial reliable `device-link:media:fetch` (never written before) is blocked
        // with 0 bytes sent WITHOUT closing the peer link so unrelated pending frames are undisturbed;
        // once a previously written reliable media frame (`seq: 6`) is replayed after fallback auth is
        // withdrawn, the guard blocks the replay (0 bytes sent) AND retires the active carrier cleanly.
        liveInternal.linkedDevices.set('an-live-bound-peer', {
          accepted: { capabilities: [] },
          topics: new Set(['sessions']),
        });
        const initialUnwrittenMediaFrame = JSON.stringify({
          v: PROTOCOL_VERSION,
          kind: 'invoke',
          id: 'req-media-5',
          dst: 'an-live-bound-peer',
          payload: {
            __cindyDeviceLinkTransport: { version: 1, streamId: 's-1', seq: 5, baseSeq: 1 },
            data: JSON.stringify({
              channel: 'device-link:media:fetch',
              args: [{ url: 'cindy-media://blobs/secret.gif', prepareOnly: true }],
            }),
          },
        });
        expect(() => plaintextWs.send(initialUnwrittenMediaFrame)).toThrow(
          'AGENT_NET_ENCRYPTED_MEDIA_REQUIRED',
        );
        expect(rawSendSpy).toHaveBeenCalledTimes(1);
        await env.flushMicrotasks();
        expect(dlProtoCloseSpy).not.toHaveBeenCalled();

        // A second distinct request reusing rolled-back `seq: 5` with a different envelope ID must
        // NOT be misclassified as a replay of `req-media-5` or close the peer link.
        const reusedSeqFrame = JSON.stringify({
          v: PROTOCOL_VERSION,
          kind: 'invoke',
          id: 'req-media-5-new',
          dst: 'an-live-bound-peer',
          payload: {
            __cindyDeviceLinkTransport: { version: 1, streamId: 's-1', seq: 5, baseSeq: 1 },
            data: JSON.stringify({
              channel: 'device-link:media:fetch',
              args: [{ url: 'cindy-media://blobs/secret-2.gif', prepareOnly: true }],
            }),
          },
        });
        expect(() => plaintextWs.send(reusedSeqFrame)).toThrow(
          'AGENT_NET_ENCRYPTED_MEDIA_REQUIRED',
        );
        expect(rawSendSpy).toHaveBeenCalledTimes(1);
        await env.flushMicrotasks();
        expect(dlProtoCloseSpy).not.toHaveBeenCalled();

        // Authorize initial write of `seq: 6` under fallback-authenticated mode, then withdraw fallback
        // auth and replay `seq: 6`: replay is blocked AND retires the unauthorized plaintext carrier.
        agentNetSupported = false;
        liveInternal.authenticatedPeerAgentNetMode.set('an-live-bound-peer', false);
        const mediaReplayFrame = JSON.stringify({
          v: PROTOCOL_VERSION,
          kind: 'invoke',
          id: 'req-media-6',
          dst: 'an-live-bound-peer',
          payload: {
            __cindyDeviceLinkTransport: { version: 1, streamId: 's-1', seq: 6, baseSeq: 1 },
            data: JSON.stringify({
              channel: 'device-link:media:fetch',
              args: [{ url: 'cindy-media://blobs/secret.gif', prepareOnly: true }],
            }),
          },
        });
        plaintextWs.send(mediaReplayFrame);
        expect(rawSendSpy).toHaveBeenCalledTimes(2);
        agentNetSupported = true;
        liveInternal.authenticatedPeerAgentNetMode.set('an-live-bound-peer', true);
        expect(() => plaintextWs.send(mediaReplayFrame)).toThrow('AGENT_NET_ENCRYPTED_MEDIA_REQUIRED');
        expect(rawSendSpy).toHaveBeenCalledTimes(2);
        await env.flushMicrotasks();
        expect(dlProtoCloseSpy).toHaveBeenCalledWith('an-live-bound-peer', 'transport-timeout');
        expect(liveInternal.linkedDevices.has('an-live-bound-peer')).toBe(false);
        expect(liveInternal.rehydrateTopics.get('an-live-bound-peer')?.has('sessions')).toBe(true);
        expect(liveInternal.remoteDisabledClosedPeers.has('an-live-bound-peer')).toBe(true);

        // Stale plaintext socket (`isCurrent() === false`, e.g., during logout before stop())
        // must fail closed on media writes with 0 rawSend calls while leaving non-media frames untouched.
        const staleRawSendSpy = vi.fn();
        const staleWs = guardPlaintextMediaSocket(liveCtrl.state, 
          { send: staleRawSendSpy },
          () => routed,
          () => false,
        );
        staleWs.send(chatMentionFrame);
        expect(staleRawSendSpy).toHaveBeenCalledTimes(1);
        expect(() => staleWs.send(mediaReplayFrame)).toThrow('AGENT_NET_ENCRYPTED_MEDIA_REQUIRED');
        expect(staleRawSendSpy).toHaveBeenCalledTimes(1);

        const settingsFrame = (seq: number, segmented: boolean) =>
          JSON.stringify({
            v: PROTOCOL_VERSION,
            kind: 'invoke',
            id: `req-settings-${seq}`,
            dst: 'settings-peer',
            payload: {
              __cindyDeviceLinkTransport: {
                version: 1,
                streamId: 's-2',
                seq,
                baseSeq: 1,
                ...(segmented ? { segment: { index: 0, total: 2, totalBytes: 200_000 } } : {}),
              },
              data: JSON.stringify({
                channel: 'device-link:remote-settings:v1',
                args: [{ op: 'command', command: { kind: 'manage', command: { operation: 'run' } } }],
              }).slice(0, segmented ? 60 : undefined),
            },
          });
        const settingsRawSendSpy = vi.fn();
        const settingsWs = guardPlaintextMediaSocket(liveCtrl.state, 
          { send: settingsRawSendSpy },
          () => routed,
          () => true,
        );
        liveInternal.authenticatedPeerAgentNetMode.set('settings-peer', true);
        expect(() => settingsWs.send(settingsFrame(3, false))).toThrow('DEVICE_SETTINGS_ENCRYPTED_ROUTE_REQUIRED');
        expect(() => settingsWs.send(settingsFrame(4, true))).toThrow('DEVICE_SETTINGS_ENCRYPTED_ROUTE_REQUIRED');
        expect(() =>
          settingsWs.send(
            JSON.stringify({
              v: PROTOCOL_VERSION,
              kind: 'invoke',
              id: 'req-settings-raw',
              dst: 'settings-peer',
              payload: { channel: 'device-link:remote-settings:v1', args: [{ op: 'open' }] },
            }),
          ),
        ).toThrow('DEVICE_SETTINGS_ENCRYPTED_ROUTE_REQUIRED');
        expect(settingsRawSendSpy).not.toHaveBeenCalled();
        settingsWs.send(chatMentionFrame.replace('device-link:media:fetch', 'device-link:remote-settings:v1'));
        expect(settingsRawSendSpy).toHaveBeenCalledTimes(1);

        dlProtoDepthSpy.mockRestore();
        dlProtoCloseSpy.mockRestore();

        // (3) `requireBoundedPreflight: true` with `thumbnail: true` omits `thumbnail: true` from
        // `prepareOnly` so pre-#16218 hosts cannot fall through to an unbounded upload.
        remoteMediaCache.clear();
        const preflightPayloads: Array<Record<string, unknown>> = [];
        const preflightInvokeSpy = vi
          .spyOn(liveCtrl, 'invoke')
          .mockImplementation(async (_d, ch, args) => {
            if (ch === 'device-link:file-peer') {
              return { version: 1, streamTransport: true };
            }
            if (ch === 'device-link:media:fetch') {
              const req = (args?.[0] ?? {}) as Record<string, unknown>;
              preflightPayloads.push(req);
              return { ossKey: '', mimeType: 'image/webp', size: 4, inlineBase64: btoa('WEBP') };
            }
            throw new Error(`Unexpected: ${ch}`);
          });
        const boundedThumb = await liveCtrl.fetchRemoteMedia(
          'an-live-bound-peer',
          'cindy-media://blobs/bounded-preflight.png',
          { thumbnail: true, requireBoundedPreflight: true },
        );
        expect(preflightPayloads).toEqual([
          { url: 'cindy-media://blobs/bounded-preflight.png', prepareOnly: true },
        ]);
        boundedThumb.revoke?.();
        preflightInvokeSpy.mockRestore();

        // (4) When `requireBoundedPreflight: true` + `thumbnail: true` gets `transferRequired` and
        // `filePeer` streaming is unavailable, the upload fallback requests `thumbnail: true` because
        // `prepareOnly` deliberately omitted it (allowing a small inline WebP reply instead of a full upload).
        remoteMediaCache.clear();
        const fallbackPreflightPayloads: Array<Record<string, unknown>> = [];
        const fallbackPreflightSpy = vi
          .spyOn(liveCtrl, 'invoke')
          .mockImplementation(async (_d, ch, args) => {
            if (ch === 'device-link:file-peer') {
              return { version: 1, streamTransport: false };
            }
            if (ch === 'device-link:media:fetch') {
              const req = (args?.[0] ?? {}) as Record<string, unknown>;
              fallbackPreflightPayloads.push(req);
              if (req.prepareOnly === true) {
                return { ossKey: '', mimeType: 'image/png', size: 2_000_000, transferRequired: true };
              }
              return { ossKey: '', mimeType: 'image/webp', size: 4, inlineBase64: btoa('SMOL') };
            }
            throw new Error(`Unexpected: ${ch}`);
          });
        const boundedFallbackThumb = await liveCtrl.fetchRemoteMedia(
          'legacy-bounded-fallback-peer',
          'cindy-media://blobs/bounded-fallback.png',
          { thumbnail: true, requireBoundedPreflight: true },
        );
        expect(fallbackPreflightPayloads).toEqual([
          { url: 'cindy-media://blobs/bounded-fallback.png', prepareOnly: true },
          { url: 'cindy-media://blobs/bounded-fallback.png', prepareOnly: false, thumbnail: true },
        ]);
        expect(boundedFallbackThumb.url).toBe(`data:image/webp;base64,${btoa('SMOL')}`);
        fallbackPreflightSpy.mockRestore();

        // (5) `requireBoundedPreflight: true` inline replies check actual base64 byte length BEFORE
        // decoding, even when the host understates `size` and `includeThumbnail` is false.
        const understatedSpy = vi.spyOn(liveCtrl, 'invoke').mockImplementation(async (_d, ch) => {
          if (ch === 'device-link:file-peer') return { version: 1, streamTransport: true };
          if (ch === 'device-link:media:fetch') {
            return {
              ossKey: '',
              mimeType: 'image/png',
              size: 10,
              inlineBase64: btoa('X'.repeat(1_200)),
            };
          }
          throw new Error(`Unexpected: ${ch}`);
        });
        await expect(
          liveCtrl.fetchRemoteMedia('legacy-bounded-fallback-peer', 'cindy-media://blobs/understated-preflight.png', {
            thumbnail: true,
            requireBoundedPreflight: true,
            maxBytes: 1_000,
          }),
        ).rejects.toMatchObject({ code: 'MEDIA_EXCEEDS_MAX_BYTES', size: 1_200 });
        understatedSpy.mockRestore();
      } finally {
        superInvokeSpy.mockRestore();
        await liveCtrl.stop();
        env.restore();
        remoteMediaCache.clear();
        URL.createObjectURL = origCreateObjectURL;
        URL.revokeObjectURL = origRevokeObjectURL;
        vi.useRealTimers();
      }
    });

    it('wires onDirectStall and deduplicated onSuspendWakeDetected from AgentNetSessionLinks to AgentNetSocket', async () => {
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'setImmediate', 'clearImmediate', 'Date', 'performance'],
      });
      const env = installInMemoryRelayEnv('visible', {
        requireLinkReadyForInvoke: true,
        enableCoreWasm: true,
      });
      const controller = makeLiveController();
      const { fakeAnSocket, openBindingsSpy } = installFakeAgentNetPrimary(env, controller);
      let perfOffsetMs = 0;
      const origPerfNow = performance.now.bind(performance);
      const perfNowSpy = vi.spyOn(performance, 'now').mockImplementation(() => origPerfNow() + perfOffsetMs);
      try {
        vi.setSystemTime(new Date('2026-12-13T10:00:00.000Z'));
        await controller.start();
        await env.flushMicrotasks();

        let resolveStalled!: (res: unknown) => void;
        const fakeSession = {
          closedReason: null as string | null,
          bufferedAmount: 0,
          open: vi.fn(async () => ({ appVersion: '0.1.155', allowlistHash: 'hash-155', capabilities: [] })),
          request: vi.fn(
            (channel: string, _args: unknown[], opts?: { timeoutMs?: number }) =>
              new Promise((resolve) => {
                if (channel === 'local-db:sessions:stall-probe') {
                  resolveStalled = resolve;
                  return;
                }
                setTimeout(
                  () =>
                    resolve({
                      ok: false,
                      error: { code: 'INVOKE_TIMEOUT', message: 'timeout' },
                    }),
                  opts?.timeoutMs ?? 5_000,
                );
              }),
          ),
          cancelRequest: vi.fn(),
          push: vi.fn(),
          close: vi.fn(),
        };
        fakeAnSocket.pathTo.mockReturnValue('direct');
        fakeAnSocket.peerSnapshot.mockReturnValue({ rttMs: null } as never);
        fakeAnSocket.canConnectSession.mockReturnValue(true);
        fakeAnSocket.session.mockImplementation((peer: string) => (peer === 'siena' ? (fakeSession as never) : null));

        await controller.ensureLink('siena');
        const stalledInvoke = controller.invoke('siena', 'local-db:sessions:stall-probe', [], { maxTimeoutMs: 20_000 });
        stalledInvoke.catch(() => undefined);
        await vi.advanceTimersByTimeAsync(3_050);
        expect(fakeAnSocket.directStalled).toHaveBeenCalledTimes(1);
        expect(fakeAnSocket.directStalled).toHaveBeenCalledWith('siena');
        resolveStalled({ ok: true, result: { ok: true, result: [] } });
        await stalledInvoke;

        const wakeA = controller.invoke('siena', 'local-db:sessions:list', [], { maxTimeoutMs: 1_500 });
        const wakeB = controller.invoke('siena', 'local-db:messages:list', ['t-1'], { maxTimeoutMs: 1_500 });
        wakeA.catch(() => undefined);
        wakeB.catch(() => undefined);
        await env.flushMicrotasks();
        vi.setSystemTime(Date.now() + 30_000);
        perfOffsetMs += 65_000;
        await vi.advanceTimersByTimeAsync(1_550);
        await expect(wakeA).rejects.toMatchObject({ code: 'INVOKE_TIMEOUT' });
        await expect(wakeB).rejects.toMatchObject({ code: 'INVOKE_TIMEOUT' });
        expect(fakeAnSocket.resetSessionsAfterSuspend).toHaveBeenCalledTimes(1);

        controller.checkSuspendWake();
        await vi.advanceTimersByTimeAsync(5_000);
        expect(fakeAnSocket.resetSessionsAfterSuspend).toHaveBeenCalledTimes(1);

        const wakeC = controller.invoke('siena', 'local-db:sessions:list', [], { maxTimeoutMs: 5_000 });
        wakeC.catch(() => undefined);
        await env.flushMicrotasks();
        perfOffsetMs += 65_000;
        await vi.advanceTimersByTimeAsync(5_050);
        await expect(wakeC).rejects.toMatchObject({ code: 'INVOKE_TIMEOUT' });
        expect(fakeAnSocket.resetSessionsAfterSuspend).toHaveBeenCalledTimes(2);

        await vi.advanceTimersByTimeAsync(2_100);
        env.setVisibility('hidden');
        const hiddenWake = controller.invoke('siena', 'local-db:sessions:list', [], { maxTimeoutMs: 5_000 });
        hiddenWake.catch(() => undefined);
        await env.flushMicrotasks();
        perfOffsetMs += 65_000;
        await vi.advanceTimersByTimeAsync(5_050);
        await expect(hiddenWake).rejects.toMatchObject({ code: 'INVOKE_TIMEOUT' });
        expect(fakeAnSocket.resetSessionsAfterSuspend).toHaveBeenCalledTimes(2);
        expect(fakeAnSocket.relayStalled).toHaveBeenCalledTimes(1);

        env.setVisibility('visible');
        expect(fakeAnSocket.resetSessionsAfterSuspend).toHaveBeenCalledTimes(3);
      } finally {
        perfNowSpy.mockRestore();
        await controller.stop();
        openBindingsSpy.mockRestore();
        env.restore();
        vi.useRealTimers();
      }
    });

    it('waits 4s on cold-start null path and relay path vs 3s on direct path in openOnPrimaryWithSessionGrace', async () => {
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'setImmediate', 'clearImmediate', 'Date', 'performance'],
      });
      const env = installInMemoryRelayEnv('visible', {
        requireLinkReadyForInvoke: true,
        enableCoreWasm: true,
      });
      const controller = makeLiveController();
      const { fakeAnSocket, openBindingsSpy } = installFakeAgentNetPrimary(env, controller);
      const primaryOpens: string[] = [];
      const origSend = fakeAnSocket.send.bind(fakeAnSocket);
      fakeAnSocket.send = (text: string) => {
        if (text.includes('"link-open"')) {
          primaryOpens.push(text);
        }
        origSend(text);
      };
      try {
        vi.setSystemTime(new Date('2026-12-13T10:10:00.000Z'));
        await controller.start();
        await env.flushMicrotasks();

        fakeAnSocket.session.mockReturnValue(null);
        fakeAnSocket.knowsPeer.mockReturnValue(false);
        fakeAnSocket.supports.mockReturnValue(false);

        env.setHostExtraAcceptCapabilities('cold-null-peer', ['agent-net-node-v2']);
        fakeAnSocket.pathTo.mockReturnValue(null as never);
        const coldOpen = controller.ensureLink('cold-null-peer');
        await vi.advanceTimersByTimeAsync(3_500);
        expect(primaryOpens.filter((t) => t.includes('"cold-null-peer"'))).toHaveLength(0);
        await vi.advanceTimersByTimeAsync(600);
        await expect(coldOpen).resolves.toMatchObject({ appVersion: '0.1.151' });
        expect(primaryOpens.filter((t) => t.includes('"cold-null-peer"'))).toHaveLength(1);

        env.setHostExtraAcceptCapabilities('relay-peer', ['agent-net-node-v2']);
        fakeAnSocket.pathTo.mockReturnValue('relay' as never);
        const relayOpen = controller.ensureLink('relay-peer');
        await vi.advanceTimersByTimeAsync(3_500);
        expect(primaryOpens.filter((t) => t.includes('"relay-peer"'))).toHaveLength(0);
        await vi.advanceTimersByTimeAsync(600);
        await expect(relayOpen).resolves.toMatchObject({ appVersion: '0.1.151' });
        expect(primaryOpens.filter((t) => t.includes('"relay-peer"'))).toHaveLength(1);

        env.setHostExtraAcceptCapabilities('direct-peer', ['agent-net-node-v2']);
        fakeAnSocket.pathTo.mockReturnValue('direct');
        const directOpen = controller.ensureLink('direct-peer');
        await vi.advanceTimersByTimeAsync(2_900);
        expect(primaryOpens.filter((t) => t.includes('"direct-peer"'))).toHaveLength(0);
        await vi.advanceTimersByTimeAsync(200);
        await expect(directOpen).resolves.toMatchObject({ appVersion: '0.1.151' });
        expect(primaryOpens.filter((t) => t.includes('"direct-peer"'))).toHaveLength(1);
      } finally {
        fakeAnSocket.send = origSend;
        await controller.stop();
        openBindingsSpy.mockRestore();
        env.restore();
        vi.useRealTimers();
      }
    });

    it('fails fast on best-effort teardown invokes without reopening unlinked, closed, or recovery-needed peer links', async () => {
      vi.useFakeTimers();
      const env = installInMemoryRelayEnv('visible', {
        requireLinkReadyForInvoke: true,
      });
      const controller = makeLiveController();
      try {
        await controller.start();
        await env.flushMicrotasks();

        const teardownCases: Array<[string, unknown[]]> = [
          [FILE_PEER_CHANNEL, [{ action: 'close', ticket: 'ticket-1' }]],
          [DL_UNSUBSCRIBE_CHANNEL, [{ topics: ['sessions'] }]],
          [REMOTE_DESKTOP_CHANNEL, [{ op: 'stop', lease: 'lease-1' }]],
          [DL_REMOTE_TERMINAL_CHANNEL, [{ op: 'close', terminalId: 'term-1' }]],
          [DL_VOICE_CALL_CHANNEL, [{ op: 'end', callId: 'call-1' }]],
        ];

        for (const [channel, args] of teardownCases) {
          await expect(controller.invoke('siena', channel, args)).rejects.toMatchObject({
            code: 'LINK_NOT_OPEN',
          });
        }
        await expect(controller.unsubscribe('siena', ['sessions'])).rejects.toMatchObject({
          code: 'LINK_NOT_OPEN',
        });
        expect(env.getHostLinkOpenCount('siena')).toBe(0);

        await expect(
          controller.invoke<{ channel: string }>('siena', REMOTE_DESKTOP_CHANNEL, [{ op: 'capabilities' }]),
        ).resolves.toMatchObject({ channel: REMOTE_DESKTOP_CHANNEL });
        expect(env.getHostLinkOpenCount('siena')).toBe(1);

        await controller.subscribe('siena', ['sessions']);
        for (const [channel, args] of teardownCases) {
          await expect(controller.invoke('siena', channel, args)).resolves.toBeDefined();
        }
        expect(env.getHostLinkOpenCount('siena')).toBe(1);

        await controller.closeDevice('siena');
        for (const [channel, args] of teardownCases) {
          await expect(controller.invoke('siena', channel, args)).rejects.toMatchObject({
            code: 'LINK_NOT_OPEN',
          });
        }
        await expect(controller.unsubscribe('siena', ['sessions'])).rejects.toMatchObject({
          code: 'LINK_NOT_OPEN',
        });
        expect(env.getHostLinkOpenCount('siena')).toBe(1);

        await controller.ensureLink('siena');
        await controller.subscribe('siena', ['sessions']);
        expect(env.getHostLinkOpenCount('siena')).toBe(2);
        expect(env.getHostSubscribedTopics('siena')).toEqual(['sessions']);

        controller.state.invalidatePeerLink('siena', { preserveTopics: true });
        await expect(controller.unsubscribe('siena', ['sessions'])).rejects.toMatchObject({
          code: 'LINK_NOT_OPEN',
        });
        expect(env.getHostLinkOpenCount('siena')).toBe(2);

        env.resetHostPeer('siena');
        await controller.ensureLink('siena');
        await env.flushMicrotasks();
        expect(env.getHostLinkOpenCount('siena')).toBe(3);
        expect(env.getHostSubscribedTopics('siena')).toEqual([]);
      } finally {
        await controller.stop();
        env.restore();
        vi.useRealTimers();
      }
    });
  });
});
