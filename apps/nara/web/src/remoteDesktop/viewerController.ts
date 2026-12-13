/**
 * Browser host of the shared remote desktop viewer: the third one, next to the Desktop viewer
 * window and Mobile.
 *
 * Follows `apps/desktop/src/renderer/features/remote-desktop/viewerController.ts`, with the
 * requests going straight to the device (there is no Main process in between). After merging
 * upstream, compare that file's connection, heartbeat, fallback and input handling with this one.
 * Left out on purpose: clipboard sync, saved passwords, remembered resolutions, window views and
 * plugin device screens.
 */
import {
  DESKTOP_KEY_CODES,
  REMOTE_DESKTOP_CONNECTION_TIMEOUT_MS,
  REMOTE_DESKTOP_DEFAULT_IDLE_MINUTES,
  REMOTE_DESKTOP_ICE_SERVERS,
  REMOTE_DESKTOP_MAX_FRAME_BYTES,
  REMOTE_DESKTOP_NETWORK,
  RemoteDesktopViewerMedia,
  RemoteDesktopViewerSession,
  isDesktopInput,
  remoteDesktopFailureKey,
  type DesktopInput,
  type DesktopVideoIceConfig,
  type RemoteDesktopCapabilities,
  type RemoteDesktopConnectionRoute,
  type RemoteDesktopLease,
  type RemoteDesktopRequest,
  type RemoteDesktopVideoSettings,
} from '@cindy/device-link';
import { mountRemoteDesktopViewer } from '@cindy/maker-shared/remote-desktop-viewer';

export interface RemoteDesktopTransport {
  request<T>(request: RemoteDesktopRequest): Promise<T>;
  ice(): Promise<DesktopVideoIceConfig>;
}

/** Why the picture is not there, in terms the pane has wording for; `null` while still trying. */
export type ViewerFailure =
  | 'lockScreenServiceRequired'
  | 'inputUnsupported'
  | 'idleDisconnected'
  | 'connectionTimeout'
  | 'accessRevoked'
  | 'remoteDisabled'
  | 'connectionBusy'
  | 'upgrade'
  | 'disabled'
  | 'permissionHint'
  | 'controlUnavailable'
  | 'disconnected';

export interface ViewerSnapshot {
  status: 'connecting' | 'reconnecting' | 'live' | 'compatibility';
  error: ViewerFailure | null;
  /** A picture is on screen. */
  ready: boolean;
  controlling: boolean;
  caps: RemoteDesktopCapabilities | null;
  displayId: string;
  transport: '' | 'video' | 'direct' | 'relay' | 'screenshots';
  latency: number | null;
  privacyScreen: boolean;
  privacy: 'pending' | 'applied' | 'failed';
}

const LOCK_ON_EXIT = false;

export interface ViewerResume {
  displayId: string;
  lease: string;
}

export function leavingStop(resume: ViewerResume): RemoteDesktopRequest {
  return { op: 'stop', lease: resume.lease, ...(LOCK_ON_EXIT ? { lockScreen: true } : {}) };
}

const VIEWER_FAILURES: ReadonlySet<string> = new Set<ViewerFailure>([
  'lockScreenServiceRequired',
  'inputUnsupported',
  'idleDisconnected',
  'connectionTimeout',
  'accessRevoked',
  'remoteDisabled',
  'connectionBusy',
  'upgrade',
  'disabled',
  'permissionHint',
  'controlUnavailable',
  'disconnected',
]);

export function videoRoute(
  linkDirect: boolean,
  directFailed: boolean,
  caps: Pick<RemoteDesktopCapabilities, 'iceTransportPolicy'> | null,
): RemoteDesktopConnectionRoute {
  return linkDirect && !directFailed && caps?.iceTransportPolicy === true ? 'direct' : 'auto';
}

