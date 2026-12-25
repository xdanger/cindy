import type { SessionDeleteTarget, TaskTag } from '@cindy/maker-shared';
import type { AgentInputTailRecovery } from '@cindy/maker-shared/agent-input-projection';
import type { PluginSessionSource } from '@cindy/maker-shared/mcp-apps';
import type { PluginPageActivityPhase } from './pluginPageActivity';
import type { UsageCostMoney } from '@cindy/maker-shared/usage-cost-details';
import type { AutoResumeCardInfo } from './autoResume';
import type {
  PrecheckContext,
  PrCheckDiagnosis,
  ScheduleFailureKind,
  ScheduleMissingPlugin,
} from '@cindy/maker-shared/schedule-model';
import type { NaraSerializedAttachment } from './attachments';
import type { ModelRetryProgress } from './modelRetry';
import type { MessageSender } from '@cindy/maker-shared/message-sender';
import type { SharedAuthor } from './sharedAuthor';

export interface UsageLimitWait {
  resumeAt: number;
}

export type NetworkRecoveryWaitReason = 'network' | 'remote-device';

export interface NetworkRecoveryWait {
  expiresAt: number;
  reason?: NetworkRecoveryWaitReason;
}

export interface AuthUser {
  id: string;
  displayName: string;
  avatarUrl?: string | null;
  email: string | null;
  kind: 'personal' | 'org';
  orgId: string | null;
  orgName: string | null;
  role: string;
}

export interface AuthState {
  authenticated: boolean;
  region: 'cn' | 'global';
  /** True while `region` is a temporary cross-region SSO switch whose stored session must not auto-restore. */
  skipSessionRestore?: boolean;
  deviceId: string;
  deviceName: string;
  user: AuthUser | null;
  error: string | null;
}

export interface LogEntry {
  at: number;
  level: 'info' | 'warn' | 'error' | string;
  message: string;
}

export interface ControllerStatus {
  status: string;
  primaryEncrypted: boolean;
  agentNetActive: boolean;
  issue: { kind: string; detail?: string } | null;
  linkedDeviceIds: string[];
  recentLogs: LogEntry[];
}

export interface AppStateResponse {
  auth: AuthState;
  controller: ControllerStatus;
  credentialStorageMode: 'unknown' | 'keychain' | 'memory' | 'browser';
  endpoints: {
    region: 'cn' | 'global';
    authApiBaseUrl: string;
    agentNetApiBaseUrl: string;
    deviceLinkApiBaseUrl: string;
  };
}

export interface SsoConnection {
  connectionId: string;
  connectionName: string;
  protocol?: string;
}

export interface SsoDiscovery {
  region?: 'cn' | 'global';
  orgName: string;
  connections: SsoConnection[];
}

export interface PendingSsoLogin {
  loginId: string;
  org: string;
  orgName: string;
  connectionId: string;
  connectionName: string;
  authorizeUrl: string;
  status: 'polling' | 'select_account' | 'sso_verification_required' | 'binding_required' | 'ok' | 'error';
  error?: string;
  accounts?: Array<{ id: string; displayName: string; orgName?: string | null; kind?: string }>;
  verificationTarget?: string;
  verificationChannel?: string;
  bindType?: string;
}

export type RunnerRelayVia = 'webrtc' | 'websocket';

export interface RunnerDevice {
  deviceId: string;
  name: string;
  online: boolean;
  remoteControlEnabled: boolean;
  busy: boolean;
  platform: string;
  appVersion: string;
  lastSeenAt: number;
  transport: 'agent-net' | 'device-link' | 'unknown';
  path: string | null;
  relayVia?: RunnerRelayVia | null;
  rttMs: number | null;
  linked: boolean;
  isSelf: boolean;
}

export type ThreadWaitingOn = 'none' | 'user' | 'schedule';

export interface BuddyReadMark {
  executorId: string;
  botId: string;
  threadId: string;
  lastReadAt: number;
}

