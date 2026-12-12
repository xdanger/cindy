import {
  PLUGIN_COLLECTION,
  PLUGIN_PAGE_MAX_BUNDLE_BYTES,
  PLUGIN_SETTINGS_ACTION,
  oauthGhostId,
  oauthId,
  parsePluginOauthAction,
  parsePluginSettingsRequest,
  type PluginOauthAction,
  type PluginOauthRequest,
  type PluginPageAsset,
  type PluginPageFile,
  type PluginSettingsCommand,
} from '@cindy/device-link';
import { uint8ArrayToBase64 } from '../net/browserCrypto';
import { createPluginClientDescriptor, runWithBoundedConcurrency } from './pluginClient';

export interface PluginSettingsIdentity {
  deviceId: string;
  instanceId: string;
  expectedInstalledApproval: string;
}

export interface PluginSettingsDocument {
  pageId: string;
  pluginId: string;
  manifestId: string;
  name: string;
  entry: string;
  files: PluginPageFile[];
  controllerAuthorization?: true;
  documentIsolation?: true;
}

export interface PluginSettingsSession {
  request(request: PluginOauthRequest): Promise<unknown>;
  dispose(): void;
}

export interface PluginSettingsClientOptions {
  identity: PluginSettingsIdentity;
  locale?: string;
  invokeSettingsOpen(request: {
    client: ReturnType<typeof createPluginClientDescriptor>;
    collectionId: string;
    actionId: string;
    resourceRef: { collectionId: string; kind: string; id: string };
    input: Record<string, unknown>;
  }): Promise<{ result?: unknown } | null>;
  openSession(
    action: PluginOauthAction,
    opts?: {
      onStaleSession?: (session: PluginSettingsSession) => void;
      forCleanup?: boolean;
    },
  ): Promise<PluginSettingsSession>;
  assertCurrent(): void;
  assertCleanupCurrent?(): void;
  onAuthorize?(action: PluginOauthAction): Promise<void>;
  now?(): number;
}

const unavailable = () => new Error('PLUGIN_SETTINGS_UNAVAILABLE');

const safePath = (path: unknown): path is string =>
  typeof path === 'string' &&
  path.length > 0 &&
  path.length <= 256 &&
  path.split('/').every((part) => /^[a-zA-Z0-9_][a-zA-Z0-9._-]{0,63}$/.test(part));

export function pluginSettingsMediaType(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 128 || /[\r\n]/.test(value)) {
    return undefined;
  }
  const match = /^([a-z]+\/[a-z0-9.+-]+)(?:;[ \t]*charset=(?:utf-8|"utf-8"))?$/i.exec(value);
  return match?.[1]?.toLowerCase();
}

export function parsePluginSettingsDocument(
  raw: unknown,
  instanceId: string,
): PluginSettingsDocument {
  const doc = raw as PluginSettingsDocument | null;
  if (
    !doc ||
    !oauthId(doc.pageId) ||
    doc.pluginId !== instanceId ||
    !oauthId(doc.manifestId) ||
    typeof doc.name !== 'string' ||
    doc.name.length > 160 ||
    !safePath(doc.entry) ||
    !Array.isArray(doc.files) ||
    doc.files.length === 0 ||
    doc.files.length > 10_000
  ) {
    throw unavailable();
  }
  let total = 0;
  const paths = new Set<string>();
  for (const file of doc.files) {
    if (
      !file ||
      !safePath(file.path) ||
      paths.has(file.path) ||
      !Number.isSafeInteger(file.size) ||
      file.size < 0 ||
      typeof file.mime !== 'string' ||
      !pluginSettingsMediaType(file.mime)
    ) {
      throw unavailable();
    }
    paths.add(file.path);
    total += file.size;
  }
  if (
    total > PLUGIN_PAGE_MAX_BUNDLE_BYTES ||
    !doc.files.some(
      (file) => file.path === doc.entry && pluginSettingsMediaType(file.mime) === 'text/html',
    )
  ) {
    throw unavailable();
  }
  return {
    pageId: doc.pageId,
    pluginId: doc.pluginId,
    manifestId: doc.manifestId,
    name: doc.name,
    entry: doc.entry,
    files: doc.files.map((file) => ({ ...file })),
    ...(doc.documentIsolation === true ? { documentIsolation: true as const } : {}),
    ...(doc.controllerAuthorization === true ? { controllerAuthorization: true as const } : {}),
  };
}

