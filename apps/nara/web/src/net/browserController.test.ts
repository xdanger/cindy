import { describe, expect, it, vi } from 'vitest';
import type { PresenceSnapshot } from '@cindy/device-link-protocol';
import { certificatePayload } from '@cindy/agent-net-protocol';
import { toBase64Url } from '@cindy/agent-net/portable';
import { ed25519 } from '@noble/curves/ed25519';
import type { RunnerDevice } from '../types';
import { BrowserNaraController, overlayPresenceOnDirectory } from './browserController';
import { deriveIdentityFromSeed, signText } from './browserCrypto';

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

  // Basis: Transient directory deadlines and definite pre-write chunk PUT rejections (503 / 429 busy)
  // must retry once in-place without duplicating POST /media reservations; ambiguous POST /media
  // timeouts, ambiguous 520 chunk errors, and permanent 403 errors must fail fast without retrying;
  // upload logs must include HTTP status while omitting user filenames to avoid cross-account leakage.
  // Coverage gap: prior tests did not cover pre-write chunk retry, non-retry of ambiguous writes,
  // or filename redaction in upload error logs.
  // Minimal failing input: directory times out once, putMediaChunk hits 503 then 429 busy, ambiguous 520, createMedia times out, then 403.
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
            status: 503,
            code: 'AGENT_NET_MEDIA_REQUEST_FAILED',
          });
        }
        if (putCalls === 3) {
          throw Object.assign(new Error('AGENT_NET_MEDIA_REQUEST_FAILED'), {
            status: 429,
            code: 'AGENT_NET_MEDIA_REQUEST_FAILED',
          });
        }
        if (putCalls === 5) {
          throw Object.assign(new Error('AGENT_NET_MEDIA_REQUEST_FAILED'), {
            status: 520,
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

    // 1. Directory TimeoutError + pre-write chunk 503 retry in-place with only 1 POST /media allocation
    const uploaded1 = await controller.uploadAttachment('peer-retry', file);
    expect(uploaded1.path).toContain('xdt-oss-attach://m/');
    expect(mockApi.directory).toHaveBeenCalledTimes(2);
    expect(mockApi.createMedia).toHaveBeenCalledTimes(1);
    expect(mockApi.putMediaChunk).toHaveBeenCalledTimes(2);

    // 2. Chunk 429 busy (where PortableAgentNetClient masks code) retries once in-place
    const uploaded2 = await controller.uploadAttachment('peer-retry', file);
    expect(uploaded2.path).toContain('xdt-oss-attach://m/');
    expect(mockApi.createMedia).toHaveBeenCalledTimes(2);
    expect(mockApi.putMediaChunk).toHaveBeenCalledTimes(4);

    // 3. Ambiguous 520 chunk error must NOT replay blindly (may already have committed)
    await expect(controller.uploadAttachment('peer-retry', file)).rejects.toThrow('AGENT_NET_MEDIA_REQUEST_FAILED');
    expect(mockApi.createMedia).toHaveBeenCalledTimes(3);
    expect(mockApi.putMediaChunk).toHaveBeenCalledTimes(5);

    // 4. Ambiguous POST /media timeout must NOT retry (prevents leaking 8 GiB quota)
    mockApi.createMedia.mockRejectedValueOnce(
      Object.assign(new Error('AGENT_NET_REQUEST_TIMEOUT'), { status: 0, code: 'AGENT_NET_REQUEST_TIMEOUT' }),
    );
    await expect(controller.uploadAttachment('peer-retry', file)).rejects.toThrow('AGENT_NET_REQUEST_TIMEOUT');
    expect(mockApi.createMedia).toHaveBeenCalledTimes(4);

    // 5. Permanent 403 fails fast, logs HTTP status, and omits user filename from logs
    mockApi.createMedia.mockRejectedValueOnce(
      Object.assign(new Error('FORBIDDEN'), { status: 403, code: 'FORBIDDEN' }),
    );
    await expect(controller.uploadAttachment('peer-retry', file)).rejects.toThrow('FORBIDDEN');
    expect(mockApi.createMedia).toHaveBeenCalledTimes(5);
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
});