export interface BuddyProfile {
  /** Stable key: `'buddy:cindy'` for the built-in cross-device Cindy, or `${executorId}::${botId}` */
  id: string;
  botId: string;
  templateId?: string | null;
  executorId: string;
  executorName: string;
  executorOnline: boolean;
  /** All `(executorId, botId)` instances merged into this rail entry (e.g. built-in Cindy on 2 Macs) */
  memberKeys?: Array<{ executorId: string; botId: string }>;
  migratedMemberKeys?: Array<{ executorId: string; botId: string }>;
  migratedCanonicalThreadIds?: string[];
  name: string;
  description: string | null;
  lastMessagePreview?: string | null;
  avatar: string | null;
  avatarColor: string | null;
  status: string;
  canonicalSessionId: string | null;
  canonicalThreadId: string | null;
  canonicalThreadIds?: string[];
  sessionIds: string[];
  /** Composite thread IDs (`${executorId}::${sessionId}`) belonging to this Buddy across runners */
  memberThreadIds?: string[];
  pinnedAt?: number | null;
  lastReplyAt?: number;
  readMarks?: BuddyReadMark[];
  lastActivityAt: number;
  running: boolean;
  needsYou: boolean;
  hasNonCanonicalAttention?: boolean;
}

export interface OrcaWorkerIdentity {
  role: string;
  label: string | null;
  buddyName?: string;
}

export interface OrcaRemoteLeadInfo {
  leadDeviceId: string;
  leadDeviceName?: string | null;
  leadSessionId: string;
  leadTitle?: string | null;
  workerLabel?: string | null;
  releasedAt?: number | null;
}

export interface ThreadTaskMove {
  state: 'moving' | 'moved';
  deviceId: string;
  deviceName: string | null;
  sessionId: string;
}

export interface ThreadCreatedBySession {
  sessionId: string;
  deviceId?: string;
  botId?: string;
  groupId?: string;
  groupName?: string;
}

export interface OrcaEnableTeamOptions {
  workerAgent: 'claude-code' | 'codex' | 'pi' | 'acp';
  role: string;
  label: string;
  delegateTask?: string;
  model?: string;
  modelGroup?: string;
  effort?: string;
  fast?: boolean | 'ultrafast';
  providerId?: string;
  workerPermissionMode?: 'auto' | 'bypassPermissions';
  executionDeviceId?: string;
  workingDir?: string;
  projectPath?: string;
  workerDialogue?: true;
  agentDeviceId?: string | null;
}

export interface OrcaCreateWorkerOptions {
  role: string;
  label: string;
  agent: 'claude-code' | 'codex' | 'pi' | 'acp';
  initialTask?: string;
  model?: string;
  modelGroup?: string;
  effort?: string;
  fast?: boolean | 'ultrafast';
  providerId?: string;
  workerPermissionMode?: 'auto' | 'bypassPermissions';
  executionDeviceId?: string;
  workingDir?: string;
  projectPath?: string;
  workerDialogue?: true;
  agentDeviceId?: string | null;
}

export interface OrcaUpdateWorkerOptions {
  role?: string;
  label?: string;
}

export interface OrcaExecutionDeviceOption {
  deviceId: string;
  name: string;
  platform: string | null;
  supported: boolean;
  supportsAgentDevice?: boolean;
  supportsModelGroup?: boolean;
}

export interface OrcaWorkerProjectSupport {
  project: boolean;
  dialogue: boolean;
}

export interface OrcaWorkerProjectInfo {
  directory: string;
  baseRepo: string | null;
  exists: boolean;
}

export interface OrcaWorkerProjectContext {
  recordedDirectory: string;
  inherited: OrcaWorkerProjectInfo;
  dialogue: boolean;
  projects: Array<{ path: string; name: string; missing: boolean }>;
}

export interface OrcaCollabPolicyResult {
  enabled: boolean;
  unsupported: boolean;
}

export interface OrcaTeamMutationResult {
  ok: boolean;
  workerId?: string;
  workerSessionId?: string;
  softLimitExceeded?: boolean;
  dispatched?: boolean;
  dispatchError?: string | null;
}

