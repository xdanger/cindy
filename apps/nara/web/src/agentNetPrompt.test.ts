import { describe, expect, it } from 'vitest';
import {
  AGENT_NET_SETTINGS_SECTION,
  AGENT_NET_SETTINGS_TAB,
  agentNetPromptStorageKey,
  buildAgentNetSettingsTarget,
  canConfirmLegacyDeviceLink,
  canOpenAgentNetSettings,
  dismissAgentNetPromptDevice,
  isAgentNetPromptStorageEvent,
  isCompleteDirectorySnapshot,
  isLegacyDeviceLinkRunner,
  readDismissedAgentNetPromptDevices,
  resolveAgentNetPromptMode,
  supportsAgentNetSwitch,
  supportsRemoteSettingsNavigation,
} from './agentNetPrompt';
import type { ControllerStatus, RunnerDevice } from './types';

function makeRunner(overrides: Partial<RunnerDevice> = {}): RunnerDevice {
  return {
    deviceId: 'runner-studio',
    name: 'MacBook Pro · Studio',
    online: true,
    remoteControlEnabled: true,
    busy: false,
    platform: 'darwin',
    appVersion: '0.19.4',
    lastSeenAt: 1_700_000_000_000,
    transport: 'device-link',
    path: null,
    rttMs: 68,
    linked: true,
    isSelf: false,
    ...overrides,
  };
}

function makeController(
  overrides: Partial<Pick<ControllerStatus, 'status' | 'agentNetActive' | 'issue'>> = {},
): Pick<ControllerStatus, 'status' | 'agentNetActive' | 'issue'> {
  return {
    status: 'online',
    agentNetActive: true,
    issue: null,
    ...overrides,
  };
}

function makeMemoryStorage(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  return {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => {
      data.set(key, value);
    },
  };
}

