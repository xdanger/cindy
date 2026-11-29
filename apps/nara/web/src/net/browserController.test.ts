import { describe, expect, it } from 'vitest';
import type { PresenceSnapshot } from '@cindy/device-link-protocol';
import type { RunnerDevice } from '../types';
import { overlayPresenceOnDirectory } from './browserController';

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
});