export function isPluginSettingsFetch(path: string, method: string): boolean {
  if (!path.startsWith('/') || path.startsWith('//')) return false;
  let url: URL;
  try {
    url = new URL(path, 'https://plugin.invalid');
  } catch {
    return false;
  }
  if (url.origin !== 'https://plugin.invalid' || url.hash) return false;
  if (method === 'GET' && url.pathname.startsWith('/secrets/')) return false;
  if (/^\/secrets\/[a-z][a-z0-9_]{0,31}\/check$/.test(url.pathname)) return method === 'POST';
  return (
    ['GET', 'PUT', 'POST', 'DELETE'].includes(method) &&
    /^\/(?:kv|models|harnesses|app-context|agent-models|media-models|secrets(?:\/[^/]+)?|oauth(?:\/[^/]+\/(?:client|default|insufficient-scopes|accounts\/[^/]+|connect))?|connections(?:\/[^/]+(?:\/[^/]+)?)?|wake)$/.test(
      url.pathname,
    )
  );
}

export async function readPluginSettingsAsset(
  file: PluginPageFile,
  read: (path: string, offset: number) => Promise<unknown>,
  assertCurrent: () => void,
): Promise<Uint8Array> {
  const bytes = new Uint8Array(file.size);
  for (let offset = 0; offset < file.size; offset += 48 * 1024) {
    assertCurrent();
    const chunk = (await read(file.path, offset)) as {
      base64?: unknown;
      mime?: unknown;
    } | null;
    assertCurrent();
    const expected = Math.min(48 * 1024, file.size - offset);
    if (
      !chunk ||
      chunk.mime !== file.mime ||
      typeof chunk.base64 !== 'string' ||
      chunk.base64.length !== 4 * Math.ceil(expected / 3) ||
      !/^[A-Za-z0-9+/]*={0,2}$/.test(chunk.base64)
    ) {
      throw new Error('PLUGIN_SETTINGS_ASSET_INVALID');
    }
    const decoded = atob(chunk.base64);
    if (decoded.length !== expected) {
      throw new Error('PLUGIN_SETTINGS_ASSET_INVALID');
    }
    for (let i = 0; i < decoded.length; i += 1) {
      bytes[offset + i] = decoded.charCodeAt(i);
    }
  }
  assertCurrent();
  return bytes;
}

export interface LoadedPluginSettingsAssets {
  entryHtml: string;
  files: Map<string, Uint8Array>;
  mimeByFile: Map<string, string>;
  base64ByPath: Record<string, PluginPageAsset>;
}

export async function loadPluginSettingsAssets(
  client: PluginSettingsClient,
  assertCurrent: () => void,
): Promise<LoadedPluginSettingsAssets> {
  const files = new Map<string, Uint8Array>();
  const mimeByFile = new Map<string, string>();
  const base64ByPath: Record<string, PluginPageAsset> = {};
  let totalBytes = 0;

  await runWithBoundedConcurrency(client.document.files, 6, async (file) => {
    assertCurrent();
    const bytes = await readPluginSettingsAsset(
      file,
      (path, offset) => client.send({ kind: 'asset', path, offset }),
      assertCurrent,
    );
    totalBytes += bytes.length;
    if (totalBytes > PLUGIN_PAGE_MAX_BUNDLE_BYTES) {
      throw new Error('PLUGIN_SETTINGS_BUNDLE_TOO_LARGE');
    }
    const cleanMime = pluginSettingsMediaType(file.mime) ?? 'application/octet-stream';
    files.set(file.path, bytes);
    mimeByFile.set(file.path, cleanMime);
    base64ByPath[file.path] = { mime: cleanMime, base64: uint8ArrayToBase64(bytes) };
  });

  assertCurrent();

  const entryBytes = files.get(client.document.entry);
  if (!entryBytes) throw unavailable();
  const entryHtml = new TextDecoder('utf-8').decode(entryBytes);
  return { entryHtml, files, mimeByFile, base64ByPath };
}