export interface UnifiedThread {
  id: string;
  sessionId: string;
  executorId: string;
  executorName: string;
  executorOnline: boolean;
  title: string;
  preview: string | null;
  workingDir: string | null;
  projectDir: string | null;
  projectName: string | null;
  projectIcon?: string | null;
  companionId?: string | null;
  companionRole?: string | null;
  isBuddyThread?: boolean;
  createdBySession?: ThreadCreatedBySession | null;
  agentKind: string | null;
  model: string | null;
  providerId?: string | null;
  modelGroupRouteName?: string | null;
  agentDeviceId?: string | null;
  effort?: string | null;
  fastMode?: ModelSpeed;
  permissionMode?: string | null;
  planModeEnabled?: boolean;
  remoteHostId?: string | null;
  source?: string | null;
  pluginSession?: PluginSessionSource;
  pluginPageActivityPhase?: PluginPageActivityPhase;
  workspaceKind?: string | null;
  orcaRole?: string | null;
  orcaLeadSessionId?: string | null;
  orcaRemoteLead?: OrcaRemoteLeadInfo | null;
  taskMove?: ThreadTaskMove | null;
  /** Derived sidebar projection: count of active workers bound to this Lead. */
  orcaWorkerCount?: number;
  /** Derived sidebar projection: this Lead's active Workers in creation order, shown as its child rows. */
  orcaWorkers?: UnifiedThread[];
  orcaLeadOwn?: {
    running: boolean;
  };
  /** Derived sidebar projection on a Worker row: what the open Lead's roster reports about it. */
  orcaWorkerState?: 'done' | 'error' | 'unreachable' | null;
  orcaWorkerIdentity?: OrcaWorkerIdentity;
  sideChatPromoted?: boolean;
  sideChatCreatedAt?: number;
  isAutomationThread?: boolean;
  hasActiveBoundSchedule?: boolean;
  status: 'active' | 'archived';
  archivedAt?: string | null;
  pinned: boolean;
  pinnedAt?: string | null;
  snoozedUntil?: string | null;
  snoozedAt?: string | null;
  userSendAt?: string | null;
  inboxHandledAt?: string | null;
  imInboxBound?: boolean;
  interruptedTurnStartedAt?: number | null;
  autoContinuePending?: boolean;
  tags?: TaskTag[];
  running: boolean;
  needsYou: boolean;
  hasError?: boolean;
  unreadAttention?: boolean;
  activityCompletionToken?: string | null;
  messageCount?: number;
  waitingOn: ThreadWaitingOn;
  pendingInteractionCount: number;
  createdAt: number;
  updatedAt: number;
  runningActivityAt?: number;
  autoRunStartedAtMs?: number;
}

export type WorktreeRemovalPreflight =
  | 'clean'
  | 'dirty'
  | 'dirty-discardable'
  | 'git-operation'
  | 'git-operation-discardable'
  | 'unmerged'
  | 'unmerged-discardable'
  | 'timed-out'
  | 'unknown';

export interface ThreadMetaPatch {
  status?: 'active' | 'archived' | 'deleted';
  title?: string;
  pinnedAt?: string | null;
  snoozedUntil?: string | null;
  discardWorktreeChanges?: true;
  deleteTarget?: SessionDeleteTarget;
}

export interface MovedThreadProjectResult {
  workingDir: string | null;
  projectDir: string | null;
  projectName: string | null;
  projectIcon?: string | null;
  workspaceKind: string | null;
}

export interface ForkThreadResult {
  threadId: string;
  executorId: string;
  sessionId: string;
  title?: string;
  outcome?: 'native' | 'history-handoff';
}

export interface DeleteMessageResult {
  sessionId: string;
  clientId: string;
  deletedClientIds: string[];
}

export interface RunnerProjectOption {
  path: string;
  name: string;
}

/** What one device knows about its projects: the directories it lists and their settings. */
export interface RunnerProjectCatalog {
  deviceId: string;
  /** Directories the device lists as projects, most recently used first. */
  directories: Array<{ path: string; lastUsedAt: number | null; exists: boolean }>;
  /** Names, icons and mutes by the device's own project key; null from a device without them. */
  settings: import('@cindy/maker-shared/project-alias-sync').HostProjectAliasesSnapshot | null;
}

