import { api } from '../../api';
import {
  getSavedModelForDir,
  getSavedPermissionModeForDir,
  normalizeWorkingDirPrefKey,
} from '../../net/localCache';
import type { DeviceConfigSnapshot } from '../../net/deviceConfigStore';
import { newThreadDraftStore } from '../../newThreadDraftStore';
import type {
  AgentOption,
  ModelPickerCatalog,
  ModelSelectionState,
} from '../../modelPicker';
import {
  findLastThreadPermissionModeForDir,
  normalizeStoredPermissionMode,
  type SharedPermissionMode,
} from '../../permissionMode';
import { createScopedStore, extractCacheScope } from '../../scopedStorage';
import type { RunnerDevice, UnifiedThread } from '../../types';
import type { ComposerAttachmentItem } from '../ComposerAttachments';
import type {
  ParkedDraftAttachment,
  PermissionSelectionSource,
  ProjectAttachmentUploadMeta,
} from './types';

const LAST_MODEL_STORAGE_PREFIX = 'nara_last_model_selection_v2:';
const MAX_TRACKED_WORKDIR_TARGETS = 64;
const MAX_TRACKED_WORKDIRS_PER_TARGET = 128;

export const EMPTY_CATALOG: ModelPickerCatalog = {
  primaryItems: [],
  otherItems: [],
  allItems: [],
  hasPrimarySplit: false,
  availableAgents: [],
};

export function reconcileAgentSelection(
  currentAgentKind: string,
  roster: readonly AgentOption[],
): string {
  if (roster.length === 0) return '';
  if (roster.some((a) => a.id === currentAgentKind)) return currentAgentKind;
  return roster[0]!.id;
}

export function modelStorageKey(accountScope: string, executorId: string): string {
  return `${LAST_MODEL_STORAGE_PREFIX}${accountScope}:${executorId}`;
}

const lastModelSelectionStore = createScopedStore<
  ModelSelectionState | null,
  { accountScope: string; executorId: string }
>({
  key: ({ accountScope, executorId }) =>
    accountScope ? modelStorageKey(accountScope, executorId) : null,
  prefix: LAST_MODEL_STORAGE_PREFIX,
  scopeOf: ({ accountScope }) => extractCacheScope(accountScope),
  accountScoped: true,
  onClear: (scope, onlyIfStale) => {
    if (!onlyIfStale) clearWorkdirTracking(scope);
  },
  defaultValue: null,
  decode: (raw) => normalizeSavedModelSelection(JSON.parse(raw) as Partial<ModelSelectionState>),
  encode: (selection) => (selection ? JSON.stringify(selection) : null),
});

const lastExecutorIdStore = createScopedStore<string | null>({
  key: 'nara_last_executor_id',
  defaultValue: null,
  decode: (raw) => raw.trim() || null,
  encode: (value) => value?.trim() || null,
});

const knownListedWorkdirs = new Map<string, Set<string>>();
const removedWorkdirs = new Map<string, Set<string>>();

function workdirTrackingKey(accountScope: string, executorId: string): string {
  return `${accountScope.trim() || 'anonymous'}\0${executorId}`;
}

function touchTrackingSet(
  map: Map<string, Set<string>>,
  mapKey: string,
  createIfMissing: boolean,
): Set<string> | undefined {
  let set = map.get(mapKey);
  if (set) {
    map.delete(mapKey);
    map.set(mapKey, set);
    return set;
  }
  if (!createIfMissing) return undefined;
  set = new Set<string>();
  map.set(mapKey, set);
  while (map.size > MAX_TRACKED_WORKDIR_TARGETS) {
    const oldestKey = map.keys().next().value;
    if (oldestKey === undefined) break;
    map.delete(oldestKey);
  }
  return set;
}

function addTrackedWorkdir(
  map: Map<string, Set<string>>,
  accountScope: string,
  executorId: string,
  dir: string,
): void {
  const key = normalizeWorkingDirPrefKey(dir);
  if (!executorId || !key) return;
  const set = touchTrackingSet(map, workdirTrackingKey(accountScope, executorId), true);
  if (!set) return;
  set.delete(key);
  set.add(key);
  while (set.size > MAX_TRACKED_WORKDIRS_PER_TARGET) {
    const oldestDir = set.values().next().value;
    if (oldestDir === undefined) break;
    set.delete(oldestDir);
  }
}

function hasTrackedWorkdir(
  map: Map<string, Set<string>>,
  accountScope: string,
  executorId: string,
  dirKey: string,
): boolean {
  const set = touchTrackingSet(map, workdirTrackingKey(accountScope, executorId), false);
  if (!set || !set.has(dirKey)) return false;
  set.delete(dirKey);
  set.add(dirKey);
  return true;
}

