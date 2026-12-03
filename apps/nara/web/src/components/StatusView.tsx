import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  Check,
  Cloud,
  Globe,
  Link2,
  Loader2,
  Monitor,
  Pencil,
  Play,
  Radio,
  RefreshCw,
  ShieldCheck,
  ShieldOff,
  Smartphone,
  Terminal,
  Trash2,
  UploadCloud,
  Wifi,
  WifiOff,
  X,
  Zap,
} from 'lucide-react';
import { OverlayPanelModal, type OverlayPanelNavItem } from './OverlayPanelModal';
import { formatLocalizedClock, useI18n } from '../i18n';
import type { StatusTab } from '../router';
import { getActiveSyncErrorCount, type SyncDiagnosticsState } from '../syncDiagnostics';
import type { DiagnosticsReporterStatus } from '../diagnosticsReporter';
import type { ControllerStatus, LogEntry, RunnerDevice } from '../types';

type LogLevelFilter = 'all' | 'warn' | 'error';
export type LatencyQuality = 'off' | 'good' | 'fair' | 'poor';

const APPLE_GLYPH_PATH =
  'M28.2226562,20.3846154 C29.0546875,20.3846154 30.0976562,19.8048315 30.71875,19.0317864 C31.28125,18.3312142 31.6914062,17.352829 31.6914062,16.3744437 C31.6914062,16.2415766 31.6796875,16.1087095 31.65625,16 C30.7304687,16.0362365 29.6171875,16.640178 28.9492187,17.4494596 C28.421875,18.06548 27.9414062,19.0317864 27.9414062,20.0222505 C27.9414062,20.1671964 27.9648438,20.3121424 27.9765625,20.3604577 C28.0351562,20.3725366 28.1289062,20.3846154 28.2226562,20.3846154 Z M25.2929688,35 C26.4296875,35 26.9335938,34.214876 28.3515625,34.214876 C29.7929688,34.214876 30.109375,34.9758423 31.375,34.9758423 C32.6171875,34.9758423 33.4492188,33.792117 34.234375,32.6325493 C35.1132812,31.3038779 35.4765625,29.9993643 35.5,29.9389701 C35.4179688,29.9148125 33.0390625,28.9122695 33.0390625,26.0979021 C33.0390625,23.6579784 34.9140625,22.5588048 35.0195312,22.474253 C33.7773438,20.6382708 31.890625,20.5899555 31.375,20.5899555 C29.9804688,20.5899555 28.84375,21.4596313 28.1289062,21.4596313 C27.3554688,21.4596313 26.3359375,20.6382708 25.1289062,20.6382708 C22.8320312,20.6382708 20.5,22.5950413 20.5,26.2911634 C20.5,28.5861411 21.3671875,31.013986 22.4335938,32.5842339 C23.3476562,33.9129053 24.1445312,35 25.2929688,35 Z';