const DIRECT_OFFER_RESEND_MS = 600;
const DIRECT_OFFER_EARLY_MS = 2000;
const PASSING_OFFER_REFUSALS = new Set([
  'DESKTOP_VIDEO_BUSY',
  'DESKTOP_VIDEO_STOPPED',
  'DESKTOP_VIDEO_UNAVAILABLE',
]);
const LOGGED_OFFER_CODES = new Set([
  ...PASSING_OFFER_REFUSALS,
  'DESKTOP_VIDEO_TIMEOUT',
  'DESKTOP_CAPTURE_PENDING',
  'DESKTOP_AUDIO_UNAVAILABLE',
  'DESKTOP_SCREEN_PERMISSION_REQUIRED',
  'DESKTOP_LOCK_SCREEN_SERVICE_REQUIRED',
  'DESKTOP_DISPLAY_MISSING',
  'DESKTOP_LEASE_EXPIRED',
  'DESKTOP_DISABLED',
  'DESKTOP_STOPPED',
  'DESKTOP_BUSY',
  'DESKTOP_UNAVAILABLE',
  'INVOKE_TIMEOUT',
]);
const LOGGED_ATTEMPT_REASONS = new Set([
  'host',
  'capture-pending',
  'answer',
  'answer-timeout',
  'candidates',
  'connect-timeout',
  'transport',
  'disconnected',
  'setup',
  'unsupported',
]);

export function directOfferResendable(
  route: RemoteDesktopConnectionRoute | null,
  error: unknown,
  elapsedMs: number,
): boolean {
  return (
    route === 'direct' &&
    elapsedMs <= DIRECT_OFFER_EARLY_MS &&
    (error as { deviceAnswered?: unknown } | null)?.deviceAnswered === true &&
    PASSING_OFFER_REFUSALS.has(remoteDesktopErrorCode(error))
  );
}

export function directRouteFailed(route: RemoteDesktopConnectionRoute | null, reason: unknown): boolean {
  return route === 'direct' && reason !== 'capture-pending';
}

const SETTINGS: RemoteDesktopVideoSettings = { fps: 30, quality: 'auto', audio: false };
const LEASE_ENDED = /DESKTOP_(LEASE_EXPIRED|STOPPED|IDLE_TIMEOUT)/;
const LEASE_SESSION_CLOSED = /\bdesktop lease session closed\b/i;
const RESUME_ENDED = /DESKTOP_(LEASE_EXPIRED|STOPPED|IDLE_TIMEOUT)|CHANNEL_NOT_ALLOWED/;
const CONNECTION_LOST = /DESKTOP_(CONNECTION_TIMEOUT|INPUT_(BUSY|UNAVAILABLE|TIMEOUT))/;
const HIDDEN_VIDEO_PAUSE_MS = 1500;

/**
 * The stable code of a failed request. A device reports its own refusals as an `IPC_ERROR` whose
 * message carries the code; link-level failures carry it in `code`.
 */
export function remoteDesktopErrorCode(error: unknown): string {
  const record = error && typeof error === 'object' ? (error as Record<string, unknown>) : null;
  const code = typeof record?.code === 'string' ? record.code : '';
  if (/^[A-Z][A-Z0-9_]{0,63}$/.test(code) && code !== 'IPC_ERROR' && code !== 'REMOTE_ERROR')
    return code;
  const message = typeof record?.message === 'string' ? record.message : '';
  const named = /\b(?:DESKTOP|CREDENTIAL|NATIVE_MEDIA)_[A-Z0-9_]+\b/.exec(message);
  if (named) return named[0];
  const plain = /\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/.exec(message.replace(/\[(?:IPC|REMOTE)_ERROR\]/g, ''));
  return plain ? plain[0] : 'DESKTOP_UNAVAILABLE';
}

function rawErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  const record = error && typeof error === 'object' ? (error as { message?: unknown }) : null;
  return typeof record?.message === 'string' ? record.message : '';
}

function wrapRequestError(error: unknown, code: string): Error {
  const wrapped = new Error(code);
  if (code === 'LINK_NOT_OPEN' && LEASE_SESSION_CLOSED.test(rawErrorMessage(error))) {
    return Object.assign(wrapped, { leaseSessionClosed: true });
  }
  return wrapped;
}

function isLeaseSessionClosedError(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error as { leaseSessionClosed?: unknown }).leaseSessionClosed === true
  );
}

