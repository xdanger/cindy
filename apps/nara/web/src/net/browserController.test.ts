import { describe, expect, it, vi } from 'vitest';
import { PROTOCOL_VERSION, RoutedDeviceLinkClient } from '@cindy/device-link';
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
import { deriveIdentityFromSeed, signText } from './browserCrypto';
import { createBrowserCoreTransport } from './browserTransport';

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
    const internal = controller as unknown as {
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
    const internal = controller as unknown as {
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

  it('skips Agent-Net PATCH for Device Link-only devices absent from directory, and supports V2-only 404 on Device Link', async () => {
    const { controller } = makeControllerHarness();
    const internal = controller as unknown as {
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
    const internal = controller as unknown as {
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
    const internal = controller as unknown as {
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
    const internal = controller as unknown as {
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
    const internal = controller as unknown as {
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
    const internal = controller as unknown as {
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
    const internal = controller as unknown as {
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
    const internal = controller as unknown as {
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
    const internal = controller as unknown as {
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
    const internal = controller as unknown as {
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
    const internal = controller as unknown as {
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
    const internal = controller as unknown as {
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
    expect(invokeSpy).toHaveBeenCalledWith('an-peer', 'device-link:media:fetch', [
      { url: 'cindy-media://sha256/abc.png', thumbnail: true },
    ]);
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
    const internal = controller as unknown as {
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
    const internal = controller as unknown as {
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
    internal.officialFetch = vi.fn(async (_service: string, path: string) => {
      if (path === '/api/device-link/media/presign-put') {
        keySeq += 1;
        return { putUrl: `https://oss.example/put/${keySeq}`, key: `dl/legacy/file-${keySeq}.txt` };
      }
      return {};
    });

    const originalFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async () => new Response('', { status: 200 })) as unknown as typeof fetch;
    try {
      const f1 = new File([new Uint8Array([1, 2])], 'a.txt', { type: 'text/plain' });
      const f2 = new File([new Uint8Array([3, 4])], 'b.txt', { type: 'text/plain' });
      const p1 = controller.uploadAttachment('legacy-peer', f1);
      const p2 = controller.uploadAttachment('legacy-peer', f2);
      // Let both uploads reach directory lookup before resolving the single shared request.
      await Promise.resolve();
      await Promise.resolve();
      resolveDir([]);
      const [r1, r2] = await Promise.all([p1, p2]);
      expect(r1.path).toMatch(/^xdt-oss-attach:\/\/m\//);
      expect(r2.path).toMatch(/^xdt-oss-attach:\/\/m\//);

      // Follow-up upload within the same batch reuses the fresh discovery result without another /directory call.
      const f3 = new File([new Uint8Array([5, 6])], 'c.txt', { type: 'text/plain' });
      const r3 = await controller.uploadAttachment('legacy-peer', f3);
      expect(r3.path).toMatch(/^xdt-oss-attach:\/\/m\//);
      expect(internal.agentNetApi.directory).toHaveBeenCalledTimes(1);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  // Basis: Aborting a legacy OSS upload after presign-put must attempt best-effort DELETE cleanup
  // under the initiating session while rethrowing the original abort error.
  // Coverage gap: prior tests did not cover cancellation cleanup for legacy presign-put uploads.
  // Minimal failing input: caller aborts while PUT fetch is pending.
  // Tier: unit
  it('cleans up presigned legacy OSS object on upload cancellation and preserves the abort error', async () => {
    const { controller } = makeControllerHarness();
    const internal = controller as unknown as {
      officialFetch: ReturnType<typeof vi.fn>;
      agentNetApi: null;
      agentNetIdentity: null;
      agentNetSocket: null;
    };
    internal.agentNetApi = null;
    internal.agentNetIdentity = null;
    internal.agentNetSocket = null;
    internal.officialFetch = vi.fn(async (_service: string, path: string, opts?: { method?: string }) => {
      if (path === '/api/device-link/media/presign-put') {
        return { putUrl: 'https://oss.example/put/cancel-me', key: 'dl/legacy/cancel-me.txt' };
      }
      if (path === '/api/device-link/media' && opts?.method === 'DELETE') {
        return { deleted: true };
      }
      return {};
    });

    const ac = new AbortController();
    const originalFetch = globalThis.fetch;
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
      // Wait until PUT fetch has been invoked, then cancel.
      await vi.waitFor(() => {
        expect(globalThis.fetch).toHaveBeenCalledTimes(1);
      });
      ac.abort();
      await expect(uploadPromise).rejects.toMatchObject({ name: 'AbortError' });
      expect(internal.officialFetch).toHaveBeenCalledWith(
        'device-link',
        '/api/device-link/media',
        expect.objectContaining({
          method: 'DELETE',
          body: { key: 'dl/legacy/cancel-me.txt' },
        }),
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  // Basis: fetchRemoteMedia must allow legacy OSS fallback for a historical Agent-Net peer only
  // when that peer has authenticated disabled Agent-Net mode (not enabled or unknown).
  // Coverage gap: prior tests only checked fail-closed when mode was unknown.
  // Minimal failing input: historical Agent-Net peer authenticates disabled mode and returns legacy ossKey.
  // Tier: unit
  it('allows legacy media fallback only for peers with authenticated disabled Agent-Net mode', async () => {
    const { controller } = makeControllerHarness();
    const internal = controller as unknown as {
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
      const internal = controller as unknown as {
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

    const internal = controller as unknown as {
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

    const internal = controller as unknown as {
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
    const internal = controller as unknown as {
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
    const internal = controller as unknown as {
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
      api: { certificate: { expiresAt: Date.now() + 72 * 60 * 60_000 } },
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
    const internal = controller as unknown as {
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
    const hostSubscribedTopics = new Map<string, Set<string>>();
    const hostExtraAcceptCapabilities = new Map<string, string[]>();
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
        replaceRelayConnection: vi.fn(),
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
    let openOptions: Parameters<typeof AgentNetSocket.openWithBindings>[0] | undefined;
    const openBindingsSpy = vi.spyOn(AgentNetSocket, 'openWithBindings').mockImplementation(async (options) => {
      openOptions = options;
      return fakeAnSocket as unknown as AgentNetSocket;
    });
    (controller as unknown as { ensureAgentNetMember: unknown }).ensureAgentNetMember = vi.fn(async () => ({
      api: { certificate: { expiresAt: Date.now() + 72 * 60 * 60_000 } },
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
        replaceRelayConnection: vi.fn(),
        close: vi.fn(),
      };
      const fakeLegacy = {
        getStatus: vi.fn(() => 'connecting' as const),
        restartConnection: vi.fn(),
        connectNow: vi.fn(),
      };
      const internal = controller as unknown as {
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
      expect(fakeAnSocket.replaceRelayConnection).not.toHaveBeenCalled();
      expect(restartPrimarySpy).not.toHaveBeenCalled();

      // Suspended return (wall clock jumps 25s) replaces only the Agent-Net relay uplink, keeps primary
      // intact, and wakes a connecting legacy socket via cooldown-aware connectNow (not restartConnection)
      await vi.advanceTimersByTimeAsync(2_000);
      env.setVisibility('hidden');
      vi.setSystemTime(Date.now() + 25_000);
      env.setVisibility('visible');
      expect(fakeAnSocket.replaceRelayConnection).toHaveBeenCalledTimes(1);
      expect(restartPrimarySpy).not.toHaveBeenCalled();
      expect(fakeAnSocket.close).not.toHaveBeenCalled();
      expect(fakeLegacy.restartConnection).not.toHaveBeenCalled();
      expect(fakeLegacy.connectNow).toHaveBeenCalledWith('foreground-resume', { keepInFlightAttempt: true });

      // Confirmed offline -> online when legacy IS online restarts legacy while still preserving Agent-Net primary
      fakeLegacy.getStatus.mockReturnValue('online' as never);
      await vi.advanceTimersByTimeAsync(2_000);
      env.dispatchOffline();
      await vi.advanceTimersByTimeAsync(1_000);
      env.dispatchOnline();
      expect(fakeAnSocket.replaceRelayConnection).toHaveBeenCalledTimes(2);
      expect(restartPrimarySpy).not.toHaveBeenCalled();
      expect(fakeAnSocket.close).not.toHaveBeenCalled();
      expect(fakeLegacy.restartConnection).toHaveBeenCalledWith('network-online');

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

      // Primary Agent-Net socket stays online & unclosed; only relay uplink is replaced
      expect(fakeAnSocket.replaceRelayConnection).toHaveBeenCalledTimes(1);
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
      expect(fakeAnSocket.replaceRelayConnection).toHaveBeenCalledTimes(2);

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
      const internal = controller as unknown as {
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
    const internal = controller as unknown as {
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
      await expect(pendingOpen).rejects.toMatchObject({ code: 'LINK_NOT_OPEN' });
      // No stale link-open was sent on the wire
      expect(env.getHostLinkOpenCount('siena')).toBe(3);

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
      const routed = (controller2 as unknown as {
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
      (controller2 as unknown as { invalidateAllPeerLinks: (opts: { preserveTopics: boolean }) => void }).invalidateAllPeerLinks({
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
      env.loseNextLinkOpens(2);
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

      // 1. Healthy visible tab ticking normally for 30s must NOT trigger suspend recovery.
      await vi.advanceTimersByTimeAsync(30_000);
      expect(fakeAnSocket.replaceRelayConnection).not.toHaveBeenCalled();
      expect(env.getHostLinkOpenCount('siena')).toBe(1);

      // 2. OS sleep while tab stays 'visible' (no visibilitychange): 5s watch tick detects +30s
      // jump, replaces the Agent-Net relay uplink, invalidates and proactively reopens 'siena',
      // and rehydrates 'sessions'.
      env.resetHostPeer('siena');
      vi.setSystemTime(Date.now() + 30_000);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(fakeAnSocket.replaceRelayConnection).toHaveBeenCalledTimes(1);
      expect(env.getHostLinkOpenCount('siena')).toBe(2);
      expect(env.getHostSubscribedTopics('siena')).toEqual(['sessions']);
      const res1 = await controller.invoke<{ channel: string }>('siena', 'local-db:sessions:list', []);
      expect(res1).toMatchObject({ channel: 'local-db:sessions:list' });

      // 3. OS sleep while tab stays 'visible' and a caller (`heartbeat:30s` / user click) calls
      // `invoke()` on the wake tick BEFORE the 5s interval fires: synchronous wake check must
      // replace the relay uplink and clear stale `linkedDevices` before sending the invoke, and
      // the subsequent 5s tick must NOT double-recover.
      await vi.advanceTimersByTimeAsync(2_000);
      env.resetHostPeer('siena');
      vi.setSystemTime(Date.now() + 30_000);
      const res2 = await controller.invoke<{ channel: string }>('siena', 'local-db:sessions:list', []);
      expect(res2).toMatchObject({ channel: 'local-db:sessions:list' });
      expect(fakeAnSocket.replaceRelayConnection).toHaveBeenCalledTimes(2);
      expect(env.getHostLinkOpenCount('siena')).toBe(3);
      expect(env.getHostSubscribedTopics('siena')).toEqual(['sessions']);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(fakeAnSocket.replaceRelayConnection).toHaveBeenCalledTimes(2);

      // 4. `subscribe()` as the first operation on a visible wake tick must run wake recovery
      // BEFORE registering pending subscribes / linkEpoch so it succeeds instead of rejecting
      // with LINK_NOT_OPEN.
      await vi.advanceTimersByTimeAsync(2_000);
      env.resetHostPeer('siena');
      vi.setSystemTime(Date.now() + 30_000);
      await controller.subscribe('siena', ['session:wake-1']);
      expect(fakeAnSocket.replaceRelayConnection).toHaveBeenCalledTimes(3);
      expect(env.getHostLinkOpenCount('siena')).toBe(4);
      expect(env.getHostSubscribedTopics('siena')).toEqual(['session:wake-1', 'sessions']);

      // 5. Confirmed `offline` -> sleep -> `online` consumes the suspend gap so the subsequent 5s
      // watchdog tick (>1s later) does NOT replace the freshly recovered relay uplink a second time.
      await vi.advanceTimersByTimeAsync(2_000);
      env.dispatchOffline();
      vi.setSystemTime(Date.now() + 30_000);
      env.dispatchOnline();
      expect(fakeAnSocket.replaceRelayConnection).toHaveBeenCalledTimes(4);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(fakeAnSocket.replaceRelayConnection).toHaveBeenCalledTimes(4);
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
      expect(fakeAnSocket.replaceRelayConnection).not.toHaveBeenCalled();
      expect(fakeAnSocket.relayStalled).not.toHaveBeenCalled();
      expect(controller.getSuspendWakeEpoch()).toBe(epochBeforeHiddenGap);

      // 2. First active invoke while hidden probes the Agent-Net relay uplink once
      // (non-destructively) without tearing down the healthy shared relay, invalidating cached
      // links, or putting DeviceLinkClient into a probe window that rejects background channels
      // like `maker:schedule:list-sidebar-index-runs` with BACKPRESSURE.
      const res1 = await controller.invoke<{ channel: string }>(
        'siena',
        'maker:schedule:list-sidebar-index-runs',
        [],
      );
      expect(res1).toMatchObject({ channel: 'maker:schedule:list-sidebar-index-runs' });
      expect(fakeAnSocket.replaceRelayConnection).not.toHaveBeenCalled();
      expect(fakeAnSocket.relayStalled).toHaveBeenCalledTimes(1);
      expect(controller.getSuspendWakeEpoch()).toBe(epochBeforeHiddenGap);
      expect(env.getHostLinkOpenCount('siena')).toBe(1);
      expect(env.getHostLinkOpenCount('florence')).toBe(1);

      // 3. Once timers resume ticking normally (>15s later without any new >=20s gap), subsequent
      // hidden traffic must NOT re-probe repeatedly based on the old gap.
      await vi.advanceTimersByTimeAsync(20_000);
      await controller.invoke<{ channel: string }>('siena', 'local-db:sessions:list', []);
      expect(fakeAnSocket.relayStalled).toHaveBeenCalledTimes(1);
      expect(fakeAnSocket.replaceRelayConnection).not.toHaveBeenCalled();

      // 4. Returning to 'visible' still remembers `detectedSuspendWhileHidden`, runs full recovery,
      // and advances suspendWakeEpoch.
      // 4. Returning to foreground still triggers full recovery because `detectedSuspendWhileHidden`
      // was preserved, without advancing `suspendWakeEpoch` for a normal 30s/60s Chrome hidden
      // timer throttle (only confirmed OS sleep >=120s, freeze, or bfcache advances the epoch).
      env.resetHostPeer('siena');
      env.setVisibility('visible');
      expect(fakeAnSocket.replaceRelayConnection).toHaveBeenCalledTimes(1);
      expect(controller.getSuspendWakeEpoch()).toBe(epochBeforeHiddenGap);
      await controller.ensureLink('siena');
      expect(env.getHostLinkOpenCount('siena')).toBe(2);

      // 4b. Visible-tab wall-clock jump checked synchronously via `checkSuspendWake()`:
      // a 13s short sleep (below the 20s connection-restart threshold but above 10s / 12s invoke timeout)
      // advances `suspendWakeEpoch` without tearing down healthy sockets, while a 30s sleep also recovers.
      await vi.advanceTimersByTimeAsync(2_000);
      const epochBeforeShortSleep = controller.getSuspendWakeEpoch();
      const replaceBeforeShortSleep = fakeAnSocket.replaceRelayConnection.mock.calls.length;
      vi.setSystemTime(Date.now() + 13_000);
      expect(controller.checkSuspendWake()).toBe(epochBeforeShortSleep + 1);
      expect(controller.checkSuspendWake()).toBe(epochBeforeShortSleep + 1);
      expect(fakeAnSocket.replaceRelayConnection).toHaveBeenCalledTimes(replaceBeforeShortSleep);

      // Cross-tab `notifyForegroundResume()` arriving on a still-visible online leader after a
      // 13s sleep (10-20s) must also advance `suspendWakeEpoch` without restarting connections.
      await vi.advanceTimersByTimeAsync(2_000);
      const epochBeforeNotifyShortSleep = controller.getSuspendWakeEpoch();
      vi.setSystemTime(Date.now() + 13_000);
      controller.notifyForegroundResume();
      expect(controller.getSuspendWakeEpoch()).toBe(epochBeforeNotifyShortSleep + 1);
      expect(fakeAnSocket.replaceRelayConnection).toHaveBeenCalledTimes(replaceBeforeShortSleep);

      await vi.advanceTimersByTimeAsync(2_000);
      const epochBeforeVisibleSleep = controller.getSuspendWakeEpoch();
      vi.setSystemTime(Date.now() + 30_000);
      expect(controller.checkSuspendWake()).toBe(epochBeforeVisibleSleep + 1);
      expect(controller.checkSuspendWake()).toBe(epochBeforeVisibleSleep + 1);

      // 4c. If `online` fires after an OS sleep before the watchdog or `checkSuspendWake()` runs,
      // `handleNetworkOnline()` MUST advance `suspendWakeEpoch` before resetting `lastSuspendTickAt`
      // so pre-sleep in-flight syncs that reject during recovery still observe the epoch jump.
      await vi.advanceTimersByTimeAsync(2_000);
      const epochBeforeOnlineWake = controller.getSuspendWakeEpoch();
      env.dispatchOffline();
      vi.setSystemTime(Date.now() + 30_000);
      env.dispatchOnline();
      expect(controller.getSuspendWakeEpoch()).toBe(epochBeforeOnlineWake + 1);
      expect(controller.checkSuspendWake()).toBe(epochBeforeOnlineWake + 1);

      // 4d. While hidden, a genuine long OS sleep (>= 120s) advances `suspendWakeEpoch` via
      // `checkSuspendWake()` without forcing a hidden reconnect, whereas a 60s hidden throttle does not.
      await vi.advanceTimersByTimeAsync(2_000);
      env.setVisibility('hidden');
      const epochBeforeHiddenThrottle = controller.getSuspendWakeEpoch();
      const replaceCountBeforeHiddenSleep = fakeAnSocket.replaceRelayConnection.mock.calls.length;
      vi.setSystemTime(Date.now() + 60_000);
      expect(controller.checkSuspendWake()).toBe(epochBeforeHiddenThrottle);
      vi.setSystemTime(Date.now() + 130_000);
      expect(controller.checkSuspendWake()).toBe(epochBeforeHiddenThrottle + 1);
      expect(fakeAnSocket.replaceRelayConnection).toHaveBeenCalledTimes(replaceCountBeforeHiddenSleep);
      env.setVisibility('visible');
      await vi.advanceTimersByTimeAsync(2_000);

      // 4e. Apply the hidden-gap threshold (120s) consistently when `visibilitychange` fires before
      // any watchdog tick: a 30s hidden gap (indistinguishable from Chrome's 60s background throttle)
      // does not advance `suspendWakeEpoch`, whereas a 130s hidden sleep does.
      env.setVisibility('hidden');
      const epochBeforeDirectVisThrottle = controller.getSuspendWakeEpoch();
      vi.setSystemTime(Date.now() + 30_000);
      env.setVisibility('visible');
      expect(controller.getSuspendWakeEpoch()).toBe(epochBeforeDirectVisThrottle);
      await vi.advanceTimersByTimeAsync(2_000);

      env.setVisibility('hidden');
      const epochBeforeDirectVisSleep = controller.getSuspendWakeEpoch();
      vi.setSystemTime(Date.now() + 130_000);
      env.setVisibility('visible');
      expect(controller.getSuspendWakeEpoch()).toBe(epochBeforeDirectVisSleep + 1);
      await vi.advanceTimersByTimeAsync(2_000);

      // 5. Explicit `freeze` while hidden advances suspendWakeEpoch, and offline->online reconnect
      // discards `wasFrozen` so later foreground return (>2s after reconnect) does not double-replace.
      await vi.advanceTimersByTimeAsync(2_000);
      const epochBeforeFreeze = controller.getSuspendWakeEpoch();
      env.setVisibility('hidden');
      env.dispatchFreeze();
      expect(controller.getSuspendWakeEpoch()).toBe(epochBeforeFreeze + 1);
      env.dispatchOffline();
      env.dispatchOnline();
      expect(fakeAnSocket.replaceRelayConnection).toHaveBeenCalledTimes(7);
      await vi.advanceTimersByTimeAsync(2_000);
      env.setVisibility('visible');
      expect(fakeAnSocket.replaceRelayConnection).toHaveBeenCalledTimes(7);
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
    const internal = controller as unknown as {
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
    (controller as unknown as { statusOnlineEpoch: number; lastDirectorySnapshot: unknown }).statusOnlineEpoch += 1;
    (controller as unknown as { lastDirectorySnapshot: unknown }).lastDirectorySnapshot = null;
    resolveStaleDir({
      devices: [{ deviceId: 'dl-1', name: 'Stale', online: true, remoteControlEnabled: true }],
    });
    await staleDirPromise;
    expect(controller.getLatestDirectorySnapshot()).toBeNull();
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
    const internal = controller as unknown as {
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
});
