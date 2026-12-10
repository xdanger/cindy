/**
 * Dev-only fixture runtime for local Web UI polishing (`?demo=1`, `?demo=empty`,
 * `?demo=offline`, `?demo=login`).
 *
 * Strictly gated behind `import.meta.env.DEV` in `api.ts` so Vite tree-shakes
 * this module completely out of production bundles.
 */
import type { AuthRegion, ProviderConfig, SocialProvider } from '@cindy/auth-client';
import {
  SESSION_SYNC_CHANNEL,
  type SharedTaskHostCommand,
  type SharedTaskHostState,
  type DesktopVideoIceConfig,
  type RemoteDesktopRequest,
  type UnsentInputMutation,
} from '@cindy/device-link';
import { projectSlashCommandsInText } from '@cindy/maker-shared/composer-palette';
import type { SettingsNavigationTarget } from '@cindy/maker-shared/settings-navigation';
import {
  normalizeInputProjection,
  resolveQueuedInputMoveTarget,
  type QueuedInputMoveDirection,
} from '../inputProjection';
import { REGION_PUBLIC_ENDPOINTS } from '../regionEndpoints';
import { makeThreadKey } from '../threadKey';
import {
  DEFAULT_ORCA_COLLABORATION_SETTINGS,
  type OrcaCollaborationSettings,
  type OrcaTeamWorker,
} from '@cindy/maker-shared/orca-team';
import {
  EMPTY_PR_DETAILS,
  TASK_TAG_PRESETS,
  normalizePrDetail,
  readPrDetailRows,
  type PrDetailKind,
  type PrDetails,
  type PrIdentity,
  type SessionDeleteTarget,
  type TaskTag,
  type TaskTagRequest,
  type TaskTagResult,
} from '@cindy/maker-shared';
import {
  buildUploadedAttachment,
  effectiveUploadMimeType,
  stringifyPersistedUserContent,
  type NaraSerializedAttachment,
} from '../attachments';
import { sentMediaPreviewCache, sha256BlobHex } from '../net/browserMedia';
import type {
  CachedExecutorComposerPrefs,
  CachedScopePrefs,
  ExecutorComposerPrefsPatch,
  ScopePrefsPatch,
  ThreadLiveSnapshot,
} from '../net/browserRuntime';
import {
  createRpcDispatcher,
  createSharedNaraRpcHandlers,
  type NaraRpcSchema,
  type RpcEndpoint,
} from '../net/rpcContract';
import type {
  CloudAuthContext,
  NaraRuntime,
  NaraRuntimeEvent,
  ThreadWorkDetailRef,
  ThreadWorkDetailsResult,
} from '../net/runtimeContract';
import { cloneExecutorComposerPrefs, mergeExecutorComposerPrefs } from '../net/localCache';
import { planThreadModelSwitch, type ThreadModelRoute } from '../modelPickerPure';
import {
  mergeSlashCommands,
  type ListSlashCommandsParams,
  type ListSlashCommandsResult,
  type SlashCommandRange,
} from '../slashCommands';
import { TabConnectionLeader, type TabLeadershipState } from '../net/tabLeader';
import { TabSyncHub } from '../net/tabSyncHub';
import { getCurrentBuildVersion } from '../versionUpdate';
import { ThreadLiveStateStore } from '../net/threadLiveState';
import type { PendingThreadCreation } from '../pendingThreadCreation';
import { compareThreadsByRecency } from '../threadFilters';
import type {
  AppStateResponse,
  AuthState,
  BuddyProfile,
  ControllerStatus,
  CreateThreadPayload,
  DeleteMessageResult,
  ForkThreadResult,
  LogEntry,
  MovedThreadProjectResult,
  NaraRemoteRunnerCatalog,
  OrcaCollabPolicyResult,
  OrcaCreateWorkerOptions,
  OrcaEnableTeamOptions,
  OrcaExecutionDeviceOption,
  OrcaTeamMutationResult,
  OrcaWorkerProjectContext,
  OrcaWorkerProjectInfo,
  OrcaWorkerProjectSupport,
  OrcaUpdateWorkerOptions,
  PendingSsoLogin,
  RawMessage,
  RunnerDevice,
  RunnerMetaResponse,
  RunnerDirectoryListing,
  RunnerProjectAliasesSnapshot,
  NaraProjectOrderSnapshot,
  RunnerProjectCatalog,
  RunnerProjectOption,
  SaveRunnerProjectInput,
  RunnerRemoteCatalogsResult,
  RunScheduleNowResult,
  ScheduleRunEntry,
  SchedulesResponse,
  SsoDiscovery,
  SwitchThreadModelPayload,
  SwitchThreadModelResult,
  ThreadInputProjection,
  ThreadMessagesResponse,
  ThreadMetaPatch,
  ThreadModelSwitchIntent,
  ThreadsResponse,
  UnifiedSchedule,
  UnifiedThread,
  WorktreeRemovalPreflight,
} from '../types';
import { sortUnifiedSchedules } from '../schedules';
import { applyDemoQueueMove, applyDemoUnsentMutation } from './demoQueue';
import { readDemoProviderUsage, readDemoUsageOverview } from './demoProviderUsage';
import type { RichCallRequest, RichPluginCallResult } from '@cindy/maker-shared/rich-answer';
import {
  DEMO_WORK_FOLD_SESSION_ID,
  buildDemoWorkScript,
  demoPrDetailAnswer,
  demoThreadPrEntries,
} from './demoWorkFold';
import type { ThreadPrEntry } from '../prStatus';
import type { ProviderUsageDeviceRead } from '../net/providerUsageRead';
import type { UsageOverview } from '../providerUsage';
import type { DeviceManageCommand, DeviceManageResult } from '../mcpSettings';
import { createDemoMcpManagement } from './demoMcpManagement';
import { demoFileText } from './demoFiles';
import { buildDemoProviders, buildDemoRemoteCatalogs } from './demoProviders';
import { buildDemoSchedules } from './demoSchedules';
import {
  HOUR,
  buildDemoSeed,
  type DemoScenario,
  type DemoThreadRecord,
} from './demoSeed';

export type { DemoScenario };

interface DemoDeviceProjects {
  directories: Array<{ path: string; lastUsedAt: number }>;
  folders: Set<string>;
  aliases: Map<string, string>;
  icons: Map<string, string>;
  muted: Set<string>;
}

/** The demo devices' home is `/workspace`: `~` and relative paths resolve against it. */
function demoAbsolutePath(path: string): string {
  const trimmed = path.trim();
  const joined = trimmed.startsWith('/') ? trimmed : `/workspace/${trimmed.replace(/^~\/?/, '')}`;
  return joined.replace(/\/+$/, '') || '/';
}

export function parseDemoScenario(search: string): DemoScenario | null {
  const params = new URLSearchParams(search);
  const raw = params.get('demo')?.trim().toLowerCase();
  if (!raw || raw === '0' || raw === 'false' || raw === 'off') return null;
  if (raw === 'empty') return 'empty';
  if (raw === 'offline') return 'offline';
  if (raw === 'login') return 'login';
  if (raw === 'legacy') return 'legacy';
  return 'default';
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
  return {
    workingDir: options.workingDir,
    projectDir,
    projectName: projectDir.split('/').filter(Boolean).pop() ?? projectDir,
  };
}

interface DemoFullSyncStatePayload {
  state: AppStateResponse;
  liveSnapshots: ThreadLiveSnapshot[];
  pendingCreations: Record<string, PendingThreadCreation>;
  records: Array<[string, DemoThreadRecord]>;
  runners: RunnerDevice[];
}

type DemoRpcSchema = NaraRpcSchema<DemoFullSyncStatePayload> & {
  getDemoRecords: RpcEndpoint<[], Array<[string, DemoThreadRecord]>>;
};

export class DemoNaraRuntime implements NaraRuntime {
  private readonly scenario: DemoScenario;
  private region: AuthRegion = 'global';
  private authenticated: boolean;
  private readonly runners: RunnerDevice[];
  private readonly records: Map<string, DemoThreadRecord>;
  private readonly orcaWorkersByLead: Map<string, OrcaTeamWorker[]>;
  private readonly logs: LogEntry[];
  private schedules: UnifiedSchedule[];
  private readonly runsByScheduleId: Map<string, ScheduleRunEntry[]>;
  private readonly listeners = new Set<(event: NaraRuntimeEvent) => void>();
  private readonly activeTimers = new Map<string, number[]>();
  private readonly liveThreads = new ThreadLiveStateStore();
  private readonly tabLeader: TabConnectionLeader;
  private readonly tabHub: TabSyncHub<NaraRuntimeEvent, DemoRpcSchema>;
  private readonly dispatchHubRpc: ReturnType<typeof createRpcDispatcher<DemoRpcSchema>>;
  private mirroredPendingCreations: Record<string, PendingThreadCreation> = {};
  private bootstrapped = false;
  private nextSeq = 1;
  private readonly backgroundCommandsByThread = new Map<string, Array<Record<string, unknown>>>([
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

  constructor(scenario: DemoScenario) {
    this.scenario = scenario;
    this.authenticated = scenario !== 'login';
    const now = Date.now();
    const seed = buildDemoSeed(scenario, now);
    this.runners = seed.runners;
    this.records = seed.records;
    this.orcaWorkersByLead = seed.orcaWorkersByLead;
    this.logs = seed.logs;
    const schedSeed = buildDemoSchedules(scenario, now);
    this.schedules = schedSeed.schedules;
    this.runsByScheduleId = schedSeed.runsByScheduleId;

    this.tabLeader = new TabConnectionLeader({
      buildVersion: getCurrentBuildVersion(),
      channelName: `nara_demo_leader_${scenario}_v1`,
      storageKey: `nara_demo_lease_${scenario}_v1`,
      lockName: `nara_demo_lock_${scenario}_v1`,
    });
    this.dispatchHubRpc = createRpcDispatcher<DemoRpcSchema>({
      ...createSharedNaraRpcHandlers(this),
      getFullSyncState: () => ({
        state: {
          auth: this.buildAuthState(),
          controller: this.buildControllerStatus(),
          credentialStorageMode: 'memory' as const,
          endpoints: {
            region: this.region,
            authApiBaseUrl: REGION_PUBLIC_ENDPOINTS[this.region].authApiBaseUrl,
            agentNetApiBaseUrl: REGION_PUBLIC_ENDPOINTS[this.region].agentNetApiBaseUrl,
            deviceLinkApiBaseUrl: REGION_PUBLIC_ENDPOINTS[this.region].deviceLinkApiBaseUrl,
          },
        },
        liveSnapshots: this.liveThreads.exportAll(),
        pendingCreations: { ...this.mirroredPendingCreations },
        records: [...this.records.entries()],
        runners: this.runners.map((r) => ({ ...r })),
      }),
      getDemoRecords: () => [...this.records.entries()],
      subscribeThreadForPeer: async ([threadId]) => {
        await this.ensureDemoThreadSubscribed(threadId);
        return { liveSnapshot: this.liveThreads.getSnapshot(threadId) };
      },
      publishPendingCreationsPatch: ([patch, rawSenderTabId], ctx) => {
        const senderTabId = rawSenderTabId || ctx.fromTabId;
        const next = { ...this.mirroredPendingCreations };
        for (const [id, entry] of Object.entries(patch)) {
          if (entry === null) delete next[id];
          else next[id] = entry;
        }
        this.mirroredPendingCreations = next;
        const ev: NaraRuntimeEvent = {
          type: 'pending-creations',
          data: { senderTabId, patch },
        };
        if (senderTabId !== this.tabLeader.tabId) this.emitLocal(ev);
        this.tabHub.broadcastEvent(ev);
        return { ok: true };
      },
    });
    this.tabHub = new TabSyncHub<NaraRuntimeEvent, DemoRpcSchema>({
      leader: this.tabLeader,
      channelName: `nara_demo_hub_${scenario}_v1`,
      handleRpc: (method, args, ctx) => this.handleHubRpc(method, args, ctx),
      onRemoteEvent: (event) => this.handleRemoteHubEvent(event),
      onLeaderReady: () => {
        if (!this.isFollowerProxy()) return;
        void this.syncFromLeader('leader-ready');
      },
      onThreadSubscriptionDiff: ({ removed }) => {
        for (const threadId of removed) {
          this.clearThreadTimers(threadId);
        }
      },
    });
    this.tabLeader.onChange((leadership) => {
      this.emitLocal({ type: 'tab-leadership', data: leadership });
      if (leadership === 'leader') {
        this.tabHub.announceLeaderReady();
      }
    });
  }

  private isFollowerProxy(): boolean {
    return this.tabLeader.getState() === 'standby' && this.tabHub.hasChannel();
  }

  private emitLocal(event: NaraRuntimeEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Ignore listener errors in dev fixture runtime.
      }
    }
  }

  private emitLiveSnapshot(snap: ThreadLiveSnapshot): void {
    this.emitLocal({ type: 'thread-live-state', data: snap });
    if (this.tabLeader.getState() === 'leader') {
      this.tabHub.broadcastEvent({ type: 'thread-live-state', data: snap });
    }
  }

  private applyInputProjectionPush(deviceId: string, payload: unknown): void {
    const sessionId =
      payload && typeof payload === 'object' ? (payload as { sessionId?: unknown }).sessionId : null;
    if (typeof sessionId !== 'string' || !sessionId) return;
    const threadId = makeThreadKey(deviceId, sessionId);
    const snap = this.liveThreads.applyInputProjection(threadId, normalizeInputProjection(payload));
    if (!snap) return;
    const rec = this.records.get(threadId);
    if (rec) rec.inputProjection = payload as Record<string, unknown>;
    this.emitLiveSnapshot(snap);
  }

  private emit(event: NaraRuntimeEvent): void {
    if (event.type === 'remote-push' && event.data && typeof event.data === 'object') {
      const push = event.data as { deviceId: string; channel: string; payload: unknown };
      if (push.channel === 'maker:input:projection') {
        this.applyInputProjectionPush(push.deviceId, push.payload);
      } else {
        const snap = this.liveThreads.applyRemotePush(push.deviceId, push.channel, push.payload);
        if (snap) this.emitLiveSnapshot(snap);
      }
    }
    this.emitLocal(event);
    if (
      this.tabLeader.getState() === 'leader' &&
      event.type !== 'tab-leadership' &&
      event.type !== 'cache-hydrated'
    ) {
      this.tabHub.broadcastEvent(event);
    }
  }

