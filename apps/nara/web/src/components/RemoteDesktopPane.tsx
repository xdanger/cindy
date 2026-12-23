/**
 * A device's screen inside a thread tab, operated with this browser's mouse and keyboard.
 *
 * The picture and its input handling are the viewer shared with Desktop and Mobile
 * (`@cindy/maker-shared/remote-desktop-viewer`), which finds the elements below by id; this
 * file only gives it a place to draw and shows what the connection is doing.
 */
import { useCallback, useEffect, useRef, useState, type MutableRefObject } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  BringToFront,
  Cloud,
  Command,
  Eye,
  EyeOff,
  Focus,
  Hand,
  Images,
  Keyboard,
  Maximize,
  Minimize,
  MousePointer2,
  RotateCw,
  Zap,
} from 'lucide-react';
import { api } from '../api';
import { useI18n, type MessageKey } from '../i18n';
import {
  NaraDesktopViewer,
  leavingStop,
  type ViewerFailure,
  type ViewerResume,
  type ViewerSnapshot,
} from '../remoteDesktop/viewerController';
import { DESKTOP_KEY_CODES } from '@cindy/device-link';
import { keyOfCharacter, keyTap, keyTargetOf, textInput } from '../remoteDesktop/extraKeys';
import { browserDesktopPlatform, remoteModifiers } from '../remoteDesktop/keyMapping';
import { RemoteDesktopTouchSurface } from '../remoteDesktop/touchSurface';
import { LatencyBars } from './deviceVisuals';
import { RemoteDesktopExtraKeys } from './RemoteDesktopExtraKeys';

const FAILURE_KEYS: Record<ViewerFailure, MessageKey> = {
  lockScreenServiceRequired: 'remoteDesktop.error.lockScreenServiceRequired',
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

const COARSE_POINTER_QUERY = '(any-pointer: coarse)';
const EXTRA_KEYS_STORAGE_KEY = 'nara:rd-extra-keys';
const TRACKPAD_STORAGE_KEY = 'nara:rd-trackpad';
const privacyScreenStorageKey = (deviceId: string) => `nara:rd-privacy-screen:${encodeURIComponent(deviceId)}`;
const swapCmdCtrlStorageKey = (deviceId: string) => `nara:rd-swap-cmd-ctrl:${encodeURIComponent(deviceId)}`;
const PASTE_PACE_MS = 120;
const UNLOAD_CANCELLED_MS = 3000;
const PASTE_DENIED_MS = 2500;
const MOVE_FAILED_MS = 3500;
const FORWARDED_KEYS: ReadonlySet<string> = new Set(DESKTOP_KEY_CODES);
const MODIFIER_KEY = /^(Shift|Control|Alt|Meta)(Left|Right)$/;

function chorded(event: KeyboardEvent): boolean {
  return event.ctrlKey || event.metaKey || event.altKey;
}

function hasCoarsePointer(): boolean {
  return typeof window !== 'undefined' && window.matchMedia?.(COARSE_POINTER_QUERY).matches === true;
}

function readFlag(key: string): boolean | null {
  try {
    const stored = window.localStorage.getItem(key);
    return stored === 'true' ? true : stored === 'false' ? false : null;
  } catch {
    return null;
  }
}

function writeFlag(key: string, value: boolean): void {
  try {
    window.localStorage.setItem(key, String(value));
  } catch {
    return;
  }
}

type KeptResume = { deviceId: string; handoff?: string; resume: ViewerResume };

function leaveKept(ref: MutableRefObject<KeptResume | null>): void {
  const kept = ref.current;
  ref.current = null;
  if (kept) void api.remoteDesktopRequest(kept.deviceId, leavingStop(kept.resume)).catch(() => {});
}

function isApplePlatform(): boolean {
  return typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform);
}