function failureOf(code: string): ViewerFailure | null {
  const key =
    remoteDesktopFailureKey(code) ??
    (/DESKTOP_(VIEW_ONLY|INPUT_(BUSY|UNAVAILABLE|TIMEOUT))/.test(code) ? 'controlUnavailable' : null);
  if (key !== null) return VIEWER_FAILURES.has(key) ? (key as ViewerFailure) : 'disconnected';
  // Every tab of this browser reaches the device as one controller, so the device would let a
  // tab whose lease was taken over resume and push the new one out, back and forth. A lost lease
  // stays lost until the user asks again.
  return /DESKTOP_LEASE_EXPIRED/.test(code) ? 'disconnected' : null;
}

/** A Wayland computer asks its user to share the screen and waits two minutes for the answer. */
function connectionBudget(caps: RemoteDesktopCapabilities | null): number {
  return (
    REMOTE_DESKTOP_CONNECTION_TIMEOUT_MS +
    (caps?.displays.some((display) => display.id === 'wayland-portal') ? 120_000 : 0)
  );
}

export class NaraDesktopViewer {
  private state: ViewerSnapshot = {
    status: 'connecting',
    error: null,
    ready: false,
    controlling: false,
    caps: null,
    displayId: '',
    transport: '',
    latency: null,
    privacyScreen: true,
    privacy: 'pending',
  };
  private disposed = false;
  private opening = false;
  private epoch = 0;
  private resuming = false;
  private retryAt = 0;
  private retryDelay = 1000;
  private connectionTimer: ReturnType<typeof setTimeout> | null = null;
  private frameBusy: string | null = null;
  private heartbeatBusy: string | null = null;
  private streaming = false;
  private controlPending = false;
  private hidden = false;
  private hiddenTimer: ReturnType<typeof setTimeout> | null = null;
  private hiddenBusy = false;
  private inputsInFlight = 0;
  private linkDirect: boolean;
  private directFailed = false;
  private route: RemoteDesktopConnectionRoute | null = null;
  /** Counts host video streams; each new offer starts unpaused. */
  private videoStream = 0;
  private videoHidden = false;
  private privacyLease: RemoteDesktopLease | null = null;
  private privacySent = false;
  private privacyInFlight: RemoteDesktopLease | null = null;
  private keptLease: ViewerResume | null = null;
  private privacyRetried: RemoteDesktopLease | null = null;
  private readonly session: RemoteDesktopViewerSession;
  private readonly media: RemoteDesktopViewerMedia;
  private readonly runtime: ReturnType<typeof mountRemoteDesktopViewer>;
  private readonly timers: ReturnType<typeof setInterval>[];

  constructor(
    private readonly transport: RemoteDesktopTransport,
    root: HTMLElement,
    private readonly changed: (state: ViewerSnapshot) => void,
    private readonly options: {
      macKeyboard: boolean;
      linkDirect?: boolean;
      privacyScreen?: boolean;
      resume?: ViewerResume;
      handoff?: string;
    },
  ) {
    this.linkDirect = options.linkDirect === true;
    this.state.privacyScreen = options.privacyScreen !== false;
    if (options.resume) {
      this.resuming = true;
      this.keptLease = options.resume;
      this.state.displayId = options.resume.displayId;
    }
    this.session = new RemoteDesktopViewerSession(this.request);
    this.media = new RemoteDesktopViewerMedia({
      request: this.request,
      send: (message) => this.runtime.receive(message),
      loadIce: () => this.transport.ice(),
      current: () =>
        this.session.lease && this.state.caps
          ? {
              lease: this.session.lease,
              caps: this.state.caps,
              settings: SETTINGS,
              route: (this.route ??= videoRoute(this.linkDirect, this.directFailed, this.state.caps)),
            }
          : null,
      onOfferStart: () => {
        this.videoStream++;
        this.videoHidden = false;
      },
    });
    this.runtime = mountRemoteDesktopViewer(root, (message) => this.message(message), {
      desktop: true,
      net: REMOTE_DESKTOP_NETWORK,
      iceServers: REMOTE_DESKTOP_ICE_SERVERS,
      keyCodes: DESKTOP_KEY_CODES,
    });
    this.timers = [
      setInterval(() => void this.heartbeat(), 3000),
      setInterval(() => void this.frame(), 350),
    ];
    void this.connect();
  }

