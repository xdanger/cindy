import type { ProviderConfig, SocialProvider } from '@cindy/auth-client';
import {
  BOT_GROUP_SEND_TIMEOUT_MS,
  MACHINE_STATUS_CHANNEL,
  ORCA_EXECUTION_DEVICES_CHANNEL,
  PLUGIN_COLLECTION,
  PEER_APP_UPDATE_CHANNEL,
  PLUGIN_OAUTH_CHANNEL,
  REMOTE_DESKTOP_CHANNEL,
  REMOTE_DESKTOP_HEARTBEAT_TIMEOUT_MS,
  REMOTE_RESOURCE_GET_CHANNEL,
  REMOTE_RESOURCE_INVOKE_CHANNEL,
  REMOTE_RESOURCE_LIST_CHANNEL,
  REMOTE_RESOURCE_MANIFEST_CHANNEL,
  parseMachineStatus,
  parsePeerAppUpdateStatus,
  type DesktopVideoIceConfig,
  type MachineStatus,
  type PeerAppUpdateStatus,
  type RemoteActionInvokeRequest,
  type RemoteActionInvokeResponse,
  type RemoteCollectionListRequest,
  type RemoteCollectionListResponse,
  type RemoteDesktopRequest,
  type RemoteResource,
  type RemoteResourceGetRequest,
  type RemoteResourceManifestRequest,
  type RemoteResourceManifestResponse,
  type Topic,
} from '@cindy/device-link';
import { BOT_GROUP_REMOTE_COLLECTION_ID } from '@cindy/maker-shared/botGroupChat';
import {
  emptyConversationSearchResponse,
  type ConversationSearchRequest,
  type ConversationSearchResponse,
} from '@cindy/maker-shared/conversation-search';
import {
  MCP_APPS_INVOKE,
  MCP_APP_VIEW_PACKAGE_CAPABILITY,
} from '@cindy/maker-shared/mcp-apps';
import {
  DEFAULT_ORCA_COLLABORATION_SETTINGS,
  parseOrcaCollaborationSettings,
  readOrcaCollabPolicy,
  readOrcaTeamLeadSessionId,
  type OrcaCollaborationSettings,
} from '@cindy/maker-shared/orca-team';
import { parseNaraOrcaTeamWorkers, type NaraOrcaTeamWorker } from '../orca';
import {
  normalizeUsageCostMoney,
  normalizeUsageCostRows,
} from '@cindy/maker-shared/usage-cost-details';
import {
  SETTINGS_NAVIGATE_CHANNEL,
  type SettingsNavigationTarget,
} from '@cindy/maker-shared/settings-navigation';
import type { RemoteScheduleTemplate, RemoteScheduleWriteInput } from '@cindy/maker-shared/schedule-types';
import {
  parseImportApproval,
  parsePendingAutomationImports,
  parseScheduleRecord,
  parseScheduleRuntimeState,
  parseScheduleTemplates,
  parseScheduleWriteSupport,
  type ImportApproval,
  type PendingAutomationImport,
  type ScheduleRuntimeState,
} from '../automationHost';
import { translateRuntime } from '../i18n/runtimeBridge';
import { normalizeInputProjection } from '../inputProjection';
import { unwrapMessages } from '../messageOrder';
import { normalizeAgentKindToHarness, normalizeModelSpeed } from '../modelPickerPure';
import {
  ORCA_WORKER_PROJECT_CONTEXT_CHANNEL,
  parseOrcaWorkerProjectContext,
  parseOrcaWorkerProjectInfo,
} from '../orcaWorkerProject';
import type { SchedulePatch, ScheduleRecord, ScheduleWriteSupport } from '../scheduleEditing';
import { makeThreadKey, parseThreadKey } from '../threadKey';
import type {
  NaraProjectOrderSnapshot,
  OrcaCollabPolicyResult,
  OrcaExecutionDeviceOption,
  OrcaUpdateWorkerOptions,
  OrcaWorkerProjectContext,
  OrcaWorkerProjectInfo,
  PendingSsoLogin,
  RawMessage,
  RunnerDirectoryListing,
  RunnerMetaResponse,
  RunnerProjectAliasesSnapshot,
  RunnerRemoteCatalogsResult,
  SsoDiscovery,
  ThreadInputProjection,
  ThreadModelSwitchIntent,
  WorktreeRemovalPreflight,
} from '../types';
import {
  parseWorktreeBranches,
  parseWorktreeRepo,
  type WorktreeBranches,
  type WorktreeRepo,
} from '../worktreeLaunch';
import {
  parseWorktreeRestoreResult,
  parseWorktreeRestoreState,
  type WorktreeRestoreResult,
  type WorktreeRestoreState,
} from '../worktreeRestore';
import {
  parseProjectArchiveOutcome,
  parseProjectArchivePreview,
  type ProjectArchiveCandidate,
  type ProjectArchiveOutcome,
} from '../projectArchive';
import {
  classifyThreadSessionLookup,
  isAgentNotRegisteredError,
  isAuthoritativeSessionNotFoundError,
  isDeviceMissingChannelError,
  type ThreadSessionLookupResult,
} from './channelErrors';
import type {
  ClaudeSessionRoute,
  ModelContextLimitResult,
  SessionEstimatedValueResult,
  ThreadContextUsageResult,
} from './runtimeContract';
import type { RpcEndpoint } from './tabSyncHub';
import {
  AT_RESOURCE_SCAN_CAP,
  GOAL_NO_PROGRESS_LIMIT,
  parseAtResources,
  parseSessionReviewResult,
  parseThreadGoal,
  type AtResource,
  type SessionReviewResult,
  type ThreadGoalResult,
} from '../sessionControl';
import {
  REVIEW_START_TIMEOUT_MS,
  TURN_CHANGE_APPLY_TIMEOUT_MS,
  WORKTREE_RESTORE_TIMEOUT_MS,
} from './runtime/constants';
import type { ThreadLiveSnapshot } from './threadLiveState';

declare const ENDPOINT_SIGNATURE: unique symbol;

type Tail<T extends readonly unknown[]> = T extends readonly [unknown, ...infer Rest] ? Rest : [];

export type EndpointTimeoutKey =
  | 'runnerInvoke'
  | 'listSchedules'
  | 'discoverSso'
  | 'orcaWorkerArchiveRpc'
  | 'orcaWorkerArchiveInvoke'
  | 'remoteDesktopRpc'
  | 'mcpAppsOpenRpc'
  | 'pluginOauthRpc'
  | 'turnChangeApplyRpc'
  | 'reviewStartRpc'
  | 'worktreeRestoreRpc'
  | 'botGroupSendRpc';

export type EndpointTimeoutTable = Readonly<Record<EndpointTimeoutKey, number>>;

export interface EndpointInvokeOptions {
  timeoutMs?: number;
  maxTimeoutMs?: number;
  noResultCache?: boolean;
}

export interface EndpointProxyOptions {
  timeoutMs?: number;
  retryOnFailover?: boolean;
}

type EndpointEmittedEvent =
  | { type: 'thread-live-state'; data: ThreadLiveSnapshot }
  | {
      type: 'orca-workers-changed';
      data: { executorId: string; leadSessionId: string; leadThreadId: string };
    }
  | { type: 'threads-changed'; data: { reason: string; threadId?: string } }
  | {
      type: 'schedules-changed';
      data: { reason: string; executorId?: string; scheduleId?: string };
    };

export interface EndpointHost {
  readonly auth: {
    getProviders(): Promise<ProviderConfig>;
    startSocialLogin(provider: SocialProvider): Promise<PendingSsoLogin>;
    discoverSso(org: string): Promise<SsoDiscovery>;
    startSsoLogin(opts: {
      org: string;
      connectionId?: string;
      discovery?: SsoDiscovery;
    }): Promise<PendingSsoLogin>;
    getPendingLogin(loginId: string): PendingSsoLogin | null | undefined;
    requestVerificationCode(
      kind: 'email' | 'phone',
      identifier: string,
      captchaToken?: string,
    ): Promise<void>;
    verifyLoginCode(
      kind: 'email' | 'phone',
      identifier: string,
      code: string,
    ): Promise<PendingSsoLogin>;
    selectAccount(loginId: string, accountId: string): Promise<PendingSsoLogin>;
    requestSsoVerificationCode(loginId: string): Promise<void>;
    verifySsoCode(loginId: string, code: string): Promise<PendingSsoLogin>;
  };
  readonly controller: {
    ensureLink(deviceId: string): Promise<unknown>;
    invoke<T = unknown>(
      deviceId: string,
      channel: string,
      args: unknown[],
      opts?: EndpointInvokeOptions,
    ): Promise<T>;
    subscribe?(deviceId: string, topics: Topic[]): Promise<unknown> | undefined;
    peerSupportsCapability?(deviceId: string, capability: string): boolean | undefined;
    discardUploadedAttachment(attachment: { path: string }): Promise<void>;
    loadRemoteDesktopIce(deviceId: string): Promise<DesktopVideoIceConfig>;
  };
  readonly aggregator: {
    applyRemotePush(deviceId: string, channel: string, payload: unknown): boolean;
    getThreadLivePatchSeq?(threadId: string): number;
  };
  readonly deviceConfigs: {
    loadPrimaryMeta(deviceId: string, opts?: { onlyStale?: boolean }): Promise<RunnerMetaResponse>;
    refreshPluginsForPicker(deviceId: string): Promise<void>;
    refreshPluginsIfStale(deviceId: string, maxAgeMs?: number): Promise<void>;
    refreshWorkdirs(deviceId: string): Promise<string[]>;
    readProjectOrder(deviceId: string): Promise<NaraProjectOrderSnapshot | null>;
    refreshProjectAliases(deviceId: string): Promise<RunnerProjectAliasesSnapshot | null>;
    refreshRemoteCatalogs(deviceId: string): Promise<RunnerRemoteCatalogsResult>;
  };
  readonly liveThreads: {
    getSnapshot(threadId: string): ThreadLiveSnapshot | null;
    applyInputProjection(threadId: string, projection: ThreadInputProjection): ThreadLiveSnapshot | null;
  };
  readonly activeScope?: string | null;
  readonly scopeGeneration?: number;
  evictUnavailableThread?(
    threadId: string,
    executorId: string,
    startScope?: string | null,
    startGen?: number,
  ): void;
  reconcileActiveThread?(
    threadId: string,
    patch: { status: 'active'; archivedAt?: string | null; updatedAt?: number },
    startScope?: string | null,
    startGen?: number,
  ): void;
  emit(event: EndpointEmittedEvent): void;
  runOrProxy<T>(
    method: string,
    args: readonly unknown[],
    localFn: () => Promise<T>,
    opts?: EndpointProxyOptions,
  ): Promise<T>;
}

