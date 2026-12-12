import { api } from '../api';
import { isRichAnswerLoaded, preloadRichAnswer } from '../components/AssistantBody';
import {
  isFilePreviewModalLoaded,
  isFileTabPreviewLoaded,
  isRemoteDesktopPaneLoaded,
  preloadFilePreviewModal,
  preloadFileTabPreview,
  preloadRemoteDesktopPane,
} from '../components/ThreadView';
import { useDismissableLayer } from '../components/useDismissableLayer';
import { useI18n } from '../i18n';
import { lazyView } from '../lazyView';
import { parseMessageTimestamp } from '../messageOrder';
import {
  collapseWorktreeDir,
  resolveWorkdirDisplayName,
  toProjectAliasMap,
} from '../net/projectNaming';
import { parseOrcaRemoteLead } from '../orca';
import { parsePluginSessionSource } from '@cindy/maker-shared/mcp-apps';
import { sideChatCreatedAtOf } from '../sideChatHistory';
import { parseThreadTaskMove } from '../taskMoveRecord';
import { parseThreadKey } from '../threadKey';
import type { BuddyProfile, RunnerDevice, UnifiedThread } from '../types';

export function AppLoadingShell() {
  const { t } = useI18n();
  return (
    <div className="nara-login-shell">
      <div className="nara-empty-muted">{t('app.loading')}</div>
    </div>
  );
}

export function OverlayLoadingScrim({ onClose }: { onClose: () => void }) {
  useDismissableLayer({
    escapeCapture: false,
    stopEscapePropagation: false,
    onEscapeKeyDown: onClose,
  });
  return (
    <div
      className="nara-modal-backdrop nara-overlay-panel-backdrop"
      role="presentation"
      onClick={onClose}
    />
  );
}

export const LoginView = lazyView(
  () => import('../components/LoginView'),
  (mod) => mod.LoginView,
  { fallback: <AppLoadingShell /> },
);
export const NewThreadModal = lazyView(
  () => import('../components/NewThreadModal'),
  (mod) => mod.NewThreadModal,
);
export const SettingsView = lazyView(
  () => import('../components/SettingsView'),
  (mod) => mod.SettingsView,
  { fallback: (props) => <OverlayLoadingScrim onClose={props.onClose} /> },
);
export const BuddySettingsModal = lazyView(
  () => import('../components/BuddySettingsModal'),
  (mod) => mod.BuddySettingsModal,
  { fallback: (props) => <OverlayLoadingScrim onClose={props.onClose} /> },
);
export const UsageSettings = lazyView(
  () => import('../components/UsageSettings'),
  (mod) => mod.UsageSettings,
);
export const StatusView = lazyView(
  () => import('../components/StatusView'),
  (mod) => mod.StatusView,
  { fallback: (props) => <OverlayLoadingScrim onClose={props.onClose} /> },
);
export const AutomationsSidebar = lazyView(
  () => import('../components/AutomationsSidebar'),
  (mod) => mod.AutomationsSidebar,
);
export const AutomationDetailView = lazyView(
  () => import('../components/AutomationDetailView'),
  (mod) => mod.AutomationDetailView,
);
export const ProjectsSidebar = lazyView(
  () => import('../components/ProjectsSidebar'),
  (mod) => mod.ProjectsSidebar,
);
export const ProjectsView = lazyView(
  () => import('../components/ProjectsView'),
  (mod) => mod.ProjectsView,
);
export const NewProjectModal = lazyView(
  () => import('../components/NewProjectModal'),
  (mod) => mod.NewProjectModal,
);
export const PluginPageView = lazyView(
  () => import('../components/PluginPageView'),
  (mod) => mod.PluginPageView,
);
const loadOrcaWorkerPane = () => import('../components/OrcaWorkerPane');
export const OrcaWorkerPane = lazyView(loadOrcaWorkerPane, (mod) => mod.OrcaWorkerPane);
export const OrcaEndCollabConfirm = lazyView(loadOrcaWorkerPane, (mod) => mod.OrcaEndCollabConfirm);
export const OrcaWorkerModal = lazyView(
  () => import('../components/OrcaWorkerModal'),
  (mod) => mod.OrcaWorkerModal,
);
const loadThreadActionModals = () => import('../components/ThreadActionModals');
export const DeleteMessageConfirmModal = lazyView(
  loadThreadActionModals,
  (mod) => mod.DeleteMessageConfirmModal,
);
export const ForkSessionConfirmModal = lazyView(
  loadThreadActionModals,
  (mod) => mod.ForkSessionConfirmModal,
);
export const ThreadArchiveConfirmModal = lazyView(
  loadThreadActionModals,
  (mod) => mod.ThreadArchiveConfirmModal,
);
export const ThreadCustomSnoozeModal = lazyView(
  loadThreadActionModals,
  (mod) => mod.ThreadCustomSnoozeModal,
);
export const ThreadDeleteConfirmModal = lazyView(
  loadThreadActionModals,
  (mod) => mod.ThreadDeleteConfirmModal,
);
export const ThreadShareModal = lazyView(loadThreadActionModals, (mod) => mod.ThreadShareModal);
export const RunningTaskMoveModal = lazyView(
  loadThreadActionModals,
  (mod) => mod.RunningTaskMoveModal,
);
export const ThreadTagManagerModal = lazyView(
  loadThreadActionModals,
  (mod) => mod.ThreadTagManagerModal,
);

