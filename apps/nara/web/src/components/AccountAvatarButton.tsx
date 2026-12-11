import React, { useEffect, useId, useRef, useState } from 'react';
import { useI18n } from '../i18n';
import type { RunnerDevice } from '../types';

export type ServerConnectionState = 'connecting' | 'no-devices' | 'connected';
export type AvatarConnectionPhase = 'connecting' | 'just-connected' | 'connected';

export const AVATAR_CONNECT_PUNCH_MS = 720;

export interface RecentPresenceSnapshot {
  epoch: number;
  online: boolean;
  remoteControlEnabled?: boolean;
  busy?: boolean;
  lastSeenAt: number;
}

export function reconcileRunnersWithNewerPresence(
  runners: readonly RunnerDevice[],
  recentPresenceByDevice: ReadonlyMap<string, RecentPresenceSnapshot>,
  syncStartPresenceEpoch: number,
): RunnerDevice[] {
  let changed = false;
  const next = runners.map((runner) => {
    const snap = recentPresenceByDevice.get(runner.deviceId);
    if (!snap || snap.epoch <= syncStartPresenceEpoch) {
      return runner;
    }
    const nextOnline = snap.online;
    const nextRemote =
      typeof snap.remoteControlEnabled === 'boolean'
        ? snap.remoteControlEnabled
        : runner.remoteControlEnabled;
    const nextBusy = nextOnline
      ? typeof snap.busy === 'boolean'
        ? snap.busy
        : runner.busy
      : false;
    const nextLastSeenAt = Math.max(runner.lastSeenAt || 0, snap.lastSeenAt || 0);
    if (
      runner.online === nextOnline &&
      runner.remoteControlEnabled === nextRemote &&
      runner.busy === nextBusy &&
      runner.lastSeenAt === nextLastSeenAt
    ) {
      return runner;
    }
    changed = true;
    return {
      ...runner,
      online: nextOnline,
      remoteControlEnabled: nextRemote,
      busy: nextBusy,
      lastSeenAt: nextLastSeenAt,
    };
  });
  return changed ? next : [...runners];
}

export function resolveServerConnectionState(
  controllerStatus: string | null | undefined,
  onlineRunnerCount: number,
  runnersFresh: boolean,
): ServerConnectionState {
  if (controllerStatus !== 'online' || !runnersFresh) {
    return 'connecting';
  }
  return onlineRunnerCount > 0 ? 'connected' : 'no-devices';
}

const SAFE_ACCOUNT_AVATAR_RE = /^(?:https:\/\/|data:image\/)/i;

export interface AccountAvatarButtonProps {
  buttonRef?: React.Ref<HTMLButtonElement>;
  className?: string;
  initials: string;
  avatarUrl?: string | null;
  displayName: string;
  accountOpen: boolean;
  connectionState: ServerConnectionState;
  onlineRunnerCount: number;
  partialSyncWarning?: boolean;
  onClick: () => void;
}