  private publish(patch: Partial<ViewerSnapshot>): void {
    const previousBudget = connectionBudget(this.state.caps);
    this.state = { ...this.state, ...patch };
    const budget = connectionBudget(this.state.caps);
    // Capabilities arrive after the timer starts; restart it only when its budget changes.
    if (budget !== previousBudget && this.connectionTimer !== null) {
      clearTimeout(this.connectionTimer);
      this.connectionTimer = null;
    }
    const waiting =
      !this.disposed &&
      !this.state.error &&
      (!this.state.ready || this.state.status === 'reconnecting');
    if (!waiting) {
      if (this.connectionTimer !== null) clearTimeout(this.connectionTimer);
      this.connectionTimer = null;
    } else if (this.connectionTimer === null) {
      // Transient failures and media fallback must not renew the total budget.
      this.connectionTimer = setTimeout(() => {
        this.connectionTimer = null;
        this.fail(new Error('DESKTOP_CONNECTION_TIMEOUT'));
      }, budget);
    }
    if (!this.disposed) this.changed(this.state);
  }

  private request = async <T>(request: RemoteDesktopRequest, beforeSend?: () => void): Promise<T> => {
    if (request.op === 'start' || request.op === 'heartbeat')
      request = {
        ...request,
        lockOnExit: LOCK_ON_EXIT,
        ...(this.state.caps?.idleLock === true ? { idleTimeoutMinutes: REMOTE_DESKTOP_DEFAULT_IDLE_MINUTES } : {}),
      };
    beforeSend?.();
    // Leaving still tells the device, so its lease ends now instead of timing out.
    if (this.disposed && request.op !== 'stop') throw new Error('DESKTOP_STOPPED');
    const sentAt = Date.now();
    try {
      return await this.transport.request<T>(request);
    } catch (error) {
      const code = remoteDesktopErrorCode(error);
      if (request.op !== 'offer') throw wrapRequestError(error, code);
      const resend = directOfferResendable(this.route, error, Date.now() - sentAt);
      this.logOfferRefusal(code, resend);
      if (!resend) throw wrapRequestError(error, code);
    }
    await new Promise((resolve) => setTimeout(resolve, DIRECT_OFFER_RESEND_MS));
    beforeSend?.();
    if (this.disposed) throw new Error('DESKTOP_STOPPED');
    try {
      return await this.transport.request<T>(request);
    } catch (error) {
      const code = remoteDesktopErrorCode(error);
      this.logOfferRefusal(code, false);
      throw wrapRequestError(error, code);
    }
  };

  private logOfferRefusal(code: string, resend: boolean): void {
    console.info('[nara:remote-desktop] offer refused', {
      route: this.route,
      code: LOGGED_OFFER_CODES.has(code) ? code : 'OTHER',
      resend,
    });
  }

  private cancel(preserveFrame = false, preserveLease = false, lockScreen = false): void {
    this.epoch++;
    this.opening = false;
    this.streaming = false;
    this.controlPending = false;
    this.videoStream++;
    this.videoHidden = false;
    this.media.reset();
    this.route = null;
    this.privacyLease = null;
    this.runtime?.receive({ type: 'releaseInput' });
    void this.session.stop(lockScreen, preserveLease).catch(() => {});
    this.runtime?.receive({ type: 'stop', preserveFrame });
    this.publish({ controlling: false, ready: false, transport: '', latency: null, privacy: 'pending' });
  }

