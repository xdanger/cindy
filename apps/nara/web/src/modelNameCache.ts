import { isAntigravityEngine } from '@cindy/maker-shared/branding';
import type { AgentKind, CatalogModel, ProviderView, catalogModelIdCandidates, unifiedModelEntries, unifiedModelKeyId } from '@cindy/model-providers';
import { REMOTE_CATALOG_TRUST_TTL_MS } from './catalogTrust';
import {
  PLUGIN_ENGINE_DEFAULT_MODEL,
  inferModelIconKind,
  isGeminiModel,
  isPluginEngineProviderId,
  normalizeAgentDeviceId,
  normalizeAgentKindToHarness,
  normalizePluginEngines,
  parseProviderListPayload,
  pluginEngineModelsOrDefault,
  type ModelIconKind,
  type ResolvedModelSelection,
  type ThreadModelRoute,
} from './modelPickerPure';
import { asRecord, createNullMap, hasOwn, ownGet, ownKeys } from './record';
import {
  asStorageReader,
  createScopedStore,
  extractCacheScope,
  getDefaultLocalStorage,
  isAccountScopeSigningOut,
  readInvalidationGenerations,
  type CacheInvalidationGenerations,
  type StorageClearer,
  type StorageReader,
  type StorageWriter,
} from './scopedStorage';
import type { NaraRemoteRunnerCatalog, RunnerMetaResponse } from './types';

export const MODEL_NAME_CACHE_STORAGE_PREFIX = 'nara_model_names_v1::';
export const REMOTE_MODEL_NAME_TRUST_TTL_MS = REMOTE_CATALOG_TRUST_TTL_MS;
export const MAX_CACHED_DEVICES = 16;
export const MAX_REMOTE_CATALOGS_PER_DEVICE = 16;
export const MAX_MODEL_ENTRIES = 800;
export const MAX_SERIALIZED_CACHE_CHARS = 256 * 1024;

const MAX_DISPLAY_NAME_LENGTH = 120;
const MAX_PENDING_RECORDS = 64;
const BUILTIN_AGENTS: readonly AgentKind[] = ['claude-code', 'codex', 'pi'];
const VALID_ICONS = new Set<ModelIconKind>(['anthropic', 'openai', 'gemini', 'antigravity', 'xai', 'deepseek', 'other']);

export interface CachedModelDisplay {
  displayName: string;
  iconKind: ModelIconKind;
  expiresAt?: number;
}
export type ModelNameInvalidationGenerations = CacheInvalidationGenerations;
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

type CompactEntry = [string, ModelIconKind];
type CompactMap = Record<string, CompactEntry>;
interface RemoteBucket { exp: number; e: CompactMap }
interface DeviceBucket { e: CompactMap; r?: Record<string, RemoteBucket> }
type DevicesMap = Record<string, DeviceBucket>;
interface ExtractedEntry { providerId: string; modelId: string; displayName: string; iconKind: ModelIconKind; isPlugin: boolean; lowPriority?: boolean }

const entryKey = (providerId: string, modelId: string): string => `${providerId}\n${modelId}`;
const isBareSlug = (name: string, modelId: string): boolean => name.toLowerCase() === modelId.toLowerCase();
const cleanName = (raw: unknown): string => (typeof raw === 'string' ? raw.trim().slice(0, MAX_DISPLAY_NAME_LENGTH) : '');
const cleanIcon = (raw: unknown): ModelIconKind => (typeof raw === 'string' && VALID_ICONS.has(raw as ModelIconKind) ? (raw as ModelIconKind) : 'other');
const hasEntries = (map: Record<string, unknown>): boolean => ownKeys(map).length > 0;
const cloneMap = <T>(src: Record<string, T> | null | undefined): Record<string, T> => Object.assign(createNullMap<T>(), src ?? undefined);

function trimMap<T>(map: Record<string, T>, max: number, keep: (key: string) => boolean): void {
  const keys = ownKeys(map);
  for (let i = 0, excess = keys.length - max; i < keys.length && excess > 0; i += 1) {
    if (!keep(keys[i]!)) { delete map[keys[i]!]; excess -= 1; }
  }
}

function sanitizeCompactMap(raw: unknown): CompactMap {
  const out = createNullMap<CompactEntry>();
  let count = 0;
  for (const [key, value] of Object.entries(asRecord(raw) ?? {})) {
    if (count >= MAX_MODEL_ENTRIES) break;
    if (!key || !Array.isArray(value)) continue;
    const name = cleanName(value[0]);
    if (name) { out[key] = [name, cleanIcon(value[1])]; count += 1; }
  }
  return out;
}

