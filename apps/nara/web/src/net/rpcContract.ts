import type { PrDetailKind, PrDetails, PrIdentity } from '@cindy/maker-shared';
import type { NaraSerializedAttachment } from '../attachments';
import { translateRuntime } from '../i18n/runtimeBridge';
import type { PendingThreadCreation } from '../pendingThreadCreation';
import type { ThreadPrEntry } from '../prStatus';
import type { UsageOverview } from '../providerUsage';
import type { OlderThreadMessagesResponse, ThreadInputProjection, ThreadsResponse } from '../types';
import {
  HOST_ENDPOINT_NAMES,
  UNSCOPED_HOST_ENDPOINT_NAMES,
  type EndpointRpcSchema,
  type HostEndpointMap,
} from './endpoints';
import type { ExecutorComposerPrefsPatch, ScopePrefsPatch } from './localCache';
import type { ProviderUsageDeviceRead } from './providerUsageRead';
import type {
  AccountScopeTarget,
  ClearThreadAttentionResult,
  CloudAuthContext,
  FullSyncStatePayload,
  LoadOlderThreadMessagesOptions,
  NaraRuntime,
  PeerThreadSubscriptionResult,
  RejoinDeviceResult,
  RemoteMediaBlobResult,
  RemoteMediaRpcOptions,
  SaveExecutorComposerPrefsResult,
  ThreadWorkDetailRef,
  ThreadWorkDetailsResult,
} from './runtimeContract';
import type { RpcEndpoint, RpcHandlerContext, RpcHandlerMap, RpcSchema } from './tabSyncHub';

export type { RpcEndpoint, RpcHandlerContext, RpcHandlerMap, RpcSchema };

const DIRECT_CUSTOM_RPC_METHODS = [
  'setRegion',
  'logout',
  'createThread',
  'getThreadMessages',
  'getThreadInputProjection',
  'switchThreadModel',
  'setThreadPermissionMode',
  'sendMessage',
  'sendQuestionSupplement',
  'abortThread',
  'compactThread',
  'moveQueuedInput',
  'mutateUnsentInput',
  'withdrawQueuedInput',
  'getQueuedInputReceipt',
  'steerQueuedInput',
  'archiveThread',
  'patchThreadMeta',
  'deleteThread',
  'forkThread',
  'deleteMessage',
  'commitRewind',
  'clearThreadContext',
  'manageDevice',
  'readOrcaWorkerProjectSupport',
  'enableOrcaTeam',
  'createOrcaWorker',
  'executeTaskTags',
  'moveThreadToProject',
  'getRunnerProjects',
  'invokeSharedTaskHost',
  'listSchedules',
  'getSchedule',
  'listScheduleRuns',
  'callAnswerPlugin',
  'pauseSchedule',
  'resumeSchedule',
  'runScheduleNow',
  'deleteSchedule',
  'markScheduleRunsRead',
  'markThreadUnread',
  'listRunners',
  'autoRefreshRunnerModels',
  'renameRunner',
  'deleteRunner',
  'getRunnerProjectCatalog',
  'saveRunnerProject',
  'createRunnerDirectory',
  'listSlashCommands',
  'resolveInteraction',
] as const satisfies readonly (keyof NaraRuntime)[];

type DirectCustomRpcMethod = (typeof DIRECT_CUSTOM_RPC_METHODS)[number];

type RuntimeMethodRpcSchema<TKeys extends keyof NaraRuntime> = {
  [K in TKeys]: NaraRuntime[K] extends (...args: infer TArgs) => infer TResult
    ? RpcEndpoint<TArgs, Awaited<TResult>>
    : never;
};