  private async connect(takeover = false): Promise<void> {
    if (this.opening || this.disposed) return;
    this.opening = true;
    const epoch = this.epoch;
    this.publish({ error: null, status: this.resuming ? 'reconnecting' : 'connecting', ready: false });
    try {
      const kept = this.resuming ? null : this.keptLease;
      if (kept !== null) {
        try {
          await this.request({ op: 'stop', lease: kept.lease });
        } catch (error) {
          const message = error instanceof Error ? error.message : '';
          if (!isLeaseSessionClosedError(error) && !LEASE_ENDED.test(message)) {
            if (message !== 'LINK_NOT_OPEN') throw error;
            await this.request({ op: 'capabilities' });
            if (epoch !== this.epoch) return;
            try {
              await this.request({ op: 'stop', lease: kept.lease });
            } catch (retryError) {
              const retryMessage = retryError instanceof Error ? retryError.message : '';
              if (!isLeaseSessionClosedError(retryError) && !LEASE_ENDED.test(retryMessage)) {
                throw retryError;
              }
            }
          }
        }
        if (this.keptLease === kept) this.keptLease = null;
        if (epoch !== this.epoch) return;
      }
      const { caps, lease } = await this.session.connect({
        displayId: this.state.displayId || undefined,
        resume: this.resuming,
        takeover,
        control: true,
        ...(this.options.handoff ? { handoff: this.options.handoff } : {}),
        isCurrent: () => this.epoch === epoch && !this.disposed,
        onCapabilities: (caps) => this.publish({ caps }),
        onStart: () => {
          this.resuming = true;
        },
      });
      if (epoch !== this.epoch) return;
      this.keptLease = null;
      this.publish({ caps, displayId: lease.display.id, status: 'connecting' });
      this.runtime.receive({
        type: 'init',
        epoch: lease.lease,
        width: lease.display.width,
        height: lease.display.height,
        fillHeight: false,
        trickleIce: caps.trickleIce === true,
        // A page opened from a link has no user gesture yet; a picture with sound would not start.
        audio: false,
        macKeyboard: this.options.macKeyboard,
        clipboardModifier: caps.platform === 'darwin' ? 'meta' : 'control',
        pasteOnHost: false,
      });
      this.runtime.receive({ type: 'mode', mode: 'pointer' });
      this.runtime.receive({ type: 'deviceTouch', enabled: false });
      if (!caps.canControl) throw new Error('DESKTOP_INPUT_UNSUPPORTED');
      if (lease.controlling) this.syncControl();
      else await this.acquireControl(lease);
    } catch (error) {
      if (epoch !== this.epoch) return;
      if (this.resuming && error instanceof Error && RESUME_ENDED.test(error.message)) this.keptLease = null;
      this.fail(error);
    } finally {
      if (epoch === this.epoch) this.opening = false;
    }
  }

  private fail(error: unknown): void {
    const code = error instanceof Error ? error.message : '';
    const blocked = failureOf(code);
    const keep = (blocked === null || CONNECTION_LOST.test(code)) && this.keepsLease();
    const owned = this.session.lease !== null;
    const held = this.session.lease;
    if (keep && held) this.keptLease = { lease: held.lease, displayId: held.display.id };
    this.cancel(true, keep, keep && !owned && this.canLockOnExit());
    this.publish({ status: 'reconnecting', error: blocked });
    this.retryAt = Date.now() + this.retryDelay;
    this.retryDelay = Math.min(15000, this.retryDelay * 2);
  }

  private canLockOnExit(): boolean {
    return LOCK_ON_EXIT && this.state.caps?.lockOnExit === true;
  }

  private keepsLease(): boolean {
    const caps = this.state.caps;
    return caps === null ? this.keptLease !== null : caps.idleLock === true && caps.automaticReconnect === true;
  }

  setLinkDirect(direct: boolean): void {
    this.linkDirect = direct;
  }

  /** Tries again now; after "in use elsewhere" this takes the connection over. */
  retry(): void {
    this.directFailed = false;
    this.route = null;
    const takeover =
      this.state.error === 'connectionBusy' &&
      !this.options.handoff &&
      this.state.caps?.connectionTakeover === true;
    const activeLease = this.session.lease;
    if (activeLease !== null) {
      this.resuming = false;
      this.keptLease = { lease: activeLease.lease, displayId: activeLease.display.id };
      this.cancel(true, true);
    } else {
      this.cancel(true);
      this.resuming = this.resuming && this.keptLease !== null;
      if (this.resuming && this.keptLease) this.publish({ displayId: this.keptLease.displayId });
    }
    this.retryDelay = 1000;
    void this.connect(takeover);
  }