export function AccountAvatarButton({
  buttonRef,
  className,
  initials,
  avatarUrl,
  displayName,
  accountOpen,
  connectionState,
  onlineRunnerCount,
  partialSyncWarning = false,
  onClick,
}: AccountAvatarButtonProps) {
  const { t } = useI18n();
  const rawGradientId = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const connectedGradientId = `nara-avatar-connected-${rawGradientId}`;
  const connectedSheenId = `nara-avatar-sheen-${rawGradientId}`;
  const connected = connectionState === 'connected';
  const [phase, setPhase] = useState<AvatarConnectionPhase>(() =>
    connected ? 'connected' : 'connecting',
  );
  const prevConnectedRef = useRef(connected);
  const trimmedAvatarUrl = avatarUrl?.trim() ?? '';
  const safeAvatarUrl =
    trimmedAvatarUrl && SAFE_ACCOUNT_AVATAR_RE.test(trimmedAvatarUrl) ? trimmedAvatarUrl : null;
  const serverReachable = connectionState !== 'connecting';
  const [failedAvatarUrl, setFailedAvatarUrl] = useState<string | null>(null);
  const prevReachableRef = useRef(serverReachable);
  const safeAvatarUrlRef = useRef(safeAvatarUrl);
  safeAvatarUrlRef.current = safeAvatarUrl;
  const failedAvatarUrlRef = useRef(failedAvatarUrl);
  failedAvatarUrlRef.current = failedAvatarUrl;
  const retriedAvatarUrlRef = useRef<string | null>(null);
  const showAvatarImage = Boolean(safeAvatarUrl && failedAvatarUrl !== safeAvatarUrl);

  useEffect(() => {
    const wasReachable = prevReachableRef.current;
    prevReachableRef.current = serverReachable;
    const currentUrl = safeAvatarUrlRef.current;
    if (
      serverReachable &&
      !wasReachable &&
      currentUrl &&
      failedAvatarUrlRef.current === currentUrl &&
      retriedAvatarUrlRef.current !== currentUrl
    ) {
      retriedAvatarUrlRef.current = currentUrl;
      setFailedAvatarUrl(null);
    }
  }, [serverReachable]);

  useEffect(() => {
    const wasConnected = prevConnectedRef.current;
    prevConnectedRef.current = connected;

    if (!connected) {
      setPhase('connecting');
      return undefined;
    }

    if (!wasConnected) {
      setPhase('just-connected');
      const timer = window.setTimeout(() => {
        setPhase('connected');
      }, AVATAR_CONNECT_PUNCH_MS);
      return () => window.clearTimeout(timer);
    }

    return undefined;
  }, [connected]);

  const statusSummary =
    connectionState === 'connected'
      ? t('account.statusBadgeOnline', { count: onlineRunnerCount })
      : connectionState === 'no-devices'
        ? t('threads.noOnlineDevices')
        : t('account.connecting');
  const tooltip = `${displayName} · ${statusSummary}`;

  const classes = [
    'nara-avatar-btn',
    className,
    accountOpen ? 'active' : '',
    `is-${phase}`,
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <button
      ref={buttonRef}
      type="button"
      className={classes}
      data-connection-status={connectionState}
      data-connection-phase={phase}
      onClick={onClick}
      title={tooltip}
      aria-label={`${t('account.menu')} · ${statusSummary}`}
      aria-expanded={accountOpen}
    >
      {phase === 'just-connected' && (
        <span className="nara-avatar-punch-wave" aria-hidden="true" />
      )}

      <span className="nara-avatar-track" aria-hidden="true" />

      {phase !== 'connected' && (
        <span className="nara-avatar-orbit-halo" aria-hidden="true">
          <span className="nara-avatar-orbit-mask">
            <span className="nara-avatar-orbit-spinner" />
          </span>
        </span>
      )}

      <svg
        className="nara-avatar-status-svg"
        viewBox="0 0 36 36"
        fill="none"
        aria-hidden="true"
      >
        <defs>
          {/* SVG is rotated -90deg so (0%, 0%) maps to visual bottom-left and (100%, 100%) to top-right */}
          <linearGradient
            id={connectedGradientId}
            x1="8%"
            y1="8%"
            x2="92%"
            y2="92%"
          >
            <stop offset="0%" className="nara-avatar-stop-connected-deep" />
            <stop offset="38%" className="nara-avatar-stop-connected-core" />
            <stop offset="74%" className="nara-avatar-stop-connected-mid" />
            <stop offset="100%" className="nara-avatar-stop-connected-highlight" />
          </linearGradient>
          <linearGradient
            id={connectedSheenId}
            x1="18%"
            y1="18%"
            x2="94%"
            y2="94%"
          >
            <stop offset="0%" stopColor="#ffffff" stopOpacity="0" />
            <stop offset="56%" stopColor="#ffffff" stopOpacity="0" />
            <stop offset="86%" stopColor="#ffffff" stopOpacity="0.28" />
            <stop offset="100%" stopColor="#ffffff" stopOpacity="0.58" />
          </linearGradient>
        </defs>
        <circle
          className="nara-avatar-connected-arc"
          cx="18"
          cy="18"
          r="16.75"
          stroke={`url(#${connectedGradientId})`}
          strokeWidth="2.5"
          strokeLinecap="round"
          pathLength={100}
        />
        <circle
          className="nara-avatar-connected-sheen"
          cx="18"
          cy="18"
          r="17.15"
          stroke={`url(#${connectedSheenId})`}
          strokeWidth="0.9"
          strokeLinecap="round"
          pathLength={100}
        />
      </svg>

      {phase === 'just-connected' && (
        <span className="nara-avatar-punch-flash" aria-hidden="true" />
      )}

      <span className={`nara-avatar-initials${showAvatarImage ? ' has-image' : ''}`}>
        {showAvatarImage ? (
          <img
            src={safeAvatarUrl!}
            alt=""
            className="nara-avatar-img"
            draggable={false}
            referrerPolicy="no-referrer"
            onError={() => setFailedAvatarUrl(safeAvatarUrl)}
          />
        ) : (
          initials
        )}
      </span>

      {connected && partialSyncWarning && (
        <span className="nara-avatar-alert-dot warn" aria-hidden="true" />
      )}
    </button>
  );
}
