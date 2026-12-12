import { assertViewPackageActive, isSharedTaskPeer } from '@cindy/device-link';
import {
  McpAppController,
  McpAppHeightGuard,
  McpAppMeasuredHeights,
  McpAppViewSlots,
  confirmsMcpAppViewGone,
  mcpAppFailureKey,
  type AppRpc,
} from '@cindy/maker-shared/mcp-app-controller';
import {
  MCP_APP_CINDY_LINKS,
  McpAppSdkCache,
  type McpAppDocument,
} from '@cindy/maker-shared/mcp-apps';
import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import { api, type NaraRuntimeEvent } from '../api';
import { buildSandboxHostUrl, resolveSandboxOrigin } from '../sandbox/sandboxOrigin';
import type { MessageKey } from '../i18n';
import type { AuthState } from '../types';
import { readNaraColorScheme, type NaraColorScheme } from './hostTheme';
import {
  prepareMcpAppPackageSrcdocRender,
  prepareMcpAppSrcdocRender,
  type PreparedMcpAppRender,
} from './prepareDocument';
import {
  assertBrowserViewPackage,
  browserViewPackages,
  type BrowserViewPackage,
} from './viewPackage';

export const MCP_APP_DEFAULT_HEIGHT = 320;
const SANDBOX_BOOT_TIMEOUT_MS = 10_000;
const PACKAGE_READY_TIMEOUT_MS = 2_600;
const REVEAL_MAX_DELAY_MS = 1_500;
const STATIC_REVEAL_DELAY_MS = 180;
const INITIALIZED_REVEAL_DELAY_MS = 120;
const VIEW_CLOSE_TIMEOUT_MS = 1_000;
const VIEW_LIMIT_RECHECK_BASE_MS = 10_000;
const VIEW_LIMIT_RECHECK_MAX_MS = 30_000;

export type McpAppErrorKey =
  | 'thread.mcpApp.openOnComputer'
  | 'thread.mcpApp.loadFailed'
  | 'thread.mcpApp.updateRequired'
  | 'thread.mcpApp.viewLimit'
  | 'thread.mcpApp.sessionDisabled'
  | 'thread.mcpApp.sessionUninstalled'
  | 'thread.mcpApp.sessionUnavailable'
  | 'thread.mcpApp.pluginRevoked'
  | 'thread.mcpApp.filesOnExecutionComputer'
  | 'thread.mcpApp.invalidCspDomain'
  | 'thread.mcpApp.pluginCspRejected';

export interface McpAppViewSnapshot {
  loading: boolean;
  revealed: boolean;
  ready: boolean;
  height?: number;
  prefersBorder: boolean;
  displayMode: 'inline' | 'fullscreen';
  canFullscreen: boolean;
  error?: McpAppErrorKey;
  linkLost?: boolean;
  linkLostAtAcceptEpoch?: number;
}

export interface McpAppTransportPort {
  mcpAppsInvoke(
    deviceId: string,
    sessionId: string | null,
    operation: Record<string, unknown>,
    opts?: { timeoutMs?: number },
  ): Promise<unknown>;
  peerSupportsViewPackage(deviceId: string): Promise<boolean>;
  subscribeEvents(listener: (event: NaraRuntimeEvent) => void): () => void;
}

const defaultTransport: McpAppTransportPort = {
  mcpAppsInvoke: (deviceId, sessionId, operation, opts) =>
    api.mcpAppsInvoke(deviceId, sessionId, operation, opts),
  peerSupportsViewPackage: (deviceId) => api.peerSupportsViewPackage(deviceId),
  subscribeEvents: (listener) => api.subscribeEvents(listener),
};

const sharedViewSlots = new McpAppViewSlots();
const sharedSdkCache = new McpAppSdkCache((text) =>
  bytesToHex(sha256(new TextEncoder().encode(text))),
);
export const naraMcpAppHeights = new McpAppMeasuredHeights(null, () => undefined);

let currentAuthOwner: object = {};
let authScopeSeeded = false;
let lastAuthScopeKey: string | null = null;
const deviceLinkEpochs = new Map<string, number>();
const deviceLinkAcceptEpochs = new Map<string, number>();
const deviceLinkCloseListeners = new Map<string, Set<() => void>>();
const deviceLinkAcceptListeners = new Map<string, Set<() => void>>();
const authOwnerChangeListeners = new Set<() => void>();
let unsubscribeRuntimeEvents: (() => void) | null = null;

function ensureRuntimeEventWatcher(transport: McpAppTransportPort): void {
  if (unsubscribeRuntimeEvents || transport !== defaultTransport) return;
  unsubscribeRuntimeEvents = transport.subscribeEvents((event) => {
    observeMcpAppRuntimeEvent(event);
  });
}

function rotateAuthOwner(): void {
  currentAuthOwner = {};
  for (const listener of [...authOwnerChangeListeners]) {
    listener();
  }
}

