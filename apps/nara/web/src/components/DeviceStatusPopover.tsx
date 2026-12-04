import { useCallback, useEffect, useId, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import {
  Activity,
  AlertTriangle,
  Cloud,
  Link2,
  ShieldCheck,
  ShieldOff,
  Wifi,
  WifiOff,
  Zap,
} from 'lucide-react';
import { useI18n } from '../i18n';
import type { RunnerDevice, RunnerSyncError } from '../types';
import {
  DevicePlatformGlyph,
  LatencyBars,
  RUNNER_ROUTE_LABEL_KEY,
  RUNNER_STATE_LABEL_KEY,
  formatLastSeenKey,
  platformLabelKey,
  runnerRouteKind,
  runnerStateKind,
} from './deviceVisuals';

const HOVER_OPEN_DELAY_MS = 180;
/** Long enough to cross the gap between the pill and the card without the card closing. */
const HOVER_CLOSE_DELAY_MS = 160;

export interface DeviceStatusPopoverProps {
  /** Shown even when the device record is missing, e.g. before the device list has loaded. */
  name: string;
  online: boolean;
  device: RunnerDevice | null;
  syncError?: RunnerSyncError | null;
  /** Dot-only trigger for the mobile top bar. */
  compact?: boolean;
  onOpenStatus?: () => void;
}

/**
 * The thread header's device pill. Resting the mouse on it previews the device card; a click or
 * tap pins the card open until the next click, an outside press, or Escape.
 */
export function DeviceStatusPopover({
  name,
  online,
  device,
  syncError,
  compact = false,
  onOpenStatus,
}: DeviceStatusPopoverProps) {
  const { t } = useI18n();
  const cardId = useId();
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const timerRef = useRef<number | null>(null);
  const [open, setOpen] = useState(false);
  const [pinned, setPinned] = useState(false);

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const close = useCallback(() => {
    clearTimer();
    setOpen(false);
    setPinned(false);
  }, [clearTimer]);

  useEffect(() => clearTimer, [clearTimer]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) close();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.isComposing) return;
      // A pinned card owns Escape; a hover preview closes but lets the key reach other handlers.
      if (pinned) {
        e.preventDefault();
        e.stopPropagation();
      }
      close();
    };
    window.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [open, pinned, close]);

  const handlePointerEnter = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.pointerType !== 'mouse') return;
    clearTimer();
    if (!open) {
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null;
        setOpen(true);
      }, HOVER_OPEN_DELAY_MS);
    }
  };

  const handlePointerLeave = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.pointerType !== 'mouse') return;
    clearTimer();
    if (open && !pinned) {
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null;
        setOpen(false);
      }, HOVER_CLOSE_DELAY_MS);
    }
  };

  const handleTriggerClick = () => {
    clearTimer();
    if (open && pinned) {
      close();
    } else {
      setOpen(true);
      setPinned(true);
    }
  };

  const stateKind = device ? runnerStateKind(device) : online ? null : 'offline';
  const stateLabel = stateKind
    ? t(RUNNER_STATE_LABEL_KEY[stateKind])
    : t('status.devices.groupOnline');
  const lastSeen = device && !device.online ? formatLastSeenKey(device.lastSeenAt) : null;
  const lastSeenLabel = lastSeen
    ? lastSeen.n != null
      ? t(lastSeen.key, { n: lastSeen.n })
      : t(lastSeen.key)
    : null;
  const routeKind = device?.online ? runnerRouteKind(device) : null;
  const platformKey = device ? platformLabelKey(device.platform) : null;
  const subtitle = device
    ? [
        platformKey ? t(platformKey as Parameters<typeof t>[0]) : device.platform,
        device.appVersion ? `v${device.appVersion}` : null,
      ]
        .filter(Boolean)
        .join(' · ')
    : '';
  const triggerLabel = t('thread.deviceMeta', { device: name });

  return (
    <div
      className="nara-device-pop-wrap"
      ref={wrapRef}
      onPointerEnter={handlePointerEnter}
      onPointerLeave={handlePointerLeave}
    >
      <button
        type="button"
        className={
          compact
            ? `nara-mobile-device-pill nara-device-trigger ${open ? 'is-open' : ''}`
            : `nara-meta-chip bordered nara-meta-device nara-device-trigger ${open ? 'is-open' : ''}`
        }
        onClick={handleTriggerClick}
        aria-label={triggerLabel}
        aria-expanded={open}
        aria-controls={open ? cardId : undefined}
      >
        <span className={`nara-dot ${online ? 'online' : ''}`} />
        {!compact && <span className="nara-device-trigger-name">{name}</span>}
      </button>

      {open && (
        <div id={cardId} className="nara-device-pop" role="dialog" aria-label={triggerLabel}>
          <div className="nara-device-pop-head">
            {device && (
              <span className="nara-device-platform-glyph" aria-hidden="true">
                <DevicePlatformGlyph platform={device.platform} size={15} />
              </span>
            )}
            <div className="nara-device-pop-title">
              <div className="nara-device-pop-name">{name}</div>
              {subtitle && <div className="nara-device-pop-sub">{subtitle}</div>}
            </div>
            {onOpenStatus && (
              <button
                type="button"
                className="nara-icon-btn nara-device-action-btn"
                onClick={() => {
                  close();
                  onOpenStatus();
                }}
                title={t('nav.status')}
                aria-label={t('nav.status')}
              >
                <Activity size={13} />
              </button>
            )}
          </div>

          <div className="nara-device-pop-row">
            <span className={`nara-device-state ${stateKind ? `is-${stateKind}` : 'is-ready'}`}>
              {stateKind === 'offline' ? (
                <WifiOff size={12} aria-hidden="true" />
              ) : stateKind === 'remote-off' ? (
                <>
                  <span className="nara-dot warn" aria-hidden="true" />
                  <ShieldOff size={12} aria-hidden="true" />
                </>
              ) : (
                <>
                  <span
                    className={`nara-dot ${stateKind === 'busy' ? 'busy pulsing' : 'online'}`}
                    aria-hidden="true"
                  />
                  {stateKind === 'busy' ? (
                    <Activity size={12} aria-hidden="true" />
                  ) : (
                    <Wifi size={12} aria-hidden="true" />
                  )}
                </>
              )}
              <span className="nara-device-state-label">
                {lastSeenLabel ? `${stateLabel} · ${lastSeenLabel}` : stateLabel}
              </span>
            </span>
            {device?.online && (
              <span className="nara-device-telemetry">
                <LatencyBars rttMs={device.rttMs} online={true} />
                {device.rttMs != null && (
                  <span className="nara-device-rtt">{Math.round(device.rttMs)} ms</span>
                )}
              </span>
            )}
          </div>

          {routeKind && (
            <div className="nara-device-pop-row">
              <span className={`nara-device-route ${routeKind === 'direct' ? 'is-direct' : ''}`}>
                {routeKind === 'link' ? (
                  <Link2 size={11} aria-hidden="true" />
                ) : (
                  <ShieldCheck size={11} aria-hidden="true" />
                )}
                {routeKind === 'direct' && <Zap size={11} aria-hidden="true" />}
                {routeKind === 'relay' && <Cloud size={11} aria-hidden="true" />}
                <span>
                  {routeKind === 'direct' || routeKind === 'relay'
                    ? `${t('status.devices.routeE2ee')} · ${t(RUNNER_ROUTE_LABEL_KEY[routeKind])}`
                    : t(RUNNER_ROUTE_LABEL_KEY[routeKind])}
                </span>
              </span>
            </div>
          )}

          {syncError && (
            <div className="nara-device-pop-error" role="status">
              <AlertTriangle size={12} aria-hidden="true" />
              <span>{syncError.error}</span>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