type CustomWireRpcSchema<TFullSync> = {
  getFullSyncState: RpcEndpoint<[], TFullSync>;
  getDiagnosticsAuthContext: RpcEndpoint<
    [opts?: { forceRefresh?: boolean }],
    CloudAuthContext | null
  >;
  logoutScoped: RpcEndpoint<
    [expectedScope: string | null, expectedInvalidationSig?: string | null],
    void
  >;
  listThreads: RpcEndpoint<
    [
      status?: 'active' | 'archived',
      limit?: number,
      executorId?: string | null,
      force?: boolean,
      onlyRunnerIds?: readonly string[] | null,
      expectedScope?: string | null,
    ],
    ThreadsResponse & { accountScope?: string | null }
  >;
  loadOlderThreadMessages: RpcEndpoint<
    [threadId: string, opts?: LoadOlderThreadMessagesOptions],
    OlderThreadMessagesResponse
  >;
  loadThreadWorkDetails: RpcEndpoint<
    [threadId: string, ref: ThreadWorkDetailRef, opts?: { after?: string }],
    ThreadWorkDetailsResult
  >;
  subscribeThreadForPeer: RpcEndpoint<
    [threadId: string, expectedScope?: string | null],
    PeerThreadSubscriptionResult
  >;
  unsubscribeOrphanThread: RpcEndpoint<[threadId: string], null>;
  uploadAttachment: RpcEndpoint<
    [deviceId: string, file: File, opts?: { preserveOriginal?: boolean }],
    NaraSerializedAttachment
  >;
  fetchRemoteMediaBlob: RpcEndpoint<
    [deviceId: string, url: string, opts?: RemoteMediaRpcOptions],
    RemoteMediaBlobResult
  >;
  fetchRemoteMediaBlobBounded: RpcEndpoint<
    [deviceId: string, url: string, opts?: RemoteMediaRpcOptions],
    RemoteMediaBlobResult
  >;
  readProviderUsage: RpcEndpoint<[deviceId: string], ProviderUsageDeviceRead>;
  readUsageOverview: RpcEndpoint<[deviceId: string], UsageOverview | null>;
  getThreadPrStatus: RpcEndpoint<
    [threadId: string, skipStatusFor?: readonly string[], options?: { bypassPrewarm?: boolean }],
    ThreadPrEntry[]
  >;
  getPrDetails: RpcEndpoint<
    [
      threadId: string,
      ref: PrIdentity,
      kinds: readonly PrDetailKind[],
      refresh?: boolean,
      headSha?: string | null,
    ],
    PrDetails
  >;
  clearThreadAttention: RpcEndpoint<[threadKey: string], ClearThreadAttentionResult>;
  clearThreadAttentionGuarded: RpcEndpoint<
    [threadKey: string, expectedCompletionToken?: string | null],
    ClearThreadAttentionResult
  >;
  retryThreadInputErrorGuarded: RpcEndpoint<
    [threadId: string, confirmedRecoveryClientId: string | null, expectedTailRecoveryId?: string],
    ThreadInputProjection | null
  >;
  clearThreadInputErrorGuarded: RpcEndpoint<
    [threadId: string, expectedTailRecoveryId?: string],
    ThreadInputProjection | null
  >;
  rejoinDevice: RpcEndpoint<[expectedScope?: AccountScopeTarget], RejoinDeviceResult>;
  publishPendingCreationsPatch: RpcEndpoint<
    [patch: Record<string, PendingThreadCreation | null>, senderTabId?: string],
    { ok: true }
  >;
  saveScopePrefs: RpcEndpoint<
    [patch: ScopePrefsPatch, expectedScope?: string | null],
    { ok: boolean } | void
  >;
  saveExecutorComposerPrefs: RpcEndpoint<
    [deviceId: string, patch: ExecutorComposerPrefsPatch, expectedScope?: string | null],
    SaveExecutorComposerPrefsResult | void
  >;
};

export type NaraRpcSchema<TFullSync = FullSyncStatePayload> = EndpointRpcSchema<HostEndpointMap> &
  RuntimeMethodRpcSchema<DirectCustomRpcMethod> &
  CustomWireRpcSchema<TFullSync>;

export type NaraRpcMethod = keyof NaraRpcSchema;

const UNSCOPED_AUTH_RPC_METHODS: ReadonlySet<string> = new Set<NaraRpcMethod>([
  'getFullSyncState',
  'setRegion',
  'getDiagnosticsAuthContext',
  ...UNSCOPED_HOST_ENDPOINT_NAMES,
]);

export function isUnscopedAuthRpcMethod(method: string): boolean {
  return UNSCOPED_AUTH_RPC_METHODS.has(method);
}

export function createRpcDispatcher<TSchema extends RpcSchema>(
  handlers: RpcHandlerMap<TSchema>,
): (method: string, args: unknown[], ctx: RpcHandlerContext) => Promise<unknown> {
  return async (method, args, ctx) => {
    if (!Object.prototype.hasOwnProperty.call(handlers, method)) {
      throw Object.assign(new Error(`Unknown cross-tab RPC method: ${method}`), {
        code: 'UNKNOWN_RPC',
      });
    }
    const handler = handlers[method as keyof TSchema];
    return await handler(args as TSchema[keyof TSchema]['args'], ctx);
  };
}

export async function fetchMediaAsBlob(
  fetchRemoteMedia: NaraRuntime['fetchRemoteMedia'],
  deviceId: string,
  url: string,
  opts: RemoteMediaRpcOptions | undefined,
  signal?: AbortSignal,
): Promise<RemoteMediaBlobResult> {
  const res = await fetchRemoteMedia(deviceId, url, { ...opts, signal });
  try {
    const fetched = await fetch(res.url, { signal });
    if (!fetched.ok) {
      throw new Error(`Failed to fetch remote media (${fetched.status})`);
    }
    const blob = await fetched.blob();
    return { blob, mimeType: res.mimeType, size: res.size };
  } finally {
    res.revoke?.();
  }
}

export type SharedNaraRpcMethod = Exclude<
  NaraRpcMethod,
  'getFullSyncState' | 'subscribeThreadForPeer' | 'publishPendingCreationsPatch'
>;

