import type {
  AgentKind,
  catalogModelIdCandidates,
  unifiedModelEntries,
  unifiedModelKeyId,
} from '@cindy/model-providers';
import { REMOTE_CATALOG_TRUST_TTL_MS } from '../catalogTrust';
import type { ModelIconKind } from '../modelPickerPure';
import { createNullMap } from '../record';
import type { StorageReader, StorageWriter } from '../scopedStorage';
import type { RunnerMetaResponse } from '../types';

export const MODEL_NAME_CACHE_STORAGE_PREFIX = 'nara_model_names_v1::';

export const REMOTE_MODEL_NAME_TRUST_TTL_MS = REMOTE_CATALOG_TRUST_TTL_MS;

export const MAX_CACHED_DEVICES = 16;
export const MAX_REMOTE_CATALOGS_PER_DEVICE = 16;
export const MAX_PROVIDER_MODEL_ENTRIES = 500;
export const MAX_BARE_MODEL_ENTRIES = 300;
export const MAX_SERIALIZED_CACHE_CHARS = 256 * 1024;
export const MAX_DISPLAY_NAME_LENGTH = 120;
export const MAX_PENDING_RUNNER_META_RECORDS = 64;

export const VALID_ICON_KINDS = new Set<ModelIconKind>([
  'anthropic',
  'openai',
  'gemini',
  'antigravity',
  'xai',
  'deepseek',
  'other',
]);

export const BUILTIN_AGENTS: readonly AgentKind[] = ['claude-code', 'codex', 'pi'];

export interface CachedModelDisplay {
  displayName: string;
  iconKind: ModelIconKind;
  expiresAt?: number;
}

export type CompactModelDisplay = [string, ModelIconKind];

export interface StoredRemoteCatalogModels {
  pe?: number;
  ge?: number;
  pm: Record<string, CompactModelDisplay>;
  m: Record<string, CompactModelDisplay>;
  pl?: Record<string, CompactModelDisplay>;
}

export interface StoredDeviceModels {
  pm: Record<string, CompactModelDisplay>;
  m: Record<string, CompactModelDisplay>;
  cm?: Record<string, CompactModelDisplay>;
  rc?: true;
  r?: Record<string, StoredRemoteCatalogModels>;
}

export interface StoredModelNameRecord {
  v: 1;
  scopeGen: number;
  globalGen: number;
  d: Record<string, StoredDeviceModels>;
}

export interface ParsedCacheSnapshot {
  raw: string;
  record: StoredModelNameRecord;
}

export interface MemoryFallbackEntry {
  record: StoredModelNameRecord;
  baseRaw: string | null;
}

export interface ModelNameInvalidationGenerations {
  scopeGen: number;
  globalGen: number;
}

export interface RecordModelNamesOptions {
  storage?: StorageWriter | null;
  expectedGenerations?: ModelNameInvalidationGenerations | null;
  deviceId?: string | null;
  replaceRemoteCatalogs?: boolean;
  fromCacheHydration?: boolean;
  now?: number;
}

export interface ResolveCachedModelDisplayOptions {
  executorId?: string | null;
  storage?: StorageReader | null;
  now?: number;
}

export interface ModelNameCatalog {
  catalogModelIdCandidates: typeof catalogModelIdCandidates;
  unifiedModelEntries: typeof unifiedModelEntries;
  unifiedModelKeyId: typeof unifiedModelKeyId;
}

export interface PendingRunnerMetaRecord {
  accountScope: string;
  meta: RunnerMetaResponse;
  opts: RecordModelNamesOptions;
}

export interface ExtractedModelEntry {
  providerId: string;
  modelId: string;
  displayName: string;
  iconKind: ModelIconKind;
  isPlugin: boolean;
  isCapability?: boolean;
  lowPriority?: boolean;
}

export interface BoundedMapIncomingItem {
  key: string;
  modelId: string;
  displayName: string;
  iconKind: ModelIconKind;
  preserveHumanNameAgainstSlug: boolean;
  skipIfExists?: boolean;
}

export interface MergedLocalEntries {
  pm: Record<string, CompactModelDisplay>;
  m: Record<string, CompactModelDisplay>;
  cm: Record<string, CompactModelDisplay> | undefined;
  changed: boolean;
}

export interface DeviceUpdateResult {
  nextDevice: StoredDeviceModels | undefined;
  changed: boolean;
}

export function createEmptyModelNameRecord(
  scopeGen: number,
  globalGen: number,
): StoredModelNameRecord {
  return {
    v: 1,
    scopeGen,
    globalGen,
    d: createNullMap<StoredDeviceModels>(),
  };
}

export function providerModelKey(providerId: string, modelId: string): string {
  return `${providerId}\n${modelId}`;
}

export function sanitizeDisplayName(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  return trimmed ? trimmed.slice(0, MAX_DISPLAY_NAME_LENGTH) : '';
}

export function sanitizeIconKind(raw: unknown): ModelIconKind {
  return typeof raw === 'string' && VALID_ICON_KINDS.has(raw as ModelIconKind)
    ? (raw as ModelIconKind)
    : 'other';
}

export function sanitizePositiveNumber(raw: unknown): number | undefined {
  return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? raw : undefined;
}
