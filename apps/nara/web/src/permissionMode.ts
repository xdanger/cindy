import {
  isSharedPermissionMode,
  resolvePermissionModeForOptions,
  type SharedPermissionMode,
} from '@cindy/maker-shared/permission-mode';
import type { PickerHarnessId } from './modelPicker';
import { normalizeWorkingDirPrefKey } from './net/localCache';
import type { RunnerMetaResponse, UnifiedThread } from './types';

export type { SharedPermissionMode };

export const DEFAULT_PERMISSION_MODE_STORAGE_PREFIX = 'nara_default_permission_mode_v1:';

/** Settings-level default permission modes aligned with Desktop's built-in permission levels. */
export type DefaultPermissionMode =
  | 'ask'
  | 'acceptEdits'
  | 'auto'
  | 'bypassPermissions';

export type PermissionDisplayMode = DefaultPermissionMode | 'plan';

export const DEFAULT_PERMISSION_MODE: DefaultPermissionMode = 'auto';

export const SETTINGS_PERMISSION_MODES: readonly DefaultPermissionMode[] = [
  'ask',
  'acceptEdits',
  'auto',
  'bypassPermissions',
];

const SETTINGS_MODE_SET = new Set<string>(SETTINGS_PERMISSION_MODES);

export const DEFAULT_BUILTIN_PERMISSION_MODES: Readonly<
  Record<'claude-code' | 'codex' | 'pi', readonly SharedPermissionMode[]>
> = {
  'claude-code': ['ask', 'acceptEdits', 'auto', 'bypassPermissions'],
  codex: ['ask', 'auto', 'bypassPermissions'],
  pi: ['ask', 'auto', 'bypassPermissions'],
};

export const DEFAULT_ACP_PERMISSION_MODES: readonly SharedPermissionMode[] = [
  'ask',
  'bypassPermissions',
];

export function defaultPermissionModeStorageKey(accountScope: string | null | undefined): string | null {
  const trimmed = typeof accountScope === 'string' ? accountScope.trim() : '';
  return trimmed ? `${DEFAULT_PERMISSION_MODE_STORAGE_PREFIX}${trimmed}` : null;
}

export function normalizeDefaultPermissionMode(raw: unknown): DefaultPermissionMode {
  if (typeof raw !== 'string') return DEFAULT_PERMISSION_MODE;
  const trimmed = raw.trim();
  if (trimmed === 'default') return 'ask';
  if (SETTINGS_MODE_SET.has(trimmed)) {
    return trimmed as DefaultPermissionMode;
  }
  return DEFAULT_PERMISSION_MODE;
}

export function loadDefaultPermissionMode(
  accountScope: string | null | undefined,
): DefaultPermissionMode {
  const key = defaultPermissionModeStorageKey(accountScope);
  if (!key || typeof localStorage === 'undefined') return DEFAULT_PERMISSION_MODE;
  try {
    return normalizeDefaultPermissionMode(localStorage.getItem(key));
  } catch {
    return DEFAULT_PERMISSION_MODE;
  }
}

export function saveDefaultPermissionMode(
  accountScope: string | null | undefined,
  mode: DefaultPermissionMode,
): void {
  const key = defaultPermissionModeStorageKey(accountScope);
  if (!key || typeof localStorage === 'undefined') return;
  try {
    if (mode === DEFAULT_PERMISSION_MODE) {
      localStorage.removeItem(key);
    } else {
      localStorage.setItem(key, mode);
    }
  } catch {
    // Ignore storage quota / privacy mode errors.
  }
}

/**
 * Show the compact permission menu in composers when:
 * 1. The user changed Personal Settings -> Default permission away from `auto`, OR
 * 2. Fallback: the conversation's effective permission mode is not `auto` (e.g. an
 *    existing/legacy thread running in Default permissions / Plan / Full access, or a
 *    new thread whose selected engine does not support `auto`), so the user can always
 *    see and change it.
 */
export function shouldShowPermissionMenu(
  defaultMode: DefaultPermissionMode,
  effectiveMode?: SharedPermissionMode | null,
): boolean {
  if (defaultMode !== 'auto') return true;
  return effectiveMode !== undefined && effectiveMode !== null && effectiveMode !== 'auto';
}

export function normalizeStoredPermissionMode(raw: unknown): SharedPermissionMode | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return isSharedPermissionMode(trimmed) ? trimmed : null;
}

/** Maps ACP's `default` alias to `ask` for UI icon / copy lookup. */
export function canonicalPermissionDisplayMode(mode: SharedPermissionMode): PermissionDisplayMode {
  return mode === 'default' ? 'ask' : mode;
}