function deleteTrackedWorkdir(
  map: Map<string, Set<string>>,
  accountScope: string,
  executorId: string,
  dirKey: string,
): void {
  const mapKey = workdirTrackingKey(accountScope, executorId);
  const set = map.get(mapKey);
  if (!set) return;
  set.delete(dirKey);
  if (set.size === 0) map.delete(mapKey);
}

function clearMapForScope(map: Map<string, Set<string>>, accountScope: string): void {
  const trimmed = accountScope.trim();
  const targetCacheScope = extractCacheScope(trimmed);
  for (const mapKey of [...map.keys()]) {
    const sep = mapKey.indexOf('\0');
    const entryScope = sep >= 0 ? mapKey.slice(0, sep) : '';
    if (
      entryScope === trimmed ||
      (targetCacheScope !== null && extractCacheScope(entryScope) === targetCacheScope)
    ) {
      map.delete(mapKey);
    }
  }
}

export function clearWorkdirTracking(accountScope?: string | null): void {
  if (!accountScope || !accountScope.trim()) {
    knownListedWorkdirs.clear();
    removedWorkdirs.clear();
    return;
  }
  clearMapForScope(knownListedWorkdirs, accountScope);
  clearMapForScope(removedWorkdirs, accountScope);
}

export function noteKnownListedWorkdirs(
  accountScope: string,
  executorId: string,
  rawWorkdirs: readonly unknown[],
): void {
  if (!executorId) return;
  for (const item of rawWorkdirs) {
    let candidate = '';
    let missing = false;
    if (typeof item === 'string') {
      candidate = item.trim();
    } else if (item && typeof item === 'object') {
      const obj = item as Record<string, unknown>;
      const rawPath = obj.path ?? obj.workingDir;
      if (typeof rawPath === 'string') candidate = rawPath.trim();
      missing = obj.exists === false || obj.hidden === true;
    }
    const key = normalizeWorkingDirPrefKey(candidate);
    if (!key) continue;
    addTrackedWorkdir(knownListedWorkdirs, accountScope, executorId, key);
    if (!missing) deleteTrackedWorkdir(removedWorkdirs, accountScope, executorId, key);
  }
}

export function markRemovedWorkdir(accountScope: string, executorId: string, dir: string): void {
  addTrackedWorkdir(removedWorkdirs, accountScope, executorId, dir);
}

export function unmarkTrackedWorkdir(accountScope: string, executorId: string, dir: string): void {
  const key = normalizeWorkingDirPrefKey(dir);
  if (!executorId || !key) return;
  deleteTrackedWorkdir(knownListedWorkdirs, accountScope, executorId, key);
  deleteTrackedWorkdir(removedWorkdirs, accountScope, executorId, key);
}

export function isKnownRemovedOrListedWorkdir(
  accountScope: string,
  executorId: string,
  dir: string,
): boolean {
  const key = normalizeWorkingDirPrefKey(dir);
  if (!executorId || !key) return false;
  return (
    hasTrackedWorkdir(removedWorkdirs, accountScope, executorId, key) ||
    hasTrackedWorkdir(knownListedWorkdirs, accountScope, executorId, key)
  );
}

export function writeModelSelectionToStorage(
  accountScope: string,
  executorId: string,
  selection: ModelSelectionState,
): void {
  lastModelSelectionStore.set({ accountScope, executorId }, selection);
}

export function readSavedExecutorId(): string | null {
  return api.getLastScopePrefs()?.lastExecutorId?.trim() || lastExecutorIdStore.get();
}

export function writeSavedExecutorId(executorId: string): void {
  const trimmed = executorId.trim();
  if (!trimmed) return;
  void api.saveScopePrefs({ lastExecutorId: trimmed });
  lastExecutorIdStore.set(trimmed);
}

export function readSavedWorkingDir(executorId: string): string {
  if (!executorId) return '';
  const saved = api.getLastExecutorComposerPrefs(executorId)?.lastWorkingDir;
  return typeof saved === 'string' ? saved : '';
}

export function writeSavedWorkingDir(executorId: string, workingDir: string): void {
  if (!executorId) return;
  void api.saveExecutorComposerPrefs(executorId, { lastWorkingDir: workingDir.trim() });
}