function sanitizeDevices(raw: unknown): DevicesMap | null {
  const out = createNullMap<DeviceBucket>();
  let deviceCount = 0;
  for (const [rawId, rawDev] of Object.entries(asRecord(raw) ?? {})) {
    if (deviceCount >= MAX_CACHED_DEVICES) break;
    const id = rawId.trim();
    const dev = asRecord(rawDev);
    if (!id || !dev) continue;
    const e = sanitizeCompactMap(ownGet(dev, 'e'));
    const remotes = createNullMap<RemoteBucket>();
    let remoteCount = 0;
    for (const [rawRid, rawRemote] of Object.entries(asRecord(ownGet(dev, 'r')) ?? {})) {
      if (remoteCount >= MAX_REMOTE_CATALOGS_PER_DEVICE) break;
      const rid = rawRid.trim();
      const remote = asRecord(rawRemote);
      const exp = remote ? ownGet(remote, 'exp') : undefined;
      if (!rid || !remote || typeof exp !== 'number' || !Number.isFinite(exp) || exp <= 0) continue;
      const re = sanitizeCompactMap(ownGet(remote, 'e'));
      if (hasEntries(re)) { remotes[rid] = { exp, e: re }; remoteCount += 1; }
    }
    if (hasEntries(e) || remoteCount > 0) {
      out[id] = remoteCount > 0 ? { e, r: remotes } : { e };
      deviceCount += 1;
    }
  }
  return deviceCount > 0 ? out : null;
}

let modelNameCatalog: ModelNameCatalog | null = null;
const pendingMeta: Array<{ accountScope: string; meta: RunnerMetaResponse; opts: RecordModelNamesOptions }> = [];

export const modelNameCacheStorageKey = (accountScope: string | null | undefined): string | null => {
  const scope = extractCacheScope(accountScope);
  return scope ? `${MODEL_NAME_CACHE_STORAGE_PREFIX}${scope}` : null;
};

const modelNameStore = createScopedStore<DevicesMap | null, string | null | undefined>({
  key: modelNameCacheStorageKey,
  prefix: MODEL_NAME_CACHE_STORAGE_PREFIX,
  keyMatchesScope: (storageKey, scope) => modelNameCacheStorageKey(scope) === storageKey,
  accountScoped: true,
  versioned: true,
  fallbackToMemory: true,
  defaultValue: null,
  decode: sanitizeDevices,
  encode: (devices) => (devices && hasEntries(devices) ? devices : null),
  onClear(scope, onlyIfStale) {
    if (onlyIfStale) return;
    if (scope === null) { pendingMeta.length = 0; return; }
    const target = extractCacheScope(scope);
    for (let i = pendingMeta.length - 1; i >= 0; i -= 1) {
      if (extractCacheScope(pendingMeta[i]!.accountScope) === target) pendingMeta.splice(i, 1);
    }
  },
});

function mergeEntries(base: CompactMap | undefined, entries: readonly ExtractedEntry[]): CompactMap {
  const next = cloneMap(base);
  const seen = new Set<string>();
  const put = (key: string, modelId: string, name: string, icon: ModelIconKind, preserveHuman: boolean, skipIfExists = false) => {
    if (!seen.has(key)) {
      if (seen.size >= MAX_MODEL_ENTRIES) return;
      seen.add(key);
    }
    const prev = ownGet(next, key);
    if (prev && (skipIfExists || (preserveHuman && isBareSlug(name, modelId) && !isBareSlug(prev[0], modelId)))) return;
    next[key] = [name, icon];
  };
  for (const entry of entries) {
    const modelId = entry.modelId.trim();
    const name = cleanName(entry.displayName);
    if (!modelId || !name) continue;
    const providerId = entry.providerId.trim();
    const icon = cleanIcon(entry.iconKind);
    if (providerId) put(entryKey(providerId, modelId), modelId, name, icon, Boolean(entry.lowPriority));
    if (!entry.isPlugin && modelId !== PLUGIN_ENGINE_DEFAULT_MODEL) {
      put(entryKey('', modelId), modelId, name, icon, true, Boolean(entry.lowPriority && !providerId));
    }
  }
  trimMap(next, MAX_MODEL_ENTRIES, (key) => seen.has(key));
  return next;
}