describe('agentNetPrompt', () => {
  it('confirms legacy Device Link state only when online with active Agent-Net, complete directory, and no identity removal issue', () => {
    expect(canConfirmLegacyDeviceLink(makeController(), true)).toBe(true);
    expect(canConfirmLegacyDeviceLink(makeController(), false)).toBe(false);
    expect(canConfirmLegacyDeviceLink(null, true)).toBe(false);
    expect(canConfirmLegacyDeviceLink(makeController({ status: 'connecting' }), true)).toBe(false);
    expect(canConfirmLegacyDeviceLink(makeController({ agentNetActive: false }), true)).toBe(false);
    expect(
      canConfirmLegacyDeviceLink(makeController({ issue: { kind: 'device-removed' } }), true),
    ).toBe(false);
    expect(
      canConfirmLegacyDeviceLink(makeController({ issue: { kind: 'agent-net-revoked' } }), true),
    ).toBe(false);
  });

  it('requires explicit directoryConfirmed and directoryComplete flags with resolved runners', () => {
    expect(isCompleteDirectorySnapshot({ directoryConfirmed: true, directoryComplete: true })).toBe(true);
    expect(isCompleteDirectorySnapshot({ directoryConfirmed: true })).toBe(false);
    expect(isCompleteDirectorySnapshot({ directoryComplete: true })).toBe(false);
    expect(isCompleteDirectorySnapshot({})).toBe(false);
    expect(isCompleteDirectorySnapshot({ directoryConfirmed: true, directoryComplete: false })).toBe(false);
    expect(isCompleteDirectorySnapshot({ directoryConfirmed: false, directoryComplete: true })).toBe(false);
    expect(
      isCompleteDirectorySnapshot({
        directoryConfirmed: true,
        directoryComplete: true,
        runnersUnresolved: true,
      }),
    ).toBe(false);
  });

  it('targets only confirmed online non-self desktop runners using legacy device-link', () => {
    expect(isLegacyDeviceLinkRunner(makeRunner(), true)).toBe(true);
    expect(isLegacyDeviceLinkRunner(makeRunner({ platform: 'win32' }), true)).toBe(true);
    expect(isLegacyDeviceLinkRunner(makeRunner({ platform: 'linux' }), true)).toBe(true);
    expect(isLegacyDeviceLinkRunner(makeRunner({ platform: 'desktop' }), true)).toBe(true);
    expect(isLegacyDeviceLinkRunner(makeRunner({ platform: 'Darwin' }), true)).toBe(true);
    expect(isLegacyDeviceLinkRunner(makeRunner({ remoteControlEnabled: false }), true)).toBe(true);

    expect(isLegacyDeviceLinkRunner(makeRunner(), false)).toBe(false);
    expect(isLegacyDeviceLinkRunner(null, true)).toBe(false);
    expect(isLegacyDeviceLinkRunner(makeRunner({ online: false }), true)).toBe(false);
    expect(isLegacyDeviceLinkRunner(makeRunner({ isSelf: true }), true)).toBe(false);
    expect(isLegacyDeviceLinkRunner(makeRunner({ transport: 'agent-net' }), true)).toBe(false);
    expect(isLegacyDeviceLinkRunner(makeRunner({ transport: 'unknown' }), true)).toBe(false);
    expect(
      isLegacyDeviceLinkRunner(makeRunner({ deviceId: 'cloud-device-abc' }), true),
    ).toBe(false);
    expect(isLegacyDeviceLinkRunner(makeRunner({ platform: 'ios' }), true)).toBe(false);
    expect(isLegacyDeviceLinkRunner(makeRunner({ platform: 'android' }), true)).toBe(false);
    expect(isLegacyDeviceLinkRunner(makeRunner({ platform: 'web' }), true)).toBe(false);
    expect(isLegacyDeviceLinkRunner(makeRunner({ platform: 'unknown' }), true)).toBe(false);
    expect(isLegacyDeviceLinkRunner(makeRunner({ platform: '' }), true)).toBe(false);
  });

  it('gates remote settings open on v0.1.137+, remote control enabled, and a valid device target', () => {
    expect(buildAgentNetSettingsTarget('runner-studio')).toEqual({
      tab: AGENT_NET_SETTINGS_TAB,
      deviceId: 'runner-studio',
      section: AGENT_NET_SETTINGS_SECTION,
    });
    expect(buildAgentNetSettingsTarget('bad/device id')).toBeNull();

    expect(supportsAgentNetSwitch('0.1.133')).toBe(true);
    expect(supportsAgentNetSwitch('v0.1.133-beta')).toBe(true);
    expect(supportsAgentNetSwitch('0.1.136')).toBe(true);
    expect(supportsAgentNetSwitch('0.1.132')).toBe(false);
    expect(supportsAgentNetSwitch('0.1.130')).toBe(false);
    expect(supportsAgentNetSwitch('')).toBe(false);

    expect(resolveAgentNetPromptMode(makeRunner({ appVersion: '0.1.137' }), true)).toBe('enable');
    expect(resolveAgentNetPromptMode(makeRunner({ appVersion: '0.1.133' }), true)).toBe('enable');
    expect(resolveAgentNetPromptMode(makeRunner({ appVersion: '0.1.130' }), true)).toBe('update');
    expect(resolveAgentNetPromptMode(makeRunner({ appVersion: '' }), true)).toBe('update');
    expect(resolveAgentNetPromptMode(makeRunner({ transport: 'agent-net' }), true)).toBe('hidden');
    expect(resolveAgentNetPromptMode(makeRunner({ appVersion: '0.1.137' }), false)).toBe('hidden');

    expect(supportsRemoteSettingsNavigation('0.1.137')).toBe(true);
    expect(supportsRemoteSettingsNavigation('v0.1.137-beta')).toBe(true);
    expect(supportsRemoteSettingsNavigation('0.1.151')).toBe(true);
    expect(supportsRemoteSettingsNavigation('0.18.9')).toBe(true);
    expect(supportsRemoteSettingsNavigation('1.0.0')).toBe(true);
    expect(supportsRemoteSettingsNavigation('0.1.136')).toBe(false);
    expect(supportsRemoteSettingsNavigation('0.1.0')).toBe(false);
    expect(supportsRemoteSettingsNavigation('0.0.0')).toBe(false);
    expect(supportsRemoteSettingsNavigation('')).toBe(false);
    expect(supportsRemoteSettingsNavigation('dev')).toBe(false);

    expect(canOpenAgentNetSettings(makeRunner(), true)).toBe(true);
    expect(canOpenAgentNetSettings(makeRunner({ appVersion: '0.1.137' }), true)).toBe(true);
    expect(canOpenAgentNetSettings(makeRunner({ appVersion: '0.1.136' }), true)).toBe(false);
    expect(canOpenAgentNetSettings(makeRunner({ appVersion: '' }), true)).toBe(false);
    expect(canOpenAgentNetSettings(makeRunner({ remoteControlEnabled: false }), true)).toBe(false);
    expect(canOpenAgentNetSettings(makeRunner({ deviceId: 'bad/device' }), true)).toBe(false);
    expect(canOpenAgentNetSettings(makeRunner({ transport: 'agent-net' }), true)).toBe(false);
    expect(canOpenAgentNetSettings(makeRunner(), false)).toBe(false);
  });

  it('persists dismissals per account scope and device id with an upper bound', () => {
    const storage = makeMemoryStorage();
    const afterFirst = dismissAgentNetPromptDevice('global:user-1:', 'runner-a', undefined, storage);
    expect([...afterFirst]).toEqual(['runner-a']);
    expect(readDismissedAgentNetPromptDevices('global:user-1:', storage).has('runner-a')).toBe(true);
    expect(readDismissedAgentNetPromptDevices('global:user-1:', storage).has('runner-b')).toBe(false);
    expect(readDismissedAgentNetPromptDevices('global:user-2:', storage).has('runner-a')).toBe(false);

    let current = afterFirst;
    for (let i = 0; i < 70; i += 1) {
      current = dismissAgentNetPromptDevice('global:user-1:', `runner-${i}`, current, storage);
    }
    const persisted = readDismissedAgentNetPromptDevices('global:user-1:', storage);
    expect(persisted.size).toBe(64);
    expect(persisted.has('runner-a')).toBe(false);
    expect(persisted.has('runner-69')).toBe(true);
  });

  it('survives corrupt or throwing storage and keeps empty scopes in memory only', () => {
    const key = agentNetPromptStorageKey('cn:user-1:')!;
    const corruptStorage = makeMemoryStorage({ [key]: '{not-json' });
    expect(readDismissedAgentNetPromptDevices('cn:user-1:', corruptStorage).size).toBe(0);

    const throwingStorage = {
      getItem: () => {
        throw new Error('denied');
      },
      setItem: () => {
        throw new Error('quota');
      },
    };
    const next = dismissAgentNetPromptDevice('cn:user-1:', 'runner-b', new Set(['runner-a']), throwingStorage);
    expect([...next]).toEqual(['runner-a', 'runner-b']);

    const memory = makeMemoryStorage();
    const unscoped = dismissAgentNetPromptDevice('', 'runner-a', undefined, memory);
    expect([...unscoped]).toEqual(['runner-a']);
    expect(agentNetPromptStorageKey('   ')).toBeNull();
  });

  it('matches cross-tab storage events only for the active account scope or clear()', () => {
    const scope = 'global:user-1:org-1';
    const key = agentNetPromptStorageKey(scope)!;
    expect(isAgentNetPromptStorageEvent({ key }, scope)).toBe(true);
    expect(isAgentNetPromptStorageEvent({ key: null }, scope)).toBe(true);
    expect(isAgentNetPromptStorageEvent({ key: agentNetPromptStorageKey('global:user-2:')! }, scope)).toBe(false);
    expect(isAgentNetPromptStorageEvent({ key }, '')).toBe(false);
  });
});