export function clearSavedWorkingDirIfMatch(
  accountScope: string,
  executorId: string,
  removedDir: string,
): void {
  if (!executorId || !removedDir.trim()) return;
  markRemovedWorkdir(accountScope, executorId, removedDir);
  const saved = readSavedWorkingDir(executorId);
  if (!saved.trim()) return;
  if (normalizeWorkingDirPrefKey(saved) === normalizeWorkingDirPrefKey(removedDir)) {
    writeSavedWorkingDir(executorId, '');
  }
}

export function clearPersistedDraftWorkingDirIfMatch(
  accountScope: string,
  executorId: string,
  removedDir: string,
): void {
  const staleKey = normalizeWorkingDirPrefKey(removedDir);
  if (!accountScope || !executorId || !staleKey) return;
  const draft = newThreadDraftStore.getDraft(accountScope);
  if (
    draft.executorId === executorId &&
    normalizeWorkingDirPrefKey(draft.workingDir) === staleKey
  ) {
    newThreadDraftStore.updateDraft(
      accountScope,
      { workingDir: '', permissionMode: null },
      { immediatePersist: true },
    );
  }
}

export function hasAuthoritativeWorkdirsSnapshot(
  snap: DeviceConfigSnapshot | null,
): boolean {
  if (!snap) return false;
  if (snap.hasStaleWorkdirs || snap.workdirsIncomplete) return false;
  if (snap.meta.workdirsLoadError) return false;
  return Array.isArray(snap.meta.workdirs);
}

export function isWorkdirUnavailable(
  dir: string,
  rawWorkdirs: readonly unknown[],
  dropIfAbsent: boolean,
): boolean {
  const targetKey = normalizeWorkingDirPrefKey(dir);
  if (!targetKey) return false;
  let sawVisible = false;
  let sawMissing = false;
  for (const item of rawWorkdirs) {
    let candidate = '';
    let missing = false;
    if (typeof item === 'string') {
      candidate = item.trim();
    } else if (item && typeof item === 'object') {
      const obj = item as Record<string, unknown>;
      const rawPath = obj.path ?? obj.workingDir;
      if (typeof rawPath === 'string') candidate = rawPath.trim();
      missing = obj.exists === false || obj.hidden === true;
    }
    if (!candidate || normalizeWorkingDirPrefKey(candidate) !== targetKey) continue;
    if (missing) sawMissing = true;
    else sawVisible = true;
  }
  if (sawVisible) return false;
  if (sawMissing) return true;
  return dropIfAbsent;
}

export function readRestorableWorkingDir(accountScope: string, executorId: string): string {
  const saved = readSavedWorkingDir(executorId);
  if (!saved.trim()) return saved;
  const snap = api.getDeviceConfigSnapshot(executorId);
  if (!hasAuthoritativeWorkdirsSnapshot(snap) || !snap) return saved;
  const dropIfAbsent = isKnownRemovedOrListedWorkdir(accountScope, executorId, saved);
  if (!isWorkdirUnavailable(saved, snap.meta.workdirs, dropIfAbsent)) return saved;
  clearSavedWorkingDirIfMatch(accountScope, executorId, saved);
  return '';
}

export function clearStaleDraftWorkingDir(
  refs: {
    suppressDraftSync: boolean;
    isProjectLaunch: boolean;
    preserveGlobalDraftDuringRestore: boolean;
    draftExecutorId: string;
    draftWorkingDir: string | null;
    draftPermissionMode: SharedPermissionMode | null;
  },
  accountScope: string,
  targetExecutorId: string,
  staleDir: string,
): void {
  const staleKey = normalizeWorkingDirPrefKey(staleDir);
  if (!staleKey) return;
  const draftOnTarget = (refs.draftExecutorId || targetExecutorId) === targetExecutorId;
  if (
    draftOnTarget &&
    refs.draftWorkingDir !== null &&
    normalizeWorkingDirPrefKey(refs.draftWorkingDir) === staleKey
  ) {
    refs.draftWorkingDir = '';
    refs.draftPermissionMode = null;
  }
  if (!refs.isProjectLaunch && !refs.preserveGlobalDraftDuringRestore) {
    clearPersistedDraftWorkingDirIfMatch(accountScope, targetExecutorId, staleDir);
  }
}

export function normalizeSavedModelSelection(
  raw: Partial<ModelSelectionState> | null | undefined,
): ModelSelectionState | null {
  if (
    typeof raw?.itemId === 'string' &&
    raw.itemId.trim() &&
    (raw.harness === 'claude-code' ||
      raw.harness === 'codex' ||
      raw.harness === 'pi' ||
      raw.harness === 'acp')
  ) {
    return {
      itemId: raw.itemId,
      harness: raw.harness,
      effort: typeof raw.effort === 'string' ? raw.effort : '',
      speed: raw.speed === true || raw.speed === 'ultrafast' ? raw.speed : false,
    };
  }
  return null;
}