function collectProviderEntries(rawProviders: unknown, catalog: ModelNameCatalog, out: ExtractedEntry[]): void {
  const { providers } = parseProviderListPayload(Array.isArray(rawProviders) ? { providers: rawProviders } : rawProviders);
  const exact = new Set<string>();
  const pushMap = (provider: ProviderView, modelMap: ProviderView['models'] | undefined) => {
    const providerId = provider.id.trim();
    if (!providerId || !modelMap || typeof modelMap !== 'object') return;
    for (const agent of BUILTIN_AGENTS) {
      const stripPrefix = provider.routing?.[agent]?.modelIdRewrite?.stripPrefix;
      const models = modelMap[agent];
      if (!Array.isArray(models)) continue;
      for (const rawModel of models) {
        const model = rawModel as CatalogModel | null | undefined;
        const id = typeof model?.id === 'string' ? model.id.trim() : '';
        const name = cleanName(model?.name);
        if (!id || !name) continue;
        const iconKind = inferModelIconKind(id, name, providerId, model?.group);
        exact.add(entryKey(providerId, id));
        out.push({ providerId, modelId: id, displayName: name, iconKind, isPlugin: false });
        const stripped = stripPrefix && id.startsWith(stripPrefix) ? id.slice(stripPrefix.length).trim() : '';
        for (const alias of [catalog.unifiedModelKeyId(id), stripped]) {
          if (alias && alias !== id && !exact.has(entryKey(providerId, alias))) {
            out.push({ providerId, modelId: alias, displayName: name, iconKind, isPlugin: false, lowPriority: true });
          }
        }
      }
    }
  };
  for (const provider of providers) {
    pushMap(provider, provider.models);
    pushMap(provider, provider.subscriptionDisplayModels);
  }
  if (providers.length === 0) return;
  try {
    for (const entry of catalog.unifiedModelEntries({ providers: [...providers], agents: BUILTIN_AGENTS, scope: 'draft', includeHiddenProviders: true })) {
      const displayName = cleanName(entry.displayName);
      if (!displayName) continue;
      const iconKind = inferModelIconKind(entry.modelId, displayName, entry.providerId, entry.group);
      const ids = new Set([entry.modelId.trim(), ...Object.values(entry.capabilities).map((c) => c?.wireModelId?.trim() ?? '')]);
      for (const modelId of ids) if (modelId) out.push({ providerId: entry.providerId, modelId, displayName, iconKind, isPlugin: false });
    }
  } catch {}
}

function collectPluginEntries(rawEngines: unknown, out: ExtractedEntry[]): void {
  for (const engine of normalizePluginEngines(rawEngines)) {
    const isAg = isAntigravityEngine(engine);
    for (const model of pluginEngineModelsOrDefault(engine)) {
      const modelId = model.id.trim();
      const displayName = cleanName(model.displayName);
      if (!modelId || !displayName) continue;
      const iconKind = isGeminiModel(model) || isAg ? 'gemini' : inferModelIconKind(modelId, displayName, engine.providerId);
      out.push({ providerId: engine.providerId, modelId, displayName, iconKind, isPlugin: true });
    }
  }
}

function buildRemoteBuckets(
  remoteCatalogs: readonly NaraRemoteRunnerCatalog[] | undefined,
  deviceId: string,
  prevRemotes: Record<string, RemoteBucket> | undefined,
  preserveOffline: boolean,
  catalog: ModelNameCatalog,
  now: number,
): Record<string, RemoteBucket> | undefined {
  const out = createNullMap<RemoteBucket>();
  let count = 0;
  for (const remote of remoteCatalogs ?? []) {
    if (count >= MAX_REMOTE_CATALOGS_PER_DEVICE) break;
    const remoteId = typeof remote?.deviceId === 'string' ? remote.deviceId.trim() : '';
    if (!remoteId || remoteId === deviceId || hasOwn.call(out, remoteId)) continue;
    if (remote.offline === true) {
      const prev = preserveOffline ? ownGet(prevRemotes, remoteId) : undefined;
      if (prev && now < prev.exp) { out[remoteId] = prev; count += 1; }
      continue;
    }
    const fetchedAt = remote.fetchedAt ?? remote.providersFetchedAt ?? remote.pluginsFetchedAt;
    const exp = (typeof fetchedAt === 'number' && Number.isFinite(fetchedAt) ? fetchedAt : now) + REMOTE_MODEL_NAME_TRUST_TTL_MS;
    if (now >= exp) continue;
    const entries: ExtractedEntry[] = [];
    if (remote.providers !== undefined) collectProviderEntries(remote.providers, catalog, entries);
    if (Array.isArray(remote.pluginEngines)) collectPluginEntries(remote.pluginEngines, entries);
    const e = mergeEntries(undefined, entries);
    if (hasEntries(e)) { out[remoteId] = { exp, e }; count += 1; }
  }
  return count > 0 ? out : undefined;
}