  private handleRemoteHubEvent(ev: NaraRuntimeEvent): void {
    if (ev.type === 'thread-live-state') {
      this.liveThreads.applySnapshot(ev.data);
    } else if (ev.type === 'pending-creations') {
      if (ev.data.senderTabId === this.tabLeader.tabId) return;
      if (ev.data.snapshot) {
        this.mirroredPendingCreations = { ...ev.data.snapshot };
      } else if (ev.data.patch) {
        const next = { ...this.mirroredPendingCreations };
        for (const [id, entry] of Object.entries(ev.data.patch)) {
          if (entry === null) delete next[id];
          else next[id] = entry;
        }
        this.mirroredPendingCreations = next;
      }
    } else if (ev.type === 'auth') {
      this.authenticated = ev.data.authenticated;
      this.region = ev.data.region;
    } else if (ev.type === 'runner-removed') {
      this.forgetRunner(ev.data.deviceId);
    } else if (ev.type === 'runner-renamed') {
      const target = this.runners.find((r) => r.deviceId === ev.data.deviceId);
      if (target) target.name = ev.data.name;
      for (const rec of this.records.values()) {
        if (rec.thread.executorId === ev.data.deviceId) {
          rec.thread.executorName = ev.data.name;
        }
      }
    } else if (ev.type === 'remote-push' && ev.data && typeof ev.data === 'object') {
      const push = ev.data as { deviceId: string; channel: string; payload: unknown };
      if (
        push.channel === 'local-db:messages:created' &&
        push.payload &&
        typeof push.payload === 'object'
      ) {
        const p = push.payload as { sessionId?: string; message?: RawMessage };
        if (p.sessionId && p.message) {
          const rec = this.records.get(`${push.deviceId}::${p.sessionId}`);
          if (rec) {
            const dup = rec.messages.some(
              (m) =>
                (m.id && m.id === p.message!.id) ||
                (m.clientId && m.clientId === p.message!.clientId),
            );
            if (!dup) rec.messages.push(p.message);
          }
        }
      }
    } else if (ev.type === 'threads-changed') {
      // Keep demo records synced for seamless leader failover.
      void this.syncDemoRecordsFromLeader();
    }
    this.emitLocal(ev);
  }

  private async syncDemoRecordsFromLeader(): Promise<void> {
    if (!this.isFollowerProxy()) return;
    try {
      const records = await this.tabHub.callRpc('getDemoRecords', []);
      if (Array.isArray(records)) {
        this.records.clear();
        for (const [id, rec] of records) {
          this.records.set(id, rec);
        }
      }
    } catch {
      // ignore transient sync failure
    }
  }

  private async syncFromLeader(reason: string): Promise<AppStateResponse | null> {
    if (!this.isFollowerProxy()) return null;
    try {
      const full = await this.tabHub.callRpc('getFullSyncState', []);
      this.authenticated = full.state.auth.authenticated;
      this.region = full.state.auth.region;
      if (Array.isArray(full.records)) {
        this.records.clear();
        for (const [id, rec] of full.records) {
          this.records.set(id, rec);
        }
      }
      if (Array.isArray(full.runners)) {
        this.runners.splice(0, this.runners.length, ...full.runners);
      }
      this.liveThreads.hydrateAll(full.liveSnapshots ?? []);
      this.mirroredPendingCreations = { ...(full.pendingCreations ?? {}) };
      this.emitLocal({ type: 'auth', data: full.state.auth });
      this.emitLocal({ type: 'status', data: full.state.controller });
      this.emitLocal({
        type: 'pending-creations',
        data: { senderTabId: '__leader-sync__', snapshot: { ...this.mirroredPendingCreations } },
      });
      this.emitLocal({ type: 'threads-changed', data: { reason } });
      return full.state;
    } catch {
      return null;
    }
  }

  private handleHubRpc(
    method: string,
    args: unknown[],
    ctx: { fromTabId: string; signal: AbortSignal; onProgress: (loadedBytes: number, totalBytes: number) => void },
  ): Promise<unknown> {
    return this.dispatchHubRpc(method, args, ctx);
  }

  peekThreadLiveState(threadId: string): ThreadLiveSnapshot | null {
    return this.liveThreads.getSnapshot(threadId);
  }

  peekPendingCreations(): Record<string, PendingThreadCreation> {
    return { ...this.mirroredPendingCreations };
  }

  publishPendingCreationsPatch(patch: Record<string, PendingThreadCreation | null>): void {
    if (Object.keys(patch).length === 0) return;
    if (this.isFollowerProxy()) {
      void this.tabHub
        .callRpc('publishPendingCreationsPatch', [patch, this.tabLeader.tabId])
        .catch(() => undefined);
      return;
    }
    const next = { ...this.mirroredPendingCreations };
    for (const [id, entry] of Object.entries(patch)) {
      if (entry === null) delete next[id];
      else next[id] = entry;
    }
    this.mirroredPendingCreations = next;
    this.tabHub.broadcastEvent({
      type: 'pending-creations',
      data: { senderTabId: this.tabLeader.tabId, patch },
    });
  }

  dispose(): void {
    for (const id of [...this.activeTimers.keys()]) {
      this.clearThreadTimers(id);
    }
    this.tabHub.dispose();
    this.tabLeader.dispose();
  }

  private clearThreadTimers(threadId: string): void {
    const timers = this.activeTimers.get(threadId);
    if (!timers) return;
    for (const id of timers) clearTimeout(id);
    this.activeTimers.delete(threadId);
  }

  private buildAuthState(): AuthState {
    return {
      authenticated: this.authenticated,
      region: this.region,
      deviceId: 'demo-web-device-01',
      deviceName: `Cindy Web (Demo · ${this.scenario})`,
      user: this.authenticated
        ? {
            id: 'demo-user-01',
            displayName: 'Alex Chen',
            email: 'alex@example.com',
            kind: 'personal',
            orgId: null,
            orgName: `Demo Mode (${this.scenario})`,
            role: 'owner',
          }
        : null,
      error: null,
    };
  }

  private buildControllerStatus(): ControllerStatus {
    const offline = this.scenario === 'offline' || !this.authenticated;
    return {
      status: !this.authenticated ? 'offline' : offline ? 'reconnecting' : 'online',
      primaryEncrypted: !offline,
      agentNetActive: !offline,
      issue:
        this.scenario === 'offline' && this.authenticated
          ? {
              kind: 'relay_unreachable',
              detail: 'Simulated offline state (?demo=offline): waiting for relay reconnect.',
            }
          : null,
      linkedDeviceIds: this.runners.filter((r) => r.linked).map((r) => r.deviceId),
      recentLogs: [...this.logs],
    };
  }

  async bootstrap(): Promise<AppStateResponse> {
    if (!this.bootstrapped) {
      this.bootstrapped = true;
      this.tabLeader.start();
      this.tabHub.start();
      const leadership = await this.tabLeader.waitForInitialElection();
      this.emitLocal({ type: 'tab-leadership', data: leadership });
      if (leadership === 'standby' && this.tabHub.hasChannel()) {
        const synced = await this.syncFromLeader('bootstrap');
        if (synced) return synced;
      } else {
        this.tabHub.announceLeaderReady();
      }
    }
    return {
      auth: this.buildAuthState(),
      controller: this.buildControllerStatus(),
      credentialStorageMode: 'memory',
      endpoints: {
        region: this.region,
        authApiBaseUrl: this.region === 'cn' ? 'https://auth.cindy.com.cn' : 'https://auth.cindy.app',
        agentNetApiBaseUrl: this.region === 'cn' ? 'https://agent-net.cindy.com.cn' : 'https://agent-net.cindy.app',
        deviceLinkApiBaseUrl: this.region === 'cn' ? 'https://device-link.cindy.com.cn' : 'https://device-link.cindy.app',
      },
    };
  }

  async setRegion(
    region: AuthRegion,
    _opts?: { skipSessionRestore?: boolean },
  ): Promise<AppStateResponse> {
    this.region = region;
    return this.bootstrap();
  }

  async getProviders(): Promise<ProviderConfig> {
    return {
      region: this.region,
      attribution: this.region === 'cn' ? 'phone' : 'email',
      email: this.region !== 'cn',
      phone: this.region === 'cn',
      social: this.region === 'cn' ? ['wechat', 'apple'] : ['google', 'apple'],
    };
  }

  async startSocial(_provider: SocialProvider): Promise<PendingSsoLogin> {
    this.authenticated = true;
    this.emit({ type: 'auth', data: this.buildAuthState() });
    return {
      loginId: 'demo-login',
      org: 'demo',
      orgName: 'Demo',
      connectionId: 'demo',
      connectionName: 'Demo',
      authorizeUrl: '',
      status: 'ok',
    };
  }

  async requestCode(): Promise<void> {
    // No-op in demo mode.
  }

  async verifyCode(): Promise<PendingSsoLogin> {
    return this.startSocial('google');
  }

  async discoverSso(org: string): Promise<SsoDiscovery> {
    return {
      region: this.region,
      orgName: org || 'Demo Org',
      connections: [{ connectionId: 'demo-oidc', connectionName: 'Demo OIDC', protocol: 'oidc' }],
    };
  }

  async startSso(
    org: string,
    _connectionId?: string,
    _discovery?: SsoDiscovery,
  ): Promise<PendingSsoLogin> {
    return {
      ...(await this.startSocial('google')),
      org,
      orgName: org || 'Demo Org',
    };
  }

  async getSsoStatus(loginId: string): Promise<PendingSsoLogin> {
    return {
      loginId,
      org: 'demo',
      orgName: 'Demo',
      connectionId: 'demo',
      connectionName: 'Demo',
      authorizeUrl: '',
      status: 'ok',
    };
  }

  async selectAccount(loginId: string): Promise<PendingSsoLogin> {
    return this.getSsoStatus(loginId);
  }

  async requestSsoCode(): Promise<void> {
    // No-op in demo mode.
  }

  async verifySsoCode(loginId: string): Promise<PendingSsoLogin> {
    return this.getSsoStatus(loginId);
  }

  async logout(): Promise<void> {
    this.authenticated = false;
    this.emit({ type: 'auth', data: this.buildAuthState() });
  }

  private buildThreadsSnapshotSync(
    status: 'active' | 'archived' = 'active',
    limit = 80,
    executorId?: string | null,
  ): ThreadsResponse {
    const all = Array.from(this.records.values())
      .map((r) => ({
        ...r.thread,
        projectIcon: this.demoProjectsOf(r.thread.executorId).icons.get(r.thread.projectDir ?? '') ?? null,
      }))
      .filter((t) => t.status === status)
      .filter((t) => !executorId || t.executorId === executorId)
      .sort(compareThreadsByRecency)
      .slice(0, limit);

    const studioName =
      this.runners.find((r) => r.deviceId === 'runner-studio')?.name ?? 'MacBook Pro · Studio';
    const buddies: BuddyProfile[] =
      this.scenario === 'empty' || this.scenario === 'login'
        ? []
        : [
            {
              id: 'runner-studio::bot-cindy',
              botId: 'bot-cindy',
              executorId: 'runner-studio',
              executorName: studioName,
              executorOnline: this.scenario !== 'offline',
              name: 'Cindy',
              description: 'Personal AI Buddy',
              avatar: '✨',
              avatarColor: '#6366f1',
              status: 'active',
              canonicalSessionId: 'sess-buddy-cindy-main',
              canonicalThreadId: 'runner-studio::sess-buddy-cindy-main',
              sessionIds: ['sess-buddy-cindy-main', 'sess-buddy-cindy-routine'],
              lastActivityAt:
                this.records.get('runner-studio::sess-buddy-cindy-main')?.thread.updatedAt ?? Date.now(),
              running: false,
              needsYou: false,
            },
            {
              id: 'runner-studio::bot-clara',
              botId: 'bot-clara',
              executorId: 'runner-studio',
              executorName: studioName,
              executorOnline: this.scenario !== 'offline',
              name: 'Clara',
              description: 'Finance & Ops Buddy',
              avatar: '🦉',
              avatarColor: '#0f766e',
              status: 'active',
              canonicalSessionId: 'sess-buddy-clara-main',
              canonicalThreadId: 'runner-studio::sess-buddy-clara-main',
              sessionIds: ['sess-buddy-clara-main'],
              lastActivityAt:
                this.records.get('runner-studio::sess-buddy-clara-main')?.thread.updatedAt ?? Date.now() - 9 * HOUR,
              running: false,
              needsYou: false,
            },
          ];

    return {
      threads: all,
      buddies: buddies.filter((b) => this.runners.some((r) => r.deviceId === b.executorId)),
      counts: {
        total: all.length,
        running: all.filter((t) => t.running).length,
        needsYou: all.filter((t) => t.needsYou).length,
      },
      runners: this.runners.map((r) => ({ ...r })),
      directoryConfirmed: this.scenario !== 'offline',
      directoryComplete: this.scenario !== 'offline',
      errors:
        this.scenario === 'offline'
          ? [{ executorId: 'runner-studio', executorName: 'MacBook Pro · Studio', error: 'Runner offline' }]
          : [],
    };
  }

  async listThreads(
    status: 'active' | 'archived' = 'active',
    limit = 80,
    executorId?: string | null,
    force = false,
    onlyRunnerIds?: readonly string[] | null,
  ): Promise<ThreadsResponse> {
    if (this.isFollowerProxy()) {
      return this.tabHub.callRpc('listThreads', [
        status,
        limit,
        executorId,
        force,
        onlyRunnerIds ?? null,
      ]);
    }
    return this.buildThreadsSnapshotSync(status, limit, executorId);
  }