/** One folder on a device, as shown while choosing where a project lives. */
export interface RunnerDirectoryListing {
  /** Absolute path on the device, with symlinks resolved. */
  path: string;
  parent: string | null;
  entries: Array<{ name: string; path: string }>;
  /** Windows drive roots, to move between them. */
  drives?: Array<{ name: string; path: string; current: boolean }>;
  /** The device is still finding its drives; asking again shortly returns them. */
  drivesPending?: boolean;
}

export interface SaveRunnerProjectInput {
  /** Directory on the device. */
  dir: string;
  /** Lists `dir` as a project; it must already exist there. */
  create?: boolean;
  /** Empty restores the name derived from the directory. */
  name?: string;
  muted?: boolean;
}

export interface RunnerSyncError {
  executorId: string;
  executorName: string;
  error: string;
  errorCode?: string;
  retryAt?: number;
}

export interface SyncProvenance {
  tabRole: 'leader' | 'standby';
  leaderBuildVersion?: string;
}

export interface ThreadsResponse {
  threads: UnifiedThread[];
  buddies?: BuddyProfile[];
  counts: {
    total: number;
    running: number;
    needsYou: number;
  };
  runners: RunnerDevice[];
  errors: RunnerSyncError[];
  /** Currently unhealthy online runners (fresh failures + runners cooling down in backoff). */
  unhealthyRunners?: RunnerSyncError[];
  /** True when the response reflects authoritative live runner data (not an all-failed sync). */
  authoritative?: boolean;
  /** True when at least one device directory endpoint succeeded for this snapshot. */
  directoryConfirmed?: boolean;
  /** True only when all applicable device directory sources succeeded for this snapshot. */
  directoryComplete?: boolean;
  /** True when at least one online runner's sync was interrupted mid-flight by OS sleep/freeze. */
  interruptedBySuspend?: boolean;
  /** True when an interrupted directory read had no confirmed snapshot to preserve. */
  runnersUnresolved?: boolean;
  cancelled?: boolean;
  cancelledByScopeReset?: boolean;
  /** Online runner IDs whose read-only sync was interrupted mid-flight by OS sleep/freeze. */
  interruptedRunnerIds?: string[];
  /** Provenance of the tab/leader attempt that executed this sync. */
  syncProvenance?: SyncProvenance;
}

export interface RawMessage {
  id?: string;
  clientId?: string;
  sessionId?: string;
  rowid?: number;
  toolUseId?: string | null;
  role: string;
  content: unknown;
  createdAt?: string | number;
  agentMeta?: Record<string, unknown> | null;
  agentKind?: string | null;
}

export interface InteractionQuestionOption {
  label: string;
  description?: string;
  preview?: string;
  recommended?: boolean;
}

export interface InteractionQuestion {
  id?: string;
  question?: string;
  header?: string;
  options?: InteractionQuestionOption[];
  multiSelect?: boolean;
}

export type GhostGrantLane =
  | 'attachments'
  | 'handoff'
  | 'dir'
  | 'save_dir'
  | 'reveal_path'
  | 'fs_write'
  | 'workspace'
  | 'forge_source'
  | 'outside_workdir';

export interface GhostGrantFileItem {
  name: string;
  absPath: string;
  size: number;
  mimeType?: string;
  previewDataUrl?: string;
  isDirectory?: boolean;
  fileCount?: number;
}

export interface InteractionIssueDraft {
  title?: string;
  body?: string;
  type?: 'bug' | 'feature' | string;
}

export interface InteractionIssueEnv {
  appVersion?: string;
  platform?: string;
  arch?: string;
  osVersion?: string;
  harness?: string;
  modelId?: string;
  region?: string;
}

export interface InteractionIssueIdentity {
  kind?: 'github-user' | 'platform' | string;
  login?: string;
}

