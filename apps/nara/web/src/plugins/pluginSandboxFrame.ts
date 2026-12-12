import { buildSandboxHostUrl, resolveSandboxOrigin } from '../sandbox/sandboxOrigin';
import { PLUGIN_SANDBOX_BRIDGE_METHOD } from './pluginSandboxHtml';

export function generatePluginBridgeKey(): string {
  const bytes = new Uint8Array(32);
  if (typeof globalThis.crypto?.getRandomValues === 'function') {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  }
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

const SANDBOX_BOOT_TIMEOUT_MS = 12_000;
const SANDBOX_GUEST_READY_TIMEOUT_MS = 12_000;

export interface PluginSandboxMountOptions {
  iframe: HTMLIFrameElement;
  html: string;
  colorScheme: 'light' | 'dark';
  bootTimeoutMs?: number;
  guestReadyTimeoutMs?: number;
  onMessage(payload: Record<string, unknown>): void;
  onEscape?(): void;
  onError?(code: string): void;
}

export interface PluginSandboxController {
  readonly sandboxOrigin: string;
  send(payload: Record<string, unknown>): void;
  setColorScheme(scheme: 'light' | 'dark'): void;
  dispose(): void;
}

export function mountPluginSandbox(options: PluginSandboxMountOptions): PluginSandboxController {
  const sandboxOrigin = resolveSandboxOrigin();
  const parentOrigin =
    typeof window !== 'undefined' && window.location?.origin && window.location.origin !== 'null'
      ? window.location.origin
      : null;
  if (!sandboxOrigin || !parentOrigin) {
    throw new Error('PLUGIN_SANDBOX_UNAVAILABLE');
  }

  const bridgeKey = generatePluginBridgeKey();
  const hostUrl = buildSandboxHostUrl(sandboxOrigin, bridgeKey, parentOrigin);
  let proxyReady = false;
  let guestReady = false;
  let disposed = false;
  let scheme: 'light' | 'dark' = options.colorScheme;
  const queued: Array<Record<string, unknown>> = [];
  let bootTimer: ReturnType<typeof setTimeout> | null = null;
  let guestReadyTimer: ReturnType<typeof setTimeout> | null = null;
  const bootTimeoutMs = options.bootTimeoutMs ?? SANDBOX_BOOT_TIMEOUT_MS;
  const guestReadyTimeoutMs = options.guestReadyTimeoutMs ?? SANDBOX_GUEST_READY_TIMEOUT_MS;

  const isDocumentVisible = () =>
    typeof document === 'undefined' || document.visibilityState !== 'hidden';

  const clearTimers = () => {
    if (bootTimer !== null) {
      clearTimeout(bootTimer);
      bootTimer = null;
    }
    if (guestReadyTimer !== null) {
      clearTimeout(guestReadyTimer);
      guestReadyTimer = null;
    }
  };

  const armPendingTimer = () => {
    if (disposed || !isDocumentVisible()) {
      clearTimers();
      return;
    }
    if (!proxyReady) {
      if (bootTimer === null && bootTimeoutMs > 0) {
        bootTimer = setTimeout(() => {
          bootTimer = null;
          if (!proxyReady && isDocumentVisible()) {
            failSandbox('PLUGIN_SANDBOX_BOOT_TIMEOUT');
          }
        }, bootTimeoutMs);
      }
      return;
    }
    if (!guestReady && guestReadyTimer === null && guestReadyTimeoutMs > 0) {
      guestReadyTimer = setTimeout(() => {
        guestReadyTimer = null;
        if (!guestReady && isDocumentVisible()) {
          failSandbox('PLUGIN_SANDBOX_READY_TIMEOUT');
        }
      }, guestReadyTimeoutMs);
    }
  };

  const handleVisibilityChange = () => {
    armPendingTimer();
  };

  const postToHost = (payload: Record<string, unknown>) => {
    if (disposed) return;
    const target = options.iframe.contentWindow;
    if (!target) return;
    target.postMessage({ bridgeKey, ...payload }, sandboxOrigin);
  };

  const postRpc = (params: Record<string, unknown>) => {
    postToHost({
      type: 'cindy:sandbox-rpc',
      message: {
        jsonrpc: '2.0',
        method: PLUGIN_SANDBOX_BRIDGE_METHOD,
        params,
      },
    });
  };

  const dispose = () => {
    if (disposed) return;
    clearTimers();
    if (proxyReady) {
      try {
        postToHost({ type: 'cindy:sandbox-dispose' });
      } catch {}
    }
    disposed = true;
    queued.length = 0;
    window.removeEventListener('message', handleWindowMessage);
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    }
    try {
      options.iframe.src = 'about:blank';
    } catch {}
  };

  const failSandbox = (code: string) => {
    if (disposed) return;
    dispose();
    options.onError?.(code);
  };

  const handleWindowMessage = (event: MessageEvent) => {
    if (disposed) return;
    if (event.origin !== sandboxOrigin) return;
    if (event.source !== options.iframe.contentWindow) return;
    const data = event.data as Record<string, unknown> | null;
    if (!data || typeof data !== 'object' || data.bridgeKey !== bridgeKey) return;

    if (data.type === 'cindy:sandbox-proxy-ready') {
      if (proxyReady) return;
      proxyReady = true;
      if (bootTimer !== null) {
        clearTimeout(bootTimer);
        bootTimer = null;
      }
      armPendingTimer();
      postToHost({ type: 'cindy:sandbox-color-scheme', scheme });
      postToHost({ type: 'cindy:sandbox-render', html: options.html });
      while (queued.length > 0) {
        postRpc(queued.shift()!);
      }
      return;
    }

    if (data.type === 'cindy:sandbox-error') {
      failSandbox(typeof data.code === 'string' ? data.code : 'PLUGIN_SANDBOX_ERROR');
      return;
    }

    if (data.type === 'cindy:sandbox-rpc' && data.message && typeof data.message === 'object') {
      const msg = data.message as Record<string, unknown>;
      if (msg.jsonrpc !== '2.0') return;
      if (msg.method === 'ui/notifications/sandbox-escape') {
        options.onEscape?.();
        return;
      }
      if (
        msg.method === PLUGIN_SANDBOX_BRIDGE_METHOD &&
        msg.params &&
        typeof msg.params === 'object' &&
        !Array.isArray(msg.params)
      ) {
        const params = msg.params as Record<string, unknown>;
        if (params.type === 'ready' || params.kind === 'ready') {
          guestReady = true;
          if (guestReadyTimer !== null) {
            clearTimeout(guestReadyTimer);
            guestReadyTimer = null;
          }
        }
        options.onMessage(params);
      }
    }
  };

  window.addEventListener('message', handleWindowMessage);
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', handleVisibilityChange);
  }
  armPendingTimer();
  options.iframe.src = hostUrl;

  return {
    sandboxOrigin,
    send(payload: Record<string, unknown>) {
      if (disposed) return;
      if (!proxyReady) {
        queued.push(payload);
        return;
      }
      postRpc(payload);
    },
    setColorScheme(next: 'light' | 'dark') {
      scheme = next;
      if (disposed || !proxyReady) return;
      postToHost({ type: 'cindy:sandbox-color-scheme', scheme: next });
    },
    dispose,
  };
}

function isLoopbackHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  return (
    lower === 'localhost' ||
    lower === '127.0.0.1' ||
    lower === '::1' ||
    lower === '0.0.0.0' ||
    lower.endsWith('.localhost')
  );
}

export function normalizePluginExternalUrl(
  rawUrl: string,
  opts?: { allowLoopback?: boolean; allowHttp?: boolean },
): string | null {
  try {
    const parsed = new URL(rawUrl.trim());
    const allowedProtocol =
      parsed.protocol === 'https:' || (opts?.allowHttp === true && parsed.protocol === 'http:');
    if (!allowedProtocol) return null;
    if (parsed.username || parsed.password) return null;
    if (!opts?.allowLoopback && isLoopbackHostname(parsed.hostname)) return null;
    return parsed.href;
  } catch {
    return null;
  }
}

export function openPluginExternalWindow(url: string): boolean {
  if (typeof window === 'undefined' || typeof window.open !== 'function') return false;
  const popup = window.open('about:blank', '_blank');
  if (!popup) return false;
  try {
    popup.opener = null;
    const meta = popup.document?.createElement('meta');
    if (meta && popup.document.head) {
      meta.name = 'referrer';
      meta.content = 'no-referrer';
      popup.document.head.appendChild(meta);
    }
    popup.location.replace(url);
    return true;
  } catch {
    try {
      popup.close();
    } catch {}
    return false;
  }
}