  async createThread(
    payload: CreateThreadPayload,
  ): Promise<{ threadId: string | null; executorId: string; sessionId: string }> {
    if (this.isFollowerProxy()) {
      return this.tabHub.callRpc('createThread', [payload]);
    }
    const runner = this.runners.find((r) => r.deviceId === payload.executorId) ?? this.runners[0];
    const sessionId = payload.sessionId?.trim() || `sess-demo-${this.nextSeq++}`;
    const threadId = `${runner.deviceId}::${sessionId}`;
    const now = Date.now();
    const workingDir = payload.workingDir?.trim() || '/workspace/cindy';
    const projectName = workingDir.split(/[\\/]/).filter(Boolean).pop() ?? 'cindy';
    const prompt = payload.prompt?.trim() ?? '';
    const attachments = payload.attachments ? [...payload.attachments] : [];
    const displayPrompt =
      prompt && payload.slashCommandRanges?.length
        ? projectSlashCommandsInText(prompt, payload.slashCommandRanges)
        : prompt;
    const fallbackTitle = displayPrompt || attachments[0]?.name || 'New demo thread';
    const persistedContent = stringifyPersistedUserContent(
      prompt,
      attachments,
      payload.slashCommandRanges,
    );

    const rec: DemoThreadRecord = {
      thread: {
        id: threadId,
        sessionId,
        executorId: runner.deviceId,
        executorName: runner.name,
        executorOnline: runner.online,
        title: fallbackTitle.slice(0, 64),
        preview: fallbackTitle.slice(0, 140),
        workingDir,
        projectDir: workingDir,
        projectName,
        agentKind: payload.agentKind || 'claude-code',
        model: payload.model || 'claude-sonnet-4-5',
        ...(payload.providerId ? { providerId: payload.providerId } : {}),
        ...(payload.agentDeviceId ? { agentDeviceId: payload.agentDeviceId } : {}),
        ...(payload.effort ? { effort: payload.effort } : {}),
        ...(payload.fastMode !== undefined ? { fastMode: payload.fastMode } : {}),
        ...(payload.permissionMode ? { permissionMode: payload.permissionMode } : {}),
        status: 'active',
        pinned: false,
        running: false,
        needsYou: false,
        waitingOn: 'none',
        pendingInteractionCount: 0,
        createdAt: now,
        updatedAt: now,
      },
      messages: [
        {
          id: `msg-user-${this.nextSeq++}`,
          ...(payload.clientId ? { clientId: payload.clientId } : {}),
          role: 'user',
          content: persistedContent,
          createdAt: now,
        },
        {
          id: `msg-asst-${this.nextSeq++}`,
          role: 'assistant',
          content: `已在 **Demo 模式** 下创建会话 \`${sessionId}\`（目录：\`${workingDir}\`，引擎：\`${payload.agentKind || 'claude-code'}\`${attachments.length > 0 ? `，附件：${attachments.length} 个` : ''}）。你可以继续发送消息体验流式输出效果。`,
          createdAt: now + 500,
        },
      ],
      pendingInteractions: [],
      inTurn: false,
    };

    this.records.set(threadId, rec);
    this.emit({ type: 'threads-changed', data: { reason: 'create-thread', threadId } });
    return { threadId, executorId: runner.deviceId, sessionId };
  }

  private formatDemoMessages(rec: DemoThreadRecord): RawMessage[] {
    return rec.messages.map((msg, idx) => ({
      ...msg,
      rowid: idx + 1,
      createdAt:
        typeof msg.createdAt === 'number'
          ? new Date(msg.createdAt).toISOString()
          : msg.createdAt,
    }));
  }

  private buildThreadMessagesSnapshot(threadId: string, limit = 80): ThreadMessagesResponse | null {
    const rec = this.records.get(threadId);
    if (!rec) return null;
    const safeLimit = Math.min(Math.max(1, limit), 100);
    const all = this.formatDemoMessages(rec);
    const hasMoreOlder = all.length > safeLimit;
    const page = hasMoreOlder ? all.slice(all.length - safeLimit) : all;
    return {
      threadId: rec.thread.id,
      executorId: rec.thread.executorId,
      sessionId: rec.thread.sessionId,
      session: {
        id: rec.thread.sessionId,
        title: rec.thread.title,
        workingDir: rec.thread.workingDir,
        agentKind: rec.thread.agentKind,
        model: rec.thread.model,
        providerId: rec.thread.providerId ?? null,
        agentDeviceId: rec.thread.agentDeviceId ?? null,
        effort: rec.thread.effort ?? null,
        fastMode: rec.thread.fastMode ?? false,
        createdAt: new Date(rec.thread.createdAt).toISOString(),
        ...(rec.thread.source ? { source: rec.thread.source } : {}),
        ...(rec.thread.sideChatPromoted ? { sideChatPromoted: true } : {}),
      },
      // Mirror Cindy Desktop/Host `local-db:messages:list`: newest-first with ISO-8601 `createdAt` + `rowid`.
      messages: [...page].reverse(),
      pendingInteractions: [...rec.pendingInteractions],
      inTurn: rec.inTurn,
      hasMoreOlder,
    };
  }

  async getThreadMessages(threadId: string, limit = 80): Promise<ThreadMessagesResponse> {
    if (this.isFollowerProxy()) {
      const snap = await this.tabHub.callRpc('getThreadMessages', [threadId, limit]);
      this.liveThreads.applyMessagesResponse(threadId, snap);
      return snap;
    }
    const snap = this.buildThreadMessagesSnapshot(threadId, limit);
    if (!snap) {
      throw new Error(`Demo thread not found: ${threadId}`);
    }
    this.liveThreads.applyMessagesResponse(threadId, snap);
    return snap;
  }

  async loadThreadWorkDetails(
    threadId: string,
    ref: ThreadWorkDetailRef,
    opts?: { signal?: AbortSignal; after?: string },
  ): Promise<ThreadWorkDetailsResult> {
    if (this.isFollowerProxy()) {
      return this.tabHub.callRpc(
        'loadThreadWorkDetails',
        [threadId, ref, opts?.after ? { after: opts.after } : undefined],
        { signal: opts?.signal },
      );
    }
    const rec = this.records.get(threadId);
    if (!rec) return { messages: [], complete: true, nextCursor: null };
    const all = this.formatDemoMessages(rec);
    const startIdx = ref.firstMessageId ? all.findIndex((m) => m.id === ref.firstMessageId) : -1;
    const endIdx = ref.lastMessageId ? all.findIndex((m) => m.id === ref.lastMessageId) : -1;
    if (startIdx >= 0 && endIdx >= startIdx) {
      return { messages: all.slice(startIdx, endIdx + 1), complete: true, nextCursor: null };
    }
    return { messages: [], complete: true, nextCursor: null };
  }

  async loadOlderThreadMessages(
    threadId: string,
    opts: {
      beforeId?: string;
      beforeTs?: number;
      beforeRowid?: number;
      limit?: number;
      clearedAt?: number | null;
      cacheOnly?: boolean;
    },
  ): Promise<{
    threadId: string;
    messages: RawMessage[];
    hasMoreOlder: boolean;
    source: 'cache' | 'remote';
  }> {
    if (this.isFollowerProxy()) {
      return this.tabHub.callRpc('loadOlderThreadMessages', [threadId, opts]);
    }
    const rec = this.records.get(threadId);
    if (!rec) {
      return { threadId, messages: [], hasMoreOlder: false, source: 'remote' };
    }
    if (opts.cacheOnly) {
      return { threadId, messages: [], hasMoreOlder: true, source: 'cache' };
    }
    const safeLimit = Math.min(Math.max(1, opts.limit ?? 80), 100);
    const all = this.formatDemoMessages(rec);
    let endIdx = all.length;
    if (opts.beforeId) {
      const idx = all.findIndex((m) => m.id === opts.beforeId);
      if (idx >= 0) endIdx = idx;
      else return { threadId, messages: [], hasMoreOlder: false, source: 'remote' };
    } else if (typeof opts.beforeTs === 'number') {
      endIdx = all.findIndex((m) => {
        const ts = typeof m.createdAt === 'string' ? Date.parse(m.createdAt) : Number(m.createdAt);
        return Number.isFinite(ts) && ts >= opts.beforeTs!;
      });
      if (endIdx < 0) endIdx = all.length;
    }
    const startIdx = Math.max(0, endIdx - safeLimit);
    return {
      threadId,
      messages: all.slice(startIdx, endIdx),
      hasMoreOlder: startIdx > 0,
      source: 'remote',
    };
  }

  private async ensureDemoThreadSubscribed(threadId: string): Promise<void> {
    const rec = this.records.get(threadId);
    if (!rec?.inTurn) return;
    if (this.activeTimers.has(threadId)) return;

    const { executorId, sessionId } = rec.thread;
    const persistId = `demo-live-${Date.now()}`;
    const timers: number[] = [];
    this.activeTimers.set(threadId, timers);
    this.scheduleDemoGenerationTicks(rec, timers);
    if (!rec.liveStream) return;

    timers.push(
      window.setTimeout(() => {
        this.emit({
          type: 'remote-push',
          data: {
            deviceId: executorId,
            channel: 'maker:event',
            payload: {
              sessionId,
              persistId,
              event: { type: 'thinking', data: { text: rec.liveStream!.thinking, isFullText: true } },
            },
          },
        });
      }, 150),
    );

    timers.push(
      window.setTimeout(() => {
        this.emit({
          type: 'remote-push',
          data: {
            deviceId: executorId,
            channel: 'maker:event',
            payload: {
              sessionId,
              persistId,
              event: {
                type: 'tool_use',
                data: { name: rec.liveStream!.tool.name, input: rec.liveStream!.tool.input },
              },
            },
          },
        });
      }, 320),
    );

    rec.liveStream.chunks.forEach((chunk, idx) => {
      timers.push(
        window.setTimeout(() => {
          this.emit({
            type: 'remote-push',
            data: {
              deviceId: executorId,
              channel: 'maker:event',
              payload: {
                sessionId,
                persistId,
                event: { type: 'text', data: { text: chunk } },
              },
            },
          });
        }, 500 + idx * 240),
      );
    });

  }