function dedupeSupportedModes(raw: readonly unknown[] | null | undefined): SharedPermissionMode[] {
  if (!Array.isArray(raw)) return [];
  const out: SharedPermissionMode[] = [];
  const seen = new Set<SharedPermissionMode>();
  for (const entry of raw) {
    const id =
      typeof entry === 'string'
        ? entry.trim()
        : entry && typeof entry === 'object' && typeof (entry as { id?: unknown }).id === 'string'
          ? ((entry as { id: string }).id).trim()
          : '';
    if (!isSharedPermissionMode(id) || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

export function getSupportedPermissionModes(opts: {
  harness: PickerHarnessId | null | undefined;
  providerId?: string | null;
  agentDeviceId?: string | null;
  localDeviceId?: string | null;
  itemPermissionModes?: readonly string[] | null;
  runnerMeta?: RunnerMetaResponse | null;
}): SharedPermissionMode[] {
  const harness = opts.harness;
  if (harness === 'acp') {
    const fromItem = dedupeSupportedModes(opts.itemPermissionModes);
    if (fromItem.length > 0) return fromItem;

    const providerId = typeof opts.providerId === 'string' ? opts.providerId.trim() : '';
    const agentDeviceId = typeof opts.agentDeviceId === 'string' ? opts.agentDeviceId.trim() : '';
    const localDeviceId = typeof opts.localDeviceId === 'string' ? opts.localDeviceId.trim() : '';
    const isRemoteAgentDevice = Boolean(agentDeviceId && agentDeviceId !== localDeviceId);

    if (isRemoteAgentDevice) {
      if (!providerId || !opts.runnerMeta || !Array.isArray(opts.runnerMeta.remoteCatalogs)) {
        return [];
      }
      const remote = opts.runnerMeta.remoteCatalogs.find((c) => c.deviceId === agentDeviceId);
      const engine = remote?.pluginEngines?.find((e) => e.providerId === providerId);
      return dedupeSupportedModes(engine?.permissionModes);
    }

    if (providerId && opts.runnerMeta) {
      const localEngine = opts.runnerMeta.pluginEngines?.find((e) => e.providerId === providerId);
      const fromLocal = dedupeSupportedModes(localEngine?.permissionModes);
      if (fromLocal.length > 0) return fromLocal;
    }
    return [...DEFAULT_ACP_PERMISSION_MODES];
  }

  if (harness === 'claude-code' || harness === 'codex' || harness === 'pi') {
    const fromCaps = dedupeSupportedModes(
      opts.runnerMeta?.agentCapabilities?.[harness]?.permissionModes,
    );
    if (fromCaps.length > 0) return fromCaps;
    return [...DEFAULT_BUILTIN_PERMISSION_MODES[harness]];
  }

  return [...DEFAULT_BUILTIN_PERMISSION_MODES['claude-code']];
}

export function resolveEffectivePermissionMode(opts: {
  requested: unknown;
  supportedModes: readonly SharedPermissionMode[];
  fallback?: string | null;
}): SharedPermissionMode {
  return resolvePermissionModeForOptions(
    opts.requested,
    opts.supportedModes,
    opts.fallback ?? undefined,
  );
}

/**
 * Finds the most recent local (non-SSH, non-buddy, non-automation, non-worker) thread
 * in `workingDir` on `executorId` that has a valid stored `permissionMode`.
 */
export function findLastThreadPermissionModeForDir(opts: {
  threads: readonly Pick<
    UnifiedThread,
    | 'executorId'
    | 'workingDir'
    | 'projectDir'
    | 'workspaceKind'
    | 'remoteHostId'
    | 'isBuddyThread'
    | 'isAutomationThread'
    | 'orcaRole'
    | 'source'
    | 'permissionMode'
    | 'createdAt'
    | 'updatedAt'
  >[];
  executorId: string;
  workingDir: string;
}): SharedPermissionMode | null {
  if (!opts.executorId || opts.threads.length === 0) return null;
  const targetDirKey = normalizeWorkingDirPrefKey(opts.workingDir);
  const candidates = opts.threads.filter((th) => {
    if (th.executorId !== opts.executorId) return false;
    if (th.remoteHostId) return false;
    if (th.isBuddyThread || th.isAutomationThread) return false;
    if (th.orcaRole === 'worker') return false;
    if (typeof th.source === 'string' && th.source.trim().toLowerCase() === 'bot') return false;
    if (!normalizeStoredPermissionMode(th.permissionMode)) return false;
    const workKey = normalizeWorkingDirPrefKey(th.workingDir);
    const projKey = normalizeWorkingDirPrefKey(th.projectDir);
    const isDialogueThread =
      th.workspaceKind === 'dialogue' || (workKey === '' && projKey === '');
    if (targetDirKey === '') {
      return isDialogueThread;
    }
    if (isDialogueThread) return false;
    return workKey === targetDirKey || projKey === targetDirKey;
  });
  if (candidates.length === 0) return null;

  candidates.sort((a, b) => {
    const aRecency = Math.max(a.updatedAt || 0, a.createdAt || 0);
    const bRecency = Math.max(b.updatedAt || 0, b.createdAt || 0);
    if (bRecency !== aRecency) return bRecency - aRecency;
    return (b.createdAt || 0) - (a.createdAt || 0);
  });

  for (const th of candidates) {
    const mode = normalizeStoredPermissionMode(th.permissionMode);
    if (mode) return mode;
  }
  return null;
}
