import type { AuthRegion, ProviderConfig } from '@cindy/auth-client';
import {
  DEVICE_LINK_CAPABILITY_HISTORY_VIEW_V1,
  DEVICE_REMOTE_SETTINGS_CHANNEL,
  MODEL_FAVORITES_GET,
  ORCA_EXECUTION_DEVICES_CHANNEL,
  PLUGIN_COLLECTION,
  PLUGIN_OAUTH_CHANNEL,
  PR_REFS_CHANGED_CHANNEL,
  PR_STATUS_CHANGED_CHANNEL,
  PROVIDER_SHARE_RECEIVED_CATALOGS_CHANNEL,
  REMOTE_DESKTOP_CHANNEL,
  REMOTE_RESOURCE_CHANGED_CHANNEL,
  REMOTE_RESOURCE_GET_CHANNEL,
  REMOTE_RESOURCE_INVOKE_CHANNEL,
  REMOTE_RESOURCE_LIST_CHANNEL,
  REMOTE_RESOURCE_MANIFEST_CHANNEL,
  SESSION_DELETE_STATUS_CHANNEL,
  SESSION_SYNC_CHANNEL,
  SHARED_TASK_HOST_CHANNEL,
  TASK_MIGRATION_CHANNEL,
  type RemoteActionInvokeRequest,
  type RemoteCollectionListRequest,
  type RemoteDesktopRequest,
  type RemoteResourceGetRequest,
  type SharedTaskHostCommand,
  type Topic,
  type UnsentInputMutation,
} from '@cindy/device-link';
import {
  TASK_TAG_PRESETS,
  parsePushedPrStatusResult,
  prStatusKey,
  type PrIdentity,
  type PrStatusResult,
  type SessionPrRef,
  type TaskTag,
  type TaskTagRequest,
} from '@cindy/maker-shared';
import { readExpectedTailRecoveryId } from '@cindy/maker-shared/agent-input-projection';
import { projectSlashCommandsInText } from '@cindy/maker-shared/composer-palette';
import {
  MCP_APPS_INVOKE,
  MCP_APP_VIEW_PACKAGE_CAPABILITY,
} from '@cindy/maker-shared/mcp-apps';
import {
  DEFAULT_ORCA_COLLABORATION_SETTINGS,
  orcaWorkerSessionTitle,
  type OrcaTeamWorker,
} from '@cindy/maker-shared/orca-team';
import {
  PROJECT_ALIASES_GET_CHANNEL,
  PROJECT_SETTINGS_SET_CHANNEL,
} from '@cindy/maker-shared/project-alias-sync';
import { SIDEBAR_GET_PROJECT_ORDER_CHANNEL } from '@cindy/maker-shared/project-order-sync';
import { RICH_ANSWER_CALL_CHANNEL, type RichCallRequest } from '@cindy/maker-shared/rich-answer';
import {
  SETTINGS_NAVIGATE_CHANNEL,
  type SettingsNavigationTarget,
} from '@cindy/maker-shared/settings-navigation';
import {
  buildUploadedAttachment,
  effectiveUploadMimeType,
  type NaraSerializedAttachment,
} from '../attachments';
import { HISTORY_VIEW_VERSION, type HistoryWorkReference } from '../historyView';
import { deviceManageErrorCode, type DeviceManageCommand } from '../mcpSettings';
import { normalizeAgentKindToHarness } from '../modelPickerPure';
import { attachDeviceListSnapshotMeta } from '../net/browserController';
import { sentMediaPreviewCache, sha256BlobHex } from '../net/browserMedia';
import {
  BrowserNaraRuntime,
  normalizeThreadModelSwitchIntent,
  type BrowserAuthPort,
  type BrowserControllerPort,
  type BrowserLocalCachePort,
  type QueuedMessagePayload,
} from '../net/browserRuntime';
import {
  NaraLocalCache,
  cloneExecutorComposerPrefs,
  mergeExecutorComposerPrefs,
  type CachedAvatarBlobEntry,
  type CachedRunnerMetaEntry,
  type CachedThreadMessagesEntry,
  type CachedThreadsSnapshotEntry,
  type CachedUserPrefEntry,
  type ThreadsSnapshotStatus,
} from '../net/localCache';
import { USAGE_OVERVIEW_CHANNEL } from '../net/providerUsageRead';
import { parsePluginPageActivityPhase } from '../pluginPageActivity';
import { readRemotePush } from '../net/remoteEvents';
import type {
  BrowserControllerEvent,
  NaraRuntime,
  NaraRuntimeEvent,
  RejoinDeviceResult,
} from '../net/runtimeContract';
import { TabConnectionLeader } from '../net/tabLeader';
import type { NaraOrcaTeamWorker } from '../orca';
import { ORCA_WORKER_PROJECT_CONTEXT_CHANNEL } from '../orcaWorkerProject';
import { REGION_PUBLIC_ENDPOINTS } from '../regionEndpoints';
import { compareThreadsByRecency } from '../threadFilters';
import { makeThreadKey } from '../threadKey';
import { getPrPushSeq } from '../threadPrStatusCache';
import { isCompatibleCachedMediaMime, resolvePeerVideoCompat } from '../videoCompat';
import type {
  AuthState,
  BuddyProfile,
  ControllerStatus,
  OrcaCreateWorkerOptions,
  OrcaEnableTeamOptions,
  OrcaUpdateWorkerOptions,
  OrcaWorkerProjectInfo,
  PendingSsoLogin,
  RawMessage,
  RunnerDevice,
  ScheduleRunEntry,
  ThreadMessagesResponse,
  ThreadMetaPatch,
  ThreadsResponse,
  UnifiedSchedule,
  UnifiedThread,
} from '../types';
import { getCurrentBuildVersion, getCurrentRuntimeVersion } from '../versionUpdate';
import type { ConversationSearchRequest } from '@cindy/maker-shared/conversation-search';
import { searchDemoConversations } from './demoConversationSearch';
import { DEMO_CLARA_AVATAR_URL, createDemoBuddySettings } from './demoBuddySettings';
import { createDemoBotGroups } from './demoBotGroups';
import { BOT_GROUP_REMOTE_COLLECTION_ID } from '@cindy/maker-shared/botGroupChat';
import {
  demoFileBinary,
  demoFileMimeType,
  demoFilePdf,
  demoFileText,
  demoMailBannerPng,
} from './demoFiles';
import { DEMO_GHOST_CARDS_SESSION_ID, createDemoGhostCardController } from './demoGhostCards';
import { demoWorkspaceFileText, invokeDemoFileBrowser, invokeDemoGitReview } from './demoWorkspace';
import { seedDemoOutbox } from './demoOutbox';
import { failDemoSendOnce } from './demoSendFailure';
import { createDemoMcpManagement } from './demoMcpManagement';
import { createDemoMcpAppsHost } from './demoMcpApps';
import { createDemoPluginsHost } from './demoPlugins';
import { createDemoPluginOauthHost } from './demoPluginOauth';
import { DEMO_USAGE_PROVIDERS, createDemoUsageInvoke } from './demoProviderUsage';
import { buildDemoProviders } from './demoProviders';
import { applyDemoQueueMove, applyDemoTailRecovery, applyDemoUnsentMutation } from './demoQueue';
import { removeDemoQueuedInput, setDemoQueueEditLock } from './demoQueueEdit';
import { buildDemoSchedules } from './demoSchedules';
import { DEMO_SCHEDULE_CHANNELS, createDemoScheduleEditing } from './demoScheduleEditing';
import { DEMO_SESSION_CONTROL_CHANNELS, createDemoSessionControl } from './demoSessionControl';
import { DAY, HOUR, buildDemoSeed, type DemoScenario, type DemoThreadRecord } from './demoSeed';
import { DEMO_TASK_OPS_CHANNELS, createDemoTaskOps } from './demoTaskOps';
import {
  DEMO_SYSTEM_CARDS_SESSION_ID,
  buildDemoTurnChangeSet,
  createDemoSessionResources,
} from './demoSystemCards';
import {
  DEMO_PR_LIVE_SESSION_ID,
  allDemoPrRefs,
  createDemoPrLiveStory,
  demoPrGithubRead,
  demoPrRefs,
  demoPrStatuses,
  isDemoPrSession,
} from './demoPrStates';
import { demoCommandImage } from './demoCommandImages';
import { createDemoAgents, DEMO_AGENTS_THREAD_ID, DEMO_WORKFLOW_TASK_ID } from './demoAgents';
import {
  DEMO_WORK_DETAILS_SESSION_ID,
  DEMO_WORK_FOLD_SESSION_ID,
  buildDemoHistoryView,
  buildDemoWorkScript,
  demoPrDetailAnswer,
  demoThreadPrEntries,
} from './demoWorkFold';

export type { DemoScenario };

export type DemoNaraRuntime = NaraRuntime & {
  dispose(): void;
  emit(event: NaraRuntimeEvent): void;
  focusDemoWindowDisplay(displayId: string): { id: string; serial: number } | null;
  setOnline(online: boolean): void;
  withdrawQuestion(requestId: string, reason: string): boolean;
};

interface DemoDeviceProjects {
  directories: Array<{ path: string; lastUsedAt: number }>;
  folders: Set<string>;
  aliases: Map<string, string>;
  icons: Map<string, string>;
  muted: Set<string>;
}

const DEMO_USER_ID = 'demo-user-01';
const DEMO_SCOPE = `global:${DEMO_USER_ID}`;

const CONTROLLER_EVENT_TYPES: ReadonlySet<NaraRuntimeEvent['type']> = new Set([
  'status',
  'issue',
  'presence',
  'devices',
  'remote-push',
  'link-closed',
  'log',
  'compat-legacy-online',
]);

const USAGE_CHANNELS: ReadonlySet<string> = new Set([
  'maker:subscription-accounts',
  'maker:usage:xai-subscription',
  'maker:usage:kimi-coding',
  'maker:usage:zhipu-coding-plan',
  USAGE_OVERVIEW_CHANNEL,
]);

const DEMO_AGENTS = [
  { id: 'claude-code', name: 'Claude Code' },
  { id: 'codex', name: 'Codex' },
  { id: 'pi', name: 'Pi' },
];

const DEMO_FAVORITES = [
  { uid: 'demo-fav-opus', providerId: 'anthropic', modelId: 'claude-opus-5-5', agent: 'cc', effort: 'medium' },
  { uid: 'demo-fav-astra', providerId: 'openai', modelId: 'gpt-6.2-astra', agent: 'codex', effort: 'high', fast: true },
];

const DEMO_DISPLAYS = [
  { id: 'demo-1', name: 'Built-in Display', width: 1440, height: 900 },
  { id: 'demo-2', name: 'Studio Display', width: 1920, height: 1080 },
];

function demoError(message: string, props: Record<string, unknown>): Error {
  return Object.assign(new Error(message), props);
}

function demoAbsolutePath(rawPath: string): string {
  const trimmed = rawPath.trim();
  const joined = trimmed.startsWith('/') ? trimmed : `/workspace/${trimmed.replace(/^~\/?/, '')}`;
  return joined.replace(/\/+$/, '') || '/';
}

function basenameOf(dir: string): string {
  return dir.split(/[\\/]/).filter(Boolean).pop() ?? dir;
}

export function parseDemoScenario(search: string): DemoScenario | null {
  const raw = new URLSearchParams(search).get('demo')?.trim().toLowerCase();
  if (!raw || raw === '0' || raw === 'false' || raw === 'off') return null;
  if (raw === 'empty' || raw === 'offline' || raw === 'login' || raw === 'legacy') return raw;
  return 'default';
}

function formatDemoMessages(rec: DemoThreadRecord): RawMessage[] {
  return rec.messages.map((msg, idx) => ({
    ...msg,
    ...(msg.clientId ? {} : msg.id ? { clientId: msg.id } : {}),
    rowid: idx + 1,
    createdAt: typeof msg.createdAt === 'number' ? new Date(msg.createdAt).toISOString() : msg.createdAt,
  }));
}

function serializeSessionRow(rec: DemoThreadRecord): Record<string, unknown> {
  const { thread } = rec;
  const isoUpdated = new Date(thread.updatedAt).toISOString();
  return {
    ...thread,
    id: thread.sessionId,
    createdAt: new Date(thread.createdAt).toISOString(),
    updatedAt: isoUpdated,
    lastActivityAt: isoUpdated,
    providerId: thread.providerId ?? null,
    agentDeviceId: thread.agentDeviceId ?? null,
    effort: thread.effort ?? null,
    fastMode: thread.fastMode ?? false,
    ...(thread.companionId
      ? {
          companion: {
            id: thread.companionId,
            ...(thread.companionRole ? { role: thread.companionRole } : {}),
          },
        }
      : {}),
    _count: { messages: rec.messages.length },
    ...(thread.sideChatCreatedAt !== undefined
      ? { sideChatCreatedAt: new Date(thread.sideChatCreatedAt).toISOString() }
      : {}),
    ...(rec.usage
      ? {
          contextTokens: rec.usage.contextTokens,
          contextWindow: rec.usage.contextWindow,
          totalTokenUsage: rec.usage.totalTokenUsage,
          ...(rec.usage.totalMoney
            ? {
                totalMoney: rec.usage.totalMoney,
                totalCostUsd:
                  rec.usage.totalMoney.currency === 'USD' ? rec.usage.totalMoney.amount : 0,
                ...(rec.usage.totalMoney.approximate ? { totalCostUsdIsApproximate: true } : {}),
              }
            : {}),
        }
      : {}),
  };
}

function serializeOrcaWorker(worker: NaraOrcaTeamWorker): Record<string, unknown> {
  return {
    id: worker.workerId,
    sessionId: worker.sessionId,
    role: worker.role,
    label: worker.label,
    status: worker.status,
    focused: worker.focused,
    modelIdentity: {
      agentKind: worker.agentKind,
      providerId: worker.providerId ?? null,
      modelGroupRouteName: worker.modelGroupRouteName ?? null,
      model: worker.model ?? null,
      effort: worker.effort ?? null,
      agentDeviceId: worker.agentDeviceId ?? null,
    },
    session: { title: worker.title ?? null },
    ...(worker.buddyName ? { bot: { name: worker.buddyName } } : {}),
    ...(worker.executionDevice ? { executionDevice: worker.executionDevice } : {}),
  };
}

function demoWorkerPlacement(
  options: { workingDir?: string; projectPath?: string; workerDialogue?: true; executionDeviceId?: string },
  lead: UnifiedThread,
): Pick<UnifiedThread, 'workingDir' | 'projectDir' | 'projectName'> {
  const remote = Boolean(options.executionDeviceId) && options.executionDeviceId !== lead.executorId;
  if (options.workerDialogue || (remote && !options.workingDir)) {
    return { workingDir: null, projectDir: null, projectName: null };
  }
  if (!options.workingDir) {
    return { workingDir: lead.workingDir, projectDir: lead.projectDir, projectName: lead.projectName };
  }
  const projectDir = options.projectPath ?? options.workingDir;
  return { workingDir: options.workingDir, projectDir, projectName: basenameOf(projectDir) };
}

const DEMO_CLARA_AVATAR_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="#1d6f72"/><stop offset="100%" stop-color="#38a3a5"/></linearGradient></defs><rect width="64" height="64" fill="url(#g)"/><circle cx="32" cy="26" r="11" fill="#ecfeff" fill-opacity="0.92"/><path d="M16 54c2.8-10 9.6-15 16-15s13.2 5 16 15" fill="#ecfeff" fill-opacity="0.92"/></svg>';
const DEMO_USER_AVATAR_URL =
  'data:image/svg+xml;utf8,' +
  encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><defs><linearGradient id="u" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="#334e68"/><stop offset="100%" stop-color="#627d98"/></linearGradient></defs><rect width="64" height="64" fill="url(#u)"/><circle cx="32" cy="25" r="11" fill="#f0f4f8"/><path d="M15 55c3-10.5 10-15.5 17-15.5S46 44.5 49 55" fill="#f0f4f8"/></svg>',
  );