export function readSavedDirModelSelection(
  executorId: string,
  workingDir: string,
): ModelSelectionState | null {
  if (!executorId) return null;
  return normalizeSavedModelSelection(
    getSavedModelForDir(api.getLastExecutorComposerPrefs(executorId), workingDir),
  );
}

export function readSavedDirPermissionMode(
  executorId: string,
  workingDir: string,
): SharedPermissionMode | null {
  if (!executorId) return null;
  return normalizeStoredPermissionMode(
    getSavedPermissionModeForDir(api.getLastExecutorComposerPrefs(executorId), workingDir),
  );
}

export function writeSavedPermissionMode(
  executorId: string,
  workingDir: string,
  mode: SharedPermissionMode,
): void {
  if (!executorId) return;
  void api.saveExecutorComposerPrefs(executorId, {
    lastPermissionMode: mode,
    lastPermissionModeForDir: {
      workingDir: workingDir.trim(),
      permissionMode: mode,
    },
  });
}

export function readSavedExecutorFallbackModelSelection(
  accountScope: string,
  executorId: string,
): ModelSelectionState | null {
  if (!executorId) return null;
  const fromDb = normalizeSavedModelSelection(
    api.getLastExecutorComposerPrefs(executorId)?.lastModel,
  );
  if (fromDb) return fromDb;
  if (!accountScope) return null;
  return lastModelSelectionStore.get({ accountScope, executorId });
}

export function writeSavedModelSelection(
  accountScope: string,
  executorId: string,
  workingDir: string,
  selection: ModelSelectionState,
): void {
  if (!executorId) return;
  void api.saveExecutorComposerPrefs(executorId, {
    lastModel: selection,
    lastModelForDir: {
      workingDir: workingDir.trim(),
      model: selection,
    },
  });
  writeModelSelectionToStorage(accountScope, executorId, selection);
}

export function resolveInitialExecutorId(
  onlineRunners: readonly RunnerDevice[],
  preferredExecutorId: string | null | undefined,
  preferredWorkingDir: string | null | undefined,
): string {
  if (preferredWorkingDir != null && preferredExecutorId) {
    return onlineRunners.some((r) => r.deviceId === preferredExecutorId)
      ? preferredExecutorId
      : '';
  }
  if (preferredExecutorId && onlineRunners.some((r) => r.deviceId === preferredExecutorId)) {
    return preferredExecutorId;
  }
  const saved = readSavedExecutorId();
  if (saved && onlineRunners.some((r) => r.deviceId === saved)) return saved;
  return onlineRunners[0]?.deviceId ?? '';
}

export function resolveDirPermissionPreference(
  threads: readonly UnifiedThread[],
  executorId: string,
  workingDir: string,
): { mode: SharedPermissionMode | null; source: PermissionSelectionSource } {
  const dirSavedPerm = readSavedDirPermissionMode(executorId, workingDir);
  if (dirSavedPerm) {
    return { mode: dirSavedPerm, source: 'dir-saved' };
  }
  const threadPerm = findLastThreadPermissionModeForDir({
    threads,
    executorId,
    workingDir,
  });
  return { mode: threadPerm, source: threadPerm ? 'dir-thread' : null };
}

export function buildProjectLaunchKey(
  accountScope: string,
  executorId: string | null | undefined,
  workingDir: string,
): string {
  return `${accountScope || 'anonymous'}::project::${executorId ?? ''}::${workingDir}`;
}

export function collectAttachmentsForParking(
  items: readonly ComposerAttachmentItem[],
  uploadMetaMap: ReadonlyMap<string, ProjectAttachmentUploadMeta>,
  fallbackDeviceId: string,
): { readyAttachments: ParkedDraftAttachment[]; pendingFiles: File[] } {
  const readyAttachments = items
    .filter((item): item is ComposerAttachmentItem & { uploaded: NonNullable<ComposerAttachmentItem['uploaded']> } =>
      Boolean(item.uploaded),
    )
    .map((item) => {
      const meta = uploadMetaMap.get(item.uploaded.path);
      return {
        file: item.file,
        uploaded: item.uploaded,
        uploadedAt: meta?.uploadedAt,
        uploadedTargetDeviceId: meta?.uploadedTargetDeviceId || item.targetDeviceId || fallbackDeviceId,
      };
    });
  const pendingFiles = items
    .filter((item): item is ComposerAttachmentItem & { file: File } => !item.uploaded && Boolean(item.file))
    .map((item) => item.file);
  return { readyAttachments, pendingFiles };
}