export async function openPluginSettingsClient(options: PluginSettingsClientOptions) {
  const identity = { ...options.identity };
  if (
    !oauthId(identity.deviceId) ||
    !oauthGhostId(identity.instanceId) ||
    typeof identity.expectedInstalledApproval !== 'string' ||
    identity.expectedInstalledApproval.length > 4096
  ) {
    throw unavailable();
  }
  const now = options.now ?? Date.now;
  let closed = false;
  const current = () => {
    if (closed) throw unavailable();
    options.assertCurrent();
  };
  current();

  const response = await options.invokeSettingsOpen({
    client: createPluginClientDescriptor(options.locale),
    collectionId: PLUGIN_COLLECTION,
    actionId: 'settings:open',
    resourceRef: {
      collectionId: PLUGIN_COLLECTION,
      kind: 'plugin',
      id: identity.instanceId,
    },
    input: {
      expectedInstalledApproval: identity.expectedInstalledApproval,
      modelPickerRemoteSources: true,
    },
  });
  const document = parsePluginSettingsDocument(response?.result, identity.instanceId);

  const canRunCleanup = () => {
    try {
      (options.assertCleanupCurrent ?? options.assertCurrent)();
      return true;
    } catch {
      return false;
    }
  };

  let pageCloseConfirmed = false;
  let staleSessionCleanupStarted = false;
  let cleanupSessionStarted = false;
  let activeClosePromise: Promise<boolean> | null = null;

  const closeWithSession = async (session: PluginSettingsSession): Promise<void> => {
    try {
      if (activeClosePromise) {
        await activeClosePromise;
      }
      if (pageCloseConfirmed || !canRunCleanup()) return;
      const attempt = session
        .request({
          op: 'settings',
          id: document.pageId,
          command: { kind: 'close' },
        })
        .then(
          () => {
            pageCloseConfirmed = true;
            return true;
          },
          () => false,
        );
      activeClosePromise = attempt;
      await attempt;
    } catch {
    } finally {
      session.dispose();
    }
  };

  const releaseSessionAndPage = (session: PluginSettingsSession) => {
    staleSessionCleanupStarted = true;
    void closeWithSession(session);
  };

  const releasePageWithCleanupSession = () => {
    if (
      pageCloseConfirmed ||
      staleSessionCleanupStarted ||
      cleanupSessionStarted ||
      !canRunCleanup()
    ) {
      return;
    }
    cleanupSessionStarted = true;
    void options
      .openSession(
        {
          requestId: document.pageId,
          actionId: PLUGIN_SETTINGS_ACTION,
          expectedRevision: 0,
        },
        { forCleanup: true },
      )
      .then((session) => closeWithSession(session))
      .catch(() => undefined);
  };

  try {
    current();
  } catch (staleError) {
    releasePageWithCleanupSession();
    throw staleError;
  }

  interface Exchange {
    session: PluginSettingsSession;
    pending: number;
    retired: boolean;
  }

  const sessions = new Set<Exchange>();
  let exchange: Exchange | undefined;
  let renewing: Promise<void> | undefined;
  let renewedAt = 0;
  let sent = 0;

  const connect = async () => {
    current();
    const next = await options.openSession(
      {
        requestId: document.pageId,
        actionId: PLUGIN_SETTINGS_ACTION,
        expectedRevision: 0,
      },
      { onStaleSession: releaseSessionAndPage },
    );
    try {
      current();
    } catch (error) {
      releaseSessionAndPage(next);
      throw error;
    }
    const prior = exchange;
    exchange = { session: next, pending: 0, retired: false };
    sessions.add(exchange);
    if (prior) {
      prior.retired = true;
      if (!prior.pending) {
        prior.session.dispose();
        sessions.delete(prior);
      }
    }
    renewedAt = now();
    sent = 0;
  };

  const send = async (command: PluginSettingsCommand): Promise<unknown> => {
    current();
    if (!parsePluginSettingsRequest({ op: 'settings', id: document.pageId, command })) {
      throw unavailable();
    }
    while (!exchange || now() - renewedAt >= 240_000 || sent >= 1_000) {
      renewing ??= connect().finally(() => {
        renewing = undefined;
      });
      await renewing;
      current();
    }
    current();
    sent += 1;
    const active = exchange!;
    active.pending += 1;
    try {
      const result = await active.session.request({
        op: 'settings',
        id: document.pageId,
        command,
      });
      current();
      return result;
    } catch (error) {
      const mutation =
        (command.kind === 'fetch' && command.method !== 'GET') ||
        command.kind === 'post' ||
        command.kind === 'authorize';
      if (mutation) {
        throw Object.assign(error instanceof Error ? error : unavailable(), {
          settingsOutcome: 'unknown' as const,
        });
      }
      throw error;
    } finally {
      active.pending -= 1;
      if (active.retired && !active.pending && sessions.delete(active)) {
        active.session.dispose();
      }
    }
  };

  try {
    await connect();
  } catch (error) {
    let stale = false;
    try {
      current();
    } catch {
      stale = true;
    }
    closed = true;
    if (stale) {
      releasePageWithCleanupSession();
    }
    throw error;
  }

  return {
    document,
    assertCurrent: current,
    async fetch(path: string, method = 'GET', body?: string) {
      if (!isPluginSettingsFetch(path, method)) {
        throw new Error('PLUGIN_SETTINGS_ENDPOINT_BLOCKED');
      }
      if (/^\/oauth\/[^/]+\/connect$/.test(path) && method === 'POST') {
        if (!options.onAuthorize) {
          throw new Error('PLUGIN_SETTINGS_AUTHORIZATION_UNAVAILABLE');
        }
        current();
        if (document.controllerAuthorization !== true) {
          throw new Error('PLUGIN_SETTINGS_HOST_UPDATE_REQUIRED');
        }
        const action = parsePluginOauthAction(
          await send({
            kind: 'authorize',
            path,
            ...(body === undefined ? {} : { body }),
          }),
        );
        body = undefined;
        if (!action) throw unavailable();
        let failure: unknown;
        try {
          await options.onAuthorize(action);
        } catch (error) {
          failure = error;
        }
        current();
        try {
          return await send({
            kind: 'authorization-result',
            requestId: action.requestId,
          });
        } catch (error) {
          throw failure ?? error;
        }
      }
      return send({
        kind: 'fetch',
        path,
        method,
        ...(body === undefined ? {} : { body }),
      });
    },
    send,
    async close() {
      if (closed) return;
      let cleanup: Promise<boolean> | undefined;
      try {
        (options.assertCleanupCurrent ?? options.assertCurrent)();
        if (exchange && !pageCloseConfirmed) {
          cleanup = exchange.session
            .request({
              op: 'settings',
              id: document.pageId,
              command: { kind: 'close' },
            })
            .then(
              () => {
                pageCloseConfirmed = true;
                return true;
              },
              () => false,
            );
          activeClosePromise = cleanup;
        }
      } catch {}
      closed = true;
      try {
        await cleanup;
      } catch {
      } finally {
        for (const item of sessions) item.session.dispose();
        sessions.clear();
      }
    },
  };
}

export type PluginSettingsClient = Awaited<ReturnType<typeof openPluginSettingsClient>>;
