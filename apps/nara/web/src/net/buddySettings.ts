import {
  COMPANION_DELETE_KEEP_PROJECT_PRIMITIVE,
  REMOTE_RESOURCE_PROTOCOL_VERSION,
  resolveRemoteText,
  type RemoteActionDescriptor,
  type RemoteActionInvokeRequest,
  type RemoteActionInvokeResponse,
  type RemoteResource,
  type RemoteResourceBlock,
  type RemoteResourceGetRequest,
  type RemoteResourceManifestRequest,
  type RemoteResourceManifestResponse,
  type RemoteResourceRef,
} from '@cindy/device-link';
import {
  normalizeCompanionModelRoute,
  serializeModelRoutes,
  type CompanionModelRoute,
} from '@cindy/maker-shared/model-route';
import { api } from '../api';
import { isDeviceMissingChannelError, isUnsupportedChannelError } from './channelErrors';

export const TEAMMATES_COLLECTION_ID = 'teammates';
export const BOT_SETTINGS_ACTION_ID = 'management:settings';
export const BOT_SETTINGS_PROTOCOL_VERSION = 1;
export const BOT_MEMORY_TITLE_MAX = 100;
export const BOT_MEMORY_BODY_MAX_BYTES = 8192;
export const BOT_PROJECT_MEMORY_BODY_MAX_BYTES = 52 * 1024;
export const BOT_STRUCTURED_MEMORY_BODY_MAX_CHARS = 40_000;

const MAX_INPUT_BYTES = 56 * 1024;
const MAX_AVATAR_BASE64_CHARS = 80_000;
const AVATAR_SIZE_PX = 128;
const TEXT_PATCH_FIELDS = ['name', 'description', 'identitySource', 'userContextSource'] as const;
const MEMORY_TYPES = ['user', 'feedback', 'project', 'reference'] as const;
const RESOURCE_PRIMITIVES = [
  'status',
  'session-link',
  'markdown',
  'form',
  'action',
  'list',
  'search',
  COMPANION_DELETE_KEEP_PROJECT_PRIMITIVE,
];

export type BuddyPermissionMode = 'ask' | 'auto' | 'trusted';
export type BuddyMemoryType = (typeof MEMORY_TYPES)[number];
export type BuddyLifecycleStatus = 'active' | 'paused' | 'error' | 'archived' | 'deleting';
export type BuddyStatusTone = 'neutral' | 'positive' | 'warning' | 'danger';
export type BuddyLifecycleAction = 'restart' | 'resume' | 'delete';

export interface BuddyMemorySummary {
  filename: string;
  type: BuddyMemoryType;
  title: string;
  preview: string;
  updatedAt: string;
  resourceId?: string;
}

export interface BuddyMemoryDetail {
  filename: string;
  type: BuddyMemoryType;
  title: string;
  body: string;
  updatedAt: string;
  resourceId?: string;
  entryActionId?: string | null;
  removeActionId?: string | null;
}

export interface BuddySettingsProfile {
  id: string;
  name: string;
  description: string;
  identitySource: string;
  userContextSource: string;
  avatar: string;
  avatarColor: string;
  status: BuddyLifecycleStatus | null;
  statusDisplayLabel?: string | null;
  statusTone?: BuddyStatusTone | null;
  currentVersion: number;
  followsDefaultModel: boolean;
  modelRoute: CompanionModelRoute | null;
  modelChain?: CompanionModelRoute[];
  memoryEnabled: boolean;
  projectMode?: boolean;
  permissions: BuddyPermissionMode | null;
}

export interface BuddySettingsCapabilities {
  mode: 'structured' | 'resource' | 'unsupported';
  profileReported?: boolean;
  modelReported?: boolean;
  memoryReported?: boolean;
  permissionsReported?: boolean;
  canEditProfile: boolean;
  canChooseAvatar: boolean;
  canEditAvatarPreset: boolean;
  canEditModel: boolean;
  canEditMemory: boolean;
  canManageMemories: boolean;
  canEditPermissions: boolean;
  canRestart: boolean;
  canResume: boolean;
  canDelete: boolean;
  canKeepLocalProjectOnDelete?: boolean;
  ops: ReadonlySet<string>;
}

export interface BuddySettingsSnapshot {
  profile: BuddySettingsProfile;
  defaultModelRoute: CompanionModelRoute | null;
  capabilities: BuddySettingsCapabilities;
  resourceRevision?: string | null;
  resourceActionIds?: Partial<Record<string, string>>;
}

export interface BuddySettingsTransport {
  remoteResourceManifest(
    deviceId: string,
    request: RemoteResourceManifestRequest,
  ): Promise<RemoteResourceManifestResponse | null>;
  remoteResourceGet(
    deviceId: string,
    request: RemoteResourceGetRequest,
  ): Promise<RemoteResource | null>;
  remoteResourceInvoke(
    deviceId: string,
    request: RemoteActionInvokeRequest,
  ): Promise<RemoteActionInvokeResponse | null>;
}

export class BuddySettingsError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'BuddySettingsError';
    this.code = code;
  }
}

interface StructuredEnvelope<T = unknown> {
  ok: boolean;
  value?: T;
  code?: string;
  message?: string;
}

const textEncoder = new TextEncoder();

