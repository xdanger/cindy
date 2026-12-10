import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { createPortal } from 'react-dom';
import {
  Activity,
  AlertTriangle,
  ArrowUpRight,
  Cloud,
  Link2,
  Loader2,
  ShieldCheck,
  ShieldOff,
  Wifi,
  WifiOff,
  Zap,
} from 'lucide-react';
import { useI18n } from '../i18n';
import type { StatusTab } from '../router';
import type { AgentNetPromptMode } from '../agentNetPrompt';
import type { RunnerDevice } from '../types';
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
const CARD_WIDTH = 264;
const VIEWPORT_MARGIN = 8;
const ANCHOR_GAP = 8;
const FIRST_ACTION = 'button:not(:disabled)';

export interface DeviceStatusPopoverProps {
  /** Shown even when the device record is missing, e.g. before the device list has loaded. */
  name: string;
  online: boolean;
  checking?: boolean;
  device: RunnerDevice | null;
  /** The device's last background sync failed; details stay in Status → Sync. */
  hasSyncError?: boolean;
  /** Dot-only trigger for the mobile top bar. */
  compact?: boolean;
  /** Something else covers the thread (an overlay panel), so the card must get out of the way. */
  covered?: boolean;
  agentNetPromptMode?: AgentNetPromptMode;
  openingAgentNetSettings?: boolean;
  onOpenAgentNetSettings?: () => void | Promise<void>;
  onOpenStatus?: (tab: StatusTab) => void;
}

/**
 * The thread header's device pill. Resting the mouse on it previews the device card; a click or
 * tap pins the card open until the next click, an outside press, or Escape.
 */