export function syncMcpAppAuthState(auth: AuthState | null | undefined): void {
  if (!auth) return;
  const scopeKey = auth.authenticated && auth.user ? `${auth.region}:${auth.user.id}` : null;
  if (!authScopeSeeded) {
    authScopeSeeded = true;
    lastAuthScopeKey = scopeKey;
    if (scopeKey === null && authOwnerChangeListeners.size > 0) {
      rotateAuthOwner();
    }
    return;
  }
  if (scopeKey !== lastAuthScopeKey) {
    lastAuthScopeKey = scopeKey;
    rotateAuthOwner();
  }
}

export function observeMcpAppRuntimeEvent(event: NaraRuntimeEvent): void {
  if (event.type === 'auth') {
    syncMcpAppAuthState(event.data);
    return;
  }
  if (event.type === 'link-closed' && event.data && typeof event.data === 'object') {
    const deviceId = (event.data as { deviceId?: unknown }).deviceId;
    if (typeof deviceId === 'string' && deviceId) {
      deviceLinkEpochs.set(deviceId, (deviceLinkEpochs.get(deviceId) ?? 0) + 1);
      const listeners = deviceLinkCloseListeners.get(deviceId);
      if (listeners) {
        for (const listener of [...listeners]) {
          listener();
        }
      }
    }
    return;
  }
  if (event.type === 'link-accept' && event.data && typeof event.data === 'object') {
    const deviceId = (event.data as { deviceId?: unknown }).deviceId;
    if (typeof deviceId === 'string' && deviceId) {
      deviceLinkAcceptEpochs.set(deviceId, (deviceLinkAcceptEpochs.get(deviceId) ?? 0) + 1);
      const listeners = deviceLinkAcceptListeners.get(deviceId);
      if (listeners) {
        for (const listener of [...listeners]) {
          listener();
        }
      }
    }
  }
}

export function getDeviceLinkAcceptEpoch(deviceId: string): number {
  return deviceLinkAcceptEpochs.get(deviceId) ?? 0;
}

export function subscribeDeviceLinkAccepted(deviceId: string, listener: () => void): () => void {
  ensureRuntimeEventWatcher(defaultTransport);
  let set = deviceLinkAcceptListeners.get(deviceId);
  if (!set) {
    set = new Set();
    deviceLinkAcceptListeners.set(deviceId, set);
  }
  set.add(listener);
  return () => {
    const current = deviceLinkAcceptListeners.get(deviceId);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) deviceLinkAcceptListeners.delete(deviceId);
  };
}

function subscribeDeviceLinkClosed(deviceId: string, listener: () => void): () => void {
  let set = deviceLinkCloseListeners.get(deviceId);
  if (!set) {
    set = new Set();
    deviceLinkCloseListeners.set(deviceId, set);
  }
  set.add(listener);
  return () => {
    const current = deviceLinkCloseListeners.get(deviceId);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) deviceLinkCloseListeners.delete(deviceId);
  };
}

function getDeviceLinkEpoch(deviceId: string): number {
  return deviceLinkEpochs.get(deviceId) ?? 0;
}

const SLOT_BROADCAST_CHANNEL = 'nara:mcp-app-slots:v1';
let slotChannel: BroadcastChannel | null = null;

function ensureSlotChannel(): void {
  if (slotChannel || typeof BroadcastChannel === 'undefined') return;
  try {
    slotChannel = new BroadcastChannel(SLOT_BROADCAST_CHANNEL);
    slotChannel.onmessage = (event: MessageEvent) => {
      const data = event.data as { type?: unknown; deviceId?: unknown } | null;
      if (data?.type === 'slot-released' && typeof data.deviceId === 'string' && data.deviceId) {
        sharedViewSlots.released(currentAuthOwner, data.deviceId, data.deviceId);
      }
    };
  } catch {
    slotChannel = null;
  }
}

function notifySlotReleased(owner: object, deviceId: string): void {
  sharedViewSlots.released(owner, deviceId, deviceId);
  if (owner !== currentAuthOwner) return;
  ensureSlotChannel();
  try {
    slotChannel?.postMessage({ type: 'slot-released', deviceId });
  } catch {
    return;
  }
}

export function disposeMcpAppRuntime(): void {
  if (unsubscribeRuntimeEvents) {
    try {
      unsubscribeRuntimeEvents();
    } catch {
      unsubscribeRuntimeEvents = null;
    }
    unsubscribeRuntimeEvents = null;
  }
  try {
    slotChannel?.close();
  } catch {
    slotChannel = null;
  }
  slotChannel = null;
}

export function resetMcpAppRuntimeStateForTests(): void {
  disposeMcpAppRuntime();
  currentAuthOwner = {};
  authScopeSeeded = false;
  lastAuthScopeKey = null;
  deviceLinkEpochs.clear();
  deviceLinkAcceptEpochs.clear();
  deviceLinkCloseListeners.clear();
  deviceLinkAcceptListeners.clear();
  authOwnerChangeListeners.clear();
}