export interface InteractionRequest {
  requestId: string;
  kind:
    | 'permission'
    | 'plan_review'
    | 'ask_user_question'
    | 'ghost_grant_confirm'
    | 'issue_confirm'
    | 'plugin_setup'
    | 'rename_sessions_confirm'
    | 'input_handoff'
    | 'mcp_setup'
    | string;
  displayName?: string;
  toolName?: string;
  title?: string;
  description?: string;
  reason?: string;
  autoReviewReason?: string;
  input?: unknown;
  suggestions?: unknown[];
  permissionSuggestions?: unknown[];
  metadata?: Record<string, unknown>;
  plan?: string;
  planFilePath?: string;
  questions?: InteractionQuestion[];
  delivery?: 'async' | string;
  withdrawalReason?: string;
  persistId?: string;
  remoteConfirmSupported?: boolean;
  ghostId?: string;
  ghostName?: string;
  lane?: GhostGrantLane | string;
  items?: GhostGrantFileItem[];
  sourceTool?: string;
  operation?: 'read' | 'write' | string;
  draft?: InteractionIssueDraft;
  env?: InteractionIssueEnv;
  submissionIdentity?: InteractionIssueIdentity;
  githubUserIdentity?: InteractionIssueIdentity;
  suggestedPublicName?: string;
  revision?: number;
  terminal?: boolean;
  remoteOauth?: boolean;
  remoteSecret?: boolean;
  remoteConnection?: boolean;
  ghost?: { id?: string; name?: string; iconDataUrl?: string };
  intro?: string;
  steps?: unknown[];
  phase?: string;
  purpose?: string;
  note?: string;
  holder?: { local?: true; deviceId?: string; name?: string; platform?: 'mobile' | 'desktop' };
  requester?: string;
  command?: string;
  source?: { app?: string; window?: string; origin?: string; warning?: string };
  stepNumber?: number;
  controls?: unknown[];
  finishingUntil?: number;
  failure?: string;
  agentControlled?: boolean;
  agentPicture?: boolean;
  accountVerification?: boolean;
  remoteInput?: boolean;
  picture?: boolean;
  liveView?: boolean;
  directSignIn?: boolean;
  preferRemoteForm?: boolean;
  deviceCode?: { code?: string; url?: string; origin?: string };
  qr?: 'scan' | 'scanned' | string;
}

export interface PendingInteractionEntry {
  request?: InteractionRequest;
  requestId?: string;
  persistId?: string;
  kind?: string;
}

export interface QueuedInputItem {
  clientId: string;
  text: string;
  filesCount?: number;
  files?: NaraSerializedAttachment[];
  slashCommandRanges?: Array<{ start: number; end: number }>;
  synthetic?: boolean;
  nonEditable?: boolean;
  nonSteerable?: boolean;
  held?: boolean;
  sharedAuthor?: SharedAuthor;
  sender?: MessageSender;
  reportFailed?: boolean;
  automation?: { name?: string };
}

export interface UnsentQueuedInput {
  generation: string;
  item: QueuedInputItem;
  persistedContent?: string;
  receivedAt?: number;
}

export type ThreadInputRecoveryKind = 'active-turn' | 'queue-head';

export interface ThreadInputProjection {
  pendingQueue: QueuedInputItem[];
  unsentInputs?: UnsentQueuedInput[];
  hasHiddenQueuedInput?: boolean;
  queuePaused: boolean;
  turnInProgress?: boolean;
  steerUnsupported?: boolean;
  steeringQueueClientIds?: string[];
  queueEditLocks?: string[];
  queueInteractionLocks?: string[];
  queueHoldPerMessage?: boolean;
  error: string | null;
  errorReason?: string | null;
  errorRetryText: string | null;
  errorPersistId?: string | null;
  errorInstanceId?: string | null;
  tailRecovery?: AgentInputTailRecovery | null;
  queueSnapshot?: { host: string; sequence: number; dispatchClientId?: string } | null;
  autoResumeRecovery?: ModelRetryProgress;
  autoResumePending?: AutoResumeCardInfo;
  usageLimitWait?: UsageLimitWait;
  networkRecoveryWait?: NetworkRecoveryWait;
  recoveryClientId?: string;
  recoveryKind?: ThreadInputRecoveryKind;
}

