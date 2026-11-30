import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import WebSocket from 'ws';
import {
  CONTROLLER_CAPABILITY_MAKER_EVENT_BATCH_V1,
  CONTROLLER_CAPABILITY_PLUGIN_ENGINE_SWITCH_INTENT_V1,
  CONTROLLER_CAPABILITY_PROVIDER_LOGO_KINDS_V2,
  CONTROLLER_CAPABILITY_SESSION_LIST_MESSAGES_V1,
  CONTROLLER_CAPABILITY_SESSION_TEXT_SNAPSHOT_V1,
  CONTROLLER_CAPABILITY_SET_MODEL_EXPLICIT_PROVIDER_NULL_V1,
  CONTROLLER_CAPABILITY_TOOL_RESULT_EVENT_TEXT_OPTIONAL_V1,
  DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1,
  DEVICE_LINK_CAPABILITY_HISTORY_VIEW_V1,
  DL_SUBSCRIBE_CHANNEL,
  DL_UNSUBSCRIBE_CHANNEL,
  MAKER_EVENT_BATCH_CHANNEL,
  PROTOCOL_VERSION,
  RoutedDeviceLinkClient,
  expandMakerEventBatchPayload,
  preservedLegacyCustomName,
  resolveRemoteInvokeTimeoutMs,
  type DeviceLinkClientOptions,
  type DeviceLinkConnectionIssue,
  type DeviceLinkStatus,
  type Envelope,
  type LinkAcceptPayload,
  type PresenceSnapshot,
  type PushPayload,
  type Topic,
} from '@cindy/device-link';
import {
  AgentNetSessionLinks,
  agentNetSessionLane,
  routeSessionPeers,
  type PeerLinks,
} from '@cindy/agent-net';
import { createAgentNetNode, type AgentNetNode } from '../../desktop/src/main/device-link/agentNetNode.ts';
import { desktopTransferCodec } from '../../desktop/src/main/device-link/transferCodec.ts';
import { createDnsFallbackLookup } from '../../desktop/src/main/device-link/dnsFallbackLookup.ts';
import { createHostWebSocketAgent, hostOutbound } from '../../host/src/outbound.mjs';
import { getCredentialStore, type NaraConfig } from './config.ts';
import type { NaraAuth } from './auth.ts';

export interface RunnerDevice {
  deviceId: string;
  name: string;
  online: boolean;
  remoteControlEnabled: boolean;
  busy: boolean;
  platform: string;
  appVersion: string;
  lastSeenAt: number;
  transport: 'agent-net' | 'device-link' | 'unknown';
  path: string | null;
  rttMs: number | null;
  linked: boolean;
  isSelf: boolean;
}

export interface ControllerEvent {
  type: 'status' | 'issue' | 'presence' | 'remote-push' | 'link-closed' | 'log';
  data: unknown;
}

const CONTROLLER_CAPABILITIES = [
  DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1,
  DEVICE_LINK_CAPABILITY_HISTORY_VIEW_V1,
  CONTROLLER_CAPABILITY_MAKER_EVENT_BATCH_V1,
  CONTROLLER_CAPABILITY_SESSION_TEXT_SNAPSHOT_V1,
  CONTROLLER_CAPABILITY_SESSION_LIST_MESSAGES_V1,
  CONTROLLER_CAPABILITY_PROVIDER_LOGO_KINDS_V2,
  CONTROLLER_CAPABILITY_SET_MODEL_EXPLICIT_PROVIDER_NULL_V1,
  CONTROLLER_CAPABILITY_TOOL_RESULT_EVENT_TEXT_OPTIONAL_V1,
  CONTROLLER_CAPABILITY_PLUGIN_ENGINE_SWITCH_INTENT_V1,
];

export class NaraController {
  private client: PeerLinks | null = null;
  private agentNet: AgentNetNode | null = null;
  private status: DeviceLinkStatus = 'stopped';
  private issue: DeviceLinkConnectionIssue | null = null;
  private primaryEncrypted = false;
  private presenceById = new Map<string, PresenceSnapshot>();
  private linkedDevices = new Map<string, { accepted: LinkAcceptPayload; topics: Set<Topic> }>();
  private openingLinks = new Map<string, Promise<LinkAcceptPayload>>();
  private listeners = new Set<(event: ControllerEvent) => void>();
  private coreModulePromise: Promise<WebAssembly.Module> | null = null;
  private startedForUserId: string | null = null;
  private startInFlight: Promise<void> | null = null;
  private recentLogs: Array<{ at: number; level: string; message: string }> = [];