function randomBridgeKey(): string {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i]!.toString(16).padStart(2, '0');
  }
  return out;
}

export function mapMcpAppErrorKey(
  error: unknown,
  options: { isPlugin?: boolean; isPageSession?: boolean } = {},
): McpAppErrorKey {
  const text = String(error ?? '');
  if (/\bMCP_APP_FILES_LOCAL_ONLY\b/.test(text)) return 'thread.mcpApp.filesOnExecutionComputer';
  if (/\bMCP_APP_INVALID_CSP_DOMAIN\b/.test(text)) return 'thread.mcpApp.invalidCspDomain';
  if (/\bMCP_PLUGIN_CSP_DOMAIN_NOT_DECLARED\b/.test(text)) return 'thread.mcpApp.pluginCspRejected';
  if (options.isPageSession && /\bMCP_APP_SESSION_UNAVAILABLE\b/.test(text)) {
    return 'thread.mcpApp.sessionUnavailable';
  }
  if (
    (options.isPlugin || options.isPageSession) &&
    /\b(?:MCP_PLUGIN_UNAVAILABLE|MCP_APP_SERVER_CHANGED|MCP_APP_VIEW_UNAVAILABLE)\b/.test(text)
  ) {
    return 'thread.mcpApp.pluginRevoked';
  }
  const sharedKey = mcpAppFailureKey(error);
  switch (sharedKey) {
    case 'mcpApps.openOnPluginComputer':
      return 'thread.mcpApp.openOnComputer';
    case 'mcpApps.sessionDisabled':
      return 'thread.mcpApp.sessionDisabled';
    case 'mcpApps.sessionUninstalled':
      return 'thread.mcpApp.sessionUninstalled';
    case 'mcpApps.viewLimit':
      return 'thread.mcpApp.viewLimit';
    case 'mcpApps.updateRequired':
      return 'thread.mcpApp.updateRequired';
    default:
      return 'thread.mcpApp.loadFailed';
  }
}

export function hasExecutionComputerFile(message: AppRpc): boolean {
  let budget = 50_000;
  const visit = (value: unknown, depth: number): boolean => {
    if (--budget < 0 || depth > 24 || !value || typeof value !== 'object') return false;
    const record = value as Record<string, unknown>;
    if (
      record.type === 'resource_link' &&
      typeof record.uri === 'string' &&
      /^(?:cindy-media:|library:|handoff:)/i.test(record.uri)
    ) {
      return true;
    }
    return Object.values(record).some((child) => visit(child, depth + 1));
  };
  return visit(message.params, 0) || visit(message.result, 0);
}

function isValidRemoteDocument(value: unknown): value is McpAppDocument {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const doc = value as Record<string, unknown>;
  return (
    doc.transport !== 'sandbox' &&
    typeof doc.viewId === 'string' &&
    doc.viewId.length > 0 &&
    typeof doc.html === 'string' &&
    typeof doc.csp === 'string' &&
    typeof doc.prefersBorder === 'boolean'
  );
}

export interface CreateNaraMcpAppSessionOptions {
  deviceId: string;
  sessionId: string;
  clientId: string;
  title: string;
  container: HTMLElement;
  isPlugin: boolean;
  isPageSession: boolean;
  initialHeight?: number;
  readHostContext: () => Record<string, unknown>;
  isVisible: () => boolean;
  openLink: (url: string, isCurrent?: () => boolean) => Promise<void>;
  onStateChange: (snapshot: McpAppViewSnapshot) => void;
  onWaitingViewSlot?: (waiting: boolean) => boolean | Promise<boolean>;
  transport?: McpAppTransportPort;
}

export class NaraMcpAppSession {
  private readonly bridgeKey = randomBridgeKey();
  private readonly transport: McpAppTransportPort;
  private readonly owner: object;
  private readonly controller: McpAppController;
  private readonly heightGuard = new McpAppHeightGuard();
  private readonly heightCacheKey: string;
  private readonly packageAbort = new AbortController();
  private readonly sandboxOrigin: string | null;
  private linkEpoch: number;
  private iframe: HTMLIFrameElement | null = null;
  private state: McpAppViewSnapshot;
  private disposed = false;
  private closing = false;
  private openAttempted = false;
  private opened = false;
  private offerViewPackage = false;
  private initialized = false;
  private resultDelivered: boolean;
  private sizeDelivered = false;
  private handshakeStarted = false;
  private revealedFrame = false;
  private sessionReady = false;
  private closePromise?: Promise<void>;
  private bootTimer?: ReturnType<typeof setTimeout>;
  private revealTimer?: ReturnType<typeof setTimeout>;
  private staticTimer?: ReturnType<typeof setTimeout>;
  private maxRevealTimer?: ReturnType<typeof setTimeout>;
  private viewLimitTimer?: ReturnType<typeof setTimeout>;
  private viewLimitRecheckDelayMs = VIEW_LIMIT_RECHECK_BASE_MS;
  private resolveProxyReady?: () => void;
  private rejectProxyReady?: (error: Error) => void;
  private proxyReadySettled = false;
  private stopLinkWatch?: () => void;
  private stopOwnerWatch?: () => void;
  private queuedContext?: Record<string, unknown>;
  private flushingContext = false;
  private lastSentContext = '';

