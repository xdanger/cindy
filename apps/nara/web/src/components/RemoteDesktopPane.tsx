/**
 * A device's screen inside a thread tab, operated with this browser's mouse and keyboard.
 *
 * The picture and its input handling are the viewer shared with Desktop and Mobile
 * (`@cindy/maker-shared/remote-desktop-viewer`), which finds the elements below by id; this
 * file only gives it a place to draw and shows what the connection is doing.
 */
import { useEffect, useRef, useState } from 'react';
import { Images, Maximize, Minimize, RotateCw } from 'lucide-react';
import { api } from '../api';
import { useI18n, type MessageKey } from '../i18n';
import {
  NaraDesktopViewer,
  type ViewerFailure,
  type ViewerSnapshot,
} from '../remoteDesktop/viewerController';
import { LatencyBars } from './deviceVisuals';

const FAILURE_KEYS: Record<ViewerFailure, MessageKey> = {
  inputUnsupported: 'remoteDesktop.error.inputUnsupported',
  idleDisconnected: 'remoteDesktop.error.idleDisconnected',
  connectionTimeout: 'remoteDesktop.error.connectionTimeout',
  accessRevoked: 'remoteDesktop.error.accessRevoked',
  remoteDisabled: 'remoteDesktop.error.remoteDisabled',
  connectionBusy: 'remoteDesktop.error.connectionBusy',
  upgrade: 'remoteDesktop.error.upgrade',
  disabled: 'remoteDesktop.error.disabled',
  permissionHint: 'remoteDesktop.error.permissionHint',
  controlUnavailable: 'remoteDesktop.error.controlUnavailable',
  disconnected: 'remoteDesktop.error.disconnected',
};

/** Chromium only: lets a full-screen page receive Esc and the system shortcuts. */
type KeyboardLock = { lock?: () => Promise<void>; unlock?: () => void };

function isApplePlatform(): boolean {
  return typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform);
}

export function RemoteDesktopPane({
  deviceId,
  online,
  active,
}: {
  deviceId: string;
  online: boolean;
  /** In front: a pane behind another one pauses the picture and lets go of the keys. */
  active: boolean;
}) {
  const { t } = useI18n();
  const paneRef = useRef<HTMLDivElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const viewerRef = useRef<NaraDesktopViewer | null>(null);
  const [state, setState] = useState<ViewerSnapshot | null>(null);
  const [fullscreen, setFullscreen] = useState(false);

  useEffect(() => {
    const root = rootRef.current;
    if (!root || !online) return;
    const viewer = new NaraDesktopViewer(
      {
        request: (request) => api.remoteDesktopRequest(deviceId, request),
        ice: () => api.remoteDesktopIce(deviceId),
      },
      root,
      setState,
      { macKeyboard: isApplePlatform() },
    );
    viewerRef.current = viewer;
    return () => {
      viewerRef.current = null;
      viewer.dispose();
      setState(null);
    };
  }, [deviceId, online]);

  useEffect(() => {
    const sync = () => viewerRef.current?.setHidden(!active || document.visibilityState === 'hidden');
    sync();
    document.addEventListener('visibilitychange', sync);
    return () => document.removeEventListener('visibilitychange', sync);
  }, [active, deviceId, online]);

  useEffect(() => {
    const onChange = () => {
      const on = document.fullscreenElement === paneRef.current && paneRef.current !== null;
      setFullscreen(on);
      const keyboard = (navigator as Navigator & { keyboard?: KeyboardLock }).keyboard;
      if (on) void keyboard?.lock?.().catch(() => {});
      else keyboard?.unlock?.();
    };
    document.addEventListener('fullscreenchange', onChange);
    return () => document.removeEventListener('fullscreenchange', onChange);
  }, []);

  const toggleFullscreen = () => {
    if (document.fullscreenElement) void document.exitFullscreen().catch(() => {});
    else void paneRef.current?.requestFullscreen?.().catch(() => {});
  };

  const displays = state?.caps?.displays ?? [];
  const waiting = online && (!state || !state.ready || state.status === 'reconnecting');
  const notice = !online
    ? t('remoteDesktop.offline')
    : state?.error
      ? t(FAILURE_KEYS[state.error])
      : waiting
        ? t(state?.status === 'reconnecting' ? 'remoteDesktop.reconnecting' : 'remoteDesktop.connecting')
        : null;
  const retryLabel = t(state?.error === 'connectionBusy' ? 'remoteDesktop.takeOver' : 'remoteDesktop.retry');
  const fullscreenLabel = t(fullscreen ? 'remoteDesktop.exitFullscreen' : 'remoteDesktop.fullscreen');

  return (
    <div ref={paneRef} className="nara-rd">
      <div className="nara-rd-bar">
        {state?.ready &&
          (state.transport === 'screenshots' ? (
            <span
              className="nara-rd-link"
              role="img"
              title={t('remoteDesktop.compatibility')}
              aria-label={t('remoteDesktop.compatibility')}
            >
              <Images size={14} />
            </span>
          ) : (
            <span className="nara-rd-link">
              <LatencyBars rttMs={state.latency} online />
              {state.latency !== null && <span className="nara-rd-latency">{state.latency} ms</span>}
            </span>
          ))}
        <span className="nara-rd-bar-space" />
        {displays.length > 1 &&
          displays.map((display, index) => (
            <button
              key={display.id}
              type="button"
              className={`nara-icon-btn nara-rd-display${display.id === state?.displayId ? ' on' : ''}`}
              aria-pressed={display.id === state?.displayId}
              title={display.name || t('remoteDesktop.display', { index: index + 1 })}
              aria-label={t('remoteDesktop.display', { index: index + 1 })}
              onClick={() => viewerRef.current?.selectDisplay(display.id)}
            >
              {index + 1}
            </button>
          ))}
        <button
          type="button"
          className="nara-icon-btn"
          title={fullscreenLabel}
          aria-label={fullscreenLabel}
          onClick={toggleFullscreen}
        >
          {fullscreen ? <Minimize size={14} /> : <Maximize size={14} />}
        </button>
      </div>
      <div ref={rootRef} className="nara-rd-content">
        <div
          id="stage"
          tabIndex={0}
          aria-label={t('thread.tab.remoteDesktop')}
          // Reached with Tab rather than a click: typing goes to the computer all the same.
          // Ctrl+Alt+Esc gives the keyboard back to this page.
          onFocus={(event) => {
            if (event.target.matches(':focus-visible')) viewerRef.current?.focusKeyboard();
          }}
        >
          <div id="bg" aria-hidden="true">
            <canvas id="bg-canvas" />
          </div>
          <img id="image" alt="" />
          <video id="video" autoPlay muted playsInline />
          <div id="cursor">
            <img id="cursor-image" alt="" />
          </div>
        </div>
        <textarea
          id="keyboard-input"
          autoCapitalize="off"
          autoComplete="off"
          autoCorrect="off"
          spellCheck={false}
          aria-label={t('thread.tab.remoteDesktop')}
        />
        <div id="mouse-buttons" hidden>
          <button type="button" id="mouse-left" />
          <button type="button" id="mouse-right" />
          <button type="button" id="mouse-wheel">
            <span id="mouse-wheel-grip" />
          </button>
        </div>
        {notice && (
          <div className="nara-rd-notice" role="status">
            {waiting && !state?.error && <span className="nara-working-light" aria-hidden="true" />}
            <span>{notice}</span>
            {state?.error && (
              <button
                type="button"
                className="nara-icon-btn"
                title={retryLabel}
                aria-label={retryLabel}
                onClick={() => viewerRef.current?.retry()}
              >
                <RotateCw size={14} />
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