export interface ThreadMessagesResponse {
  threadId: string;
  executorId: string;
  sessionId: string;
  session: Record<string, unknown> | null;
  sessionKnown?: boolean;
  messages: unknown;
  pendingInteractions: PendingInteractionEntry[];
  /** False when `maker:get-pending-interactions` failed during hydration so callers keep pending rows hidden. */
  pendingInteractionsKnown?: boolean;
  inTurn: boolean;
  /** True when older persisted messages exist before the oldest message in `messages`. */
  hasMoreOlder?: boolean;
}

export interface OlderThreadMessagesResponse {
  threadId: string;
  messages: RawMessage[];
  hasMoreOlder: boolean;
  source: 'cache' | 'remote';
}

export interface NaraPluginEngineModel {
  id: string;
  displayName: string;
  description?: string;
  efforts: string[];
  defaultEffort?: string;
}

export interface NaraPluginEngine {
  key: string;
  ghostId?: string;
  providerId: string;
  name: string;
  harnessBrand?: 'antigravity';
  description?: string;
  iconDataUrl?: string;
  availability: { state: 'available' | 'unavailable' | 'unknown'; message?: string };
  remoteUse?: { supported: boolean; enabled: boolean; shareSupported?: boolean };
  agentDeviceId?: string;
  agentDeviceName?: string;
  hidden?: true;
  defaultModelAllowed?: false;
  hostModelRouting?: {
    protocols: Array<'openai-responses' | 'openai-chat' | 'anthropic-messages'>;
    providers?: string[];
  };
  hostModelRoutingDeclared?: true;
  standaloneProvider?: true;
  hasAccounts?: true;
  models: NaraPluginEngineModel[];
  permissionModes: Array<{ id: string; displayName: string }>;
  defaultPermissionMode: string;
}

export interface NaraProviderShareFavoriteSource {
  shareId: string;
  memberId: string;
  providerId: string;
  owner: { region: 'cn' | 'global' };
}

export interface NaraRemoteRunnerCatalog {
  deviceId: string;
  deviceName: string;
  /** True when this catalog represents an accepted provider share (`share:<shareId>`). */
  isShare?: boolean;
  /** True when an active share's host computer is temporarily offline (visible, non-selectable). */
  offline?: boolean;
  /** Display label of the shared provider (used for offline share placeholders). */
  providerLabel?: string;
  /** Conservative epoch ms when this remote catalog was last confirmed live (used for bounded trust reuse). */
  fetchedAt?: number;
  /** Per-domain confirmation timestamp for `providers` so plugin reads never renew stale providers. */
  providersFetchedAt?: number;
  /** Per-domain confirmation timestamp for `pluginEngines` so provider reads never renew stale plugins. */
  pluginsFetchedAt?: number;
  /** Favorite identity wire metadata for accepted provider shares. */
  favoriteSource?: NaraProviderShareFavoriteSource;
  providers: unknown[];
  providerOrder?: string[];
  modelVisibilityOverrides?: Record<string, boolean>;
  pluginEngines: NaraPluginEngine[];
}

export interface RunnerRemoteCatalogsResult {
  remoteCatalogs: NaraRemoteRunnerCatalog[];
}

export interface NaraModelFavorite {
  uid: string;
  providerId: string;
  modelId: string;
  agent: 'cc' | 'codex' | 'pi';
  effort?: string;
  fast?: true | 'ultrafast';
}

export type ModelSpeed = false | true | 'ultrafast';

export interface ThreadModelSwitchIntent {
  targetAgentKind: 'claude-code' | 'codex' | 'pi' | 'acp';
  model: string;
  providerId: string | null;
  effort?: string;
  fastMode?: ModelSpeed;
  agentDeviceId?: string | null;
  preparation?: 'preparing' | 'failed';
  preparationError?: string;
}

