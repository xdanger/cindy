import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  ArrowUpRight,
  Check,
  Cloud,
  Link2,
  Monitor,
  Pencil,
  Play,
  Radio,
  RefreshCw,
  ShieldCheck,
  ShieldOff,
  Terminal,
  Trash2,
  UploadCloud,
  Wifi,
  WifiOff,
  X,
  Zap,
} from 'lucide-react';
import { OverlayPanelModal, type OverlayPanelNavItem } from './OverlayPanelModal';
import { Spinner } from './Spinner';
import { formatLocalizedClock, useI18n, type MessageKey } from '../i18n';
import { canReadVitals, useDeviceVitals } from '../deviceVitals';
import { canOpenAgentNetSettings, resolveAgentNetPromptMode } from '../agentNetPrompt';
import { deviceRemovedNoticeKey, isAgentNetDegradedIssue } from '../controllerIssueDiagnostic';
import type { StatusTab } from '../router';
import type { AuthRegion } from '@cindy/auth-client';
import {
  getActiveSyncErrorCount,
  resolveDeviceDirectoryState,
  type DeviceDirectoryState,
  type SyncDiagnosticsState,
} from '../syncDiagnostics';
import type { DiagnosticsReporterStatus } from '../diagnosticsReporter';
import type { ControllerStatus, LogEntry, RunnerDevice } from '../types';
import { DeviceActivity, DeviceUpdateNote, DeviceVitalsMeters } from './DeviceVitals';
import {
  DevicePlatformGlyph,
  LatencyBars,
  RUNNER_STATE_LABEL_KEY,
  formatLastSeenKey,
  parseLastSeenMs,
  platformLabelKey,
  runnerRouteClassName,
  runnerRouteKind,
  runnerRouteLabelKey,
  runnerStateKind,
} from './deviceVisuals';

type LogLevelFilter = 'all' | 'warn' | 'error';

export function groupRunnersByOnline(
  runners: readonly RunnerDevice[],
  pinned?: { deviceId: string; group: 'online' | 'offline' } | null,
): {
  online: RunnerDevice[];
  offline: RunnerDevice[];
} {
  const online: RunnerDevice[] = [];
  const offline: RunnerDevice[] = [];
  for (const runner of runners) {
    const targetGroup =
      pinned && pinned.deviceId === runner.deviceId
        ? pinned.group
        : runner.online
          ? 'online'
          : 'offline';
    if (targetGroup === 'online') online.push(runner);
    else offline.push(runner);
  }
  return { online, offline };
}

function mapRenameErrorKey(error: unknown): string {
  if (error && typeof error === 'object') {
    const err = error as { code?: unknown; status?: unknown };
    if (err.code === 'DEVICE_NAME_TOO_LONG') return 'status.devices.renameErrTooLong';
    if (err.code === 'DEVICE_NAME_INVALID') return 'status.devices.renameErrInvalid';
    if (err.code === 'STANDBY_TAB') return 'status.devices.renameErrStandby';
    if (err.code === 'SESSION_CHANGED') return 'status.devices.renameErrSessionChanged';
    if (err.code === 'RENAME_PARTIAL') return 'status.devices.renameErrPartial';
    if (err.code === 'RENAME_UNCERTAIN') return 'status.devices.renameErrUncertain';
    if (err.code === 'RENAME_IN_PROGRESS') return 'status.devices.renameErrInProgress';
    if (err.code === 'AGENT_NET_UNAVAILABLE') return 'status.devices.renameErrAgentNetUnavailable';
    if (err.code === 'NOT_FOUND' || err.status === 404) return 'status.devices.renameErrNotFound';
    if (err.code === 'UNAUTHORIZED' || err.status === 401) return 'status.devices.renameErrUnauthorized';
  }
  return 'status.devices.renameFailed';
}

function mapDeleteErrorKey(error: unknown): string {
  if (error && typeof error === 'object') {
    const err = error as { code?: unknown; status?: unknown };
    if (err.code === 'DEVICE_ONLINE') return 'status.devices.deleteErrOnline';
    if (err.code === 'DELETE_PARTIAL') return 'status.devices.deleteErrPartial';
    if (err.code === 'AGENT_NET_UNAVAILABLE') return 'status.devices.renameErrAgentNetUnavailable';
    if (err.code === 'STANDBY_TAB') return 'status.devices.deleteErrStandby';
    if (err.code === 'SESSION_CHANGED') return 'status.devices.renameErrSessionChanged';
    if (err.code === 'UNAUTHORIZED' || err.status === 401) return 'status.devices.renameErrUnauthorized';
  }
  return 'status.devices.deleteFailed';
}

const DEVICE_EMPTY_KEYS: Record<DeviceDirectoryState, MessageKey> = {
  loading: 'status.devices.loading',
  failed: 'status.devices.loadFailed',
  loaded: 'status.devices.empty',
};