function createDemoAuth(scenario: DemoScenario): BrowserAuthPort {
  let region: AuthRegion = 'global';
  let authenticated = scenario !== 'login';
  const listeners = new Set<(state: AuthState) => void>();

  const getState = (): AuthState => ({
    authenticated,
    region,
    deviceId: 'demo-web-device-01',
    deviceName: `Cindy Web (Demo · ${scenario})`,
    user: authenticated
      ? {
          id: DEMO_USER_ID,
          displayName: 'Alex Chen',
          avatarUrl: DEMO_USER_AVATAR_URL,
          email: 'alex@example.com',
          kind: 'personal',
          orgId: null,
          orgName: `Demo Mode (${scenario})`,
          role: 'owner',
        }
      : null,
    error: null,
  });

  const notify = () => {
    const snap = getState();
    for (const listener of [...listeners]) listener(snap);
  };

  const okLogin = (loginId = 'demo-login', org = 'demo', orgName = 'Demo'): PendingSsoLogin => ({
    loginId,
    org,
    orgName,
    connectionId: 'demo',
    connectionName: 'Demo',
    authorizeUrl: '',
    status: 'ok',
  });

  const signIn = (org = 'demo', orgName = 'Demo'): PendingSsoLogin => {
    authenticated = true;
    notify();
    return okLogin('demo-login', org, orgName);
  };

  return {
    getState,
    getRegion: () => region,
    getPublicEndpoints: () => REGION_PUBLIC_ENDPOINTS[region],
    getAccessToken: async () => null,
    refreshAccessToken: async () => null,
    getRefreshRetryAfterMs: () => 0,
    hasPersistedSession: () => false,
    hasActivePendingLogin: () => false,
    hasRefreshInFlight: () => false,
    waitForRefreshInFlight: async () => false,
    isSessionCachedOnly: () => false,
    hydratePersistedSession: () => null,
    restoreSession: async () => getState(),
    clearLocalSession: () => {
      if (!authenticated) return false;
      authenticated = false;
      notify();
      return true;
    },
    syncRegionFromStorage: (nextRegion) => {
      if (nextRegion) region = nextRegion;
      return region;
    },
    setRegion: async (nextRegion) => {
      region = nextRegion;
      notify();
      return getState();
    },
    getProviders: async (): Promise<ProviderConfig> => ({
      region,
      attribution: region === 'cn' ? 'phone' : 'email',
      email: region !== 'cn',
      phone: region === 'cn',
      social: region === 'cn' ? ['wechat', 'apple'] : ['google', 'apple'],
    }),
    startSocialLogin: async () => signIn(),
    requestVerificationCode: async () => undefined,
    verifyLoginCode: async () => signIn(),
    discoverSso: async (org) => ({
      region,
      orgName: org || 'Demo Org',
      connections: [{ connectionId: 'demo-oidc', connectionName: 'Demo OIDC', protocol: 'oidc' as const }],
    }),
    startSsoLogin: async ({ org }) => signIn(org, org || 'Demo Org'),
    getPendingLogin: (loginId) => okLogin(loginId),
    selectAccount: async (loginId) => okLogin(loginId),
    requestSsoVerificationCode: async () => undefined,
    verifySsoCode: async (loginId) => okLogin(loginId),
    logout: async () => {
      authenticated = false;
      notify();
    },
    onChange: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

function createDemoLocalCache(
  initialSnapshots: readonly CachedThreadsSnapshotEntry[],
  initialMessages: readonly CachedThreadMessagesEntry[],
  scenario: DemoScenario,
): BrowserLocalCachePort {
  const snapshots = new Map(initialSnapshots.map((entry) => [entry.key, entry]));
  const runnerMeta = new Map<string, CachedRunnerMetaEntry>();
  const messages = new Map(initialMessages.map((entry) => [entry.key, entry]));
  const prefs = new Map<string, CachedUserPrefEntry>();
  const avatarBlobs = new Map<string, CachedAvatarBlobEntry>();
  const persistentAvatarCache =
    typeof indexedDB !== 'undefined' && typeof indexedDB.open === 'function'
      ? new NaraLocalCache({
          dbName: `nara_demo_avatar_cache_${scenario}_v1`,
          syncChannelName: `nara_demo_avatar_sync_${scenario}_v1`,
          invalidationStorageKey: `nara_demo_avatar_inv_${scenario}_v1`,
        })
      : null;

  const deleteByScope = (map: Map<string, { scope: string }>, scope: string) => {
    for (const [key, entry] of map) {
      if (entry.scope === scope) map.delete(key);
    }
  };

  const putSnapshot = (scope: string, status: ThreadsSnapshotStatus, data: ThreadsResponse): boolean => {
    const key = `${scope}::${status}`;
    snapshots.set(key, { key, scope, status, data, savedAt: Date.now() });
    return true;
  };

  const putMessages = (scope: string, threadKey: string, data: ThreadMessagesResponse): boolean => {
    const key = `${scope}::${threadKey}`;
    const now = Date.now();
    messages.set(key, { key, scope, threadKey, data, savedAt: now, lastAccessedAt: now });
    return true;
  };

  return {
    onScopeInvalidated: () => () => undefined,
    snapshotInvalidationState: () => ({ globalEpoch: 0, scopeEpochs: new Map(), persistedMap: {} }),
    wasScopeInvalidatedSince: () => false,
    getPersistedInvalidationSignature: () => '',
    getThreadsSnapshot: async (scope, status) => snapshots.get(`${scope}::${status}`) ?? null,
    putThreadsSnapshot: async (scope, status, data) => putSnapshot(scope, status, data),
    scheduleThreadsSnapshotWrite: (scope, status, data, _delayMs, onCommitted) => {
      onCommitted?.(putSnapshot(scope, status, data));
    },
    getRunnerMeta: async (scope, deviceId) => runnerMeta.get(`${scope}::${deviceId}`) ?? null,
    getAllRunnerMeta: async (scope) => [...runnerMeta.values()].filter((entry) => entry.scope === scope),
    putRunnerMeta: async (scope, deviceId, patch) => {
      const key = `${scope}::${deviceId}`;
      const prev = runnerMeta.get(key);
      runnerMeta.set(key, {
        key,
        scope,
        deviceId,
        ...prev,
        ...(patch.meta !== undefined ? { meta: patch.meta } : {}),
        ...(patch.projectAliases !== undefined ? { projectAliases: patch.projectAliases } : {}),
        ...(patch.projectOrder !== undefined ? { projectOrder: patch.projectOrder } : {}),
        ...(patch.recentWorkdirs !== undefined ? { recentWorkdirs: patch.recentWorkdirs } : {}),
        ...(patch.buddies !== undefined ? { buddies: patch.buddies } : {}),
        savedAt: Date.now(),
      });
      return true;
    },
    deleteRunnerMeta: async (scope, deviceId) => runnerMeta.delete(`${scope}::${deviceId}`),
    getThreadMessages: async (scope, threadKey) => messages.get(`${scope}::${threadKey}`) ?? null,
    scheduleThreadMessagesWrite: (scope, threadKey, data, _delayMs, onCommitted) => {
      onCommitted?.(putMessages(scope, threadKey, data));
    },
    touchThreadAccess: async (scope, threadKey) => messages.has(`${scope}::${threadKey}`),
    getOlderThreadHistoryPage: async () => null,
    putOlderThreadHistoryPage: async () => true,
    clearThreadHistoryPages: async () => undefined,
    deleteThreadData: async (scope, threadKey) => {
      messages.delete(`${scope}::${threadKey}`);
    },
    getAllUserPrefs: async (scope) => [...prefs.values()].filter((entry) => entry.scope === scope),
    putScopePrefs: async (scope, patch) => {
      const key = `${scope}::scope`;
      const prev = prefs.get(key)?.scopePrefs;
      const next = { ...(prev ?? {}), updatedAt: Date.now() };
      if (patch.lastExecutorId?.trim()) next.lastExecutorId = patch.lastExecutorId.trim();
      if (patch.lastViewedRoute === null) delete next.lastViewedRoute;
      else if (patch.lastViewedRoute !== undefined) next.lastViewedRoute = { ...patch.lastViewedRoute };
      prefs.set(key, { key, scope, kind: 'scope', scopePrefs: next, savedAt: next.updatedAt });
      return true;
    },
    putExecutorComposerPrefs: async (scope, deviceId, patch) => {
      const key = `${scope}::executor::${deviceId}`;
      const prev = prefs.get(key)?.executorPrefs;
      const next = mergeExecutorComposerPrefs(prev ? cloneExecutorComposerPrefs(prev) : undefined, patch, Date.now());
      prefs.set(key, { key, scope, kind: 'executor', deviceId, executorPrefs: next, savedAt: next.updatedAt });
      return true;
    },
    getAvatarBlob: async (scope, deviceId, url) => {
      if (persistentAvatarCache) {
        return persistentAvatarCache.getAvatarBlob(scope, deviceId, url);
      }
      const entry = avatarBlobs.get(`${scope}::${deviceId}::${url}`);
      return entry && entry.scope === scope ? entry : null;
    },
    getAllAvatarBlobs: async (scope) => {
      if (persistentAvatarCache) {
        return persistentAvatarCache.getAllAvatarBlobs(scope);
      }
      return [...avatarBlobs.values()].filter((entry) => entry.scope === scope);
    },
    putAvatarBlob: async (scope, deviceId, url, payload) => {
      if (persistentAvatarCache) {
        return persistentAvatarCache.putAvatarBlob(scope, deviceId, url, payload);
      }
      const buffer =
        payload.bytes instanceof ArrayBuffer
          ? payload.bytes.slice(0)
          : new Uint8Array(payload.bytes).buffer;
      if (buffer.byteLength <= 0) return false;
      const now = Date.now();
      const key = `${scope}::${deviceId}::${url}`;
      avatarBlobs.set(key, {
        key,
        scope,
        deviceId,
        url,
        bytes: buffer,
        mimeType: payload.mimeType,
        size: buffer.byteLength,
        savedAt: now,
        lastAccessedAt: now,
      });
      return true;
    },
    deleteAvatarBlob: async (scope, deviceId, url) => {
      if (persistentAvatarCache) {
        return persistentAvatarCache.deleteAvatarBlob(scope, deviceId, url);
      }
      return avatarBlobs.delete(`${scope}::${deviceId}::${url}`);
    },
    deleteAvatarBlobsForDevice: async (scope, deviceId) => {
      if (persistentAvatarCache) {
        return persistentAvatarCache.deleteAvatarBlobsForDevice(scope, deviceId);
      }
      let deleted = false;
      for (const [key, entry] of avatarBlobs) {
        if (entry.scope === scope && entry.deviceId === deviceId) {
          avatarBlobs.delete(key);
          deleted = true;
        }
      }
      return deleted;
    },
    touchAvatarAccess: async (scope, deviceId, url) => {
      if (persistentAvatarCache) {
        return persistentAvatarCache.touchAvatarAccess(scope, deviceId, url);
      }
      const key = `${scope}::${deviceId}::${url}`;
      const existing = avatarBlobs.get(key);
      if (!existing || existing.scope !== scope) return false;
      avatarBlobs.set(key, { ...existing, lastAccessedAt: Date.now() });
      return true;
    },
    clearScope: async (scope) => {
      deleteByScope(snapshots, scope);
      deleteByScope(runnerMeta, scope);
      deleteByScope(messages, scope);
      deleteByScope(prefs, scope);
      deleteByScope(avatarBlobs, scope);
      if (persistentAvatarCache) await persistentAvatarCache.clearScope(scope);
    },
    purgeScopeFromStorage: async (scope, shouldDelete) => {
      deleteByScope(snapshots, scope);
      deleteByScope(runnerMeta, scope);
      deleteByScope(messages, scope);
      deleteByScope(prefs, scope);
      deleteByScope(avatarBlobs, scope);
      if (persistentAvatarCache) await persistentAvatarCache.purgeScopeFromStorage(scope, shouldDelete);
    },
    purgeAllFromStorage: async (shouldDelete) => {
      snapshots.clear();
      runnerMeta.clear();
      messages.clear();
      prefs.clear();
      avatarBlobs.clear();
      if (persistentAvatarCache) await persistentAvatarCache.purgeAllFromStorage(shouldDelete);
    },
    flushPendingWrites: async () => undefined,
    dispose: () => {
      persistentAvatarCache?.dispose();
    },
  };
}

function demoProvidersForHost(scenario: DemoScenario, deviceId: string): unknown[] {
  const base = buildDemoProviders(deviceId).map((item) => ({ ...(item as Record<string, unknown>) }));
  if (scenario === 'empty') return base;
  const usageRows = DEMO_USAGE_PROVIDERS[deviceId] ?? [];
  const byId = new Map(base.map((row) => [String(row.id), row]));
  for (const row of usageRows) {
    const id = String(row.id);
    const existing = byId.get(id);
    if (existing) {
      existing.auth = row.auth;
      existing.access = row.access;
    } else {
      base.push({ agents: [], ...row });
    }
  }
  return base;
}

function demoPluginEnginesForHost(scenario: DemoScenario, deviceId: string): unknown[] {
  if (deviceId === 'runner-linux') return [];
  return [
    {
      key: '_ns__local__antigravity:agy',
      ghostId: '_ns__local__antigravity',
      providerId: 'acp-plugin:_ns__local__antigravity:agy',
      name: 'Antigravity',
      ...(scenario !== 'empty' && deviceId === 'runner-studio'
        ? { reportsUsage: true, accounts: { methods: [{ id: 'google', kind: 'browser' }] } }
        : {}),
      availability: { state: 'available' },
      remoteUse: { supported: true, enabled: true },
      models: [
        {
          id: 'gemini-4-neon',
          displayName: 'Gemini 4 Neon',
          description: 'Repo debugging, tool-heavy tasks',
          efforts: ['low', 'medium', 'high'],
          defaultEffort: 'high',
        },
        {
          id: 'claude-sonnet-5-thinking',
          displayName: 'Claude Sonnet 5 (Thinking)',
          description: 'Claude through Antigravity',
          efforts: ['low', 'medium', 'high'],
          defaultEffort: 'medium',
        },
      ],
      permissionModes: [
        { id: 'ask', displayName: 'Default permissions' },
        { id: 'bypassPermissions', displayName: 'Full access' },
      ],
      defaultPermissionMode: 'ask',
    },
  ];
}

function renderDemoFrame(
  display: { name: string; width: number; height: number },
  inputs: number,
  activeWindowDisplayName?: string,
): string | undefined {
  const canvas = document.createElement('canvas');
  canvas.width = display.width / 2;
  canvas.height = display.height / 2;
  const ctx = canvas.getContext('2d');
  if (!ctx) return undefined;
  const sky = ctx.createLinearGradient(0, 0, canvas.width, canvas.height);
  sky.addColorStop(0, '#1e3a5f');
  sky.addColorStop(1, '#6b4e8a');
  ctx.fillStyle = sky;
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = '#ffffffd0';
  ctx.font = '20px system-ui';
  ctx.fillText(`${display.name} · ${inputs} input events`, 32, 48);
  if (activeWindowDisplayName) {
    ctx.fillStyle = '#ffffffa8';
    ctx.font = '15px system-ui';
    ctx.fillText(`Active window: ${activeWindowDisplayName}`, 32, 78);
  }
  return canvas.toDataURL('image/jpeg', 0.7).split(',')[1];
}

function createDemoController(
  scenario: DemoScenario,
  auth: BrowserAuthPort,
  seed: ReturnType<typeof buildDemoSeed>,
  schedSeed: ReturnType<typeof buildDemoSchedules>,
): BrowserControllerPort & {
  emit(event: BrowserControllerEvent): void;
  isEmitting(event: unknown): boolean;
  projectsOf(deviceId: string): DemoDeviceProjects;
  buddiesForSnapshot(now: number): BuddyProfile[];
  focusDemoWindowDisplay(displayId: string): { id: string; serial: number } | null;
  setOnline(online: boolean): void;
  withdrawQuestion(requestId: string, reason: string): boolean;
  dispose(): void;
} {
  const { runners, records, orcaWorkersByLead, logs } = seed;
  let schedules: UnifiedSchedule[] = schedSeed.schedules;
  const { runsByScheduleId } = schedSeed;
  const listeners = new Set<(event: BrowserControllerEvent) => void>();
  const activeTimers = new Map<string, Array<ReturnType<typeof setTimeout>>>();
  const freshSessions = new Set<string>();
  const projectsByDevice = new Map<string, DemoDeviceProjects>();
  const tagsByRunner = new Map<string, TaskTag[]>();
  const sharedTasks = new Map<string, { sharedTaskId: string; title: string }>();
  const prReads = new Map<string, number>();
  const prStatusOverrides = new Map<string, PrStatusResult>();
  const mcpManagement = createDemoMcpManagement();
  const ghostCards = createDemoGhostCardController((devId, ch, payload) =>
    pushRemote(devId, ch, payload),
  );
  const mcpAppsHost = createDemoMcpAppsHost();
  const demoPluginsHost = createDemoPluginsHost({
    region: () => auth.getRegion(),
    userId: DEMO_USER_ID,
    peerDeviceId: 'demo-web-device-01',
    onCollectionChanged: (changedDeviceId) => {
      pushRemote(changedDeviceId, REMOTE_RESOURCE_CHANGED_CHANNEL, {
        collectionId: PLUGIN_COLLECTION,
      });
    },
  });
  const backgroundCommands = new Map<string, Array<Record<string, unknown>>>([
    [
      DEMO_AGENTS_THREAD_ID,
      [{ taskId: DEMO_WORKFLOW_TASK_ID, taskType: 'local_workflow', provider: 'claude-code', title: 'settings-audit' }],
    ],
    [
      'runner-studio::sess-stream',
      [
        {
          taskId: 'demo-bg-dev',
          taskType: 'local_bash',
          provider: 'claude-code',
          backgroundCommandKind: 'service',
          title: 'Nara dev server',
          toolUseId: 'demo-bg-dev',
        },
        {
          taskId: 'demo-bg-watch',
          taskType: 'local_bash',
          provider: 'claude-code',
          backgroundCommandKind: 'work',
          toolUseId: 'demo-bg-watch',
        },
      ],
    ],
  ]);
  let desktop: {
    lease: string;
    display: (typeof DEMO_DISPLAYS)[number];
    activeWindowDisplayId: string;
    windowSerial: number;
    pendingWindowHint: { id: string; serial: number; expiresAt: number } | null;
    inputs: number;
  } | null = null;
  let nextSeq = 1;

  const projectsOf = (deviceId: string): DemoDeviceProjects => {
    let state = projectsByDevice.get(deviceId);
    if (!state) {
      const listed =
        deviceId === 'runner-linux'
          ? ['/workspace/cindy', '/workspace/runcindy-docs']
          : ['/workspace/cindy', '/workspace/design-system', '/workspace/runcindy-docs'];
      state = {
        directories: listed.map((dir, index) => ({ path: dir, lastUsedAt: Date.now() - index * DAY })),
        folders: new Set([
          ...listed,
          '/workspace/caocao-3d',
          '/workspace/playground',
          '/workspace/playground/sketches',
          '/workspace/notes',
          ...(deviceId === 'runner-studio'
            ? [
                '/workspace/cindy/.worktrees',
                '/workspace/cindy/.worktrees/nara-ui-polish',
                '/workspace/cindy/.worktrees/ws-reconnect',
              ]
            : []),
        ]),
        aliases: new Map(deviceId === 'runner-studio' ? [['/workspace/runcindy-docs', 'RunCindy docs']] : []),
        icons: new Map(
          deviceId === 'runner-studio'
            ? [
                ['/workspace/cindy', 'symbol:Sparkles:purple'],
                ['/workspace/design-system', 'symbol:Palette:pink'],
                ['/workspace/caocao-3d', '🐎'],
              ]
            : deviceId === 'runner-mini'
              ? [['/workspace/design-system', 'text:WW:teal']]
              : [],
        ),
        muted: new Set(),
      };
      projectsByDevice.set(deviceId, state);
    }
    return state;
  };

  const aliasesPayload = (deviceId: string, createdProjectKey?: string) => {
    const state = projectsOf(deviceId);
    return {
      platform: deviceId === 'runner-linux' ? 'linux' : 'darwin',
      settingsSupported: true,
      settingsVersion: 10,
      creationRoot: '/workspace',
      ownerStamp: { dataOwnerId: DEMO_USER_ID, ownerGeneration: 1 },
      aliases: [...state.aliases].map(([dir, alias]) => ({ projectKey: `local:${dir}`, alias })),
      icons: Object.fromEntries([...state.icons].map(([dir, icon]) => [`local:${dir}`, icon])),
      mutedProjects: [...state.muted].map((dir) => `local:${dir}`),
      ...(createdProjectKey ? { createdProjectKey } : {}),
    };
  };

  const tagsOf = (executorId: string): TaskTag[] => {
    let list = tagsByRunner.get(executorId);
    if (!list) {
      list = TASK_TAG_PRESETS.map((preset, idx) => ({
        id: preset.id,
        name: preset.name,
        color: preset.color,
        favoriteOrder: idx,
        sortOrder: idx,
        revision: 1,
      }));
      tagsByRunner.set(executorId, list);
    }
    return list;
  };

  let currentOutgoing: BrowserControllerEvent | null = null;
  const emit = (event: BrowserControllerEvent) => {
    let outgoing = event;
    let pendingDemoPrPush: { deviceId: string; status: PrStatusResult; seqBefore: number } | null =
      null;
    if (event.type === 'remote-push' && event.data && typeof event.data === 'object') {
      const data = { ...(event.data as Record<string, unknown>) };
      const channel = typeof data.channel === 'string' ? data.channel : '';
      const deviceId = typeof data.deviceId === 'string' ? data.deviceId : '';
      if (channel === PR_STATUS_CHANGED_CHANNEL || channel === PR_REFS_CHANGED_CHANNEL) {
        const authState = auth.getState();
        if (!('ownerStamp' in data) && authState.authenticated && authState.user?.id) {
          data.ownerStamp = { dataOwnerId: authState.user.id, ownerGeneration: 1 };
        }
        if (channel === PR_STATUS_CHANGED_CHANNEL && deviceId) {
          const parsedStatus = parsePushedPrStatusResult(data.payload);
          if (parsedStatus) {
            pendingDemoPrPush = {
              deviceId,
              status: parsedStatus,
              seqBefore: getPrPushSeq(),
            };
          }
        }
      }
      outgoing = { ...event, data };
      const push = readRemotePush(data);
      if (push?.kind === 'input-projection') {
        const rec = records.get(push.threadId);
        if (rec) rec.inputProjection = push.rawPayload;
      }
      if (push?.kind === 'session-patched' && push.threadId) {
        const phase = parsePluginPageActivityPhase(push.patch?.pluginPageActivityPhase);
        const rec = records.get(push.threadId);
        if (rec && phase) rec.thread = { ...rec.thread, pluginPageActivityPhase: phase };
      }
    }
    const prev = currentOutgoing;
    currentOutgoing = outgoing;
    try {
      for (const listener of [...listeners]) listener(outgoing);
    } finally {
      currentOutgoing = prev;
    }
    if (pendingDemoPrPush && getPrPushSeq() !== pendingDemoPrPush.seqBefore) {
      prStatusOverrides.set(
        `${pendingDemoPrPush.deviceId}\0${prStatusKey(pendingDemoPrPush.status)}`,
        pendingDemoPrPush.status,
      );
      if (pendingDemoPrPush.deviceId === 'runner-studio') {
        ghostCards.applyPrStatus(pendingDemoPrPush.status);
      }
    }
  };

  const pushRemote = (deviceId: string, channel: string, payload: unknown) => {
    emit({ type: 'remote-push', data: { deviceId, channel, payload } });
  };

  const prLiveStory = createDemoPrLiveStory((status) =>
    pushRemote('runner-studio', PR_STATUS_CHANGED_CHANNEL, status),
  );

  const pluginOauthHost = createDemoPluginOauthHost({
    records,
    peerDeviceId: 'demo-web-device-01',
    userId: DEMO_USER_ID,
    region: () => auth.getRegion(),
    pushRemote,
  });

  const buddySettings = createDemoBuddySettings(
    scenario,
    Date.now(),
    (deviceId) => {
      pushRemote(deviceId, REMOTE_RESOURCE_CHANGED_CHANNEL, { collectionId: 'teammates' });
    },
    (deviceId, botId, sessionIds, options) => {
      const idSet = new Set(sessionIds);
      const keepLocalProject = options?.keepLocalProject === true;
      const retainHistory = keepLocalProject || options?.retainHistory === true;
      let retainedDir: string | null = null;
      if (keepLocalProject) {
        const baseSlug =
          (options?.botName || botId)
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, '-')
            .replace(/^-+|-+$/g, '') || botId;
        const state = projectsOf(deviceId);
        for (let suffix = 1; suffix <= 1000; suffix += 1) {
          const candidate =
            suffix === 1 ? `/workspace/${baseSlug}` : `/workspace/${baseSlug}-${suffix}`;
          if (
            !state.folders.has(candidate) &&
            !state.directories.some((entry) => entry.path === candidate)
          ) {
            retainedDir = candidate;
            break;
          }
        }
        if (retainedDir) {
          state.folders.add(retainedDir);
          state.directories.unshift({ path: retainedDir, lastUsedAt: Date.now() });
          if (options?.botName && basenameOf(retainedDir) !== options.botName) {
            state.aliases.set(retainedDir, options.botName);
          }
        }
      }
      for (const [threadKey, rec] of [...records.entries()]) {
        if (
          rec.thread.executorId === deviceId &&
          (rec.thread.companionId === botId || idSet.has(rec.thread.sessionId))
        ) {
          if (retainHistory) {
            rec.thread.status = 'archived';
            rec.thread.isBuddyThread = false;
            rec.thread.companionId = null;
            rec.thread.companionRole = null;
            rec.thread.source = 'desktop';
            if (retainedDir) {
              rec.thread.workingDir = retainedDir;
              rec.thread.projectDir = retainedDir;
              rec.thread.projectName = options?.botName || basenameOf(retainedDir);
            }
          } else {
            records.delete(threadKey);
          }
        }
      }
    },
    (deviceId, botId, sessionId, name, ready) => {
      const base =
        records.get('runner-studio::sess-buddy-cindy-main') ??
        buildDemoSeed('default', Date.now()).records.get('runner-studio::sess-buddy-cindy-main');
      if (!base) return;
      const id = makeThreadKey(deviceId, sessionId),
        at = Date.now();
      const greeting = ready ? '👋 ' + name : '';
      const message: RawMessage = {
        id: 'welcome-' + botId,
        role: 'assistant',
        content: greeting,
        createdAt: at,
      };
      const existing = records.get(id);
      if (existing) {
        if (ready) {
          existing.messages.push(message);
          existing.thread.preview = greeting;
          existing.thread.updatedAt = at;
          existing.thread.needsYou = true;
          pushRemote(deviceId, 'local-db:messages:created', { sessionId, message });
        }
        return;
      }
      records.set(id, {
        thread: {
          ...base.thread,
          id,
          sessionId,
          executorId: deviceId,
          executorName: runners.find((r) => r.deviceId === deviceId)?.name ?? deviceId,
          companionId: botId,
          title: name,
          preview: greeting,
          needsYou: ready,
          workingDir: null,
          projectDir: null,
          projectName: null,
          createdAt: at,
          updatedAt: at,
        },
        inTurn: false,
        pendingInteractions: [],
        messages: ready ? [message] : [],
      });
    },
  );
  const demoSessionResources = createDemoSessionResources((deviceId, collectionId, ref) => {
    pushRemote(deviceId, REMOTE_RESOURCE_CHANGED_CHANNEL, {
      collectionId,
      resourceRefs: [ref],
    });
  });
  const demoBotGroups = createDemoBotGroups(
    scenario,
    (deviceId, groupId) => {
      pushRemote(deviceId, REMOTE_RESOURCE_CHANGED_CHANNEL, {
        collectionId: BOT_GROUP_REMOTE_COLLECTION_ID,
        resourceRefs: [
          {
            collectionId: BOT_GROUP_REMOTE_COLLECTION_ID,
            kind: 'bot-group',
            id: groupId,
          },
        ],
      });
    },
    buddySettings.listRawBots,
  );
  let demoTurnChangeSet = buildDemoTurnChangeSet(Date.now());

  const clearThreadTimers = (threadId: string) => {
    const timers = activeTimers.get(threadId);
    if (!timers) return;
    for (const id of timers) clearTimeout(id);
    activeTimers.delete(threadId);
  };

  const clearAllTimers = () => {
    for (const threadId of [...activeTimers.keys()]) clearThreadTimers(threadId);
    demoBotGroups.dispose();
    prLiveStory.stop();
  };

  const scheduleGenerationTicks = (rec: DemoThreadRecord, timers: Array<ReturnType<typeof setTimeout>>) => {
    const { executorId, sessionId } = rec.thread;
    const startedAt = Date.now();
    let tick = 0;
    let outputTokens = 0;
    let slot = 0;
    const emitTick = () => {
      if (!rec.inTurn) return;
      tick += 1;
      const elapsedMs = Date.now() - startedAt;
      const rate = 42 + 9 * Math.sin(tick / 3) + (tick % 5) * 0.7;
      outputTokens += Math.round(rate);
      const average = (outputTokens * 1000) / Math.max(1, elapsedMs);
      pushRemote(executorId, 'maker:event', {
        sessionId,
        event: {
          type: 'status',
          data: {
            status: 'Generating...',
            isRunning: true,
            tokenUsage: 18_400 + outputTokens,
            outputTokens,
            generationDurationMs: elapsedMs,
            generationActive: true,
            generationReliable: true,
            tokenSpeed: {
              rate,
              average,
              tokens: outputTokens,
              elapsedMs,
              streaming: true,
              measurement: {
                latest: { kind: 'stream', rate, atMs: elapsedMs, measuredAt: Date.now() },
                average,
              },
            },
          },
        },
      });
      timers[slot] = setTimeout(emitTick, 1000);
    };
    slot = timers.push(setTimeout(emitTick, 600)) - 1;
  };

  const startLiveStreamIfRunning = (threadId: string) => {
    const rec = records.get(threadId);
    if (!rec?.inTurn || activeTimers.has(threadId)) return;
    const { executorId, sessionId } = rec.thread;
    const persistId = `demo-live-${Date.now()}`;
    const timers: Array<ReturnType<typeof setTimeout>> = [];
    activeTimers.set(threadId, timers);
    scheduleGenerationTicks(rec, timers);
    if (!rec.liveStream) return;
    const { thinking, tool, chunks } = rec.liveStream;
    timers.push(
      setTimeout(() => {
        pushRemote(executorId, 'maker:event', {
          sessionId,
          persistId,
          event: { type: 'thinking', data: { text: thinking, isFullText: true } },
        });
      }, 150),
      setTimeout(() => {
        pushRemote(executorId, 'maker:event', {
          sessionId,
          persistId,
          event: { type: 'tool_use', data: { name: tool.name, input: tool.input } },
        });
      }, 320),
      ...chunks.map((chunk, idx) =>
        setTimeout(() => {
          pushRemote(executorId, 'maker:event', {
            sessionId,
            persistId,
            event: { type: 'text', data: { text: chunk } },
          });
        }, 500 + idx * 240),
      ),
    );
  };

  const playWorkScript = (threadId: string, rec: DemoThreadRecord) => {
    const { executorId, sessionId } = rec.thread;
    const { steps, totalMs } = buildDemoWorkScript(String(nextSeq++));
    const timers = steps.map((step) =>
      setTimeout(() => {
        const message: RawMessage = { ...step.message, createdAt: Date.now() };
        rec.messages.push(message);
        pushRemote(executorId, 'local-db:messages:created', { sessionId, message });
        if (sessionId === DEMO_WORK_DETAILS_SESSION_ID) {
          pushRemote(executorId, 'maker:history-view-changed', { sessionId });
        }
      }, step.afterMs),
    );
    timers.push(
      setTimeout(() => {
        rec.thread.running = false;
        rec.thread.updatedAt = Date.now();
        rec.inTurn = false;
        pushRemote(executorId, 'local-db:sessions:activity', { sessionId, phase: 'completed' });
        pushRemote(executorId, 'maker:event', { sessionId, event: { type: 'done', data: {} } });
      }, totalMs + 200),
    );
    scheduleGenerationTicks(rec, timers);
    activeTimers.set(threadId, timers);
  };

  const emitModelPatch = (rec: DemoThreadRecord) => {
    pushRemote(rec.thread.executorId, 'local-db:sessions:patched', {
      sessionId: rec.thread.sessionId,
      patch: {
        agentKind: rec.thread.agentKind,
        model: rec.thread.model,
        providerId: rec.thread.providerId ?? null,
        effort: rec.thread.effort ?? null,
        fastMode: rec.thread.fastMode ?? false,
        agentSwitchIntent: null,
      },
    });
  };

  const restoreArchivedDemoThreadOnSend = (rec: DemoThreadRecord): boolean => {
    if (
      rec.thread.status !== 'archived' ||
      rec.thread.orcaRole === 'worker' ||
      rec.thread.isBuddyThread ||
      rec.thread.orcaRemoteLead != null
    ) {
      return false;
    }
    rec.thread.status = 'active';
    rec.thread.archivedAt = null;
    return true;
  };

  const handleEnqueue = (deviceId: string, sessionId: string, queued: QueuedMessagePayload, mode: 'enqueue' | 'steer') => {
    const threadId = makeThreadKey(deviceId, sessionId);
    const rec = records.get(threadId);
    if (!rec) return null;
    const now = Date.now();
    const text = queued.text ?? '';
    const files = queued.files ?? [];
    failDemoSendOnce(queued.clientId, text);
    if (freshSessions.delete(threadId)) {
      const displayPrompt =
        text && queued.chatMessage.slashCommandRanges?.length
          ? projectSlashCommandsInText(text, queued.chatMessage.slashCommandRanges)
          : text;
      const fallbackTitle = displayPrompt || files[0]?.name || 'New demo thread';
      rec.thread.title = fallbackTitle.slice(0, 64);
      rec.thread.preview = fallbackTitle.slice(0, 140);
      rec.thread.updatedAt = now;
      rec.messages.push(
        {
          id: `msg-user-${nextSeq++}`,
          clientId: queued.clientId,
          role: 'user',
          content: queued.persistedContent,
          createdAt: now,
        },
        {
          id: `msg-asst-${nextSeq++}`,
          role: 'assistant',
          content: `已在 **Demo 模式** 下创建会话 \`${sessionId}\`（目录：\`${rec.thread.workingDir ?? ''}\`，引擎：\`${rec.thread.agentKind ?? 'claude-code'}\`${files.length > 0 ? `，附件：${files.length} 个` : ''}）。你可以继续发送消息体验流式输出效果。`,
          createdAt: now + 500,
        },
      );
      return null;
    }

    const userMsg: RawMessage = {
      id: `msg-user-${nextSeq++}`,
      clientId: queued.clientId,
      role: 'user',
      content: queued.persistedContent,
      createdAt: now,
    };
    rec.messages.push(userMsg);
    const restoredFromArchive = restoreArchivedDemoThreadOnSend(rec);
    rec.thread.preview = (text || files.map((file) => file.name).join(', ')).slice(0, 140);
    rec.thread.updatedAt = now;
    rec.thread.running = true;
    delete rec.thread.runningActivityAt;
    delete rec.thread.autoRunStartedAtMs;
    rec.thread.unreadAttention = false;
    rec.thread.activityCompletionToken = null;
    rec.thread.needsYou = rec.thread.pendingInteractionCount > 0;
    if (!rec.thread.needsYou && rec.thread.waitingOn === 'user') rec.thread.waitingOn = 'none';
    rec.inTurn = true;
    const isoNow = new Date(now).toISOString();
    const appliedIntent = rec.pendingModelIntent ?? null;
    if (appliedIntent) {
      rec.pendingModelIntent = null;
      rec.thread.agentKind = appliedIntent.targetAgentKind === 'claude-code' ? 'cc' : appliedIntent.targetAgentKind;
      rec.thread.model = appliedIntent.model;
      rec.thread.providerId = appliedIntent.providerId;
      rec.thread.effort = appliedIntent.effort ?? null;
      rec.thread.fastMode = appliedIntent.fastMode ?? false;
      if (appliedIntent.agentDeviceId !== undefined) rec.thread.agentDeviceId = appliedIntent.agentDeviceId;
    }
    pushRemote(deviceId, 'local-db:sessions:patched', {
      sessionId,
      patch: {
        ...(restoredFromArchive ? { status: 'active', archivedAt: null } : {}),
        lastActivityAt: isoNow,
        userSendAt: isoNow,
        updatedAt: isoNow,
        ...(appliedIntent
          ? {
              agentKind: rec.thread.agentKind,
              model: rec.thread.model,
              providerId: rec.thread.providerId ?? null,
              effort: rec.thread.effort ?? null,
              fastMode: rec.thread.fastMode ?? false,
              agentSwitchIntent: null,
            }
          : {}),
      },
    });
    pushRemote(deviceId, 'local-db:messages:created', { sessionId, message: userMsg });
    pushRemote(deviceId, 'local-db:sessions:activity', { sessionId, phase: 'running' });

    clearThreadTimers(threadId);
    if (sessionId === DEMO_WORK_FOLD_SESSION_ID || sessionId === DEMO_WORK_DETAILS_SESSION_ID) {
      playWorkScript(threadId, rec);
      return null;
    }
    const persistId = `demo-reply-${nextSeq++}`;
    const replyChunks = [
      `已收到你的消息（mode: \`${mode}\`）：\n\n> ${text}\n\n`,
      '这是 **Demo 预览模式** 下的模拟流式回复，用来快速验证消息排版、滚动跟随与停止按钮状态。',
    ];
    activeTimers.set(threadId, [
      setTimeout(() => {
        pushRemote(deviceId, 'maker:event', {
          sessionId,
          persistId,
          event: { type: 'thinking', data: { text: 'Drafting a simulated streaming reply for UI verification…', isFullText: true } },
        });
      }, 120),
      ...replyChunks.map((chunk, idx) =>
        setTimeout(() => {
          pushRemote(deviceId, 'maker:event', {
            sessionId,
            persistId,
            event: { type: 'text', data: { text: chunk } },
          });
        }, 300 + idx * 280),
      ),
      setTimeout(() => {
        const completedAt = Date.now();
        const finalMsg: RawMessage = {
          id: persistId,
          clientId: persistId,
          role: 'assistant',
          content: replyChunks.join(''),
          createdAt: completedAt,
        };
        rec.messages.push(finalMsg);
        rec.thread.running = false;
        rec.thread.updatedAt = completedAt;
        rec.inTurn = false;
        buddySettings.recordReply(deviceId, sessionId, completedAt);
        const isoCompleted = new Date(completedAt).toISOString();
        pushRemote(deviceId, 'local-db:sessions:patched', {
          sessionId,
          patch: { lastActivityAt: isoCompleted, updatedAt: isoCompleted },
        });
        pushRemote(deviceId, 'local-db:messages:created', { sessionId, message: finalMsg });
        pushRemote(deviceId, 'local-db:sessions:activity', { sessionId, phase: 'completed' });
        pushRemote(deviceId, 'maker:event', { sessionId, persistId, event: { type: 'done', data: {} } });
      }, 1050),
    ]);
    return null;
  };

  const spawnOrcaWorker = (
    leadThreadId: string,
    options: {
      role: string;
      label?: string;
      agent: 'claude-code' | 'codex' | 'pi' | 'acp';
      model?: string;
      providerId?: string;
      effort?: string;
      fast?: boolean | 'ultrafast';
      task?: string;
      executionDeviceId?: string;
      workingDir?: string;
      projectPath?: string;
      workerDialogue?: true;
    },
    replaceExisting: boolean,
  ) => {
    const leadRec = records.get(leadThreadId);
    if (!leadRec) throw new Error('Thread not found');
    const seq = nextSeq++;
    const workerId = `w-demo-${seq}`;
    const workerSessionId = `sess-orca-w-${seq}`;
    const targetExecutorId = options.executionDeviceId || leadRec.thread.executorId;
    const targetRunner = runners.find((r) => r.deviceId === targetExecutorId);
    const workerThreadKey = makeThreadKey(targetExecutorId, workerSessionId);
    const workerAgent = options.agent === 'acp' ? 'claude-code' : options.agent;
    const isRemote = targetExecutorId !== leadRec.thread.executorId;
    const trimmedTask = options.task?.trim() || '';
    const now = Date.now();
    const worker: OrcaTeamWorker = {
      workerId,
      sessionId: workerSessionId,
      role: options.role,
      label: options.label ?? null,
      status: trimmedTask ? 'running' : 'idle',
      focused: true,
      agentKind: workerAgent,
      model: options.model ?? leadRec.thread.model ?? 'claude-opus-5-5',
      effort: options.effort ?? leadRec.thread.effort ?? 'high',
      title: orcaWorkerSessionTitle(options.role, options.label ?? options.role),
      ...(isRemote
        ? {
            executionDevice: {
              deviceId: targetExecutorId,
              remoteSessionId: workerSessionId,
              deviceName: targetRunner?.name ?? targetExecutorId,
              reachable: targetRunner?.online ?? true,
            },
          }
        : {}),
    };
    records.set(workerThreadKey, {
      thread: {
        id: workerThreadKey,
        sessionId: workerSessionId,
        executorId: targetExecutorId,
        executorName: targetRunner?.name ?? leadRec.thread.executorName,
        executorOnline: targetRunner?.online ?? leadRec.thread.executorOnline,
        title: worker.title ?? orcaWorkerSessionTitle(options.role, options.label ?? options.role),
        preview: trimmedTask || null,
        ...demoWorkerPlacement(options, leadRec.thread),
        agentKind: options.agent,
        model: worker.model,
        providerId: options.providerId ?? leadRec.thread.providerId ?? null,
        effort: worker.effort,
        fastMode: options.fast ?? false,
        source: 'orca',
        orcaRole: isRemote ? null : 'worker',
        orcaLeadSessionId: isRemote ? null : leadRec.thread.sessionId,
        orcaRemoteLead: isRemote
          ? {
              leadDeviceId: leadRec.thread.executorId,
              leadDeviceName: leadRec.thread.executorName,
              leadSessionId: leadRec.thread.sessionId,
              leadTitle: leadRec.thread.title,
              workerLabel: options.label,
              releasedAt: null,
            }
          : null,
        status: 'active',
        pinned: false,
        running: worker.status === 'running',
        needsYou: false,
        waitingOn: 'none',
        pendingInteractionCount: 0,
        createdAt: now,
        updatedAt: now,
      },
      messages: trimmedTask ? [{ id: `m-orca-init-${seq}`, role: 'user', content: trimmedTask, createdAt: now }] : [],
      pendingInteractions: [],
      inTurn: worker.status === 'running',
    });
    const nextList = replaceExisting
      ? [worker]
      : [...(orcaWorkersByLead.get(leadThreadId) ?? []).map((w) => ({ ...w, focused: false })), worker];
    orcaWorkersByLead.set(leadThreadId, nextList);
    if (replaceExisting) leadRec.thread = { ...leadRec.thread, orcaRole: 'lead' };
    return {
      workerId,
      workerSessionId,
      softLimitExceeded: nextList.length > DEFAULT_ORCA_COLLABORATION_SETTINGS.workerSoftLimit,
    };
  };

  const workerProjectInfo = (deviceId: string, directory: string): OrcaWorkerProjectInfo => {
    const exists = directory === '/' || directory === '/workspace' || projectsOf(deviceId).folders.has(directory);
    return { directory, baseRepo: exists ? directory : null, exists };
  };

  const activeWindowHint = (): { id: string; serial: number } | null => {
    const hint = desktop?.pendingWindowHint;
    if (!desktop || !hint) return null;
    if (Date.now() >= hint.expiresAt || hint.id === desktop.display.id) {
      desktop.pendingWindowHint = null;
      return null;
    }
    return { id: hint.id, serial: hint.serial };
  };

  const focusDemoWindowDisplay = (displayId: string): { id: string; serial: number } | null => {
    if (!desktop || !DEMO_DISPLAYS.some((d) => d.id === displayId)) return null;
    desktop.activeWindowDisplayId = displayId;
    const serial = ++desktop.windowSerial;
    if (desktop.display.id === displayId) {
      desktop.pendingWindowHint = null;
      return { id: displayId, serial };
    }
    desktop.pendingWindowHint = { id: displayId, serial, expiresAt: Date.now() + 5000 };
    return { id: displayId, serial };
  };

  const handleRemoteDesktop = async (deviceId: string, request: RemoteDesktopRequest): Promise<unknown> => {
    if (request.op === 'privacyScreen') await new Promise((resolve) => setTimeout(resolve, 1200));
    switch (request.op) {
      case 'capabilities':
        return {
          version: 1,
          enabled: true,
          canControl: true,
          autoControl: true,
          automaticReconnect: true,
          connectionTakeover: true,
          lockOnExit: true,
          idleLock: true,
          privacyScreen: true,
          handoffWindow: true,
          windowDisplay: true,
          platform: runners.find((runner) => runner.deviceId === deviceId)?.platform ?? 'darwin',
          displays: DEMO_DISPLAYS,
        };
      case 'start': {
        const display = DEMO_DISPLAYS.find((d) => d.id === request.displayId) ?? DEMO_DISPLAYS[0]!;
        desktop = {
          lease: `demo-${Date.now()}`,
          display,
          activeWindowDisplayId: display.id,
          windowSerial: 0,
          pendingWindowHint: null,
          inputs: 0,
        };
        return {
          lease: desktop.lease,
          display,
          controlling: true,
          ...(request.handoff ? { window: { app: 'Chrome' } } : {}),
        };
      }
      case 'switchDisplay': {
        if (!desktop || desktop.lease !== request.lease) {
          throw demoError('[IPC_ERROR] DESKTOP_LEASE_EXPIRED', { code: 'IPC_ERROR' });
        }
        const nextDisplay = DEMO_DISPLAYS.find((d) => d.id === request.displayId);
        if (!nextDisplay) {
          throw demoError('[IPC_ERROR] DESKTOP_DISPLAY_BUSY', { code: 'IPC_ERROR' });
        }
        const hint = activeWindowHint();
        if (
          request.serial !== undefined &&
          (hint?.serial !== request.serial || hint.id !== request.displayId)
        ) {
          return null;
        }
        desktop.display = nextDisplay;
        if (request.serial !== undefined) {
          desktop.activeWindowDisplayId = nextDisplay.id;
        }
        desktop.pendingWindowHint = null;
        return {
          lease: desktop.lease,
          display: nextDisplay,
          controlling: true,
          videoKept: false,
        };
      }
      case 'moveWindowHere': {
        if (!desktop || desktop.lease !== request.lease) {
          throw demoError('[IPC_ERROR] DESKTOP_LEASE_EXPIRED', { code: 'IPC_ERROR' });
        }
        desktop.activeWindowDisplayId = desktop.display.id;
        desktop.pendingWindowHint = null;
        return { moved: true };
      }
      case 'heartbeat': {
        if (!desktop || desktop.lease !== request.lease) {
          throw demoError('[IPC_ERROR] DESKTOP_LEASE_EXPIRED', { code: 'IPC_ERROR' });
        }
        const hint = activeWindowHint();
        return {
          controlling: true,
          ...(hint ? { windowDisplay: hint } : {}),
        };
      }
      case 'control':
        return { controlling: true };
      case 'input':
        if (desktop) {
          desktop.inputs += request.events.length;
          if (request.events.some((event) => event.kind !== 'move' && event.kind !== 'release')) {
            desktop.pendingWindowHint = null;
          }
        }
        return { ok: true };
      case 'frame': {
        const activeWindowDisplay = desktop
          ? DEMO_DISPLAYS.find((d) => d.id === desktop!.activeWindowDisplayId)?.name
          : undefined;
        return { jpeg: desktop ? renderDemoFrame(desktop.display, desktop.inputs, activeWindowDisplay) : null };
      }
      case 'stop':
        desktop = null;
        return { ok: true };
      case 'viewerHidden':
        return { hidden: request.hidden };
      case 'privacyScreen':
        return { enabled: request.enabled };
      default:
        throw demoError('[IPC_ERROR] DESKTOP_VIDEO_UNAVAILABLE', { code: 'IPC_ERROR' });
    }
  };

  const handleTaskTags = (executorId: string, request: TaskTagRequest) => {
    const catalog = tagsOf(executorId);
    if (request.action === 'create') {
      catalog.push({
        id: `demo-tag-${Date.now()}`,
        name: request.name.trim(),
        nameCustomized: true,
        color: request.color,
        favoriteOrder: catalog.length,
        sortOrder: catalog.length,
        revision: 1,
      });
    } else if (request.action === 'update') {
      const idx = catalog.findIndex((t) => t.id === request.tagId);
      if (idx >= 0) {
        const prev = catalog[idx]!;
        catalog[idx] = {
          ...prev,
          ...(request.name !== undefined ? { name: request.name.trim(), nameCustomized: true } : {}),
          ...(request.color !== undefined ? { color: request.color } : {}),
          revision: prev.revision + 1,
        };
      }
    } else if (request.action === 'delete') {
      const idx = catalog.findIndex((t) => t.id === request.tagId);
      if (idx >= 0) catalog.splice(idx, 1);
      for (const rec of records.values()) {
        if (rec.thread.executorId === executorId && rec.thread.tags) {
          rec.thread.tags = rec.thread.tags.filter((t) => t.id !== request.tagId);
        }
      }
    } else if (request.action === 'previewDelete') {
      const tag = catalog.find((t) => t.id === request.tagId);
      let count = 0;
      for (const rec of records.values()) {
        if (rec.thread.executorId === executorId && rec.thread.tags?.some((t) => t.id === request.tagId)) {
          count += 1;
        }
      }
      return {
        tags: [...catalog],
        sessions: [],
        deletion: tag ? { tagId: tag.id, revision: tag.revision, count } : undefined,
      };
    } else if (request.action === 'attach' || request.action === 'detach') {
      for (const sid of request.sessionIds) {
        const rec = records.get(makeThreadKey(executorId, sid));
        if (!rec) continue;
        const current = new Map((rec.thread.tags ?? []).map((t) => [t.id, t]));
        for (const tagId of request.tagIds) {
          if (request.action === 'attach') {
            const tag = catalog.find((t) => t.id === tagId);
            if (tag) current.set(tag.id, tag);
          } else {
            current.delete(tagId);
          }
        }
        rec.thread.tags = [...current.values()];
      }
    }
    const sessions =
      'sessionIds' in request && Array.isArray(request.sessionIds)
        ? request.sessionIds.map((sessionId) => ({
            sessionId,
            tags: [...(records.get(makeThreadKey(executorId, sessionId))?.thread.tags ?? [])],
          }))
        : [];
    return { tags: [...catalog], sessions };
  };

  const demoScheduleEditing = createDemoScheduleEditing({
    empty: scenario === 'empty',
    list: () => schedules,
    save: (next) => {
      schedules = next;
    },
    runs: runsByScheduleId,
    runnerName: (deviceId) => runners.find((runner) => runner.deviceId === deviceId)?.name ?? deviceId,
  });
  const serializeScheduleRow = demoScheduleEditing.serialize;
  const demoSessionControl = createDemoSessionControl({
    empty: scenario === 'empty',
    recordOf: (deviceId, sessionId) =>
      typeof sessionId === 'string' ? records.get(makeThreadKey(deviceId, sessionId)) : undefined,
    push: pushRemote,
  });

  const demoTaskOps = createDemoTaskOps({
    threads: () => [...records.values()].map((rec) => rec.thread),
    thread: (deviceId, sessionId) => records.get(makeThreadKey(deviceId, sessionId))?.thread,
    appVersion: (deviceId) =>
      runners.find((runner) => runner.deviceId === deviceId)?.appVersion ?? null,
    call: (deviceId, channel, args) => dispatch(deviceId, channel, args),
  });

  const updateOrcaWorkers = (
    deviceId: string,
    leadSessionId: string,
    transform: (worker: OrcaTeamWorker) => OrcaTeamWorker,
  ) => {
    const leadId = makeThreadKey(deviceId, leadSessionId);
    const list = orcaWorkersByLead.get(leadId);
    if (list) {
      const next = list.map(transform);
      if (next.some((worker, index) => worker !== list[index])) {
        orcaWorkersByLead.set(leadId, next);
        pushRemote(deviceId, 'maker:orca:worker-changed', { leadSessionId });
      }
    }
    return null;
  };

  const demoAgents = createDemoAgents({
    now: Date.now,
    recordOf: (deviceId, sessionId) => records.get(makeThreadKey(deviceId, sessionId)),
    push: pushRemote,
    error: (message, code) => demoError(message, { code }),
  });

  const dispatch = async (deviceId: string, channel: string, args: unknown[] = []): Promise<unknown> => {
    if (demoAgents.owns(channel)) return demoAgents.invoke(deviceId, channel, args);
    const recOf = (sessionId: unknown) =>
      typeof sessionId === 'string' ? records.get(makeThreadKey(deviceId, sessionId)) : undefined;

    if (DEMO_SESSION_CONTROL_CHANNELS.has(channel)) {
      return demoSessionControl.invoke(deviceId, channel, args);
    }
    if (DEMO_TASK_OPS_CHANNELS.has(channel)) return demoTaskOps.invoke(deviceId, channel, args);
    if (DEMO_SCHEDULE_CHANNELS.has(channel)) return demoScheduleEditing.invoke(deviceId, channel, args);

    if (USAGE_CHANNELS.has(channel)) {
      if (scenario === 'empty') {
        if (channel === USAGE_OVERVIEW_CHANNEL) return null;
        throw demoError(`[CHANNEL_NOT_ALLOWED] ${channel}`, { code: 'CHANNEL_NOT_ALLOWED' });
      }
      return createDemoUsageInvoke(Date.now())(deviceId, channel, args);
    }

    switch (channel) {
      case 'local-db:sessions:list': {
        const limit = typeof args[0] === 'number' ? args[0] : 80;
        const status = args[1] === 'archived' ? 'archived' : 'active';
        return [...records.values()]
          .filter((rec) => rec.thread.executorId === deviceId && rec.thread.status === status)
          .sort((a, b) => compareThreadsByRecency(a.thread, b.thread))
          .slice(0, limit)
          .map(serializeSessionRow);
      }
      case 'local-db:conversations:search': {
        if (scenario === 'legacy') {
          throw demoError(`[CHANNEL_NOT_ALLOWED] ${channel}`, { code: 'CHANNEL_NOT_ALLOWED' });
        }
        return searchDemoConversations(
          deviceId,
          records,
          args[0] as ConversationSearchRequest | undefined,
        );
      }
      case 'maker:list-active':
        return [...records.values()]
          .filter(
            (rec) =>
              rec.thread.executorId === deviceId &&
              (rec.thread.running || rec.thread.needsYou || rec.thread.unreadAttention || rec.pendingInteractions.length > 0),
          )
          .map((rec) => ({
            sessionId: rec.thread.sessionId,
            isTurnRunning: rec.thread.running,
            activityPhase: rec.thread.running
              ? 'running'
              : rec.pendingInteractions.length > 0
                ? 'needs-interaction'
                : rec.thread.unreadAttention
                  ? 'completed'
                  : 'idle',
            activityAttention: Boolean(rec.thread.unreadAttention || rec.thread.needsYou),
            ...(rec.thread.running && rec.thread.autoRunStartedAtMs !== undefined
              ? {
                  activityLastActivityAtMs: rec.thread.runningActivityAt,
                  activityAutoRunStartedAtMs: rec.thread.autoRunStartedAtMs,
                }
              : {}),
            ...(rec.thread.unreadAttention && rec.thread.activityCompletionToken
              ? { activityCompletionToken: rec.thread.activityCompletionToken }
              : {}),
            hasPendingInteraction: rec.pendingInteractions.length > 0,
            pendingInteractionCount: rec.pendingInteractions.length,
          }));
      case 'local-db:sessions:get': {
        const rec = recOf(args[0]);
        return rec ? serializeSessionRow(rec) : null;
      }
      case 'local-db:sessions:get-many': {
        const ids = Array.isArray(args[0]) ? args[0] : [];
        return ids.map((id) => recOf(id)).filter((rec): rec is DemoThreadRecord => Boolean(rec)).map(serializeSessionRow);
      }
      case 'local-db:messages:estimatedSessionValue': {
        const rec = recOf(args[0]);
        if (!rec?.usage) return null;
        const primaryMoney = rec.usage.totalMoney ?? {
          amount: 0.42,
          currency: 'USD' as const,
          kind: 'value-estimate' as const,
          approximate: true,
        };
        const opts = args[1] as { includeBreakdown?: boolean } | undefined;
        const includeBreakdown = opts?.includeBreakdown === true;
        const mainAmount = Number((primaryMoney.amount * 0.88).toFixed(2));
        const auxAmount = Number(Math.max(0.01, primaryMoney.amount - mainAmount).toFixed(2));
        const modelName = rec.thread.model || 'claude-fable-5-2';
        const isEstimate = primaryMoney.kind === 'value-estimate';
        return {
          totalValueMoney: isEstimate ? primaryMoney : null,
          totalValueAmounts: isEstimate ? [primaryMoney] : [],
          totalValueUsd: isEstimate && primaryMoney.currency === 'USD' ? primaryMoney.amount : 0,
          recordedTaskTokens: rec.usage.totalTokenUsage,
          costBreakdown: includeBreakdown
            ? [
                {
                  model: modelName,
                  category: 'conversation',
                  providerId: rec.thread.providerId ?? 'anthropic',
                  providerName: rec.thread.providerId === 'openai' ? 'OpenAI' : 'Anthropic',
                  billingSource:
                    primaryMoney.kind === 'value-estimate' ? 'subscription' : 'provider',
                  money: { ...primaryMoney, amount: mainAmount },
                },
                {
                  model: 'claude-haiku-5',
                  category: 'additional',
                  providerId: 'anthropic',
                  providerName: 'Anthropic',
                  billingSource:
                    primaryMoney.kind === 'value-estimate' ? 'subscription' : 'provider',
                  money: { ...primaryMoney, amount: auxAmount },
                },
              ]
            : [],
        };
      }
      case 'maker:get-context-usage': {
        const rec = recOf(args[0]);
        if (!rec?.usage || rec.usage.contextTokens <= 0) {
          throw demoError('Session is not running', { code: 'NOT_FOUND' });
        }
        const used = rec.usage.contextTokens;
        const max = rec.usage.contextWindow || 200_000;
        const sysPrompt = Math.round(used * 0.08);
        const sysTools = Math.round(used * 0.14);
        const mcpTools = Math.round(used * 0.09);
        const memoryFiles = Math.round(used * 0.05);
        const messages = Math.max(0, used - sysPrompt - sysTools - mcpTools - memoryFiles);
        const autoCompactBuffer = Math.round(max * 0.1);
        const freeSpace = Math.max(0, max - used - autoCompactBuffer);
        return {
          totalTokens: used,
          maxTokens: max,
          rawMaxTokens: max,
          percentage: Math.round((used / max) * 100),
          autoCompactThreshold: Math.round(max * 0.9),
          isAutoCompactEnabled: true,
          categories: [
            { name: 'System prompt', tokens: sysPrompt },
            { name: 'System tools', tokens: sysTools },
            { name: 'MCP tools', tokens: mcpTools },
            { name: 'Memory files', tokens: memoryFiles },
            { name: 'Messages', tokens: messages },
            { name: 'Autocompact buffer', tokens: autoCompactBuffer },
            { name: 'Free space', tokens: freeSpace },
          ],
        };
      }
      case 'maker:model-context-limit:get':
        return {
          limit: 200_000,
          isCustomized: false,
          mixed: false,
          compaction: { pct: 90, isCustomized: false },
        };
      case 'maker:claude-session-route:get': {
        const rec = recOf(args[0]);
        return rec?.usage?.claudeRoute ?? null;
      }
      case 'local-db:bots:list':
        return buddySettings.listRawBots(deviceId);
      case REMOTE_RESOURCE_MANIFEST_CHANNEL: {
        const buddyManifest = buddySettings.handleManifest(deviceId);
        return {
          ...buddyManifest,
          collections: [
            ...buddyManifest.collections,
            demoPluginsHost.pluginCollectionDescriptor(deviceId),
            demoSessionResources.collectionDescriptor,
            ...(scenario !== 'empty' && scenario !== 'login'
              ? [demoBotGroups.collectionDescriptor]
              : []),
          ],
        };
      }
      case REMOTE_RESOURCE_LIST_CHANNEL: {
        const req = args[0] as RemoteCollectionListRequest;
        if (req?.collectionId === BOT_GROUP_REMOTE_COLLECTION_ID) {
          return demoBotGroups.handleList(deviceId, req);
        }
        const listed = ghostCards.handleList(deviceId, req);
        if (listed !== undefined) return listed;
        if (req?.collectionId === PLUGIN_COLLECTION) {
          return demoPluginsHost.handleList(deviceId);
        }
        if (req?.collectionId === 'teammates') {
          return buddySettings.handleList(deviceId, req);
        }
        return demoSessionResources.list(req);
      }
      case REMOTE_RESOURCE_GET_CHANNEL: {
        const req = args[0] as RemoteResourceGetRequest;
        if (req?.ref?.collectionId === BOT_GROUP_REMOTE_COLLECTION_ID) {
          return demoBotGroups.handleGet(deviceId, req);
        }
        const cardRes = ghostCards.handleGet(deviceId, req);
        if (cardRes !== undefined) return cardRes;
        if (req?.ref?.collectionId === PLUGIN_COLLECTION) {
          return demoPluginsHost.handleGet(deviceId, req);
        }
        return demoSessionResources.get(req) ?? buddySettings.handleGet(deviceId, req);
      }
      case REMOTE_RESOURCE_INVOKE_CHANNEL: {
        const req = args[0] as RemoteActionInvokeRequest;
        if (
          req?.collectionId === BOT_GROUP_REMOTE_COLLECTION_ID ||
          req?.resourceRef?.collectionId === BOT_GROUP_REMOTE_COLLECTION_ID
        ) {
          return demoBotGroups.handleInvoke(deviceId, req);
        }
        if (
          req?.collectionId === PLUGIN_COLLECTION ||
          req?.resourceRef?.collectionId === PLUGIN_COLLECTION
        ) {
          const input = (req.input ?? {}) as Record<string, unknown>;
          const pageId = typeof input.pageId === 'string' ? input.pageId : '';
          if (req.actionId === 'open-interaction' || pageId.startsWith('demo-page-')) {
            const cardRes = ghostCards.handleInvoke(deviceId, req);
            if (cardRes !== undefined) return cardRes;
          }
          return demoPluginsHost.handleInvoke(deviceId, req);
        }
        const cardRes = ghostCards.handleInvoke(deviceId, req);
        if (cardRes !== undefined) return cardRes;
        return (
          demoSessionResources.invoke(deviceId, req) ?? buddySettings.handleInvoke(deviceId, req)
        );
      }
      case 'git-review:remote-op': {
        const req = (args[0] ?? {}) as { op?: string; payload?: Record<string, unknown> };
        const sessionId = typeof req.payload?.sessionId === 'string' ? req.payload.sessionId : '';
        if (req.op === 'turn-list') {
          return {
            ok: true,
            result:
              sessionId === DEMO_SYSTEM_CARDS_SESSION_ID ? [demoTurnChangeSet.summary] : [],
          };
        }
        if (req.op === 'turn-get') {
          const ids = Array.isArray(req.payload?.ids)
            ? req.payload.ids.filter((id): id is string => typeof id === 'string' && id.length > 0)
            : [];
          const matched =
            sessionId === DEMO_SYSTEM_CARDS_SESSION_ID && ids.includes(demoTurnChangeSet.summary.id)
              ? [demoTurnChangeSet.detail]
              : [];
          return {
            ok: true,
            result: matched,
          };
        }
        return invokeDemoGitReview(
          req.op ?? '',
          req.payload ?? {},
          records.get(makeThreadKey(deviceId, sessionId))?.thread.workingDir ?? null,
        );
      }
      case 'file-browser:remote-op':
        return invokeDemoFileBrowser((args[0] ?? {}) as Record<string, unknown>);
      case 'maker:turn-change-set:apply': {
        const [sessionId, , action] = args as [string, string, 'undo' | 'reapply'];
        await new Promise((resolve) => setTimeout(resolve, 450));
        const workspaceState = action === 'undo' ? 'undone' : 'applied';
        const summary = { ...demoTurnChangeSet.summary, workspaceState } as typeof demoTurnChangeSet.summary;
        demoTurnChangeSet = { summary, detail: { ...demoTurnChangeSet.detail, workspaceState } as typeof demoTurnChangeSet.detail };
        pushRemote(deviceId, 'maker:turn-change-set:updated', { sessionId, summary });
        return { action, changed: true, summary };
      }
      case 'maker:create-session': {
        const body = (args[0] ?? {}) as Record<string, unknown>;
        const runner = runners.find((r) => r.deviceId === deviceId) ?? runners[0];
        const sessionId = typeof body.id === 'string' && body.id.trim() ? body.id.trim() : `sess-demo-${nextSeq++}`;
        const threadId = makeThreadKey(deviceId, sessionId);
        const now = Date.now();
        const workingDir = typeof body.workingDir === 'string' && body.workingDir.trim() ? body.workingDir.trim() : '/workspace/cindy';
        records.set(threadId, {
          thread: {
            id: threadId,
            sessionId,
            executorId: deviceId,
            executorName: runner?.name ?? deviceId,
            executorOnline: runner?.online ?? true,
            title: 'New demo thread',
            preview: null,
            workingDir,
            projectDir: workingDir,
            projectName: basenameOf(workingDir),
            agentKind: typeof body.agentKind === 'string' ? body.agentKind : 'claude-code',
            model: typeof body.model === 'string' ? body.model : 'claude-sonnet-4-5',
            ...(typeof body.providerId === 'string' ? { providerId: body.providerId } : {}),
            ...(typeof body.agentDeviceId === 'string' ? { agentDeviceId: body.agentDeviceId } : {}),
            ...(typeof body.effort === 'string' ? { effort: body.effort } : {}),
            ...(body.fastMode !== undefined ? { fastMode: body.fastMode as boolean | 'ultrafast' } : {}),
            ...(typeof body.permissionMode === 'string' ? { permissionMode: body.permissionMode } : {}),
            status: 'active',
            pinned: false,
            running: false,
            needsYou: false,
            waitingOn: 'none',
            pendingInteractionCount: 0,
            createdAt: now,
            updatedAt: now,
          },
          messages: [],
          pendingInteractions: [],
          inTurn: false,
        });
        freshSessions.add(threadId);
        return { id: sessionId, sessionId, workDir: workingDir };
      }
      case 'local-db:sessions:patch-meta': {
        const sessionId = String(args[0] ?? '');
        const patch = (args[1] ?? {}) as ThreadMetaPatch;
        const threadId = makeThreadKey(deviceId, sessionId);
        const rec = records.get(threadId);
        if (!rec) return null;
        if (patch.status === 'deleted') {
          records.delete(threadId);
          return { id: sessionId, status: 'deleted' };
        }
        if (patch.status === 'active' || patch.status === 'archived') rec.thread.status = patch.status;
        if (patch.title !== undefined) rec.thread.title = patch.title.trim();
        if (patch.pinnedAt !== undefined) {
          rec.thread.pinnedAt = patch.pinnedAt;
          rec.thread.pinned = patch.pinnedAt !== null;
        }
        if (patch.snoozedUntil !== undefined) {
          rec.thread.snoozedUntil = patch.snoozedUntil;
          rec.thread.snoozedAt = patch.snoozedUntil ? new Date().toISOString() : null;
          rec.thread.waitingOn = patch.snoozedUntil ? 'schedule' : rec.thread.needsYou ? 'user' : 'none';
        }
        return {
          id: sessionId,
          status: rec.thread.status,
          title: rec.thread.title,
          pinnedAt: rec.thread.pinnedAt ?? null,
          snoozedUntil: rec.thread.snoozedUntil ?? null,
          snoozedAt: rec.thread.snoozedAt ?? null,
        };
      }
      case SESSION_DELETE_STATUS_CHANNEL: {
        const sessionId = String(args[0] ?? '');
        return { id: sessionId, status: records.has(makeThreadKey(deviceId, sessionId)) ? 'active' : 'deleted' };
      }
      case 'local-db:messages:list': {
        const sessionId = String(args[0] ?? '');
        const rec = recOf(sessionId);
        if (!rec) throw new Error(`Demo thread not found: ${makeThreadKey(deviceId, sessionId)}`);
        const opts = (args[1] ?? {}) as { limit?: number; before?: string; beforeTs?: number };
        const all = formatDemoMessages(rec);
        let endIdx = all.length;
        if (opts.before) {
          const idx = all.findIndex((m) => m.id === opts.before);
          if (idx < 0) return [];
          endIdx = idx;
        } else if (typeof opts.beforeTs === 'number') {
          const idx = all.findIndex((m) => {
            const ts = typeof m.createdAt === 'string' ? Date.parse(m.createdAt) : Number(m.createdAt);
            return Number.isFinite(ts) && ts >= opts.beforeTs!;
          });
          if (idx >= 0) endIdx = idx;
        }
        const limit = Math.min(Math.max(1, opts.limit ?? 80), 100);
        return all.slice(Math.max(0, endIdx - limit), endIdx).reverse();
      }
      case 'local-db:messages:view': {
        const rec = recOf(args[0]);
        const before = (args[1] as { before?: string } | undefined)?.before;
        if (!rec || before || rec.thread.sessionId !== DEMO_WORK_DETAILS_SESSION_ID) {
          throw demoError('[UNSUPPORTED_CAPABILITY] History view scan budget exceeded', {
            code: 'UNSUPPORTED_CAPABILITY',
          });
        }
        return buildDemoHistoryView(formatDemoMessages(rec), rec.inTurn);
      }
      case 'local-db:messages:around-client-id': {
        const rec = recOf(args[0]);
        const targetId = String(args[1] ?? '');
        const radius = typeof (args[2] as { radius?: unknown } | undefined)?.radius === 'number'
          ? ((args[2] as { radius: number }).radius)
          : 20;
        if (!rec) return [];
        const idx = rec.messages.findIndex((m) => m.clientId === targetId || m.id === targetId);
        if (idx < 0) return [];
        return formatDemoMessages(rec).slice(Math.max(0, idx - radius), Math.min(rec.messages.length, idx + radius + 1));
      }
      case 'local-db:messages:work-details': {
        const rec = recOf(args[0]);
        const ref = (args[1] ?? {}) as HistoryWorkReference;
        const all = rec ? formatDemoMessages(rec) : [];
        const startIdx = ref.firstMessageId ? all.findIndex((m) => m.id === ref.firstMessageId) : -1;
        const endIdx = ref.lastMessageId ? all.findIndex((m) => m.id === ref.lastMessageId) : -1;
        return {
          version: HISTORY_VIEW_VERSION,
          messages: startIdx >= 0 && endIdx >= startIdx ? all.slice(startIdx, endIdx + 1) : [],
          hasMore: false,
          nextCursor: null,
        };
      }
      case 'maker:get-pending-interactions':
        return [...(recOf(args[0])?.pendingInteractions ?? [])];
      case 'maker:session-in-turn':
        return Boolean(recOf(args[0])?.inTurn);
      case 'maker:input:get-projection':
        return recOf(args[0])?.inputProjection ?? null;
      case 'maker:input:enqueue':
        return handleEnqueue(deviceId, String(args[0] ?? ''), args[1] as QueuedMessagePayload, 'enqueue');
      case 'maker:input:steer': {
        const opts = args[2] as { removeFromQueue?: boolean } | undefined;
        if (opts?.removeFromQueue) return false;
        handleEnqueue(deviceId, String(args[0] ?? ''), args[1] as QueuedMessagePayload, 'steer');
        return true;
      }
      case 'maker:input:stop': {
        const sessionId = String(args[0] ?? '');
        const threadId = makeThreadKey(deviceId, sessionId);
        const rec = records.get(threadId);
        if (!rec) return null;
        clearThreadTimers(threadId);
        rec.thread.running = false;
        rec.inTurn = false;
        pushRemote(deviceId, 'local-db:sessions:activity', { sessionId, phase: 'completed' });
        pushRemote(deviceId, SESSION_SYNC_CHANNEL, { sessionId, resyncRequired: true });
        return null;
      }
      case 'maker:input:compact':
      case 'maker:compact-session': {
        const sessionId = String(args[0] ?? '');
        const threadId = makeThreadKey(deviceId, sessionId);
        const rec = records.get(threadId);
        if (!rec?.usage || rec.usage.contextTokens <= 0) {
          return channel === 'maker:input:compact' ? null : { noop: true };
        }
        const preTokens = rec.usage.contextTokens;
        const postTokens = Math.max(12_000, Math.round((rec.usage.contextWindow || 200_000) * 0.22));
        pushRemote(deviceId, 'maker:event', {
          sessionId,
          event: { type: 'status', data: { isRunning: true, manualCompact: true } },
        });
        const finishCompact = () => {
          rec.usage = { ...rec.usage!, contextTokens: postTokens };
          const boundaryMsg: RawMessage = {
            id: `m-compact-${Date.now()}`,
            clientId: `m-compact-${Date.now()}`,
            role: 'assistant',
            content: '',
            createdAt: new Date().toISOString(),
            agentMeta: {
              compactBoundary: { trigger: 'manual', preTokens, postTokens, durationMs: 620 },
            },
          };
          rec.messages.push(boundaryMsg);
          pushRemote(deviceId, 'local-db:messages:created', { sessionId, message: boundaryMsg });
          pushRemote(deviceId, 'maker:event', {
            sessionId,
            event: { type: 'compact_boundary', data: { trigger: 'manual', preTokens, postTokens } },
          });
          pushRemote(deviceId, 'maker:event', {
            sessionId,
            event: { type: 'status', data: { isRunning: false, contextTokens: postTokens } },
          });
        };
        if (channel === 'maker:input:compact') {
          window.setTimeout(finishCompact, 620);
          return {
            turnInProgress: true,
            pendingQueue: [],
            error: null,
          };
        }
        await new Promise((resolve) => window.setTimeout(resolve, 620));
        finishCompact();
        return { noop: false, tokensBefore: preTokens, estimatedTokensAfter: postTokens };
      }
      case 'maker:input:move': {
        await new Promise((resolve) => setTimeout(resolve, 700));
        const rec = recOf(args[0]);
        if (!rec?.inputProjection) return null;
        rec.inputProjection = applyDemoQueueMove(
          rec.inputProjection,
          String(args[1] ?? ''),
          Number(args[2] ?? 0),
          args[3],
        );
        return rec.inputProjection;
      }
      case 'maker:input:remove': {
        const opts = args[2] as { unsentInput?: UnsentInputMutation; durableDelivery?: boolean } | undefined;
        if (opts?.unsentInput) {
          const rec = recOf(args[0]);
          if (!rec?.inputProjection) return null;
          rec.inputProjection = applyDemoUnsentMutation(rec.inputProjection, opts.unsentInput);
          return rec.inputProjection;
        }
        const rec = recOf(args[0]);
        if (!rec?.inputProjection) return opts?.durableDelivery ? { inputDeliveryCancelled: false } : null;
        const taken = removeDemoQueuedInput(rec.inputProjection, String(args[1] ?? ''));
        rec.inputProjection = taken.projection;
        return opts?.durableDelivery
          ? { ...rec.inputProjection, inputDeliveryCancelled: taken.removed }
          : rec.inputProjection;
      }
      case 'maker:input:set-edit-lock': {
        const rec = recOf(args[0]);
        if (!rec?.inputProjection) return null;
        rec.inputProjection = setDemoQueueEditLock(
          rec.inputProjection,
          String(args[1] ?? ''),
          args[2] === true,
        );
        const { editLockId } = (args[3] ?? {}) as { editLockId?: string };
        return { ...rec.inputProjection, ...(editLockId ? { editLockId } : {}) };
      }
      case 'maker:input:retry-last-error':
      case 'maker:input:clear-error': {
        const expectedTailRecoveryId = readExpectedTailRecoveryId(args[1]);
        if (expectedTailRecoveryId === null) {
          throw demoError('expectedTailRecoveryId is invalid', { code: 'INVALID_PARAMS' });
        }
        const rec = recOf(args[0]);
        if (!rec?.inputProjection) return null;
        const prevProjection = rec.inputProjection;
        const nextProjection = applyDemoTailRecovery(
          prevProjection,
          channel === 'maker:input:retry-last-error' ? 'retry' : 'clear',
          expectedTailRecoveryId,
        );
        rec.inputProjection = nextProjection;
        if (
          channel === 'maker:input:retry-last-error' &&
          nextProjection !== prevProjection &&
          restoreArchivedDemoThreadOnSend(rec)
        ) {
          const isoNow = new Date().toISOString();
          pushRemote(deviceId, 'local-db:sessions:patched', {
            sessionId: rec.thread.sessionId,
            patch: { status: 'active', archivedAt: null, updatedAt: isoNow },
          });
        }
        return rec.inputProjection;
      }
      case 'maker:input:resume':
      case 'maker:input:cancel-usage-limit-wait':
      case 'sidebar-settings:get-project-icon-image':
      case 'maker:refresh-plugin-engines':
        return null;
      case 'maker:fork': {
        const first = args[0];
        if (first && typeof first === 'object' && (first as { action?: unknown }).action === 'capabilities') {
          return { forkRequestVersion: 0 };
        }
        const sessionId = String(first ?? '');
        const messageClientId = typeof args[1] === 'string' ? args[1] : undefined;
        const rec = recOf(sessionId);
        if (!rec) throw demoError('Source session not found', { code: 'NOT_FOUND' });
        let sliceEnd = rec.messages.length;
        if (messageClientId) {
          const idx = rec.messages.findIndex((m) => m.clientId === messageClientId || m.id === messageClientId);
          if (idx < 0) throw demoError('Message not found', { code: 'NOT_FOUND' });
          if (rec.messages[idx]!.role === 'user') {
            sliceEnd = idx;
          } else {
            const nextUser = rec.messages.findIndex((m, i) => i > idx && m.role === 'user');
            sliceEnd = nextUser >= 0 ? nextUser : rec.messages.length;
          }
        }
        const now = Date.now();
        const newSessionId = `demo-fork-${now}-${nextSeq++}`;
        const newThreadId = makeThreadKey(deviceId, newSessionId);
        const title = rec.thread.title.startsWith('[Fork') ? rec.thread.title : `[Fork] ${rec.thread.title}`;
        records.set(newThreadId, {
          thread: {
            ...rec.thread,
            id: newThreadId,
            sessionId: newSessionId,
            title,
            status: 'active',
            pinned: false,
            pinnedAt: null,
            running: false,
            needsYou: false,
            waitingOn: 'none',
            pendingInteractionCount: 0,
            createdAt: now,
            updatedAt: now,
          },
          messages: rec.messages.slice(0, sliceEnd).map((m, i) => ({
            ...m,
            id: `${newSessionId}-m-${i}`,
            clientId: `${newSessionId}-c-${i}`,
          })),
          pendingInteractions: [],
          inTurn: false,
        });
        return { id: newSessionId, title };
      }
      case 'maker:message:delete': {
        const sessionId = String(args[0] ?? '');
        const messageClientId = String(args[1] ?? '');
        const rec = recOf(sessionId);
        if (!rec) throw demoError('Session not found', { code: 'NOT_FOUND' });
        const idx = rec.messages.findIndex((m) => m.clientId === messageClientId || m.id === messageClientId);
        if (idx < 0) throw demoError('Message not found', { code: 'NOT_FOUND' });
        let start = idx;
        let end = idx + 1;
        if (rec.messages[idx]!.role !== 'user') {
          while (start > 0 && rec.messages[start - 1]?.role !== 'user') start -= 1;
          while (end < rec.messages.length && rec.messages[end]?.role !== 'user') end += 1;
        }
        const clientIds = rec.messages
          .splice(start, end - start)
          .map((m) => m.clientId)
          .filter((id): id is string => Boolean(id));
        pushRemote(deviceId, 'local-db:messages:deleted', { sessionId, clientIds });
        return { sessionId, clientId: messageClientId, clientIds: clientIds.length > 0 ? clientIds : [messageClientId] };
      }
      case 'maker:regenerate-title': {
        const req = (args[0] ?? {}) as { sessionId?: string };
        const rec = recOf(req.sessionId);
        return { title: rec ? `${rec.thread.title} (AI)` : null };
      }
      case PLUGIN_OAUTH_CHANNEL:
        if (demoPluginsHost.ownsPluginOauthRequest(args[0])) {
          return demoPluginsHost.handlePluginOauth(deviceId, args[0]);
        }
        return pluginOauthHost.handle(deviceId, args[0]);
      case 'maker:resolve-interaction': {
        const requestId = String(args[0] ?? '');
        const decision =
          args[1] && typeof args[1] === 'object' ? (args[1] as Record<string, unknown>) : null;
        for (const rec of records.values()) {
          if (rec.thread.executorId !== deviceId) continue;
          const idx = rec.pendingInteractions.findIndex(
            (entry) => (entry.request?.requestId ?? entry.requestId) === requestId,
          );
          if (idx < 0) continue;
          const entry = rec.pendingInteractions[idx]!;
          const req = (entry.request ?? entry) as Record<string, unknown>;
          if (decision?.kind === 'input_handoff' && req.kind === 'input_handoff') {
            const action = String(decision.action ?? '');
            const rev = typeof req.revision === 'number' ? req.revision : 0;
            if (action === 'claim' || action === 'picture' || action === 'refresh' || action === 'stay') {
              const nextReq = {
                ...req,
                revision: rev + 1,
                ...(action === 'claim'
                  ? { holder: { deviceId: 'demo-web-device-01', name: 'Cindy Web', platform: 'desktop' } }
                  : {}),
                ...(action === 'picture' ? { picture: true, phase: 'ready' } : {}),
                ...(action === 'refresh' ? { picture: false, phase: 'ready' } : {}),
                ...(action === 'stay' ? { phase: 'ready', finishingUntil: undefined } : {}),
              };
              rec.pendingInteractions[idx] = { request: nextReq as never };
              rec.thread.updatedAt = Date.now();
              pushRemote(deviceId, 'maker:interaction-request', {
                sessionId: rec.thread.sessionId,
                request: nextReq,
              });
              return { ok: true, accepted: true };
            }
            const status = action === 'done' ? 'succeeded' : 'cancelled';
            const origin =
              req.source && typeof req.source === 'object'
                ? String((req.source as Record<string, unknown>).origin ?? '')
                : '';
            const recMsg: RawMessage = {
              id: `m-handoff-end-${Date.now()}`,
              clientId: `input-handoff-result:${requestId}`,
              role: 'user',
              content: `[UI_ACTION_TRIGGER][Input handoff ended] status=${status} steps=1${origin ? ` origin=${origin}` : ''} answered_on="Cindy Web"`,
              createdAt: Date.now(),
            };
            rec.messages.push(recMsg);
            pushRemote(deviceId, 'local-db:messages:created', {
              sessionId: rec.thread.sessionId,
              message: { ...recMsg, createdAt: new Date(recMsg.createdAt as number).toISOString() },
            });
          }
          rec.pendingInteractions.splice(idx, 1);
          rec.thread.pendingInteractionCount = rec.pendingInteractions.length;
          rec.thread.needsYou = rec.pendingInteractions.length > 0;
          if (!rec.thread.needsYou && rec.thread.waitingOn === 'user') rec.thread.waitingOn = 'none';
          rec.thread.updatedAt = Date.now();
          if (entry.request?.delivery === 'async') {
            settleAskRow(rec, entry.persistId, { status: 'answered', answers: decision?.answers ?? {} });
          }
          pushRemote(deviceId, 'maker:interaction-dismissed', { sessionId: rec.thread.sessionId, requestId });
          return { ok: true, accepted: true };
        }
        return { ok: true, accepted: false };
      }
      case 'notification:clear-session-attention': {
        const rec = recOf(args[0]);
        if (!rec?.thread.unreadAttention) return { ok: true, cleared: true };
        const expectedToken =
          typeof args[2] === 'string' && args[2].trim() ? args[2].trim() : undefined;
        const currentToken = rec.thread.activityCompletionToken ?? undefined;
        if (expectedToken && currentToken && currentToken !== expectedToken) {
          return { ok: true, cleared: false, reason: 'stale-token' };
        }
        if (!expectedToken && currentToken?.startsWith('manual:')) {
          return { ok: true, cleared: false, reason: 'stale-token' };
        }
        rec.thread.unreadAttention = false;
        rec.thread.activityCompletionToken = null;
        rec.thread.needsYou = rec.thread.pendingInteractionCount > 0;
        if (!rec.thread.needsYou && rec.thread.waitingOn === 'user') rec.thread.waitingOn = 'none';
        pushRemote(deviceId, 'local-db:sessions:activity', {
          sessionId: rec.thread.sessionId,
          phase: 'completed',
          attention: false,
        });
        return { ok: true, cleared: true };
      }
      case 'notification:mark-session-unread': {
        const rec = recOf(args[0]);
        if (
          !rec ||
          rec.thread.status !== 'active' ||
          rec.thread.source === 'plugin-page' ||
          rec.thread.running ||
          rec.inTurn ||
          rec.pendingInteractions.length > 0 ||
          rec.thread.unreadAttention ||
          rec.thread.needsYou
        ) {
          return { marked: false };
        }
        const token = `manual:demo-${nextSeq++}`;
        rec.thread.unreadAttention = true;
        rec.thread.activityCompletionToken = token;
        rec.thread.needsYou = true;
        rec.thread.waitingOn = 'user';
        pushRemote(deviceId, 'local-db:sessions:activity', {
          sessionId: rec.thread.sessionId,
          phase: 'completed',
          attention: true,
          completionToken: token,
          completionNotification: 'silent',
        });
        return { marked: true, completionToken: token };
      }
      case 'maker:get-session-agent-switch-intent':
        return recOf(args[0])?.pendingModelIntent ?? null;
      case 'maker:set-permission-mode': {
        const rec = recOf(args[0]);
        if (!rec) throw new Error('Thread not found');
        const permissionMode = String(args[1] ?? '').trim();
        rec.thread = { ...rec.thread, permissionMode };
        pushRemote(deviceId, 'local-db:sessions:patched', { sessionId: rec.thread.sessionId, patch: { permissionMode } });
        return undefined;
      }
      case 'maker:set-effort': {
        const rec = recOf(args[0]);
        if (!rec) throw new Error('Thread not found');
        rec.pendingModelIntent = null;
        rec.thread.effort = String(args[1] ?? '');
        emitModelPatch(rec);
        return undefined;
      }
      case 'maker:set-fast-mode': {
        const rec = recOf(args[0]);
        if (!rec) throw new Error('Thread not found');
        rec.pendingModelIntent = null;
        rec.thread.fastMode = args[1] as boolean | 'ultrafast';
        emitModelPatch(rec);
        return undefined;
      }
      case 'maker:set-model': {
        const rec = recOf(args[0]);
        if (!rec) throw new Error('Thread not found');
        const opts = (args[4] ?? {}) as { effort?: string | null; fastMode?: boolean | 'ultrafast' };
        rec.pendingModelIntent = null;
        rec.thread.model = typeof args[1] === 'string' ? args[1] : rec.thread.model;
        rec.thread.providerId = typeof args[2] === 'string' ? args[2] : null;
        if (opts.effort !== undefined) rec.thread.effort = opts.effort;
        if (opts.fastMode !== undefined) rec.thread.fastMode = opts.fastMode;
        emitModelPatch(rec);
        return { deferred: false };
      }
      case 'maker:switch-session-agent': {
        const rec = recOf(args[0]);
        if (!rec) throw new Error('Thread not found');
        const extra = args[6] as { agentDeviceId?: string | null } | undefined;
        const intent = normalizeThreadModelSwitchIntent({
          targetAgentKind: args[1],
          model: args[2],
          providerId: args[3],
          effort: args[4],
          fastMode: args[5],
          ...(extra && 'agentDeviceId' in extra ? { agentDeviceId: extra.agentDeviceId } : {}),
        });
        const sameHarness =
          intent !== null &&
          normalizeAgentKindToHarness(rec.thread.agentKind) === intent.targetAgentKind &&
          (intent.agentDeviceId === undefined || intent.agentDeviceId === (rec.thread.agentDeviceId ?? null));
        rec.pendingModelIntent = sameHarness ? null : intent;
        pushRemote(deviceId, 'local-db:sessions:patched', {
          sessionId: rec.thread.sessionId,
          patch: { agentSwitchIntent: rec.pendingModelIntent },
        });
        return sameHarness ? { switched: true, deferred: false } : { deferred: true };
      }
      case 'local-db:recent-workdirs:list': {
        const state = projectsOf(deviceId);
        return state.directories.map((entry) => ({
          path: entry.path,
          lastUsedAt: new Date(entry.lastUsedAt).toISOString(),
          exists: state.folders.has(entry.path),
        }));
      }
      case 'local-db:recent-workdirs:remove': {
        const dir = String((args[0] as { path?: string } | undefined)?.path ?? '');
        const state = projectsOf(deviceId);
        state.directories = state.directories.filter((entry) => entry.path !== dir);
        state.aliases.delete(dir);
        state.icons.delete(dir);
        return { ok: true };
      }
      case PROJECT_ALIASES_GET_CHANNEL:
        return aliasesPayload(deviceId);
      case PROJECT_SETTINGS_SET_CHANNEL: {
        const req = (args[0] ?? {}) as {
          projectKey?: string;
          value?: { name?: string; notificationsMuted?: boolean };
          create?: boolean;
        };
        const projectKey = String(req.projectKey ?? '');
        const dir = projectKey.startsWith('local:') ? projectKey.slice(6) : projectKey;
        const state = projectsOf(deviceId);
        if (req.create) {
          if (!state.folders.has(dir)) {
            throw new Error('[IPC_ERROR] [INVALID_PARAMS] working_dir is not a directory.');
          }
          state.directories = [{ path: dir, lastUsedAt: Date.now() }, ...state.directories.filter((e) => e.path !== dir)];
        }
        if (req.value?.name !== undefined) {
          const name = req.value.name.trim();
          if (name) state.aliases.set(dir, name);
          else state.aliases.delete(dir);
        }
        if (req.value?.notificationsMuted !== undefined) {
          if (req.value.notificationsMuted) state.muted.add(dir);
          else state.muted.delete(dir);
        }
        return aliasesPayload(deviceId, req.create ? `local:${dir}` : undefined);
      }
      case SIDEBAR_GET_PROJECT_ORDER_CHANNEL:
        return deviceId === 'runner-studio'
          ? {
              authoritative: true,
              projectOrder: 'custom',
              manualProjectOrder: ['local:/workspace/runcindy-docs', 'local:/workspace/cindy', 'local:/workspace/caocao-3d'],
            }
          : { authoritative: true, projectOrder: 'activity', manualProjectOrder: [] };
      case 'fs:list-dir': {
        const rawPath = String((args[0] as { path?: string } | undefined)?.path ?? '');
        const resolved = demoAbsolutePath(rawPath);
        const { folders } = projectsOf(deviceId);
        if (resolved !== '/' && resolved !== '/workspace' && !folders.has(resolved)) {
          throw new Error('[IPC_ERROR] [FS_BROWSE_FAILED] list dir failed: ENOENT');
        }
        const prefix = resolved === '/' ? '/' : `${resolved}/`;
        const names = new Set<string>(resolved === '/' ? ['workspace'] : []);
        for (const folder of folders) {
          if (folder.startsWith(prefix)) names.add(folder.slice(prefix.length).split('/')[0]!);
        }
        return {
          resolvedPath: resolved,
          parent: resolved === '/' ? null : resolved.slice(0, resolved.lastIndexOf('/')) || '/',
          entries: [...names].sort().map((name) => ({ name, path: `${prefix}${name}` })),
        };
      }
      case 'fs:mkdir-p': {
        const resolved = demoAbsolutePath(String((args[0] as { path?: string } | undefined)?.path ?? ''));
        projectsOf(deviceId).folders.add(resolved);
        return { ok: true };
      }
      case 'fs:stat-path':
        return { resolvedPath: demoAbsolutePath(String((args[0] as { path?: string } | undefined)?.path ?? '')) };
      case 'maker:list-available-agents':
        return DEMO_AGENTS;
      case 'maker:get-capabilities': {
        const agent = String(args[0] ?? '');
        return {
          hasFastMode: agent !== 'pi',
          manualCompact: { supported: true },
          rewind: { supported: agent !== 'acp' },
          planMode: { supported: agent !== 'acp' },
          supportsSessionAgentSwitch: true,
          supportsScheduleIntervalNullClear: true,
          supportsSchedulePreRunHook: true,
          supportsScheduleModelSelection: true,
          supportsScheduleAgentDeviceSelection: true,
          supportsScheduleDesktopNotification: deviceId !== 'runner-linux',
          supportsOrcaWorkerPermissionMode: true,
          supportsOrcaWorkerUpdate: true,
          supportsOrcaWorkerAgentDevice: true,
          supportsOrcaWorkerModelGroup: true,
          supportsOrcaWorkerProject: true,
          supportsOrcaWorkerDialogue: true,
        };
      }
      case 'maker:provider:list':
        return { providers: demoProvidersForHost(scenario, deviceId), providerOrder: ['anthropic', 'openai'] };
      case 'maker:provider:models-auto-refresh': {
        if (args[0] !== 'model-selector-open') {
          throw demoError("trigger must be 'model-selector-open' for remote auto-refresh", {
            code: 'INVALID_PARAMS',
          });
        }
        return { ok: true };
      }
      case MODEL_FAVORITES_GET:
        return DEMO_FAVORITES;
      case 'maker:list-plugin-engines':
        return demoPluginEnginesForHost(scenario, deviceId);
      case PROVIDER_SHARE_RECEIVED_CATALOGS_CHANNEL:
        return [];
      case 'maker:model-catalog:read': {
        const req = args[0] as { op?: string; agentDeviceId?: string; channel?: string; args?: unknown[] } | undefined;
        if (req?.op === 'locations') {
          return {
            status: 'complete',
            locations: runners
              .filter((r) => r.online && r.remoteControlEnabled && r.deviceId !== deviceId)
              .map((r) => ({ agentDeviceId: r.deviceId, name: r.name })),
          };
        }
        if (!req?.agentDeviceId || !req.channel) return null;
        return dispatch(req.agentDeviceId, req.channel, req.args ?? []);
      }
      case 'maker:list-agent-commands':
        return {
          success: true,
          commands:
            args[0] === 'claude-code'
              ? [{ name: 'compact', description: 'Compact the current conversation context to free up space.' }]
              : [],
        };
      case 'maker:list-agent-skills': {
        const isPi = args[0] === 'pi';
        return {
          success: true,
          skills: [
            {
              name: 'learn',
              description: 'Distill a reusable Skill from this task.',
              builtIn: true,
              source: 'skill',
              scope: 'global',
              runtimeCommandName: isPi ? 'skill:learn' : 'cindy:learn',
            },
            {
              name: 'cindy-skill-creator',
              description: 'Create or update a Cindy Skill.',
              builtIn: true,
              source: 'skill',
              scope: 'global',
              runtimeCommandName: isPi ? 'skill:cindy-skill-creator' : 'cindy:cindy-skill-creator',
            },
            {
              name: 'pr',
              description: 'Open a PR, fix CI and review feedback, and follow it to merge.',
              source: 'skill',
              scope: 'user',
            },
            {
              name: 'git-commit',
              description: 'Create atomic git commits with Conventional Commits and Gitmoji.',
              source: 'user',
              scope: 'user',
            },
          ],
        };
      }
      case 'local-db:task-tags:execute':
        return handleTaskTags(deviceId, args[0] as TaskTagRequest);
      case TASK_MIGRATION_CHANNEL: {
        const req = (args[0] ?? {}) as { sessionId: string; workingDir: string | null };
        const rec = recOf(req.sessionId);
        if (rec?.thread.running) throw new Error('MIGRATION_PROJECT_RUNNING');
        const workspaceKind = req.workingDir ? 'project' : 'dialogue';
        if (rec) {
          rec.thread.workingDir = req.workingDir;
          rec.thread.projectDir = req.workingDir;
          rec.thread.workspaceKind = workspaceKind;
          rec.thread.projectName = req.workingDir ? basenameOf(req.workingDir) : null;
        }
        return {
          projectMove: {
            sessionId: req.sessionId,
            workingDir: req.workingDir,
            projectDir: req.workingDir,
            workspaceKind,
          },
        };
      }
      case SHARED_TASK_HOST_CHANNEL: {
        const command = args[0] as SharedTaskHostCommand;
        if (command.action === 'state') {
          const existing = sharedTasks.get(command.sessionId);
          return {
            available: true,
            detail: existing
              ? {
                  sharedTaskId: existing.sharedTaskId,
                  sessionId: command.sessionId,
                  ownerAccountId: DEMO_USER_ID,
                  hostDeviceId: deviceId,
                  revision: 1,
                  status: 'active',
                  guests: [],
                  title: existing.title,
                  memberLabels: [],
                }
              : null,
          };
        }
        if (command.action === 'open') {
          const sharedTaskId = `demo-share-${command.sessionId}`;
          sharedTasks.set(command.sessionId, { sharedTaskId, title: recOf(command.sessionId)?.thread.title ?? 'Thread' });
          return { sharedTaskId };
        }
        if (command.action === 'invite') {
          const invitation = 'DemoSharedTaskInviteToken0123456789abcdefgh';
          return { invitation, invitationLink: `https://device-link.cindy.app/shared-task/join#${invitation}` };
        }
        if (command.action === 'close') {
          for (const [sid, val] of sharedTasks) {
            if (val.sharedTaskId === command.sharedTaskId) sharedTasks.delete(sid);
          }
        }
        return { ok: true };
      }
      case 'git-context:pr-refs:list-all': {
        if (deviceId !== 'runner-studio') return [];
        const now = Date.now();
        const workFoldKey = makeThreadKey(deviceId, DEMO_WORK_FOLD_SESSION_ID);
        const step = prReads.get(workFoldKey) ?? 0;
        prReads.set(workFoldKey, step + 1);
        const workFoldRefs = demoThreadPrEntries(DEMO_WORK_FOLD_SESSION_ID, step, now).map(
          (entry) => entry.ref,
        );
        const ghostPrRef: SessionPrRef = {
          id: `${DEMO_GHOST_CARDS_SESSION_ID}-pr-482`,
          sessionId: DEMO_GHOST_CARDS_SESSION_ID,
          owner: 'makecindy',
          repo: 'cindy',
          prNumber: 482,
          url: 'https://github.com/makecindy/cindy/pull/482',
          firstSeenAt: now - 2 * HOUR,
          lastSeenAt: now - 5 * 60_000,
        } as SessionPrRef;
        return [...workFoldRefs, ghostPrRef, ...allDemoPrRefs(now)];
      }
      case 'git-context:pr-refs:list': {
        const sessionId = String(args[0] ?? '');
        const now = Date.now();
        if (deviceId === 'runner-studio' && isDemoPrSession(sessionId)) {
          return demoPrRefs(sessionId, now);
        }
        if (deviceId === 'runner-studio' && sessionId === DEMO_GHOST_CARDS_SESSION_ID) {
          return [
            {
              id: `${DEMO_GHOST_CARDS_SESSION_ID}-pr-482`,
              sessionId: DEMO_GHOST_CARDS_SESSION_ID,
              owner: 'makecindy',
              repo: 'cindy',
              prNumber: 482,
              url: 'https://github.com/makecindy/cindy/pull/482',
              firstSeenAt: now - 2 * HOUR,
              lastSeenAt: now - 5 * 60_000,
            } as SessionPrRef,
          ];
        }
        const key = makeThreadKey(deviceId, sessionId);
        const step = prReads.get(key) ?? 0;
        prReads.set(key, step + 1);
        return demoThreadPrEntries(sessionId, step, now).map((entry) => entry.ref);
      }
      case 'git-context:pr-status': {
        const req = (args[0] ?? {}) as { sessionId: string; queries: PrIdentity[] };
        if (deviceId === 'runner-studio' && isDemoPrSession(req.sessionId)) {
          if (req.sessionId === DEMO_PR_LIVE_SESSION_ID) prLiveStory.start();
          return demoPrStatuses(req.sessionId, req.queries, Date.now());
        }
        const baseStatuses: PrStatusResult[] =
          deviceId === 'runner-studio' && req.sessionId === DEMO_GHOST_CARDS_SESSION_ID
            ? [ghostCards.getPrStatus()]
            : demoThreadPrEntries(
                req.sessionId,
                Math.max(0, (prReads.get(makeThreadKey(deviceId, req.sessionId)) ?? 1) - 1),
                Date.now(),
              )
                .map((entry) => entry.status)
                .filter((status): status is NonNullable<typeof status> => Boolean(status));
        const allStatuses = baseStatuses.map(
          (status) => prStatusOverrides.get(`${deviceId}\0${prStatusKey(status)}`) ?? status,
        );
        if (!Array.isArray(req.queries) || req.queries.length === 0) return allStatuses;
        const allowed = new Set(req.queries.slice(0, 10).map((q) => prStatusKey(q)));
        return allStatuses.filter((status) => allowed.has(prStatusKey(status)));
      }
      case 'git-context:mr-status': {
        const req = (args[0] ?? {}) as { sessionId?: string; queries?: PrIdentity[] };
        return deviceId === 'runner-studio' && req.sessionId
          ? demoPrStatuses(req.sessionId, req.queries, Date.now())
          : [];
      }
      case 'git-context:github-read': {
        await new Promise((resolve) => setTimeout(resolve, 700));
        const req = (args[0] ?? {}) as { args?: { pr?: { number?: number }; prNumber?: number; kind?: string } };
        const prNumber = Number(req.args?.pr?.number ?? req.args?.prNumber ?? 0);
        const statesAnswer = demoPrGithubRead(
          { ...req.args?.pr, number: prNumber },
          String(req.args?.kind ?? ''),
          Date.now(),
        );
        if (statesAnswer) return statesAnswer;
        const read = Math.max(0, (prReads.get(makeThreadKey(deviceId, DEMO_WORK_FOLD_SESSION_ID)) ?? 1) - 1);
        return demoPrDetailAnswer(prNumber, String(req.args?.kind ?? ''), read, Date.now());
      }
      case REMOTE_DESKTOP_CHANNEL:
        return handleRemoteDesktop(deviceId, args[0] as RemoteDesktopRequest);
      case MCP_APPS_INVOKE:
        return mcpAppsHost(
          typeof args[0] === 'string' ? args[0] : null,
          (args[1] ?? {}) as Record<string, unknown>,
        );
      case SETTINGS_NAVIGATE_CHANNEL: {
        await new Promise((resolve) => setTimeout(resolve, 900));
        const target = args[0] as SettingsNavigationTarget;
        const runner = runners.find((r) => r.deviceId === target.deviceId);
        if (!runner?.online || runner.platform !== 'darwin') {
          throw demoError('[IPC_ERROR] CHANNEL_NOT_ALLOWED', { code: 'IPC_ERROR' });
        }
        return { ok: true, deviceId: target.deviceId };
      }
      case DEVICE_REMOTE_SETTINGS_CHANNEL: {
        const req = args[0] as { command?: { command?: DeviceManageCommand } } | undefined;
        try {
          const management = await mcpManagement(deviceId, req!.command!.command!);
          return { ok: true, management };
        } catch (err) {
          const code = deviceManageErrorCode(err);
          if (code) return { ok: false, code };
          throw err;
        }
      }
      case 'maker:schedule:list':
        return schedules.filter((s) => s.executorId === deviceId).map(serializeScheduleRow);
      case 'maker:schedule:list-sidebar-index-runs': {
        const deviceSchedules = schedules.filter((s) => s.executorId === deviceId);
        const runs: Array<Record<string, unknown>> = [];
        const inflightRunIds: string[] = [];
        for (const sched of deviceSchedules) {
          const entries = runsByScheduleId.get(sched.id) ?? [];
          for (const entry of entries) runs.push({ ...entry, runId: entry.id });
          if (sched.running) {
            const existingRunning = entries.find((entry) => entry.status === 'running');
            if (existingRunning) {
              inflightRunIds.push(existingRunning.id);
            } else {
              const runId = `inflight-${sched.scheduleId}`;
              inflightRunIds.push(runId);
              runs.unshift({
                runId,
                scheduleId: sched.scheduleId,
                status: 'running',
                firedAt: sched.lastFiredAt ?? Date.now(),
                sessionId: sched.targetSessionId,
                readAt: Date.now(),
              });
            }
          }
        }
        return { runs, inflightRunIds };
      }
      case 'maker:schedule:get': {
        const found = schedules.find((s) => s.id === makeThreadKey(deviceId, String(args[0] ?? '')));
        return found ? serializeScheduleRow(found) : null;
      }
      case 'maker:schedule:get-inflight-count':
        return schedules.find((s) => s.id === makeThreadKey(deviceId, String(args[0] ?? '')))?.running ? 1 : 0;
      case 'maker:schedule:list-runs': {
        const key = makeThreadKey(deviceId, String(args[0] ?? ''));
        const limit = typeof args[1] === 'number' ? args[1] : 30;
        return (runsByScheduleId.get(key) ?? []).slice(0, limit).map((r) => ({ ...r }));
      }
      case 'maker:schedule:pause': {
        const key = makeThreadKey(deviceId, String(args[0] ?? ''));
        schedules = schedules.map((s) =>
          s.id === key
            ? { ...s, status: 'paused', running: false, nextFireAt: null, unreadCount: 0, unreadFailedCount: 0, pendingReadCount: 0 }
            : s,
        );
        return { ok: true };
      }
      case 'maker:schedule:resume': {
        const key = makeThreadKey(deviceId, String(args[0] ?? ''));
        schedules = schedules.map((s) => (s.id === key ? { ...s, status: 'active', nextFireAt: Date.now() + 2 * HOUR } : s));
        return { ok: true };
      }
      case 'maker:schedule:run-now': {
        const key = makeThreadKey(deviceId, String(args[0] ?? ''));
        const target = schedules.find((s) => s.id === key);
        if (!target) return {};
        const now = Date.now();
        const newRun: ScheduleRunEntry = {
          id: `demo-run-${nextSeq++}`,
          scheduleId: target.scheduleId,
          executorId: target.executorId,
          sessionId: target.targetSessionId,
          threadId: target.targetThreadId,
          firedAt: now,
          finishedAt: now + 2_500,
          status: 'success',
          errorMsg: null,
          resultText: 'Triggered manually from Nara demo runtime.',
          triggerSource: null,
          readAt: now,
        };
        runsByScheduleId.set(key, [newRun, ...(runsByScheduleId.get(key) ?? [])]);
        schedules = schedules.map((s) =>
          s.id === key
            ? {
                ...s,
                running: false,
                hasActiveFailure: false,
                activeFailures: null,
                lastFiredAt: now,
                lastFinishedAt: now + 2_500,
                latestRunStatus: 'success',
                latestRunAt: now,
              }
            : s,
        );
        return {};
      }
      case 'maker:schedule:delete': {
        const key = makeThreadKey(deviceId, String(args[0] ?? ''));
        schedules = schedules.filter((s) => s.id !== key);
        runsByScheduleId.delete(key);
        return { ok: true };
      }
      case 'maker:project-automation:remove-schedule': {
        const target = (args[0] ?? {}) as { workingDir?: string; id?: string };
        const removed = schedules.find(
          (s) => s.executorId === deviceId && s.workingDir === target.workingDir && s.projectConfigId === target.id,
        );
        if (removed) {
          schedules = schedules.filter((s) => s.id !== removed.id);
          runsByScheduleId.delete(removed.id);
        }
        return { ok: true };
      }
      case 'maker:schedule:mark-schedule-runs-read': {
        const key = makeThreadKey(deviceId, String(args[0] ?? ''));
        const now = Date.now();
        const runs = runsByScheduleId.get(key);
        if (runs) runsByScheduleId.set(key, runs.map((r) => (r.readAt ? r : { ...r, readAt: now })));
        schedules = schedules.map((s) =>
          s.id === key ? { ...s, unreadCount: 0, unreadFailedCount: 0, pendingReadCount: 0 } : s,
        );
        return { ok: true };
      }
      case RICH_ANSWER_CALL_CHANNEL: {
        const request = args[1] as RichCallRequest;
        if (request.tool !== 'capture_frames') return { ok: false, message: '' };
        const scene = typeof request.args.scene === 'string' ? request.args.scene : '';
        return {
          ok: true,
          result: {
            frames: [
              { name: `${scene} · 01`, ms: 4.31, state: '待优化' },
              { name: `${scene} · 02`, ms: 3.96, state: '达标' },
              { name: `${scene} · 03`, ms: 3.88, state: '达标' },
            ],
          },
        };
      }
      case 'local-db:orca-workflows:list-workers-by-lead':
        return (orcaWorkersByLead.get(makeThreadKey(deviceId, String(args[0] ?? ''))) ?? []).map(serializeOrcaWorker);
      case 'local-db:orca-workflows:get-by-worker-session': {
        const workerKey = makeThreadKey(deviceId, String(args[0] ?? ''));
        const rec = records.get(workerKey);
        if (rec?.thread.orcaLeadSessionId) return { leadSessionId: rec.thread.orcaLeadSessionId };
        for (const [leadId, workers] of orcaWorkersByLead) {
          const leadRec = records.get(leadId);
          if (!leadRec || leadRec.thread.executorId !== deviceId) continue;
          if (workers.some((w) => makeThreadKey(deviceId, w.sessionId) === workerKey)) {
            return { leadSessionId: leadRec.thread.sessionId };
          }
        }
        return null;
      }
      case 'maker:collaboration-settings:get':
        return { ...DEFAULT_ORCA_COLLABORATION_SETTINGS, remoteWorkerModel: { agent: 'codex', model: 'gpt-5.3-codex', effort: 'high' } };
      case 'maker:plugins:get-state':
        return { effectiveEnabled: scenario !== 'offline', collabWorkspaceKind: args[2] };
      case ORCA_EXECUTION_DEVICES_CHANNEL:
        return {
          devices: runners
            .filter((r) => r.remoteControlEnabled && r.deviceId !== deviceId)
            .map((r) => ({ deviceId: r.deviceId, name: r.name, platform: r.platform, supported: true })),
        };
      case ORCA_WORKER_PROJECT_CONTEXT_CHANNEL: {
        const lead = recOf(args[0])?.thread;
        if (!lead) throw new Error('Thread not found');
        if (typeof args[1] === 'string') return workerProjectInfo(deviceId, args[1]);
        const recordedDirectory = lead.workingDir ?? '';
        const state = projectsOf(deviceId);
        return {
          recordedDirectory,
          inherited: recordedDirectory
            ? workerProjectInfo(deviceId, recordedDirectory)
            : { directory: '', baseRepo: null, exists: false },
          dialogue: !recordedDirectory,
          projects: state.directories
            .filter((entry) => entry.path !== recordedDirectory)
            .map((entry) => ({
              path: entry.path,
              name: state.aliases.get(entry.path) ?? basenameOf(entry.path),
              missing: !state.folders.has(entry.path),
            })),
        };
      }
      case 'maker:session:enable-orca': {
        const leadSessionId = String(args[0] ?? '');
        const options = args[1] as OrcaEnableTeamOptions;
        return spawnOrcaWorker(
          makeThreadKey(deviceId, leadSessionId),
          { ...options, agent: options.workerAgent, task: options.delegateTask },
          true,
        );
      }
      case 'maker:session:disable-orca': {
        const leadThreadId = makeThreadKey(deviceId, String(args[0] ?? ''));
        const leadRec = records.get(leadThreadId);
        if (!leadRec) return null;
        leadRec.thread = { ...leadRec.thread, orcaRole: null };
        for (const w of orcaWorkersByLead.get(leadThreadId) ?? []) {
          const wKey = w.executionDevice
            ? makeThreadKey(w.executionDevice.deviceId, w.executionDevice.remoteSessionId)
            : makeThreadKey(deviceId, w.sessionId);
          const wRec = records.get(wKey);
          if (wRec) wRec.thread = { ...wRec.thread, status: 'archived', running: false };
        }
        orcaWorkersByLead.delete(leadThreadId);
        return null;
      }
      case 'maker:worker:create': {
        const { leadSessionId, ...options } = args[0] as OrcaCreateWorkerOptions & { leadSessionId: string };
        return spawnOrcaWorker(
          makeThreadKey(deviceId, leadSessionId),
          { ...options, task: options.initialTask },
          false,
        );
      }
      case 'maker:worker:switch-focus': {
        const { leadSessionId, workerIdOrLabel } = args[0] as { leadSessionId: string; workerIdOrLabel: string };
        return updateOrcaWorkers(deviceId, leadSessionId, (w) => {
          const focused = w.workerId === workerIdOrLabel || w.label === workerIdOrLabel || w.sessionId === workerIdOrLabel;
          return w.focused === focused ? w : { ...w, focused };
        });
      }
      case 'maker:worker:acknowledge-done': {
        const { leadSessionId, workerId } = args[0] as { leadSessionId: string; workerId: string };
        return updateOrcaWorkers(deviceId, leadSessionId, (w) =>
          w.workerId === workerId && w.status === 'done' ? { ...w, status: 'idle' } : w,
        );
      }
      case 'maker:worker:update': {
        const { leadSessionId, workerId, role, label } = args[0] as OrcaUpdateWorkerOptions & {
          leadSessionId: string;
          workerId: string;
        };
        return updateOrcaWorkers(deviceId, leadSessionId, (w) => {
          if (w.workerId !== workerId) return w;
          const nextRole = role?.trim() || w.role;
          const nextLabel = label?.trim() || w.label;
          return { ...w, role: nextRole, label: nextLabel, title: orcaWorkerSessionTitle(nextRole, nextLabel ?? nextRole) };
        });
      }
      case 'maker:worker:archive': {
        const { leadSessionId, workerId } = args[0] as { leadSessionId: string; workerId: string };
        const leadId = makeThreadKey(deviceId, leadSessionId);
        const list = orcaWorkersByLead.get(leadId);
        if (!list) return null;
        const target = list.find((w) => w.workerId === workerId || w.sessionId === workerId);
        if (target) {
          const targetDeviceId = target.executionDevice?.deviceId ?? deviceId;
          const targetSessionId = target.executionDevice?.remoteSessionId ?? target.sessionId;
          const wRec = records.get(makeThreadKey(targetDeviceId, targetSessionId));
          if (wRec) {
            wRec.thread = { ...wRec.thread, status: 'archived', running: false };
            pushRemote(targetDeviceId, 'local-db:sessions:patched', {
              sessionId: targetSessionId,
              patch: { status: 'archived' },
            });
          }
        }
        const remaining = list.filter((w) => w !== target);
        if (remaining.length > 0 && !remaining.some((w) => w.focused)) {
          remaining[0] = { ...remaining[0]!, focused: true };
        }
        orcaWorkersByLead.set(leadId, remaining);
        return null;
      }
      case 'maker:session-background-tasks:list':
        return { tasks: [...(backgroundCommands.get(makeThreadKey(deviceId, String(args[0] ?? ''))) ?? [])], pendingContinuations: 0 };
      case 'maker:background-task:output-tail': {
        const key = makeThreadKey(deviceId, String(args[0] ?? ''));
        const taskId = String(args[1] ?? '');
        if (!backgroundCommands.get(key)?.some((task) => task.taskId === taskId)) {
          return { ok: false, reason: 'not_found' };
        }
        const tick = Math.floor(Date.now() / 1000);
        const text =
          taskId === 'demo-bg-dev'
            ? [
                '> @cindy/nara@0.0.0 dev:web',
                '> vite --config web/vite.config.ts',
                '',
                '  VITE v6.3.5  ready in 412 ms',
                '',
                '  ➜  Local:   http://localhost:5173/',
                '  ➜  Network: http://192.168.1.24:5173/',
                `[vite] hmr update /src/components/ThreadView.tsx (x${(tick % 7) + 1})`,
              ].join('\n')
            : Array.from({ length: 24 }, (_, i) =>
                i % 6 === 5
                  ? ` Test Files  1 passed (1)   Tests  ${48 + (i % 4)} passed`
                  : ` ✓ transcriptModel > case ${tick - 24 + i} (${(i * 7) % 40} ms)`,
              ).join('\n');
        return { ok: true, text, size: text.length, ageMs: (tick % 5) * 1000, truncated: false };
      }
      case 'maker:agent-task:stop': {
        await new Promise((resolve) => setTimeout(resolve, 700));
        const key = makeThreadKey(deviceId, String(args[0] ?? ''));
        const taskId = String(args[1] ?? '');
        const list = backgroundCommands.get(key);
        if (list) backgroundCommands.set(key, list.filter((task) => task.taskId !== taskId));
        return { ok: true };
      }
      default:
        throw demoError(`[CHANNEL_NOT_ALLOWED] ${channel}`, { code: 'CHANNEL_NOT_ALLOWED' });
    }
  };

  let linkUp = scenario !== 'offline';
  const present = (runner: RunnerDevice): RunnerDevice => ({
    ...runner,
    online: runner.online && linkUp,
  });
  const assertLink = (): void => {
    if (!linkUp) {
      throw demoError('not connected to relay', { code: 'NOT_CONNECTED', uncertainDelivery: false });
    }
  };
  const settleAskRow = (rec: DemoThreadRecord, persistId: string | undefined, patch: Record<string, unknown>) => {
    const row = persistId ? rec.messages.find((message) => message.clientId === persistId) : undefined;
    if (!row || typeof row.content !== 'string') return;
    row.content = JSON.stringify({ ...(JSON.parse(row.content) as Record<string, unknown>), ...patch });
  };

  const withdrawQuestion = (requestId: string, reason: string): boolean => {
    for (const rec of records.values()) {
      const index = rec.pendingInteractions.findIndex((entry) => entry.request?.requestId === requestId);
      const entry = rec.pendingInteractions[index];
      if (!entry) continue;
      rec.pendingInteractions.splice(index, 1);
      rec.thread.pendingInteractionCount = rec.pendingInteractions.length;
      rec.thread.needsYou = rec.pendingInteractions.length > 0;
      if (!rec.thread.needsYou && rec.thread.waitingOn === 'user') rec.thread.waitingOn = 'none';
      settleAskRow(rec, entry.persistId, { status: 'cancelled', withdrawalReason: reason });
      pushRemote(rec.thread.executorId, 'maker:interaction-dismissed', {
        sessionId: rec.thread.sessionId,
        requestId,
        reason: 'question_withdrawn',
        withdrawalReason: reason,
      });
      return true;
    }
    return false;
  };

  const setOnline = (online: boolean): void => {
    if (online === linkUp) return;
    linkUp = online;
    emit({ type: 'status', data: getStatusSnapshot() });
    for (const runner of runners) {
      if (!runner.online) continue;
      emit({
        type: 'presence',
        data: {
          ...present(runner),
          lastSeenAt: Date.now(),
          becameConnectable: online,
          connectivityChanged: true,
        },
      } as BrowserControllerEvent);
    }
  };

  const getStatusSnapshot = (): ControllerStatus => {
    const signedIn = auth.getState().authenticated;
    const offline = !linkUp || !signedIn;
    return {
      status: !signedIn ? 'offline' : offline ? 'reconnecting' : 'online',
      primaryEncrypted: !offline,
      agentNetActive: !offline,
      issue:
        !linkUp && signedIn
          ? {
              kind: 'relay_unreachable',
              detail: 'Simulated offline state (?demo=offline): waiting for relay reconnect.',
            }
          : null,
      linkedDeviceIds: runners.filter((r) => r.linked).map((r) => r.deviceId),
      recentLogs: [...logs],
    };
  };

  const listDevices = async (): Promise<RunnerDevice[]> =>
    attachDeviceListSnapshotMeta(
      runners.map(present),
      {
        directoryConfirmed: linkUp,
        allDirectoriesConfirmed: linkUp,
        presenceEpoch: 0,
      },
    );

  return {
    emit,
    isEmitting: (event) => event === currentOutgoing,
    projectsOf,
    buddiesForSnapshot: (at: number) => buddySettings.listBuddyProfiles(runners, records, at),
    dispose: () => {
      demoAgents.dispose();
      pluginOauthHost.dispose();
      clearAllTimers();
    },
    start: async () => undefined,
    stop: async () => {
      clearAllTimers();
    },
    onEvent: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getStatusSnapshot,
    listDevices,
    getLatestDirectorySnapshot: () => ({
      runners: runners.map(present),
      directoryConfirmed: linkUp,
      directoryComplete: linkUp,
      presenceEpoch: 0,
    }),
    reconcileDevicesWithLivePresence: (devices) => [...devices],
    hasNewerOnlinePresence: () => false,
    checkSuspendWake: () => 0,
    notifyForegroundResume: () => undefined,
    hasValidCachedAgentNetCertificate: () => false,
    isCarrierEndToEndEncrypted: () => true,
    isPeerUsingCompatibilityRelay: (deviceId) =>
      runners.find((r) => r.deviceId === deviceId)?.transport === 'device-link',
    peerSupportsCapability: (deviceId, capability) =>
      (capability === MCP_APP_VIEW_PACKAGE_CAPABILITY || capability === DEVICE_LINK_CAPABILITY_HISTORY_VIEW_V1) &&
      Boolean(runners.find((r) => r.deviceId === deviceId)?.online),
    ensureLink: async (deviceId) => {
      const online = Boolean(runners.find((r) => r.deviceId === deviceId)?.online);
      return {
        appVersion: '0.19.4',
        allowlistHash: 'demo',
        capabilities: online ? [MCP_APP_VIEW_PACKAGE_CAPABILITY] : [],
      };
    },
    subscribe: async (deviceId, topics: Topic[]) => {
      for (const topic of topics) {
        if (topic.startsWith('session:')) {
          startLiveStreamIfRunning(makeThreadKey(deviceId, topic.slice('session:'.length)));
        }
      }
    },
    unsubscribe: async (deviceId, topics: Topic[]) => {
      for (const topic of topics) {
        if (topic.startsWith('session:')) {
          clearThreadTimers(makeThreadKey(deviceId, topic.slice('session:'.length)));
        }
      }
    },
    invoke: async <T = unknown>(
      deviceId: string,
      channel: string,
      args: unknown[] = [],
      opts?: Parameters<BrowserControllerPort['invoke']>[3],
    ): Promise<T> => {
      assertLink();
      opts?.beforeDispatch?.();
      opts?.preSend?.();
      opts?.checkCarrier?.('primary');
      opts?.onRequestWritten?.();
      return (await dispatch(deviceId, channel, args)) as T;
    },
    recordLog: (level, message) => {
      logs.push({ at: Date.now(), level, message });
    },
    clearLogs: () => {
      logs.length = 0;
    },
    rejoinDevice: async (): Promise<RejoinDeviceResult> => ({ agentNet: 'rejoined' }),
    renameDevice: async (deviceId, name, assertScopeCurrent) => {
      assertScopeCurrent?.();
      const trimmed = name.trim();
      if (!trimmed) throw new Error('Device name is required');
      const runner = runners.find((r) => r.deviceId === deviceId);
      if (!runner) throw new Error('Device not found');
      runner.name = trimmed;
      for (const rec of records.values()) {
        if (rec.thread.executorId === deviceId) rec.thread.executorName = trimmed;
      }
      return { deviceId, name: trimmed };
    },
    deleteDevice: async (deviceId, assertScopeCurrent) => {
      assertScopeCurrent?.();
      const index = runners.findIndex((r) => r.deviceId === deviceId);
      if (index < 0) throw demoError('Device not found', { code: 'NOT_FOUND', status: 404 });
      if (runners[index]!.online) throw demoError('Device is online', { code: 'DEVICE_ONLINE' });
      runners.splice(index, 1);
      for (const [key, rec] of records) {
        if (rec.thread.executorId === deviceId) records.delete(key);
      }
      schedules = schedules.filter((s) => s.executorId !== deviceId);
      return { deviceId, deleted: true };
    },
    uploadAttachment: async (_deviceId, file, opts): Promise<NaraSerializedAttachment> => {
      opts?.signal?.throwIfAborted();
      assertLink();
      if (file.size <= 0) throw new Error('Cannot upload an empty file');
      opts?.onProgress?.(Math.floor(file.size / 2), file.size);
      const sha256 = await sha256BlobHex(file, { signal: opts?.signal });
      opts?.onProgress?.(file.size, file.size);
      const attachment = buildUploadedAttachment({
        ossKey: `demo/uploads/${nextSeq++}-${file.name}`,
        name: file.name,
        size: file.size,
        sha256,
        mimeType: effectiveUploadMimeType(file.type || undefined),
      });
      if (attachment.category === 'image') {
        sentMediaPreviewCache.register(
          [attachment.url ?? attachment.path, `sha256:${attachment.sha256}`],
          file,
          attachment.mimeType,
        );
      }
      return attachment;
    },
    discardUploadedAttachment: async () => undefined,
    fetchRemoteMedia: async (deviceId, url, opts) => {
      const effectiveVideoCompat = resolvePeerVideoCompat(deviceId, opts?.videoCompat);
      const localHit = sentMediaPreviewCache.lookup(url, opts?.sha256);
      if (localHit && isCompatibleCachedMediaMime(localHit.mimeType, effectiveVideoCompat)) {
        return { url: localHit.url, mimeType: localHit.mimeType, size: localHit.size };
      }
      if (url === DEMO_CLARA_AVATAR_URL) {
        const blob = new Blob([DEMO_CLARA_AVATAR_SVG], { type: 'image/svg+xml' });
        const objectUrl = URL.createObjectURL(blob);
        return { url: objectUrl, mimeType: blob.type, size: blob.size, revoke: () => URL.revokeObjectURL(objectUrl) };
      }
      const commandImage = demoCommandImage(url);
      if (commandImage) {
        const objectUrl = URL.createObjectURL(commandImage);
        return { url: objectUrl, mimeType: commandImage.type, size: commandImage.size, revoke: () => URL.revokeObjectURL(objectUrl) };
      }
      const mailBanner = demoMailBannerPng(url);
      if (mailBanner !== null) {
        const blob = new Blob([mailBanner as BlobPart], { type: 'image/png' });
        const objectUrl = URL.createObjectURL(blob);
        return { url: objectUrl, mimeType: blob.type, size: blob.size, revoke: () => URL.revokeObjectURL(objectUrl) };
      }
      const pdf = demoFilePdf(url);
      if (pdf !== null) {
        const blob = new Blob([pdf as BlobPart], { type: 'application/pdf' });
        const objectUrl = URL.createObjectURL(blob);
        return { url: objectUrl, mimeType: blob.type, size: blob.size, revoke: () => URL.revokeObjectURL(objectUrl) };
      }
      const binary = demoFileBinary(url);
      if (binary !== null) {
        const effectiveMimeType =
          effectiveVideoCompat === 'mp4' && binary.mimeType.toLowerCase().startsWith('video/webm')
            ? 'video/mp4'
            : binary.mimeType;
        const blob = new Blob([binary.bytes as BlobPart], { type: effectiveMimeType });
        const objectUrl = URL.createObjectURL(blob);
        return { url: objectUrl, mimeType: blob.type || effectiveMimeType, size: blob.size, revoke: () => URL.revokeObjectURL(objectUrl) };
      }
      const text = demoFileText(url) ?? demoWorkspaceFileText(url);
      if (text !== null) {
        const blob = new Blob([text], { type: demoFileMimeType(url) });
        const objectUrl = URL.createObjectURL(blob);
        return { url: objectUrl, mimeType: blob.type, size: blob.size, revoke: () => URL.revokeObjectURL(objectUrl) };
      }
      throw new Error('Demo remote media unavailable');
    },
    loadRemoteDesktopIce: async () => ({ kind: 'stun' }),
    focusDemoWindowDisplay,
    setOnline,
    withdrawQuestion,
  };
}

function buildSeededCache(
  scenario: DemoScenario,
  seed: ReturnType<typeof buildDemoSeed>,
  projectsOf: (deviceId: string) => DemoDeviceProjects,
  buddiesForSnapshot: (now: number) => BuddyProfile[],
  now: number,
): BrowserLocalCachePort {
  if (scenario === 'login' || scenario === 'empty') {
    return createDemoLocalCache([], [], scenario);
  }
  const buddies = buddiesForSnapshot(now);
  const snapshots: CachedThreadsSnapshotEntry[] = (['active', 'archived'] as const).map((status) => {
    const threads = [...seed.records.values()]
      .map((rec) => ({
        ...rec.thread,
        projectIcon: projectsOf(rec.thread.executorId).icons.get(rec.thread.projectDir ?? '') ?? null,
      }))
      .filter((t) => t.status === status)
      .sort(compareThreadsByRecency);
    return {
      key: `${DEMO_SCOPE}::${status}`,
      scope: DEMO_SCOPE,
      status,
      savedAt: now,
      data: {
        threads,
        buddies,
        counts: {
          total: threads.length,
          running: threads.filter((t) => t.running).length,
          needsYou: threads.filter((t) => t.needsYou).length,
        },
        runners: seed.runners.map((r) => ({ ...r })),
        errors: [],
      },
    };
  });
  const messages: CachedThreadMessagesEntry[] = [...seed.records.values()].map((rec) => {
    const all = formatDemoMessages(rec);
    const hasMoreOlder = all.length > 80;
    const page = hasMoreOlder ? all.slice(all.length - 80) : all;
    const data: ThreadMessagesResponse = {
      threadId: rec.thread.id,
      executorId: rec.thread.executorId,
      sessionId: rec.thread.sessionId,
      session: serializeSessionRow(rec),
      messages: [...page].reverse(),
      pendingInteractions: [...rec.pendingInteractions],
      inTurn: rec.inTurn,
      hasMoreOlder,
    };
    return {
      key: `${DEMO_SCOPE}::${rec.thread.id}`,
      scope: DEMO_SCOPE,
      threadKey: rec.thread.id,
      data,
      savedAt: now,
      lastAccessedAt: now,
    };
  });
  return createDemoLocalCache(snapshots, messages, scenario);
}

export function createDemoRuntime(scenario: DemoScenario): DemoNaraRuntime {
  const now = Date.now();
  const seed = buildDemoSeed(scenario, now);
  const count = typeof window === 'undefined' ? null : new URLSearchParams(window.location.search).get('buddies');
  if(count==='1'){
    for(const [id, record] of seed.records){
      if(record.thread.companionId==='bot-clara'||record.thread.companionId==='bot-dash') seed.records.delete(id);
    }
  }
  if(count==='10'){
    const main=seed.records.get('runner-studio::sess-buddy-dash-main');
    if(main)main.thread.running=true;
  }
  const schedSeed = buildDemoSchedules(scenario, now);
  const auth = createDemoAuth(scenario);
  const controller = createDemoController(scenario, auth, seed, schedSeed);
  const localCache = buildSeededCache(
    scenario,
    seed,
    controller.projectsOf,
    controller.buddiesForSnapshot,
    now,
  );
  const tabLeader = new TabConnectionLeader({
    buildVersion: getCurrentBuildVersion(),
    runtimeVersion: getCurrentRuntimeVersion(),
    channelName: `nara_demo_leader_${scenario}_v1`,
    storageKey: `nara_demo_lease_${scenario}_v1`,
    lockName: `nara_demo_lock_${scenario}_v1`,
  });
  const runtime = new BrowserNaraRuntime({
    auth,
    controller,
    localCache,
    tabLeader,
    hubChannelName: `nara_demo_hub_${scenario}_v1`,
  });

  const baseEmit = runtime.state.emit;
  const baseDispose = runtime.dispose.bind(runtime);
  const baseBootstrap = runtime.bootstrap.bind(runtime);
  const demo = runtime as unknown as DemoNaraRuntime;
  const seededThreadIds = [...seed.records.keys()];

  demo.emit = (event: NaraRuntimeEvent) => {
    if (!controller.isEmitting(event) && CONTROLLER_EVENT_TYPES.has(event.type)) {
      if (event.type === 'remote-push' && event.data && typeof event.data === 'object') {
        const pushData = event.data as {
          deviceId?: string;
          channel?: string;
          payload?: { sessionId?: string; message?: RawMessage } | null;
        };
        if (pushData.channel === 'local-db:messages:created' && typeof pushData.deviceId === 'string') {
          const sessionId = typeof pushData.payload?.sessionId === 'string' ? pushData.payload.sessionId : '';
          const message = pushData.payload?.message;
          if (sessionId && message && typeof message === 'object') {
            const rec = seed.records.get(makeThreadKey(pushData.deviceId, sessionId));
            if (rec) {
              const exists = rec.messages.some(
                (m) =>
                  (typeof message.id === 'string' && message.id !== '' && m.id === message.id) ||
                  (typeof message.clientId === 'string' &&
                    message.clientId !== '' &&
                    m.clientId === message.clientId),
              );
              if (!exists) {
                rec.messages.push(message);
              }
            }
          }
        }
      }
      controller.emit(event as BrowserControllerEvent);
      return;
    }
    baseEmit(event);
  };
  demo.setOnline = controller.setOnline;
  demo.withdrawQuestion = controller.withdrawQuestion;
  const followBrowser = () => controller.setOnline(navigator.onLine);
  if (typeof window !== 'undefined' && scenario !== 'offline') {
    window.addEventListener('online', followBrowser);
    window.addEventListener('offline', followBrowser);
  }
  demo.dispose = () => {
    if (typeof window !== 'undefined') {
      window.removeEventListener('online', followBrowser);
      window.removeEventListener('offline', followBrowser);
    }
    controller.dispose();
    baseDispose();
  };
  demo.focusDemoWindowDisplay = (displayId: string) => controller.focusDemoWindowDisplay(displayId);
  if (scenario === 'default') {
    demo.bootstrap = async () => {
      const state = await baseBootstrap();
      if (typeof sessionStorage !== 'undefined') {
        await seedDemoOutbox(`${state.auth.region}:${state.auth.user?.id ?? ''}`, now);
      }
      return state;
    };
  }
  if (scenario === 'offline') {
    const schedulesCache = runtime.state.schedulesCacheByDevice;
    demo.bootstrap = async () => {
      const state = await baseBootstrap();
      schedulesCache.clear();
      for (const item of schedSeed.schedules) {
        const list = schedulesCache.get(item.executorId) ?? [];
        list.push({ ...item, executorOnline: false, running: false });
        schedulesCache.set(item.executorId, list);
      }
      await Promise.all(seededThreadIds.map((threadId) => runtime.prefetchThreadMessages(threadId)));
      return state;
    };
  }
  return demo;
}
