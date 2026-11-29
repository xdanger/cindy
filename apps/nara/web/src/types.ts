export interface AuthUser {
  id: string;
  displayName: string;
  email: string | null;
  kind: 'personal' | 'org';
  orgId: string | null;
  orgName: string | null;
  role: string;
}

export interface AuthState {
  authenticated: boolean;
  region: 'cn' | 'global';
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
  rttMs: number | null;
  linked: boolean;
  isSelf: boolean;
}

export type ThreadWaitingOn = 'none' | 'user' | 'schedule';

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
  name: string;
  description: string | null;
  avatar: string | null;
  avatarColor: string | null;
  status: string;
  canonicalSessionId: string | null;
  canonicalThreadId: string | null;
  sessionIds: string[];
  /** Composite thread IDs (`${executorId}::${sessionId}`) belonging to this Buddy across runners */
  memberThreadIds?: string[];
  lastActivityAt: number;
  running: boolean;
  needsYou: boolean;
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
  companionId?: string | null;
  isBuddyThread?: boolean;
  agentKind: string | null;
  model: string | null;
  status: 'active' | 'archived';
  pinned: boolean;
  running: boolean;
  needsYou: boolean;
  waitingOn: ThreadWaitingOn;
  pendingInteractionCount: number;
  createdAt: number;
  updatedAt: number;
}

export interface RunnerSyncError {
  executorId: string;
  executorName: string;
  error: string;
  retryAt?: number;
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
}

export interface RawMessage {
  id?: string;
  clientId?: string;
  rowid?: number;
  toolUseId?: string | null;
  role: string;
  content: unknown;
  createdAt?: string | number;
}

export interface InteractionQuestionOption {
  label: string;
  description?: string;
}

export interface InteractionQuestion {
  id?: string;
  question?: string;
  header?: string;
  options?: InteractionQuestionOption[];
}

export interface InteractionRequest {
  requestId: string;
  kind: 'permission' | 'plan_review' | 'ask_user_question' | string;
  displayName?: string;
  toolName?: string;
  description?: string;
  input?: unknown;
  plan?: string;
  questions?: InteractionQuestion[];
}

export interface PendingInteractionEntry {
  request?: InteractionRequest;
  requestId?: string;
  kind?: string;
}

export interface ThreadMessagesResponse {
  threadId: string;
  executorId: string;
  sessionId: string;
  session: Record<string, unknown> | null;
  messages: unknown;
  pendingInteractions: PendingInteractionEntry[];
  inTurn: boolean;
}

export interface RunnerMetaResponse {
  workdirs: unknown[];
  agents: unknown[];
  agentsLoadError?: string | null;
  providers: unknown[];
}

export interface RemotePushEvent {
  deviceId: string;
  channel: string;
  payload: Record<string, unknown>;
}