export interface SwitchThreadModelPayload {
  targetAgentKind: 'claude-code' | 'codex' | 'pi' | 'acp';
  model: string;
  providerId?: string | null;
  agentDeviceId?: string | null;
  effort?: string | null;
  fastMode?: ModelSpeed;
}

export interface AuthoritativeThreadModelRoute {
  model: string | null;
  providerId?: string | null;
  agentDeviceId?: string | null;
  agentKind?: string | null;
}

export interface AuthoritativeThreadModelState {
  agentKind?: string | null;
  model?: string | null;
  providerId?: string | null;
  agentDeviceId?: string | null;
  effort?: string | null;
  fastMode?: ModelSpeed;
}

export interface SwitchThreadModelResult {
  deferred: boolean;
  superseded?: boolean;
  hostPatchedDuringSwitch?: boolean;
  authoritativeRoute?: AuthoritativeThreadModelRoute;
  authoritativeState?: AuthoritativeThreadModelState;
  intentReconciled?: boolean;
  kind: 'noop' | 'set-model' | 'set-effort' | 'set-fast-mode' | 'switch-agent';
  intent: ThreadModelSwitchIntent | null;
}

export interface CreateThreadPayload {
  executorId: string;
  uiLanguage?: string | null;
  /** Optional client pre-generated session ID for optimistic navigation (idempotent on Desktop). */
  sessionId?: string;
  workingDir?: string;
  agentKind?: string;
  model?: string;
  providerId?: string | null;
  agentDeviceId?: string | null;
  effort?: string;
  fastMode?: ModelSpeed;
  permissionMode?: string;
  planMode?: boolean;
  worktree?: import('./worktreeLaunch').WorktreeLaunchRequest;
  prompt?: string;
  attachments?: readonly import('./attachments').NaraSerializedAttachment[];
  slashCommandRanges?: readonly { start: number; end: number }[];
  clientId?: string;
}

export interface CreateThreadResult {
  threadId: string | null;
  executorId: string;
  sessionId: string;
  workspace?: import('./worktreeLaunch').ThreadWorkspaceKind;
}

export interface NaraCapabilityModel {
  id: string;
  label: string;
  description?: string;
  efforts: string[];
  defaultEffort?: string | null;
  supportsFastMode?: boolean;
  supportsUltrafastMode?: boolean;
}

export interface NaraAgentCapabilitySnapshot {
  hasFastMode?: boolean;
  manualCompact?: boolean;
  planMode?: boolean;
  rewind?: boolean;
  availableModels?: NaraCapabilityModel[];
  permissionModes?: string[];
}

export interface NaraNewMakerDraftSnapshot {
  [key: string]: unknown;
}

export interface NaraProjectOrderSnapshot {
  projectOrder?: string;
  manualProjectOrder?: string[];
}

export interface RunnerProjectAliasesSnapshot {
  platform: string;
  aliases: Array<[string, string]>;
  icons?: Array<[string, string]>;
}

export interface RunnerMetaResponse {
  deviceId?: string;
  workdirs: unknown[];
  projectAliases?: RunnerProjectAliasesSnapshot;
  agents: unknown[];
  agentsLoadError?: string | null;
  providers: unknown[];
  providersLoadError?: string | null;
  providerOrder?: string[];
  modelVisibilityOverrides?: Record<string, boolean>;
  favorites?: NaraModelFavorite[];
  favoritesLoaded?: boolean;
  favoritesSourceDeviceId?: string;
  pluginEngines?: NaraPluginEngine[];
  remoteCatalogs?: NaraRemoteRunnerCatalog[];
  newMakerDraft?: NaraNewMakerDraftSnapshot;
  projectOrder?: NaraProjectOrderSnapshot;
  agentFastModeCaps?: Partial<Record<'claude-code' | 'codex' | 'pi', boolean>>;
  agentCapabilities?: Partial<Record<'claude-code' | 'codex' | 'pi', NaraAgentCapabilitySnapshot>>;
}

export interface RemotePushEvent {
  deviceId: string;
  channel: string;
  payload: Record<string, unknown>;
  orcaWorkerActivityHost?: true;
}