  constructor(private readonly opts: CreateNaraMcpAppSessionOptions) {
    this.transport = opts.transport ?? defaultTransport;
    ensureRuntimeEventWatcher(this.transport);
    ensureSlotChannel();
    this.owner = currentAuthOwner;
    this.linkEpoch = getDeviceLinkEpoch(opts.deviceId);
    this.sandboxOrigin = resolveSandboxOrigin();
    this.heightCacheKey = JSON.stringify([opts.deviceId, opts.sessionId, opts.clientId]);
    this.resultDelivered = opts.isPageSession;
    const width = opts.container.clientWidth;
    if (width > 0) this.heightGuard.resize(width);
    const remembered =
      !opts.isPageSession && width > 0 ? naraMcpAppHeights.get(this.heightCacheKey, width) : undefined;
    this.state = {
      loading: true,
      revealed: false,
      ready: false,
      height: opts.isPageSession ? undefined : (remembered ?? opts.initialHeight ?? MCP_APP_DEFAULT_HEIGHT),
      prefersBorder: true,
      displayMode: 'inline',
      canFullscreen: false,
    };

    const sdkOwner = this.owner;
    const deviceId = opts.deviceId;
    const released = () => notifySlotReleased(sdkOwner, deviceId);

    this.controller = new McpAppController(
      (sessionId, input) => {
        if (input.op === 'open' || input.op === 'open-session') {
          this.linkEpoch = getDeviceLinkEpoch(deviceId);
        }
        const operationLinkEpoch = typeof input.openId === 'string' ? getDeviceLinkEpoch(deviceId) : undefined;
        const assertOwnerCurrent = () => {
          if (currentAuthOwner !== sdkOwner) throw new Error('MCP_APP_OWNER_CHANGED');
        };
        const preSend = (request: Record<string, unknown>) => {
          assertOwnerCurrent();
          if (getDeviceLinkEpoch(deviceId) !== this.linkEpoch) throw new Error('MCP_APP_LINK_CLOSED');
          if ((request.op === 'open' || request.op === 'open-session') && (this.closing || this.disposed)) {
            throw new Error('MCP_APP_OPEN_CANCELLED');
          }
        };
        const send = (request: Record<string, unknown>) => {
          preSend(request);
          if (request.op === 'open' || request.op === 'open-session') {
            const context = {
              ...(request.context as Record<string, unknown>),
              ...(isSharedTaskPeer(deviceId) ? {} : { [MCP_APP_CINDY_LINKS]: true }),
            };
            return this.transport.mcpAppsInvoke(deviceId, sessionId, {
              ...request,
              context,
              ...(this.offerViewPackage ? { viewPackage: 1 } : {}),
            });
          }
          const result = this.transport.mcpAppsInvoke(deviceId, sessionId, request);
          if (request.op !== 'teardown') return result;
          return result.catch((err) => {
            if (confirmsMcpAppViewGone(err)) released();
            throw err;
          });
        };

        return sharedViewSlots.control(
          sdkOwner,
          deviceId,
          deviceId,
          input,
          async (allocated) => {
            if (input.op === 'open' || input.op === 'open-session') {
              return sharedSdkCache.open(
                sdkOwner,
                deviceId,
                input,
                async (request) => {
                  const reply = await send(request);
                  if (request.op === 'open' || request.op === 'open-session') allocated?.();
                  return reply;
                },
                assertOwnerCurrent,
                released,
              );
            }
            const result = await send(input);
            if (input.op === 'teardown') released();
            return result;
          },
          operationLinkEpoch,
          (onClosed) => {
            const unwatch = subscribeDeviceLinkClosed(deviceId, onClosed);
            if (getDeviceLinkEpoch(deviceId) !== operationLinkEpoch) onClosed();
            return unwatch;
          },
        );
      },
      opts.sessionId,
      opts.clientId,
      (message) => this.postToGuest(message),
      (message) => this.handleProtocolState(message),
      (error) => this.fail(error),
      (url, isDocumentCurrent) =>
        opts.openLink(
          url,
          isDocumentCurrent
            ? () =>
                isDocumentCurrent() &&
                !this.disposed &&
                !this.closing &&
                !isSharedTaskPeer(deviceId) &&
                currentAuthOwner === sdkOwner &&
                getDeviceLinkEpoch(deviceId) === this.linkEpoch
            : undefined,
        ),
      opts.isPageSession ? 'session' : undefined,
      opts.isPageSession
        ? (ready) => {
            if (this.disposed || this.closing) return;
            this.sessionReady = ready;
            if (ready && this.controller.document?.readyWhen === 'document-load' && !this.revealedFrame) {
              this.revealFrame();
            } else {
              this.emitState({ ready: ready && this.revealedFrame });
            }
          }
        : undefined,
    );
  }

