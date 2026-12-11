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
const CUSTOM_WORKDIRS_STORAGE_PREFIX = 'nara_custom_workdirs_v1:';
const MAX_CUSTOM_WORKDIRS = 32;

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

const customWorkdirsStore = createScopedStore<
  string[],
  { accountScope: string; executorId: string }
>({
  key: ({ accountScope, executorId }) =>
    accountScope && executorId
      ? `${CUSTOM_WORKDIRS_STORAGE_PREFIX}${accountScope}:${executorId}`
      : null,
  prefix: CUSTOM_WORKDIRS_STORAGE_PREFIX,
  scopeOf: ({ accountScope }) => extractCacheScope(accountScope),
  accountScoped: true,
  defaultValue: [],
  decode: (raw) => {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed)
      ? parsed.filter((entry): entry is string => typeof entry === 'string' && entry.length > 0)
      : [];
  },
  encode: (entries) => (entries.length > 0 ? JSON.stringify(entries) : null),
});

const memoryCustomWorkdirs = new Map<string, string[]>();
const knownListedWorkdirs = new Map<string, Set<string>>();
const removedWorkdirs = new Map<string, Set<string>>();

function addTrackedWorkdir(map: Map<string, Set<string>>, executorId: string, dir: string): void {
  const key = normalizeWorkingDirPrefKey(dir);
  if (!executorId || !key) return;
  let set = map.get(executorId);
  if (!set) {
    set = new Set<string>();
    map.set(executorId, set);
  }
  set.add(key);
}

export function noteKnownListedWorkdirs(executorId: string, rawWorkdirs: readonly unknown[]): void {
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
    addTrackedWorkdir(knownListedWorkdirs, executorId, key);
    if (!missing) removedWorkdirs.get(executorId)?.delete(key);
  }
}

export function markRemovedWorkdir(executorId: string, dir: string): void {
  addTrackedWorkdir(removedWorkdirs, executorId, dir);
}

export function isKnownRemovedOrListedWorkdir(executorId: string, dir: string): boolean {
  const key = normalizeWorkingDirPrefKey(dir);
  if (!executorId || !key) return false;
  return Boolean(
    removedWorkdirs.get(executorId)?.has(key) || knownListedWorkdirs.get(executorId)?.has(key),
  );
}

function readCustomWorkdirKeys(accountScope: string, executorId: string): string[] {
  if (!executorId) return [];
  if (accountScope) return customWorkdirsStore.get({ accountScope, executorId });
  return memoryCustomWorkdirs.get(executorId) ?? [];
}

function writeCustomWorkdirKeys(
  accountScope: string,
  executorId: string,
  keys: readonly string[],
): void {
  if (!executorId) return;
  const bounded = keys.slice(-MAX_CUSTOM_WORKDIRS);
  if (accountScope) {
    customWorkdirsStore.set({ accountScope, executorId }, bounded);
    return;
  }
  if (bounded.length === 0) memoryCustomWorkdirs.delete(executorId);
  else memoryCustomWorkdirs.set(executorId, bounded);
}

export function markCustomWorkdir(accountScope: string, executorId: string, dir: string): void {
  const key = normalizeWorkingDirPrefKey(dir);
  if (!executorId || !key) return;
  const prev = readCustomWorkdirKeys(accountScope, executorId);
  const next = prev.filter((entry) => entry !== key);
  next.push(key);
  writeCustomWorkdirKeys(accountScope, executorId, next);
}

export function unmarkCustomWorkdir(accountScope: string, executorId: string, dir: string): void {
  const key = normalizeWorkingDirPrefKey(dir);
  if (!executorId || !key) return;
  const prev = readCustomWorkdirKeys(accountScope, executorId);
  if (!prev.includes(key)) return;
  writeCustomWorkdirKeys(
    accountScope,
    executorId,
    prev.filter((entry) => entry !== key),
  );
}

export function isCustomWorkdir(accountScope: string, executorId: string, dir: string): boolean {
  const key = normalizeWorkingDirPrefKey(dir);
  if (!executorId || !key) return false;
  return readCustomWorkdirKeys(accountScope, executorId).includes(key);
}

export function reconcileCustomWorkdirsWithLiveList(
  accountScope: string,
  executorId: string,
  rawWorkdirs: readonly unknown[],
): void {
  if (!executorId) return;
  const prev = readCustomWorkdirKeys(accountScope, executorId);
  if (prev.length === 0) return;
  const listedKeys = new Set<string>();
  for (const item of rawWorkdirs) {
    let candidate = '';
    if (typeof item === 'string') {
      candidate = item.trim();
    } else if (item && typeof item === 'object') {
      const obj = item as Record<string, unknown>;
      const rawPath = obj.path ?? obj.workingDir;
      if (typeof rawPath === 'string') candidate = rawPath.trim();
    }
    const key = normalizeWorkingDirPrefKey(candidate);
    if (key) listedKeys.add(key);
  }
  const next = prev.filter((entry) => !listedKeys.has(entry));
  if (next.length !== prev.length) {
    writeCustomWorkdirKeys(accountScope, executorId, next);
  }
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

export function clearSavedWorkingDirIfMatch(executorId: string, removedDir: string): void {
  if (!executorId || !removedDir.trim()) return;
  markRemovedWorkdir(executorId, removedDir);
  const saved = readSavedWorkingDir(executorId);
  if (!saved.trim()) return;
  if (normalizeWorkingDirPrefKey(saved) === normalizeWorkingDirPrefKey(removedDir)) {
    writeSavedWorkingDir(executorId, '');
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
  const dropIfAbsent = !isCustomWorkdir(accountScope, executorId, saved);
  if (!isWorkdirUnavailable(saved, snap.meta.workdirs, dropIfAbsent)) return saved;
  clearSavedWorkingDirIfMatch(executorId, saved);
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
  if (
    accountScope &&
    !refs.isProjectLaunch &&
    !refs.preserveGlobalDraftDuringRestore
  ) {
    const draft = newThreadDraftStore.getDraft(accountScope);
    if (
      draft.executorId === targetExecutorId &&
      normalizeWorkingDirPrefKey(draft.workingDir) === staleKey
    ) {
      newThreadDraftStore.updateDraft(
        accountScope,
        { workingDir: '', permissionMode: null },
        { immediatePersist: true },
      );
    }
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
