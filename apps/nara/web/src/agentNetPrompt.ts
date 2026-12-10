import {
  parseSettingsNavigationTarget,
  type SettingsNavigationTarget,
} from '@cindy/maker-shared/settings-navigation';
import type { ControllerStatus, RunnerDevice } from './types';

export const AGENT_NET_SETTINGS_TAB = 'remote-control' as const;
export const AGENT_NET_SETTINGS_SECTION = 'remoteControl.v2' as const;

const DISMISSED_STORAGE_PREFIX = 'nara:agent-net-prompt-dismissed:v1:';
const MAX_DISMISSED_DEVICES = 64;
export type AgentNetPromptMode = 'hidden' | 'enable' | 'update';

const CLOUD_DEVICE_PREFIX = 'cloud-device-';
const DESKTOP_PLATFORMS = new Set(['darwin', 'win32', 'linux', 'desktop']);
const MIN_AGENT_NET_SWITCH_VERSION = [0, 1, 133] as const;
const MIN_SETTINGS_NAVIGATE_VERSION = [0, 1, 137] as const;
const SEMVER_PREFIX_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/;

type StorageReader = Pick<Storage, 'getItem'>;
type StorageReadWriter = Pick<Storage, 'getItem' | 'setItem'>;

function defaultStorage(): Storage | null {
  try {
    return typeof window !== 'undefined' ? window.localStorage : null;
  } catch {
    return null;
  }
}

export function agentNetPromptStorageKey(scope: string): string | null {
  const normalized = scope.trim();
  if (!normalized) return null;
  return `${DISMISSED_STORAGE_PREFIX}${encodeURIComponent(normalized)}`;
}

export function buildAgentNetSettingsTarget(deviceId: string): SettingsNavigationTarget | null {
  return parseSettingsNavigationTarget({
    tab: AGENT_NET_SETTINGS_TAB,
    deviceId,
    section: AGENT_NET_SETTINGS_SECTION,
  });
}

export function isCompleteDirectorySnapshot(snapshot: {
  directoryConfirmed?: boolean;
  directoryComplete?: boolean;
  runnersUnresolved?: boolean;
}): boolean {
  return (
    snapshot.runnersUnresolved !== true &&
    snapshot.directoryConfirmed === true &&
    snapshot.directoryComplete === true
  );
}

function meetsMinVersion(
  appVersion: string | null | undefined,
  minimum: readonly [number, number, number],
): boolean {
  if (!appVersion) return false;
  const match = SEMVER_PREFIX_RE.exec(appVersion.trim());
  if (!match) return false;
  const parsed: readonly [number, number, number] = [
    Number(match[1]),
    Number(match[2]),
    Number(match[3]),
  ];
  for (let i = 0; i < 3; i += 1) {
    if (parsed[i]! > minimum[i]!) return true;
    if (parsed[i]! < minimum[i]!) return false;
  }
  return true;
}

export function supportsAgentNetSwitch(appVersion: string | null | undefined): boolean {
  return meetsMinVersion(appVersion, MIN_AGENT_NET_SWITCH_VERSION);
}

export function supportsRemoteSettingsNavigation(appVersion: string | null | undefined): boolean {
  return meetsMinVersion(appVersion, MIN_SETTINGS_NAVIGATE_VERSION);
}

export function resolveAgentNetPromptMode(
  runner:
    | Pick<RunnerDevice, 'deviceId' | 'online' | 'transport' | 'isSelf' | 'platform' | 'appVersion'>
    | null
    | undefined,
  transportConfirmed: boolean,
): AgentNetPromptMode {
  if (!isLegacyDeviceLinkRunner(runner, transportConfirmed)) return 'hidden';
  return supportsAgentNetSwitch(runner?.appVersion) ? 'enable' : 'update';
}

export function canConfirmLegacyDeviceLink(
  controller: Pick<ControllerStatus, 'status' | 'agentNetActive' | 'issue'> | null | undefined,
  directoryComplete: boolean,
): boolean {
  if (!directoryComplete) return false;
  if (!controller || controller.status !== 'online' || !controller.agentNetActive) return false;
  const issueKind = controller.issue?.kind;
  return issueKind !== 'device-removed' && issueKind !== 'agent-net-revoked';
}

export function isLegacyDeviceLinkRunner(
  runner: Pick<RunnerDevice, 'deviceId' | 'online' | 'transport' | 'isSelf' | 'platform'> | null | undefined,
  transportConfirmed: boolean,
): boolean {
  if (!transportConfirmed || !runner) return false;
  if (!runner.online || runner.isSelf) return false;
  if (runner.transport !== 'device-link') return false;
  if (runner.deviceId.startsWith(CLOUD_DEVICE_PREFIX)) return false;
  if (!DESKTOP_PLATFORMS.has(runner.platform.toLowerCase())) return false;
  return true;
}

export function canOpenAgentNetSettings(
  runner:
    | Pick<
        RunnerDevice,
        'deviceId' | 'online' | 'remoteControlEnabled' | 'transport' | 'isSelf' | 'platform' | 'appVersion'
      >
    | null
    | undefined,
  transportConfirmed: boolean,
): boolean {
  if (!isLegacyDeviceLinkRunner(runner, transportConfirmed) || !runner?.remoteControlEnabled) {
    return false;
  }
  if (!supportsRemoteSettingsNavigation(runner.appVersion)) return false;
  return buildAgentNetSettingsTarget(runner.deviceId) !== null;
}

function parseDismissedIds(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const ids: string[] = [];
    for (const item of parsed) {
      if (typeof item !== 'string' || !item || seen.has(item)) continue;
      seen.add(item);
      ids.push(item);
    }
    return ids.slice(-MAX_DISMISSED_DEVICES);
  } catch {
    return [];
  }
}

export function readDismissedAgentNetPromptDevices(
  scope: string,
  storage: StorageReader | null = defaultStorage(),
): Set<string> {
  const key = agentNetPromptStorageKey(scope);
  if (!key || !storage) return new Set();
  try {
    return new Set(parseDismissedIds(storage.getItem(key)));
  } catch {
    return new Set();
  }
}

export function dismissAgentNetPromptDevice(
  scope: string,
  deviceId: string,
  previous?: ReadonlySet<string>,
  storage: StorageReadWriter | null = defaultStorage(),
): Set<string> {
  const normalizedId = deviceId.trim();
  const ordered: string[] = [];
  const pushUnique = (id: string) => {
    const existingIndex = ordered.indexOf(id);
    if (existingIndex >= 0) ordered.splice(existingIndex, 1);
    if (id) ordered.push(id);
  };
  const key = agentNetPromptStorageKey(scope);
  if (key && storage) {
    try {
      for (const id of parseDismissedIds(storage.getItem(key))) pushUnique(id);
    } catch {
      ordered.length = 0;
    }
  }
  if (previous) {
    for (const id of previous) pushUnique(id);
  }
  if (normalizedId) pushUnique(normalizedId);
  const bounded = ordered.slice(-MAX_DISMISSED_DEVICES);
  if (key && storage && normalizedId) {
    try {
      storage.setItem(key, JSON.stringify(bounded));
    } catch {
      return new Set(bounded);
    }
  }
  return new Set(bounded);
}

export function isAgentNetPromptStorageEvent(
  event: Pick<StorageEvent, 'key'>,
  scope: string,
): boolean {
  const expectedKey = agentNetPromptStorageKey(scope);
  if (!expectedKey) return false;
  return event.key === null || event.key === expectedKey;
}