const LINUX_GLYPH_PATH =
  'M12.504 0c-.155 0-.315.008-.48.021-4.226.333-3.105 4.807-3.17 6.298-.076 1.092-.3 1.953-1.05 3.02-.885 1.051-2.127 2.75-2.716 4.521-.278.832-.41 1.684-.287 2.489a.424.424 0 00-.11.135c-.26.268-.45.6-.663.839-.199.199-.485.267-.797.4-.313.136-.658.269-.864.68-.09.189-.136.394-.132.602 0 .199.027.4.055.536.058.399.116.728.04.97-.249.68-.28 1.145-.106 1.484.174.334.535.47.94.601.81.2 1.91.135 2.774.6.926.466 1.866.67 2.616.47.526-.116.97-.464 1.208-.946.587-.003 1.23-.269 2.26-.334.699-.058 1.574.267 2.577.2.025.134.063.198.114.333l.003.003c.391.778 1.113 1.132 1.884 1.071.771-.06 1.592-.536 2.257-1.306.631-.765 1.683-1.084 2.378-1.503.348-.199.629-.469.649-.853.023-.4-.2-.811-.714-1.376v-.097l-.003-.003c-.17-.2-.25-.535-.338-.926-.085-.401-.182-.786-.492-1.046h-.003c-.059-.054-.123-.067-.188-.135a.357.357 0 00-.19-.064c.431-1.278.264-2.55-.173-3.694-.533-1.41-1.465-2.638-2.175-3.483-.796-1.005-1.576-1.957-1.56-3.368.026-2.152.236-6.133-3.544-6.139zm.529 3.405h.013c.213 0 .396.062.584.198.19.135.33.332.438.533.105.259.158.459.166.724 0-.02.006-.04.006-.06v.105a.086.086 0 01-.004-.021l-.004-.024a1.807 1.807 0 01-.15.706.953.953 0 01-.213.335.71.71 0 00-.088-.042c-.104-.045-.198-.064-.284-.133a1.312 1.312 0 00-.22-.066c.05-.06.146-.133.183-.198.053-.128.082-.264.088-.402v-.02a1.21 1.21 0 00-.061-.4c-.045-.134-.101-.2-.183-.333-.084-.066-.167-.132-.267-.132h-.016c-.093 0-.176.03-.262.132a.8.8 0 00-.205.334 1.18 1.18 0 00-.09.4v.019c.002.089.008.179.02.267-.193-.067-.438-.135-.607-.202a1.635 1.635 0 01-.018-.2v-.02a1.772 1.772 0 01.15-.768c.082-.22.232-.406.43-.533a.985.985 0 01.594-.2zm-2.962.059h.036c.142 0 .27.048.399.135.146.129.264.288.344.465.09.199.14.4.153.667v.004c.007.134.006.2-.002.266v.08c-.03.007-.056.018-.083.024-.152.055-.274.135-.393.2.012-.09.013-.18.003-.267v-.015c-.012-.133-.04-.2-.082-.333a.613.613 0 00-.166-.267.248.248 0 00-.183-.064h-.021c-.071.006-.13.04-.186.132a.552.552 0 00-.12.27.944.944 0 00-.023.33v.015c.012.135.037.2.08.334.046.134.098.2.166.268.01.009.02.018.034.024-.07.057-.117.07-.176.136a.304.304 0 01-.131.068 2.62 2.62 0 01-.275-.402 1.772 1.772 0 01-.155-.667 1.759 1.759 0 01.08-.668 1.43 1.43 0 01.283-.535c.128-.133.26-.2.418-.2zm1.37 1.706c.332 0 .733.065 1.216.399.293.2.523.269 1.052.468h.003c.255.136.405.266.478.399v-.131a.571.571 0 01.016.47c-.123.31-.516.643-1.063.842v.002c-.268.135-.501.333-.775.465-.276.135-.588.292-1.012.267a1.139 1.139 0 01-.448-.067 3.566 3.566 0 01-.322-.198c-.195-.135-.363-.332-.612-.465v-.005h-.005c-.4-.246-.616-.512-.686-.71-.07-.268-.005-.47.193-.6.224-.135.38-.271.483-.336.104-.074.143-.102.176-.131h.002v-.003c.169-.202.436-.47.839-.601.139-.036.294-.065.466-.065zm2.8 2.142c.358 1.417 1.196 3.475 1.735 4.473.286.534.855 1.659 1.102 3.024.156-.005.33.018.513.064.646-1.671-.546-3.467-1.089-3.966-.22-.2-.232-.335-.123-.335.59.534 1.365 1.572 1.646 2.757.13.535.16 1.104.021 1.67.067.028.135.06.205.067 1.032.534 1.413.938 1.23 1.537v-.043c-.06-.003-.12 0-.18 0h-.016c.151-.467-.182-.825-1.065-1.224-.915-.4-1.646-.336-1.77.465-.008.043-.013.066-.018.135-.068.023-.139.053-.209.064-.43.268-.662.669-.793 1.187-.13.533-.17 1.156-.205 1.869v.003c-.02.334-.17.838-.319 1.35-1.5 1.072-3.58 1.538-5.348.334a2.645 2.645 0 00-.402-.533 1.45 1.45 0 00-.275-.333c.182 0 .338-.03.465-.067a.615.615 0 00.314-.334c.108-.267 0-.697-.345-1.163-.345-.467-.931-.995-1.788-1.521-.63-.4-.986-.87-1.15-1.396-.165-.534-.143-1.085-.015-1.645.245-1.07.873-2.11 1.274-2.763.107-.065.037.135-.408.974-.396.751-1.14 2.497-.122 3.854a8.123 8.123 0 01.647-2.876c.564-1.278 1.743-3.504 1.836-5.268.048.036.217.135.289.202.218.133.38.333.59.465.21.201.477.335.876.335.039.003.075.006.11.006.412 0 .73-.134.997-.268.29-.134.52-.334.74-.4h.005c.467-.135.835-.402 1.044-.7zm2.185 8.958c.037.6.343 1.245.882 1.377.588.134 1.434-.333 1.791-.765l.211-.01c.315-.007.577.01.847.268l.003.003c.208.199.305.53.391.876.085.4.154.78.409 1.066.486.527.645.906.636 1.14l.003-.007v.018l-.003-.012c-.015.262-.185.396-.498.595-.63.401-1.746.712-2.457 1.57-.618.737-1.37 1.14-2.036 1.191-.664.053-1.237-.2-1.574-.898l-.005-.003c-.21-.4-.12-1.025.056-1.69.176-.668.428-1.344.463-1.897.037-.714.076-1.335.195-1.814.12-.465.308-.797.641-.984l.045-.022zm-10.814.049h.01c.053 0 .105.005.157.014.376.055.706.333 1.023.752l.91 1.664.003.003c.243.533.754 1.064 1.189 1.637.434.598.77 1.131.729 1.57v.006c-.057.744-.48 1.148-1.125 1.294-.645.135-1.52.002-2.395-.464-.968-.536-2.118-.469-2.857-.602-.369-.066-.61-.2-.723-.4-.11-.2-.113-.602.123-1.23v-.004l.002-.003c.117-.334.03-.752-.027-1.118-.055-.401-.083-.71.043-.94.16-.334.396-.4.69-.533.294-.135.64-.202.915-.47h.002v-.002c.256-.268.445-.601.668-.838.19-.201.38-.336.663-.336zm7.159-9.074c-.435.201-.945.535-1.488.535-.542 0-.97-.267-1.28-.466-.154-.134-.28-.268-.373-.335-.164-.134-.144-.333-.074-.333.109.016.129.134.199.2.096.066.215.2.36.333.292.2.68.467 1.167.467.485 0 1.053-.267 1.398-.466.195-.135.445-.334.648-.467.156-.136.149-.267.279-.267.128.016.034.134-.147.332a8.097 8.097 0 01-.69.468zm-1.082-1.583V5.64c-.006-.02.013-.042.029-.05.074-.043.18-.027.26.004.063 0 .16.067.15.135-.006.049-.085.066-.135.066-.055 0-.092-.043-.141-.068-.052-.018-.146-.008-.163-.065zm-.551 0c-.02.058-.113.049-.166.066-.047.025-.086.068-.14.068-.05 0-.13-.02-.136-.068-.01-.066.088-.133.15-.133.08-.031.184-.047.259-.005.019.009.036.03.03.05v.02h.003z';