function commitDevice(
  accountScope: string | null | undefined,
  deviceId: string,
  build: (prev: DeviceBucket | undefined, now: number) => DeviceBucket | undefined,
  opts: Pick<RecordModelNamesOptions, 'storage' | 'expectedGenerations' | 'now'>,
): boolean {
  const id = deviceId.trim();
  const scope = extractCacheScope(accountScope);
  if (!id || !scope || isAccountScopeSigningOut(scope)) return false;
  const storage = opts.storage !== undefined ? opts.storage : getDefaultLocalStorage();
  const now = opts.now ?? Date.now();
  const existing = modelNameStore.get(scope, { storage: asStorageReader(storage), fresh: true });
  const next = cloneMap(existing);
  const updated = build(ownGet(existing, id), now);
  if (updated?.r) {
    const live = createNullMap<RemoteBucket>();
    for (const rid of ownKeys(updated.r)) {
      const bucket = ownGet(updated.r, rid);
      if (bucket && now < bucket.exp) live[rid] = bucket;
    }
    updated.r = hasEntries(live) ? live : undefined;
    if (!updated.r) delete updated.r;
  }
  if (updated && (hasEntries(updated.e) || updated.r)) next[id] = updated;
  else delete next[id];
  trimMap(next, MAX_CACHED_DEVICES, (key) => key === id);
  if (ownKeys(next).length > 1 && JSON.stringify(next).length > MAX_SERIALIZED_CACHE_CHARS) {
    for (const oldId of ownKeys(next)) {
      if (oldId === id) continue;
      delete next[oldId];
      if (JSON.stringify(next).length <= MAX_SERIALIZED_CACHE_CHARS) break;
    }
  }
  return modelNameStore.set(scope, hasEntries(next) ? next : null, { storage, expectedGenerations: opts.expectedGenerations });
}

export function installModelNameCatalog(catalog: ModelNameCatalog): void {
  modelNameCatalog = catalog;
  for (const item of pendingMeta.splice(0)) recordRunnerMetaModelNames(item.accountScope, item.meta, item.opts);
}

export const readModelNameInvalidationGenerations = (accountScope: string | null | undefined, storage: StorageReader | null = getDefaultLocalStorage()): ModelNameInvalidationGenerations =>
  readInvalidationGenerations(extractCacheScope(accountScope), storage);
export const subscribeModelNameCache = (accountScope: string | null | undefined, listener: () => void): (() => void) =>
  modelNameStore.subscribe(accountScope, listener);
export const clearScopedModelNameCache = (accountScope: string | null | undefined, storage: StorageClearer | null = getDefaultLocalStorage(), opts?: { onlyIfStale?: boolean }): void =>
  void modelNameStore.clearScope(accountScope, { storage, onlyIfStale: opts?.onlyIfStale });
export const clearAllScopedModelNameCache = (storage: StorageClearer | null = getDefaultLocalStorage(), opts?: { onlyIfStale?: boolean }): void =>
  void modelNameStore.clearAll({ storage, onlyIfStale: opts?.onlyIfStale });

export function recordRunnerMetaModelNames(
  accountScope: string | null | undefined,
  meta: RunnerMetaResponse | null | undefined,
  optsOrStorage?: RecordModelNamesOptions | StorageWriter | null,
): boolean {
  if (!meta) return false;
  const opts = optsOrStorage && 'setItem' in optsOrStorage ? { storage: optsOrStorage } : (optsOrStorage ?? {});
  const metaDeviceId = typeof meta.deviceId === 'string' ? meta.deviceId.trim() : '';
  const explicitDeviceId = typeof opts.deviceId === 'string' ? opts.deviceId.trim() : '';
  const deviceId = explicitDeviceId || metaDeviceId;
  if (!deviceId || (metaDeviceId && explicitDeviceId && metaDeviceId !== explicitDeviceId)) return false;
  if (!modelNameCatalog) {
    if (!extractCacheScope(accountScope) || isAccountScopeSigningOut(accountScope)) return false;
    const reader = asStorageReader(opts.storage !== undefined ? opts.storage : getDefaultLocalStorage());
    pendingMeta.push({ accountScope: accountScope!, meta, opts: { ...opts, expectedGenerations: opts.expectedGenerations ?? readModelNameInvalidationGenerations(accountScope, reader) } });
    if (pendingMeta.length > MAX_PENDING_RECORDS) pendingMeta.shift();
    return false;
  }
  const catalog = modelNameCatalog;
  const local: ExtractedEntry[] = [];
  for (const snap of Object.values(meta.agentCapabilities ?? {})) {
    if (!Array.isArray(snap?.availableModels)) continue;
    for (const model of snap.availableModels) {
      const modelId = typeof model?.id === 'string' ? model.id.trim() : '';
      const displayName = cleanName(model?.label);
      if (modelId && displayName) local.push({ providerId: '', modelId, displayName, iconKind: inferModelIconKind(modelId, displayName, ''), isPlugin: false, lowPriority: true });
    }
  }
  if (meta.providers !== undefined) collectProviderEntries(meta.providers, catalog, local);
  if (Array.isArray(meta.pluginEngines)) collectPluginEntries(meta.pluginEngines, local);
  const hasRemote = Array.isArray(meta.remoteCatalogs);
  const fromHydration = opts.fromCacheHydration === true;
  const replaceRemotes = opts.replaceRemoteCatalogs ?? (hasRemote && !fromHydration);
  if (local.length === 0 && !replaceRemotes && !(fromHydration && hasRemote)) return false;
  return commitDevice(accountScope, deviceId, (prev, now) => {
    const e = mergeEntries(prev?.e, local);
    const r = replaceRemotes
      ? buildRemoteBuckets(meta.remoteCatalogs, deviceId, prev?.r, true, catalog, now)
      : fromHydration && hasRemote && !prev
        ? buildRemoteBuckets(meta.remoteCatalogs, deviceId, undefined, false, catalog, now)
        : prev?.r;
    return r ? { e, r } : { e };
  }, opts);
}