  private async acquireControl(lease: RemoteDesktopLease): Promise<void> {
    this.runtime.receive({ type: 'releaseInput' });
    this.controlPending = true;
    this.syncControl();
    try {
      const result = await this.session.control(true);
      if (lease !== this.session.lease) return;
      if (!result.controlling) throw new Error('DESKTOP_VIEW_ONLY');
    } finally {
      if (lease === this.session.lease) {
        this.controlPending = false;
        this.syncControl();
      }
    }
  }

  /** The pane and the actual keyboard/mouse forwarding use the same confirmed state. */
  private syncControl(): void {
    const controlling =
      this.state.ready && !this.controlPending && this.session.lease?.controlling === true;
    if (controlling !== this.state.controlling) {
      this.publish({ controlling });
      this.runtime.receive({ type: 'control', enabled: controlling });
    }
    void this.syncPrivacy();
  }

  setPrivacyScreen(enabled: boolean): void {
    if (enabled === this.state.privacyScreen) return;
    this.publish({ privacyScreen: enabled, privacy: 'pending' });
    void this.syncPrivacy();
  }

  private retryPrivacy(): void {
    const lease = this.session.lease;
    if (!lease || this.state.privacy !== 'failed' || this.privacyRetried === lease) return;
    this.privacyRetried = lease;
    this.privacyLease = null;
    void this.syncPrivacy();
  }

  private async syncPrivacy(): Promise<void> {
    const lease = this.session.lease;
    const enabled = this.state.privacyScreen;
    if (
      this.privacyInFlight === lease ||
      this.disposed ||
      !lease?.controlling ||
      this.controlPending ||
      this.state.caps?.privacyScreen !== true ||
      (this.privacyLease === lease && this.privacySent === enabled)
    )
      return;
    this.privacyInFlight = lease;
    const beforeVideo = !this.streaming;
    let privacy: ViewerSnapshot['privacy'];
    try {
      const result = await this.request<{ enabled?: unknown }>({
        op: 'privacyScreen',
        lease: lease.lease,
        enabled,
        lockOnExit: LOCK_ON_EXIT,
      });
      privacy = result?.enabled === enabled ? 'applied' : 'failed';
    } catch {
      privacy = 'failed';
    } finally {
      if (this.privacyInFlight === lease) this.privacyInFlight = null;
    }
    if (!this.disposed && this.session.lease === lease) {
      this.privacyLease = lease;
      this.privacySent = enabled;
      if (enabled === this.state.privacyScreen) this.publish({ privacy });
      if (privacy === 'failed' && beforeVideo && this.streaming) this.retryPrivacy();
    }
    void this.syncPrivacy();
  }

  selectDisplay(displayId: string): void {
    if (
      this.options.handoff ||
      !this.state.caps?.displays.some((display) => display.id === displayId) ||
      displayId === this.state.displayId
    )
      return;
    const activeLease = this.session.lease;
    if (activeLease !== null) {
      this.keptLease = { lease: activeLease.lease, displayId: activeLease.display.id };
    }
    this.cancel(true, activeLease !== null);
    this.resuming = false;
    this.directFailed = false;
    this.publish({ displayId, error: null });
    void this.connect();
  }

  /** Starts typing into the computer, as a click on the picture does; for focus that came by keyboard. */
  focusKeyboard(): void {
    if (this.state.controlling) this.runtime.receive({ type: 'keyboard', enabled: true });
  }

  setKeyboard(open: boolean): void {
    if (this.state.controlling || !open) this.runtime.receive({ type: 'keyboard', enabled: open });
  }

  inputIdle(): boolean {
    return this.inputsInFlight === 0;
  }

  inject(events: DesktopInput[]): boolean {
    if (!this.state.controlling) return false;
    if (events.length > 0) this.runtime.receive({ type: 'events', events });
    return true;
  }

  releaseInput(): void {
    this.runtime.receive({ type: 'releaseInput' });
  }