const ANDROID_GLYPH_PATH =
  'M18.4395 5.5586c-.675 1.1664-1.352 2.3318-2.0274 3.498-.0366-.0155-.0742-.0286-.1113-.043-1.8249-.6957-3.484-.8-4.42-.787-1.8551.0185-3.3544.4643-4.2597.8203-.084-.1494-1.7526-3.021-2.0215-3.4864a1.1451 1.1451 0 0 0-.1406-.1914c-.3312-.364-.9054-.4859-1.379-.203-.475.282-.7136.9361-.3886 1.5019 1.9466 3.3696-.0966-.2158 1.9473 3.3593.0172.031-.4946.2642-1.3926 1.0177C2.8987 12.176.452 14.772 0 18.9902h24c-.119-1.1108-.3686-2.099-.7461-3.0683-.7438-1.9118-1.8435-3.2928-2.7402-4.1836a12.1048 12.1048 0 0 0-2.1309-1.6875c.6594-1.122 1.312-2.2559 1.9649-3.3848.2077-.3615.1886-.7956-.0079-1.1191a1.1001 1.1001 0 0 0-.8515-.5332c-.5225-.0536-.9392.3128-1.0488.5449zm-.0391 8.461c.3944.5926.324 1.3306-.1563 1.6503-.4799.3197-1.188.0985-1.582-.4941-.3944-.5927-.324-1.3307.1563-1.6504.4727-.315 1.1812-.1086 1.582.4941zM7.207 13.5273c.4803.3197.5506 1.0577.1563 1.6504-.394.5926-1.1038.8138-1.584.4941-.48-.3197-.5503-1.0577-.1563-1.6504.4008-.6021 1.1087-.8106 1.584-.4941z';