export function recordResolvedModelDisplay(
  accountScope: string | null | undefined,
  resolved: ResolvedModelSelection | null | undefined,
  opts: { executorId: string; storage?: StorageWriter | null; expectedGenerations?: ModelNameInvalidationGenerations | null; now?: number },
): boolean {
  const executorId = opts.executorId.trim();
  const displayName = resolved ? cleanName(resolved.item.displayName) : '';
  if (!resolved || !executorId || !displayName || normalizeAgentDeviceId(resolved.item.agentDeviceId, executorId)) return false;
  const isPlugin = resolved.item.kind === 'plugin' || isPluginEngineProviderId(resolved.item.providerId);
  const entries = [...new Set([resolved.item.modelId, resolved.harness.wireModelId].filter((id): id is string => Boolean(id?.trim())))]
    .map((modelId) => ({ providerId: resolved.item.providerId, modelId, displayName, iconKind: resolved.item.iconKind, isPlugin }));
  if (entries.length === 0) return false;
  return commitDevice(accountScope, executorId, (prev) => ({ e: mergeEntries(prev?.e, entries), ...(prev?.r ? { r: prev.r } : {}) }), opts);
}

export function resolveCachedModelDisplay(
  accountScope: string | null | undefined,
  route: ThreadModelRoute | null | undefined,
  optsOrStorage?: ResolveCachedModelDisplayOptions | StorageReader | null,
): CachedModelDisplay | null {
  const model = typeof route?.model === 'string' ? route.model.trim() : '';
  const scope = extractCacheScope(accountScope);
  if (!route || !model || !scope) return null;
  const opts = optsOrStorage && 'getItem' in optsOrStorage ? { storage: optsOrStorage } : (optsOrStorage ?? {});
  const devices = modelNameStore.get(scope, opts.storage !== undefined ? { storage: opts.storage } : undefined);
  if (!devices) return null;
  const providerId = typeof route.providerId === 'string' ? route.providerId.trim() : '';
  const isPlugin = isPluginEngineProviderId(providerId) || normalizeAgentKindToHarness(route.agentKind) === 'acp';
  if (!providerId && isPlugin) return null;
  const candidates = isPlugin || !modelNameCatalog ? [model] : modelNameCatalog.catalogModelIdCandidates(model);
  const executorId = typeof opts.executorId === 'string' ? opts.executorId.trim() : '';
  const remoteId = normalizeAgentDeviceId(route.agentDeviceId, executorId || null);
  const now = opts.now ?? Date.now();
  for (const id of executorId ? [executorId] : ownKeys(devices)) {
    const dev = ownGet(devices, id);
    if (!dev) continue;
    const remote = remoteId ? ownGet(dev.r, remoteId) : undefined;
    if (remoteId && (!remote || now >= remote.exp)) continue;
    const map = remote ? remote.e : dev.e;
    for (const candidate of candidates) {
      if (!providerId && candidate === PLUGIN_ENGINE_DEFAULT_MODEL) continue;
      const hit = ownGet(map, entryKey(providerId, candidate));
      if (hit) return remote ? { displayName: hit[0], iconKind: hit[1], expiresAt: remote.exp } : { displayName: hit[0], iconKind: hit[1] };
    }
  }
  return null;
}