  getState(): McpAppViewSnapshot {
    return this.state;
  }

  start(): void {
    if (this.disposed || this.closing) return;
    if (!this.sandboxOrigin) {
      this.fail(new Error('MCP_APP_PACKAGE_ASSETS_LOCAL_ONLY'));
      return;
    }

    this.stopLinkWatch = subscribeDeviceLinkClosed(this.opts.deviceId, () => {
      if (this.disposed || this.closing) return;
      this.packageAbort.abort(new Error('MCP_APP_LINK_CLOSED'));
      this.fail(new Error('MCP_APP_LINK_CLOSED'), true);
    });
    const onOwnerChanged = () => {
      if (this.disposed || this.closing) return;
      this.packageAbort.abort(new Error('MCP_APP_OWNER_CHANGED'));
      this.fail(new Error('MCP_APP_OWNER_CHANGED'));
    };
    authOwnerChangeListeners.add(onOwnerChanged);
    this.stopOwnerWatch = () => authOwnerChangeListeners.delete(onOwnerChanged);

    window.addEventListener('message', this.handleWindowMessage);

    const parentOrigin = window.location.origin;
    const frame = document.createElement('iframe');
    frame.title = this.opts.title;
    frame.className = 'nara-mcp-app-frame';
    frame.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-forms');
    frame.setAttribute(
      'allow',
      "camera 'none'; microphone 'none'; geolocation 'none'; clipboard-write 'none'",
    );
    frame.setAttribute('referrerpolicy', 'no-referrer');
    frame.style.opacity = '0';
    frame.style.pointerEvents = 'none';
    frame.src = buildSandboxHostUrl(this.sandboxOrigin, this.bridgeKey, parentOrigin);
    this.iframe = frame;
    this.opts.container.appendChild(frame);

    const proxyReady = new Promise<void>((resolve, reject) => {
      this.resolveProxyReady = resolve;
      this.rejectProxyReady = reject;
      this.bootTimer = setTimeout(() => {
        if (!this.proxyReadySettled) {
          this.proxyReadySettled = true;
          reject(new Error('MCP_APP_SANDBOX_TIMEOUT'));
        }
      }, SANDBOX_BOOT_TIMEOUT_MS);
    });

    void this.openSequence(proxyReady).catch((error) => {
      if (!this.disposed && !this.closing) {
        this.fail(error);
      }
    });
  }

  private async openSequence(proxyReady: Promise<void>): Promise<void> {
    await proxyReady;
    if (this.disposed || this.closing) return;

    const canUsePackages =
      !isSharedTaskPeer(this.opts.deviceId) &&
      (await this.transport.peerSupportsViewPackage(this.opts.deviceId).catch(() => false));
    if (this.disposed || this.closing) return;

    const initialContext = this.opts.readHostContext();
    this.lastSentContext = JSON.stringify(initialContext);

    this.offerViewPackage = canUsePackages;
    this.openAttempted = true;
    const rawDoc = await this.controller.open(initialContext, (waiting) =>
      this.handleViewLimit(waiting),
    );
    if (!rawDoc || this.disposed || this.closing) return;
    if (!isValidRemoteDocument(rawDoc)) {
      throw new Error('MCP_APP_INVALID_DOCUMENT');
    }

    this.opened = true;
    this.emitState({ prefersBorder: rawDoc.prefersBorder });

    let renderPayload: PreparedMcpAppRender;
    const descriptor = rawDoc.viewPackage;
    if (descriptor) {
      if (!canUsePackages || rawDoc.html) {
        throw new Error('MCP_APP_INVALID_VIEW_PACKAGE');
      }
      assertBrowserViewPackage(descriptor);
      const signal = this.packageAbort.signal;
      const fields = { viewId: rawDoc.viewId, ticket: descriptor.ticket };
      const unpacked: BrowserViewPackage = await browserViewPackages.get(
        this.owner,
        this.opts.deviceId,
        descriptor,
        signal,
        (offset, timeoutMs) =>
          this.transport.mcpAppsInvoke(
            this.opts.deviceId,
            this.opts.sessionId,
            { op: 'package-read', ...fields, offset },
            { timeoutMs },
          ),
      );
      assertViewPackageActive(signal);
      const readyRes = await this.transport.mcpAppsInvoke(
        this.opts.deviceId,
        this.opts.sessionId,
        { op: 'package-ready', ...fields },
        { timeoutMs: PACKAGE_READY_TIMEOUT_MS },
      );
      if ((readyRes as { ok?: unknown } | null)?.ok !== true) {
        throw new Error('MCP_APP_VIEW_UNAVAILABLE');
      }
      assertViewPackageActive(signal);
      const renderContext = this.opts.readHostContext();
      renderPayload = prepareMcpAppPackageSrcdocRender(
        rawDoc,
        unpacked,
        renderContext,
        this.opts.isPageSession && rawDoc.readyWhen === 'document-load',
      );
    } else {
      const renderContext = this.opts.readHostContext();
      renderPayload = prepareMcpAppSrcdocRender(
        rawDoc,
        renderContext,
        this.opts.isPageSession && rawDoc.readyWhen === 'document-load',
      );
    }

    if (this.disposed || this.closing) return;

    this.syncColorScheme(readNaraColorScheme());
    this.postSandboxControl({ type: 'cindy:sandbox-render', ...renderPayload });
    this.controller.sandboxReady();
    void this.flushContext();

    this.maxRevealTimer = setTimeout(() => {
      if (!this.revealedFrame && !this.disposed) {
        this.revealFrame();
      }
    }, REVEAL_MAX_DELAY_MS);
  }