export function createSharedNaraRpcHandlers(
  runtime: NaraRuntime,
): Pick<RpcHandlerMap<NaraRpcSchema>, SharedNaraRpcMethod> {
  const runtimeRecord = runtime as unknown as Record<
    string,
    (...params: readonly unknown[]) => unknown
  >;
  const directHandlers: Record<string, (args: readonly unknown[]) => unknown> = {};
  for (const method of [...HOST_ENDPOINT_NAMES, ...DIRECT_CUSTOM_RPC_METHODS]) {
    directHandlers[method] = (args) => runtimeRecord[method](...args);
  }
  const fetchBlob = (
    [deviceId, url, opts]: NaraRpcSchema['fetchRemoteMediaBlob']['args'],
    ctx: RpcHandlerContext,
  ) =>
    fetchMediaAsBlob(
      runtime.fetchRemoteMedia.bind(runtime),
      deviceId,
      url,
      opts,
      ctx?.signal,
    );

  const rejectLegacyInputRecoveryRpc = () => {
    throw Object.assign(new Error(translateRuntime('account.signOutReloadOtherTabs')), {
      code: 'UNKNOWN_RPC',
    });
  };

  return {
    ...(directHandlers as unknown as Pick<
      RpcHandlerMap<NaraRpcSchema>,
      keyof HostEndpointMap | DirectCustomRpcMethod
    >),
    getDiagnosticsAuthContext: ([opts]) => runtime.getCloudAuthContext(opts),
    logoutScoped: () => runtime.logout(),
    listThreads: ([status, limit, executorId, force, onlyRunnerIds]) =>
      runtime.listThreads(status, limit, executorId, force, onlyRunnerIds),
    loadOlderThreadMessages: ([threadId, opts]) =>
      runtime.loadOlderThreadMessages(threadId, opts ?? {}),
    loadThreadWorkDetails: ([threadId, ref, rpcOpts], ctx) =>
      runtime.loadThreadWorkDetails(threadId, ref, {
        signal: ctx?.signal,
        ...(rpcOpts?.after ? { after: rpcOpts.after } : {}),
      }),
    unsubscribeOrphanThread: async () => null,
    uploadAttachment: ([deviceId, file, rpcOpts], ctx) =>
      runtime.uploadAttachment(deviceId, file, {
        signal: ctx?.signal,
        onProgress: ctx?.onProgress,
        ...(rpcOpts?.preserveOriginal ? { preserveOriginal: true } : {}),
      }),
    fetchRemoteMediaBlob: fetchBlob,
    fetchRemoteMediaBlobBounded: fetchBlob,
    readProviderUsage: ([deviceId], ctx) => runtime.readProviderUsage(deviceId, ctx?.signal),
    readUsageOverview: ([deviceId], ctx) => runtime.readUsageOverview(deviceId, ctx?.signal),
    getThreadPrStatus: ([threadId, skipStatusFor, options], ctx) =>
      options && typeof options === 'object' && options.bypassPrewarm === true
        ? runtime.getThreadPrStatus(
            threadId,
            Array.isArray(skipStatusFor) ? skipStatusFor : [],
            ctx?.signal,
            { bypassPrewarm: true },
          )
        : runtime.getThreadPrStatus(
            threadId,
            Array.isArray(skipStatusFor) ? skipStatusFor : [],
            ctx?.signal,
          ),
    getPrDetails: ([threadId, ref, kinds, refresh, headSha]) =>
      runtime.getPrDetails(
        threadId,
        ref,
        Array.isArray(kinds) ? kinds : [],
        refresh === true,
        typeof headSha === 'string' ? headSha : null,
      ),
    clearThreadAttention: ([threadKey]) => runtime.clearThreadAttention(threadKey, undefined),
    clearThreadAttentionGuarded: ([threadKey, expectedCompletionToken]) =>
      runtime.clearThreadAttention(threadKey, undefined, expectedCompletionToken),
    retryThreadInputError: rejectLegacyInputRecoveryRpc,
    clearThreadInputError: rejectLegacyInputRecoveryRpc,
    retryThreadInputErrorGuarded: ([threadId, confirmedRecoveryClientId, expectedTailRecoveryId]) =>
      runtime.retryThreadInputError(threadId, confirmedRecoveryClientId, expectedTailRecoveryId),
    clearThreadInputErrorGuarded: ([threadId, expectedTailRecoveryId]) =>
      runtime.clearThreadInputError(threadId, expectedTailRecoveryId),
    rejoinDevice: ([expectedScope], ctx) =>
      runtime.rejoinDevice(expectedScope, { signal: ctx?.signal }),
    saveScopePrefs: async ([patch, expectedScope]) => {
      await runtime.saveScopePrefs(patch, expectedScope);
      return { ok: true };
    },
    saveExecutorComposerPrefs: async ([deviceId, patch, expectedScope]) => {
      await runtime.saveExecutorComposerPrefs(deviceId, patch, expectedScope);
      return { ok: true, supportsDirModel: true, supportsDirPermission: true };
    },
  };
}