export function DeviceStatusPopover({
  name,
  online,
  checking = false,
  device,
  hasSyncError = false,
  compact = false,
  covered = false,
  agentNetPromptMode = 'hidden',
  openingAgentNetSettings = false,
  onOpenAgentNetSettings,
  onOpenStatus,
}: DeviceStatusPopoverProps) {
  const { t } = useI18n();
  const cardId = useId();
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const cardRef = useRef<HTMLDivElement | null>(null);
  const [position, setPosition] = useState<{
    top: number;
    left: number;
    width: number;
  } | null>(null);
  const timerRef = useRef<number | null>(null);
  /** Set when the keyboard opened the card, so focus follows into its actions once it mounts. */
  const focusCardOnOpenRef = useRef(false);
  const mountedRef = useRef(true);
  const openSessionRef = useRef(0);
  const [open, setOpen] = useState(false);
  const [pinned, setPinned] = useState(false);

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const close = useCallback(() => {
    openSessionRef.current += 1;
    clearTimer();
    setOpen(false);
    setPinned(false);
  }, [clearTimer]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      clearTimer();
    };
  }, [clearTimer]);

  useEffect(() => {
    if (covered) close();
  }, [covered, close]);

  // The card is portaled and placed against the viewport, so a narrow or clipping thread pane
  // cannot cut it off. The anchor is measured once; a resize closes the card instead of drifting.
  useLayoutEffect(() => {
    if (!open) {
      setPosition(null);
      return;
    }
    const rect = triggerRef.current?.getBoundingClientRect();
    if (!rect) return;
    const width = Math.min(CARD_WIDTH, window.innerWidth - VIEWPORT_MARGIN * 2);
    setPosition({
      top: rect.bottom + ANCHOR_GAP,
      left: Math.max(
        VIEWPORT_MARGIN,
        Math.min(rect.right - width, window.innerWidth - width - VIEWPORT_MARGIN),
      ),
      width,
    });
  }, [open]);

  useEffect(() => {
    if (!position || !focusCardOnOpenRef.current) return;
    focusCardOnOpenRef.current = false;
    cardRef.current?.querySelector<HTMLButtonElement>(FIRST_ACTION)?.focus();
  }, [position]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node;
      if (wrapRef.current?.contains(target) || cardRef.current?.contains(target)) return;
      close();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.isComposing) return;
      // A pinned card owns Escape; a hover preview closes but lets the key reach other handlers.
      if (pinned) {
        e.preventDefault();
        e.stopPropagation();
      }
      if (cardRef.current?.contains(document.activeElement)) triggerRef.current?.focus();
      close();
    };
    // Focus landing elsewhere means another surface took over (a modal opened by shortcut, say):
    // step aside so the card neither sits on top of it nor swallows its Escape.
    const onFocusIn = (e: FocusEvent) => {
      const target = e.target as Node;
      if (wrapRef.current?.contains(target) || cardRef.current?.contains(target)) return;
      close();
    };
    window.addEventListener('focusin', onFocusIn);
    window.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('resize', close);
    return () => {
      window.removeEventListener('focusin', onFocusIn);
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('resize', close);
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
    if (open && !pinned && !openingAgentNetSettings) {
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null;
        setOpen(false);
      }, HOVER_CLOSE_DELAY_MS);
    }
  };

  const handleTriggerClick = (e: ReactMouseEvent<HTMLButtonElement>) => {
    clearTimer();
    if (open && pinned) {
      close();
    } else {
      // `detail` is 0 for Enter/Space. The card is portaled to the end of the body, so without
      // this the next Tab would leave the header instead of reaching the card's actions.
      if (e.detail === 0) {
        const firstAction = cardRef.current?.querySelector<HTMLButtonElement>(FIRST_ACTION);
        if (firstAction) firstAction.focus();
        else focusCardOnOpenRef.current = true;
      }
      setOpen(true);
      setPinned(true);
    }
  };

  const stateKind = checking ? null : device ? runnerStateKind(device) : online ? null : 'offline';
  const stateLabel = checking
    ? t('status.transport.connecting')
    : stateKind
      ? t(RUNNER_STATE_LABEL_KEY[stateKind])
      : t('status.devices.groupOnline');
  const lastSeen = !checking && device && !device.online ? formatLastSeenKey(device.lastSeenAt) : null;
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
        ref={triggerRef}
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
        <span className={`nara-dot ${online ? 'online' : checking ? 'pulsing' : ''}`} />
        {!compact && <span className="nara-device-trigger-name">{name}</span>}
      </button>

      {open &&
        position &&
        createPortal(
          <div
            ref={cardRef}
            id={cardId}
            className="nara-device-pop"
            role="dialog"
            aria-label={triggerLabel}
            style={position}
            onPointerEnter={handlePointerEnter}
            onPointerLeave={handlePointerLeave}
          >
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
                    onOpenStatus('devices');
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
                      className={`nara-dot ${stateKind === 'busy' ? 'busy pulsing' : checking ? 'pulsing' : 'online'}`}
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
              {device?.online && device.rttMs != null && (
                <span className="nara-device-telemetry">
                  <LatencyBars rttMs={device.rttMs} online={true} />
                  <span className="nara-device-rtt">{Math.round(device.rttMs)} ms</span>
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

            {routeKind === 'link' && agentNetPromptMode !== 'hidden' && (
              onOpenAgentNetSettings ? (
                <button
                  type="button"
                  className="nara-device-pop-upgrade"
                  disabled={openingAgentNetSettings}
                  aria-busy={openingAgentNetSettings}
                  title={t(
                    agentNetPromptMode === 'update'
                      ? 'agentNetPrompt.updateBanner'
                      : 'agentNetPrompt.banner',
                  )}
                  onClick={() => {
                    const session = openSessionRef.current;
                    setPinned(true);
                    void Promise.resolve(onOpenAgentNetSettings()).finally(() => {
                      if (mountedRef.current && openSessionRef.current === session) {
                        if (cardRef.current?.contains(document.activeElement)) {
                          triggerRef.current?.focus();
                        }
                        close();
                      }
                    });
                  }}
                >
                  <ShieldCheck size={12} className="nara-agent-net-shield" aria-hidden="true" />
                  <span>
                    {openingAgentNetSettings
                      ? t('agentNetPrompt.openingSettings')
                      : t('agentNetPrompt.hint')}
                  </span>
                  {openingAgentNetSettings ? (
                    <Loader2 size={11} className="nara-spin nara-device-upgrade-arrow" aria-hidden="true" />
                  ) : (
                    <ArrowUpRight size={11} className="nara-device-upgrade-arrow" aria-hidden="true" />
                  )}
                </button>
              ) : (
                <div
                  className="nara-device-pop-upgrade is-static"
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

            {hasSyncError && (
              <button
                type="button"
                className="nara-device-pop-error"
                disabled={!onOpenStatus}
                onClick={() => {
                  close();
                  onOpenStatus?.('sync');
                }}
              >
                <AlertTriangle size={12} aria-hidden="true" />
                <span>
                  {t('status.tab.sync')} · {t('status.tab.errCount', { count: 1 })}
                </span>
              </button>
            )}
          </div>,
          document.body,
        )}
    </div>
  );
}