  private scheduleDemoGenerationTicks(rec: DemoThreadRecord, timers: number[]): void {
    const { executorId, sessionId } = rec.thread;
    const startedAt = Date.now();
    let tick = 0;
    let outputTokens = 0;
    const emitTick = () => {
      if (!rec.inTurn) return;
      tick += 1;
      const elapsedMs = Date.now() - startedAt;
      const rate = 42 + 9 * Math.sin(tick / 3) + (tick % 5) * 0.7;
      outputTokens += Math.round(rate);
      this.emit({
        type: 'remote-push',
        data: {
          deviceId: executorId,
          channel: 'maker:event',
          payload: {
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
                  average: (outputTokens * 1000) / Math.max(1, elapsedMs),
                  tokens: outputTokens,
                  elapsedMs,
                  streaming: true,
                  measurement: {
                    latest: { kind: 'stream', rate, atMs: elapsedMs, measuredAt: Date.now() },
                    average: (outputTokens * 1000) / Math.max(1, elapsedMs),
                  },
                },
              },
            },
          },
        },
      });
      timers[slot] = window.setTimeout(emitTick, 1000);
    };
    const slot = timers.push(window.setTimeout(emitTick, 600)) - 1;
  }

  async subscribeThread(threadId: string, previousThreadId?: string | null): Promise<void> {
    const { removed } = this.tabHub.setLocalThreadSubscription(threadId, previousThreadId);
    if (this.isFollowerProxy()) {
      const res = await this.tabHub.callRpc(
        'subscribeThreadForPeer',
        [threadId],
      );
      if (res?.liveSnapshot) {
        this.liveThreads.applySnapshot(res.liveSnapshot);
        this.emitLocal({ type: 'thread-live-state', data: res.liveSnapshot });
      }
      return;
    }
    for (const removedId of removed) {
      this.clearThreadTimers(removedId);
    }
    await this.ensureDemoThreadSubscribed(threadId);
  }

  async unsubscribeThread(threadId: string): Promise<void> {
    const { removed } = this.tabHub.removeLocalThreadSubscription(threadId);
    if (this.isFollowerProxy()) return;
    for (const removedId of removed) {
      this.clearThreadTimers(removedId);
    }
  }

  async sendMessage(
    threadId: string,
    text: string,
    mode: 'send' | 'steer' | 'enqueue' = 'send',
    attachments: readonly NaraSerializedAttachment[] = [],
    opts?: { clientId?: string; slashCommandRanges?: readonly SlashCommandRange[] },
  ): Promise<ThreadInputProjection | null> {
    if (this.isFollowerProxy()) {
      return this.tabHub.callRpc('sendMessage', [threadId, text, mode, attachments, opts]);
    }
    const rec = this.records.get(threadId);
    if (!rec) return null;
    const now = Date.now();
    const persistedContent = stringifyPersistedUserContent(
      text.trim(),
      attachments,
      opts?.slashCommandRanges,
    );
    const userMsg: RawMessage = {
      id: `msg-user-${this.nextSeq++}`,
      ...(opts?.clientId ? { clientId: opts.clientId } : {}),
      role: 'user',
      content: persistedContent,
      createdAt: now,
    };
    rec.messages.push(userMsg);
    rec.thread.preview = (text.trim() || attachments.map((a) => a.name).join(', ')).slice(0, 140);
    rec.thread.updatedAt = now;
    rec.thread.running = true;
    rec.inTurn = true;

    const { executorId, sessionId } = rec.thread;
    const isoNow = new Date(now).toISOString();
    const appliedIntent = rec.pendingModelIntent ?? null;
    if (appliedIntent) {
      rec.pendingModelIntent = null;
      rec.thread.agentKind =
        appliedIntent.targetAgentKind === 'claude-code' ? 'cc' : appliedIntent.targetAgentKind;
      rec.thread.model = appliedIntent.model;
      rec.thread.providerId = appliedIntent.providerId;
      rec.thread.effort = appliedIntent.effort ?? null;
      rec.thread.fastMode = appliedIntent.fastMode ?? false;
      if (appliedIntent.agentDeviceId !== undefined) {
        rec.thread.agentDeviceId = appliedIntent.agentDeviceId;
      }
    }
    this.emit({
      type: 'remote-push',
      data: {
        deviceId: executorId,
        channel: 'local-db:sessions:patched',
        payload: {
          sessionId,
          patch: {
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
        },
      },
    });
    this.emit({
      type: 'remote-push',
      data: {
        deviceId: executorId,
        channel: 'local-db:messages:created',
        payload: { sessionId, message: userMsg },
      },
    });
    this.emit({
      type: 'remote-push',
      data: {
        deviceId: executorId,
        channel: 'local-db:sessions:activity',
        payload: { sessionId, phase: 'running' },
      },
    });

    this.clearThreadTimers(threadId);
    if (sessionId === DEMO_WORK_FOLD_SESSION_ID) {
      this.playDemoWorkScript(threadId, rec);
      return null;
    }
    const persistId = `demo-reply-${this.nextSeq++}`;
    const replyChunks = [
      `已收到你的消息（mode: \`${mode}\`）：\n\n> ${text}\n\n`,
      '这是 **Demo 预览模式** 下的模拟流式回复，用来快速验证消息排版、滚动跟随与停止按钮状态。',
    ];
    const timers: number[] = [];

    timers.push(
      window.setTimeout(() => {
        this.emit({
          type: 'remote-push',
          data: {
            deviceId: executorId,
            channel: 'maker:event',
            payload: {
              sessionId,
              persistId,
              event: { type: 'thinking', data: { text: 'Drafting a simulated streaming reply for UI verification…', isFullText: true } },
            },
          },
        });
      }, 120),
    );

    replyChunks.forEach((chunk, idx) => {
      timers.push(
        window.setTimeout(() => {
          this.emit({
            type: 'remote-push',
            data: {
              deviceId: executorId,
              channel: 'maker:event',
              payload: {
                sessionId,
                persistId,
                event: { type: 'text', data: { text: chunk } },
              },
            },
          });
        }, 300 + idx * 280),
      );
    });

    timers.push(
      window.setTimeout(() => {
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
        const isoCompleted = new Date(completedAt).toISOString();
        this.emit({
          type: 'remote-push',
          data: {
            deviceId: executorId,
            channel: 'local-db:sessions:patched',
            payload: { sessionId, patch: { lastActivityAt: isoCompleted, updatedAt: isoCompleted } },
          },
        });
        this.emit({
          type: 'remote-push',
          data: {
            deviceId: executorId,
            channel: 'local-db:messages:created',
            payload: { sessionId, message: finalMsg },
          },
        });
        this.emit({
          type: 'remote-push',
          data: {
            deviceId: executorId,
            channel: 'local-db:sessions:activity',
            payload: { sessionId, phase: 'completed' },
          },
        });
        this.emit({
          type: 'remote-push',
          data: {
            deviceId: executorId,
            channel: 'maker:event',
            payload: { sessionId, persistId, event: { type: 'done', data: {} } },
          },
        });
      }, 1050),
    );

    this.activeTimers.set(threadId, timers);
    return null;
  }

  /** Plays a multi-phase run as saved messages arriving one by one, then ends the turn. */
  private playDemoWorkScript(threadId: string, rec: DemoThreadRecord): void {
    const { executorId, sessionId } = rec.thread;
    const { steps, totalMs } = buildDemoWorkScript(String(this.nextSeq++));
    const timers = steps.map((step) =>
      window.setTimeout(() => {
        const message: RawMessage = { ...step.message, createdAt: Date.now() };
        rec.messages.push(message);
        this.emit({
          type: 'remote-push',
          data: {
            deviceId: executorId,
            channel: 'local-db:messages:created',
            payload: { sessionId, message },
          },
        });
      }, step.afterMs),
    );
    timers.push(
      window.setTimeout(() => {
        rec.thread.running = false;
        rec.thread.updatedAt = Date.now();
        rec.inTurn = false;
        this.emit({
          type: 'remote-push',
          data: {
            deviceId: executorId,
            channel: 'local-db:sessions:activity',
            payload: { sessionId, phase: 'completed' },
          },
        });
        this.emit({
          type: 'remote-push',
          data: {
            deviceId: executorId,
            channel: 'maker:event',
            payload: { sessionId, event: { type: 'done', data: {} } },
          },
        });
      }, totalMs + 200),
    );
    this.scheduleDemoGenerationTicks(rec, timers);
    this.activeTimers.set(threadId, timers);
  }

  private readonly demoPrReads = new Map<string, number>();

  async getThreadPrStatus(
    threadId: string,
    _skipStatusFor?: readonly string[],
    _signal?: AbortSignal,
  ): Promise<ThreadPrEntry[]> {
    const rec = this.records.get(threadId);
    if (!rec) return [];
    const step = this.demoPrReads.get(threadId) ?? 0;
    this.demoPrReads.set(threadId, step + 1);
    return demoThreadPrEntries(rec.thread.sessionId ?? '', step, Date.now());
  }

  async getPrDetails(
    threadId: string,
    ref: PrIdentity,
    kinds: readonly PrDetailKind[],
    _refresh = false,
    _headSha: string | null = null,
  ): Promise<PrDetails> {
    // Long enough to see the rows being waited for.
    await new Promise((resolve) => window.setTimeout(resolve, 700));
    const read = Math.max(0, (this.demoPrReads.get(threadId) ?? 1) - 1);
    const answers = await Promise.all(
      kinds.map(async (kind) =>
        normalizePrDetail(
          ref,
          kind,
          await readPrDetailRows(async () => demoPrDetailAnswer(ref.prNumber, kind, read, Date.now())),
        ),
      ),
    );
    return Object.assign({}, EMPTY_PR_DETAILS, ...answers) as PrDetails;
  }

  async abortThread(threadId: string): Promise<ThreadInputProjection | null> {
    if (this.isFollowerProxy()) {
      return this.tabHub.callRpc('abortThread', [threadId]);
    }
    const rec = this.records.get(threadId);
    if (!rec) return null;
    this.clearThreadTimers(threadId);
    rec.thread.running = false;
    rec.inTurn = false;
    const { executorId, sessionId } = rec.thread;
    this.emit({
      type: 'remote-push',
      data: {
        deviceId: executorId,
        channel: 'local-db:sessions:activity',
        payload: { sessionId, phase: 'completed' },
      },
    });
    this.emit({
      type: 'remote-push',
      data: {
        deviceId: executorId,
        channel: SESSION_SYNC_CHANNEL,
        payload: { sessionId, resyncRequired: true },
      },
    });
    return null;
  }

  async resumeThreadQueue(_threadId: string): Promise<null> {
    return null;
  }

  async getThreadInputProjection(threadId: string): Promise<ThreadInputProjection | null> {
    if (this.isFollowerProxy()) {
      return this.tabHub.callRpc('getThreadInputProjection', [threadId]);
    }
    const raw = this.records.get(threadId)?.inputProjection;
    if (!raw) return null;
    return normalizeInputProjection(raw);
  }

  async mutateUnsentInput(
    threadId: string,
    mutation: UnsentInputMutation,
  ): Promise<ThreadInputProjection | null> {
    if (this.isFollowerProxy()) {
      return this.tabHub.callRpc('mutateUnsentInput', [
        threadId,
        mutation,
      ]);
    }
    const rec = this.records.get(threadId);
    if (!rec?.inputProjection) return null;
    rec.inputProjection = applyDemoUnsentMutation(rec.inputProjection, mutation);
    const projection = await this.getThreadInputProjection(threadId);
    const snap = this.liveThreads.applyInputProjection(threadId, projection);
    if (snap) this.emit({ type: 'thread-live-state', data: snap });
    this.emit({ type: 'threads-changed', data: { reason: 'unsent-input' } });
    return projection;
  }

  async retryThreadInputError(_threadId: string): Promise<null> {
    return null;
  }

  async clearThreadInputError(_threadId: string): Promise<null> {
    return null;
  }

  async cancelThreadAutoContinue(_threadId: string): Promise<null> {
    return null;
  }

  async moveQueuedInput(
    threadId: string,
    clientId: string,
    anchorId: string,
    direction: QueuedInputMoveDirection,
  ): Promise<ThreadInputProjection | null> {
    if (this.isFollowerProxy()) {
      return this.tabHub.callRpc('moveQueuedInput', [
        threadId,
        clientId,
        anchorId,
        direction,
      ]);
    }
    await new Promise((resolve) => window.setTimeout(resolve, 700));
    const rec = this.records.get(threadId);
    if (!rec?.inputProjection) return null;
    const targetIndex = resolveQueuedInputMoveTarget(rec.inputProjection, clientId, anchorId, direction);
    if (targetIndex !== null) {
      rec.inputProjection = applyDemoQueueMove(rec.inputProjection, clientId, targetIndex);
    }
    const projection = await this.getThreadInputProjection(threadId);
    const snap = this.liveThreads.applyInputProjection(threadId, projection);
    if (snap) this.emit({ type: 'thread-live-state', data: snap });
    if (targetIndex !== null) this.emit({ type: 'threads-changed', data: { reason: 'queue-move' } });
    return projection;
  }

  async removeQueuedInput(_threadId: string, _clientId: string): Promise<null> {
    return null;
  }

  async withdrawQueuedInput(
    _threadId: string,
    _clientId: string,
    _opts?: { hadEditLock?: boolean },
  ): Promise<{ removed: boolean; inputProjection: null }> {
    return { removed: false, inputProjection: null };
  }

  async getQueuedInputReceipt(
    _threadId: string,
    _clientId: string,
    _opts?: { hadEditLock?: boolean; sinceTimestamp?: number },
  ): Promise<{ state: 'unknown'; inputProjection: null }> {
    return { state: 'unknown', inputProjection: null };
  }

  async setQueuedInputEditLock(
    _threadId: string,
    _clientId: string,
    _locked: boolean,
  ): Promise<null> {
    return null;
  }

  async steerQueuedInput(
    _threadId: string,
    _item: {
      clientId: string;
      text: string;
      files?: readonly unknown[];
      slashCommandRanges?: readonly SlashCommandRange[];
    },
  ): Promise<{ steered: boolean; inputProjection: null }> {
    return { steered: false, inputProjection: null };
  }

  private readonly demoTagsByRunner = new Map<string, TaskTag[]>();
  private readonly demoSharedTasks = new Map<string, { sharedTaskId: string; title: string }>();
  private demoDesktop: {
    lease: string;
    display: { id: string; name: string; width: number; height: number };
    inputs: number;
  } | null = null;

  private ensureDemoTags(executorId: string): TaskTag[] {
    let list = this.demoTagsByRunner.get(executorId);
    if (!list) {
      list = TASK_TAG_PRESETS.map((preset, idx) => ({
        id: preset.id,
        name: preset.name,
        color: preset.color,
        favoriteOrder: idx,
        sortOrder: idx,
        revision: 1,
      }));
      this.demoTagsByRunner.set(executorId, list);
    }
    return list;
  }

  async archiveThread(
    threadId: string,
    status: 'active' | 'archived' = 'archived',
    opts?: { discardWorktreeChanges?: true },
  ): Promise<void> {
    await this.patchThreadMeta(threadId, {
      status,
      ...(opts?.discardWorktreeChanges ? { discardWorktreeChanges: true } : {}),
    });
  }

  async patchThreadMeta(
    threadId: string,
    patch: ThreadMetaPatch,
  ): Promise<Record<string, unknown> | null> {
    if (this.isFollowerProxy()) {
      return this.tabHub.callRpc('patchThreadMeta', [threadId, patch]);
    }
    const rec = this.records.get(threadId);
    if (!rec) return null;
    if (patch.status === 'deleted') {
      this.records.delete(threadId);
      this.emit({ type: 'threads-changed', data: { reason: 'patch-meta', threadId } });
      return { id: rec.thread.sessionId, status: 'deleted' };
    }
    if (patch.status === 'active' || patch.status === 'archived') {
      rec.thread.status = patch.status;
    }
    if (patch.title !== undefined) {
      rec.thread.title = patch.title.trim();
    }
    if (patch.pinnedAt !== undefined) {
      rec.thread.pinnedAt = patch.pinnedAt;
      rec.thread.pinned = patch.pinnedAt !== null;
    }
    if (patch.snoozedUntil !== undefined) {
      rec.thread.snoozedUntil = patch.snoozedUntil;
      rec.thread.snoozedAt = patch.snoozedUntil ? new Date().toISOString() : null;
      rec.thread.waitingOn = patch.snoozedUntil ? 'schedule' : rec.thread.needsYou ? 'user' : 'none';
    }
    this.emit({ type: 'threads-changed', data: { reason: 'patch-meta', threadId } });
    return {
      id: rec.thread.sessionId,
      status: rec.thread.status,
      title: rec.thread.title,
      pinnedAt: rec.thread.pinnedAt ?? null,
      snoozedUntil: rec.thread.snoozedUntil ?? null,
      snoozedAt: rec.thread.snoozedAt ?? null,
    };
  }

  async deleteThread(
    threadId: string,
    opts?: { deleteTarget?: SessionDeleteTarget },
  ): Promise<void> {
    await this.patchThreadMeta(threadId, {
      status: 'deleted',
      ...(opts?.deleteTarget ? { deleteTarget: opts.deleteTarget } : {}),
    });
  }

  async forkThread(
    threadId: string,
    opts?: { messageClientId?: string; requestId?: string },
  ): Promise<ForkThreadResult> {
    if (this.isFollowerProxy()) {
      return this.tabHub.callRpc('forkThread', [threadId, opts]);
    }
    const rec = this.records.get(threadId);
    if (!rec) {
      throw Object.assign(new Error('Source session not found'), { code: 'NOT_FOUND' });
    }
    let sliceEnd = rec.messages.length;
    if (opts?.messageClientId) {
      const idx = rec.messages.findIndex(
        (m) => m.clientId === opts.messageClientId || m.id === opts.messageClientId,
      );
      if (idx < 0) {
        throw Object.assign(new Error('Message not found'), { code: 'NOT_FOUND' });
      }
      const target = rec.messages[idx]!;
      if (target.role === 'user') {
        sliceEnd = idx;
      } else {
        const nextUserIdx = rec.messages.findIndex((m, i) => i > idx && m.role === 'user');
        sliceEnd = nextUserIdx >= 0 ? nextUserIdx : rec.messages.length;
      }
    } else {
      const lastAssistantIdx = [...rec.messages]
        .reverse()
        .findIndex((m) => m.role === 'assistant');
      if (lastAssistantIdx < 0) {
        throw Object.assign(new Error('Wait for the first completed reply'), {
          code: 'NO_PRIOR_ASSISTANT',
        });
      }
    }
    const now = Date.now();
    const newSessionId = `demo-fork-${now}-${Math.random().toString(36).slice(2, 6)}`;
    const newThreadId = `${rec.thread.executorId}::${newSessionId}`;
    const newTitle = rec.thread.title.startsWith('[Fork')
      ? rec.thread.title
      : `[Fork] ${rec.thread.title}`;
    const clonedMessages = rec.messages.slice(0, sliceEnd).map((m, i) => ({
      ...m,
      id: `${newSessionId}-m-${i}`,
      clientId: `${newSessionId}-c-${i}`,
    }));
    this.records.set(newThreadId, {
      thread: {
        ...rec.thread,
        id: newThreadId,
        sessionId: newSessionId,
        title: newTitle,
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
      messages: clonedMessages,
      pendingInteractions: [],
      inTurn: false,
    });
    this.emit({ type: 'threads-changed', data: { reason: 'fork', threadId: newThreadId } });
    return {
      threadId: newThreadId,
      executorId: rec.thread.executorId,
      sessionId: newSessionId,
      title: newTitle,
      outcome: 'native',
    };
  }

  async deleteMessage(threadId: string, messageClientId: string): Promise<DeleteMessageResult> {
    if (this.isFollowerProxy()) {
      return this.tabHub.callRpc('deleteMessage', [threadId, messageClientId]);
    }
    const rec = this.records.get(threadId);
    if (!rec) {
      throw Object.assign(new Error('Session not found'), { code: 'NOT_FOUND' });
    }
    const idx = rec.messages.findIndex(
      (m) => m.clientId === messageClientId || m.id === messageClientId,
    );
    if (idx < 0) {
      throw Object.assign(new Error('Message not found'), { code: 'NOT_FOUND' });
    }
    const target = rec.messages[idx]!;
    const removedIds: string[] = [];
    if (target.role === 'user') {
      const removed = rec.messages.splice(idx, 1);
      for (const m of removed) {
        if (m.clientId) removedIds.push(m.clientId);
      }
    } else {
      let start = idx;
      while (start > 0 && rec.messages[start - 1]?.role !== 'user') start -= 1;
      let end = idx + 1;
      while (end < rec.messages.length && rec.messages[end]?.role !== 'user') end += 1;
      const removed = rec.messages.splice(start, end - start);
      for (const m of removed) {
        if (m.clientId) removedIds.push(m.clientId);
      }
    }
    this.emit({
      type: 'remote-push',
      data: {
        deviceId: rec.thread.executorId,
        channel: 'local-db:messages:deleted',
        payload: { sessionId: rec.thread.sessionId, clientIds: removedIds },
      },
    });
    return {
      sessionId: rec.thread.sessionId,
      clientId: messageClientId,
      deletedClientIds: removedIds.length > 0 ? removedIds : [messageClientId],
    };
  }

  async getMessagesAroundClientId(
    threadId: string,
    messageClientId: string,
    radius = 20,
  ): Promise<RawMessage[]> {
    if (this.isFollowerProxy()) {
      return this.tabHub.callRpc('getMessagesAroundClientId', [threadId, messageClientId, radius]);
    }
    const rec = this.records.get(threadId);
    if (!rec) return [];
    const idx = rec.messages.findIndex(
      (m) => m.clientId === messageClientId || m.id === messageClientId,
    );
    if (idx < 0) return [];
    const start = Math.max(0, idx - radius);
    const end = Math.min(rec.messages.length, idx + radius + 1);
    return rec.messages.slice(start, end);
  }

  async regenerateThreadTitle(threadId: string): Promise<{ title: string | null }> {
    if (this.isFollowerProxy()) {
      return this.tabHub.callRpc('regenerateThreadTitle', [threadId]);
    }
    const rec = this.records.get(threadId);
    return { title: rec ? `${rec.thread.title} (AI)` : null };
  }

  async getWorktreeRemovalPreview(threadId: string): Promise<WorktreeRemovalPreflight> {
    if (this.isFollowerProxy()) {
      return this.tabHub.callRpc('getWorktreeRemovalPreview', [threadId]);
    }
    return 'clean';
  }

  async executeTaskTags(executorId: string, request: TaskTagRequest): Promise<TaskTagResult> {
    if (this.isFollowerProxy()) {
      return this.tabHub.callRpc('executeTaskTags', [executorId, request]);
    }
    const catalog = this.ensureDemoTags(executorId);
    if (request.action === 'create') {
      const next: TaskTag = {
        id: `demo-tag-${Date.now()}`,
        name: request.name.trim(),
        nameCustomized: true,
        color: request.color,
        favoriteOrder: catalog.length,
        sortOrder: catalog.length,
        revision: 1,
      };
      catalog.push(next);
    } else if (request.action === 'update') {
      const idx = catalog.findIndex((t) => t.id === request.tagId);
      if (idx >= 0) {
        catalog[idx] = {
          ...catalog[idx]!,
          ...(request.name !== undefined ? { name: request.name.trim(), nameCustomized: true } : {}),
          ...(request.color !== undefined ? { color: request.color } : {}),
          revision: catalog[idx]!.revision + 1,
        };
      }
    } else if (request.action === 'delete') {
      const idx = catalog.findIndex((t) => t.id === request.tagId);
      if (idx >= 0) catalog.splice(idx, 1);
      for (const rec of this.records.values()) {
        if (rec.thread.executorId === executorId && rec.thread.tags) {
          rec.thread.tags = rec.thread.tags.filter((t) => t.id !== request.tagId);
        }
      }
    } else if (request.action === 'previewDelete') {
      const tag = catalog.find((t) => t.id === request.tagId);
      let count = 0;
      for (const rec of this.records.values()) {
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
        const rec = this.records.get(`${executorId}::${sid}`);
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
    const sessions: Array<{ sessionId: string; tags: TaskTag[] }> = [];
    if ('sessionIds' in request && Array.isArray(request.sessionIds)) {
      for (const sid of request.sessionIds) {
        const rec = this.records.get(`${executorId}::${sid}`);
        sessions.push({ sessionId: sid, tags: [...(rec?.thread.tags ?? [])] });
      }
    }
    this.emit({ type: 'threads-changed', data: { reason: `task-tags:${request.action}` } });
    return { tags: [...catalog], sessions };
  }

  async moveThreadToProject(
    threadId: string,
    workingDir: string | null,
  ): Promise<MovedThreadProjectResult> {
    if (this.isFollowerProxy()) {
      return this.tabHub.callRpc('moveThreadToProject', [threadId, workingDir]);
    }
    const rec = this.records.get(threadId);
    if (!rec) {
      return {
        workingDir,
        projectDir: workingDir,
        projectName: workingDir ? workingDir.split(/[\\/]/).filter(Boolean).pop() ?? null : null,
        workspaceKind: workingDir ? 'project' : 'dialogue',
      };
    }
    if (rec.thread.running) throw new Error('MIGRATION_PROJECT_RUNNING');
    rec.thread.workingDir = workingDir;
    rec.thread.projectDir = workingDir;
    rec.thread.workspaceKind = workingDir ? 'project' : 'dialogue';
    rec.thread.projectName = workingDir
      ? workingDir.split(/[\\/]/).filter(Boolean).pop() ?? null
      : null;
    this.emit({ type: 'threads-changed', data: { reason: 'move-project', threadId } });
    return {
      workingDir: rec.thread.workingDir,
      projectDir: rec.thread.projectDir,
      projectName: rec.thread.projectName,
      projectIcon: this.demoProjectsOf(rec.thread.executorId).icons.get(workingDir ?? '') ?? null,
      workspaceKind: rec.thread.workspaceKind,
    };
  }

  async getRunnerProjects(deviceId: string): Promise<RunnerProjectOption[]> {
    if (this.isFollowerProxy()) {
      return this.tabHub.callRpc('getRunnerProjects', [deviceId]);
    }
    const seen = new Map<string, RunnerProjectOption>();
    for (const rec of this.records.values()) {
      if (rec.thread.executorId !== deviceId) continue;
      const dir = rec.thread.projectDir ?? rec.thread.workingDir;
      if (dir && !seen.has(dir)) {
        seen.set(dir, { path: dir, name: rec.thread.projectName || dir.split('/').pop() || dir });
      }
    }
    return [...seen.values()];
  }

  /** Each demo device keeps its own project list and folder tree, so project edits show up. */
  private demoProjects = new Map<string, DemoDeviceProjects>();

  private demoProjectsOf(deviceId: string): DemoDeviceProjects {
    let state = this.demoProjects.get(deviceId);
    if (!state) {
      const day = 86_400_000;
      const listed =
        deviceId === 'runner-linux'
          ? ['/workspace/cindy', '/workspace/runcindy-docs']
          : ['/workspace/cindy', '/workspace/design-system', '/workspace/runcindy-docs'];
      state = {
        directories: listed.map((path, index) => ({ path, lastUsedAt: Date.now() - index * day })),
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
      this.demoProjects.set(deviceId, state);
    }
    return state;
  }

  // Reads answer from this tab's own fixture: a tab still waiting to learn whether it leads would
  // otherwise hold the page's first read until the RPC times out.
  async getRunnerProjectCatalog(deviceId: string): Promise<RunnerProjectCatalog> {
    const state = this.demoProjectsOf(deviceId);
    return {
      deviceId,
      directories: state.directories.map((entry) => ({ ...entry, exists: state.folders.has(entry.path) })),
      settings: {
        platform: 'darwin',
        settingsSupported: true,
        settingsVersion: 10,
        creationRoot: '/workspace',
        aliases: [...state.aliases].map(([dir, alias]) => ({ projectKey: `local:${dir}`, alias })),
        icons: Object.fromEntries([...state.icons].map(([dir, icon]) => [`local:${dir}`, icon])),
        mutedProjects: [...state.muted].map((dir) => `local:${dir}`),
      },
    };
  }

  async saveRunnerProject(deviceId: string, input: SaveRunnerProjectInput): Promise<{ dir: string }> {
    if (this.isFollowerProxy()) return this.tabHub.callRpc('saveRunnerProject', [deviceId, input]);
    const state = this.demoProjectsOf(deviceId);
    const dir = input.dir;
    if (input.create) {
      if (!state.folders.has(dir)) throw new Error('[IPC_ERROR] [INVALID_PARAMS] working_dir is not a directory.');
      state.directories = [
        { path: dir, lastUsedAt: Date.now() },
        ...state.directories.filter((entry) => entry.path !== dir),
      ];
    }
    if (input.name !== undefined) {
      const name = input.name.trim();
      if (name) state.aliases.set(dir, name);
      else state.aliases.delete(dir);
      for (const rec of this.records.values()) {
        if (rec.thread.executorId !== deviceId) continue;
        if ((rec.thread.projectDir ?? rec.thread.workingDir) !== dir) continue;
        rec.thread.projectName = name || dir.split('/').pop() || dir;
      }
    }
    if (input.muted !== undefined) {
      if (input.muted) state.muted.add(dir);
      else state.muted.delete(dir);
    }
    this.emit({ type: 'threads-changed', data: { reason: 'demo-project-saved' } });
    return { dir };
  }

  async removeRunnerProject(deviceId: string, dir: string): Promise<void> {
    if (this.isFollowerProxy()) return this.tabHub.callRpc('removeRunnerProject', [deviceId, dir]);
    const state = this.demoProjectsOf(deviceId);
    state.directories = state.directories.filter((entry) => entry.path !== dir);
    state.aliases.delete(dir);
    state.icons.delete(dir);
  }

  async listRunnerDirectory(deviceId: string, path: string): Promise<RunnerDirectoryListing> {
    const { folders } = this.demoProjectsOf(deviceId);
    const resolved = demoAbsolutePath(path);
    if (resolved !== '/' && resolved !== '/workspace' && !folders.has(resolved)) {
      throw new Error('[IPC_ERROR] [FS_BROWSE_FAILED] list dir failed: ENOENT');
    }
    const prefix = resolved === '/' ? '/' : `${resolved}/`;
    const names = new Set<string>(resolved === '/' ? ['workspace'] : []);
    for (const folder of folders) {
      if (folder.startsWith(prefix)) names.add(folder.slice(prefix.length).split('/')[0]!);
    }
    return {
      path: resolved,
      parent: resolved === '/' ? null : resolved.slice(0, resolved.lastIndexOf('/')) || '/',
      entries: [...names].sort().map((name) => ({ name, path: `${prefix}${name}` })),
    };
  }

  async createRunnerDirectory(deviceId: string, path: string): Promise<string> {
    if (this.isFollowerProxy()) return this.tabHub.callRpc('createRunnerDirectory', [deviceId, path]);
    const resolved = demoAbsolutePath(path);
    this.demoProjectsOf(deviceId).folders.add(resolved);
    return resolved;
  }

  async getRunnerProjectIconImage(_deviceId: string, _dir: string): Promise<string | null> {
    return null;
  }

  /** A stand-in computer with two displays and no video: the pane shows its still pictures. */
  async remoteDesktopRequest<T = unknown>(deviceId: string, request: RemoteDesktopRequest): Promise<T> {
    if (this.isFollowerProxy()) {
      return (await this.tabHub.callRpc('remoteDesktopRequest', [deviceId, request])) as T;
    }
    const displays = [
      { id: 'demo-1', name: 'Built-in Display', width: 1440, height: 900 },
      { id: 'demo-2', name: 'Studio Display', width: 1920, height: 1080 },
    ];
    if (request.op === 'privacyScreen') await new Promise((resolve) => setTimeout(resolve, 1200));
    const reply = (): unknown => {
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
            platform: 'darwin',
            displays,
          };
        case 'start': {
          const display = displays.find((d) => d.id === request.displayId) ?? displays[0]!;
          this.demoDesktop = { lease: `demo-${Date.now()}`, display, inputs: 0 };
          return { lease: this.demoDesktop.lease, display, controlling: true };
        }
        case 'heartbeat':
        case 'control':
          return { controlling: true };
        case 'input':
          if (this.demoDesktop) this.demoDesktop.inputs += request.events.length;
          return { ok: true };
        case 'frame': {
          const desktop = this.demoDesktop;
          if (!desktop) return { jpeg: null };
          const canvas = document.createElement('canvas');
          canvas.width = desktop.display.width / 2;
          canvas.height = desktop.display.height / 2;
          const ctx = canvas.getContext('2d')!;
          const sky = ctx.createLinearGradient(0, 0, canvas.width, canvas.height);
          sky.addColorStop(0, '#1e3a5f');
          sky.addColorStop(1, '#6b4e8a');
          ctx.fillStyle = sky;
          ctx.fillRect(0, 0, canvas.width, canvas.height);
          ctx.fillStyle = '#ffffffd0';
          ctx.font = '20px system-ui';
          ctx.fillText(`${desktop.display.name} · ${desktop.inputs} input events`, 32, 48);
          return { jpeg: canvas.toDataURL('image/jpeg', 0.7).split(',')[1] };
        }
        case 'stop':
          this.demoDesktop = null;
          return { ok: true };
        case 'viewerHidden':
          return { hidden: request.hidden };
        case 'privacyScreen':
          return { enabled: request.enabled };
        default:
          throw Object.assign(new Error('[IPC_ERROR] DESKTOP_VIDEO_UNAVAILABLE'), { code: 'IPC_ERROR' });
      }
    };
    return reply() as T;
  }

  async remoteDesktopIce(_deviceId: string): Promise<DesktopVideoIceConfig> {
    return { kind: 'stun' };
  }

  async navigateDeviceSettings(target: SettingsNavigationTarget): Promise<unknown> {
    if (this.isFollowerProxy()) {
      return this.tabHub.callRpc('navigateDeviceSettings', [target]);
    }
    await new Promise((resolve) => setTimeout(resolve, 900));
    const runner = this.runners.find((r) => r.deviceId === target.deviceId);
    if (!runner?.online || runner.platform !== 'darwin') {
      throw Object.assign(new Error('[IPC_ERROR] CHANNEL_NOT_ALLOWED'), { code: 'IPC_ERROR' });
    }
    return { ok: true, deviceId: target.deviceId };
  }

  async invokeSharedTaskHost<T = unknown>(
    executorId: string,
    command: SharedTaskHostCommand,
  ): Promise<T> {
    if (this.isFollowerProxy()) {
      return (await this.tabHub.callRpc('invokeSharedTaskHost', [executorId, command])) as T;
    }
    if (command.action === 'state') {
      const existing = this.demoSharedTasks.get(command.sessionId);
      const state: SharedTaskHostState = {
        available: true,
        detail: existing
          ? {
              sharedTaskId: existing.sharedTaskId,
              sessionId: command.sessionId,
              ownerAccountId: 'demo-user',
              hostDeviceId: executorId,
              revision: 1,
              status: 'active',
              guests: [],
              title: existing.title,
              memberLabels: [],
            }
          : null,
      };
      return state as T;
    }
    if (command.action === 'open') {
      const rec = this.records.get(`${executorId}::${command.sessionId}`);
      const sharedTaskId = `demo-share-${command.sessionId}`;
      this.demoSharedTasks.set(command.sessionId, {
        sharedTaskId,
        title: rec?.thread.title ?? 'Thread',
      });
      return { sharedTaskId } as T;
    }
    if (command.action === 'invite') {
      const demoToken = 'DemoSharedTaskInviteToken0123456789abcdefgh';
      return {
        invitation: demoToken,
        invitationLink: `https://device-link.cindy.app/shared-task/join#${demoToken}`,
      } as T;
    }
    if (command.action === 'close') {
      for (const [sid, val] of this.demoSharedTasks.entries()) {
        if (val.sharedTaskId === command.sharedTaskId) this.demoSharedTasks.delete(sid);
      }
      return { ok: true } as T;
    }
    return { ok: true } as T;
  }

  async listRunners(): Promise<{
    runners: RunnerDevice[];
    directoryConfirmed?: boolean;
    directoryComplete?: boolean;
  }> {
    if (this.isFollowerProxy()) {
      return this.tabHub.callRpc('listRunners', []);
    }
    return {
      runners: this.runners.map((r) => ({ ...r })),
      directoryConfirmed: true,
      directoryComplete: true,
    };
  }

  async rejoinDevice(expectedScope?: {
    region: AuthRegion;
    userId: string;
  }): Promise<{ agentNet: 'rejoined' | 'unavailable' }> {
    if (this.isFollowerProxy()) {
      return this.tabHub.callRpc('rejoinDevice', expectedScope ? [expectedScope] : []);
    }
    return { agentNet: 'rejoined' };
  }

  async renameRunner(deviceId: string, name: string): Promise<{ deviceId: string; name: string }> {
    if (this.isFollowerProxy()) {
      return this.tabHub.callRpc('renameRunner', [deviceId, name]);
    }
    const trimmed = name.trim();
    if (!trimmed) throw new Error('Device name is required');
    const runner = this.runners.find((r) => r.deviceId === deviceId);
    if (!runner) throw new Error('Device not found');
    runner.name = trimmed;
    for (const rec of this.records.values()) {
      if (rec.thread.executorId === deviceId) {
        rec.thread.executorName = trimmed;
      }
    }
    this.emit({ type: 'runner-renamed', data: { deviceId, name: trimmed } });
    return { deviceId, name: trimmed };
  }

  async deleteRunner(
    deviceId: string,
    expectedScope?: { region: string; userId: string },
  ): Promise<{ deviceId: string; deleted: boolean }> {
    if (this.isFollowerProxy()) {
      return this.tabHub.callRpc('deleteRunner', [
        deviceId,
        expectedScope && (expectedScope.region === 'cn' || expectedScope.region === 'global')
          ? { region: expectedScope.region, userId: expectedScope.userId }
          : { region: this.region, userId: 'demo-user' },
      ]);
    }
    const runner = this.runners.find((r) => r.deviceId === deviceId);
    if (!runner) throw Object.assign(new Error('Device not found'), { code: 'NOT_FOUND', status: 404 });
    if (runner.online) throw Object.assign(new Error('Device is online'), { code: 'DEVICE_ONLINE' });
    this.forgetRunner(deviceId);
    this.emit({ type: 'runner-removed', data: { deviceId } });
    return { deviceId, deleted: true };
  }

  private forgetRunner(deviceId: string): void {
    const index = this.runners.findIndex((r) => r.deviceId === deviceId);
    if (index >= 0) this.runners.splice(index, 1);
    for (const [key, rec] of this.records) {
      if (rec.thread.executorId === deviceId) this.records.delete(key);
    }
    this.schedules = this.schedules.filter((s) => s.executorId !== deviceId);
  }

  private demoProviders(deviceId: string): unknown[] {
    return buildDemoProviders(deviceId);
  }

  private demoRemoteCatalogs(deviceId: string): NaraRemoteRunnerCatalog[] {
    return buildDemoRemoteCatalogs(this.runners, deviceId);
  }

  async getRunnerMeta(
    deviceId: string,
    _opts?: { onlyStale?: boolean },
  ): Promise<RunnerMetaResponse> {
    const hasAntigravity = deviceId !== 'runner-linux';
    return {
      workdirs: this.demoProjectsOf(deviceId).directories.map((entry) => entry.path),
      agents: [
        { id: 'claude-code', name: 'Claude Code' },
        { id: 'codex', name: 'Codex' },
        { id: 'pi', name: 'Pi' },
      ],
      providers: this.demoProviders(deviceId),
      providerOrder: ['anthropic', 'openai'],
      remoteCatalogs: this.demoRemoteCatalogs(deviceId),
      favorites: [
        {
          uid: 'demo-fav-opus',
          providerId: 'anthropic',
          modelId: 'claude-opus-5-5',
          agent: 'cc',
          effort: 'medium',
        },
        {
          uid: 'demo-fav-astra',
          providerId: 'openai',
          modelId: 'gpt-6.2-astra',
          agent: 'codex',
          effort: 'high',
          fast: true,
        },
      ],
      favoritesLoaded: true,
      pluginEngines: hasAntigravity
        ? [
            {
              key: '_ns__local__antigravity:agy',
              ghostId: '_ns__local__antigravity',
              providerId: 'acp-plugin:_ns__local__antigravity:agy',
              name: 'Antigravity',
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
          ]
        : [],
      agentFastModeCaps: {
        'claude-code': true,
        codex: true,
        pi: false,
      },
    };
  }

  private demoScopePrefs: CachedScopePrefs | null = null;
  private readonly demoExecutorPrefs = new Map<string, CachedExecutorComposerPrefs>();

  getCachedThreads(status: 'active' | 'archived' = 'active'): ThreadsResponse | null {
    if (!this.authenticated) return null;
    return this.buildThreadsSnapshotSync(status);
  }

  getLastScopePrefs(): CachedScopePrefs | null {
    return this.demoScopePrefs ? { ...this.demoScopePrefs } : null;
  }

  getLastExecutorComposerPrefs(deviceId: string): CachedExecutorComposerPrefs | null {
    const entry = this.demoExecutorPrefs.get(deviceId.trim());
    return entry ? cloneExecutorComposerPrefs(entry) : null;
  }

  async saveScopePrefs(patch: ScopePrefsPatch): Promise<void> {
    const next: CachedScopePrefs = {
      ...(this.demoScopePrefs ?? {}),
      updatedAt: Date.now(),
    };
    if (patch.lastExecutorId !== undefined && patch.lastExecutorId.trim()) {
      next.lastExecutorId = patch.lastExecutorId.trim();
    }
    if (patch.lastViewedRoute === null) {
      delete next.lastViewedRoute;
    } else if (patch.lastViewedRoute !== undefined) {
      next.lastViewedRoute = { ...patch.lastViewedRoute };
    }
    this.demoScopePrefs = next;
  }

  async saveExecutorComposerPrefs(
    deviceId: string,
    patch: ExecutorComposerPrefsPatch,
  ): Promise<void> {
    const trimmed = deviceId.trim();
    if (!trimmed) return;
    const next = mergeExecutorComposerPrefs(this.demoExecutorPrefs.get(trimmed), patch, Date.now());
    this.demoExecutorPrefs.set(trimmed, next);
  }

  peekCachedThreadMessages(threadId: string): ThreadMessagesResponse | null {
    return this.buildThreadMessagesSnapshot(threadId);
  }

  async getCachedThreadMessages(threadId: string): Promise<ThreadMessagesResponse | null> {
    return this.buildThreadMessagesSnapshot(threadId);
  }

  /** Demo transcripts are always in memory, so there is nothing to warm. */
  async prefetchThreadMessages(_threadId: string): Promise<boolean> {
    return true;
  }

  hasUnopenedThreadPrefetch(_threadId: string): boolean {
    return false;
  }

  peekCachedRunnerMeta(_deviceId: string): RunnerMetaResponse | null {
    return null;
  }

  getDeviceConfigSnapshot(_deviceId: string) {
    return null;
  }

  retainDeviceConfig(_deviceId: string): () => void {
    return () => {};
  }

  async refreshRunnerPluginsForPicker(_deviceId: string): Promise<void> {
    // Demo runtime has static plugin engines
  }

  async refreshRunnerPluginsIfStale(_deviceId: string, _maxAgeMs?: number): Promise<void> {
    // Demo runtime has static plugin engines
  }

  peekCachedRunnerWorkdirs(_deviceId: string): string[] | null {
    return null;
  }

  async getRunnerWorkdirs(deviceId: string): Promise<string[]> {
    const meta = await this.getRunnerMeta(deviceId);
    return (Array.isArray(meta.workdirs) ? meta.workdirs : []).filter(
      (d): d is string => typeof d === 'string' && d.trim().length > 0,
    );
  }

  peekCachedRunnerProjectAliases(_deviceId: string): RunnerProjectAliasesSnapshot | null {
    return null;
  }

  async getRunnerProjectOrder(deviceId: string): Promise<NaraProjectOrderSnapshot | null> {
    return deviceId === 'runner-studio'
      ? {
          projectOrder: 'custom',
          manualProjectOrder: ['local:/workspace/runcindy-docs', 'local:/workspace/cindy', 'local:/workspace/caocao-3d'],
        }
      : { projectOrder: 'activity', manualProjectOrder: [] };
  }

  async getRunnerProjectAliases(deviceId: string): Promise<RunnerProjectAliasesSnapshot | null> {
    const meta = await this.getRunnerMeta(deviceId);
    return meta.projectAliases ?? null;
  }

  async getRunnerRemoteCatalogs(_deviceId: string): Promise<RunnerRemoteCatalogsResult> {
    return { remoteCatalogs: [] };
  }

  async listSlashCommands(params: ListSlashCommandsParams): Promise<ListSlashCommandsResult> {
    if (!params.executorId.trim()) return { commands: [] };
    const isPi = params.agentKind === 'pi';
    return {
      commands: mergeSlashCommands(
        [],
        params.pluginEngineActive
          ? []
          : [
              {
                kind: 'agent-builtin',
                name: 'compact',
                description: 'Compact the current conversation context to free up space.',
              },
            ],
        params.remoteHostId
          ? []
          : [
              {
                kind: 'agent-skill',
                name: 'learn',
                description: 'Distill a reusable Skill from this task.',
                builtIn: true,
                source: 'skill',
                scope: 'global',
                runtimeCommandName: isPi ? 'skill:learn' : 'cindy:learn',
              },
              {
                kind: 'agent-skill',
                name: 'cindy-skill-creator',
                description: 'Create or update a Cindy Skill.',
                builtIn: true,
                source: 'skill',
                scope: 'global',
                runtimeCommandName: isPi ? 'skill:cindy-skill-creator' : 'cindy:cindy-skill-creator',
              },
              {
                kind: 'agent-skill',
                name: 'pr',
                description: 'Open a PR, fix CI and review feedback, and follow it to merge.',
                source: 'skill',
                scope: 'user',
              },
              {
                kind: 'agent-skill',
                name: 'git-commit',
                description: 'Create atomic git commits with Conventional Commits and Gitmoji.',
                source: 'user',
                scope: 'user',
              },
            ],
      ),
    };
  }

  async getCachedRunnerMeta(_deviceId: string): Promise<RunnerMetaResponse | null> {
    return null;
  }

  async flushCache(): Promise<void> {
    // Demo runtime does not persist to IndexedDB
  }

  getTabLeadership(): TabLeadershipState {
    return this.tabLeader.getState();
  }

  getLeaderBuildVersion(): string | null {
    return this.tabLeader.getLeaderBuildVersion();
  }

  claimTabLeadership(): void {
    this.tabLeader.start();
    this.tabLeader.claim();
  }

  async getCloudAuthContext(_opts?: {
    forceRefresh?: boolean;
  }): Promise<CloudAuthContext | null> {
    return null;
  }

  async resolveInteraction(executorId: string, requestId: string, decision: unknown): Promise<void> {
    if (this.isFollowerProxy()) {
      return this.tabHub.callRpc('resolveInteraction', [executorId, requestId, decision]);
    }
    for (const rec of this.records.values()) {
      if (rec.thread.executorId !== executorId) continue;
      const before = rec.pendingInteractions.length;
      rec.pendingInteractions = rec.pendingInteractions.filter(
        (entry) => (entry.request?.requestId ?? entry.requestId) !== requestId,
      );
      if (rec.pendingInteractions.length !== before) {
        rec.thread.pendingInteractionCount = rec.pendingInteractions.length;
        rec.thread.needsYou = rec.pendingInteractions.length > 0;
        if (!rec.thread.needsYou && rec.thread.waitingOn === 'user') {
          rec.thread.waitingOn = 'none';
        }
        rec.thread.updatedAt = Date.now();
        this.emit({
          type: 'remote-push',
          data: {
            deviceId: executorId,
            channel: 'maker:interaction-dismissed',
            payload: { sessionId: rec.thread.sessionId, requestId },
          },
        });
      }
    }
  }

  async uploadAttachment(
    _deviceId: string,
    file: File,
    opts?: { signal?: AbortSignal; onProgress?: (loadedBytes: number, totalBytes: number) => void },
  ): Promise<NaraSerializedAttachment> {
    opts?.signal?.throwIfAborted();
    if (file.size <= 0) throw new Error('Cannot upload an empty file');
    opts?.onProgress?.(Math.floor(file.size / 2), file.size);
    const sha256 = await sha256BlobHex(file, { signal: opts?.signal });
    opts?.onProgress?.(file.size, file.size);
    const mimeType = effectiveUploadMimeType(file.type || undefined);
    const attachment = buildUploadedAttachment({
      ossKey: `demo/uploads/${this.nextSeq++}-${file.name}`,
      name: file.name,
      size: file.size,
      sha256,
      mimeType,
    });
    if (attachment.category === 'image') {
      sentMediaPreviewCache.register(
        [attachment.url ?? attachment.path, `sha256:${attachment.sha256}`],
        file,
        attachment.mimeType,
      );
    }
    return attachment;
  }

  async discardUploadedAttachment(_attachment: { path: string }): Promise<void> {
    // Demo mode keeps no remote objects.
  }

  async fetchRemoteMedia(
    _deviceId: string,
    url: string,
    opts?: {
      thumbnail?: boolean;
      sha256?: string;
      cacheVersion?: string;
      maxBytes?: number;
      requireBoundedPreflight?: boolean;
      signal?: AbortSignal;
    },
  ): Promise<{ url: string; mimeType: string; size: number; revoke?: () => void; expiresAt?: number }> {
    const localHit = sentMediaPreviewCache.lookup(url, opts?.sha256);
    if (localHit) {
      return { url: localHit.url, mimeType: localHit.mimeType, size: localHit.size };
    }
    const demoFile = demoFileText(url);
    if (demoFile !== null) {
      const blob = new Blob([demoFile], { type: 'text/plain' });
      const objectUrl = URL.createObjectURL(blob);
      return {
        url: objectUrl,
        mimeType: blob.type,
        size: blob.size,
        revoke: () => URL.revokeObjectURL(objectUrl),
      };
    }
    throw new Error('Demo remote media unavailable');
  }

  async getThreadModelSwitchIntent(threadId: string): Promise<ThreadModelSwitchIntent | null> {
    if (this.isFollowerProxy()) {
      return this.tabHub.callRpc('getThreadModelSwitchIntent', [
        threadId,
      ]);
    }
    return this.records.get(threadId)?.pendingModelIntent ?? null;
  }

  async setThreadPermissionMode(
    threadId: string,
    mode: string,
  ): Promise<{ hostPatchedDuringSwitch: boolean }> {
    if (this.isFollowerProxy()) {
      return this.tabHub.callRpc('setThreadPermissionMode', [
        threadId,
        mode,
      ]);
    }
    const rec = this.records.get(threadId);
    if (!rec) throw new Error('Thread not found');
    const normalized = mode.trim();
    if (!normalized) throw new Error('Invalid permission mode');
    rec.thread = { ...rec.thread, permissionMode: normalized };
    this.emit({
      type: 'remote-push',
      data: {
        deviceId: rec.thread.executorId,
        channel: 'local-db:sessions:patched',
        payload: {
          sessionId: rec.thread.sessionId,
          patch: { permissionMode: normalized },
        },
      },
    });
    this.emit({ type: 'threads-changed', data: { reason: 'set-permission-mode', threadId } });
    return { hostPatchedDuringSwitch: true };
  }

  async switchThreadModel(
    threadId: string,
    payload: SwitchThreadModelPayload,
    opts?: {
      current?: ThreadModelRoute;
      pendingIntent?: ThreadModelSwitchIntent | null;
    },
  ): Promise<SwitchThreadModelResult> {
    if (this.isFollowerProxy()) {
      return this.tabHub.callRpc('switchThreadModel', [
        threadId,
        payload,
        opts,
      ]);
    }
    const rec = this.records.get(threadId);
    if (!rec) throw new Error('Thread not found');
    const committed: ThreadModelRoute = {
      agentKind: opts?.current?.agentKind ?? rec.thread.agentKind,
      model: opts?.current?.model ?? rec.thread.model,
      providerId: opts?.current?.providerId ?? rec.thread.providerId ?? null,
      agentDeviceId: opts?.current?.agentDeviceId ?? rec.thread.agentDeviceId ?? null,
      effort: opts?.current?.effort ?? rec.thread.effort ?? null,
      fastMode: opts?.current?.fastMode ?? rec.thread.fastMode ?? false,
    };
    const plan = planThreadModelSwitch({
      committed,
      pendingIntent: opts?.pendingIntent ?? rec.pendingModelIntent ?? null,
      target: payload,
      localDeviceId: rec.thread.executorId,
    });
    if (plan.kind === 'noop') {
      return { deferred: false, kind: 'noop', intent: rec.pendingModelIntent ?? null };
    }
    const { executorId, sessionId } = rec.thread;
    if (plan.kind === 'switch-agent') {
      const intent: ThreadModelSwitchIntent = {
        targetAgentKind: plan.targetAgentKind,
        model: plan.model,
        providerId: plan.providerId,
        ...(plan.effort ? { effort: plan.effort } : {}),
        fastMode: plan.fastMode,
        ...(plan.relocateAgentDevice ? { agentDeviceId: plan.agentDeviceId } : {}),
      };
      rec.pendingModelIntent = intent;
      this.emit({
        type: 'remote-push',
        data: {
          deviceId: executorId,
          channel: 'local-db:sessions:patched',
          payload: { sessionId, patch: { agentSwitchIntent: intent } },
        },
      });
      return { deferred: true, hostPatchedDuringSwitch: true, kind: 'switch-agent', intent };
    }
    rec.pendingModelIntent = null;
    if (plan.kind === 'set-effort') {
      rec.thread.effort = plan.effort;
    } else if (plan.kind === 'set-fast-mode') {
      rec.thread.fastMode = plan.fastMode;
    } else if (!plan.sameCommittedAcpRoute) {
      rec.thread.agentKind =
        plan.targetAgentKind === 'claude-code' ? 'cc' : plan.targetAgentKind;
      rec.thread.model = plan.model;
      rec.thread.providerId = plan.providerId;
      rec.thread.effort = plan.effort;
      rec.thread.fastMode = plan.fastMode;
    }
    this.emit({
      type: 'remote-push',
      data: {
        deviceId: executorId,
        channel: 'local-db:sessions:patched',
        payload: {
          sessionId,
          patch: {
            agentKind: rec.thread.agentKind,
            model: rec.thread.model,
            providerId: rec.thread.providerId ?? null,
            effort: rec.thread.effort ?? null,
            fastMode: rec.thread.fastMode ?? false,
            agentSwitchIntent: null,
          },
        },
      },
    });
    return { deferred: false, hostPatchedDuringSwitch: true, kind: plan.kind, intent: null };
  }

  async listSchedules(
    _force = false,
    _targetDeviceIds?: readonly string[] | null,
  ): Promise<SchedulesResponse> {
    return {
      schedules: sortUnifiedSchedules(this.schedules.map((s) => ({ ...s }))),
      errors: [],
    };
  }

  async getSchedule(scheduleKey: string): Promise<UnifiedSchedule | null> {
    const found = this.schedules.find((s) => s.id === scheduleKey);
    return found ? { ...found } : null;
  }

  async getScheduleInflightCount(scheduleKey: string): Promise<number> {
    const found = this.schedules.find((s) => s.id === scheduleKey);
    return found?.running ? 1 : 0;
  }

  async listScheduleRuns(scheduleKey: string, limit = 30): Promise<ScheduleRunEntry[]> {
    const runs = this.runsByScheduleId.get(scheduleKey) ?? [];
    return runs.slice(0, limit).map((r) => ({ ...r }));
  }

  /** Stands in for the device: the sample reply's button gets a canned plugin result. */
  async callAnswerPlugin(_threadId: string, request: RichCallRequest, _receiptKey: string): Promise<RichPluginCallResult> {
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

  async pauseSchedule(scheduleKey: string): Promise<void> {
    this.schedules = this.schedules.map((s) =>
      s.id === scheduleKey
        ? { ...s, status: 'paused', running: false, nextFireAt: null, unreadCount: 0, unreadFailedCount: 0 }
        : s,
    );
    this.emit({ type: 'schedules-changed', data: { reason: 'pause' } });
  }

  async resumeSchedule(scheduleKey: string): Promise<void> {
    const nextFireAt = Date.now() + 2 * HOUR;
    this.schedules = this.schedules.map((s) =>
      s.id === scheduleKey ? { ...s, status: 'active', nextFireAt } : s,
    );
    this.emit({ type: 'schedules-changed', data: { reason: 'resume' } });
  }

  async runScheduleNow(scheduleKey: string): Promise<RunScheduleNowResult> {
    const now = Date.now();
    const target = this.schedules.find((s) => s.id === scheduleKey);
    if (!target) return {};
    const runId = `demo-run-${this.nextSeq++}`;
    const newRun: ScheduleRunEntry = {
      id: runId,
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
    const prevRuns = this.runsByScheduleId.get(scheduleKey) ?? [];
    this.runsByScheduleId.set(scheduleKey, [newRun, ...prevRuns]);
    this.schedules = this.schedules.map((s) =>
      s.id === scheduleKey
        ? {
            ...s,
            running: false,
            lastFiredAt: now,
            lastFinishedAt: now + 2_500,
            latestRunStatus: 'success',
            latestRunAt: now,
            recentRuns: [
              {
                id: newRun.id,
                status: newRun.status,
                firedAt: newRun.firedAt,
                finishedAt: newRun.finishedAt,
                sessionId: newRun.sessionId,
                threadId: newRun.threadId,
                readAt: newRun.readAt,
              },
              ...s.recentRuns,
            ].slice(0, 8),
          }
        : s,
    );
    this.emit({ type: 'schedules-changed', data: { reason: 'run-now' } });
    return {};
  }

  async deleteSchedule(
    scheduleKey: string,
    _target?: {
      source?: string | null;
      workingDir?: string | null;
      projectConfigId?: string | null;
    },
  ): Promise<void> {
    this.schedules = this.schedules.filter((s) => s.id !== scheduleKey);
    this.runsByScheduleId.delete(scheduleKey);
    this.emit({ type: 'schedules-changed', data: { reason: 'delete' } });
  }

  async clearThreadAttention(threadKey: string, stillViewing?: () => boolean): Promise<boolean> {
    if (stillViewing && !stillViewing()) throw new Error('Read receipt superseded');
    if (this.isFollowerProxy()) {
      return this.tabHub.callRpc('clearThreadAttention', [threadKey]);
    }
    const rec = this.records.get(threadKey);
    if (rec?.thread.unreadAttention) {
      rec.thread.unreadAttention = false;
      rec.thread.needsYou = rec.thread.pendingInteractionCount > 0;
      if (!rec.thread.needsYou && rec.thread.waitingOn === 'user') rec.thread.waitingOn = 'none';
      this.emit({ type: 'threads-changed', data: { reason: 'attention-cleared', threadId: threadKey } });
    }
    return true;
  }

  async markScheduleRunsRead(scheduleKey: string): Promise<void> {
    const now = Date.now();
    const runs = this.runsByScheduleId.get(scheduleKey);
    if (runs) {
      this.runsByScheduleId.set(
        scheduleKey,
        runs.map((r) => (r.readAt ? r : { ...r, readAt: now })),
      );
    }
    this.schedules = this.schedules.map((s) =>
      s.id === scheduleKey ? { ...s, unreadCount: 0, unreadFailedCount: 0 } : s,
    );
    this.emit({ type: 'schedules-changed', data: { reason: 'mark-read' } });
  }

  onEvent(listener: (event: NaraRuntimeEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  async listOrcaWorkers(leadThreadId: string): Promise<OrcaTeamWorker[]> {
    return [...(this.orcaWorkersByLead.get(leadThreadId) ?? [])];
  }

  async getOrcaLeadByWorkerThread(workerThreadId: string): Promise<string | null> {
    const rec = this.records.get(workerThreadId);
    if (rec?.thread.orcaLeadSessionId) {
      return `${rec.thread.executorId}::${rec.thread.orcaLeadSessionId}`;
    }
    for (const [leadId, workers] of this.orcaWorkersByLead.entries()) {
      const leadRec = this.records.get(leadId);
      if (!leadRec) continue;
      if (
        workers.some(
          (w) =>
            `${leadRec.thread.executorId}::${w.sessionId}` === workerThreadId ||
            (w.executionDevice &&
              `${w.executionDevice.deviceId}::${w.executionDevice.remoteSessionId}` === workerThreadId),
        )
      ) {
        return leadId;
      }
    }
    return null;
  }

  async readProviderUsage(deviceId: string, _signal?: AbortSignal): Promise<ProviderUsageDeviceRead> {
    if (this.scenario === 'empty') {
      return { deviceId, accounts: [], failedProviderIds: [], readAtMs: Date.now() };
    }
    return readDemoProviderUsage(deviceId, Date.now());
  }

  async readUsageOverview(deviceId: string, _signal?: AbortSignal): Promise<UsageOverview | null> {
    if (this.scenario === 'empty') return null;
    return readDemoUsageOverview(deviceId, Date.now());
  }

  private readonly mcpManagement = createDemoMcpManagement();

  async manageDevice(deviceId: string, command: DeviceManageCommand): Promise<DeviceManageResult> {
    if (this.isFollowerProxy()) {
      return this.tabHub.callRpc('manageDevice', [deviceId, command]);
    }
    return this.mcpManagement(deviceId, command);
  }

  async getOrcaCollaborationSettings(_executorId: string): Promise<OrcaCollaborationSettings> {
    return DEFAULT_ORCA_COLLABORATION_SETTINGS;
  }

  async getOrcaCollabPolicy(
    _executorId: string,
    _workspaceKind: 'project' | 'dialogue',
    _workingDir?: string | null,
  ): Promise<OrcaCollabPolicyResult> {
    return { enabled: this.scenario !== 'offline', unsupported: false };
  }

  async listOrcaExecutionDevices(executorId: string): Promise<OrcaExecutionDeviceOption[]> {
    return this.runners
      .filter((r) => r.remoteControlEnabled && r.deviceId !== executorId)
      .map((r) => ({
        deviceId: r.deviceId,
        name: r.name,
        platform: r.platform,
        supported: true,
      }));
  }

  async readOrcaWorkerProjectSupport(_executorId: string): Promise<OrcaWorkerProjectSupport> {
    return { project: true, dialogue: true };
  }

  private demoWorkerProjectInfo(deviceId: string, directory: string): OrcaWorkerProjectInfo {
    const exists =
      directory === '/' || directory === '/workspace' || this.demoProjectsOf(deviceId).folders.has(directory);
    return { directory, baseRepo: exists ? directory : null, exists };
  }

  async getOrcaWorkerProjectContext(leadThreadId: string): Promise<OrcaWorkerProjectContext> {
    const lead = this.records.get(leadThreadId)?.thread;
    if (!lead) throw new Error('Thread not found');
    const recordedDirectory = lead.workingDir ?? '';
    const state = this.demoProjectsOf(lead.executorId);
    return {
      recordedDirectory,
      inherited: recordedDirectory
        ? this.demoWorkerProjectInfo(lead.executorId, recordedDirectory)
        : { directory: '', baseRepo: null, exists: false },
      dialogue: !recordedDirectory,
      projects: state.directories
        .filter((entry) => entry.path !== recordedDirectory)
        .map((entry) => ({
          path: entry.path,
          name: state.aliases.get(entry.path) ?? entry.path.split('/').pop() ?? entry.path,
          missing: !state.folders.has(entry.path),
        })),
    };
  }

  async probeOrcaWorkerProject(leadThreadId: string, directory: string): Promise<OrcaWorkerProjectInfo> {
    const lead = this.records.get(leadThreadId)?.thread;
    if (!lead) throw new Error('Thread not found');
    return this.demoWorkerProjectInfo(lead.executorId, directory);
  }

  async enableOrcaTeam(
    leadThreadId: string,
    options: OrcaEnableTeamOptions,
  ): Promise<OrcaTeamMutationResult> {
    const leadRec = this.records.get(leadThreadId);
    if (!leadRec) throw new Error('Thread not found');
    leadRec.thread = { ...leadRec.thread, orcaRole: 'lead' };
    const seq = this.nextSeq++;
    const workerId = `w-demo-${seq}`;
    const workerSessionId = `sess-orca-w-${seq}`;
    const targetExecutorId = options.executionDeviceId || leadRec.thread.executorId;
    const targetRunner = this.runners.find((r) => r.deviceId === targetExecutorId);
    const workerThreadKey = `${targetExecutorId}::${workerSessionId}`;
    const workerAgent = options.workerAgent === 'acp' ? 'claude-code' : options.workerAgent;
    const now = Date.now();
    const initialMessages: RawMessage[] = options.delegateTask?.trim()
      ? [
          {
            id: `m-orca-init-${seq}`,
            role: 'user',
            content: options.delegateTask.trim(),
            createdAt: now,
          },
        ]
      : [];
    const workerRecord: OrcaTeamWorker = {
      workerId,
      sessionId: workerSessionId,
      role: options.role,
      label: options.label,
      status: options.delegateTask?.trim() ? 'running' : 'idle',
      focused: true,
      agentKind: workerAgent,
      model: options.model ?? leadRec.thread.model ?? 'claude-opus-5-5',
      effort: options.effort ?? leadRec.thread.effort ?? 'high',
      title: `Worker · ${options.role}`,
      ...(options.executionDeviceId && options.executionDeviceId !== leadRec.thread.executorId
        ? {
            executionDevice: {
              deviceId: options.executionDeviceId,
              remoteSessionId: workerSessionId,
              deviceName: targetRunner?.name ?? options.executionDeviceId,
              reachable: targetRunner?.online ?? true,
            },
          }
        : {}),
    };
    this.records.set(workerThreadKey, {
      thread: {
        id: workerThreadKey,
        sessionId: workerSessionId,
        executorId: targetExecutorId,
        executorName: targetRunner?.name ?? leadRec.thread.executorName,
        executorOnline: targetRunner?.online ?? leadRec.thread.executorOnline,
        title: `Worker · ${options.role}`,
        preview: options.delegateTask?.trim() || null,
        ...demoWorkerPlacement(options, leadRec.thread),
        agentKind: options.workerAgent,
        model: workerRecord.model,
        providerId: options.providerId ?? leadRec.thread.providerId ?? null,
        effort: workerRecord.effort,
        fastMode: options.fast ?? false,
        source: 'orca',
        orcaRole: targetExecutorId === leadRec.thread.executorId ? 'worker' : null,
        orcaLeadSessionId:
          targetExecutorId === leadRec.thread.executorId ? leadRec.thread.sessionId : null,
        orcaRemoteLead:
          targetExecutorId !== leadRec.thread.executorId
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
        running: workerRecord.status === 'running',
        needsYou: false,
        waitingOn: 'none',
        pendingInteractionCount: 0,
        createdAt: now,
        updatedAt: now,
      },
      messages: initialMessages,
      pendingInteractions: [],
      inTurn: workerRecord.status === 'running',
    });
    this.orcaWorkersByLead.set(leadThreadId, [workerRecord]);
    this.emit({
      type: 'remote-push',
      data: {
        deviceId: leadRec.thread.executorId,
        channel: 'local-db:sessions:patched',
        payload: { sessionId: leadRec.thread.sessionId, patch: { orcaRole: 'lead' } },
      },
    });
    this.emit({
      type: 'orca-workers-changed',
      data: {
        executorId: leadRec.thread.executorId,
        leadSessionId: leadRec.thread.sessionId,
        leadThreadId,
      },
    });
    this.emit({ type: 'threads-changed', data: { reason: 'orca-enable', threadId: leadThreadId } });
    return { ok: true, workerId, workerSessionId };
  }

  async disableOrcaTeam(leadThreadId: string): Promise<void> {
    const leadRec = this.records.get(leadThreadId);
    if (!leadRec) return;
    leadRec.thread = { ...leadRec.thread, orcaRole: null };
    const existing = this.orcaWorkersByLead.get(leadThreadId) ?? [];
    for (const w of existing) {
      const wKey = w.executionDevice
        ? `${w.executionDevice.deviceId}::${w.executionDevice.remoteSessionId}`
        : `${leadRec.thread.executorId}::${w.sessionId}`;
      const wRec = this.records.get(wKey);
      if (wRec) {
        wRec.thread = { ...wRec.thread, status: 'archived', running: false };
      }
    }
    this.orcaWorkersByLead.delete(leadThreadId);
    this.emit({
      type: 'remote-push',
      data: {
        deviceId: leadRec.thread.executorId,
        channel: 'local-db:sessions:patched',
        payload: { sessionId: leadRec.thread.sessionId, patch: { orcaRole: null } },
      },
    });
    this.emit({
      type: 'orca-workers-changed',
      data: {
        executorId: leadRec.thread.executorId,
        leadSessionId: leadRec.thread.sessionId,
        leadThreadId,
      },
    });
    this.emit({ type: 'threads-changed', data: { reason: 'orca-disable', threadId: leadThreadId } });
  }

  async createOrcaWorker(
    leadThreadId: string,
    options: OrcaCreateWorkerOptions,
  ): Promise<OrcaTeamMutationResult> {
    const leadRec = this.records.get(leadThreadId);
    if (!leadRec) throw new Error('Thread not found');
    const existing = this.orcaWorkersByLead.get(leadThreadId) ?? [];
    const seq = this.nextSeq++;
    const workerId = `w-demo-${seq}`;
    const workerSessionId = `sess-orca-w-${seq}`;
    const targetExecutorId = options.executionDeviceId || leadRec.thread.executorId;
    const targetRunner = this.runners.find((r) => r.deviceId === targetExecutorId);
    const workerThreadKey = `${targetExecutorId}::${workerSessionId}`;
    const workerAgent = options.agent === 'acp' ? 'claude-code' : options.agent;
    const now = Date.now();
    const initialMessages: RawMessage[] = options.initialTask?.trim()
      ? [
          {
            id: `m-orca-init-${seq}`,
            role: 'user',
            content: options.initialTask.trim(),
            createdAt: now,
          },
        ]
      : [];
    const nextWorker: OrcaTeamWorker = {
      workerId,
      sessionId: workerSessionId,
      role: options.role,
      label: options.label,
      status: options.initialTask?.trim() ? 'running' : 'idle',
      focused: true,
      agentKind: workerAgent,
      model: options.model ?? leadRec.thread.model ?? 'claude-opus-5-5',
      effort: options.effort ?? leadRec.thread.effort ?? 'high',
      title: `Worker · ${options.role}`,
      ...(options.executionDeviceId && options.executionDeviceId !== leadRec.thread.executorId
        ? {
            executionDevice: {
              deviceId: options.executionDeviceId,
              remoteSessionId: workerSessionId,
              deviceName: targetRunner?.name ?? options.executionDeviceId,
              reachable: targetRunner?.online ?? true,
            },
          }
        : {}),
    };
    this.records.set(workerThreadKey, {
      thread: {
        id: workerThreadKey,
        sessionId: workerSessionId,
        executorId: targetExecutorId,
        executorName: targetRunner?.name ?? leadRec.thread.executorName,
        executorOnline: targetRunner?.online ?? leadRec.thread.executorOnline,
        title: `Worker · ${options.role}`,
        preview: options.initialTask?.trim() || null,
        ...demoWorkerPlacement(options, leadRec.thread),
        agentKind: options.agent,
        model: nextWorker.model,
        providerId: options.providerId ?? leadRec.thread.providerId ?? null,
        effort: nextWorker.effort,
        fastMode: options.fast ?? false,
        source: 'orca',
        orcaRole: targetExecutorId === leadRec.thread.executorId ? 'worker' : null,
        orcaLeadSessionId:
          targetExecutorId === leadRec.thread.executorId ? leadRec.thread.sessionId : null,
        orcaRemoteLead:
          targetExecutorId !== leadRec.thread.executorId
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
        running: nextWorker.status === 'running',
        needsYou: false,
        waitingOn: 'none',
        pendingInteractionCount: 0,
        createdAt: now,
        updatedAt: now,
      },
      messages: initialMessages,
      pendingInteractions: [],
      inTurn: nextWorker.status === 'running',
    });
    const updatedList = [...existing.map((w) => ({ ...w, focused: false })), nextWorker];
    this.orcaWorkersByLead.set(leadThreadId, updatedList);
    this.emit({
      type: 'orca-workers-changed',
      data: {
        executorId: leadRec.thread.executorId,
        leadSessionId: leadRec.thread.sessionId,
        leadThreadId,
      },
    });
    this.emit({ type: 'threads-changed', data: { reason: 'orca-worker-create', threadId: leadThreadId } });
    return {
      ok: true,
      workerId,
      workerSessionId,
      softLimitExceeded: updatedList.length > DEFAULT_ORCA_COLLABORATION_SETTINGS.workerSoftLimit,
    };
  }

  async switchOrcaWorkerFocus(leadThreadId: string, workerIdOrLabel: string): Promise<void> {
    const leadRec = this.records.get(leadThreadId);
    const list = this.orcaWorkersByLead.get(leadThreadId);
    if (!leadRec || !list) return;
    const next = list.map((w) => ({
      ...w,
      focused: w.workerId === workerIdOrLabel || w.label === workerIdOrLabel || w.sessionId === workerIdOrLabel,
    }));
    this.orcaWorkersByLead.set(leadThreadId, next);
    this.emit({
      type: 'orca-workers-changed',
      data: {
        executorId: leadRec.thread.executorId,
        leadSessionId: leadRec.thread.sessionId,
        leadThreadId,
      },
    });
  }

  async acknowledgeOrcaWorkerDone(leadThreadId: string, workerId: string): Promise<void> {
    const leadRec = this.records.get(leadThreadId);
    const list = this.orcaWorkersByLead.get(leadThreadId);
    if (!leadRec || !list) return;
    let changed = false;
    const next = list.map((w) => {
      if (w.workerId === workerId && w.status === 'done') {
        changed = true;
        return { ...w, status: 'idle' as const };
      }
      return w;
    });
    if (!changed) return;
    this.orcaWorkersByLead.set(leadThreadId, next);
    this.emit({
      type: 'orca-workers-changed',
      data: {
        executorId: leadRec.thread.executorId,
        leadSessionId: leadRec.thread.sessionId,
        leadThreadId,
      },
    });
  }

  async updateOrcaWorker(
    leadThreadId: string,
    workerId: string,
    patch: OrcaUpdateWorkerOptions,
  ): Promise<void> {
    const leadRec = this.records.get(leadThreadId);
    const list = this.orcaWorkersByLead.get(leadThreadId);
    if (!leadRec || !list) return;
    const next = list.map((w) => {
      if (w.workerId !== workerId) return w;
      const role = patch.role?.trim() || w.role;
      const label = patch.label?.trim() || w.label;
      return { ...w, role, label, title: `Worker · ${role}` };
    });
    this.orcaWorkersByLead.set(leadThreadId, next);
    this.emit({
      type: 'orca-workers-changed',
      data: {
        executorId: leadRec.thread.executorId,
        leadSessionId: leadRec.thread.sessionId,
        leadThreadId,
      },
    });
  }

  async listBackgroundCommands(threadId: string): Promise<unknown> {
    return { tasks: [...(this.backgroundCommandsByThread.get(threadId) ?? [])], pendingContinuations: 0 };
  }

  async readBackgroundCommandOutput(threadId: string, taskId: string): Promise<unknown> {
    const known = this.backgroundCommandsByThread.get(threadId)?.some((task) => task.taskId === taskId);
    if (!known) return { ok: false, reason: 'not_found' };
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

  async stopBackgroundCommand(threadId: string, taskId: string): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, 700));
    const list = this.backgroundCommandsByThread.get(threadId);
    if (!list) return;
    this.backgroundCommandsByThread.set(
      threadId,
      list.filter((task) => task.taskId !== taskId),
    );
  }

  async archiveOrcaWorker(leadThreadId: string, workerId: string): Promise<void> {
    const leadRec = this.records.get(leadThreadId);
    const list = this.orcaWorkersByLead.get(leadThreadId);
    if (!leadRec || !list) return;
    const target = list.find((w) => w.workerId === workerId || w.sessionId === workerId);
    if (target) {
      const wKey = target.executionDevice
        ? `${target.executionDevice.deviceId}::${target.executionDevice.remoteSessionId}`
        : `${leadRec.thread.executorId}::${target.sessionId}`;
      const wRec = this.records.get(wKey);
      if (wRec) {
        wRec.thread = { ...wRec.thread, status: 'archived', running: false };
      }
    }
    const remaining = list.filter((w) => w !== target);
    if (remaining.length > 0 && !remaining.some((w) => w.focused)) {
      remaining[0] = { ...remaining[0]!, focused: true };
    }
    this.orcaWorkersByLead.set(leadThreadId, remaining);
    this.emit({
      type: 'orca-workers-changed',
      data: {
        executorId: leadRec.thread.executorId,
        leadSessionId: leadRec.thread.sessionId,
        leadThreadId,
      },
    });
    this.emit({ type: 'threads-changed', data: { reason: 'orca-worker-archive', threadId: leadThreadId } });
  }
}

export function createDemoRuntime(scenario: DemoScenario): DemoNaraRuntime {
  return new DemoNaraRuntime(scenario);
}