export const EMPTY_THREADS: UnifiedThread[] = [];
export const MAX_THREADS_PER_RUNNER = 200;

export const LAZY_VIEWS = [
  { preload: preloadRichAnswer, isLoaded: isRichAnswerLoaded },
  { preload: preloadFileTabPreview, isLoaded: isFileTabPreviewLoaded },
  { preload: preloadFilePreviewModal, isLoaded: isFilePreviewModalLoaded },
  { preload: preloadRemoteDesktopPane, isLoaded: isRemoteDesktopPaneLoaded },
  NewThreadModal,
  ThreadShareModal,
  OrcaWorkerPane,
  OrcaWorkerModal,
  SettingsView,
  BuddySettingsModal,
  UsageSettings,
  StatusView,
  AutomationsSidebar,
  AutomationDetailView,
  ProjectsSidebar,
  ProjectsView,
  NewProjectModal,
  PluginPageView,
  LoginView,
];

export function buildBuddyCanonicalStub(buddy: BuddyProfile): UnifiedThread | null {
  if (!buddy.canonicalThreadId || !buddy.canonicalSessionId) return null;
  return {
    id: buddy.canonicalThreadId,
    sessionId: buddy.canonicalSessionId,
    executorId: buddy.executorId,
    executorName: buddy.executorName,
    executorOnline: buddy.executorOnline,
    title: buddy.name,
    preview: buddy.description,
    workingDir: null,
    projectDir: null,
    projectName: buddy.name,
    companionId: buddy.botId,
    isBuddyThread: true,
    agentKind: null,
    model: null,
    status: 'active',
    pinned: false,
    running: buddy.running,
    needsYou: buddy.needsYou,
    waitingOn: buddy.needsYou ? 'user' : 'none',
    pendingInteractionCount: 0,
    createdAt: buddy.lastActivityAt || Date.now(),
    updatedAt: buddy.lastActivityAt || Date.now(),
  };
}

export function synthesizeDeepLinkThread(
  threadId: string,
  session: Record<string, unknown> | null,
  runners: readonly RunnerDevice[],
): UnifiedThread | null {
  if (!session || session.status === 'deleted') return null;
  const parsed = parseThreadKey(threadId);
  if (!parsed) return null;
  const runner = runners.find((r) => r.deviceId === parsed.executorId);
  const title =
    (typeof session?.title === 'string' && session.title.trim()) ||
    (typeof session?.name === 'string' && session.name.trim()) ||
    parsed.sessionId.slice(0, 12);
  const workingDir =
    typeof session?.workingDir === 'string' && session.workingDir.trim()
      ? session.workingDir.trim()
      : null;
  const rawProjectDir =
    (typeof session?.projectDir === 'string' && session.projectDir.trim()) || workingDir;
  const projectDir = collapseWorktreeDir(rawProjectDir);
  const remoteHostId =
    typeof session?.remoteHostId === 'string' && session.remoteHostId.trim()
      ? session.remoteHostId.trim()
      : null;
  const cachedAliases = api.peekCachedRunnerProjectAliases(parsed.executorId);
  const parsedAliases = toProjectAliasMap(cachedAliases, runner?.platform || 'darwin');
  const projectName = projectDir
    ? resolveWorkdirDisplayName(projectDir, {
        aliases: parsedAliases.aliases,
        platform: parsedAliases.platform,
        remoteHostId,
      })
    : null;
  const status = session?.status === 'archived' ? 'archived' : 'active';
  const now = Date.now();
  return {
    id: threadId,
    sessionId: parsed.sessionId,
    executorId: parsed.executorId,
    executorName: runner?.name ?? parsed.executorId.slice(0, 8),
    executorOnline: Boolean(runner?.online && runner?.remoteControlEnabled),
    title,
    preview: null,
    workingDir,
    projectDir,
    projectName,
    remoteHostId,
    agentKind: typeof session?.agentKind === 'string' ? session.agentKind : null,
    model: typeof session?.model === 'string' ? session.model : null,
    providerId:
      typeof session?.providerId === 'string' && session.providerId.trim()
        ? session.providerId.trim()
        : null,
    orcaRole:
      typeof session?.orcaRole === 'string' && session.orcaRole.trim()
        ? session.orcaRole.trim()
        : null,
    orcaLeadSessionId:
      typeof session?.orcaLeadSessionId === 'string' && session.orcaLeadSessionId.trim()
        ? session.orcaLeadSessionId.trim()
        : null,
    orcaRemoteLead: parseOrcaRemoteLead(session?.orcaRemoteLead),
    source: typeof session?.source === 'string' && session.source.trim() ? session.source.trim() : null,
    ...(parsePluginSessionSource(session?.pluginSession)
      ? { pluginSession: parsePluginSessionSource(session?.pluginSession) }
      : {}),
    taskMove: parseThreadTaskMove(session?.taskMove),
    sideChatCreatedAt: sideChatCreatedAtOf(session),
    status,
    pinned: Boolean(session?.pinned),
    running: false,
    needsYou: false,
    waitingOn: 'none',
    pendingInteractionCount: 0,
    createdAt: parseMessageTimestamp(session?.createdAt) ?? now,
    updatedAt: parseMessageTimestamp(session?.updatedAt) ?? now,
  };
}