  private clearViewLimitTimer(): void {
    clearTimeout(this.viewLimitTimer);
    this.viewLimitTimer = undefined;
  }

  private scheduleViewLimitRecheck(): void {
    this.clearViewLimitTimer();
    const delay = this.viewLimitRecheckDelayMs;
    this.viewLimitRecheckDelayMs = Math.min(VIEW_LIMIT_RECHECK_MAX_MS, delay * 2);
    this.viewLimitTimer = setTimeout(() => {
      this.viewLimitTimer = undefined;
      if (this.disposed || this.closing || !this.opts.isVisible()) return;
      sharedViewSlots.released(this.owner, this.opts.deviceId, this.opts.deviceId);
    }, delay);
  }

  private async handleViewLimit(waiting: boolean): Promise<boolean> {
    if (this.disposed || this.closing || !this.opts.isVisible()) return false;
    if (this.opts.onWaitingViewSlot) {
      const allowed = await this.opts.onWaitingViewSlot(waiting);
      if (!allowed || this.disposed || this.closing) return false;
    }
    if (waiting) {
      this.scheduleViewLimitRecheck();
    } else {
      this.clearViewLimitTimer();
      const latest = this.opts.readHostContext();
      this.lastSentContext = JSON.stringify(latest);
      this.queuedContext = undefined;
      void this.controller.context(latest).catch(() => undefined);
    }
    this.emitState({
      loading: !waiting,
      error: waiting ? 'thread.mcpApp.viewLimit' : undefined,
    });
    return true;
  }

  private readonly handleWindowMessage = (event: MessageEvent): void => {
    if (this.disposed || !this.iframe || !this.sandboxOrigin) return;
    if (event.source !== this.iframe.contentWindow || event.origin !== this.sandboxOrigin) return;
    const data = event.data as Record<string, unknown> | null;
    if (!data || typeof data !== 'object' || data.bridgeKey !== this.bridgeKey) return;

    if (data.type === 'cindy:sandbox-proxy-ready') {
      if (!this.proxyReadySettled) {
        this.proxyReadySettled = true;
        clearTimeout(this.bootTimer);
        this.bootTimer = undefined;
        this.resolveProxyReady?.();
      }
      return;
    }

    if (data.type === 'cindy:sandbox-guest-loaded') {
      if (!this.handshakeStarted && !this.revealedFrame && !this.disposed && this.staticTimer === undefined) {
        this.staticTimer = setTimeout(() => {
          if (!this.handshakeStarted && !this.revealedFrame && !this.disposed) {
            this.revealFrame();
          }
        }, STATIC_REVEAL_DELAY_MS);
      }
      return;
    }

    if (data.type === 'cindy:sandbox-error') {
      const code = typeof data.code === 'string' ? data.code : 'MCP_APP_SANDBOX_FAILED';
      this.fail(new Error(code));
      return;
    }

    if (data.type === 'cindy:sandbox-rpc' && data.message && typeof data.message === 'object') {
      this.controller.receive(data.message as AppRpc);
    }
  };

  private postSandboxControl(payload: Record<string, unknown>): void {
    if (!this.iframe?.contentWindow || !this.sandboxOrigin) return;
    try {
      this.iframe.contentWindow.postMessage(
        { bridgeKey: this.bridgeKey, ...payload },
        this.sandboxOrigin,
      );
    } catch {
      return;
    }
  }