  constructor(
    private readonly config: NaraConfig,
    private readonly auth: NaraAuth,
  ) {}

  onEvent(listener: (event: ControllerEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(event: ControllerEvent): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch {
        // isolate listener failures
      }
    }
  }

  private log(level: 'info' | 'warn' | 'error', message: string): void {
    const entry = { at: Date.now(), level, message };
    this.recentLogs.push(entry);
    if (this.recentLogs.length > 120) this.recentLogs.shift();
    console[level === 'error' ? 'error' : level === 'warn' ? 'warn' : 'log'](`[nara] ${message}`);
    this.emit({ type: 'log', data: entry });
  }

  getStatusSnapshot() {
    return {
      status: this.status,
      primaryEncrypted: this.primaryEncrypted,
      agentNetActive: this.agentNet?.active() ?? false,
      issue: this.issue,
      linkedDeviceIds: [...this.linkedDevices.keys()],
      recentLogs: this.recentLogs.slice(-40),
    };
  }

  private async officialFetch<T>(
    baseUrl: string,
    apiPath: string,
    opts: { method?: string; body?: unknown; timeoutMs?: number } = {},
  ): Promise<T> {
    const makeRequest = async (token: string) =>
      hostOutbound.outboundFetch(`${baseUrl}${apiPath}`, {
        method: opts.method ?? 'GET',
        headers: {
          authorization: `Bearer ${token}`,
          ...(opts.body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
        signal: AbortSignal.timeout(opts.timeoutMs ?? 12_000),
      });

    let token = await this.auth.getAccessToken();
    if (!token) throw new Error('尚未登录');
    let response = await makeRequest(token);
    if (response.status === 401) {
      token = await this.auth.refreshAccessToken();
      if (!token) throw new Error('登录态已失效，请重新登录');
      response = await makeRequest(token);
    }
    const text = await response.text();
    let parsed: unknown = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = text;
    }
    if (!response.ok) {
      const errObj = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
      const code =
        (errObj?.error && typeof errObj.error === 'object'
          ? (errObj.error as { code?: string }).code
          : undefined) ??
        (typeof errObj?.code === 'string' ? errObj.code : `HTTP_${response.status}`);
      const msg =
        (errObj?.error && typeof errObj.error === 'object'
          ? (errObj.error as { message?: string }).message
          : undefined) ??
        (typeof errObj?.message === 'string' ? errObj.message : `Request failed (${response.status})`);
      throw Object.assign(new Error(`${code}: ${msg}`), { code, status: response.status });
    }
    return parsed as T;
  }

  async start(): Promise<void> {
    const userId = this.auth.getUserId();
    if (!userId) return;
    if (this.client && this.startedForUserId === userId) return;
    if (this.startInFlight && this.startedForUserId === userId) return this.startInFlight;
    const work = this.startInternal(userId);
    this.startInFlight = work;
    try {
      await work;
    } finally {
      if (this.startInFlight === work) this.startInFlight = null;
    }
  }

  private async startInternal(userId: string): Promise<void> {
    await this.stop();
    this.startedForUserId = userId;
    this.log('info', `启动远控连接 (region=${this.config.region}, deviceId=${this.config.deviceId.slice(0, 8)}…)`);

    const current = () => this.startedForUserId === userId && this.auth.getUserId() === userId;
    const fullLogger = {
      debug: () => undefined,
      info: (...args: unknown[]) => this.log('info', args.map(String).join(' ')),
      warn: (...args: unknown[]) => this.log('warn', args.map(String).join(' ')),
      error: (...args: unknown[]) => this.log('error', args.map(String).join(' ')),
    };
    const lookup = createDnsFallbackLookup({ log: fullLogger });

    const node = createAgentNetNode({
      base: () => this.config.endpoints.agentNetApiBaseUrl,
      subject: () => this.auth.getUserId(),
      deviceId: () => this.config.deviceId,
      deviceName: () => this.config.deviceName,
      enabled: () => current(),
      current,
      readSecret: async (key) => (await getCredentialStore(this.config.dataDir)).read(key),
      writeSecret: async (key, value) => {
        (await getCredentialStore(this.config.dataDir)).write(key, value);
      },
      enroll: (base, body) =>
        this.officialFetch(base, '/api/agent-net/enroll', {
          method: 'POST',
          body,
          timeoutMs: 12_000,
        }),
      fetch: (input, init) => hostOutbound.outboundFetch(input, init),
      createWebSocket: async (url, options) =>
        new WebSocket(url, {
          ...options,
          agent: await createHostWebSocketAgent(url),
        }),
      workerFile: () => (fs.existsSync(this.config.agentNetWorkerPath) ? this.config.agentNetWorkerPath : null),
      coreModule: () =>
        (this.coreModulePromise ??= readFile(this.config.agentNetCorePath)
          .then((bytes) => WebAssembly.compile(bytes))
          .catch((error) => {
            this.coreModulePromise = null;
            throw error;
          })),
      deviceLinkDeviceIds: async () => {
        if (!current()) return null;
        try {
          const listed = await this.officialFetch<{ devices?: Array<{ deviceId?: unknown }> }>(
            this.config.endpoints.deviceLinkApiBaseUrl,
            '/api/device-link/devices',
          );
          return Array.isArray(listed?.devices)
            ? listed.devices.map((d) => d?.deviceId).filter((id): id is string => typeof id === 'string')
            : null;
        } catch {
          return null;
        }
      },
      directoryCacheFile: () => {
        const subject = this.auth.getUserId();
        if (!subject) return null;
        const scope = createHash('sha256')
          .update(JSON.stringify([this.config.endpoints.agentNetApiBaseUrl, subject]))
          .digest('hex')
          .slice(0, 32);
        return path.join(this.config.dataDir, 'agent-net', scope, 'directory.json');
      },
      log: {
        info: (msg) => this.log('info', `[agent-net] ${msg}`),
        warn: (msg) => this.log('warn', `[agent-net] ${msg}`),
      },
    });
    this.agentNet = node;

    const wsUrl = () =>
      this.config.endpoints.deviceLinkApiBaseUrl.replace(/^https:/, 'wss:').replace(/^http:/, 'ws:') +
      '/api/device-link/ws';

    const relayOptions: DeviceLinkClientOptions = {
      getWsUrl: wsUrl,
      getToken: () => this.auth.getAccessToken(),
      getHello: () => ({
        deviceName: this.config.deviceName,
        platform: process.platform,
        app: 'cindy',
        appVersion: this.config.appVersion,
        remoteControlEnabled: false,
        busy: false,
        capabilities: [],
      }),
      transferCodec: desktopTransferCodec,
      peerResetReadRetry: true,
      peerFailurePolicy: 'isolate-peer',
      timing: { pingIntervalMs: 15_000 },
      logger: {
        debug: () => undefined,
        info: (...args) => this.log('info', args.map(String).join(' ')),
        warn: (...args) => this.log('warn', args.map(String).join(' ')),
        error: (...args) => this.log('error', args.map(String).join(' ')),
      },
      createWebSocket: async (url, headers) =>
        new WebSocket(url, {
          headers,
          agent: await createHostWebSocketAgent(url),
          lookup,
        } as WebSocket.ClientOptions),
    };

    let encrypted = false;
    let facade: PeerLinks | null = null;
    let sessionLinks!: AgentNetSessionLinks;
    const routed: RoutedDeviceLinkClient = new RoutedDeviceLinkClient(
      {
        ...relayOptions,
        reliablePeerTransport: () => encrypted,
        transportAttestation: node.transportAttestation,
        verifyTransportAttestation: (peer, requestId, proof) =>
          encrypted || node.verifyTransportAttestation(peer, requestId, proof),
        getToken: async () => {
          await Promise.race([
            node.prepareTransportStatement(),
            new Promise<void>((resolve) => setTimeout(resolve, 2_000).unref?.()),
          ]);
          return node.active() ? 'agent-net-local-node' : relayOptions.getToken();
        },
        createWebSocket: async (url, headers) => {
          encrypted = false;
          this.primaryEncrypted = false;
          const socket = await node.openSocket(userId);
          if (socket) {
            encrypted = true;
            this.primaryEncrypted = true;
            this.log('info', '已通过 Agent-Net 加密通道建立主连接');
            return socket as unknown as WebSocket;
          }
          this.log('warn', 'Agent-Net 未激活，回退到官方 Device Link Relay');
          return relayOptions.createWebSocket!(url, headers);
        },
      },
      undefined,
      {
        active: () => node.active(),
        useForPeer: node.shouldUseLegacyPeer,
        probeForPeer: node.shouldProbeLegacyPeer,
        primaryCapability: 'agent-net-node-v2',
        prefersPrimary: node.prefersPrimary,
        openOnPrimary: (peer, payload, timeoutMs, primary): Promise<LinkAcceptPayload> =>
          sessionLinks.openAttested(peer, payload, timeoutMs, primary),
        options: {
          ...relayOptions,
          transportCapabilities: () => (node.active() ? ['agent-net-node-v2'] : []),
          transportAttestation: node.transportAttestation,
          verifyTransportAttestation: node.verifyTransportAttestation,
        },
      },
    );

    sessionLinks = new AgentNetSessionLinks({
      session: node.session,
      connectionEpoch: (peer): number => (facade ?? routed).connectionFor(peer).getConnectionEpoch(),
      selfDeviceId: (): string | null => routed.getSelfDeviceId(),
      transferCodec: desktopTransferCodec,
      path: (peer) => node.route(peer).path,
      rttMs: (peer) => node.route(peer).rttMs,
      onRelayStall: (peer) => node.relayStalled(peer),
      connectedAt: node.connectedAt,
      connect: node.connect,
      agentNetPeer: node.agentNetPeer,
      log: {
        debug: () => undefined,
        info: (msg: string, ...rest: unknown[]) => this.log('info', `[session] ${msg} ${rest.map(String).join(' ')}`.trim()),
        warn: (msg: string, ...rest: unknown[]) => this.log('warn', `[session] ${msg} ${rest.map(String).join(' ')}`.trim()),
        error: (msg: string, ...rest: unknown[]) => this.log('error', `[session] ${msg} ${rest.map(String).join(' ')}`.trim()),
      },
    });
    node.useSessions({ laneFor: agentNetSessionLane, handlers: (peer) => sessionLinks.handlers(peer) });
    facade = routeSessionPeers(routed, sessionLinks, {
      debug: () => undefined,
    });

    facade.onStatusChange((status) => {
      this.status = status;
      this.log('info', `连接状态变更：${status}${this.primaryEncrypted ? ' (Agent-Net 加密)' : ''}`);
      if (status !== 'online') {
        this.linkedDevices.clear();
      }
      this.emit({ type: 'status', data: this.getStatusSnapshot() });
    });

    facade.onConnectionIssue((issue) => {
      this.issue = issue;
      if (issue) {
        this.log('warn', `连接异常：${issue.kind}${issue.detail ? ` (${issue.detail})` : ''}`);
        if (issue.kind === 'auth-failed') {
          void this.auth.refreshAccessToken();
        }
      }
      this.emit({ type: 'issue', data: issue });
    });

    facade.onPresenceChanged((snap) => {
      this.presenceById.set(snap.deviceId, snap);
      if (!snap.online) {
        this.linkedDevices.delete(snap.deviceId);
      }
      this.emit({ type: 'presence', data: snap });
    });

    facade.onFrame((env: Envelope) => {
      if (env.kind === 'push' && env.src) {
        this.handleInboundPush(env.src, env.payload as PushPayload | undefined);
      } else if (env.kind === 'link-close' && env.src) {
        this.linkedDevices.delete(env.src);
        this.emit({ type: 'link-closed', data: { deviceId: env.src, payload: env.payload } });
      }
    });

    this.client = facade;
    facade.start();
  }

  private handleInboundPush(deviceId: string, payload: PushPayload | undefined): void {
    if (!payload || typeof payload.channel !== 'string') return;
    if (payload.channel === MAKER_EVENT_BATCH_CHANNEL) {
      const expanded = expandMakerEventBatchPayload(payload.payload);
      if (expanded) {
        for (const item of expanded) {
          this.emit({
            type: 'remote-push',
            data: { deviceId, channel: 'maker:event', payload: item },
          });
        }
        return;
      }
    }
    this.emit({
      type: 'remote-push',
      data: { deviceId, channel: payload.channel, payload: payload.payload },
    });
  }

  async stop(): Promise<void> {
    this.startedForUserId = null;
    this.linkedDevices.clear();
    this.openingLinks.clear();
    this.presenceById.clear();
    this.client?.stop();
    this.client = null;
    this.agentNet?.close();
    this.agentNet = null;
    this.status = 'stopped';
    this.primaryEncrypted = false;
    this.issue = null;
    this.emit({ type: 'status', data: this.getStatusSnapshot() });
  }

  async listDevices(): Promise<RunnerDevice[]> {
    const byId = new Map<string, RunnerDevice>();
    const selfId = this.config.deviceId;

    const legacyNameMetaById = new Map<string, { name: string; selfName?: string | null }>();
    try {
      const listed = await this.officialFetch<{
        devices?: Array<{
          deviceId: string;
          name?: string | null;
          deviceName?: string | null;
          selfName?: string | null;
          platform?: string;
          appVersion?: string;
          online?: boolean;
          remoteControlEnabled?: boolean;
          busy?: boolean;
          lastSeenAt?: number | string | null;
        }>;
      }>(this.config.endpoints.deviceLinkApiBaseUrl, '/api/device-link/devices');
      for (const d of listed?.devices ?? []) {
        if (!d?.deviceId) continue;
        const parsedLastSeen =
          typeof d.lastSeenAt === 'number' && Number.isFinite(d.lastSeenAt)
            ? d.lastSeenAt
            : typeof d.lastSeenAt === 'string' && d.lastSeenAt.trim()
              ? Date.parse(d.lastSeenAt) || 0
              : 0;
        const name = d.name || d.deviceName || d.selfName || d.deviceId.slice(0, 8);
        legacyNameMetaById.set(d.deviceId, {
          name,
          ...(Object.prototype.hasOwnProperty.call(d, 'selfName') ? { selfName: d.selfName ?? null } : {}),
        });
        byId.set(d.deviceId, {
          deviceId: d.deviceId,
          name,
          online: Boolean(d.online),
          remoteControlEnabled: Boolean(d.remoteControlEnabled),
          busy: Boolean(d.busy),
          platform: d.platform ?? 'unknown',
          appVersion: d.appVersion ?? '',
          lastSeenAt: parsedLastSeen,
          transport: 'device-link',
          path: null,
          rttMs: null,
          linked: this.linkedDevices.has(d.deviceId),
          isSelf: d.deviceId === selfId,
        });
      }
    } catch (error) {
      this.log('warn', `拉取 Device Link 设备目录失败：${error instanceof Error ? error.message : String(error)}`);
    }

    if (this.agentNet?.active()) {
      try {
        const api = await this.agentNet.member();
        const directory = await api.directory(AbortSignal.timeout(8_000));
        for (const entry of directory) {
          const id = entry.certificate.deviceId;
          const existing = byId.get(id);
          const route = this.agentNet.route(id);
          const preserved = preservedLegacyCustomName(legacyNameMetaById.get(id), {
            name: entry.name ?? '',
            selfName: entry.selfName ?? null,
          });
          byId.set(id, {
            deviceId: id,
            name: preserved || entry.name || existing?.name || id.slice(0, 8),
            online: Boolean(entry.online) || Boolean(existing?.online),
            remoteControlEnabled: Boolean(entry.remoteControlEnabled) || Boolean(existing?.remoteControlEnabled),
            busy: entry.busy === true || Boolean(existing?.busy),
            platform: existing?.platform ?? 'desktop',
            appVersion: existing?.appVersion ?? '',
            lastSeenAt: Math.max(
              typeof entry.lastSeenAt === 'number' && Number.isFinite(entry.lastSeenAt) ? entry.lastSeenAt : 0,
              existing?.lastSeenAt ?? 0,
            ),
            transport: 'agent-net',
            path: route.path,
            rttMs: route.rttMs,
            linked: this.linkedDevices.has(id),
            isSelf: id === selfId,
          });
        }
      } catch (error) {
        this.log('warn', `拉取 Agent-Net 名册失败：${error instanceof Error ? error.message : String(error)}`);
      }
    }

    for (const [id, snap] of this.presenceById.entries()) {
      const existing = byId.get(id);
      const route = this.agentNet?.active() ? this.agentNet.route(id) : { path: null, rttMs: null };
      const anPeer = this.agentNet?.agentNetPeer(id);
      byId.set(id, {
        deviceId: id,
        name: existing?.name || snap.deviceName || snap.selfName || id.slice(0, 8),
        online: snap.online,
        remoteControlEnabled: snap.remoteControlEnabled,
        busy: snap.busy,
        platform: snap.platform || existing?.platform || 'unknown',
        appVersion: snap.appVersion || existing?.appVersion || '',
        lastSeenAt:
          Math.max(
            typeof snap.lastSeenAt === 'number' && Number.isFinite(snap.lastSeenAt) ? snap.lastSeenAt : 0,
            existing?.lastSeenAt ?? 0,
          ) || (snap.online ? Date.now() : 0),
        transport: anPeer === 'online' ? 'agent-net' : existing?.transport ?? 'device-link',
        path: route.path ?? existing?.path ?? null,
        rttMs: route.rttMs ?? existing?.rttMs ?? null,
        linked: this.linkedDevices.has(id),
        isSelf: id === selfId,
      });
    }

    return [...byId.values()]
      .filter((d) => !d.isSelf)
      .sort(
        (a, b) =>
          Number(b.online) - Number(a.online) ||
          Number(b.remoteControlEnabled) - Number(a.remoteControlEnabled) ||
          b.lastSeenAt - a.lastSeenAt,
      );
  }

  private requireClient(): PeerLinks {
    if (!this.client) throw new Error('远控客户端尚未启动，请先登录');
    return this.client;
  }

  async ensureLink(deviceId: string): Promise<LinkAcceptPayload> {
    const client = this.requireClient();
    const existing = this.linkedDevices.get(deviceId);
    if (existing && !client.needsLinkRecovery(deviceId)) {
      return existing.accepted;
    }
    const inflight = this.openingLinks.get(deviceId);
    if (inflight) return inflight;

    const work = (async () => {
      if (this.agentNet?.active()) {
        await this.agentNet.connect(deviceId).catch(() => false);
      }
      const accepted = await client.openLink(deviceId, {
        controllerName: this.config.deviceName,
        protocolVersion: PROTOCOL_VERSION,
        appVersion: this.config.appVersion,
        capabilities: CONTROLLER_CAPABILITIES,
      });
      this.linkedDevices.set(deviceId, { accepted, topics: new Set() });
      const route = this.agentNet?.route(deviceId);
      this.log(
        'info',
        `已建链 ${deviceId.slice(0, 8)}… (appVersion=${accepted.appVersion}, path=${route?.path ?? 'relay'})`,
      );
      return accepted;
    })();

    this.openingLinks.set(deviceId, work);
    try {
      return await work;
    } finally {
      this.openingLinks.delete(deviceId);
    }
  }

  async invoke<T = unknown>(
    deviceId: string,
    channel: string,
    args: unknown[] = [],
    opts?: { beforeDispatch?: () => void },
  ): Promise<T> {
    const client = this.requireClient();
    await this.ensureLink(deviceId);
    opts?.beforeDispatch?.();
    const timeoutMs = resolveRemoteInvokeTimeoutMs(channel, args, 'desktop');
    const result = await client.invoke(
      deviceId,
      { channel, args },
      timeoutMs,
      opts?.beforeDispatch ? { beforeDispatch: opts.beforeDispatch } : undefined,
    );
    if (!result.ok) {
      const code = result.error?.code ?? 'REMOTE_ERROR';
      const message = result.error?.message ?? 'Remote invocation failed';
      throw Object.assign(new Error(`[${code}] ${message}`), { code });
    }
    return result.result as T;
  }

  async subscribe(deviceId: string, topics: Topic[]): Promise<void> {
    if (topics.length === 0) return;
    await this.invoke(deviceId, DL_SUBSCRIBE_CHANNEL, [
      {
        topics,
        controllerName: this.config.deviceName,
        capabilities: CONTROLLER_CAPABILITIES,
      },
    ]);
    const entry = this.linkedDevices.get(deviceId);
    if (entry) {
      for (const topic of topics) entry.topics.add(topic);
    }
  }

  async unsubscribe(deviceId: string, topics: Topic[]): Promise<void> {
    if (topics.length === 0) return;
    await this.invoke(deviceId, DL_UNSUBSCRIBE_CHANNEL, [
      {
        topics,
        controllerName: this.config.deviceName,
      },
    ]);
    const entry = this.linkedDevices.get(deviceId);
    if (entry) {
      for (const topic of topics) entry.topics.delete(topic);
    }
  }

  async closeDevice(deviceId: string): Promise<void> {
    const client = this.client;
    if (!client) return;
    this.linkedDevices.delete(deviceId);
    client.closeLink(deviceId, 'user', 'outbound');
  }
}
