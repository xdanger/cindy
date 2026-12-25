import type { ListReadState } from '../listReadState';
import type { Dispatch, MutableRefObject, SetStateAction } from 'react';
import type { SharedTaskHostState } from '@cindy/device-link';
import type { ArchiveBoundSchedule } from '../archiveBoundSchedules';
import type { RecentPresenceSnapshot } from '../components/AccountAvatarButton';
import type { PresenceCheck } from '../executorPresence';
import type { RunningTaskMoveNotice, TaskMoveMembers } from '../runningTaskMove';
import type { SyncDiagnosticsState } from '../syncDiagnostics';
import type {
  AuthState,
  BuddyProfile,
  ControllerStatus,
  LogEntry,
  RunnerDevice,
  UnifiedSchedule,
  UnifiedThread,
  WorktreeRemovalPreflight,
} from '../types';

export type NavSection =
  | 'buddy'
  | 'threads'
  | 'automations'
  | 'projects'
  | 'status'
  | 'settings'
  | 'usage';

export type ThreadModalState =
  | { kind: 'delete'; threadId: string; preflight: WorktreeRemovalPreflight }
  | {
      kind: 'archive';
      threadId: string;
      preflight: WorktreeRemovalPreflight;
      schedules: ArchiveBoundSchedule[];
      thread: UnifiedThread;
    }
  | { kind: 'custom-snooze'; threadId: string }
  | { kind: 'tags'; threadId: string }
  | {
      kind: 'share';
      threadId: string;
      initialState: SharedTaskHostState | null;
      initialConfirm?: 'close';
    }
  | {
      kind: 'fork';
      threadId: string;
      messageClientId?: string;
      draftText?: string;
    }
  | {
      kind: 'delete-message';
      threadId: string;
      messageClientId: string;
    };

export interface ThreadContextMenuState {
  threadId: string;
  position: { x: number; y: number };
  isMainBuddyThread?: boolean;
  buddyId?: string;
}

export interface ToastNoticeState {
  id: number;
  message: string;
  kind: 'info' | 'error';
  action?: ToastAction;
}

export interface ToastAction {
  label: string;
  run: () => void;
}

export interface RunningMovePromptState {
  threadId: string;
  workingDir: string | null;
  name: string | null;
  members: TaskMoveMembers;
}

export interface TaskMoveNoticeEntry {
  threadId: string;
  title: string | null;
  name: string | null;
  notice: RunningTaskMoveNotice;
}

export interface DisplayShortcuts {
  commandPalette: string;
  toggleSidebar: string;
  toggleRightSidebar: string;
  searchThreads: string;
  newThread: string;
  goThreads: string;
  goAutomations: string;
  goProjects: string;
  goStatus: string;
  openPreferences: string;
  openShortcuts: string;
  closeTab: string;
  cycleTheme: string;
  sendMessage: string;
}

export interface AppSharedState {
  authRef: MutableRefObject<AuthState | null>;
  setAuth: Dispatch<SetStateAction<AuthState | null>>;
  authScopeKeyRef: MutableRefObject<string>;
  authSessionGenRef: MutableRefObject<number>;
  controllerStatusRef: MutableRefObject<string | null>;
  setController: Dispatch<SetStateAction<ControllerStatus | null>>;
  setRejoinDeviceError: Dispatch<SetStateAction<string | null>>;
  lastControllerIssueSigRef: MutableRefObject<string | null>;
  setLogs: Dispatch<SetStateAction<LogEntry[]>>;
  appendLog: (entry: LogEntry) => void;
  statusModeRef: MutableRefObject<'active' | 'archived'>;
  setStatusMode: Dispatch<SetStateAction<'active' | 'archived'>>;
  limitPerRunnerRef: MutableRefObject<number>;
  setLimitPerRunner: Dispatch<SetStateAction<number>>;
  setLoadingStatusSwitch: Dispatch<SetStateAction<boolean>>;
  threadsRef: MutableRefObject<UnifiedThread[]>;
  setThreads: Dispatch<SetStateAction<UnifiedThread[]>>;
  buddiesRef: MutableRefObject<BuddyProfile[]>;
  setBuddies: Dispatch<SetStateAction<BuddyProfile[]>>;
  activeBuddyIdRef: MutableRefObject<string | null>;
  setActiveBuddyId: Dispatch<SetStateAction<string | null>>;
  runnersRef: MutableRefObject<RunnerDevice[]>;
  setRunners: Dispatch<SetStateAction<RunnerDevice[]>>;
  runnersFreshRef: MutableRefObject<boolean>;
  setRunnersDirectoryComplete: Dispatch<SetStateAction<boolean>>;
  setRunnersFreshTracked: (next: boolean, directoryComplete?: boolean) => void;
  setLiveOnlineDeviceIds: Dispatch<SetStateAction<Set<string>>>;
  setPresenceCheck: Dispatch<SetStateAction<PresenceCheck>>;
  onlineEpochRef: MutableRefObject<number>;
  presenceEpochRef: MutableRefObject<number>;
  directoryEvidenceEpochRef: MutableRefObject<number>;
  recentPresenceByDeviceRef: MutableRefObject<Map<string, RecentPresenceSnapshot>>;
  setSchedules: Dispatch<SetStateAction<UnifiedSchedule[]>>;
  setSchedulesLoading: Dispatch<SetStateAction<boolean>>;
  setSchedulesSyncedOnce: Dispatch<SetStateAction<boolean>>;
  setScheduleListState: Dispatch<SetStateAction<ListReadState>>;
  setDeviceListState: Dispatch<SetStateAction<ListReadState>>;
  setFailedScheduleRunnerIds: Dispatch<SetStateAction<Set<string>>>;
  setSyncDiag: Dispatch<SetStateAction<SyncDiagnosticsState>>;
  diagSeqRef: MutableRefObject<number>;
  tabLeadershipRef: MutableRefObject<'leader' | 'standby'>;
  setTabLeadership: Dispatch<SetStateAction<'leader' | 'standby'>>;
  deepLinkThreadRef: MutableRefObject<UnifiedThread | null>;
  setDeepLinkThread: Dispatch<SetStateAction<UnifiedThread | null>>;
  setDeepLinkUnavailableId: Dispatch<SetStateAction<string | null>>;
  deepLinkInFlightRef: MutableRefObject<Set<string>>;
  deepLinkCacheCheckedRef: MutableRefObject<Set<string>>;
  deepLinkFailedKeyRef: MutableRefObject<Map<string, string>>;
  activeThreadRef: MutableRefObject<UnifiedThread | null>;
  orcaWorkerViewRef: MutableRefObject<{ leadThreadId: string; workerThreadId: string | null } | null>;
  orcaRosterWorkerThreadIdsRef: MutableRefObject<ReadonlySet<string>>;
  leadPaneHiddenByCollabRef: MutableRefObject<boolean>;
  setAccountOpen: Dispatch<SetStateAction<boolean>>;
  setCommandPaletteOpen: Dispatch<SetStateAction<boolean>>;
  setSearchOpen: Dispatch<SetStateAction<boolean>>;
  setSearchQuery: Dispatch<SetStateAction<string>>;
}