interface TaggedEndpoint<TArgs extends readonly unknown[], TResult> {
  readonly [ENDPOINT_SIGNATURE]?: { readonly args: TArgs; readonly result: TResult };
  readonly unscoped?: true;
}

type TimeoutSpec<TArgs extends readonly unknown[]> =
  | EndpointTimeoutKey
  | ((...args: TArgs) => EndpointTimeoutKey | undefined);

export interface ThreadCallContext<TArgs extends readonly [string, ...unknown[]]> {
  host: EndpointHost;
  threadId: string;
  executorId: string;
  sessionId: string;
  args: TArgs;
}

export interface DeviceCallContext<TArgs extends readonly [string, ...unknown[]]> {
  host: EndpointHost;
  deviceId: string;
  args: TArgs;
}

interface BaseEndpointSpec<TArgs extends readonly unknown[]> {
  readonly normalizeArgs?: (...args: TArgs) => TArgs;
  readonly proxyMethod?: string;
  readonly timeout?: TimeoutSpec<TArgs>;
  readonly retryOnFailover?: true;
  readonly unscoped?: true;
}

export interface ThreadEndpointSpec<
  TArgs extends readonly [string, ...unknown[]],
  TResult,
  TRaw = TResult,
> extends BaseEndpointSpec<TArgs>, TaggedEndpoint<TArgs, TResult> {
  readonly kind: 'thread';
  readonly channel: string;
  readonly invalidKey?: () => TResult;
  readonly skip?: (...args: TArgs) => { readonly value: TResult } | null;
  readonly guardLocal?: (ctx: ThreadCallContext<TArgs>) => { readonly value: TResult } | null;
  readonly ensureLink?: true;
  readonly payload?: (sessionId: string, ...rest: Tail<TArgs>) => unknown[];
  readonly invokeTimeout?: EndpointTimeoutKey;
  readonly invokeOptions?: (...args: TArgs) => EndpointInvokeOptions | undefined;
  readonly parse?: (raw: TRaw, ctx: ThreadCallContext<TArgs>) => TResult;
  readonly onError?: (err: unknown, ctx: ThreadCallContext<TArgs>) => TResult;
  readonly after?: (result: TResult, ctx: ThreadCallContext<TArgs>) => void;
  readonly onFinally?: (ctx: ThreadCallContext<TArgs>) => void;
}

export interface DeviceEndpointSpec<
  TArgs extends readonly [string, ...unknown[]],
  TResult,
  TRaw = TResult,
> extends BaseEndpointSpec<TArgs>, TaggedEndpoint<TArgs, TResult> {
  readonly kind: 'device';
  readonly channel: string;
  readonly emptyDevice?: () => TResult;
  readonly payload?: (...rest: Tail<TArgs>) => unknown[];
  readonly invokeTimeout?: EndpointTimeoutKey;
  readonly invokeOptions?: (...args: TArgs) => EndpointInvokeOptions | undefined;
  readonly parse?: (raw: TRaw, ctx: DeviceCallContext<TArgs>) => TResult;
  readonly onError?: (err: unknown, ctx: DeviceCallContext<TArgs>) => TResult;
  readonly after?: (result: TResult, ctx: DeviceCallContext<TArgs>) => void;
  readonly onFinally?: (ctx: DeviceCallContext<TArgs>) => void;
}

export interface ProxyEndpointSpec<TArgs extends readonly unknown[], TResult>
  extends BaseEndpointSpec<TArgs>, TaggedEndpoint<TArgs, TResult> {
  readonly kind: 'proxy';
  readonly local: (host: EndpointHost, ...args: TArgs) => Promise<TResult>;
}

export type EndpointSpec =
  | ThreadEndpointSpec<[string, ...unknown[]], unknown, unknown>
  | DeviceEndpointSpec<[string, ...unknown[]], unknown, unknown>
  | ProxyEndpointSpec<unknown[], unknown>;

export function threadEndpoint<
  TArgs extends readonly [string, ...unknown[]],
  TResult,
  TRaw = TResult,
>(spec: Omit<ThreadEndpointSpec<TArgs, TResult, TRaw>, 'kind'>): ThreadEndpointSpec<TArgs, TResult, TRaw> {
  return { kind: 'thread', ...spec };
}

export function deviceEndpoint<
  TArgs extends readonly [string, ...unknown[]],
  TResult,
  TRaw = TResult,
>(spec: Omit<DeviceEndpointSpec<TArgs, TResult, TRaw>, 'kind'>): DeviceEndpointSpec<TArgs, TResult, TRaw> {
  return { kind: 'device', ...spec };
}

export function proxyEndpoint<TArgs extends readonly unknown[], TResult>(
  spec: Omit<ProxyEndpointSpec<TArgs, TResult>, 'kind'>,
): ProxyEndpointSpec<TArgs, TResult> {
  return { kind: 'proxy', ...spec };
}

export type EndpointArgs<TSpec> =
  TSpec extends { readonly [ENDPOINT_SIGNATURE]?: { readonly args: infer TArgs extends readonly unknown[]; readonly result: unknown } }
    ? TArgs
    : never;

export type EndpointResult<TSpec> =
  TSpec extends { readonly [ENDPOINT_SIGNATURE]?: { readonly args: readonly unknown[]; readonly result: infer TResult } }
    ? TResult
    : never;

export type EndpointClient<TMap extends Record<string, object>> = {
  [K in keyof TMap]: (...args: EndpointArgs<TMap[K]>) => Promise<EndpointResult<TMap[K]>>;
};

export type EndpointRpcSchema<TMap extends Record<string, object>> = {
  [K in keyof TMap]: RpcEndpoint<EndpointArgs<TMap[K]>, EndpointResult<TMap[K]>>;
};

const toVoid = (): void => undefined;

export function commitInputProjection(
  host: Pick<EndpointHost, 'liveThreads' | 'emit'>,
  threadId: string,
  raw: unknown,
): ThreadInputProjection | null {
  const projection = normalizeInputProjection(raw);
  if (projection) {
    const snap = host.liveThreads.applyInputProjection(threadId, projection);
    if (snap) host.emit({ type: 'thread-live-state', data: snap });
  }
  return projection;
}

const applyProjection = (
  raw: unknown,
  ctx: { host: EndpointHost; threadId: string },
): ThreadInputProjection | null => commitInputProjection(ctx.host, ctx.threadId, raw);

function guardMissingTailRecovery(
  ctx: { host: EndpointHost; threadId: string },
  expectedTailRecoveryId: string | undefined,
): { readonly value: ThreadInputProjection | null } | null {
  if (expectedTailRecoveryId !== undefined) return null;
  const current = ctx.host.liveThreads.getSnapshot(ctx.threadId)?.inputProjection ?? null;
  return current?.tailRecovery ? { value: current } : null;
}

function emitOrcaWorkersChanged(ctx: {
  host: EndpointHost;
  executorId: string;
  sessionId: string;
  threadId: string;
}): void {
  ctx.host.emit({
    type: 'orca-workers-changed',
    data: {
      executorId: ctx.executorId,
      leadSessionId: ctx.sessionId,
      leadThreadId: ctx.threadId,
    },
  });
}

function emitSchedulesChanged(
  ctx: { host: EndpointHost; deviceId: string },
  reason: string,
  scheduleId?: string,
): void {
  ctx.host.emit({
    type: 'schedules-changed',
    data: { reason, executorId: ctx.deviceId, ...(scheduleId ? { scheduleId } : {}) },
  });
}

function subscribeSessions(host: EndpointHost, deviceId: string): void {
  if (deviceId) {
    void host.controller.subscribe?.(deviceId, ['sessions'])?.catch(() => undefined);
  }
}

function parseOrcaExecutionDevices(raw: unknown): OrcaExecutionDeviceOption[] {
  const devices = (raw as { devices?: unknown } | null)?.devices;
  if (!Array.isArray(devices)) return [];
  const out: OrcaExecutionDeviceOption[] = [];
  for (const item of devices) {
    const row = item as Record<string, unknown> | null;
    if (!row || typeof row.deviceId !== 'string' || !row.deviceId) continue;
    out.push({
      deviceId: row.deviceId,
      name: typeof row.name === 'string' && row.name ? row.name : row.deviceId,
      platform: typeof row.platform === 'string' ? row.platform : null,
      supported: row.supported === true,
      ...(row.supportsAgentDevice === true ? { supportsAgentDevice: true } : {}),
      ...(row.supportsModelGroup === true ? { supportsModelGroup: true } : {}),
    });
  }
  return out;
}

