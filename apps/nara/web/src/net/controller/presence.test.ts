import { describe, expect, it } from 'vitest';
import type { RunnerDevice } from '../../types';
import type { PresenceSnapshot } from '../runtimeContract';
import {
  getPassiveRouteSnapshot,
  overlayPresenceOnDirectory,
  reconcileDevicesWithLivePresence,
  relayViaOfPeerSnapshot,
} from './presence';
import type { ControllerContext } from './types';

type PeerSnapshot = {
  path: 'direct' | 'relay';
  rttMs: number | null;
  directRttMs?: number | null;
  peerRelayVia?: 'udp' | 'websocket' | 'webrtc' | null;
  usesSharedRelay?: boolean;
};

function makeRunner(overrides: Partial<RunnerDevice> = {}): RunnerDevice {
  return {
    deviceId: 'siena',
    name: 'Siena',
    online: true,
    remoteControlEnabled: true,
    busy: false,
    platform: 'darwin',
    appVersion: '0.19.4',
    lastSeenAt: 10_000,
    transport: 'agent-net',
    path: 'relay',
    rttMs: 40,
    linked: false,
    isSelf: false,
    ...overrides,
  };
}

function makeContext(peer: PeerSnapshot | null): ControllerContext {
  return {
    agentNetSocket: { peerSnapshot: () => peer, supports: () => true },
    routedClient: null,
    sessionLinks: null,
    presenceById: new Map(),
    linkedDevices: new Map(),
    isPeerAgentNetFallbackAuthenticated: () => false,
  } as unknown as ControllerContext;
}

describe('relay leg on the device route', () => {
  it('reads TURN and shared WS relay from the live peer snapshot and refuses to guess otherwise', () => {
    expect(relayViaOfPeerSnapshot({ path: 'relay', peerRelayVia: 'webrtc', usesSharedRelay: false })).toBe('webrtc');
    expect(relayViaOfPeerSnapshot({ path: 'relay', peerRelayVia: 'webrtc' })).toBe('webrtc');
    expect(relayViaOfPeerSnapshot({ path: 'relay', peerRelayVia: 'websocket', usesSharedRelay: true })).toBe('websocket');
    expect(relayViaOfPeerSnapshot({ path: 'relay', peerRelayVia: 'udp', usesSharedRelay: true })).toBe('websocket');
    expect(relayViaOfPeerSnapshot({ path: 'relay', peerRelayVia: 'webrtc', usesSharedRelay: true })).toBeNull();
    expect(relayViaOfPeerSnapshot({ path: 'relay', peerRelayVia: null, usesSharedRelay: true })).toBeNull();
    expect(relayViaOfPeerSnapshot({ path: 'relay' })).toBeNull();
    expect(relayViaOfPeerSnapshot({ path: 'direct', peerRelayVia: 'webrtc' })).toBeNull();
  });

  it('carries the relay leg through the passive route snapshot', () => {
    const turn = makeContext({ path: 'relay', rttMs: 31, peerRelayVia: 'webrtc', usesSharedRelay: false });
    expect(getPassiveRouteSnapshot(turn, 'siena', 'agent-net')).toEqual({ path: 'relay', relayVia: 'webrtc', rttMs: 31 });

    const direct = makeContext({ path: 'direct', rttMs: 9, directRttMs: 7, peerRelayVia: 'websocket' });
    expect(getPassiveRouteSnapshot(direct, 'siena', 'agent-net')).toEqual({ path: 'direct', relayVia: null, rttMs: 7 });
  });

  it('follows the live relay leg, keeps the last one while the route is unobserved, and drops it off relay', () => {
    const toWs = reconcileDevicesWithLivePresence(
      makeContext({ path: 'relay', rttMs: 60, peerRelayVia: 'websocket', usesSharedRelay: true }),
      [makeRunner({ relayVia: 'webrtc' })],
      0,
    );
    expect(toWs[0]).toMatchObject({ path: 'relay', relayVia: 'websocket', rttMs: 60 });

    const toUnknown = reconcileDevicesWithLivePresence(
      makeContext({ path: 'relay', rttMs: 60, peerRelayVia: null, usesSharedRelay: true }),
      [makeRunner({ relayVia: 'webrtc' })],
      0,
    );
    expect(toUnknown[0]).toMatchObject({ path: 'relay', relayVia: null });

    const toDirect = reconcileDevicesWithLivePresence(
      makeContext({ path: 'direct', rttMs: 8, peerRelayVia: 'webrtc' }),
      [makeRunner({ relayVia: 'webrtc' })],
      0,
    );
    expect(toDirect[0]).toMatchObject({ path: 'direct', relayVia: null });

    const unobserved = makeContext(null);
    const kept = reconcileDevicesWithLivePresence(unobserved, [makeRunner({ relayVia: 'webrtc', rttMs: null })], 0);
    expect(kept[0]).toMatchObject({ path: 'relay', relayVia: 'webrtc' });
  });

  it('overlays the relay leg from presence-driven route snapshots', () => {
    const presence: PresenceSnapshot = {
      deviceId: 'siena',
      deviceName: 'Siena',
      online: true,
      remoteControlEnabled: true,
      busy: false,
      platform: 'darwin',
      appVersion: '0.19.4',
      lastSeenAt: 20_000,
    } as PresenceSnapshot;
    const overlay = (route: { path: 'direct' | 'relay'; relayVia?: 'webrtc' | 'websocket' | null } | null) => {
      const byId = new Map([['siena', makeRunner({ relayVia: 'websocket' })]]);
      overlayPresenceOnDirectory({
        byId,
        freshDirectoryIds: new Set(['siena']),
        presenceById: new Map([['siena', { snap: presence, epoch: 9 }]]),
        listEpoch: 1,
        selfId: 'web-self',
        linkedDevices: new Set(),
        getRouteSnapshot: () => route,
        isAgentNetSupported: () => true,
      });
      return byId.get('siena');
    };

    expect(overlay({ path: 'relay', relayVia: 'webrtc' })).toMatchObject({ path: 'relay', relayVia: 'webrtc' });
    expect(overlay({ path: 'relay' })).toMatchObject({ path: 'relay', relayVia: null });
    expect(overlay({ path: 'direct', relayVia: 'webrtc' })).toMatchObject({ path: 'direct', relayVia: null });
    expect(overlay(null)).toMatchObject({ path: 'relay', relayVia: 'websocket' });
  });
});