  /** Hiding keeps the session but pauses the host's video; showing resumes it. */
  setHidden(hidden: boolean): void {
    if (hidden !== this.hidden) this.runtime.receive({ type: 'statsVisibility', hidden });
    if (this.hiddenTimer) clearTimeout(this.hiddenTimer);
    this.hiddenTimer = null;
    this.hidden = hidden;
    if (hidden) {
      this.releaseInput();
      this.hiddenTimer = setTimeout(() => {
        this.hiddenTimer = null;
        void this.syncHidden();
      }, HIDDEN_VIDEO_PAUSE_MS);
    } else void this.syncHidden();
  }

  private hiddenSettled(): boolean {
    return this.hidden && this.hiddenTimer === null;
  }

  private async syncHidden(): Promise<void> {
    const lease = this.session.lease;
    const hidden = this.hiddenSettled();
    if (
      this.hiddenBusy ||
      this.disposed ||
      !lease ||
      !this.streaming ||
      !this.state.caps?.viewerHidden ||
      hidden === this.videoHidden
    )
      return;
    const stream = this.videoStream;
    this.hiddenBusy = true;
    let failed = false;
    try {
      await this.request({ op: 'viewerHidden', lease: lease.lease, hidden });
    } catch {
      failed = true;
    } finally {
      this.hiddenBusy = false;
    }
    if (stream === this.videoStream) {
      // Even an unacknowledged request may have applied, so track it as applied. A resume that
      // may not have applied must not leave the picture frozen: a new offer starts unpaused.
      this.videoHidden = hidden;
      if (failed && !hidden && this.session.lease === lease)
        this.runtime.receive({ type: 'videoSettings', audio: false });
    }
    // Terminates: after any outcome videoHidden equals the requested state.
    void this.syncHidden();
  }

  private async heartbeat(): Promise<void> {
    if (this.disposed) return;
    const lease = this.session.lease;
    if (!lease) {
      if (!this.state.error && !this.opening && Date.now() >= this.retryAt) void this.connect();
      return;
    }
    if (this.heartbeatBusy === lease.lease) return;
    this.heartbeatBusy = lease.lease;
    const epoch = this.epoch;
    try {
      const result = await this.session.heartbeat();
      if (epoch !== this.epoch) return;
      if (!result.controlling && !this.opening && !this.controlPending)
        this.fail(new Error('DESKTOP_VIEW_ONLY'));
      else this.syncControl();
    } catch (error) {
      if (epoch === this.epoch && !(error instanceof Error && error.message === 'INVOKE_TIMEOUT'))
        this.fail(error);
    } finally {
      if (this.heartbeatBusy === lease.lease) this.heartbeatBusy = null;
    }
  }

  /** Still pictures over the link, while (or because) the video is not there. */
  private async frame(): Promise<void> {
    const lease = this.session.lease;
    if (
      !lease ||
      this.streaming ||
      this.frameBusy === lease.lease ||
      (this.hiddenSettled() && this.state.ready)
    )
      return;
    this.frameBusy = lease.lease;
    try {
      const result = await this.request<{ jpeg: string | null; cursor?: unknown }>({
        op: 'frame',
        lease: lease.lease,
        cursorOverlay: this.state.caps?.cursorOverlay === true,
      });
      if (
        this.session.lease === lease &&
        !this.streaming &&
        typeof result?.jpeg === 'string' &&
        result.jpeg.length <= Math.ceil(REMOTE_DESKTOP_MAX_FRAME_BYTES / 3) * 4
      )
        this.runtime.receive({
          type: 'frame',
          jpeg: result.jpeg,
          ...('cursor' in result ? { cursor: result.cursor } : {}),
        });
    } catch (error) {
      // A screenshot timeout is obsolete once this lease is receiving video.
      if (this.streaming && error instanceof Error && error.message === 'INVOKE_TIMEOUT') return;
      if (this.session.lease === lease) this.fail(error);
    } finally {
      if (this.frameBusy === lease.lease) this.frameBusy = null;
    }
  }