function parseRunnerDirectoryListing(res: Record<string, unknown> | null): RunnerDirectoryListing {
  const resolved = typeof res?.resolvedPath === 'string' ? res.resolvedPath : '';
  if (!resolved) throw new Error('Unexpected fs:list-dir response');
  const named = (rows: unknown): Array<Record<string, unknown>> =>
    (Array.isArray(rows) ? rows : []).filter(
      (row): row is Record<string, unknown> =>
        Boolean(row) && typeof row.name === 'string' && typeof row.path === 'string',
    );
  const drives = named(res!.drives).map((drive) => ({
    name: drive.name as string,
    path: drive.path as string,
    current: drive.current === true,
  }));
  return {
    path: resolved,
    parent: typeof res!.parent === 'string' ? res!.parent : null,
    entries: named(res!.entries).map((entry) => ({
      name: entry.name as string,
      path: entry.path as string,
    })),
    ...(drives.length > 0 ? { drives } : {}),
    ...(res!.drivesPending === true ? { drivesPending: true } : {}),
  };
}

export function parseWorktreeRemovalPreview(preview: unknown): WorktreeRemovalPreflight {
  if (!preview || typeof preview !== 'object' || Array.isArray(preview)) return 'unknown';
  const raw = preview as {
    hasWorktree?: unknown;
    dirty?: unknown;
    state?: unknown;
    unmerged?: unknown;
    canDiscardChanges?: unknown;
  };
  if (raw.hasWorktree === false) return 'clean';
  if (raw.hasWorktree !== true || typeof raw.dirty !== 'boolean') return 'unknown';
  if (raw.state === 'clean') return raw.dirty === false ? 'clean' : 'unknown';
  if (raw.state === 'timed-out') return 'timed-out';
  if (raw.state === 'check-failed') return 'unknown';
  if (raw.state === 'git-operation') {
    return raw.canDiscardChanges === true ? 'git-operation-discardable' : 'git-operation';
  }
  if (raw.state === 'dirty') {
    return raw.canDiscardChanges === true ? 'dirty-discardable' : 'dirty';
  }
  if (raw.state !== undefined) return 'unknown';
  if (raw.dirty === false) return 'clean';
  if (raw.unmerged === true) {
    return raw.canDiscardChanges === true ? 'unmerged-discardable' : 'unmerged';
  }
  return raw.canDiscardChanges === true ? 'dirty-discardable' : 'dirty';
}

export function normalizeThreadModelSwitchIntent(raw: unknown): ThreadModelSwitchIntent | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const targetAgentKind = normalizeAgentKindToHarness(
    typeof rec.targetAgentKind === 'string' ? rec.targetAgentKind : null,
  );
  const model = typeof rec.model === 'string' ? rec.model.trim() : '';
  if (!targetAgentKind || !model) return null;
  const providerId =
    typeof rec.providerId === 'string' && rec.providerId.trim() ? rec.providerId.trim() : null;
  const effort = typeof rec.effort === 'string' && rec.effort.trim() ? rec.effort.trim() : undefined;
  const hasFastMode = rec.fastMode === true || rec.fastMode === false || rec.fastMode === 'ultrafast';
  const hasAgentDeviceId = 'agentDeviceId' in rec;
  const agentDeviceId =
    typeof rec.agentDeviceId === 'string' && rec.agentDeviceId.trim()
      ? rec.agentDeviceId.trim()
      : null;
  const preparation =
    rec.preparation === 'preparing' || rec.preparation === 'failed'
      ? rec.preparation
      : undefined;
  const preparationError =
    typeof rec.preparationError === 'string' && rec.preparationError.trim()
      ? rec.preparationError.trim().slice(0, 4000)
      : undefined;
  return {
    targetAgentKind,
    model,
    providerId,
    ...(effort ? { effort } : {}),
    ...(hasFastMode ? { fastMode: normalizeModelSpeed(rec.fastMode) } : {}),
    ...(hasAgentDeviceId ? { agentDeviceId } : {}),
    ...(preparation ? { preparation } : {}),
    ...(preparationError ? { preparationError } : {}),
  };
}

export function resolveSessionPatchModelSwitchIntent(
  patch: Record<string, unknown>,
): { present: true; intent: ThreadModelSwitchIntent | null } | { present: false } {
  if (patch.agentSwitchIntentCanceled === true) {
    return { present: true, intent: null };
  }
  if (!('agentSwitchIntent' in patch)) {
    return { present: false };
  }
  if (patch.agentSwitchIntent === null) {
    return { present: true, intent: null };
  }
  const normalized = normalizeThreadModelSwitchIntent(patch.agentSwitchIntent);
  if (!normalized) {
    return { present: false };
  }
  return { present: true, intent: normalized };
}

