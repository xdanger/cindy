import { describe, expect, it } from 'vitest';
import type { RunnerDevice } from '../types';
import { groupRunnersByOnline } from './StatusView';
import {
  formatLastSeenKey,
  latencyQuality,
  platformLabelKey,
  runnerRelayKind,
  runnerRouteClassName,
  runnerRouteKind,
  runnerRouteLabelKey,
  runnerStateKind,
} from './deviceVisuals';

function makeRunner(overrides: Partial<RunnerDevice> & { deviceId: string }): RunnerDevice {
  return {
    name: 'siena',
    online: true,
    remoteControlEnabled: true,
    busy: false,
    platform: 'darwin',
    appVersion: '0.1.151',
    lastSeenAt: 10_000,
    transport: 'agent-net',
    path: 'direct',
    rttMs: 8,
    linked: true,
    isSelf: false,
    ...overrides,
  };
}

describe('StatusView device card helpers', () => {
  it('groups runners into online and offline buckets while preserving input order', () => {
    const runners: RunnerDevice[] = [
      makeRunner({ deviceId: 'a', name: 'siena', online: true }),
      makeRunner({ deviceId: 'b', name: 'web-old', online: false }),
      makeRunner({ deviceId: 'c', name: 'evora', online: true, remoteControlEnabled: false }),
      makeRunner({ deviceId: 'd', name: 'cloud', online: false }),
    ];

    const grouped = groupRunnersByOnline(runners);
    expect(grouped.online.map((r) => r.deviceId)).toEqual(['a', 'c']);
    expect(grouped.offline.map((r) => r.deviceId)).toEqual(['b', 'd']);

    // Pinning an actively edited card keeps it in its starting group even if online status flips
    const pinned = groupRunnersByOnline(runners, { deviceId: 'b', group: 'online' });
    expect(pinned.online.map((r) => r.deviceId)).toEqual(['a', 'b', 'c']);
    expect(pinned.offline.map((r) => r.deviceId)).toEqual(['d']);
  });

  it('classifies latency quality bands accurately', () => {
    expect(latencyQuality(8, false)).toBe('off');
    expect(latencyQuality(null, true)).toBe('good');
    expect(latencyQuality(79, true)).toBe('good');
    expect(latencyQuality(80, true)).toBe('fair');
    expect(latencyQuality(249, true)).toBe('fair');
    expect(latencyQuality(250, true)).toBe('poor');
  });

  it('formats offline last-seen intervals cleanly across units', () => {
    const now = 1_700_000_000_000;
    expect(formatLastSeenKey(0, now)).toBeNull();
    expect(formatLastSeenKey(-1, now)).toBeNull();
    expect(formatLastSeenKey(now - 20_000, now)).toEqual({ key: 'status.devices.lastSeenJustNow' });
    expect(formatLastSeenKey(now - 5 * 60_000, now)).toEqual({ key: 'status.devices.lastSeenMinutes', n: 5 });
    expect(formatLastSeenKey(now - 3 * 3_600_000, now)).toEqual({ key: 'status.devices.lastSeenHours', n: 3 });
    expect(formatLastSeenKey(now - 4 * 86_400_000, now)).toEqual({ key: 'status.devices.lastSeenDays', n: 4 });
    expect(formatLastSeenKey(new Date(now - 2 * 3_600_000).toISOString(), now)).toEqual({
      key: 'status.devices.lastSeenHours',
      n: 2,
    });
  });

  // Test value:
  // - Production entry & observable result: `runnerStateKind` / `runnerRouteKind` pick the state and route
  //   shown on both the Status device card and the thread header device card.
  // - Rule basis: `apps/nara/AGENTS.md` (status shown visually, one consistent vocabulary across surfaces).
  // - Coverage gap: the precedence (offline > remote off > busy > connected) and the "path only counts
  //   while online" rule were inline in `StatusView` and untested.
  // - Minimal failing input: an offline Agent-Net device that still carries `path: 'direct'`.
  // - Tier: unit
  it('derives one state and route per device with the documented precedence', () => {
    expect(runnerStateKind(makeRunner({ deviceId: 'a', online: false, busy: true }))).toBe('offline');
    expect(
      runnerStateKind(makeRunner({ deviceId: 'a', remoteControlEnabled: false, busy: true })),
    ).toBe('remote-off');
    expect(runnerStateKind(makeRunner({ deviceId: 'a', busy: true }))).toBe('busy');
    expect(runnerStateKind(makeRunner({ deviceId: 'a' }))).toBe('connected');
    expect(runnerStateKind(makeRunner({ deviceId: 'a', linked: false }))).toBe('ready');

    expect(runnerRouteKind(makeRunner({ deviceId: 'a' }))).toBe('direct');
    expect(runnerRouteKind(makeRunner({ deviceId: 'a', path: 'relay' }))).toBe('relay');
    expect(runnerRouteKind(makeRunner({ deviceId: 'a', path: null }))).toBe('e2ee');
    expect(runnerRouteKind(makeRunner({ deviceId: 'a', online: false }))).toBe('e2ee');
    expect(runnerRouteKind(makeRunner({ deviceId: 'a', transport: 'device-link' }))).toBe('link');
  });

  it('splits an online relay route into TURN and WS and falls back to plain relay when the leg is unknown', () => {
    const turn = makeRunner({ deviceId: 'a', path: 'relay', relayVia: 'webrtc' });
    const ws = makeRunner({ deviceId: 'a', path: 'relay', relayVia: 'websocket' });
    const unknown = makeRunner({ deviceId: 'a', path: 'relay' });
    const cleared = makeRunner({ deviceId: 'a', path: 'relay', relayVia: null });
    const direct = makeRunner({ deviceId: 'a', path: 'direct', relayVia: 'webrtc' });
    const offline = makeRunner({ deviceId: 'a', path: 'relay', relayVia: 'webrtc', online: false });
    const link = makeRunner({ deviceId: 'a', transport: 'device-link', path: 'relay', relayVia: 'websocket' });

    expect(runnerRelayKind(turn)).toBe('turn');
    expect(runnerRouteLabelKey(turn)).toBe('status.devices.routeRelayTurn');
    expect(runnerRouteClassName(turn)).toBe('nara-device-route is-relay-turn');

    expect(runnerRelayKind(ws)).toBe('ws');
    expect(runnerRouteLabelKey(ws)).toBe('status.devices.routeRelayWs');
    expect(runnerRouteClassName(ws)).toBe('nara-device-route is-relay-ws');

    for (const plain of [unknown, cleared]) {
      expect(runnerRelayKind(plain)).toBeNull();
      expect(runnerRouteLabelKey(plain)).toBe('status.devices.routeRelay');
      expect(runnerRouteClassName(plain)).toBe('nara-device-route');
    }

    expect(runnerRelayKind(direct)).toBeNull();
    expect(runnerRouteLabelKey(direct)).toBe('status.devices.routeDirect');
    expect(runnerRouteClassName(direct)).toBe('nara-device-route is-direct');

    expect(runnerRelayKind(offline)).toBeNull();
    expect(runnerRouteLabelKey(offline)).toBe('status.devices.routeE2ee');
    expect(runnerRelayKind(link)).toBeNull();
    expect(runnerRouteLabelKey(link)).toBe('status.devices.routeLink');
  });

  it('labels HarmonyOS devices', () => {
    expect(platformLabelKey('harmonyos')).toBe('status.devices.platformHarmony');
    expect(platformLabelKey('haiku')).toBeNull();
  });
});