const WINDOWS_GLYPH_PATH =
  'M3 3h8.25v8.25H3z M12.75 3H21v8.25h-8.25z M3 12.75h8.25V21H3z M12.75 12.75H21V21h-8.25z';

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

export function latencyQuality(rttMs: number | null, online: boolean): LatencyQuality {
  if (!online) return 'off';
  if (rttMs == null) return 'good';
  if (rttMs < 80) return 'good';
  if (rttMs < 250) return 'fair';
  return 'poor';
}

export function parseLastSeenMs(lastSeenAt: number | string | null | undefined): number {
  const ts =
    typeof lastSeenAt === 'number'
      ? lastSeenAt
      : typeof lastSeenAt === 'string' && lastSeenAt.trim()
        ? Date.parse(lastSeenAt)
        : NaN;
  return Number.isFinite(ts) && ts > 0 ? ts : 0;
}

export function formatLastSeenKey(
  lastSeenAt: number | string | null | undefined,
  nowMs = Date.now(),
): { key: 'status.devices.lastSeenJustNow' | 'status.devices.lastSeenMinutes' | 'status.devices.lastSeenHours' | 'status.devices.lastSeenDays'; n?: number } | null {
  const ts = parseLastSeenMs(lastSeenAt);
  if (ts <= 0) return null;
  const elapsedMs = Math.max(0, nowMs - ts);
  const minutes = Math.floor(elapsedMs / 60_000);
  if (minutes < 1) return { key: 'status.devices.lastSeenJustNow' };
  if (minutes < 60) return { key: 'status.devices.lastSeenMinutes', n: minutes };
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return { key: 'status.devices.lastSeenHours', n: hours };
  return { key: 'status.devices.lastSeenDays', n: Math.floor(hours / 24) };
}

function platformLabelKey(platform: string): string | null {
  switch (platform.toLowerCase()) {
    case 'darwin':
      return 'status.devices.platformMac';
    case 'ios':
      return 'status.devices.platformIos';
    case 'android':
      return 'status.devices.platformAndroid';
    case 'win32':
      return 'status.devices.platformWindows';
    case 'linux':
      return 'status.devices.platformLinux';
    case 'web':
      return 'status.devices.platformWeb';
    default:
      return null;
  }
}

function DevicePlatformGlyph({ platform, size = 15 }: { platform: string; size?: number }) {
  switch (platform.toLowerCase()) {
    case 'darwin':
      return (
        <svg width={size} height={size} viewBox="16.4 13.9 23.2 23.2" fill="currentColor" aria-hidden="true">
          <path d={APPLE_GLYPH_PATH} />
        </svg>
      );
    case 'ios':
      return <Smartphone size={size} strokeWidth={1.85} aria-hidden="true" />;
    case 'win32':
      return (
        <svg width={size - 1} height={size - 1} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
          <path d={WINDOWS_GLYPH_PATH} />
        </svg>
      );
    case 'linux':
      return (
        <svg width={size} height={size} viewBox="-2.6 -2.6 29.2 29.2" fill="currentColor" aria-hidden="true">
          <path d={LINUX_GLYPH_PATH} />
        </svg>
      );
    case 'android':
      return (
        <svg width={size} height={size} viewBox="-2 -2 28 28" fill="currentColor" aria-hidden="true">
          <path d={ANDROID_GLYPH_PATH} />
        </svg>
      );
    case 'web':
      return <Globe size={size} strokeWidth={1.85} aria-hidden="true" />;
    default:
      return <Monitor size={size} strokeWidth={1.85} aria-hidden="true" />;
  }
}