export const HOST_ENDPOINTS = {
  getProviders: proxyEndpoint<[], ProviderConfig>({
    unscoped: true,
    retryOnFailover: true,
    local: (host) => host.auth.getProviders(),
  }),
  startSocial: proxyEndpoint<[provider: SocialProvider], PendingSsoLogin>({
    unscoped: true,
    local: (host, provider) => host.auth.startSocialLogin(provider),
  }),
  discoverSso: proxyEndpoint<[org: string], SsoDiscovery>({
    unscoped: true,
    retryOnFailover: true,
    timeout: 'discoverSso',
    local: (host, org) => host.auth.discoverSso(org),
  }),
  startSso: proxyEndpoint<
    [org: string, connectionId?: string, discovery?: SsoDiscovery],
    PendingSsoLogin
  >({
    unscoped: true,
    local: (host, org, connectionId, discovery) =>
      host.auth.startSsoLogin({ org, connectionId, discovery }),
  }),
  getSsoStatus: proxyEndpoint<[loginId: string], PendingSsoLogin>({
    unscoped: true,
    local: async (host, loginId) => {
      const pending = host.auth.getPendingLogin(loginId);
      if (!pending) throw new Error(translateRuntime('runtime.errSessionExpired'));
      return pending;
    },
  }),
  requestCode: proxyEndpoint<
    [kind: 'email' | 'phone', identifier: string, captchaToken?: string],
    void
  >({
    unscoped: true,
    local: (host, kind, identifier, captchaToken) =>
      host.auth.requestVerificationCode(kind, identifier, captchaToken),
  }),
  verifyCode: proxyEndpoint<
    [kind: 'email' | 'phone', identifier: string, code: string],
    PendingSsoLogin
  >({
    unscoped: true,
    local: (host, kind, identifier, code) => host.auth.verifyLoginCode(kind, identifier, code),
  }),
  selectAccount: proxyEndpoint<[loginId: string, accountId: string], PendingSsoLogin>({
    unscoped: true,
    local: (host, loginId, accountId) => host.auth.selectAccount(loginId, accountId),
  }),
  requestSsoCode: proxyEndpoint<[loginId: string], void>({
    unscoped: true,
    local: (host, loginId) => host.auth.requestSsoVerificationCode(loginId),
  }),
  verifySsoCode: proxyEndpoint<[loginId: string, code: string], PendingSsoLogin>({
    unscoped: true,
    local: (host, loginId, code) => host.auth.verifySsoCode(loginId, code),
  }),

  getThreadModelSwitchIntent: threadEndpoint<[threadId: string], ThreadModelSwitchIntent | null, unknown>({
    channel: 'maker:get-session-agent-switch-intent',
    retryOnFailover: true,
    parse: (raw) => normalizeThreadModelSwitchIntent(raw),
    onError: (err) => {
      const msg = err instanceof Error ? err.message : String(err ?? '');
      if (/CHANNEL_NOT_ALLOWED|No handler|not supported|unsupported|not allowed|unknown channel/i.test(msg)) {
        return null;
      }
      throw err;
    },
  }),
  setThreadPlanMode: threadEndpoint<[threadId: string, enabled: boolean], void, unknown>({
    channel: 'maker:set-plan-mode',
    parse: toVoid,
  }),
  getThreadGoal: threadEndpoint<[threadId: string], ThreadGoalResult, unknown>({
    channel: 'maker:goal:get-status',
    invalidKey: () => ({ supported: false, goal: null }),
    invokeOptions: () => ({ noResultCache: true }),
    parse: (raw) => ({ supported: true, goal: parseThreadGoal(raw) }),
    onError: (err) => {
      if (isDeviceMissingChannelError(err)) return { supported: false, goal: null };
      throw err;
    },
  }),
  setThreadGoal: threadEndpoint<
    [threadId: string, objective: string, maxTurns?: number | null],
    void,
    unknown
  >({
    channel: 'maker:goal:set',
    payload: (sessionId, objective, maxTurns) => [
      {
        sessionId,
        objective,
        ...(maxTurns !== undefined
          ? { limits: { maxTurns, budgetTokens: null, noProgressLimit: GOAL_NO_PROGRESS_LIMIT } }
          : {}),
      },
    ],
    parse: toVoid,
  }),
  updateThreadGoal: threadEndpoint<
    [threadId: string, patch: { objective?: string; maxTurns?: number | null }],
    void,
    unknown
  >({
    channel: 'maker:goal:update',
    payload: (sessionId, patch) => [{ sessionId, patch }],
    parse: toVoid,
  }),
  pauseThreadGoal: threadEndpoint<[threadId: string], void, unknown>({
    channel: 'maker:goal:pause',
    parse: toVoid,
  }),
  resumeThreadGoal: threadEndpoint<[threadId: string], void, unknown>({
    channel: 'maker:goal:resume',
    parse: toVoid,
  }),
  clearThreadGoal: threadEndpoint<[threadId: string], void, unknown>({
    channel: 'maker:goal:clear',
    parse: toVoid,
  }),
  setQueuedInputHold: threadEndpoint<
    [threadId: string, clientId: string, held: boolean, perMessage: boolean],
    ThreadInputProjection | null,
    unknown
  >({
    channel: 'maker:input:set-hold',
    payload: (sessionId, clientId, held, perMessage) =>
      held
        ? [sessionId, clientId]
        : perMessage
          ? [sessionId, null, { releaseClientId: clientId }]
          : [sessionId, null],
    parse: applyProjection,
  }),
  startSessionReview: threadEndpoint<
    [threadId: string, focus: string | null],
    SessionReviewResult,
    unknown
  >({
    channel: 'maker:review:start',
    payload: (sourceSessionId, focus) => [{ sourceSessionId, ...(focus ? { focus } : {}) }],
    timeout: 'reviewStartRpc',
    invokeOptions: () => ({ noResultCache: true, timeoutMs: REVIEW_START_TIMEOUT_MS }),
    parse: parseSessionReviewResult,
  }),
  scanAtResources: deviceEndpoint<
    [deviceId: string, agentKind: string, workingDir: string, query: string],
    AtResource[] | null,
    unknown
  >({
    channel: 'maker:scan-at-resources',
    payload: (agentKind, workingDir, query) => [
      agentKind,
      { workingDir, cap: AT_RESOURCE_SCAN_CAP, ...(query ? { query } : {}) },
    ],
    retryOnFailover: true,
    parse: parseAtResources,
    onError: () => null,
  }),
  resumeThreadQueue: threadEndpoint<[threadId: string], ThreadInputProjection | null, unknown>({
    channel: 'maker:input:resume',
    payload: (sessionId) => [sessionId, { resumeExecution: true }],
    parse: applyProjection,
  }),
  retryThreadInputError: threadEndpoint<
    [threadId: string, confirmedRecoveryClientId?: string | null, expectedTailRecoveryId?: string],
    ThreadInputProjection | null,
    unknown
  >({
    channel: 'maker:input:retry-last-error',
    normalizeArgs: (threadId, confirmed, expectedTailRecoveryId) =>
      expectedTailRecoveryId !== undefined
        ? [threadId, confirmed?.trim() || null, expectedTailRecoveryId]
        : [threadId, confirmed?.trim() || null],
    proxyMethod: 'retryThreadInputErrorGuarded',
    guardLocal: (ctx) => guardMissingTailRecovery(ctx, ctx.args[2]),
    payload: (sessionId, confirmed, expectedTailRecoveryId) => {
      const opts = {
        ...(confirmed ? { ownerConfirmed: true, confirmedRecoveryClientId: confirmed } : {}),
        ...(expectedTailRecoveryId !== undefined ? { expectedTailRecoveryId } : {}),
      };
      return Object.keys(opts).length > 0 ? [sessionId, opts] : [sessionId];
    },
    parse: applyProjection,
  }),
  clearThreadInputError: threadEndpoint<
    [threadId: string, expectedTailRecoveryId?: string],
    ThreadInputProjection | null,
    unknown
  >({
    channel: 'maker:input:clear-error',
    normalizeArgs: (threadId, expectedTailRecoveryId) =>
      expectedTailRecoveryId !== undefined ? [threadId, expectedTailRecoveryId] : [threadId],
    proxyMethod: 'clearThreadInputErrorGuarded',
    guardLocal: (ctx) => guardMissingTailRecovery(ctx, ctx.args[1]),
    payload: (sessionId, expectedTailRecoveryId) =>
      expectedTailRecoveryId !== undefined ? [sessionId, { expectedTailRecoveryId }] : [sessionId],
    parse: applyProjection,
  }),
  cancelThreadAutoContinue: threadEndpoint<[threadId: string], ThreadInputProjection | null, unknown>({
    channel: 'maker:input:cancel-usage-limit-wait',
    parse: applyProjection,
  }),
  removeQueuedInput: threadEndpoint<
    [threadId: string, clientId: string],
    ThreadInputProjection | null,
    unknown
  >({
    channel: 'maker:input:remove',
    parse: applyProjection,
  }),
  setQueuedInputEditLock: threadEndpoint<
    [threadId: string, clientId: string, locked: boolean, options?: { editLockId?: string }],
    (ThreadInputProjection & { editLockId?: string }) | null,
    { sessionId?: string; editLockId?: string } | null
  >({
    channel: 'maker:input:set-edit-lock',
    normalizeArgs: (threadId, clientId, locked, options) =>
      options?.editLockId
        ? [threadId, clientId, locked, { editLockId: options.editLockId }]
        : [threadId, clientId, locked],
    parse: (raw, ctx) => {
      if (raw?.sessionId && raw.sessionId !== ctx.sessionId) return null;
      const projection = applyProjection(raw, ctx);
      const editLockId = ctx.args[3]?.editLockId;
      return projection && raw?.sessionId === ctx.sessionId && editLockId && raw.editLockId === editLockId
        ? { ...projection, editLockId: raw.editLockId }
        : projection;
    },
  }),
  getMessagesAroundClientId: threadEndpoint<
    [threadId: string, messageClientId: string, radius?: number],
    RawMessage[],
    unknown
  >({
    channel: 'local-db:messages:around-client-id',
    invalidKey: () => [],
    normalizeArgs: (threadId, messageClientId, radius = 20) => [threadId, messageClientId, radius],
    skip: (_threadId, messageClientId) => (messageClientId.trim() ? null : { value: [] }),
    payload: (sessionId, messageClientId, radius = 20) => [
      sessionId,
      messageClientId.trim(),
      { radius },
    ],
    parse: (raw) => unwrapMessages(raw),
  }),
  regenerateThreadTitle: threadEndpoint<
    [threadId: string],
    { title: string | null },
    { title?: unknown } | null
  >({
    channel: 'maker:regenerate-title',
    payload: (sessionId) => [{ sessionId }],
    parse: (res) => ({
      title: typeof res?.title === 'string' && res.title.trim() ? res.title.trim() : null,
    }),
  }),
  getWorktreeRemovalPreview: threadEndpoint<[threadId: string], WorktreeRemovalPreflight, unknown>({
    channel: 'worktree:removal-preview',
    invalidKey: () => 'unknown',
    parse: (raw) => parseWorktreeRemovalPreview(raw ?? null),
    onError: () => 'unknown',
  }),
  getWorktreeRestoreState: threadEndpoint<[threadId: string], WorktreeRestoreState, unknown>({
    channel: 'worktree:restore-status',
    invalidKey: () => ({ state: 'none' }),
    retryOnFailover: true,
    parse: (raw) => parseWorktreeRestoreState(raw),
    invokeOptions: () => ({ noResultCache: true }),
  }),
  restoreThreadWorktree: threadEndpoint<[threadId: string], WorktreeRestoreResult, unknown>({
    channel: 'worktree:restore-for-session',
    timeout: 'worktreeRestoreRpc',
    parse: (raw) => parseWorktreeRestoreResult(raw),
    invokeOptions: () => ({ noResultCache: true, timeoutMs: WORKTREE_RESTORE_TIMEOUT_MS }),
  }),
  detectWorktreeRepo: deviceEndpoint<
    [deviceId: string, workingDir: string],
    WorktreeRepo | null,
    unknown
  >({
    channel: 'worktree:detect-cwd',
    retryOnFailover: true,
    payload: (workingDir) => [{ cwd: workingDir }],
    parse: (raw) => parseWorktreeRepo(raw),
    onError: () => null,
    invokeOptions: () => ({ noResultCache: true }),
  }),
  listWorktreeBranches: deviceEndpoint<
    [deviceId: string, baseRepo: string],
    WorktreeBranches,
    unknown
  >({
    channel: 'worktree:list-branches',
    retryOnFailover: true,
    payload: (baseRepo) => [{ baseRepo }],
    parse: (raw) => parseWorktreeBranches(raw),
    invokeOptions: () => ({ noResultCache: true }),
  }),
  previewProjectArchive: deviceEndpoint<
    [deviceId: string, directory: string],
    ProjectArchiveCandidate[],
    unknown
  >({
    channel: 'local-db:sessions:project-archive',
    retryOnFailover: true,
    payload: (directory) => [{ operation: 'preview', directory, action: 'archive' }],
    parse: (raw) => parseProjectArchivePreview(raw),
    invokeOptions: () => ({ noResultCache: true }),
  }),
  applyProjectArchive: deviceEndpoint<
    [deviceId: string, directory: string, sessionId: string],
    ProjectArchiveOutcome,
    unknown
  >({
    channel: 'local-db:sessions:project-archive',
    payload: (directory, sessionId) => [
      { operation: 'apply', directory, action: 'archive', sessionId },
    ],
    parse: (raw) => parseProjectArchiveOutcome(raw),
    invokeOptions: () => ({ noResultCache: true }),
  }),
  readMachineStatus: deviceEndpoint<[deviceId: string], MachineStatus | null, unknown>({
    channel: MACHINE_STATUS_CHANNEL,
    retryOnFailover: true,
    payload: () => [],
    parse: (raw) => parseMachineStatus(raw),
    invokeOptions: () => ({ noResultCache: true }),
  }),
  readDesktopUpdateStatus: deviceEndpoint<[deviceId: string], PeerAppUpdateStatus | null, unknown>({
    channel: PEER_APP_UPDATE_CHANNEL,
    retryOnFailover: true,
    payload: () => [{ action: 'status' }],
    parse: (raw) => parsePeerAppUpdateStatus(raw),
    onError: () => null,
    invokeOptions: () => ({ noResultCache: true }),
  }),
  getScheduleInflightCount: threadEndpoint<[scheduleKey: string], number, unknown>({
    channel: 'maker:schedule:get-inflight-count',
    invalidKey: () => 0,
    ensureLink: true,
    retryOnFailover: true,
    parse: (raw) => (typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? Math.trunc(raw) : 0),
  }),

  listOrcaWorkers: threadEndpoint<[leadThreadId: string], NaraOrcaTeamWorker[], unknown>({
    channel: 'local-db:orca-workflows:list-workers-by-lead',
    invalidKey: () => [],
    retryOnFailover: true,
    timeout: 'listSchedules',
    parse: (raw) => parseNaraOrcaTeamWorkers(raw),
  }),
  getThreadSession: proxyEndpoint<[threadId: string], ThreadSessionLookupResult>({
    retryOnFailover: true,
    timeout: 'listSchedules',
    local: async (host, threadId) => {
      const parsed = parseThreadKey(threadId);
      if (!parsed) return { status: 'missing' };
      const startScope = host.activeScope ?? null;
      const startGen = host.scopeGeneration;
      const startPatchSeq = host.aggregator.getThreadLivePatchSeq?.(threadId) ?? 0;
      let result: ThreadSessionLookupResult;
      try {
        const raw = await host.controller.invoke(parsed.executorId, 'local-db:sessions:get', [
          parsed.sessionId,
        ]);
        result = classifyThreadSessionLookup(raw, parsed.sessionId);
      } catch (err) {
        result = {
          status: isAuthoritativeSessionNotFoundError(err) ? 'missing' : 'unknown',
        };
      }
      if (result.status === 'missing' || result.status === 'deleted') {
        host.evictUnavailableThread?.(threadId, parsed.executorId, startScope, startGen);
      } else if (
        result.status === 'found' &&
        result.session.id === parsed.sessionId &&
        result.session.status === 'active'
      ) {
        if ((host.aggregator.getThreadLivePatchSeq?.(threadId) ?? 0) !== startPatchSeq) {
          return { status: 'unknown' };
        }
        const archivedAt =
          typeof result.session.archivedAt === 'string' && result.session.archivedAt.trim()
            ? result.session.archivedAt
            : null;
        const rawUpdatedAt = result.session.updatedAt;
        const parsedUpdatedAt =
          typeof rawUpdatedAt === 'number' && Number.isFinite(rawUpdatedAt)
            ? rawUpdatedAt
            : typeof rawUpdatedAt === 'string' && rawUpdatedAt.trim()
              ? Date.parse(rawUpdatedAt)
              : NaN;
        host.reconcileActiveThread?.(
          threadId,
          {
            status: 'active',
            archivedAt,
            ...(Number.isFinite(parsedUpdatedAt) && parsedUpdatedAt > 0
              ? { updatedAt: parsedUpdatedAt }
              : {}),
          },
          startScope,
          startGen,
        );
      }
      return result;
    },
  }),
  getOrcaLeadByWorkerThread: threadEndpoint<[workerThreadId: string], string | null, unknown>({
    channel: 'local-db:orca-workflows:get-by-worker-session',
    invalidKey: () => null,
    retryOnFailover: true,
    timeout: 'listSchedules',
    parse: (raw, { executorId }) => {
      const leadSessionId = readOrcaTeamLeadSessionId(raw);
      return leadSessionId ? makeThreadKey(executorId, leadSessionId) : null;
    },
  }),
  getOrcaWorkerProjectContext: threadEndpoint<
    [leadThreadId: string],
    OrcaWorkerProjectContext,
    unknown
  >({
    channel: ORCA_WORKER_PROJECT_CONTEXT_CHANNEL,
    retryOnFailover: true,
    parse: (raw) => parseOrcaWorkerProjectContext(raw),
  }),
  probeOrcaWorkerProject: threadEndpoint<
    [leadThreadId: string, directory: string],
    OrcaWorkerProjectInfo,
    unknown
  >({
    channel: ORCA_WORKER_PROJECT_CONTEXT_CHANNEL,
    retryOnFailover: true,
    parse: (raw) => parseOrcaWorkerProjectInfo(raw),
  }),
  disableOrcaTeam: threadEndpoint<[leadThreadId: string], void, unknown>({
    channel: 'maker:session:disable-orca',
    parse: toVoid,
    after: (_res, ctx) => {
      ctx.host.aggregator.applyRemotePush(ctx.executorId, 'local-db:sessions:patched', {
        sessionId: ctx.sessionId,
        patch: { orcaRole: null },
      });
      emitOrcaWorkersChanged(ctx);
      ctx.host.emit({
        type: 'threads-changed',
        data: { reason: 'orca-disable', threadId: ctx.threadId },
      });
    },
  }),
  switchOrcaWorkerFocus: threadEndpoint<
    [leadThreadId: string, workerIdOrLabel: string],
    void,
    unknown
  >({
    channel: 'maker:worker:switch-focus',
    invalidKey: toVoid,
    payload: (leadSessionId, workerIdOrLabel) => [{ leadSessionId, workerIdOrLabel }],
    retryOnFailover: true,
    parse: toVoid,
  }),
  acknowledgeOrcaWorkerDone: threadEndpoint<[leadThreadId: string, workerId: string], void, unknown>({
    channel: 'maker:worker:acknowledge-done',
    invalidKey: toVoid,
    payload: (leadSessionId, workerId) => [{ leadSessionId, workerId }],
    retryOnFailover: true,
    parse: toVoid,
    onError: (err) => {
      const code = (err as { code?: unknown } | null)?.code;
      const msg = err instanceof Error ? err.message : String(err ?? '');
      if (code === 'CHANNEL_NOT_ALLOWED' || /CHANNEL_NOT_ALLOWED/i.test(msg)) return;
      throw err;
    },
  }),
  updateOrcaWorker: threadEndpoint<
    [leadThreadId: string, workerId: string, patch: OrcaUpdateWorkerOptions],
    void,
    unknown
  >({
    channel: 'maker:worker:update',
    payload: (leadSessionId, workerId, patch) => [
      {
        leadSessionId,
        workerId,
        ...(patch.role !== undefined ? { role: patch.role } : {}),
        ...(patch.label !== undefined ? { label: patch.label } : {}),
      },
    ],
    parse: toVoid,
    after: (_res, ctx) => emitOrcaWorkersChanged(ctx),
  }),
  archiveOrcaWorker: threadEndpoint<[leadThreadId: string, workerId: string], void, unknown>({
    channel: 'maker:worker:archive',
    payload: (leadSessionId, workerId) => [{ leadSessionId, workerId }],
    timeout: 'orcaWorkerArchiveRpc',
    invokeTimeout: 'orcaWorkerArchiveInvoke',
    parse: toVoid,
    onFinally: (ctx) => {
      emitOrcaWorkersChanged(ctx);
      ctx.host.emit({
        type: 'threads-changed',
        data: { reason: 'orca-worker-archive', threadId: ctx.threadId },
      });
    },
  }),
  listBackgroundCommands: threadEndpoint<[threadId: string], unknown>({
    channel: 'maker:session-background-tasks:list',
    timeout: 'runnerInvoke',
  }),
  previewRewind: threadEndpoint<[threadId: string, messageClientId: string], unknown>({
    channel: 'maker:rewind:preview',
    timeout: 'runnerInvoke',
    invokeOptions: () => ({ noResultCache: true }),
  }),
  readMessageNavIndex: threadEndpoint<
    [threadId: string, opts: { limit: number; before?: unknown; clearedAtMs?: number }],
    unknown
  >({
    channel: 'local-db:messages:nav-index',
    timeout: 'runnerInvoke',
    retryOnFailover: true,
    invokeOptions: () => ({ noResultCache: true }),
  }),
  retryImageDelivery: threadEndpoint<[threadId: string, imageId: string], void, unknown>({
    channel: 'maker:images:retry',
    timeout: 'runnerInvoke',
    parse: toVoid,
  }),
  listSubagentRuns: threadEndpoint<
    [threadId: string, page?: { cursor?: string; limit?: number }],
    unknown
  >({
    channel: 'local-db:subagent-runs:list',
    payload: (sessionId, page) => [{ sessionId, ...page }],
    timeout: 'runnerInvoke',
    retryOnFailover: true,
    invokeOptions: () => ({ noResultCache: true }),
  }),
  readSubagentRun: threadEndpoint<
    [threadId: string, run: { provider: string; runIdOrAlias: string }],
    unknown
  >({
    channel: 'local-db:subagent-runs:detail',
    payload: (sessionId, run) => [{ sessionId, ...run }],
    timeout: 'runnerInvoke',
    retryOnFailover: true,
    invokeOptions: () => ({ noResultCache: true }),
  }),
  readSubagentTranscript: threadEndpoint<
    [
      threadId: string,
      page: { provider: string; runIdOrAlias: string; cursor?: string; limit?: number },
    ],
    unknown
  >({
    channel: 'local-db:subagent-runs:transcript',
    payload: (sessionId, page) => [{ sessionId, ...page }],
    timeout: 'runnerInvoke',
    retryOnFailover: true,
    invokeOptions: () => ({ noResultCache: true }),
  }),
  readWorkflowProgress: threadEndpoint<[threadId: string, taskId: string], unknown>({
    channel: 'maker:get-workflow-progress',
    timeout: 'runnerInvoke',
    retryOnFailover: true,
    invokeOptions: () => ({ noResultCache: true }),
  }),
  readBackgroundCommandOutput: threadEndpoint<[threadId: string, taskId: string], unknown>({
    channel: 'maker:background-task:output-tail',
    timeout: 'runnerInvoke',
  }),
  stopBackgroundCommand: threadEndpoint<[threadId: string, taskId: string], void, unknown>({
    channel: 'maker:agent-task:stop',
    timeout: 'runnerInvoke',
    parse: toVoid,
  }),
  getSessionEstimatedValue: threadEndpoint<
    [threadId: string, opts?: { includeBreakdown?: boolean }],
    SessionEstimatedValueResult | null,
    unknown
  >({
    channel: 'local-db:messages:estimatedSessionValue',
    invalidKey: () => null,
    payload: (sessionId, opts) => (opts ? [sessionId, opts] : [sessionId]),
    retryOnFailover: true,
    parse: (raw) => {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
      const obj = raw as Record<string, unknown>;
      const totalValueMoney = normalizeUsageCostMoney(obj.totalValueMoney);
      const totalValueAmounts = Array.isArray(obj.totalValueAmounts)
        ? obj.totalValueAmounts
            .map(normalizeUsageCostMoney)
            .filter((item): item is NonNullable<typeof item> => item !== null)
        : [];
      const totalValueUsd =
        typeof obj.totalValueUsd === 'number' && Number.isFinite(obj.totalValueUsd) && obj.totalValueUsd >= 0
          ? obj.totalValueUsd
          : 0;
      const recordedTaskTokens =
        typeof obj.recordedTaskTokens === 'number' &&
        Number.isFinite(obj.recordedTaskTokens) &&
        obj.recordedTaskTokens >= 0
          ? Math.round(obj.recordedTaskTokens)
          : undefined;
      return {
        totalValueMoney,
        totalValueAmounts,
        totalValueUsd,
        ...(recordedTaskTokens !== undefined ? { recordedTaskTokens } : {}),
        costBreakdown: normalizeUsageCostRows(obj.costBreakdown),
      };
    },
    onError: () => null,
  }),
  getThreadContextUsage: threadEndpoint<[threadId: string], ThreadContextUsageResult, unknown>({
    channel: 'maker:get-context-usage',
    invalidKey: () => ({ status: 'unsupported' }),
    payload: (sessionId) => [sessionId],
    retryOnFailover: true,
    parse: (raw) =>
      raw && typeof raw === 'object' && !Array.isArray(raw)
        ? { status: 'ok', usage: raw as Record<string, unknown> }
        : { status: 'unsupported' },
    onError: (err) => {
      const code = typeof (err as { code?: unknown } | null)?.code === 'string'
        ? (err as { code: string }).code
        : '';
      const msg = err instanceof Error ? err.message : String(err ?? '');
      if (
        code === 'UNSUPPORTED_CAPABILITY' ||
        code === 'CHANNEL_NOT_ALLOWED' ||
        /\b(?:UNSUPPORTED_CAPABILITY|CHANNEL_NOT_ALLOWED)\b/i.test(msg)
      ) {
        return { status: 'unsupported' };
      }
      if (code === 'NOT_FOUND' || /\bNOT_FOUND\b/i.test(msg) || /not running/i.test(msg)) {
        return { status: 'idle' };
      }
      throw err;
    },
  }),
  getClaudeSessionRoute: threadEndpoint<[threadId: string], ClaudeSessionRoute, unknown>({
    channel: 'maker:claude-session-route:get',
    invalidKey: () => null,
    payload: (sessionId) => [sessionId],
    retryOnFailover: true,
    parse: (raw) => (raw === 'gateway' || raw === 'subscription' ? raw : null),
  }),
  getModelContextLimit: deviceEndpoint<
    [
      executorId: string,
      target: {
        providerId: string;
        agent: 'claude-code' | 'codex' | 'pi';
        modelId: string;
        sessionId?: string;
      },
    ],
    ModelContextLimitResult | null,
    unknown
  >({
    channel: 'maker:model-context-limit:get',
    emptyDevice: () => null,
    payload: (target) => [target],
    retryOnFailover: true,
    parse: (raw) => {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
      const obj = raw as Record<string, unknown>;
      const limit =
        typeof obj.limit === 'number' && Number.isFinite(obj.limit) && obj.limit > 0
          ? Math.round(obj.limit)
          : null;
      const compObj =
        obj.compaction && typeof obj.compaction === 'object' && !Array.isArray(obj.compaction)
          ? (obj.compaction as Record<string, unknown>)
          : null;
      const compactionPct =
        typeof compObj?.pct === 'number' && Number.isFinite(compObj.pct) && compObj.pct > 0
          ? compObj.pct
          : null;
      const codexObj =
        obj.codexContext && typeof obj.codexContext === 'object' && !Array.isArray(obj.codexContext)
          ? (obj.codexContext as Record<string, unknown>)
          : null;
      const codexContext =
        codexObj &&
        typeof codexObj.contextWindow === 'number' &&
        Number.isFinite(codexObj.contextWindow) &&
        codexObj.contextWindow > 0 &&
        typeof codexObj.usableContextWindow === 'number' &&
        Number.isFinite(codexObj.usableContextWindow) &&
        codexObj.usableContextWindow > 0 &&
        typeof codexObj.autoCompactTokenLimit === 'number' &&
        Number.isFinite(codexObj.autoCompactTokenLimit) &&
        codexObj.autoCompactTokenLimit > 0
          ? {
              contextWindow: Math.round(codexObj.contextWindow),
              usableContextWindow: Math.round(codexObj.usableContextWindow),
              autoCompactTokenLimit: Math.round(codexObj.autoCompactTokenLimit),
              ...(codexObj.pendingApply === true ? { pendingApply: true } : {}),
            }
          : undefined;
      return {
        limit,
        compactionPct,
        ...(codexContext ? { codexContext } : {}),
      };
    },
    onError: () => null,
  }),

  getOrcaCollaborationSettings: deviceEndpoint<
    [executorId: string],
    OrcaCollaborationSettings,
    unknown
  >({
    channel: 'maker:collaboration-settings:get',
    emptyDevice: () => DEFAULT_ORCA_COLLABORATION_SETTINGS,
    retryOnFailover: true,
    parse: (raw) => parseOrcaCollaborationSettings(raw),
    onError: () => parseOrcaCollaborationSettings(null),
  }),
  getOrcaCollabPolicy: deviceEndpoint<
    [executorId: string, workspaceKind: 'project' | 'dialogue', workingDir?: string | null],
    OrcaCollabPolicyResult,
    unknown
  >({
    channel: 'maker:plugins:get-state',
    emptyDevice: () => ({ enabled: false, unsupported: true }),
    normalizeArgs: (executorId, workspaceKind, workingDir) => [
      executorId,
      workspaceKind,
      workingDir ?? null,
    ],
    payload: (workspaceKind, workingDir) => ['collab', workingDir ?? null, workspaceKind],
    retryOnFailover: true,
    parse: (raw, { args }) => readOrcaCollabPolicy(raw, args[1]),
    onError: () => ({ enabled: false, unsupported: true }),
  }),
  listOrcaExecutionDevices: deviceEndpoint<
    [executorId: string],
    OrcaExecutionDeviceOption[],
    unknown
  >({
    channel: ORCA_EXECUTION_DEVICES_CHANNEL,
    emptyDevice: () => [],
    retryOnFailover: true,
    parse: (raw) => parseOrcaExecutionDevices(raw),
    onError: () => [],
  }),
  searchRunnerConversations: deviceEndpoint<
    [deviceId: string, request: ConversationSearchRequest],
    ConversationSearchResponse
  >({
    channel: 'local-db:conversations:search',
    emptyDevice: () => emptyConversationSearchResponse(''),
    payload: (request) => [request],
    retryOnFailover: true,
    timeout: 'runnerInvoke',
    invokeTimeout: 'runnerInvoke',
  }),
  removeRunnerProject: deviceEndpoint<[deviceId: string, dir: string], void, unknown>({
    channel: 'local-db:recent-workdirs:remove',
    payload: (dir) => [{ path: dir }],
    parse: toVoid,
    after: (_res, { host, deviceId }) => {
      void host.deviceConfigs.refreshWorkdirs(deviceId).catch(() => undefined);
    },
  }),
  listRunnerDirectory: deviceEndpoint<
    [deviceId: string, path: string],
    RunnerDirectoryListing,
    Record<string, unknown> | null
  >({
    channel: 'fs:list-dir',
    payload: (path) => [{ path, canonicalDirectory: true }],
    retryOnFailover: true,
    parse: (raw) => parseRunnerDirectoryListing(raw),
  }),
  getRunnerProjectIconImage: deviceEndpoint<[deviceId: string, dir: string], string | null, unknown>({
    channel: 'sidebar-settings:get-project-icon-image',
    payload: (dir) => [{ projectKey: `local:${dir}` }],
    retryOnFailover: true,
    parse: (image) => (typeof image === 'string' && image.startsWith('data:image/') ? image : null),
  }),
  remoteDesktopRequest: deviceEndpoint<[deviceId: string, request: RemoteDesktopRequest], unknown>({
    channel: REMOTE_DESKTOP_CHANNEL,
    timeout: (_deviceId, request) => (request.op === 'heartbeat' ? undefined : 'remoteDesktopRpc'),
    invokeOptions: (_deviceId, request) =>
      request.op === 'heartbeat' ? { maxTimeoutMs: REMOTE_DESKTOP_HEARTBEAT_TIMEOUT_MS } : undefined,
  }),
  remoteResourceManifest: deviceEndpoint<
    [deviceId: string, request: RemoteResourceManifestRequest],
    RemoteResourceManifestResponse | null
  >({
    channel: REMOTE_RESOURCE_MANIFEST_CHANNEL,
    retryOnFailover: true,
    timeout: 'runnerInvoke',
    invokeTimeout: 'runnerInvoke',
  }),
  remoteResourceList: deviceEndpoint<
    [deviceId: string, request: RemoteCollectionListRequest],
    RemoteCollectionListResponse | null
  >({
    channel: REMOTE_RESOURCE_LIST_CHANNEL,
    retryOnFailover: true,
    timeout: 'runnerInvoke',
    invokeTimeout: 'runnerInvoke',
  }),
  remoteResourceGet: deviceEndpoint<
    [deviceId: string, request: RemoteResourceGetRequest],
    RemoteResource | null
  >({
    channel: REMOTE_RESOURCE_GET_CHANNEL,
    retryOnFailover: true,
    timeout: 'runnerInvoke',
    invokeTimeout: 'runnerInvoke',
  }),
  remoteResourceInvoke: deviceEndpoint<
    [deviceId: string, request: RemoteActionInvokeRequest],
    RemoteActionInvokeResponse | null
  >({
    channel: REMOTE_RESOURCE_INVOKE_CHANNEL,
    timeout: (_deviceId, request) =>
      request.collectionId === BOT_GROUP_REMOTE_COLLECTION_ID && request.actionId === 'send'
        ? 'botGroupSendRpc'
        : 'runnerInvoke',
    invokeTimeout: 'runnerInvoke',
    invokeOptions: (_deviceId, request) => {
      if (request.collectionId === PLUGIN_COLLECTION) return { noResultCache: true };
      if (request.collectionId === BOT_GROUP_REMOTE_COLLECTION_ID) {
        return request.actionId === 'send'
          ? { noResultCache: true, timeoutMs: BOT_GROUP_SEND_TIMEOUT_MS }
          : { noResultCache: true };
      }
      return undefined;
    },
  }),
  pluginOauthRequest: deviceEndpoint<
    [deviceId: string, request: unknown, opts?: { timeoutMs?: number }],
    unknown
  >({
    channel: PLUGIN_OAUTH_CHANNEL,
    payload: (request) => [request],
    timeout: 'pluginOauthRpc',
    invokeOptions: (_deviceId, _request, opts) => ({
      noResultCache: true,
      timeoutMs:
        typeof opts?.timeoutMs === 'number' && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
          ? opts.timeoutMs
          : 125_000,
    }),
  }),
  fileBrowserRemoteOp: deviceEndpoint<
    [deviceId: string, args: { op: string; workdir: string } & Record<string, unknown>],
    unknown
  >({
    channel: 'file-browser:remote-op',
    retryOnFailover: true,
    timeout: 'runnerInvoke',
    invokeTimeout: 'runnerInvoke',
    invokeOptions: () => ({ noResultCache: true }),
  }),
  applyTurnChangeSet: threadEndpoint<
    [threadId: string, changeSetId: string, action: 'undo' | 'reapply'],
    unknown
  >({
    channel: 'maker:turn-change-set:apply',
    timeout: 'turnChangeApplyRpc',
    invokeOptions: () => ({ noResultCache: true, timeoutMs: TURN_CHANGE_APPLY_TIMEOUT_MS }),
  }),
  readScheduleRecord: deviceEndpoint<[deviceId: string, scheduleId: string], ScheduleRecord | null, unknown>({
    channel: 'maker:schedule:get',
    retryOnFailover: true,
    timeout: 'runnerInvoke',
    invokeOptions: () => ({ noResultCache: true }),
    parse: parseScheduleRecord,
  }),
  createSchedule: deviceEndpoint<
    [deviceId: string, input: RemoteScheduleWriteInput],
    ScheduleRecord | null,
    unknown
  >({
    channel: 'maker:schedule:create',
    timeout: 'runnerInvoke',
    invokeTimeout: 'runnerInvoke',
    invokeOptions: () => ({ noResultCache: true }),
    parse: parseScheduleRecord,
    after: (created, ctx) => emitSchedulesChanged(ctx, 'create', created?.id),
  }),
  updateSchedule: deviceEndpoint<
    [deviceId: string, scheduleId: string, patch: SchedulePatch, expected: ScheduleRecord],
    void,
    unknown
  >({
    channel: 'maker:schedule:update',
    timeout: 'runnerInvoke',
    invokeTimeout: 'runnerInvoke',
    invokeOptions: () => ({ noResultCache: true }),
    parse: toVoid,
    after: (_result, ctx) => emitSchedulesChanged(ctx, 'update', ctx.args[1]),
  }),
  listScheduleTemplates: deviceEndpoint<[deviceId: string], RemoteScheduleTemplate[], unknown>({
    channel: 'maker:schedule:list-templates',
    retryOnFailover: true,
    timeout: 'runnerInvoke',
    parse: parseScheduleTemplates,
  }),
  getScheduleWriteSupport: proxyEndpoint<[deviceId: string], ScheduleWriteSupport>({
    retryOnFailover: true,
    timeout: 'runnerInvoke',
    local: async (host, deviceId) => {
      const read = async (agent: string) =>
        parseScheduleWriteSupport(
          await host.controller.invoke(deviceId, 'maker:get-capabilities', [agent]),
        );
      for (const agent of ['claude-code', 'codex']) {
        try {
          return await read(agent);
        } catch (error) {
          if (!isAgentNotRegisteredError(error)) throw error;
        }
      }
      return read('pi');
    },
  }),
  getScheduleRuntimeState: deviceEndpoint<[deviceId: string], ScheduleRuntimeState, unknown>({
    channel: 'maker:schedule:get-runtime-state',
    retryOnFailover: true,
    timeout: 'runnerInvoke',
    invokeOptions: () => ({ noResultCache: true }),
    parse: parseScheduleRuntimeState,
  }),
  deleteScheduleRun: deviceEndpoint<[deviceId: string, runId: string], void, unknown>({
    channel: 'maker:schedule:delete-run',
    timeout: 'runnerInvoke',
    parse: toVoid,
    after: (_result, ctx) => emitSchedulesChanged(ctx, 'delete-run'),
  }),
  markAllScheduleRunsRead: deviceEndpoint<[deviceId: string], void, unknown>({
    channel: 'maker:schedule:mark-all-runs-read',
    timeout: 'runnerInvoke',
    parse: toVoid,
    after: (_result, ctx) => emitSchedulesChanged(ctx, 'mark-all-read'),
  }),
  listPendingAutomationImports: deviceEndpoint<[deviceId: string], PendingAutomationImport[], unknown>({
    channel: 'maker:project-automation:pending-imports',
    retryOnFailover: true,
    timeout: 'runnerInvoke',
    invokeOptions: () => ({ noResultCache: true }),
    parse: parsePendingAutomationImports,
  }),
  approveAutomationImport: deviceEndpoint<
    [deviceId: string, approval: { workingDir: string; approvedHash: string }],
    ImportApproval,
    unknown
  >({
    channel: 'maker:project-automation:reconcile',
    timeout: 'runnerInvoke',
    invokeTimeout: 'runnerInvoke',
    invokeOptions: () => ({ noResultCache: true }),
    parse: parseImportApproval,
    after: (_result, ctx) => emitSchedulesChanged(ctx, 'project-import'),
  }),
  gitReviewRemoteOp: deviceEndpoint<
    [deviceId: string, args: { op: string; payload: Record<string, unknown> }],
    unknown
  >({
    channel: 'git-review:remote-op',
    retryOnFailover: true,
    timeout: 'runnerInvoke',
    invokeTimeout: 'runnerInvoke',
  }),
  mcpAppsInvoke: deviceEndpoint<
    [
      deviceId: string,
      sessionId: string | null,
      operation: Record<string, unknown>,
      opts?: { timeoutMs?: number },
    ],
    unknown
  >({
    channel: MCP_APPS_INVOKE,
    payload: (sessionId, operation) => [sessionId, operation],
    timeout: (_deviceId, _sessionId, operation) => {
      const op = operation?.op;
      return op === 'open' || op === 'open-session' ? 'mcpAppsOpenRpc' : 'runnerInvoke';
    },
    invokeOptions: (_deviceId, _sessionId, operation, opts) => {
      const op = operation?.op;
      if (op === 'open' || op === 'open-session') {
        return { noResultCache: true, timeoutMs: 90_000 };
      }
      if (op === 'poll') {
        return { noResultCache: true };
      }
      if (op === 'package-read' || op === 'package-ready') {
        return {
          noResultCache: true,
          ...(typeof opts?.timeoutMs === 'number' &&
          Number.isFinite(opts.timeoutMs) &&
          opts.timeoutMs > 0
            ? { maxTimeoutMs: opts.timeoutMs }
            : {}),
        };
      }
      return undefined;
    },
  }),
  peerSupportsViewPackage: proxyEndpoint<[deviceId: string], boolean>({
    retryOnFailover: true,
    local: async (host, deviceId) => {
      if (!deviceId) return false;
      try {
        const accepted = (await host.controller.ensureLink(deviceId)) as
          | { capabilities?: readonly string[] }
          | null
          | undefined;
        if (Array.isArray(accepted?.capabilities)) {
          return accepted.capabilities.includes(MCP_APP_VIEW_PACKAGE_CAPABILITY);
        }
      } catch {
        return false;
      }
      return host.controller.peerSupportsCapability?.(deviceId, MCP_APP_VIEW_PACKAGE_CAPABILITY) === true;
    },
  }),

  remoteDesktopIce: proxyEndpoint<[deviceId: string], DesktopVideoIceConfig>({
    local: (host, deviceId) => host.controller.loadRemoteDesktopIce(deviceId),
  }),
  navigateDeviceSettings: proxyEndpoint<[target: SettingsNavigationTarget], unknown>({
    local: (host, target) => host.controller.invoke(target.deviceId, SETTINGS_NAVIGATE_CHANNEL, [target]),
  }),
  discardUploadedAttachment: proxyEndpoint<[attachment: { path: string }], void>({
    local: (host, attachment) => host.controller.discardUploadedAttachment(attachment),
  }),
  getRunnerMeta: proxyEndpoint<
    [deviceId: string, opts?: { onlyStale?: boolean }],
    RunnerMetaResponse
  >({
    retryOnFailover: true,
    local: (host, deviceId, opts) => {
      subscribeSessions(host, deviceId);
      return host.deviceConfigs.loadPrimaryMeta(deviceId, opts);
    },
  }),
  refreshRunnerPluginsForPicker: proxyEndpoint<[deviceId: string], void>({
    retryOnFailover: true,
    local: (host, deviceId) => {
      subscribeSessions(host, deviceId);
      return host.deviceConfigs.refreshPluginsForPicker(deviceId);
    },
  }),
  refreshRunnerPluginsIfStale: proxyEndpoint<[deviceId: string, maxAgeMs?: number], void>({
    retryOnFailover: true,
    local: (host, deviceId, maxAgeMs) => {
      subscribeSessions(host, deviceId);
      return host.deviceConfigs.refreshPluginsIfStale(deviceId, maxAgeMs);
    },
  }),
  getRunnerWorkdirs: proxyEndpoint<[deviceId: string], string[]>({
    retryOnFailover: true,
    local: (host, deviceId) => host.deviceConfigs.refreshWorkdirs(deviceId),
  }),
  getRunnerProjectOrder: proxyEndpoint<[deviceId: string], NaraProjectOrderSnapshot | null>({
    retryOnFailover: true,
    local: (host, deviceId) => host.deviceConfigs.readProjectOrder(deviceId),
  }),
  getRunnerProjectAliases: proxyEndpoint<[deviceId: string], RunnerProjectAliasesSnapshot | null>({
    retryOnFailover: true,
    local: (host, deviceId) => host.deviceConfigs.refreshProjectAliases(deviceId),
  }),
  getRunnerRemoteCatalogs: proxyEndpoint<[deviceId: string], RunnerRemoteCatalogsResult>({
    retryOnFailover: true,
    local: (host, deviceId) => host.deviceConfigs.refreshRemoteCatalogs(deviceId),
  }),
} as const;