export type ScheduleStatus = 'active' | 'paused' | 'expired';

export type ScheduleRunStatus =
  | 'running'
  | 'success'
  | 'failed'
  | 'aborted'
  | 'interrupted'
  | 'skipped';

export interface ScheduleRecentRun {
  id: string;
  status: ScheduleRunStatus;
  firedAt: number;
  finishedAt?: number | null;
  sessionId?: string | null;
  threadId?: string | null;
  readAt?: number | null;
  failureRecovered?: boolean;
  preRunTransientQuiet?: boolean;
}

export interface ScheduleRunHookMeta {
  decision?: string;
  checkSucceeded?: boolean;
  automationHost?: { hostOnly?: boolean };
}

export interface ScheduleRunEntry {
  id: string;
  scheduleId: string;
  executorId: string;
  sessionId: string | null;
  threadId: string | null;
  firedAt: number;
  finishedAt: number | null;
  status: ScheduleRunStatus;
  errorMsg: string | null;
  resultText: string | null;
  triggerSource: 'webhook' | 'pr-status' | 'pr-check' | null;
  readAt: number | null;
  failureRecovered?: boolean;
  totalTokens?: number | null;
  costMoney?: UsageCostMoney;
  failureKind?: ScheduleFailureKind;
  preRunBlocked?: true;
  preRunTransientQuiet?: true;
  precheckContext?: PrecheckContext;
  preRunHookMeta?: ScheduleRunHookMeta;
  costAttribution?: 'unavailable';
  missingPlugin?: ScheduleMissingPlugin;
  prCheckDiagnosis?: PrCheckDiagnosis;
}

export interface ScheduleFailureCursor {
  runId: string;
  firedAt: number;
}

export interface ScheduleActiveFailures {
  execution?: ScheduleFailureCursor;
  precheck?: ScheduleFailureCursor;
}

export interface UnifiedSchedule {
  /** Composite key `${executorId}::${scheduleId}` */
  id: string;
  scheduleId: string;
  executorId: string;
  executorName: string;
  executorOnline: boolean;
  name: string;
  prompt: string;
  status: ScheduleStatus;
  source: 'user' | 'project' | 'bot' | null;
  projectConfigId: string | null;
  summaryOnly?: boolean;
  cronExpr: string;
  timezone: string;
  recurring: boolean;
  manual: boolean;
  intervalMs: number | null;
  targetSessionId: string | null;
  targetThreadId: string | null;
  persistentSession: boolean;
  workingDir: string | null;
  projectName: string | null;
  agentKind: string | null;
  model: string | null;
  executionMode: 'agent' | 'script';
  silentWhenIdle: boolean;
  hasWebhook: boolean;
  hasPreRunHook: boolean;
  nextFireAt: number | null;
  lastFiredAt: number | null;
  lastFinishedAt: number | null;
  expireAt: number | null;
  createdAt: number;
  updatedAt: number;
  running: boolean;
  unreadCount: number;
  unreadFailedCount: number;
  pendingReadCount?: number;
  hasActiveFailure?: boolean;
  activeFailures?: ScheduleActiveFailures | null;
  pendingFailureReconcile?: true;
  latestRunStatus: ScheduleRunStatus | null;
  latestRunAt: number | null;
  latestRunSessionId: string | null;
  latestRunThreadId: string | null;
  linkedThreadIds?: string[];
  recentRuns: ScheduleRecentRun[];
}

export interface SchedulesResponse {
  schedules: UnifiedSchedule[];
  errors: RunnerSyncError[];
  /** True only when all applicable device directory sources succeeded for this snapshot. */
  directoryComplete?: boolean;
  /** True when the directory read was interrupted mid-flight by OS sleep/freeze before polling runners. */
  interruptedBySuspend?: boolean;
  noDeviceRead?: boolean;
}

export interface RunScheduleNowResult {
  uncertainTimeout?: boolean;
}

export interface MessageAutomationOriginInfo {
  kind: 'scheduler';
  scheduleId?: string;
  scheduleName?: string;
  runId?: string;
}