function jsonByteLength(value: unknown): number {
  return textEncoder.encode(JSON.stringify(value)).length;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function readString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

function readLifecycleStatus(value: unknown): BuddyLifecycleStatus {
  if (
    value === 'active' ||
    value === 'paused' ||
    value === 'error' ||
    value === 'archived' ||
    value === 'deleting'
  ) {
    return value;
  }
  return 'active';
}

function readMemoryType(value: unknown): BuddyMemoryType {
  return (MEMORY_TYPES as readonly string[]).includes(String(value))
    ? (value as BuddyMemoryType)
    : 'user';
}

function botRef(id: string): RemoteResourceRef {
  return { collectionId: TEAMMATES_COLLECTION_ID, kind: 'bot', id };
}

function minimalClient(locale?: string) {
  return {
    protocolVersion: REMOTE_RESOURCE_PROTOCOL_VERSION,
    primitives: [] as string[],
    ...(locale ? { locale } : {}),
  };
}

function fullClient(locale?: string) {
  return {
    protocolVersion: REMOTE_RESOURCE_PROTOCOL_VERSION,
    primitives: [...RESOURCE_PRIMITIVES],
    ...(locale ? { locale } : {}),
  };
}

function defaultTransport(): BuddySettingsTransport {
  return api;
}

export function parseBuddySettingsError(error: unknown): BuddySettingsError {
  if (error instanceof BuddySettingsError) return error;
  const rawCode = (error as { code?: unknown } | null)?.code;
  const message = error instanceof Error ? error.message : String(error ?? '');
  const tagMatch = message.match(/\[([A-Z][A-Z0-9_]+)\]/g);
  const lastTag = tagMatch?.at(-1)?.slice(1, -1);
  const code =
    typeof rawCode === 'string' && rawCode && rawCode !== 'IPC_ERROR'
      ? rawCode
      : lastTag && lastTag !== 'IPC_ERROR'
        ? lastTag
        : 'INTERNAL';
  const cleaned = message.replace(/^(?:\[[A-Z0-9_]+\]\s*)+/, '').trim() || message;
  return new BuddySettingsError(code, cleaned);
}

function isUnsupportedBuddyChannelError(error: unknown): boolean {
  if (isDeviceMissingChannelError(error)) return true;
  if (!isUnsupportedChannelError(error)) return false;
  const parsed = parseBuddySettingsError(error);
  if (parsed.code === 'UNSUPPORTED_CAPABILITY') return true;
  return /No handler|not supported|unsupported|unknown channel/i.test(parsed.message);
}

export function splitProfilePatch(
  patch: Record<string, unknown>,
): Array<Record<string, unknown>> {
  if (jsonByteLength({ patch }) <= MAX_INPUT_BYTES) return [patch];
  const rest = Object.fromEntries(
    Object.entries(patch).filter(
      ([key]) => !(TEXT_PATCH_FIELDS as readonly string[]).includes(key),
    ),
  );
  return [
    ...(Object.keys(rest).length > 0 ? [rest] : []),
    ...TEXT_PATCH_FIELDS.filter((key) => key in patch).map((key) => ({ [key]: patch[key] })),
  ];
}

function allModelRoutes(
  rawChain: unknown,
  legacy?: Record<string, unknown>,
): CompanionModelRoute[] {
  const routes: CompanionModelRoute[] = [];
  if (Array.isArray(rawChain)) {
    for (const item of rawChain) {
      const normalized = normalizeCompanionModelRoute(item);
      if (normalized) routes.push(normalized);
    }
  }
  if (routes.length === 0 && legacy) {
    const normalized = normalizeCompanionModelRoute(legacy);
    if (normalized) routes.push(normalized);
  }
  return routes;
}

function firstModelRoute(rawChain: unknown, legacy?: Record<string, unknown>): CompanionModelRoute | null {
  return allModelRoutes(rawChain, legacy)[0] ?? null;
}

function parseSerializedModelChain(raw: unknown): CompanionModelRoute[] {
  if (typeof raw !== 'string' || !raw.trim()) return [];
  try {
    return allModelRoutes(JSON.parse(raw));
  } catch {
    return [];
  }
}

function readOptionalPermission(value: unknown): BuddyPermissionMode | null {
  return value === 'ask' || value === 'auto' || value === 'trusted' ? value : null;
}

function readStatusTone(value: unknown): BuddyStatusTone | null {
  return value === 'neutral' || value === 'positive' || value === 'warning' || value === 'danger'
    ? value
    : null;
}

function parseProfileFromStructured(
  rawProfile: unknown,
  fallbackPermissions: BuddyPermissionMode | null,
  fallbackMeta?: { followsDefaultModel?: boolean | null; projectMode?: boolean },
): BuddySettingsProfile {
  const rec = asRecord(rawProfile);
  const id = readString(rec.id);
  if (!id) throw new BuddySettingsError('INTERNAL', 'Invalid buddy profile');
  const caps = asRecord(rec.capabilities);
  const overrideRoutes = allModelRoutes(caps.modelChainOverride);
  const overrideRoute = overrideRoutes[0] ?? null;
  const chainRoutes = allModelRoutes(caps.modelChain, {
    harness: caps.harness,
    model: caps.model,
    providerId: caps.providerId,
    agentDeviceId: caps.agentDeviceId,
    effort: caps.effort,
    fastMode: caps.fastMode,
  });
  const explicitOverride = Array.isArray(caps.modelChainOverride) && overrideRoute !== null;
  const legacyModelOverride =
    caps.modelOverride !== null &&
    caps.modelOverride !== undefined &&
    typeof caps.modelOverride === 'object';
  const legacyExplicit =
    caps.modelChainOverride !== null &&
    caps.modelOverride !== null &&
    (chainRoutes.length > 0 || (typeof caps.model === 'string' && caps.model.trim().length > 0));
  const hasExplicitOverride = explicitOverride || legacyModelOverride;
  const legacyOverride =
    !overrideRoute && caps.modelOverride && typeof caps.modelOverride === 'object'
      ? normalizeCompanionModelRoute({
          harness: caps.harness,
          agentDeviceId: caps.agentDeviceId,
          ...asRecord(caps.modelOverride),
        })
      : null;
  const effectiveChain =
    overrideRoutes.length > 0
      ? overrideRoutes
      : legacyOverride
        ? [legacyOverride, ...chainRoutes.slice(1)]
        : chainRoutes;
  const followsDefaultModel = hasExplicitOverride
    ? false
    : typeof fallbackMeta?.followsDefaultModel === 'boolean'
      ? fallbackMeta.followsDefaultModel
      : !legacyExplicit;
  const projectMode = Boolean(caps.projectMode === true || fallbackMeta?.projectMode);

  return {
    id,
    name: readString(rec.name, 'Buddy'),
    description: readString(rec.description),
    identitySource: readString(rec.identitySource),
    userContextSource: readString(rec.userContextSource),
    avatar: readString(rec.avatar),
    avatarColor: readString(rec.avatarColor),
    status: readLifecycleStatus(rec.status),
    statusDisplayLabel: null,
    statusTone: null,
    currentVersion:
      typeof rec.currentVersion === 'number' && Number.isSafeInteger(rec.currentVersion) && rec.currentVersion >= 1
        ? rec.currentVersion
        : 1,
    followsDefaultModel,
    modelRoute: effectiveChain[0] ?? null,
    modelChain: effectiveChain,
    memoryEnabled: caps.memory !== false,
    projectMode,
    permissions:
      caps.permissions !== undefined
        ? (readOptionalPermission(caps.permissions) ?? fallbackPermissions)
        : fallbackPermissions,
  };
}

function findBlock(resource: RemoteResource | null, id: string): RemoteResourceBlock | null {
  return resource?.blocks?.find((block) => block.id === id) ?? null;
}

function findActionForBlock(
  resource: RemoteResource | null,
  blockId: string,
): { block: RemoteResourceBlock; action: RemoteActionDescriptor; values: Record<string, unknown> } | null {
  const block = findBlock(resource, blockId);
  if (!block) return null;
  const data = asRecord(block.data);
  const actionId = readString(data.actionId);
  if (!actionId) return null;
  const action = resource?.actions?.find((entry) => entry.id === actionId);
  if (!action) return null;
  return { block, action, values: asRecord(data.values) };
}

function collectResourceActionIds(resource: RemoteResource | null): Partial<Record<string, string>> {
  const ids: Partial<Record<string, string>> = {};
  if (!resource?.blocks) return ids;
  for (const block of resource.blocks) {
    const found = findActionForBlock(resource, block.id);
    if (found && !found.action.disabled) {
      ids[block.id] = found.action.id;
    }
  }
  return ids;
}

function extractResourcePermissions(resource: RemoteResource | null): {
  value: BuddyPermissionMode | null;
  editable: boolean;
  reported: boolean;
} {
  const found = findActionForBlock(resource, 'permissions');
  if (!found) return { value: null, editable: false, reported: false };
  const parsed = readOptionalPermission(found.values.permissions);
  if (!parsed) return { value: null, editable: false, reported: false };
  return {
    value: parsed,
    editable: !found.action.disabled,
    reported: true,
  };
}

function resourceDeleteSupportsKeepLocalProject(resource: RemoteResource | null): boolean | null {
  const found = findActionForBlock(resource, 'delete');
  if (!found) return null;
  if (found.action.disabled) return false;
  return Boolean(found.action.fields?.some((field) => field.id === 'keepLocalProject'));
}

function extractToastMessage(
  response: RemoteActionInvokeResponse | null,
  locale: string,
): string | undefined {
  if (!Array.isArray(response?.effects)) return undefined;
  for (const effect of response.effects) {
    if (effect && effect.kind === 'toast' && 'message' in effect) {
      const text = resolveRemoteText(effect.message, locale).trim();
      if (text) return text;
    }
  }
  return undefined;
}

function buildStructuredInput(
  op: string,
  args: Record<string, unknown> | undefined,
): Record<string, unknown> {
  return { v: BOT_SETTINGS_PROTOCOL_VERSION, op, ...(args ? { args } : {}) };
}

export function isBuddyMemoryUpdateWithinLimit(
  snapshot: BuddySettingsSnapshot,
  entry: Pick<BuddyMemoryDetail, 'filename' | 'updatedAt'>,
  title: string,
  body: string,
): boolean {
  const maxBytes = snapshot.profile.projectMode
    ? BOT_PROJECT_MEMORY_BODY_MAX_BYTES
    : BOT_MEMORY_BODY_MAX_BYTES;
  if (textEncoder.encode(body).byteLength > maxBytes) return false;
  if (snapshot.capabilities.mode === 'structured' && snapshot.capabilities.ops.has('memory.update')) {
    if (body.length > BOT_STRUCTURED_MEMORY_BODY_MAX_CHARS) return false;
    const input = buildStructuredInput('memory.update', {
      filename: entry.filename,
      title,
      body,
      expectedUpdatedAt: entry.updatedAt,
    });
    if (jsonByteLength(input) > MAX_INPUT_BYTES) return false;
  }
  return true;
}

async function invokeStructured<T>(
  deviceId: string,
  op: string,
  botId: string | null,
  args: Record<string, unknown> | undefined,
  locale: string | undefined,
  transport: BuddySettingsTransport,
): Promise<T> {
  const input = buildStructuredInput(op, args);
  if (jsonByteLength(input) > MAX_INPUT_BYTES) {
    throw new BuddySettingsError('PAYLOAD_TOO_LARGE', 'Request is too large');
  }
  const response = await transport.remoteResourceInvoke(deviceId, {
    client: minimalClient(locale),
    collectionId: TEAMMATES_COLLECTION_ID,
    actionId: BOT_SETTINGS_ACTION_ID,
    ...(botId ? { resourceRef: botRef(botId) } : {}),
    input,
  });
  const envelope = response?.result as StructuredEnvelope<T> | null | undefined;
  if (!envelope || typeof envelope !== 'object' || typeof envelope.ok !== 'boolean') {
    throw new BuddySettingsError('INTERNAL', 'Invalid buddy settings response');
  }
  if (envelope.ok) return envelope.value as T;
  throw new BuddySettingsError(
    readString(envelope.code, 'INTERNAL'),
    readString(envelope.message, 'Buddy settings operation failed'),
  );
}

async function hostDeclaresStructuredSettings(
  deviceId: string,
  locale: string | undefined,
  transport: BuddySettingsTransport,
): Promise<boolean> {
  const manifest = await transport.remoteResourceManifest(deviceId, {
    client: minimalClient(locale),
  });
  return Boolean(
    manifest?.collections?.some(
      (collection) =>
        collection.id === TEAMMATES_COLLECTION_ID &&
        collection.actions?.some((action) => action.id === BOT_SETTINGS_ACTION_ID),
    ),
  );
}

function buildResourceSnapshot(
  botId: string,
  resource: RemoteResource,
  locale: string,
): BuddySettingsSnapshot {
  const profileBlock = findActionForBlock(resource, 'profile');
  const memoryBlock = findActionForBlock(resource, 'memory');
  const modelsBlock = findActionForBlock(resource, 'models');
  const permissionsInfo = extractResourcePermissions(resource);
  const restartBlock = findActionForBlock(resource, 'restart');
  const resumeBlock = findActionForBlock(resource, 'resume');
  const deleteBlock = findActionForBlock(resource, 'delete');
  const memoriesBlock = findBlock(resource, 'memories');
  const hasMemoriesEntry = Array.isArray(asRecord(memoriesBlock?.data).entries) &&
    (asRecord(memoriesBlock?.data).entries as unknown[]).length > 0;

  const title = resolveRemoteText(resource.display.title, locale) || 'Buddy';
  const statusDisplayLabel = resource.display.status
    ? resolveRemoteText(resource.display.status.label, locale).trim() || null
    : null;
  const statusTone = readStatusTone(resource.display.status?.tone);
  const status: BuddyLifecycleStatus | null = resumeBlock ? 'paused' : null;

  const resourceModelChain = parseSerializedModelChain(modelsBlock?.values.modelChain);
  const profile: BuddySettingsProfile = {
    id: botId,
    name: readString(profileBlock?.values.name, title),
    description: readString(profileBlock?.values.description),
    identitySource: readString(profileBlock?.values.identity),
    userContextSource: readString(memoryBlock?.values.userContext),
    avatar: readString(resource.display.avatar?.value),
    avatarColor: readString(resource.display.avatar?.color),
    status,
    statusDisplayLabel,
    statusTone,
    currentVersion: 1,
    followsDefaultModel:
      typeof modelsBlock?.values.followsDefault === 'boolean'
        ? modelsBlock.values.followsDefault
        : true,
    modelRoute: resourceModelChain[0] ?? null,
    modelChain: resourceModelChain,
    memoryEnabled:
      typeof memoryBlock?.values.memory === 'boolean' ? memoryBlock.values.memory : false,
    projectMode: Boolean(findBlock(resource, 'automations')),
    permissions: permissionsInfo.value,
  };

  const canEditAny = Boolean(
    (profileBlock && !profileBlock.action.disabled) ||
      (memoryBlock && !memoryBlock.action.disabled) ||
      (modelsBlock && !modelsBlock.action.disabled) ||
      permissionsInfo.editable ||
      hasMemoriesEntry ||
      (restartBlock && !restartBlock.action.disabled) ||
      (resumeBlock && !resumeBlock.action.disabled) ||
      (deleteBlock && !deleteBlock.action.disabled),
  );

  return {
    profile,
    defaultModelRoute: modelsBlock && profile.followsDefaultModel ? profile.modelRoute : null,
    resourceRevision: resource.revision ?? null,
    resourceActionIds: collectResourceActionIds(resource),
    capabilities: {
      mode: canEditAny ? 'resource' : 'unsupported',
      profileReported: Boolean(profileBlock),
      modelReported: Boolean(modelsBlock),
      memoryReported: Boolean(memoryBlock),
      permissionsReported: permissionsInfo.reported,
      canEditProfile: Boolean(profileBlock && !profileBlock.action.disabled),
      canChooseAvatar: false,
      canEditAvatarPreset: false,
      canEditModel: Boolean(modelsBlock && !modelsBlock.action.disabled),
      canEditMemory: Boolean(memoryBlock && !memoryBlock.action.disabled),
      canManageMemories: hasMemoriesEntry,
      canEditPermissions: permissionsInfo.editable,
      canRestart: Boolean(restartBlock && !restartBlock.action.disabled),
      canResume: Boolean(resumeBlock && !resumeBlock.action.disabled),
      canDelete: Boolean(deleteBlock && !deleteBlock.action.disabled),
      canKeepLocalProjectOnDelete: resourceDeleteSupportsKeepLocalProject(resource) === true,
      ops: new Set<string>(),
    },
  };
}

export async function loadBuddySettings(
  deviceId: string,
  botId: string,
  locale = 'en',
  transport: BuddySettingsTransport = defaultTransport(),
): Promise<BuddySettingsSnapshot> {
  try {
    const supportsStructured = await hostDeclaresStructuredSettings(deviceId, locale, transport);
    if (supportsStructured) {
      const capsRes = await invokeStructured<{ version: number; ops: string[] }>(
        deviceId,
        'caps',
        null,
        undefined,
        locale,
        transport,
      );
      const ops = new Set(Array.isArray(capsRes?.ops) ? capsRes.ops : []);
      if (ops.has('profile.get')) {
        const [profileRes, defaultModelRes, resource] = await Promise.all([
          invokeStructured<{ profile: unknown }>(
            deviceId,
            'profile.get',
            botId,
            undefined,
            locale,
            transport,
          ),
          ops.has('models.default')
            ? invokeStructured<{ modelChain?: unknown }>(
                deviceId,
                'models.default',
                null,
                undefined,
                locale,
                transport,
              ).catch(() => null)
            : Promise.resolve(null),
          transport
            .remoteResourceGet(deviceId, { ref: botRef(botId), client: fullClient(locale) })
            .catch(() => null),
        ]);
        const resourcePerms = extractResourcePermissions(resource);
        const resourceDeleteSupportsKeepProject = resourceDeleteSupportsKeepLocalProject(resource);
        const resourceModels = findActionForBlock(resource, 'models');
        const resourceFollowsDefault =
          typeof resourceModels?.values.followsDefault === 'boolean'
            ? resourceModels.values.followsDefault
            : null;
        const resourceProjectMode = Boolean(findBlock(resource, 'automations'));
        const profile = parseProfileFromStructured(profileRes?.profile, resourcePerms.value, {
          followsDefaultModel: resourceFollowsDefault,
          projectMode: resourceProjectMode,
        });
        const defaultModelRoute = firstModelRoute(defaultModelRes?.modelChain);
        return {
          profile,
          defaultModelRoute,
          resourceRevision: resource?.revision ?? null,
          resourceActionIds: collectResourceActionIds(resource),
          capabilities: {
            mode: 'structured',
            profileReported: true,
            modelReported: true,
            memoryReported: true,
            permissionsReported: profile.permissions !== null,
            canEditProfile: ops.has('profile.update'),
            canChooseAvatar: ops.has('profile.chooseAvatar'),
            canEditAvatarPreset: ops.has('profile.update'),
            canEditModel: ops.has('profile.update'),
            canEditMemory: ops.has('profile.update'),
            canManageMemories:
              ops.has('memory.list') &&
              ops.has('memory.read') &&
              ops.has('memory.update') &&
              ops.has('memory.delete'),
            canEditPermissions: resourcePerms.editable,
            canRestart: ops.has('lifecycle.run') && profile.status !== 'paused',
            canResume: ops.has('lifecycle.run') && profile.status === 'paused',
            canDelete: ops.has('lifecycle.run'),
            canKeepLocalProjectOnDelete:
              ops.has('lifecycle.run') && resourceDeleteSupportsKeepProject === true,
            ops,
          },
        };
      }
    }
  } catch (error) {
    if (!isUnsupportedBuddyChannelError(error)) {
      throw parseBuddySettingsError(error);
    }
  }

  let resource: RemoteResource | null;
  try {
    resource = await transport.remoteResourceGet(deviceId, {
      ref: botRef(botId),
      client: fullClient(locale),
    });
  } catch (error) {
    if (isUnsupportedBuddyChannelError(error)) {
      throw new BuddySettingsError('UNSUPPORTED_CAPABILITY', 'Update Cindy on this computer');
    }
    throw parseBuddySettingsError(error);
  }
  if (!resource) {
    throw new BuddySettingsError('NOT_FOUND', 'Buddy unavailable');
  }
  return buildResourceSnapshot(botId, resource, locale);
}

async function invokeResourceForm(
  deviceId: string,
  ref: RemoteResourceRef,
  blockId: string,
  input:
    | Record<string, unknown>
    | ((found: { block: RemoteResourceBlock; action: RemoteActionDescriptor; values: Record<string, unknown> } | null) => Record<string, unknown>),
  locale: string,
  transport: BuddySettingsTransport,
  grant?: { actionId?: string | null; expectedRevision?: string | null },
): Promise<RemoteActionInvokeResponse | null> {
  if (grant?.actionId) {
    return transport.remoteResourceInvoke(deviceId, {
      client: fullClient(locale),
      collectionId: TEAMMATES_COLLECTION_ID,
      actionId: grant.actionId,
      resourceRef: ref,
      input: typeof input === 'function' ? input(null) : input,
    });
  }
  const resource = await transport.remoteResourceGet(deviceId, {
    ref,
    client: fullClient(locale),
  });
  if (
    grant?.expectedRevision &&
    resource?.revision &&
    resource.revision !== grant.expectedRevision
  ) {
    throw new BuddySettingsError('CONFLICT', 'Buddy settings changed on another device');
  }
  const found = findActionForBlock(resource, blockId);
  if (!found || found.action.disabled) {
    throw new BuddySettingsError('UNSUPPORTED_CAPABILITY', 'Action unavailable');
  }
  return transport.remoteResourceInvoke(deviceId, {
    client: fullClient(locale),
    collectionId: TEAMMATES_COLLECTION_ID,
    actionId: found.action.id,
    resourceRef: ref,
    input: typeof input === 'function' ? input(found) : input,
  });
}

export interface BuddyProfilePatch {
  name?: string;
  description?: string;
  identitySource?: string;
  avatar?: string;
  avatarColor?: string;
}

function assertStructuredPatchPartsFit(parts: ReadonlyArray<Record<string, unknown>>): void {
  for (const part of parts) {
    const input = { v: BOT_SETTINGS_PROTOCOL_VERSION, op: 'profile.update', args: { patch: part } };
    if (jsonByteLength(input) > MAX_INPUT_BYTES) {
      throw new BuddySettingsError('PAYLOAD_TOO_LARGE', 'Request is too large');
    }
  }
}

export async function saveBuddyProfile(
  deviceId: string,
  botId: string,
  patch: BuddyProfilePatch,
  snapshot: BuddySettingsSnapshot,
  locale = 'en',
  transport: BuddySettingsTransport = defaultTransport(),
): Promise<BuddySettingsSnapshot> {
  if (snapshot.capabilities.mode === 'structured') {
    const body: Record<string, unknown> = {
      ...(patch.name !== undefined ? { name: patch.name } : {}),
      ...(patch.description !== undefined ? { description: patch.description } : {}),
      ...(patch.identitySource !== undefined ? { identitySource: patch.identitySource } : {}),
      ...(patch.avatar !== undefined
        ? { avatar: patch.avatar, expectedAvatar: snapshot.profile.avatar }
        : {}),
      ...(patch.avatarColor !== undefined ? { avatarColor: patch.avatarColor } : {}),
    };
    const parts = splitProfilePatch(body);
    assertStructuredPatchPartsFit(parts);
    let latestRaw: { profile?: unknown } | undefined;
    for (const part of parts) {
      latestRaw = await invokeStructured<{ profile: unknown }>(
        deviceId,
        'profile.update',
        botId,
        { patch: part },
        locale,
        transport,
      );
    }
    if (!latestRaw?.profile) return loadBuddySettings(deviceId, botId, locale, transport);
    return {
      ...snapshot,
      profile: parseProfileFromStructured(latestRaw.profile, snapshot.profile.permissions, {
        followsDefaultModel: snapshot.profile.followsDefaultModel,
        projectMode: snapshot.profile.projectMode,
      }),
      resourceRevision: null,
      resourceActionIds: undefined,
    };
  }

  const formInput: Record<string, unknown> = {
    ...(patch.name !== undefined ? { name: patch.name } : {}),
    ...(patch.description !== undefined ? { description: patch.description } : {}),
    ...(patch.identitySource !== undefined ? { identity: patch.identitySource } : {}),
  };
  await invokeResourceForm(deviceId, botRef(botId), 'profile', formInput, locale, transport, {
    actionId: snapshot.resourceActionIds?.profile,
    expectedRevision: snapshot.resourceRevision,
  });
  return loadBuddySettings(deviceId, botId, locale, transport);
}

export async function uploadBuddyAvatar(
  deviceId: string,
  botId: string,
  avatarImageBase64: string,
  snapshot: BuddySettingsSnapshot,
  locale = 'en',
  transport: BuddySettingsTransport = defaultTransport(),
): Promise<BuddySettingsSnapshot> {
  const res = await invokeStructured<{ profile: unknown }>(
    deviceId,
    'profile.chooseAvatar',
    botId,
    { avatarImageBase64 },
    locale,
    transport,
  );
  return {
    ...snapshot,
    profile: parseProfileFromStructured(res?.profile, snapshot.profile.permissions, {
      followsDefaultModel: snapshot.profile.followsDefaultModel,
      projectMode: snapshot.profile.projectMode,
    }),
    resourceRevision: null,
    resourceActionIds: undefined,
  };
}

export async function saveBuddyModel(
  deviceId: string,
  botId: string,
  selection: { followsDefault: boolean; modelRoute: CompanionModelRoute | null },
  snapshot: BuddySettingsSnapshot,
  locale = 'en',
  transport: BuddySettingsTransport = defaultTransport(),
): Promise<BuddySettingsSnapshot> {
  const existingFallbacks = (snapshot.profile.modelChain ?? []).slice(1);
  const nextChain = selection.modelRoute ? [selection.modelRoute, ...existingFallbacks] : [];

  if (snapshot.capabilities.mode === 'structured') {
    const capabilities: Record<string, unknown> = selection.followsDefault
      ? { modelChainOverride: null, modelOverride: null }
      : (() => {
          const route = selection.modelRoute;
          if (!route) throw new BuddySettingsError('INVALID_PARAMS', 'Model selection required');
          return {
            harness: route.harness,
            model: route.model,
            providerId: route.providerId,
            effort: route.effort,
            fastMode: route.fastMode,
            modelChain: nextChain,
            modelChainOverride: nextChain,
            modelOverride: {
              model: route.model,
              providerId: route.providerId,
              effort: route.effort,
              fastMode: route.fastMode,
            },
          };
        })();
    const patch = { capabilities };
    const useAccept = snapshot.capabilities.ops.has('profile.acceptModelSelection');
    const res = useAccept
      ? await invokeStructured<{ profile: unknown }>(
          deviceId,
          'profile.acceptModelSelection',
          botId,
          { patch, expectedVersion: snapshot.profile.currentVersion },
          locale,
          transport,
        )
      : await invokeStructured<{ profile: unknown }>(
          deviceId,
          'profile.update',
          botId,
          { patch },
          locale,
          transport,
        );
    return {
      ...snapshot,
      profile: parseProfileFromStructured(res?.profile, snapshot.profile.permissions, {
        followsDefaultModel: selection.followsDefault,
        projectMode: snapshot.profile.projectMode,
      }),
      resourceRevision: null,
      resourceActionIds: undefined,
    };
  }

  const formInput: Record<string, unknown> = {
    followsDefault: selection.followsDefault,
    ...(!selection.followsDefault && nextChain.length > 0
      ? { modelChain: serializeModelRoutes(nextChain) }
      : {}),
  };
  await invokeResourceForm(deviceId, botRef(botId), 'models', formInput, locale, transport, {
    actionId: snapshot.resourceActionIds?.models,
    expectedRevision: snapshot.resourceRevision,
  });
  return loadBuddySettings(deviceId, botId, locale, transport);
}

export async function saveBuddyMemorySettings(
  deviceId: string,
  botId: string,
  patch: { memoryEnabled?: boolean; userContextSource?: string },
  snapshot: BuddySettingsSnapshot,
  locale = 'en',
  transport: BuddySettingsTransport = defaultTransport(),
): Promise<BuddySettingsSnapshot> {
  if (snapshot.capabilities.mode === 'structured') {
    const body: Record<string, unknown> = {
      ...(patch.userContextSource !== undefined ? { userContextSource: patch.userContextSource } : {}),
      ...(patch.memoryEnabled !== undefined ? { capabilities: { memory: patch.memoryEnabled } } : {}),
    };
    const parts = splitProfilePatch(body);
    assertStructuredPatchPartsFit(parts);
    let latestRaw: { profile?: unknown } | undefined;
    for (const part of parts) {
      latestRaw = await invokeStructured<{ profile: unknown }>(
        deviceId,
        'profile.update',
        botId,
        { patch: part },
        locale,
        transport,
      );
    }
    if (!latestRaw?.profile) return loadBuddySettings(deviceId, botId, locale, transport);
    return {
      ...snapshot,
      profile: parseProfileFromStructured(latestRaw.profile, snapshot.profile.permissions, {
        followsDefaultModel: snapshot.profile.followsDefaultModel,
        projectMode: snapshot.profile.projectMode,
      }),
      resourceRevision: null,
      resourceActionIds: undefined,
    };
  }

  const formInput: Record<string, unknown> = {
    ...(patch.memoryEnabled !== undefined ? { memory: patch.memoryEnabled } : {}),
    ...(patch.userContextSource !== undefined ? { userContext: patch.userContextSource } : {}),
  };
  await invokeResourceForm(deviceId, botRef(botId), 'memory', formInput, locale, transport, {
    actionId: snapshot.resourceActionIds?.memory,
    expectedRevision: snapshot.resourceRevision,
  });
  return loadBuddySettings(deviceId, botId, locale, transport);
}

export async function saveBuddyPermissions(
  deviceId: string,
  botId: string,
  permissions: BuddyPermissionMode,
  snapshot: BuddySettingsSnapshot,
  locale = 'en',
  transport: BuddySettingsTransport = defaultTransport(),
): Promise<BuddySettingsSnapshot> {
  const heldActionId = snapshot.resourceActionIds?.permissions;
  if (
    !heldActionId &&
    snapshot.capabilities.mode === 'structured' &&
    snapshot.capabilities.ops.has('profile.get')
  ) {
    const currentRes = await invokeStructured<{ profile: unknown }>(
      deviceId,
      'profile.get',
      botId,
      undefined,
      locale,
      transport,
    );
    const latest = parseProfileFromStructured(currentRes?.profile, snapshot.profile.permissions);
    if (latest.currentVersion !== snapshot.profile.currentVersion) {
      throw new BuddySettingsError('CONFLICT', 'Buddy settings changed on another device');
    }
  }
  await invokeResourceForm(
    deviceId,
    botRef(botId),
    'permissions',
    { permissions },
    locale,
    transport,
    {
      actionId: heldActionId,
      expectedRevision: snapshot.resourceRevision,
    },
  );
  return loadBuddySettings(deviceId, botId, locale, transport);
}

export async function listBuddyMemories(
  deviceId: string,
  botId: string,
  query: string,
  snapshot: BuddySettingsSnapshot,
  locale = 'en',
  transport: BuddySettingsTransport = defaultTransport(),
): Promise<BuddyMemorySummary[]> {
  if (snapshot.capabilities.mode === 'structured' && snapshot.capabilities.ops.has('memory.list')) {
    const raw = await invokeStructured<unknown>(
      deviceId,
      'memory.list',
      botId,
      { query },
      locale,
      transport,
    );
    const rows = Array.isArray(raw) ? raw : [];
    return rows.flatMap((item) => {
      const rec = asRecord(item);
      const filename = readString(rec.filename);
      if (!filename) return [];
      return [
        {
          filename,
          type: readMemoryType(rec.type),
          title: readString(rec.title, filename),
          preview: readString(rec.preview),
          updatedAt: readString(rec.updatedAt),
        },
      ];
    });
  }

  const resource = await transport.remoteResourceGet(deviceId, {
    ref: botRef(`settings:${botId}/memory`),
    client: fullClient(locale),
    ...(query.trim() ? { query: query.trim() } : {}),
  });
  if (!resource?.blocks) return [];
  const out: BuddyMemorySummary[] = [];
  for (const block of resource.blocks) {
    if (!block.id.startsWith('memory-')) continue;
    const type = readMemoryType(block.id.slice('memory-'.length));
    const entries = asRecord(block.data).entries;
    if (!Array.isArray(entries)) continue;
    for (const rawEntry of entries) {
      const row = asRecord(rawEntry);
      const id = readString(row.id);
      const resourceId = readString(row.resourceId);
      if (!id || !resourceId) continue;
      const ts = typeof row.timestamp === 'number' && Number.isFinite(row.timestamp)
        ? new Date(row.timestamp).toISOString()
        : '';
      out.push({
        filename: `${id}.md`,
        type,
        title: typeof row.title === 'string' ? row.title : resolveRemoteText(row.title as never, locale) || id,
        preview: readString(row.subtitle),
        updatedAt: ts,
        resourceId,
      });
    }
  }
  return out;
}

export async function readBuddyMemory(
  deviceId: string,
  botId: string,
  summary: BuddyMemorySummary,
  snapshot: BuddySettingsSnapshot,
  locale = 'en',
  transport: BuddySettingsTransport = defaultTransport(),
): Promise<BuddyMemoryDetail> {
  if (snapshot.capabilities.mode === 'structured' && snapshot.capabilities.ops.has('memory.read')) {
    const raw = await invokeStructured<unknown>(
      deviceId,
      'memory.read',
      botId,
      { filename: summary.filename },
      locale,
      transport,
    );
    const rec = asRecord(raw);
    return {
      filename: readString(rec.filename, summary.filename),
      type: readMemoryType(rec.type ?? summary.type),
      title: readString(rec.title, summary.title),
      body: readString(rec.body),
      updatedAt: readString(rec.updatedAt, summary.updatedAt),
    };
  }

  if (!summary.resourceId) {
    throw new BuddySettingsError('NOT_FOUND', 'Memory not found');
  }
  const resource = await transport.remoteResourceGet(deviceId, {
    ref: botRef(summary.resourceId),
    client: fullClient(locale),
  });
  const entryBlock = findActionForBlock(resource, 'entry');
  const removeBlock = findActionForBlock(resource, 'remove');
  if (!resource || !entryBlock) {
    throw new BuddySettingsError('NOT_FOUND', 'Memory not found');
  }
  return {
    filename: summary.filename,
    type: summary.type,
    title: readString(entryBlock.values.title, summary.title),
    body: readString(entryBlock.values.body),
    updatedAt: resource.revision,
    resourceId: summary.resourceId,
    entryActionId: entryBlock.action.disabled ? null : entryBlock.action.id,
    removeActionId: removeBlock && !removeBlock.action.disabled ? removeBlock.action.id : null,
  };
}

export async function updateBuddyMemory(
  deviceId: string,
  botId: string,
  input: {
    filename: string;
    type: BuddyMemoryType;
    title: string;
    body: string;
    expectedUpdatedAt: string;
    resourceId?: string;
    entryActionId?: string | null;
  },
  snapshot: BuddySettingsSnapshot,
  locale = 'en',
  transport: BuddySettingsTransport = defaultTransport(),
): Promise<BuddyMemoryDetail> {
  if (snapshot.capabilities.mode === 'structured' && snapshot.capabilities.ops.has('memory.update')) {
    const raw = await invokeStructured<unknown>(
      deviceId,
      'memory.update',
      botId,
      {
        filename: input.filename,
        title: input.title,
        body: input.body,
        expectedUpdatedAt: input.expectedUpdatedAt,
      },
      locale,
      transport,
    );
    const rec = asRecord(raw);
    return {
      filename: readString(rec.filename, input.filename),
      type: readMemoryType(rec.type ?? input.type),
      title: readString(rec.title, input.title),
      body: readString(rec.body, input.body),
      updatedAt: readString(rec.updatedAt, new Date().toISOString()),
    };
  }

  if (!input.resourceId) throw new BuddySettingsError('NOT_FOUND', 'Memory not found');
  await invokeResourceForm(
    deviceId,
    botRef(input.resourceId),
    'entry',
    { title: input.title, body: input.body },
    locale,
    transport,
    {
      actionId: input.entryActionId,
      expectedRevision: input.expectedUpdatedAt,
    },
  );
  return readBuddyMemory(
    deviceId,
    botId,
    {
      filename: input.filename,
      type: input.type,
      title: input.title,
      preview: '',
      updatedAt: input.expectedUpdatedAt,
      resourceId: input.resourceId,
    },
    snapshot,
    locale,
    transport,
  );
}

export async function deleteBuddyMemory(
  deviceId: string,
  botId: string,
  input: {
    filename: string;
    expectedUpdatedAt: string;
    resourceId?: string;
    removeActionId?: string | null;
  },
  snapshot: BuddySettingsSnapshot,
  locale = 'en',
  transport: BuddySettingsTransport = defaultTransport(),
): Promise<void> {
  if (snapshot.capabilities.mode === 'structured' && snapshot.capabilities.ops.has('memory.delete')) {
    await invokeStructured(
      deviceId,
      'memory.delete',
      botId,
      { filename: input.filename, expectedUpdatedAt: input.expectedUpdatedAt },
      locale,
      transport,
    );
    return;
  }

  if (!input.resourceId) throw new BuddySettingsError('NOT_FOUND', 'Memory not found');
  await invokeResourceForm(deviceId, botRef(input.resourceId), 'remove', {}, locale, transport, {
    actionId: input.removeActionId,
    expectedRevision: input.expectedUpdatedAt,
  });
}

export async function runBuddyLifecycle(
  deviceId: string,
  botId: string,
  request: { action: BuddyLifecycleAction; confirmName?: string; keepLocalProject?: boolean },
  snapshot: BuddySettingsSnapshot,
  locale = 'en',
  transport: BuddySettingsTransport = defaultTransport(),
): Promise<{ status: string; warnings: string[]; hostMessage?: string }> {
  const keepLocalProject = request.action === 'delete' && request.keepLocalProject === true;
  const confirmName = request.action === 'delete'
    ? (request.confirmName ?? snapshot.profile.name)
    : undefined;

  if (snapshot.capabilities.mode === 'structured' && snapshot.capabilities.ops.has('lifecycle.run')) {
    if (keepLocalProject) {
      if (!snapshot.capabilities.canKeepLocalProjectOnDelete) {
        throw new BuddySettingsError('UNSUPPORTED_CAPABILITY', 'Update Cindy on this computer');
      }
      const freshResource = await transport
        .remoteResourceGet(deviceId, { ref: botRef(botId), client: fullClient(locale) })
        .catch(() => null);
      if (resourceDeleteSupportsKeepLocalProject(freshResource) !== true) {
        throw new BuddySettingsError('UNSUPPORTED_CAPABILITY', 'Update Cindy on this computer');
      }
    }
    const args: Record<string, unknown> =
      request.action === 'delete'
        ? {
            action: 'delete',
            ...(!keepLocalProject && confirmName ? { confirmName } : {}),
            keepLocalProject,
            keepTaskHistory: keepLocalProject,
            worktreeDisposition: keepLocalProject ? 'retain' : 'recycle',
          }
        : { action: request.action };
    const raw = await invokeStructured<unknown>(
      deviceId,
      'lifecycle.run',
      botId,
      args,
      locale,
      transport,
    );
    const rec = asRecord(raw);
    return {
      status: readString(rec.status, request.action === 'delete' ? 'deleted' : 'active'),
      warnings: Array.isArray(rec.warnings)
        ? rec.warnings.filter((item): item is string => typeof item === 'string')
        : [],
    };
  }

  const buildResourceDeleteInput = (
    found: { action: RemoteActionDescriptor } | null,
  ): Record<string, unknown> => {
    if (request.action !== 'delete') return {};
    const supportsKeepProject = found
      ? Boolean(found.action.fields?.some((field) => field.id === 'keepLocalProject'))
      : snapshot.capabilities.canKeepLocalProjectOnDelete === true;
    if (supportsKeepProject) {
      return { keepLocalProject };
    }
    if (keepLocalProject) {
      throw new BuddySettingsError('UNSUPPORTED_CAPABILITY', 'Update Cindy on this computer');
    }
    return confirmName ? { confirmName } : {};
  };
  const response = await invokeResourceForm(
    deviceId,
    botRef(botId),
    request.action,
    buildResourceDeleteInput,
    locale,
    transport,
    {
      actionId: snapshot.resourceActionIds?.[request.action],
      expectedRevision: snapshot.resourceRevision,
    },
  );
  const hostMessage = extractToastMessage(response, locale);
  return {
    status: request.action === 'delete' ? 'deleted' : 'active',
    warnings: [],
    ...(hostMessage ? { hostMessage } : {}),
  };
}

export async function encodeAvatarFileToJpegBase64(
  file: File,
  maxChars = MAX_AVATAR_BASE64_CHARS,
): Promise<string> {
  const objectUrl = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.src = objectUrl;
    await image.decode();
    const canvas = document.createElement('canvas');
    canvas.width = AVATAR_SIZE_PX;
    canvas.height = AVATAR_SIZE_PX;
    const context = canvas.getContext('2d');
    if (!context) throw new BuddySettingsError('INTERNAL', 'Canvas unavailable');
    const srcWidth = image.naturalWidth || image.width;
    const srcHeight = image.naturalHeight || image.height;
    const cropSize = Math.min(srcWidth, srcHeight);
    const sx = Math.max(0, Math.floor((srcWidth - cropSize) / 2));
    const sy = Math.max(0, Math.floor((srcHeight - cropSize) / 2));
    context.fillStyle = '#ffffff';
    context.fillRect(0, 0, AVATAR_SIZE_PX, AVATAR_SIZE_PX);
    context.drawImage(image, sx, sy, cropSize, cropSize, 0, 0, AVATAR_SIZE_PX, AVATAR_SIZE_PX);

    for (const quality of [0.85, 0.72, 0.55]) {
      const dataUrl = canvas.toDataURL('image/jpeg', quality);
      const base64 = dataUrl.split(',')[1] ?? '';
      if (base64.length > 0 && base64.length <= maxChars) {
        return base64;
      }
    }
    throw new BuddySettingsError('INVALID_PARAMS', 'Avatar image is too large');
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

export async function retryBuddyInvitation(
  deviceId: string,
  botId: string,
  locale: string,
  transport = defaultTransport(),
) {
  return invokeStructured(deviceId, 'profile.retryInvitation', botId, {}, locale, transport);
}

export async function readBuddyCreateForm(
  deviceId: string,
  locale: string,
  transport = defaultTransport(),
) {
  const client = fullClient(locale);
  const ref = botRef('create');
  const resource = await transport.remoteResourceGet(deviceId, { ref, client });
  const form = findActionForBlock(resource, 'create');
  if (
    !form ||
    form.action.disabled ||
    resource?.ref.id !== ref.id ||
    resource.ref.collectionId !== ref.collectionId ||
    resource.ref.kind !== ref.kind
  )
    throw new BuddySettingsError('UNSUPPORTED_CAPABILITY', 'Creation unavailable');
  const chain = asRecord(form.block.data).creationModelChain;
  return {
    actionId: form.action.id,
    needsModel: typeof chain === 'string' && !parseSerializedModelChain(chain).length,
    client,
    ref,
  };
}