  private postToGuest(message: AppRpc): void {
    if (this.disposed) return;
    if (message.method === 'ui/notifications/sandbox-resource-ready') return;
    if (!this.closing && hasExecutionComputerFile(message)) {
      this.fail(new Error('MCP_APP_FILES_LOCAL_ONLY'));
      return;
    }
    if (
      message.method === 'ui/notifications/tool-result' ||
      message.method === 'ui/notifications/tool-cancelled'
    ) {
      this.resultDelivered = true;
      this.maybeReveal();
    }
    this.postSandboxControl({ type: 'cindy:sandbox-rpc', message });
  }

  private handleProtocolState(message: AppRpc): void {
    if (this.disposed || this.closing) return;
    if (message.method === 'ui/initialize') {
      this.handshakeStarted = true;
      this.initialized = false;
      this.heightGuard.reset();
    }
    if (message.method === 'ui/notifications/initialized') {
      this.initialized = true;
      this.maybeReveal();
    }
    if (message.method === 'ui/notifications/size-changed') {
      if (this.initialized && this.resultDelivered) {
        this.sizeDelivered = true;
      }
      const rawHeight = message.params?.height;
      const fixed = this.opts.isPageSession || this.state.displayMode === 'fullscreen';
      if (
        !fixed &&
        this.opts.isVisible() &&
        typeof rawHeight === 'number' &&
        Number.isFinite(rawHeight) &&
        rawHeight > 0
      ) {
        const width = this.opts.container.clientWidth;
        if (width > 0) this.heightGuard.resize(width);
        const accepted = this.heightGuard.accept(rawHeight);
        if (width > 0) {
          naraMcpAppHeights.remember(this.heightCacheKey, width, accepted);
        }
        this.emitState({ height: accepted });
      }
      this.maybeReveal();
    }
    if (message.method === 'ui/notifications/sandbox-escape') {
      if (this.state.displayMode !== 'inline') {
        this.emitState({ displayMode: 'inline' });
      }
    }
    if (message.method === 'ui/notifications/host-context-changed') {
      const controls = message.params?.['cindy/host-controls'];
      if (controls && typeof controls === 'object') {
        const canFullscreen = (controls as { fullscreenButton?: unknown }).fullscreenButton === true;
        if (canFullscreen !== this.state.canFullscreen) {
          this.emitState({ canFullscreen });
        }
      }
      const nextMode = message.params?.displayMode;
      if ((nextMode === 'inline' || nextMode === 'fullscreen') && nextMode !== this.state.displayMode) {
        this.emitState({ displayMode: nextMode });
      }
    }
  }

  private maybeReveal(): void {
    if (this.disposed || this.revealedFrame) return;
    if (this.initialized && this.resultDelivered && this.sizeDelivered) {
      this.revealFrame();
      return;
    }
    if (this.initialized && this.resultDelivered && this.revealTimer === undefined) {
      this.revealTimer = setTimeout(() => {
        this.revealFrame();
      }, INITIALIZED_REVEAL_DELAY_MS);
    }
  }

  private revealFrame(): void {
    if (this.disposed || this.revealedFrame) return;
    this.revealedFrame = true;
    clearTimeout(this.revealTimer);
    clearTimeout(this.staticTimer);
    clearTimeout(this.maxRevealTimer);
    this.revealTimer = undefined;
    this.staticTimer = undefined;
    this.maxRevealTimer = undefined;
    if (this.iframe) {
      this.iframe.style.opacity = '1';
      this.iframe.style.pointerEvents = 'auto';
    }
    this.emitState({
      loading: false,
      revealed: true,
      ready: this.opts.isPageSession ? this.sessionReady : true,
    });
  }

  syncColorScheme(scheme: NaraColorScheme, hostContext?: Record<string, unknown>): void {
    if (this.disposed || this.closing) return;
    const themeContext = hostContext
      ? {
          theme: hostContext.theme,
          ...(hostContext.styles ? { styles: hostContext.styles } : {}),
        }
      : undefined;
    this.postSandboxControl(
      themeContext
        ? { type: 'cindy:sandbox-color-scheme', scheme, themeContext }
        : { type: 'cindy:sandbox-color-scheme', scheme },
    );
  }

  setTitle(title: string): void {
    if (this.iframe) {
      this.iframe.title = title;
    }
  }

  updateContext(context: Record<string, unknown>): void {
    if (this.disposed || this.closing) return;
    const serialized = JSON.stringify(context);
    if (serialized === this.lastSentContext && !this.queuedContext) return;
    const width = this.opts.container.clientWidth;
    if (!this.opts.isPageSession && this.state.displayMode !== 'fullscreen' && width > 0) {
      this.heightGuard.resize(width);
    }
    this.queuedContext = context;
    if (this.opened) {
      void this.flushContext();
    }
  }