export type HostEndpointMap = typeof HOST_ENDPOINTS;
export type HostEndpointName = keyof HostEndpointMap;

export const HOST_ENDPOINT_NAMES = Object.keys(HOST_ENDPOINTS) as readonly HostEndpointName[];

export const UNSCOPED_HOST_ENDPOINT_NAMES = HOST_ENDPOINT_NAMES.filter(
  (name) => (HOST_ENDPOINTS[name] as TaggedEndpoint<readonly unknown[], unknown>).unscoped === true,
);

function resolveProxyOptions(
  spec: BaseEndpointSpec<unknown[]>,
  args: unknown[],
  timeouts: EndpointTimeoutTable,
): EndpointProxyOptions | undefined {
  const timeoutKey = typeof spec.timeout === 'function' ? spec.timeout(...args) : spec.timeout;
  const timeoutMs = timeoutKey !== undefined ? timeouts[timeoutKey] : undefined;
  if (timeoutMs === undefined && !spec.retryOnFailover) return undefined;
  return {
    ...(spec.retryOnFailover ? { retryOnFailover: true } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  };
}

function resolveInvokeOptions(
  spec: {
    readonly invokeTimeout?: EndpointTimeoutKey;
    readonly invokeOptions?: (...args: [string, ...unknown[]]) => EndpointInvokeOptions | undefined;
  },
  args: [string, ...unknown[]],
  timeouts: EndpointTimeoutTable,
): EndpointInvokeOptions | undefined {
  const custom = spec.invokeOptions?.(...args);
  if (spec.invokeTimeout === undefined) return custom;
  return { timeoutMs: timeouts[spec.invokeTimeout], ...custom };
}

function invokeHostChannel<TContext extends { host: EndpointHost }>(
  spec: {
    readonly channel: string;
    readonly ensureLink?: true;
    readonly invokeTimeout?: EndpointTimeoutKey;
    readonly invokeOptions?: (...args: never[]) => EndpointInvokeOptions | undefined;
    readonly parse?: (raw: unknown, ctx: TContext) => unknown;
    readonly onError?: (err: unknown, ctx: TContext) => unknown;
    readonly after?: (result: unknown, ctx: TContext) => void;
    readonly onFinally?: (ctx: TContext) => void;
  },
  targetId: string,
  payload: unknown[],
  invokeOpts: EndpointInvokeOptions | undefined,
  ctx: TContext,
): Promise<unknown> {
  return (async () => {
    try {
      if (spec.ensureLink) await ctx.host.controller.ensureLink(targetId);
      let result: unknown;
      try {
        const passOpts = spec.invokeOptions !== undefined || invokeOpts !== undefined;
        const raw = passOpts
          ? await ctx.host.controller.invoke(targetId, spec.channel, payload, invokeOpts)
          : await ctx.host.controller.invoke(targetId, spec.channel, payload);
        result = spec.parse ? spec.parse(raw, ctx) : raw;
      } catch (err) {
        if (!spec.onError) throw err;
        result = spec.onError(err, ctx);
      }
      spec.after?.(result, ctx);
      return result;
    } finally {
      spec.onFinally?.(ctx);
    }
  })();
}

function dispatchWithProxy(
  host: EndpointHost,
  name: string,
  args: readonly unknown[],
  localFn: () => Promise<unknown>,
  proxyOpts: EndpointProxyOptions | undefined,
): Promise<unknown> {
  return proxyOpts
    ? host.runOrProxy(name, args, localFn, proxyOpts)
    : host.runOrProxy(name, args, localFn);
}

function resolveProxyMethod<TArgs extends readonly unknown[]>(
  name: string,
  spec: BaseEndpointSpec<TArgs>,
): string {
  return spec.proxyMethod ?? name;
}

export function createEndpointInvoker(
  name: string,
  spec: EndpointSpec,
  timeouts: EndpointTimeoutTable,
): (host: EndpointHost, ...rawArgs: unknown[]) => Promise<unknown> {
  if (spec.kind === 'proxy') {
    return (host, ...rawArgs) => {
      const args = spec.normalizeArgs ? spec.normalizeArgs(...rawArgs) : rawArgs;
      return dispatchWithProxy(
        host,
        resolveProxyMethod(name, spec),
        args,
        () => spec.local(host, ...args),
        resolveProxyOptions(spec, args, timeouts),
      );
    };
  }
  if (spec.kind === 'device') {
    return async (host, ...rawArgs) => {
      const input = rawArgs as [string, ...unknown[]];
      const args = spec.normalizeArgs ? spec.normalizeArgs(...input) : input;
      const [deviceId, ...rest] = args;
      if (!deviceId && spec.emptyDevice) return spec.emptyDevice();
      const payload = spec.payload ? spec.payload(...rest) : rest;
      const invokeOpts = resolveInvokeOptions(spec, args, timeouts);
      const ctx: DeviceCallContext<[string, ...unknown[]]> = { host, deviceId, args };
      return dispatchWithProxy(
        host,
        resolveProxyMethod(name, spec),
        args,
        () => invokeHostChannel(spec, deviceId, payload, invokeOpts, ctx),
        resolveProxyOptions(spec as BaseEndpointSpec<unknown[]>, args, timeouts),
      );
    };
  }
  return async (host, ...rawArgs) => {
    const input = rawArgs as [string, ...unknown[]];
    const args = spec.normalizeArgs ? spec.normalizeArgs(...input) : input;
    const [threadId, ...rest] = args;
    const parsed = parseThreadKey(threadId);
    if (!parsed) {
      if (spec.invalidKey) return spec.invalidKey();
      throw new Error('Invalid thread id');
    }
    if (spec.skip) {
      const skipped = spec.skip(...args);
      if (skipped) return skipped.value;
    }
    const payload = spec.payload ? spec.payload(parsed.sessionId, ...rest) : [parsed.sessionId, ...rest];
    const invokeOpts = resolveInvokeOptions(spec, args, timeouts);
    const ctx: ThreadCallContext<[string, ...unknown[]]> = {
      host,
      threadId,
      executorId: parsed.executorId,
      sessionId: parsed.sessionId,
      args,
    };
    return dispatchWithProxy(
      host,
      resolveProxyMethod(name, spec),
      args,
      () => {
        const guarded = spec.guardLocal?.(ctx);
        return guarded
          ? Promise.resolve(guarded.value)
          : invokeHostChannel(spec, parsed.executorId, payload, invokeOpts, ctx);
      },
      resolveProxyOptions(spec as BaseEndpointSpec<unknown[]>, args, timeouts),
    );
  };
}

export function installHostEndpoints<TTarget extends object>(
  prototype: TTarget,
  getHost: (instance: TTarget) => EndpointHost,
  timeouts: EndpointTimeoutTable,
): void {
  const descriptors: PropertyDescriptorMap = {};
  for (const name of HOST_ENDPOINT_NAMES) {
    const invoke = createEndpointInvoker(name, HOST_ENDPOINTS[name] as EndpointSpec, timeouts);
    descriptors[name] = {
      value(this: TTarget, ...args: unknown[]) {
        return invoke(getHost(this), ...args);
      },
      writable: true,
      configurable: true,
      enumerable: false,
    };
  }
  Object.defineProperties(prototype, descriptors);
}