  private message(message: Record<string, unknown>): void {
    const lease = this.session.lease;
    if (!lease || message.epoch !== lease.lease || this.disposed) return;
    if (message.type === 'iceConfig' || message.type === 'offer' || message.type === 'ice') {
      void this.media.handle(message).catch((error) => {
        if (this.session.lease === lease) this.fail(error);
      });
      return;
    }
    switch (message.type) {
      case 'streaming':
        if (!this.media.streaming(message.attemptId)) break;
        this.streaming = true;
        this.publish({ transport: 'video', latency: null });
        this.present('live');
        this.retryPrivacy();
        void this.syncHidden();
        break;
      case 'framePresented':
        if (this.streaming) break;
        this.publish({ transport: 'screenshots', latency: null });
        this.present('compatibility');
        break;
      case 'fallback':
        if (!this.media.fallback(message)) break;
        console.info('[nara:remote-desktop] video attempt ended', {
          route: this.route,
          reason: LOGGED_ATTEMPT_REASONS.has(message.reason as string) ? message.reason : 'other',
        });
        if (directRouteFailed(this.route, message.reason)) this.directFailed = true;
        this.route = null;
        this.streaming = false;
        this.publish({ transport: 'screenshots', status: 'compatibility', latency: null });
        break;
      case 'reconnecting':
        if (message.attemptId !== undefined && !this.media.matches(message.attemptId)) break;
        this.publish({ status: 'reconnecting' });
        break;
      case 'network': {
        const transport = message.transport;
        if (
          !this.streaming ||
          this.hidden ||
          this.state.status === 'reconnecting' ||
          (message.attemptId !== undefined && !this.media.matches(message.attemptId)) ||
          (transport !== 'video' && transport !== 'direct' && transport !== 'relay')
        )
          break;
        const latency =
          typeof message.latencyMs === 'number' &&
          Number.isFinite(message.latencyMs) &&
          message.latencyMs >= 0
            ? Math.round(message.latencyMs)
            : null;
        if (transport !== this.state.transport || latency !== this.state.latency)
          this.publish({ transport, latency });
        break;
      }
      case 'inputOverflow':
        this.fail(new Error('DESKTOP_INPUT_UNAVAILABLE'));
        break;
      case 'clipboardIntent':
        // No clipboard is carried across: let the held paste keys through at once.
        if (message.action === 'paste') this.runtime.receive({ type: 'inputGate' });
        break;
      case 'input':
        if (
          !Number.isSafeInteger(message.sequence) ||
          !Array.isArray(message.events) ||
          message.events.length > 64 ||
          !message.events.every(isDesktopInput)
        )
          return;
        this.inputsInFlight++;
        void this.request({
          op: 'input',
          lease: lease.lease,
          sequence: message.sequence as number,
          events: message.events,
        })
          .catch((error) => {
            if (
              this.session.lease === lease &&
              !(error instanceof Error && error.message === 'INVOKE_TIMEOUT')
            )
              this.fail(error);
          })
          .finally(() => {
            this.inputsInFlight--;
            if (this.session.lease === lease)
              this.runtime.receive({ type: 'ack', epoch: lease.lease, sequence: message.sequence });
          });
        break;
    }
  }

  private present(status: 'live' | 'compatibility'): void {
    this.retryDelay = 1000;
    this.publish({ ready: true, status });
    this.syncControl();
  }

  dispose(leaving = true): ViewerResume | null {
    if (this.disposed) return null;
    const keep = !leaving && this.keepsLease();
    const owned = this.session.lease;
    const canLock = this.canLockOnExit();
    const lockScreen = canLock && (leaving || (keep && owned === null));
    const kept = this.keptLease;
    this.keptLease = null;
    if (leaving && kept !== null) void this.request(leavingStop(kept)).catch(() => {});
    const held = owned ? { lease: owned.lease, displayId: owned.display.id } : kept;
    const resume = keep ? held : null;
    this.cancel(false, keep, lockScreen);
    this.disposed = true;
    if (this.hiddenTimer) clearTimeout(this.hiddenTimer);
    if (this.connectionTimer !== null) clearTimeout(this.connectionTimer);
    this.connectionTimer = null;
    for (const timer of this.timers) clearInterval(timer);
    this.runtime.dispose();
    return resume;
  }
}