  private async flushContext(): Promise<void> {
    if (this.flushingContext || this.disposed || this.closing || !this.opened) return;
    this.flushingContext = true;
    let retriedAfterFailure = false;
    try {
      while (!this.disposed && !this.closing && this.queuedContext) {
        const next = this.queuedContext;
        const serialized = JSON.stringify(next);
        this.queuedContext = undefined;
        if (serialized === this.lastSentContext) continue;
        try {
          await this.controller.context(next);
          this.lastSentContext = serialized;
          retriedAfterFailure = false;
        } catch {
          if (!this.queuedContext) {
            this.queuedContext = next;
            break;
          }
          if (retriedAfterFailure) break;
          retriedAfterFailure = true;
        }
      }
    } finally {
      this.flushingContext = false;
    }
  }

  requestDisplayMode(mode: 'inline' | 'fullscreen'): void {
    if (this.disposed || this.closing) return;
    if (mode === 'inline' && this.state.displayMode !== 'inline') {
      this.emitState({ displayMode: 'inline' });
    }
    void this.controller.displayMode(mode).catch(() => undefined);
  }

  private fail(error: unknown, linkLost = false): void {
    if (this.closing || this.disposed) return;
    const errorKey = mapMcpAppErrorKey(error, {
      isPlugin: this.opts.isPlugin,
      isPageSession: this.opts.isPageSession,
    });
    this.emitState({
      loading: false,
      revealed: false,
      ready: false,
      displayMode: 'inline',
      error: errorKey,
      linkLost,
      linkLostAtAcceptEpoch: linkLost ? getDeviceLinkAcceptEpoch(this.opts.deviceId) : undefined,
    });
    void this.close();
  }

  private emitState(patch: Partial<McpAppViewSnapshot>): void {
    if (this.disposed) return;
    this.state = { ...this.state, ...patch };
    this.opts.onStateChange(this.state);
  }

  close(): Promise<void> {
    this.closePromise ??= this.closeInternal();
    return this.closePromise;
  }

  private async closeInternal(): Promise<void> {
    this.closing = true;
    this.packageAbort.abort(new Error('MCP_APP_OPEN_CANCELLED'));
    this.stopLinkWatch?.();
    this.stopLinkWatch = undefined;
    this.stopOwnerWatch?.();
    this.stopOwnerWatch = undefined;
    clearTimeout(this.bootTimer);
    clearTimeout(this.revealTimer);
    clearTimeout(this.staticTimer);
    clearTimeout(this.maxRevealTimer);
    this.clearViewLimitTimer();
    this.bootTimer = undefined;
    this.revealTimer = undefined;
    this.staticTimer = undefined;
    this.maxRevealTimer = undefined;
    if (!this.proxyReadySettled) {
      this.proxyReadySettled = true;
      this.rejectProxyReady?.(new Error('MCP_APP_OPEN_CANCELLED'));
    }

    if (!this.openAttempted) {
      this.postSandboxControl({ type: 'cindy:sandbox-dispose' });
      this.disposed = true;
      window.removeEventListener('message', this.handleWindowMessage);
      this.iframe?.remove();
      this.iframe = null;
      return;
    }

    this.controller.prepareNativeClose();
    if (this.iframe) {
      if (!this.opened) {
        this.postSandboxControl({ type: 'cindy:sandbox-dispose' });
        this.iframe.remove();
        this.iframe = null;
      } else {
        const frame = this.iframe;
        frame.className = 'nara-mcp-app-frame-closing';
        frame.setAttribute('aria-hidden', 'true');
        frame.inert = true;
        Object.assign(frame.style, {
          position: 'fixed',
          top: '0',
          left: '0',
          width: '0px',
          height: '0px',
          opacity: '0',
          pointerEvents: 'none',
          visibility: 'hidden',
        });
        const body = document.body as HTMLElement & {
          moveBefore?: (node: Node, child: Node | null) => void;
        };
        if (frame.isConnected && body?.isConnected && frame.ownerDocument === body.ownerDocument) {
          try {
            body.moveBefore?.(frame, null);
          } catch {
            frame.style.display = 'none';
          }
        }
      }
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, VIEW_CLOSE_TIMEOUT_MS);
    });
    try {
      await Promise.race([this.controller.close().catch(() => undefined), deadline]);
    } finally {
      clearTimeout(timer);
      this.postSandboxControl({ type: 'cindy:sandbox-dispose' });
      this.disposed = true;
      window.removeEventListener('message', this.handleWindowMessage);
      this.iframe?.remove();
      this.iframe = null;
    }
  }
}

export function isRetryableMcpAppError(error: McpAppErrorKey | undefined): boolean {
  return (
    error !== undefined &&
    error !== 'thread.mcpApp.openOnComputer' &&
    error !== 'thread.mcpApp.viewLimit' &&
    error !== 'thread.mcpApp.filesOnExecutionComputer' &&
    error !== 'thread.mcpApp.sessionDisabled' &&
    error !== 'thread.mcpApp.sessionUninstalled' &&
    error !== 'thread.mcpApp.sessionUnavailable'
  );
}

export function mcpAppErrorMessageKey(error: McpAppErrorKey): MessageKey {
  return error;
}