export function RemoteDesktopPane({
  deviceId,
  online,
  active,
  linkDirect,
  handoff,
}: {
  deviceId: string;
  online: boolean;
  linkDirect: boolean;
  /** In front: a pane behind another one pauses the picture and lets go of the keys. */
  active: boolean;
  handoff?: string;
}) {
  const { t } = useI18n();
  const paneRef = useRef<HTMLDivElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const viewerRef = useRef<NaraDesktopViewer | null>(null);
  const [state, setState] = useState<ViewerSnapshot | null>(null);
  const [fullscreen, setFullscreen] = useState(false);
  const surfaceRef = useRef<RemoteDesktopTouchSurface | null>(null);
  const linkDirectRef = useRef(linkDirect);
  linkDirectRef.current = linkDirect;
  const onlineRef = useRef(online);
  onlineRef.current = online;
  const deviceIdRef = useRef(deviceId);
  deviceIdRef.current = deviceId;
  const handoffRef = useRef(handoff);
  handoffRef.current = handoff;
  const [pageShows, setPageShows] = useState(0);
  const resumeRef = useRef<KeptResume | null>(null);
  const followWindowRef = useRef<{ deviceId: string; handoff?: string; followWindow: boolean } | null>(null);
  const [coarse, setCoarse] = useState(hasCoarsePointer);
  const [extraKeys, setExtraKeys] = useState(() => readFlag(EXTRA_KEYS_STORAGE_KEY) ?? hasCoarsePointer());
  const [trackpad, setTrackpad] = useState(() => readFlag(TRACKPAD_STORAGE_KEY) ?? true);
  const [keyboardOpen, setKeyboardOpen] = useState(false);
  const [sticky, setSticky] = useState<readonly string[]>([]);
  const [pasteDenied, setPasteDenied] = useState(false);
  const [moveFailed, setMoveFailed] = useState(false);
  const pasteTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const moveFailedTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pasteBusy = useRef(false);
  const physicalModifiers = useRef(new Set<string>());
  const swapRef = useRef(false);
  const controllingRef = useRef(false);
  const inputStatusRef = useRef<string | null>(null);
  const trackpadRef = useRef(trackpad);
  const keyboardOpenRef = useRef(keyboardOpen);
  const stickyRef = useRef(sticky);
  trackpadRef.current = trackpad;
  keyboardOpenRef.current = keyboardOpen;
  stickyRef.current = sticky;

  const clearMoveFailed = useCallback(() => {
    if (moveFailedTimer.current !== null) clearTimeout(moveFailedTimer.current);
    moveFailedTimer.current = null;
    setMoveFailed(false);
  }, []);

  const remoteHeld = useCallback(() => remoteModifiers(physicalModifiers.current, swapRef.current), []);

  const syncRemoteKeys = useCallback((controlling: boolean, swap: boolean, status: string | null) => {
    const fellBack = status !== 'live' && inputStatusRef.current !== status;
    if (!controlling || swapRef.current !== swap || fellBack) {
      physicalModifiers.current.clear();
    }
    inputStatusRef.current = status;
    controllingRef.current = controlling;
    swapRef.current = swap;
  }, []);

  const tapKey = useCallback((code: string, modifiers: readonly string[]) => {
    viewerRef.current?.inject(keyTap(code, [...stickyRef.current, ...modifiers], remoteHeld()));
    setSticky([]);
  }, [remoteHeld]);

  useEffect(() => {
    const held = physicalModifiers.current;
    const track = (event: KeyboardEvent) => {
      if (!MODIFIER_KEY.test(event.code)) return;
      const code = event.code.replace(/Right$/, 'Left');
      if (event.type !== 'keydown') held.delete(code);
      else if (controllingRef.current && takesRemoteKeys(document.activeElement)) held.add(code);
    };
    const takesRemoteKeys = (target: EventTarget | null) =>
      target instanceof HTMLElement &&
      target.id === 'stage' &&
      rootRef.current?.contains(target) === true;
    const forget = () => held.clear();
    const leave = (event: FocusEvent) => {
      if (takesRemoteKeys(event.target) && !takesRemoteKeys(event.relatedTarget)) held.clear();
    };
    document.addEventListener('keydown', track, true);
    document.addEventListener('keyup', track, true);
    const stage = rootRef.current?.querySelector('#stage');
    const resized = stage && typeof ResizeObserver === 'function' ? new ResizeObserver(forget) : null;
    if (stage) resized?.observe(stage);
    document.addEventListener('focusout', leave, true);
    window.addEventListener('blur', forget);
    return () => {
      document.removeEventListener('keydown', track, true);
      document.removeEventListener('keyup', track, true);
      resized?.disconnect();
      document.removeEventListener('focusout', leave, true);
      window.removeEventListener('blur', forget);
      held.clear();
    };
  }, []);

  useEffect(() => {
    if (resumeRef.current?.deviceId !== deviceId || resumeRef.current?.handoff !== handoff) {
      leaveKept(resumeRef);
    }
    if (followWindowRef.current?.deviceId !== deviceId || followWindowRef.current?.handoff !== handoff) {
      followWindowRef.current = null;
    }
    const root = rootRef.current;
    if (!root || !online) return;
    const resume = resumeRef.current?.resume;
    resumeRef.current = null;
    const savedFollowWindow = followWindowRef.current?.followWindow;
    followWindowRef.current =
      savedFollowWindow !== undefined ? { deviceId, handoff, followWindow: savedFollowWindow } : null;
    const viewer = new NaraDesktopViewer(
      {
        request: (request) => api.remoteDesktopRequest(deviceId, request),
        ice: () => api.remoteDesktopIce(deviceId),
      },
      root,
      (next) => {
        followWindowRef.current = { deviceId, handoff, followWindow: next.followWindow };
        syncRemoteKeys(next.controlling, next.swapCmdCtrl === true, next.status);
        setState(next);
      },
      {
        macKeyboard: isApplePlatform(),
        linkDirect: linkDirectRef.current,
        privacyScreen: readFlag(privacyScreenStorageKey(deviceId)) ?? true,
        viewerPlatform: browserDesktopPlatform(),
        swapCmdCtrl: readFlag(swapCmdCtrlStorageKey(deviceId)) ?? true,
        resume,
        ...(savedFollowWindow !== undefined ? { followWindow: savedFollowWindow } : {}),
        ...(handoff ? { handoff } : {}),
      },
    );
    viewerRef.current = viewer;
    const keyboardInput = root.querySelector<HTMLTextAreaElement>('#keyboard-input');
    const surface = new RemoteDesktopTouchSurface(root, {
      inject: (events) => viewer.inject(events),
      trackpad: () => trackpadRef.current,
      keyboardOpen: () => keyboardOpenRef.current,
      refocusKeyboard: () => keyboardInput?.focus({ preventScroll: true }),
    });
    surfaceRef.current = surface;
    const onFocus = (event: FocusEvent) => {
      if (event.target === keyboardInput) setKeyboardOpen(true);
    };
    const onBlur = (event: FocusEvent) => {
      if (event.target === keyboardInput) setKeyboardOpen(false);
    };
    const onBeforeInput = (event: InputEvent) => {
      const held = stickyRef.current;
      if (event.target !== keyboardInput || held.length === 0 || event.isComposing) return;
      const key =
        event.inputType === 'deleteContentBackward'
          ? { code: 'Backspace', modifiers: [] }
          : event.inputType === 'insertLineBreak' || event.inputType === 'insertParagraph'
            ? { code: 'Enter', modifiers: [] }
            : event.inputType === 'insertText' && event.data
              ? keyOfCharacter(event.data)
              : null;
      if (key === null) {
        if (event.inputType.startsWith('insert') && event.data) setSticky([]);
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      viewer.inject(keyTap(key.code, [...held, ...key.modifiers], remoteHeld()));
      setSticky([]);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      const held = stickyRef.current;
      if (
        event.target !== keyboardInput ||
        held.length === 0 ||
        event.isComposing ||
        (event.ctrlKey && event.altKey && event.code === 'Escape') ||
        (!chorded(event) && (event.key.length === 1 || event.code === 'Backspace' || event.code === 'Enter')) ||
        MODIFIER_KEY.test(event.code) ||
        !FORWARDED_KEYS.has(event.code)
      )
        return;
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) viewer.inject(keyTap(event.code, held, remoteHeld()));
      setSticky([]);
    };
    const onCompositionEnd = (event: CompositionEvent) => {
      const held = stickyRef.current;
      if (event.target !== keyboardInput || held.length === 0 || !keyboardInput) return;
      const key = [...event.data].length === 1 ? keyOfCharacter(event.data) : null;
      if (key === null) {
        if (event.data) setSticky([]);
        return;
      }
      keyboardInput.value = '\u200b';
      viewer.inject(keyTap(key.code, [...held, ...key.modifiers], remoteHeld()));
      setSticky([]);
    };
    root.addEventListener('keydown', onKeyDown, true);
    root.addEventListener('compositionend', onCompositionEnd, true);
    root.addEventListener('focusin', onFocus);
    root.addEventListener('focusout', onBlur);
    root.addEventListener('beforeinput', onBeforeInput, true);
    return () => {
      root.removeEventListener('keydown', onKeyDown, true);
      root.removeEventListener('compositionend', onCompositionEnd, true);
      if (pasteTimer.current !== null) clearTimeout(pasteTimer.current);
      pasteTimer.current = null;
      pasteBusy.current = false;
      root.removeEventListener('focusin', onFocus);
      root.removeEventListener('focusout', onBlur);
      root.removeEventListener('beforeinput', onBeforeInput, true);
      surfaceRef.current = null;
      surface.dispose();
      viewerRef.current = null;
      syncRemoteKeys(false, false, null);
      const leaving =
        onlineRef.current || deviceIdRef.current !== deviceId || handoffRef.current !== handoff;
      const kept = viewer.dispose(leaving);
      resumeRef.current = kept ? { deviceId, handoff, resume: kept } : null;
      if (leaving) {
        followWindowRef.current = null;
      } else if (kept?.followWindow !== undefined) {
        followWindowRef.current = { deviceId, handoff, followWindow: kept.followWindow };
      }
      setState(null);
      setKeyboardOpen(false);
      setSticky([]);
    };
  }, [deviceId, handoff, online, pageShows, remoteHeld, syncRemoteKeys]);

  useEffect(() => {
    let stayed: ReturnType<typeof setTimeout> | null = null;
    const settle = () => {
      if (stayed !== null) clearTimeout(stayed);
      stayed = null;
    };
    const unloading = () => {
      viewerRef.current?.dispose();
      leaveKept(resumeRef);
      followWindowRef.current = null;
      settle();
      stayed = setTimeout(() => {
        stayed = null;
        setPageShows((count) => count + 1);
      }, UNLOAD_CANCELLED_MS);
    };
    const hide = () => {
      settle();
      viewerRef.current?.dispose();
      leaveKept(resumeRef);
      followWindowRef.current = null;
    };
    const show = (event: PageTransitionEvent) => {
      if (event.persisted) setPageShows((count) => count + 1);
    };
    window.addEventListener('beforeunload', unloading, true);
    window.addEventListener('pagehide', hide, true);
    window.addEventListener('pageshow', show);
    return () => {
      settle();
      leaveKept(resumeRef);
      followWindowRef.current = null;
      window.removeEventListener('beforeunload', unloading, true);
      window.removeEventListener('pagehide', hide, true);
      window.removeEventListener('pageshow', show);
    };
  }, []);

  useEffect(() => {
    viewerRef.current?.setLinkDirect(linkDirect);
  }, [linkDirect, deviceId, online]);

  const controlling = state?.controlling === true;
  useEffect(() => {
    surfaceRef.current?.setEnabled(controlling && active);
    if (!controlling) setSticky([]);
  }, [controlling, active, deviceId, online]);

  useEffect(() => {
    surfaceRef.current?.modeChanged();
  }, [trackpad]);

  useEffect(() => {
    const media = window.matchMedia?.(COARSE_POINTER_QUERY);
    if (!media) return;
    const sync = () => setCoarse(media.matches);
    media.addEventListener('change', sync);
    return () => media.removeEventListener('change', sync);
  }, []);

  useEffect(() => {
    const sync = () => viewerRef.current?.setHidden(!active || document.visibilityState === 'hidden');
    sync();
    document.addEventListener('visibilitychange', sync);
    return () => document.removeEventListener('visibilitychange', sync);
  }, [active, deviceId, online, pageShows]);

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

  useEffect(() => {
    clearMoveFailed();
    return clearMoveFailed;
  }, [clearMoveFailed, deviceId, handoff, online, state?.displayId, state?.windowTarget]);

  const toggleFullscreen = () => {
    if (document.fullscreenElement) void document.exitFullscreen().catch(() => {});
    else void paneRef.current?.requestFullscreen?.().catch(() => {});
  };

  const displays = handoff ? [] : (state?.caps?.displays ?? []);
  const canFollowWindow = displays.length > 1 && state?.caps?.windowDisplay === true;
  const followWindow = state?.followWindow !== false;
  const displayBusy = state?.controlPending === true || state?.waitingForDisplay === true;
  const targetDisplayIndex =
    canFollowWindow && state?.windowTarget
      ? displays.findIndex((display) => display.id === state.windowTarget)
      : -1;
  const targetDisplay = targetDisplayIndex >= 0 ? displays[targetDisplayIndex] : null;
  const targetDisplayName = targetDisplay
    ? targetDisplay.name || t('remoteDesktop.display', { index: targetDisplayIndex + 1 })
    : '';
  const waiting = online && (!state || !state.ready || state.status === 'reconnecting');
  const notice = !online
    ? t('remoteDesktop.offline')
    : state?.error
      ? t(FAILURE_KEYS[state.error])
      : waiting
        ? t(state?.status === 'reconnecting' ? 'remoteDesktop.reconnecting' : 'remoteDesktop.connecting')
        : null;
  const showWindowBanner =
    !notice &&
    canFollowWindow &&
    state?.controlling === true &&
    (targetDisplay !== null || moveFailed);
  const moveWindowHere = () => {
    const viewer = viewerRef.current;
    if (!viewer || state?.moveWindowPending) return;
    clearMoveFailed();
    void viewer.moveWindowHere().then((result) => {
      if (viewerRef.current !== viewer || result !== 'failed') return;
      setMoveFailed(true);
      moveFailedTimer.current = setTimeout(() => {
        moveFailedTimer.current = null;
        setMoveFailed(false);
      }, MOVE_FAILED_MS);
    });
  };
  const canTakeOver =
    state?.error === 'connectionBusy' &&
    !handoff &&
    state?.caps?.connectionTakeover === true;
  const retryLabel = t(canTakeOver ? 'remoteDesktop.takeOver' : 'remoteDesktop.retry');
  const fullscreenLabel = t(fullscreen ? 'remoteDesktop.exitFullscreen' : 'remoteDesktop.fullscreen');
  const toggleExtraKeys = () => {
    writeFlag(EXTRA_KEYS_STORAGE_KEY, !extraKeys);
    setExtraKeys(!extraKeys);
  };
  const privacyScreen = state?.privacyScreen === true;
  const privacyUnconfirmed = state?.privacy === 'pending';
  const privacyBusy = privacyUnconfirmed && !state?.error;
  const privacyLabel = t(
    state?.privacy === 'failed'
      ? 'remoteDesktop.privacyFailed'
      : privacyScreen && privacyUnconfirmed
        ? 'remoteDesktop.privacyPending'
        : 'remoteDesktop.privacyScreen',
  );
  const togglePrivacyScreen = () => {
    writeFlag(privacyScreenStorageKey(deviceId), !privacyScreen);
    viewerRef.current?.setPrivacyScreen(!privacyScreen);
  };
  const swapCmdCtrl = state?.swapCmdCtrl ?? null;
  const toggleSwapCmdCtrl = () => {
    writeFlag(swapCmdCtrlStorageKey(deviceId), !swapCmdCtrl);
    viewerRef.current?.setSwapCmdCtrl(!swapCmdCtrl);
  };
  const toggleTrackpad = () => {
    writeFlag(TRACKPAD_STORAGE_KEY, !trackpad);
    setTrackpad(!trackpad);
  };
  const canPaste = typeof navigator !== 'undefined' && typeof navigator.clipboard?.readText === 'function';
  const paste = () => {
    const viewer = viewerRef.current;
    if (!viewer || pasteBusy.current) return;
    pasteBusy.current = true;
    void navigator.clipboard.readText().then(
      (text) => {
        const pieces = textInput(text);
        const send = () => {
          pasteTimer.current = null;
          if (viewerRef.current === viewer && !viewer.inputIdle()) {
            pasteTimer.current = setTimeout(send, PASTE_PACE_MS);
            return;
          }
          const piece = pieces[0];
          const sent = piece !== undefined && viewerRef.current === viewer && viewer.inject([piece]);
          if (sent) pieces.shift();
          if (sent && pieces.length > 0) {
            pasteTimer.current = setTimeout(send, PASTE_PACE_MS);
          } else pasteBusy.current = false;
        };
        send();
      },
      () => {
        setPasteDenied(true);
        pasteTimer.current = setTimeout(() => {
          pasteTimer.current = null;
          pasteBusy.current = false;
          setPasteDenied(false);
        }, PASTE_DENIED_MS);
      },
    );
  };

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
              {(state.transport === 'direct' || state.transport === 'relay') && (
                <span className={`nara-rd-route${state.transport === 'direct' ? ' is-direct' : ''}`}>
                  {state.transport === 'direct' ? (
                    <Zap size={11} aria-hidden="true" />
                  ) : (
                    <Cloud size={11} aria-hidden="true" />
                  )}
                  <span>
                    {t(state.transport === 'direct' ? 'status.devices.routeDirect' : 'status.devices.routeRelay')}
                  </span>
                </span>
              )}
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
              onClick={() => {
                clearMoveFailed();
                viewerRef.current?.selectDisplay(display.id);
              }}
            >
              {index + 1}
            </button>
          ))}
        {canFollowWindow && (
          <button
            type="button"
            className={`nara-icon-btn nara-rd-display nara-rd-follow${followWindow ? ' on' : ''}${
              displayBusy ? ' is-busy' : ''
            }`}
            aria-pressed={followWindow}
            aria-busy={displayBusy}
            title={t('remoteDesktop.followWindow')}
            aria-label={t('remoteDesktop.followWindow')}
            onClick={() => {
              clearMoveFailed();
              viewerRef.current?.setFollowWindow(!followWindow);
            }}
          >
            <Focus size={14} />
          </button>
        )}
        {state?.caps?.privacyScreen === true && (
          <button
            type="button"
            className={`nara-icon-btn nara-rd-display nara-rd-privacy${privacyScreen ? ' on' : ''}${
              state.privacy === 'failed'
                ? ' is-failed'
                : privacyBusy
                  ? ' is-pending'
                  : privacyUnconfirmed
                    ? ' is-unconfirmed'
                    : ''
            }`}
            aria-pressed={privacyScreen}
            aria-busy={privacyBusy}
            title={privacyLabel}
            aria-label={privacyLabel}
            onClick={togglePrivacyScreen}
          >
            {state.privacy === 'failed' ? (
              <AlertTriangle size={14} />
            ) : privacyScreen ? (
              <EyeOff size={14} />
            ) : (
              <Eye size={14} />
            )}
          </button>
        )}
        {swapCmdCtrl !== null && (
          <button
            type="button"
            className={`nara-icon-btn nara-rd-display nara-rd-swap${swapCmdCtrl ? ' on' : ''}`}
            aria-pressed={swapCmdCtrl}
            title={t('remoteDesktop.swapCmdCtrl')}
            aria-label={t('remoteDesktop.swapCmdCtrl')}
            onMouseDown={(event) => event.preventDefault()}
            onClick={toggleSwapCmdCtrl}
          >
            <Command size={14} />
          </button>
        )}
        {coarse && (
          <button
            type="button"
            className={`nara-icon-btn nara-rd-display${trackpad ? ' on' : ''}`}
            aria-pressed={trackpad}
            title={t('remoteDesktop.trackpad')}
            aria-label={t('remoteDesktop.trackpad')}
            onClick={toggleTrackpad}
          >
            {trackpad ? <MousePointer2 size={14} /> : <Hand size={14} />}
          </button>
        )}
        <button
          type="button"
          className={`nara-icon-btn nara-rd-display${extraKeys ? ' on' : ''}`}
          aria-pressed={extraKeys}
          title={t('remoteDesktop.extraKeys')}
          aria-label={t('remoteDesktop.extraKeys')}
          onClick={toggleExtraKeys}
        >
          <Keyboard size={14} />
        </button>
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
        <div className="nara-sr-only" role="status" aria-live="polite" aria-atomic="true">
          {!showWindowBanner
            ? ''
            : moveFailed
              ? t('remoteDesktop.moveWindowFailed')
              : targetDisplay
                ? t('remoteDesktop.windowOnDisplay', { display: targetDisplayName })
                : ''}
        </div>
        {showWindowBanner && (
          <div className={`nara-rd-window-banner${moveFailed ? ' is-warn' : ''}`}>
            {moveFailed ? (
              <>
                <span className="nara-rd-window-status">
                  <AlertTriangle size={13} aria-hidden="true" />
                  <span className="nara-rd-window-label">{t('remoteDesktop.moveWindowFailed')}</span>
                </span>
                {targetDisplay && (
                  <>
                    <span className="nara-rd-window-sep" aria-hidden="true" />
                    <button
                      type="button"
                      className="nara-rd-window-btn nara-rd-window-jump"
                      disabled={displayBusy}
                      title={t('remoteDesktop.switchToDisplay', { display: targetDisplayName })}
                      aria-label={t('remoteDesktop.switchToDisplay', { display: targetDisplayName })}
                      onClick={() => {
                        clearMoveFailed();
                        viewerRef.current?.selectDisplay(targetDisplay.id);
                      }}
                    >
                      <span className="nara-rd-window-label">{targetDisplayName}</span>
                      <ArrowRight size={13} aria-hidden="true" />
                    </button>
                  </>
                )}
              </>
            ) : (
              targetDisplay && (
                <>
                  <button
                    type="button"
                    className="nara-rd-window-btn nara-rd-window-jump"
                    disabled={displayBusy || state?.moveWindowPending === true}
                    title={t('remoteDesktop.switchToDisplay', { display: targetDisplayName })}
                    onClick={() => viewerRef.current?.selectDisplay(targetDisplay.id)}
                  >
                    <span className="nara-rd-window-label">
                      {t('remoteDesktop.windowOnDisplay', { display: targetDisplayName })}
                    </span>
                    <ArrowRight size={13} aria-hidden="true" />
                  </button>
                  <span className="nara-rd-window-sep" aria-hidden="true" />
                  <button
                    type="button"
                    className={`nara-rd-window-btn nara-rd-window-move${
                      state?.moveWindowPending ? ' is-busy' : ''
                    }`}
                    disabled={displayBusy || state?.moveWindowPending === true}
                    aria-busy={state?.moveWindowPending === true}
                    title={t('remoteDesktop.moveWindowHere')}
                    aria-label={t('remoteDesktop.moveWindowHere')}
                    onClick={moveWindowHere}
                  >
                    <BringToFront size={13} aria-hidden="true" />
                    <span>{t('remoteDesktop.moveWindowHereShort')}</span>
                  </button>
                </>
              )
            )}
          </div>
        )}
      </div>
      {extraKeys && online && (
        <RemoteDesktopExtraKeys
          target={keyTargetOf(state?.caps?.platform)}
          ready={controlling}
          keyboardOpen={keyboardOpen}
          sticky={sticky}
          onToggleKeyboard={() => viewerRef.current?.setKeyboard(!keyboardOpenRef.current)}
          onToggleSticky={(code) =>
            setSticky((held) => (held.includes(code) ? held.filter((item) => item !== code) : [...held, code]))
          }
          onTapKey={tapKey}
          onPaste={canPaste ? paste : null}
          pasteDenied={pasteDenied}
        />
      )}
    </div>
  );
}
