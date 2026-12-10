import { api } from '../../api';
import {
  getSavedModelForDir,
  getSavedPermissionModeForDir,
} from '../../net/localCache';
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