export function StatusView({
  tab,
  onTabChange,
  runners,
  controller,
  credentialStorageMode,
  logs,
  diag,
  diagnosticsStatus,
  canRename = true,
  legacyTransportConfirmed = false,
  rejoiningDevice = false,
  rejoinDeviceError = null,
  onRenameRunner,
  onOpenAgentNetSettings,
  deleteScope = null,
  onDeleteRunner,
  onRejoinDevice,
  onForceSync,
  onClearSyncDiag,
  onSendDiagnosticsNow,
  onClose,
}: {
  tab: StatusTab;
  onTabChange: (next: StatusTab) => void;
  runners: RunnerDevice[];
  controller: ControllerStatus | null;
  credentialStorageMode: string;
  logs: LogEntry[];
  diag: SyncDiagnosticsState;
  diagnosticsStatus?: DiagnosticsReporterStatus;
  canRename?: boolean;
  legacyTransportConfirmed?: boolean;
  rejoiningDevice?: boolean;
  rejoinDeviceError?: string | null;
  onRenameRunner: (deviceId: string, name: string) => Promise<void>;
  onOpenAgentNetSettings?: (deviceId: string) => Promise<void>;
  /** Account the Devices list belongs to; a delete is bound to the one shown when it was confirmed. */
  deleteScope?: { region: AuthRegion; userId: string } | null;
  onDeleteRunner: (deviceId: string, scope: { region: AuthRegion; userId: string }) => Promise<void>;
  onRejoinDevice?: () => void | Promise<void>;
  onForceSync: () => void;
  onClearSyncDiag: () => void;
  onSendDiagnosticsNow?: () => void | Promise<void>;
  onClose: () => void;
}) {
  const { t, locale } = useI18n();
  const vitals = useDeviceVitals(runners, { active: tab === 'devices', withUpdate: true });
  const formatClock = (ts: number | null) => formatLocalizedClock(ts, locale);
  const [logLevel, setLogLevel] = useState<LogLevelFilter>('all');
  const [pushFilter, setPushFilter] = useState('');
  const [editingDeviceId, setEditingDeviceId] = useState<string | null>(null);
  const [editingGroup, setEditingGroup] = useState<'online' | 'offline' | null>(null);
  const [editingName, setEditingName] = useState('');
  const [openingAgentNetDeviceId, setOpeningAgentNetDeviceId] = useState<string | null>(null);
  const openAgentNetSeqRef = useRef(0);
  const statusMountedRef = useRef(true);
  useEffect(() => {
    statusMountedRef.current = true;
    return () => {
      statusMountedRef.current = false;
    };
  }, []);
  const handleOpenDeviceAgentNetSettings = async (deviceId: string) => {
    if (!onOpenAgentNetSettings || openingAgentNetDeviceId !== null) return;
    const seq = ++openAgentNetSeqRef.current;
    setOpeningAgentNetDeviceId(deviceId);
    try {
      await onOpenAgentNetSettings(deviceId);
    } finally {
      if (statusMountedRef.current && openAgentNetSeqRef.current === seq) {
        setOpeningAgentNetDeviceId(null);
      }
    }
  };
  const [renaming, setRenaming] = useState(false);
  const [renameError, setRenameError] = useState<string | null>(null);
  const [confirmingDelete, setConfirmingDelete] = useState<{
    deviceId: string;
    scope: { region: AuthRegion; userId: string };
  } | null>(null);
  const confirmingDeleteId = confirmingDelete?.deviceId ?? null;
  const deleteScopeKey = deleteScope ? `${deleteScope.region}:${deleteScope.userId}` : '';
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const imeComposingRef = useRef(false);
  const renameButtonRefs = useRef(new Map<string, HTMLButtonElement>());
  const renameButtonRefCallbacks = useRef(
    new Map<string, (el: HTMLButtonElement | null) => void>(),
  );
  const pendingFocusDeviceIdRef = useRef<string | null>(null);
  const regroupFocusDeviceIdRef = useRef<string | null>(null);

  const getRenameButtonRef = (deviceId: string) => {
    let cb = renameButtonRefCallbacks.current.get(deviceId);
    if (!cb) {
      cb = (el: HTMLButtonElement | null) => {
        if (el) {
          renameButtonRefs.current.set(deviceId, el);
        } else {
          const prev = renameButtonRefs.current.get(deviceId);
          if (prev && document.activeElement === prev) {
            regroupFocusDeviceIdRef.current = deviceId;
          }
          renameButtonRefs.current.delete(deviceId);
        }
      };
      renameButtonRefCallbacks.current.set(deviceId, cb);
    }
    return cb;
  };

  useEffect(() => {
    if (!canRename && !renaming && editingDeviceId && !renameError) {
      setEditingDeviceId(null);
      setEditingGroup(null);
      setEditingName('');
      imeComposingRef.current = false;
    }
  }, [canRename, renaming, editingDeviceId, renameError]);

  useEffect(() => {
    if (editingDeviceId !== null) return;
    const focusId = pendingFocusDeviceIdRef.current;
    if (!focusId) return;
    pendingFocusDeviceIdRef.current = null;
    renameButtonRefs.current.get(focusId)?.focus();
  }, [editingDeviceId]);

  const startDelete = (runner: RunnerDevice) => {
    if (deleting || renaming || !deleteScope) return;
    setConfirmingDelete({ deviceId: runner.deviceId, scope: deleteScope });
    setDeleteError(null);
  };

  const cancelDelete = () => {
    if (deleting) return;
    setConfirmingDelete(null);
    setDeleteError(null);
  };

  // A device that comes online (or leaves the list) while its delete is pending can't be deleted.
  const confirmingDeleteRunner = confirmingDeleteId
    ? runners.find((r) => r.deviceId === confirmingDeleteId)
    : undefined;
  const confirmingDeleteEligible = Boolean(
    confirmingDeleteRunner &&
      !confirmingDeleteRunner.online &&
      confirmingDelete &&
      `${confirmingDelete.scope.region}:${confirmingDelete.scope.userId}` === deleteScopeKey,
  );
  useEffect(() => {
    if (confirmingDelete && !confirmingDeleteEligible && !deleting) {
      setConfirmingDelete(null);
      setDeleteError(null);
    }
  }, [confirmingDelete, confirmingDeleteEligible, deleting]);

  const commitDelete = async (runner: RunnerDevice) => {
    if (deleting || runner.online || !confirmingDelete || !confirmingDeleteEligible) return;
    setDeleting(true);
    setDeleteError(null);
    try {
      await onDeleteRunner(runner.deviceId, confirmingDelete.scope);
      setConfirmingDelete(null);
    } catch (error) {
      setDeleteError(t(mapDeleteErrorKey(error) as Parameters<typeof t>[0]));
    } finally {
      setDeleting(false);
    }
  };

  const startRename = (runner: RunnerDevice) => {
    if (renaming || !canRename) return;
    if (!deleting) {
      setConfirmingDelete(null);
      setDeleteError(null);
    }
    imeComposingRef.current = false;
    pendingFocusDeviceIdRef.current = null;
    setEditingDeviceId(runner.deviceId);
    setEditingGroup(runner.online ? 'online' : 'offline');
    setEditingName(runner.name);
    setRenameError(null);
  };

  const cancelRename = (restoreFocusForDeviceId?: string) => {
    if (renaming) return;
    imeComposingRef.current = false;
    if (restoreFocusForDeviceId) {
      pendingFocusDeviceIdRef.current = restoreFocusForDeviceId;
    }
    setEditingDeviceId(null);
    setEditingGroup(null);
    setEditingName('');
    setRenameError(null);
  };

  const commitRename = async (runner: RunnerDevice) => {
    if (renaming || !canRename) return;
    const trimmed = editingName.trim();
    if (!trimmed) return;
    setRenaming(true);
    setRenameError(null);
    try {
      await onRenameRunner(runner.deviceId, trimmed);
      imeComposingRef.current = false;
      pendingFocusDeviceIdRef.current = runner.deviceId;
      setEditingDeviceId(null);
      setEditingGroup(null);
      setEditingName('');
    } catch (error) {
      setRenameError(t(mapRenameErrorKey(error) as Parameters<typeof t>[0]));
    } finally {
      setRenaming(false);
    }
  };

  const { online: onlineRunners, offline: offlineRunners } = useMemo(
    () =>
      groupRunnersByOnline(
        runners,
        editingDeviceId && editingGroup ? { deviceId: editingDeviceId, group: editingGroup } : null,
      ),
    [runners, editingDeviceId, editingGroup],
  );
  const hasOfflineLastSeen = useMemo(
    () => offlineRunners.some((r) => parseLastSeenMs(r.lastSeenAt) > 0),
    [offlineRunners],
  );

  // Restore keyboard focus only when a group move actually unmounted the currently focused rename button.
  useEffect(() => {
    if (editingDeviceId !== null) return;
    const restoreId = regroupFocusDeviceIdRef.current;
    if (!restoreId) return;
    regroupFocusDeviceIdRef.current = null;
    if (document.activeElement === document.body || document.activeElement === null) {
      renameButtonRefs.current.get(restoreId)?.focus();
    }
  }, [onlineRunners, offlineRunners, editingDeviceId]);

  useEffect(() => {
    if (tab !== 'devices' || !hasOfflineLastSeen) return;
    setNowMs(Date.now());
    let timer: ReturnType<typeof setInterval> | null = null;
    const startTimer = () => {
      if (timer || document.hidden) return;
      timer = setInterval(() => {
        if (!document.hidden) setNowMs(Date.now());
      }, 60_000);
    };
    const stopTimer = () => {
      if (!timer) return;
      clearInterval(timer);
      timer = null;
    };
    const onVisibility = () => {
      if (document.hidden) {
        stopTimer();
      } else {
        setNowMs(Date.now());
        startTimer();
      }
    };
    startTimer();
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      stopTimer();
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [tab, hasOfflineLastSeen]);
  const activeErrorCount = getActiveSyncErrorCount(diag);
  const isSyncing = diag.inFlightThreads || diag.inFlightMessages;
  const directoryState = resolveDeviceDirectoryState(diag);

  const syncStateLabel = diag.inFlightThreads
    ? diag.queuedThreadsReason
      ? t('status.sync.syncingQueued', { reason: diag.queuedThreadsReason })
      : t('status.sync.syncing')
    : diag.queuedThreadsReason
      ? t('status.sync.debouncing', { reason: diag.queuedThreadsReason })
      : t('status.sync.idle');

  const sparklineRuns = useMemo(() => [...diag.runs].slice(0, 28).reverse(), [diag.runs]);

  const filteredLogs = useMemo(() => {
    const rev = [...logs].reverse();
    if (logLevel === 'all') return rev;
    if (logLevel === 'error') return rev.filter((l) => l.level === 'error');
    return rev.filter((l) => l.level === 'warn' || l.level === 'error');
  }, [logs, logLevel]);

  const filteredPushes = useMemo(() => {
    const q = pushFilter.trim().toLowerCase();
    if (!q) return diag.pushes;
    return diag.pushes.filter(
      (p) =>
        p.channel.toLowerCase().includes(q) ||
        p.detail.toLowerCase().includes(q) ||
        p.deviceId.toLowerCase().includes(q),
    );
  }, [diag.pushes, pushFilter]);

  const keyStorageLabel =
    credentialStorageMode === 'browser' ? t('status.keyStorage.browser') : credentialStorageMode;

  const logLevelLabels: Record<LogLevelFilter, string> = {
    all: t('status.logs.all'),
    warn: t('status.logs.warn'),
    error: t('status.logs.error'),
  };

  const formatDiagnosticsError = (raw: string | null | undefined): string | undefined => {
    if (!raw) return undefined;
    switch (raw) {
      case 'Disabled':
        return t('status.logs.reportErr.disabled');
      case 'Upload already in flight':
        return t('status.logs.reportErr.inFlight');
      case 'Rate limited':
        return t('status.logs.reportErr.rateLimited');
      case 'Backed off':
        return t('status.logs.reportErr.backedOff');
      case 'Offline':
        return t('status.logs.reportErr.offline');
      case 'Not authenticated':
      case 'Auth unavailable':
      case 'Auth error':
        return t('status.logs.reportErr.notAuthenticated');
      case 'Network error':
        return t('status.logs.reportErr.network');
      default:
        return raw;
    }
  };

  const formatLogLevel = (level: LogEntry['level']): string => {
    if (level === 'error') return t('status.logs.error');
    if (level === 'warn') return t('status.logs.warn');
    return t('status.logs.info');
  };

  const formatSyncOutcome = (outcome: string): string => {
    switch (outcome) {
      case 'ok':
        return t('status.sync.outcome.ok');
      case 'degraded':
        return t('status.sync.outcome.degraded');
      case 'error':
        return t('status.sync.outcome.error');
      case 'running':
        return t('status.sync.outcome.running');
      case 'interrupted':
        return t('status.sync.outcome.interrupted');
      case 'coalesced':
        return t('status.sync.outcome.coalesced');
      case 'stale-dropped':
        return t('status.sync.outcome.staleDropped');
      default:
        return outcome;
    }
  };

  const formatSyncTarget = (target: string): string => {
    if (target === 'threads') return t('status.sync.target.threads');
    if (target === 'messages') return t('status.sync.target.messages');
    return target;
  };

  const formatControllerStatus = (status: ControllerStatus['status'] | undefined): string => {
    switch (status) {
      case 'connecting':
        return t('status.transport.connecting');
      case 'error':
        return t('status.transport.error');
      case 'stopped':
        return t('status.transport.stopped');
      default:
        return t('status.transport.offline');
    }
  };

  const isDeviceRemoved = controller?.issue?.kind === 'device-removed';
  const isAgentNetDegraded = isAgentNetDegradedIssue(controller?.issue);
  const transportLabel =
    isDeviceRemoved && !isAgentNetDegraded
      ? t('status.transport.deviceRemoved')
      : controller?.status === 'online'
        ? controller.primaryEncrypted && !isAgentNetDegraded
          ? t('status.transport.e2ee')
          : t('status.transport.relay')
        : formatControllerStatus(controller?.status);

  const navItems: readonly OverlayPanelNavItem<StatusTab>[] = [
    {
      id: 'devices',
      label: t('status.tab.devices'),
      icon: <Monitor size={15} />,
      badge: `${onlineRunners.length}/${runners.length}`,
    },
    {
      id: 'sync',
      label: t('status.tab.sync'),
      icon: (
        <span className={isSyncing ? 'nara-spin' : undefined} style={{ display: 'inline-flex' }}>
          <RefreshCw size={15} />
        </span>
      ),
      badge: activeErrorCount > 0 ? activeErrorCount : diag.runs.length,
      badgeVariant: activeErrorCount > 0 ? 'err' : 'default',
      title:
        activeErrorCount > 0
          ? `${t('status.tab.sync')} (${t('status.tab.errCount', { count: activeErrorCount })})`
          : t('status.tab.sync'),
    },
    {
      id: 'push',
      label: t('status.tab.push'),
      icon: <Radio size={15} />,
      badge: diag.pushes.length,
    },
    {
      id: 'logs',
      label: t('status.tab.logs'),
      icon: <Terminal size={15} />,
      badge: logs.length,
    },
  ];

  const activeTitle =
    tab === 'sync'
      ? t('status.tab.sync')
      : tab === 'push'
        ? t('status.tab.push')
        : tab === 'logs'
          ? t('status.tab.logs')
          : t('status.tab.devices');

  const transportBadge = (
    <span
      className={`nara-badge ${
        isDeviceRemoved
          ? isAgentNetDegraded
            ? 'warn'
            : 'err'
          : controller?.status === 'online'
            ? 'ok'
            : ''
      }`}
    >
      {isDeviceRemoved ? <AlertTriangle size={12} /> : <ShieldCheck size={12} />}
      <span>{transportLabel}</span>
    </span>
  );

  const sidebarFooter = (
    <div className="nara-overlay-status-meta">
      {transportBadge}
      <span className="nara-badge" title={t('status.keyStorage', { mode: keyStorageLabel })}>
        {keyStorageLabel}
      </span>
    </div>
  );

  return (
    <OverlayPanelModal
      title={t('status.kicker')}
      titleIcon={<Activity size={16} />}
      navAriaLabel={t('status.sectionsAria')}
      items={navItems}
      activeId={tab}
      activeTitle={activeTitle}
      headerMeta={transportBadge}
      sidebarFooter={sidebarFooter}
      closeLabel={t('overlay.close')}
      testId="nara-status-modal"
      onSelect={(nextTab) => {
        if (nextTab !== 'devices' && editingDeviceId && !renaming) {
          cancelRename();
        }
        onTabChange(nextTab);
      }}
      onClose={onClose}
    >
        {isDeviceRemoved && (
          <div
            className={`nara-device-removed-banner${isAgentNetDegraded ? ' is-warn' : ''}`}
            role="alert"
          >
            <div className="nara-device-removed-body">
              <AlertTriangle size={14} aria-hidden="true" />
              <span>{t(deviceRemovedNoticeKey(controller?.issue))}</span>
            </div>
            {onRejoinDevice && (
              <button
                type="button"
                className="nara-device-removed-btn"
                disabled={rejoiningDevice}
                onClick={() => void onRejoinDevice()}
              >
                {rejoiningDevice && <Spinner size={12} />}
                <span>
                  {rejoiningDevice
                    ? t('status.deviceRemoved.rejoining')
                    : t('status.deviceRemoved.rejoin')}
                </span>
              </button>
            )}
            {rejoinDeviceError && (
              <div className="nara-device-removed-error">{rejoinDeviceError}</div>
            )}
          </div>
        )}

        {/* Tab 1: Devices — Surge-inspired grouped cards */}
        {tab === 'devices' && (
          <div className="nara-device-groups">
            {runners.length === 0 ? (
              <div
                className={`nara-device-empty${directoryState === 'loading' ? ' is-loading' : ''}`}
                role="status"
              >
                {t(DEVICE_EMPTY_KEYS[directoryState])}
              </div>
            ) : (
              [
                { key: 'online' as const, title: t('status.devices.groupOnline'), items: onlineRunners },
                { key: 'offline' as const, title: t('status.devices.groupOffline'), items: offlineRunners },
              ]
                .filter((group) => group.items.length > 0)
                .map((group) => (
                  <section
                    key={group.key}
                    className={`nara-device-group is-${group.key}`}
                    aria-labelledby={`nara-device-group-${group.key}`}
                  >
                    <div className="nara-device-group-head">
                      <span
                        className={`nara-dot ${group.key === 'online' ? 'online' : ''}`}
                        aria-hidden="true"
                      />
                      <h2 id={`nara-device-group-${group.key}`} className="nara-device-group-title">
                        {group.title}
                      </h2>
                      <span className="nara-device-group-count">{group.items.length}</span>
                    </div>
                    <div className="nara-device-card-grid">
                      {group.items.map((r) => {
                        const isEditing = editingDeviceId === r.deviceId;
                        const isConfirmingDelete =
                          !isEditing && confirmingDeleteId === r.deviceId && (!r.online || deleting);
                        const isControllable = r.online && r.remoteControlEnabled;
                        const pKey = platformLabelKey(r.platform);
                        const platformLabel = pKey
                          ? t(pKey as Parameters<typeof t>[0])
                          : r.platform;
                        const stateKind = runnerStateKind(r);
                        const statusLabel = t(RUNNER_STATE_LABEL_KEY[stateKind]);
                        const routeKind = runnerRouteKind(r);
                        const agentNetPromptMode = resolveAgentNetPromptMode(r, legacyTransportConfirmed);
                        const allowOpenAgentNetSettings =
                          Boolean(onOpenAgentNetSettings) &&
                          canOpenAgentNetSettings(r, legacyTransportConfirmed);
                        const isOpeningAgentNet = openingAgentNetDeviceId === r.deviceId;
                        const hasExplicitDirectPath = routeKind === 'direct';
                        const hasExplicitRelayPath = routeKind === 'relay';
                        const routeLabel = t(runnerRouteLabelKey(r));
                        const lastSeen = !r.online ? formatLastSeenKey(r.lastSeenAt, nowMs) : null;
                        const lastSeenLabel = lastSeen
                          ? lastSeen.n != null
                            ? t(lastSeen.key, { n: lastSeen.n })
                            : t(lastSeen.key)
                          : null;
                        const detailTooltip = [
                          r.name,
                          statusLabel,
                          r.transport === 'agent-net' && (hasExplicitDirectPath || hasExplicitRelayPath)
                            ? `${t('status.devices.routeE2ee')} · ${routeLabel}`
                            : routeLabel,
                          r.online && r.rttMs != null ? `${Math.round(r.rttMs)} ms` : null,
                          platformLabel,
                          r.appVersion ? `v${r.appVersion}` : null,
                          r.deviceId,
                        ]
                          .filter(Boolean)
                          .join(' · ');
                        const cardStateClass = `is-${stateKind}`;

                        return (
                          <article
                            key={r.deviceId}
                            className={`nara-device-card ${cardStateClass} ${isEditing ? 'is-editing' : ''} ${isConfirmingDelete ? 'is-confirming-delete' : ''}`}
                            title={isEditing ? undefined : detailTooltip}
                          >
                            {/* Tier 1: Protocol / Route glyph + Rename trigger */}
                            <div className="nara-device-card-head">
                              <span
                                className={runnerRouteClassName(r)}
                                title={
                                  r.transport === 'agent-net' && (hasExplicitDirectPath || hasExplicitRelayPath)
                                    ? `${t('status.devices.routeE2ee')} · ${routeLabel}`
                                    : routeLabel
                                }
                              >
                                {r.transport === 'agent-net' ? (
                                  <>
                                    <ShieldCheck size={11} aria-hidden="true" />
                                    {hasExplicitDirectPath && <Zap size={11} aria-hidden="true" />}
                                    {hasExplicitRelayPath && <Cloud size={11} aria-hidden="true" />}
                                    <span>{routeLabel}</span>
                                  </>
                                ) : (
                                  <>
                                    <Link2 size={11} aria-hidden="true" />
                                    <span>{routeLabel}</span>
                                  </>
                                )}
                              </span>
                              {!isEditing && !isConfirmingDelete && canReadVitals(r) && (
                                <DeviceUpdateNote vitals={vitals.get(r.deviceId)} appVersion={r.appVersion} />
                              )}
                              {isConfirmingDelete ? (
                                <div className="nara-device-card-actions">
                                  <button
                                    type="button"
                                    className="nara-device-delete-confirm"
                                    disabled={deleting}
                                    aria-busy={deleting}
                                    onClick={() => void commitDelete(r)}
                                    aria-describedby={`nara-device-delete-note-${r.deviceId}`}
                                    title={t(
                                      r.deviceId.startsWith('cloud-device-')
                                        ? 'status.devices.deleteHintCloud'
                                        : 'status.devices.deleteHint',
                                    )}
                                  >
                                    {t('status.devices.deleteConfirm')}
                                  </button>
                                  <button
                                    type="button"
                                    className="nara-icon-btn nara-device-action-btn"
                                    disabled={deleting}
                                    onClick={cancelDelete}
                                    title={t('status.devices.deleteCancel')}
                                    aria-label={t('status.devices.deleteCancel')}
                                  >
                                    <X size={13} />
                                  </button>
                                </div>
                              ) : !isEditing && (
                                <div className="nara-device-card-actions">
                                  {!r.online && (
                                    <button
                                      type="button"
                                      className="nara-icon-btn nara-device-action-btn nara-device-delete-trigger"
                                      disabled={deleting || renaming}
                                      onClick={() => startDelete(r)}
                                      title={t('status.devices.delete')}
                                      aria-label={t('status.devices.delete')}
                                    >
                                      <Trash2 size={12} />
                                    </button>
                                  )}
                                  <button
                                    ref={getRenameButtonRef(r.deviceId)}
                                    type="button"
                                    className="nara-icon-btn nara-device-action-btn nara-device-rename-trigger"
                                    disabled={renaming || !canRename}
                                    onClick={() => startRename(r)}
                                    title={
                                      canRename
                                        ? t('status.devices.rename')
                                        : t('status.devices.renameStandby')
                                    }
                                    aria-label={
                                      canRename
                                        ? t('status.devices.rename')
                                        : t('status.devices.renameStandby')
                                    }
                                  >
                                    <Pencil size={12} />
                                  </button>
                                </div>
                              )}
                            </div>

                            {/* Tier 2: Platform glyph + Device name (or inline editor with actions after input in tab order) */}
                            <div className="nara-device-card-hero">
                              <span
                                className="nara-device-platform-glyph"
                                title={platformLabel}
                                aria-hidden="true"
                              >
                                <DevicePlatformGlyph platform={r.platform} size={15} />
                              </span>
                              {isEditing ? (
                                <div className="nara-device-edit-row">
                                  <input
                                    type="text"
                                    className="nara-runner-rename-input"
                                    value={editingName}
                                    maxLength={64}
                                    autoFocus
                                    disabled={renaming}
                                    placeholder={t('status.devices.renamePlaceholder')}
                                    aria-label={t('status.devices.rename')}
                                    onFocus={(e) => e.currentTarget.select()}
                                    onCompositionStart={() => {
                                      imeComposingRef.current = true;
                                    }}
                                    onCompositionEnd={() => {
                                      imeComposingRef.current = false;
                                    }}
                                    onChange={(e) => {
                                      setEditingName(e.target.value);
                                      if (renameError) setRenameError(null);
                                    }}
                                    onKeyDown={(e) => {
                                      if (
                                        imeComposingRef.current ||
                                        e.nativeEvent.isComposing ||
                                        e.keyCode === 229
                                      ) {
                                        return;
                                      }
                                      if (e.key === 'Enter') {
                                        e.preventDefault();
                                        e.stopPropagation();
                                        void commitRename(r);
                                      } else if (e.key === 'Escape') {
                                        e.preventDefault();
                                        e.stopPropagation();
                                        cancelRename(r.deviceId);
                                      }
                                    }}
                                  />
                                  <div className="nara-device-edit-actions">
                                    <button
                                      type="button"
                                      className="nara-icon-btn nara-device-action-btn"
                                      disabled={renaming || !editingName.trim()}
                                      aria-busy={renaming}
                                      onClick={() => void commitRename(r)}
                                      title={t('status.devices.renameConfirm')}
                                      aria-label={t('status.devices.renameConfirm')}
                                    >
                                      {renaming ? (
                                        <Spinner size={13} />
                                      ) : (
                                        <Check size={13} />
                                      )}
                                    </button>
                                    <button
                                      type="button"
                                      className="nara-icon-btn nara-device-action-btn"
                                      disabled={renaming}
                                      onClick={() => cancelRename(r.deviceId)}
                                      title={t('status.devices.renameCancel')}
                                      aria-label={t('status.devices.renameCancel')}
                                    >
                                      <X size={13} />
                                    </button>
                                  </div>
                                </div>
                              ) : (
                                <span className="nara-device-card-name">{r.name}</span>
                              )}
                            </div>

                            {isEditing && renameError && (
                              <div className="nara-runner-rename-error" role="alert">
                                {renameError}
                              </div>
                            )}

                            {isConfirmingDelete && deleteError && (
                              <div className="nara-runner-rename-error" role="alert">
                                {deleteError}
                              </div>
                            )}

                            {!isEditing && !isConfirmingDelete && canReadVitals(r) && (
                              <div className="nara-device-vitals-row">
                                <DeviceVitalsMeters vitals={vitals.get(r.deviceId)} />
                              </div>
                            )}

                            {/* Tier 3: Visual status glyph + readable state + Latency telemetry */}
                            {isConfirmingDelete ? (
                              <div className="nara-device-card-foot">
                                <span
                                  id={`nara-device-delete-note-${r.deviceId}`}
                                  className="nara-device-delete-note"
                                >
                                  {t(
                                    r.deviceId.startsWith('cloud-device-')
                                      ? 'status.devices.deleteNoteCloud'
                                      : 'status.devices.deleteNote',
                                  )}
                                </span>
                              </div>
                            ) : (
                              <div className="nara-device-card-foot">
                                <span className={`nara-device-state ${cardStateClass}`} title={statusLabel}>
                                  {r.online ? (
                                    isControllable ? (
                                      <>
                                        <span
                                          className={`nara-dot ${r.busy ? 'busy pulsing' : 'online'}`}
                                          aria-hidden="true"
                                        />
                                        {r.busy ? (
                                          <Activity size={12} aria-hidden="true" />
                                        ) : (
                                          <Wifi size={12} aria-hidden="true" />
                                        )}
                                        <span className="nara-device-state-label">{statusLabel}</span>
                                      </>
                                    ) : (
                                      <>
                                        <span className="nara-dot warn" aria-hidden="true" />
                                        <ShieldOff size={12} aria-hidden="true" />
                                        <span className="nara-device-state-label">{statusLabel}</span>
                                      </>
                                    )
                                  ) : (
                                    <>
                                      <WifiOff size={12} aria-hidden="true" />
                                      <span className="nara-device-state-label">
                                        {lastSeenLabel ?? statusLabel}
                                      </span>
                                    </>
                                  )}
                                </span>

                                <DeviceActivity vitals={vitals.get(r.deviceId)} />

                                <span className="nara-device-telemetry">
                                  {r.online ? (
                                    <>
                                      <LatencyBars rttMs={r.rttMs} online={true} />
                                      {r.rttMs != null && (
                                        <span className="nara-device-rtt">
                                          {Math.round(r.rttMs)} ms
                                        </span>
                                      )}
                                    </>
                                  ) : r.appVersion ? (
                                    <span className="nara-device-version">v{r.appVersion}</span>
                                  ) : null}
                                </span>
                              </div>
                            )}

                            {!isEditing && !isConfirmingDelete && agentNetPromptMode !== 'hidden' && (
                              allowOpenAgentNetSettings ? (
                                <button
                                  type="button"
                                  className="nara-device-card-upgrade"
                                  disabled={openingAgentNetDeviceId !== null}
                                  aria-busy={isOpeningAgentNet}
                                  title={t('agentNetPrompt.banner')}
                                  onClick={() => void handleOpenDeviceAgentNetSettings(r.deviceId)}
                                >
                                  <ShieldCheck size={12} className="nara-agent-net-shield" aria-hidden="true" />
                                  <span>
                                    {isOpeningAgentNet
                                      ? t('agentNetPrompt.openingSettings')
                                      : t('agentNetPrompt.hint')}
                                  </span>
                                  {isOpeningAgentNet ? (
                                    <Spinner size={11} className="nara-device-upgrade-arrow" />
                                  ) : (
                                    <ArrowUpRight size={11} className="nara-device-upgrade-arrow" aria-hidden="true" />
                                  )}
                                </button>
                              ) : (
                                <div
                                  className="nara-device-card-upgrade is-static"
                                  title={t(
                                    agentNetPromptMode === 'update'
                                      ? 'agentNetPrompt.updateBanner'
                                      : 'agentNetPrompt.banner',
                                  )}
                                >
                                  <ShieldCheck size={12} className="nara-agent-net-shield" aria-hidden="true" />
                                  <span>
                                    {t(
                                      agentNetPromptMode === 'update'
                                        ? 'agentNetPrompt.updateHint'
                                        : 'agentNetPrompt.hint',
                                    )}
                                  </span>
                                </div>
                              )
                            )}
                          </article>
                        );
                      })}
                    </div>
                  </section>
                ))
            )}
          </div>
        )}

        {/* Tab 2: Sync */}
        {tab === 'sync' && (
          <div className={`nara-diag-panel ${isSyncing ? 'is-syncing' : ''}`}>
            {isSyncing && <div className="nara-sync-progress" aria-hidden="true" />}

            <div className="nara-diag-head">
              <div className="nara-diag-status-row">
                <span
                  className={`nara-dot ${
                    activeErrorCount > 0 ? 'err' : isSyncing ? 'busy pulsing' : 'online'
                  }`}
                />
                <span className="nara-diag-title">{t('status.sync.title')}</span>
                <span className="nara-diag-pill">{syncStateLabel}</span>
                {diag.inFlightMessages && (
                  <span className="nara-diag-pill">{t('status.sync.messagesInFlight')}</span>
                )}
              </div>
              <div className="nara-diag-actions">
                <button
                  type="button"
                  className="nara-icon-btn"
                  style={{ width: 26, height: 26 }}
                  onClick={onForceSync}
                  title={t('status.sync.syncNow')}
                  aria-label={t('status.sync.syncNow')}
                >
                  <Play size={12} />
                </button>
                <button
                  type="button"
                  className="nara-icon-btn"
                  style={{ width: 26, height: 26 }}
                  onClick={onClearSyncDiag}
                  title={t('status.sync.clear')}
                  aria-label={t('status.sync.clear')}
                >
                  <Trash2 size={12} />
                </button>
              </div>
            </div>

            {/* Visual sync health sparkline (last 28 runs) */}
            {sparklineRuns.length > 0 && (
              <div className="nara-sync-sparkline" aria-hidden="true">
                {sparklineRuns.map((run) => {
                  const hasRunnerErr = (run.runnerErrors?.length ?? 0) > 0;
                  const cls =
                    run.outcome === 'error' || hasRunnerErr
                      ? 'err'
                      : run.outcome === 'running'
                        ? 'busy'
                        : run.outcome === 'degraded'
                          ? 'warn'
                          : run.outcome === 'coalesced' ||
                              run.outcome === 'stale-dropped' ||
                              run.outcome === 'interrupted'
                            ? 'muted'
                            : 'ok';
                  const dur = run.durationMs ?? 0;
                  const heightPct =
                    run.outcome === 'running'
                      ? 65
                      : dur <= 0
                        ? 22
                        : Math.min(100, Math.max(24, Math.round((Math.log10(dur + 10) / 4.2) * 100)));
                  const tip = `${formatClock(run.startedAt)} · ${formatSyncOutcome(run.outcome)} · ${run.reason}${
                    run.durationMs != null ? ` (${run.durationMs}ms)` : ''
                  }`;
                  return (
                    <span
                      key={run.id}
                      className={`nara-spark-bar ${cls}`}
                      style={{ height: `${heightPct}%` }}
                      title={tip}
                    />
                  );
                })}
              </div>
            )}

            <div className="nara-diag-stats">
              <div className="nara-diag-stat">
                <span className="nara-diag-stat-k">{t('status.sync.lastSync')}</span>
                <span className="nara-diag-stat-v">
                  {formatClock(diag.lastThreadsSyncAt)}
                  {diag.lastThreadsDurationMs != null ? ` (${diag.lastThreadsDurationMs}ms)` : ''}
                </span>
              </div>
              <div className="nara-diag-stat">
                <span className="nara-diag-stat-k">{t('status.sync.runs')}</span>
                <span className="nara-diag-stat-v">{diag.totalRuns}</span>
              </div>
              <div className="nara-diag-stat">
                <span className="nara-diag-stat-k">{t('status.sync.coalesced')}</span>
                <span className="nara-diag-stat-v">{diag.coalescedCount}</span>
              </div>
              <div className="nara-diag-stat">
                <span className="nara-diag-stat-k">{t('status.sync.staleDrop')}</span>
                <span className="nara-diag-stat-v">{diag.staleDroppedCount}</span>
              </div>
              <div className="nara-diag-stat">
                <span className="nara-diag-stat-k">{t('status.sync.activeErr')}</span>
                <span className={`nara-diag-stat-v ${activeErrorCount > 0 ? 'err' : ''}`}>
                  {activeErrorCount}
                </span>
              </div>
              <div className="nara-diag-stat">
                <span className="nara-diag-stat-k">{t('status.sync.historyErr')}</span>
                <span className="nara-diag-stat-v">{diag.errorCount}</span>
              </div>
            </div>

            {(diag.lastThreadsError || diag.lastRunnerErrors.length > 0) && (
              <div className="nara-diag-errors">
                <div className="nara-diag-errors-head">
                  <AlertTriangle size={12} />
                  <span>{t('status.sync.activeErrorsTitle', { count: activeErrorCount })}</span>
                </div>
                {diag.lastThreadsError && (
                  <div className="nara-diag-error-line">
                    <strong>{t('status.sync.threadsSyncLabel')}</strong>: {diag.lastThreadsError}
                  </div>
                )}
                {diag.lastRunnerErrors.map((err) => {
                  const retryLabel =
                    err.retryAt && err.retryAt > Date.now()
                      ? ` · ${t('status.sync.retryAt', { time: formatClock(err.retryAt) })}`
                      : '';
                  return (
                    <div key={`${err.executorId}-${err.error}`} className="nara-diag-error-line">
                      <strong>{err.executorName}</strong> ({err.executorId.slice(0, 8)}): {err.error}
                      {retryLabel}
                    </div>
                  );
                })}
              </div>
            )}

            <div className="nara-diag-list">
              {diag.runs.length === 0 ? (
                <div className="nara-diag-empty">{t('status.sync.empty')}</div>
              ) : (
                diag.runs.map((run) => {
                  const hasRunnerErr = (run.runnerErrors?.length ?? 0) > 0;
                  const badgeCls =
                    run.outcome === 'error' || hasRunnerErr
                      ? 'err'
                      : run.outcome === 'running'
                        ? 'busy'
                        : run.outcome === 'degraded'
                          ? 'warn'
                          : run.outcome === 'coalesced' ||
                              run.outcome === 'stale-dropped' ||
                              run.outcome === 'interrupted'
                            ? 'muted'
                            : 'ok';
                  const degradedDetail =
                    run.outcome === 'degraded'
                      ? run.directoryConfirmed === false
                        ? t('status.sync.directoryUnreachable')
                        : run.directoryComplete === false
                          ? t('status.sync.directoryPartial')
                          : null
                      : null;
                  return (
                    <div key={run.id} className="nara-diag-row">
                      <span className="nara-diag-time">{formatClock(run.startedAt)}</span>
                      <span className={`nara-diag-badge ${badgeCls}`}>{formatSyncOutcome(run.outcome)}</span>
                      <span className="nara-diag-target">{formatSyncTarget(run.target)}</span>
                      <span className="nara-diag-reason" title={run.reason}>
                        {run.reason}
                      </span>
                      <span className="nara-diag-meta">
                        {run.durationMs != null ? `${run.durationMs}ms` : '…'}
                        {run.threadCount != null ? ` · ${run.threadCount}t` : ''}
                        {run.onlineRunnerCount != null ? ` · ${run.onlineRunnerCount}/${run.runnerCount ?? 0}r` : ''}
                        {run.messageCount != null ? ` · ${run.messageCount}m` : ''}
                        {hasRunnerErr ? ` · ${t('status.tab.errCount', { count: run.runnerErrors!.length })}` : ''}
                      </span>
                      {run.error && <div className="nara-diag-row-err">{run.error}</div>}
                      {!run.error && degradedDetail && (
                        <div className="nara-diag-row-warn">{degradedDetail}</div>
                      )}
                      {hasRunnerErr && (
                        <div className="nara-diag-row-err">
                          {run.runnerErrors!.map((e) => `${e.executorName}: ${e.error}`).join(' | ')}
                        </div>
                      )}
                    </div>
                  );
                })
              )}
            </div>
          </div>
        )}

        {/* Tab 3: Push */}
        {tab === 'push' && (
          <div className="nara-diag-panel">
            <div className="nara-diag-head">
              <span className="nara-diag-title">
                {t('status.push.title', { count: filteredPushes.length })}
              </span>
              <input
                type="text"
                className="nara-diag-filter-input"
                placeholder={t('status.push.filterPlaceholder')}
                value={pushFilter}
                onChange={(e) => setPushFilter(e.target.value)}
              />
            </div>
            <div className="nara-diag-list">
              {filteredPushes.length === 0 ? (
                <div className="nara-diag-empty">{t('status.push.empty')}</div>
              ) : (
                filteredPushes.map((p) => (
                  <div key={p.id} className="nara-diag-row">
                    <span className="nara-diag-time">{formatClock(p.at)}</span>
                    <span className="nara-diag-target">{p.channel}</span>
                    <span className="nara-diag-reason" title={p.detail}>
                      {p.detail}
                    </span>
                    <span className="nara-diag-meta">{p.deviceId.slice(0, 8)}</span>
                  </div>
                ))
              )}
            </div>
          </div>
        )}

        {/* Tab 4: Logs */}
        {tab === 'logs' && (
          <div className="nara-diag-panel">
            <div className="nara-diag-head">
              <span className="nara-diag-title">
                {t('status.logs.title', { count: filteredLogs.length })}
              </span>
              <div className="nara-diag-level-group">
                {diagnosticsStatus?.enabled && onSendDiagnosticsNow && (
                  <>
                    {(diagnosticsStatus.lastError ||
                      diagnosticsStatus.pendingCount > 0 ||
                      diagnosticsStatus.lastUploadedAt) && (
                      <span
                        className={`nara-diag-badge ${diagnosticsStatus.lastError ? 'err' : diagnosticsStatus.pendingCount > 0 ? 'busy' : 'ok'}`}
                        title={formatDiagnosticsError(diagnosticsStatus.lastError) ?? diagnosticsStatus.lastBatchId ?? undefined}
                        style={{ marginRight: 6 }}
                      >
                        {diagnosticsStatus.uploading
                          ? t('status.logs.reporting')
                          : diagnosticsStatus.lastError
                            ? t('status.logs.reportFailed')
                            : diagnosticsStatus.pendingCount > 0
                              ? t('status.logs.reportQueued', { count: diagnosticsStatus.pendingCount })
                              : t('status.logs.reportedAt', { time: formatClock(diagnosticsStatus.lastUploadedAt) })}
                      </span>
                    )}
                    <button
                      type="button"
                      className="nara-icon-btn"
                      disabled={diagnosticsStatus.uploading}
                      title={t('status.logs.reportNow')}
                      aria-label={t('status.logs.reportNow')}
                      onClick={() => void onSendDiagnosticsNow()}
                      style={{ marginRight: 6 }}
                    >
                      {diagnosticsStatus.uploading ? (
                        <Spinner size={13} />
                      ) : (
                        <UploadCloud size={13} />
                      )}
                    </button>
                  </>
                )}
                {(['all', 'warn', 'error'] as const).map((lv) => (
                  <button
                    key={lv}
                    type="button"
                    className={`nara-diag-level-btn ${logLevel === lv ? 'active' : ''}`}
                    onClick={() => setLogLevel(lv)}
                  >
                    {logLevelLabels[lv]}
                  </button>
                ))}
              </div>
            </div>
            <div className="nara-diag-list">
              {filteredLogs.length === 0 ? (
                <div className="nara-diag-empty">{t('status.logs.empty')}</div>
              ) : (
                filteredLogs.map((entry, idx) => (
                  <div key={`${entry.at}-${idx}`} className="nara-diag-row">
                    <span className="nara-diag-time">{formatClock(entry.at)}</span>
                    <span
                      className={`nara-diag-badge ${
                        entry.level === 'error' ? 'err' : entry.level === 'warn' ? 'busy' : 'muted'
                      }`}
                    >
                      {formatLogLevel(entry.level)}
                    </span>
                    <span className="nara-diag-reason" style={{ whiteSpace: 'pre-wrap' }}>
                      {entry.message}
                    </span>
                  </div>
                ))
              )}
            </div>
          </div>
        )}
    </OverlayPanelModal>
  );
}