function LatencyBars({ rttMs, online }: { rttMs: number | null; online: boolean }) {
  const quality = latencyQuality(rttMs, online);
  const activeCount = quality === 'off' ? 0 : quality === 'good' ? 3 : quality === 'fair' ? 2 : 1;
  return (
    <span
      className={`nara-signal-bars ${quality}`}
      title={rttMs != null ? `${Math.round(rttMs)} ms` : undefined}
      aria-hidden="true"
    >
      <span className={`nara-signal-bar b1 ${activeCount >= 1 ? 'on' : ''}`} />
      <span className={`nara-signal-bar b2 ${activeCount >= 2 ? 'on' : ''}`} />
      <span className={`nara-signal-bar b3 ${activeCount >= 3 ? 'on' : ''}`} />
    </span>
  );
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
  onRenameRunner,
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
  onRenameRunner: (deviceId: string, name: string) => Promise<void>;
  onForceSync: () => void;
  onClearSyncDiag: () => void;
  onSendDiagnosticsNow?: () => void | Promise<void>;
  onClose: () => void;
}) {
  const { t, locale } = useI18n();
  const formatClock = (ts: number | null) => formatLocalizedClock(ts, locale);
  const [logLevel, setLogLevel] = useState<LogLevelFilter>('all');
  const [pushFilter, setPushFilter] = useState('');
  const [editingDeviceId, setEditingDeviceId] = useState<string | null>(null);
  const [editingGroup, setEditingGroup] = useState<'online' | 'offline' | null>(null);
  const [editingName, setEditingName] = useState('');
  const [renaming, setRenaming] = useState(false);
  const [renameError, setRenameError] = useState<string | null>(null);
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

  const startRename = (runner: RunnerDevice) => {
    if (renaming || !canRename) return;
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

  const transportLabel =
    controller?.status === 'online'
      ? controller.primaryEncrypted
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
    <span className={`nara-badge ${controller?.status === 'online' ? 'ok' : ''}`}>
      <ShieldCheck size={12} />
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

        {/* Tab 1: Devices — Surge-inspired grouped cards */}
        {tab === 'devices' && (
          <div className="nara-device-groups">
            {runners.length === 0 ? (
              <div className="nara-device-empty">{t('status.devices.empty')}</div>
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
                        const isControllable = r.online && r.remoteControlEnabled;
                        const pKey = platformLabelKey(r.platform);
                        const platformLabel = pKey
                          ? t(pKey as Parameters<typeof t>[0])
                          : r.platform;
                        const statusLabel = !r.online
                          ? t('status.devices.offline')
                          : !r.remoteControlEnabled
                            ? t('status.devices.remoteOff')
                            : r.busy
                              ? t('status.devices.busy')
                              : r.linked
                                ? t('status.devices.linked')
                                : t('status.devices.ready');
                        const hasExplicitDirectPath =
                          r.transport === 'agent-net' && r.online && r.path === 'direct';
                        const hasExplicitRelayPath =
                          r.transport === 'agent-net' && r.online && r.path === 'relay';
                        const routeLabel =
                          r.transport === 'agent-net'
                            ? hasExplicitDirectPath
                              ? t('status.devices.routeDirect')
                              : hasExplicitRelayPath
                                ? t('status.devices.routeRelay')
                                : t('status.devices.routeE2ee')
                            : t('status.devices.routeLink');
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
                        const cardStateClass = !r.online
                          ? 'is-offline'
                          : !r.remoteControlEnabled
                            ? 'is-remote-off'
                            : r.busy
                              ? 'is-busy'
                              : r.linked
                                ? 'is-connected'
                                : 'is-ready';

                        return (
                          <article
                            key={r.deviceId}
                            className={`nara-device-card ${cardStateClass} ${isEditing ? 'is-editing' : ''}`}
                            title={isEditing ? undefined : detailTooltip}
                          >
                            {/* Tier 1: Protocol / Route glyph + Rename trigger */}
                            <div className="nara-device-card-head">
                              <span
                                className={`nara-device-route ${hasExplicitDirectPath ? 'is-direct' : ''}`}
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
                              {!isEditing && (
                                <div className="nara-device-card-actions">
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
                                        <span className="nara-spin" aria-hidden="true">
                                          <Loader2 size={13} />
                                        </span>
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

                            {/* Tier 3: Visual status glyph + readable state + Latency telemetry */}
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
                        : run.outcome === 'coalesced' ||
                            run.outcome === 'stale-dropped' ||
                            run.outcome === 'interrupted'
                          ? 'muted'
                          : 'ok';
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
                        <Loader2 size={13} className="nara-spin" />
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
