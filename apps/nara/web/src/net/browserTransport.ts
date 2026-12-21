/**
 * Browser Link-only `@cindy/agent-net` Transport implementation backed by `BrowserWasmEndpoint`.
 * Supports full end-to-end encrypted Noise sessions + Session v1/v2 multiplexed lanes & body streams
 * over the WebSocket relay uplink.
 */
import {
  AGENT_NET_WEBRTC_CONTROL_MAX_BYTES,
  AgentNetWebRtcOverlay,
  ChannelEvents,
  decodeUtf8,
  utf8,
  type AgentNetRtcPeerPort,
  type NetworkChangedOptions,
  type PeerChannel,
  type RosterEntry,
  type Transport,
  type TransportOptions,
} from '@cindy/agent-net/portable';
import { bytesToHex, hexToBytes } from './browserCrypto';
import {
  BrowserWasmEndpoint,
  type BrowserRecvStream,
  type BrowserSendStream,
  type BrowserWasmConnection,
  type BrowserWasmLink,
} from './browserWasmEndpoint';

const PROLOGUE = 'cindy/agent-net/device-link/2';
const SEND_PACKET_SIZE = 1350 - 33;
// High-RTT / lossy relay links (e.g. cross-border cellular or in-flight Wi-Fi) need >5s to finish
// a 2-RTT Noise handshake plus retransmissions; 9.5s nearly doubles the window while staying
// strictly below `AgentNetSocket.adopt()`'s 10s `REDIAL_TAKEOVER_MS` so simultaneous dials are
// never mistaken for a fresh redial.
const CONNECT_TIMEOUT_MS = 9_500;
const DRAIN_TIMEOUT_MS = 2_000;
const DATA = 0x44;
const CONTROL = 0x43;
// Noise handshake datagram types in packages/agent-net-core/src/{secure,admission}.rs.
// Data packets have top 3 bits `101` (0xa0..0xbf) and never overlap these `100` types.
const NOISE_INITIATION = 0x81;
const NOISE_RESPONSE = 0x82;
const NOISE_COOKIE_REPLY = 0x83;
const isNoiseHandshakeDatagram = (datagram: Uint8Array): boolean => {
  const kind = datagram[0];
  return kind === NOISE_INITIATION || kind === NOISE_RESPONSE || kind === NOISE_COOKIE_REPLY;
};
// Must match canonical Agent-Net wire constants in packages/agent-net/src/types.ts.
const AGENT_NET_SESSION_V1 = 'agent-net-session-v1';
const AGENT_NET_SESSION_V2 = 'agent-net-session-v2';
const SESSION_BODY_KIND = 0x33;
const MAX_CHANNEL_PENDING_BYTES = 8 * 1024 * 1024;
const MAX_EARLY_SESSION_BYTES = 16 * 1024 * 1024;
const EARLY_BODY_EVENT_BYTES = 64;

type SessionLaneName = 'control' | 'normal' | 'background';
const SESSION_LANE_KINDS: Record<SessionLaneName, number> = {
  control: 0x30,
  normal: 0x31,
  background: 0x32,
};
const SESSION_LANE_PRIORITY: Record<SessionLaneName, 'interactive' | 'normal' | 'background'> = {
  control: 'interactive',
  normal: 'normal',
  background: 'background',
};
const SESSION_LANE_BY_KIND = new Map<number, SessionLaneName>([
  [SESSION_LANE_KINDS.control, 'control'],
  [SESSION_LANE_KINDS.normal, 'normal'],
  [SESSION_LANE_KINDS.background, 'background'],
]);

export class BrowserCoreChannel implements PeerChannel {
  readonly remoteId: string;
  readonly sessionBodies = true;
  private readonly events = new ChannelEvents();
  private closeTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly outbound: BrowserSendStream;
  private readonly control: BrowserSendStream;
  private sessionCapable = false;
  private sessionsDeclared = false;
  private bodiesDeclared = false;
  private peerSessionFeatures: string[] = [];
  private readonly sessionCapableHandlers: Array<() => void> = [];
  private sessionStreams: Record<SessionLaneName, BrowserSendStream> | null = null;
  private sessionHandler: ((lane: SessionLaneName, bytes: Uint8Array) => void) | null = null;
  private earlySession: Array<[SessionLaneName, Uint8Array]> = [];
  private earlySessionBytes = 0;
  private readonly bodyStreams = new Map<BrowserSendStream, SessionLaneName>();
  private bodyHandler: ((key: number, bytes: Uint8Array | null) => void) | null = null;
  private earlyBodies: Array<[number, Uint8Array | null]> = [];
  private readonly pathHandlers: Array<(path: 'direct' | 'relay' | null) => void> = [];
  private webrtcPort: AgentNetRtcPeerPort | null = null;
  private earlyRtcControls: Record<string, unknown>[] = [];
  private peerPathPreference: 'auto' | 'direct' | 'relay' = 'auto';
  private peerAutoRelay = false;
  private peerPreferRelay = false;
  private peerRelayVia: 'udp' | 'websocket' | 'webrtc' | null = null;
  private announcedRelayVia: 'websocket' | 'webrtc' = 'websocket';

  constructor(
    private readonly connection: BrowserWasmConnection,
    private readonly webrtcOverlay: AgentNetWebRtcOverlay | null = null,
    private readonly webrtcDeviceId: string | null = null,
    private readonly deliverWebRtcDatagram?: (datagram: Uint8Array) => void,
  ) {
    this.remoteId = bytesToHex(connection.remotePublicKey);
    this.outbound = connection.openStream('normal');
    this.outbound.write(Uint8Array.of(DATA));
    this.control = connection.openStream('interactive');
    this.control.write(Uint8Array.of(CONTROL));
    this.control.write(utf8(`${JSON.stringify({ relayVia: 'websocket' })}\n`));

    connection.on('stream', (stream: BrowserRecvStream) => {
      let kind: number | null = null;
      let text = '';
      let bodyKey: number | null = null;
      const keyBytes: number[] = [];

      stream.on('data', (bytes: Uint8Array) => {
        let chunk = bytes;
        if (kind === null) {
          kind = chunk[0] ?? null;
          chunk = chunk.subarray(1);
        }
        if (kind === DATA) {
          if (chunk.length) this.events.data(chunk);
          return;
        }
        if (kind === SESSION_BODY_KIND) {
          if (!this.bodiesDeclared) {
            this.close({ drain: false });
            return;
          }
          while (bodyKey === null && chunk.length) {
            keyBytes.push(chunk[0]!);
            chunk = chunk.subarray(1);
            if (keyBytes.length === 4) {
              bodyKey = new DataView(Uint8Array.from(keyBytes).buffer).getUint32(0, false);
            }
          }
          if (bodyKey !== null && chunk.length) this.sessionBody(bodyKey, chunk);
          return;
        }
        const lane = kind !== null ? SESSION_LANE_BY_KIND.get(kind) : undefined;
        if (lane) {
          if (chunk.length) this.sessionData(lane, chunk);
          return;
        }
        if (kind !== CONTROL || chunk.length > AGENT_NET_WEBRTC_CONTROL_MAX_BYTES * 4) {
          this.close({ drain: false });
          return;
        }
        text += decodeUtf8(chunk);
        for (let end = text.indexOf('\n'); end >= 0; end = text.indexOf('\n')) {
          if (end > AGENT_NET_WEBRTC_CONTROL_MAX_BYTES) {
            this.close({ drain: false });
            return;
          }
          this.onControl(text.slice(0, end));
          text = text.slice(end + 1);
          if (this.events.closed) return;
        }
        if (text.length > AGENT_NET_WEBRTC_CONTROL_MAX_BYTES) {
          this.close({ drain: false });
          return;
        }
      });

      stream.on('end', () => {
        if (kind === DATA) this.close();
        if (kind === SESSION_BODY_KIND && bodyKey !== null) this.sessionBody(bodyKey, null);
      });
    });

    connection.on('close', () => {
      clearTimeout(this.closeTimer);
      this.closeTimer = undefined;
      if (this.webrtcDeviceId && this.webrtcPort) {
        this.webrtcOverlay?.detachPeer(this.webrtcDeviceId, this.webrtcPort);
        this.webrtcPort = null;
      }
      this.events.close();
    });
  }

  onAdopted(): void {
    if (this.events.closed || this.webrtcPort || !this.webrtcOverlay || !this.webrtcDeviceId || !this.deliverWebRtcDatagram) {
      return;
    }
    const deviceId = this.webrtcDeviceId;
    const deliver = this.deliverWebRtcDatagram;
    const port: AgentNetRtcPeerPort = {
      sendControl: (message) => {
        if (!this.events.closed) this.control.write(utf8(`${JSON.stringify(message)}\n`));
      },
      deliverDatagram: (datagram) => deliver(datagram),
      relayRttMs: () => {
        const srtt = this.stats()?.srttUs;
        return typeof srtt === 'number' && srtt > 0 ? srtt / 1000 : null;
      },
      isRelayPreferred: () => this.peerPreferRelay,
      isDirectPreferred: () => this.peerPathPreference === 'direct',
      onActiveChanged: () => {
        if (!this.events.closed) {
          const nextRelayVia: 'websocket' | 'webrtc' =
            this.webrtcOverlay?.webrtcRoute(deviceId) === 'turn' ? 'webrtc' : 'websocket';
          if (nextRelayVia !== this.announcedRelayVia) {
            this.announcedRelayVia = nextRelayVia;
            this.control.write(utf8(`${JSON.stringify({ relayVia: nextRelayVia })}\n`));
          }
          const nextPath = this.path();
          for (const handler of this.pathHandlers) handler(nextPath);
        }
      },
    };
    this.webrtcPort = port;
    this.webrtcOverlay.attachPeer(deviceId, port);
    for (const queued of this.earlyRtcControls.splice(0)) {
      this.webrtcOverlay.onControl(deviceId, queued);
    }
  }

  private onControl(line: string): void {
    let message: {
      session?: unknown;
      pathPreference?: unknown;
      autoRelay?: unknown;
      relayVia?: unknown;
      rtc?: unknown;
      rtcSignal?: unknown;
    };
    try {
      message = JSON.parse(line) as {
        session?: unknown;
        pathPreference?: unknown;
        autoRelay?: unknown;
        relayVia?: unknown;
        rtc?: unknown;
        rtcSignal?: unknown;
      };
    } catch {
      return;
    }
    if (!message || typeof message !== 'object' || this.events.closed) return;
    if (message.relayVia === 'udp' || message.relayVia === 'websocket' || message.relayVia === 'webrtc') {
      this.peerRelayVia = message.relayVia;
    }
    const prevDirectPreferred = this.peerPathPreference === 'direct';
    if (
      message.pathPreference === 'auto' ||
      message.pathPreference === 'direct' ||
      message.pathPreference === 'relay'
    ) {
      this.peerPathPreference = message.pathPreference;
    }
    if (typeof message.autoRelay === 'boolean') {
      this.peerAutoRelay = message.autoRelay;
    }
    const nextDirectPreferred = this.peerPathPreference === 'direct';
    const nextPreferRelay =
      this.peerPathPreference === 'relay' ||
      (this.peerPathPreference === 'auto' && this.peerAutoRelay);
    if (nextPreferRelay !== this.peerPreferRelay) {
      this.peerPreferRelay = nextPreferRelay;
      if (this.webrtcDeviceId && this.webrtcPort) {
        this.webrtcOverlay?.setRelayPreferred(this.webrtcDeviceId, nextPreferRelay, this.webrtcPort);
      }
    }
    if (nextDirectPreferred !== prevDirectPreferred && this.webrtcDeviceId && this.webrtcPort) {
      this.webrtcOverlay?.setDirectPreferred(this.webrtcDeviceId, nextDirectPreferred, this.webrtcPort);
    }
    if (this.webrtcDeviceId) {
      const record = message as Record<string, unknown>;
      if (record.rtc !== undefined || record.rtcSignal !== undefined) {
        if (this.webrtcPort) {
          this.webrtcOverlay?.onControl(this.webrtcDeviceId, record, this.webrtcPort);
        } else if (this.earlyRtcControls.length < 8) {
          this.earlyRtcControls.push(record);
        }
      }
    }
    if (Array.isArray(message.session) && message.session.includes(AGENT_NET_SESSION_V1) && !this.sessionCapable) {
      this.sessionCapable = true;
      this.peerSessionFeatures = message.session
        .filter((v): v is string => typeof v === 'string' && v !== AGENT_NET_SESSION_V1 && v.length <= 64)
        .slice(0, 16);
      for (const handler of this.sessionCapableHandlers.splice(0)) handler();
    }
  }

  send(bytes: Uint8Array): void {
    if (this.events.closed) return;
    if (this.bufferedAmount + bytes.length > MAX_CHANNEL_PENDING_BYTES) {
      throw new Error('AGENT_NET_TRANSPORT_BACKPRESSURE');
    }
    this.outbound.write(bytes);
  }

  get bufferedAmount(): number {
    return this.outbound.pendingBytes + this.control.pendingBytes;
  }

  onData(handler: (bytes: Uint8Array) => void): void {
    this.events.onData(handler);
  }

  onClose(handler: () => void): void {
    this.events.onClose(handler);
  }

  onDrain(handler: () => void): void {
    this.connection.on('drain', handler);
  }

  declareSessions(features: readonly string[] = []): void {
    if (this.sessionsDeclared || this.events.closed) return;
    this.sessionsDeclared = true;
    this.bodiesDeclared = features.includes(AGENT_NET_SESSION_V2);
    this.control.write(utf8(`${JSON.stringify({ session: [AGENT_NET_SESSION_V1, ...features] })}\n`));
  }

  sessionFeatures(): readonly string[] {
    return this.peerSessionFeatures;
  }

  onSessionCapable(handler: () => void): void {
    if (this.sessionCapable) handler();
    else this.sessionCapableHandlers.push(handler);
  }

  sessionWire(): ReturnType<NonNullable<PeerChannel['sessionWire']>> {
    if (!this.sessionCapable || this.events.closed) return null;
    if (!this.sessionStreams) {
      const open = (lane: SessionLaneName) => {
        const stream = this.connection.openStream(SESSION_LANE_PRIORITY[lane]);
        stream.write(Uint8Array.of(SESSION_LANE_KINDS[lane]));
        return stream;
      };
      this.sessionStreams = {
        control: open('control'),
        normal: open('normal'),
        background: open('background'),
      };
    }
    const streams = this.sessionStreams;
    const channel = this;
    return {
      write: (lane, bytes) => {
        if (!this.events.closed) streams[lane].write(bytes);
      },
      get bufferedAmount() {
        return (
          streams.control.pendingBytes +
          streams.control.coreBufferedBytes +
          streams.normal.pendingBytes +
          streams.normal.coreBufferedBytes +
          streams.background.pendingBytes +
          channel.bodiesBuffered()
        );
      },
      onData: (handler) => {
        this.sessionHandler = handler;
        for (const [lane, bytes] of this.earlySession.splice(0)) handler(lane, bytes);
        this.earlySessionBytes = 0;
      },
      openBody: (lane, key) => this.openBody(lane, key),
      onBody: (handler) => {
        this.bodyHandler = handler;
        for (const [key, bytes] of this.earlyBodies.splice(0)) handler(key, bytes);
      },
      onDrain: (handler) => this.onDrain(handler),
    };
  }

  private bodiesBuffered(): number {
    let total = 0;
    for (const [stream, lane] of this.bodyStreams) {
      const buffered = stream.pendingBytes + (lane === 'background' ? 0 : stream.coreBufferedBytes);
      if (buffered === 0 && stream.handedOver) this.bodyStreams.delete(stream);
      else total += buffered;
    }
    return total;
  }

  private openBody(lane: SessionLaneName, key: number) {
    if (this.events.closed) return null;
    let stream: BrowserSendStream;
    try {
      stream = this.connection.openStream(SESSION_LANE_PRIORITY[lane]);
    } catch {
      return null;
    }
    const head = new Uint8Array(5);
    head[0] = SESSION_BODY_KIND;
    new DataView(head.buffer).setUint32(1, key, false);
    stream.write(head);
    this.bodyStreams.set(stream, lane);
    return {
      write: (bytes: Uint8Array) => {
        if (!this.events.closed) stream.write(bytes);
      },
      finish: () => stream.finish(),
      abandon: () => {
        if (stream.abandon() === null) stream.finish();
        this.bodyStreams.delete(stream);
      },
    };
  }

  private sessionBody(key: number, bytes: Uint8Array | null): void {
    if (this.bodyHandler) {
      this.bodyHandler(key, bytes);
      return;
    }
    this.earlySessionBytes += (bytes?.length ?? 0) + EARLY_BODY_EVENT_BYTES;
    if (this.earlySessionBytes > MAX_EARLY_SESSION_BYTES) {
      this.close({ drain: false });
      return;
    }
    this.earlyBodies.push([key, bytes && bytes.slice()]);
  }

  private sessionData(lane: SessionLaneName, bytes: Uint8Array): void {
    if (this.sessionHandler) {
      this.sessionHandler(lane, bytes);
      return;
    }
    this.earlySessionBytes += bytes.length;
    if (this.earlySessionBytes > MAX_EARLY_SESSION_BYTES) {
      this.close({ drain: false });
      return;
    }
    this.earlySession.push([lane, bytes.slice()]);
  }

  stats(): Record<string, number> | null {
    return this.connection.closed ? null : (this.connection.stats() as unknown as Record<string, number> | null);
  }

  addressKind(): 'relay' | 'public' {
    return this.webrtcDeviceId && this.webrtcOverlay?.webrtcRoute(this.webrtcDeviceId) === 'direct'
      ? 'public'
      : 'relay';
  }

  path(): 'direct' | 'relay' {
    return this.webrtcDeviceId && this.webrtcOverlay?.webrtcRoute(this.webrtcDeviceId) === 'direct'
      ? 'direct'
      : 'relay';
  }

  usesSharedRelay(): boolean {
    return !(this.webrtcDeviceId && this.webrtcOverlay?.isActive(this.webrtcDeviceId));
  }

  onPathChange(handler: (path: 'direct' | 'relay' | null) => void): void {
    this.pathHandlers.push(handler);
  }

  directStalled(): void {
    if (this.events.closed || !this.webrtcPort) return;
    if (this.webrtcDeviceId) this.webrtcOverlay?.noteDirectStall(this.webrtcDeviceId);
  }

  pathMetrics() {
    const rtcRoute = this.webrtcDeviceId ? (this.webrtcOverlay?.webrtcRoute(this.webrtcDeviceId) ?? null) : null;
    const rtcRtt = this.webrtcDeviceId ? this.webrtcOverlay?.rttMs(this.webrtcDeviceId) ?? null : null;
    const srtt = this.stats()?.srttUs;
    const srttMs = typeof srtt === 'number' && srtt > 0 ? Math.round(srtt / 1000) : null;
    return {
      directRttMs: rtcRoute === 'direct' ? (rtcRtt ?? srttMs) : null,
      relayRttMs: rtcRoute === 'turn' ? (rtcRtt ?? srttMs) : rtcRoute === 'direct' ? null : srttMs,
      preference: this.peerPathPreference,
      peerRelayVia: rtcRoute === 'turn' ? ('webrtc' as const) : this.peerRelayVia,
      ...(rtcRoute === 'direct' ? { directTransport: 'webrtc' as const } : {}),
    };
  }

  close(options?: { drain?: boolean }): void {
    if (this.connection.closed) return;
    if (options?.drain === false) {
      this.events.close();
      this.connection.close();
      return;
    }
    if (this.events.closed) return;
    this.events.close();
    this.outbound.finish();
    this.control.finish();
    if (this.sessionStreams) {
      for (const stream of Object.values(this.sessionStreams)) stream.finish();
    }
    this.closeTimer = setTimeout(() => this.connection.close(), DRAIN_TIMEOUT_MS);
  }
}

export async function createBrowserCoreTransport(
  options: TransportOptions & {
    transportPrivateKey: Uint8Array;
    coreModule: WebAssembly.Module;
  },
): Promise<Transport> {
  const relay = options.relay;
  const links = new Map<string, BrowserWasmLink>();
  const relayIdOf = new Map<number, string>();
  const webrtcOverlay = options.webrtcRuntime
    ? new AgentNetWebRtcOverlay({
        runtime: options.webrtcRuntime,
        role: options.webrtcRole ?? 'initiator',
        onLog: options.onLog,
      })
    : null;

  const endpoint = new BrowserWasmEndpoint({
    identity: options.transportPrivateKey,
    prologue: PROLOGUE,
    module: options.coreModule,
    sendPacketSize: SEND_PACKET_SIZE,
    accept: {
      admit: ({ publicKey, from }) => {
        const id = bytesToHex(publicKey);
        if (!options.admit(id)) return false;
        const expectedRelayId = options.relayIdOf?.(id);
        const actualRelayId = relayIdOf.get(from.link);
        if (expectedRelayId && actualRelayId && expectedRelayId !== actualRelayId) return false;
        return true;
      },
    },
  });

  const linkFor = (relayId: string): BrowserWasmLink => {
    let link = links.get(relayId);
    if (!link) {
      link = endpoint.createLink((datagram) => {
        // Noise handshakes establish a brand-new connection over the relay and must never be
        // routed through an older connection's WebRTC DataChannel (which may be silently dead
        // after iOS/OS sleep until its ping timeout fires).
        if (!isNoiseHandshakeDatagram(datagram) && webrtcOverlay?.send(relayId, datagram)) return;
        relay?.uplink.send(relayId, datagram);
      }, 1);
      links.set(relayId, link);
      relayIdOf.set(link.id, relayId);
    }
    return link;
  };

  if (relay) {
    relay.uplink.onDatagram((deviceId, data) => {
      linkFor(deviceId).deliver(data);
    });
  }

  const channelFor = (connection: BrowserWasmConnection): BrowserCoreChannel => {
    const remoteId = bytesToHex(connection.remotePublicKey);
    const peerDeviceId = relay ? (options.relayIdOf?.(remoteId) ?? null) : null;
    return new BrowserCoreChannel(
      connection,
      webrtcOverlay,
      peerDeviceId,
      peerDeviceId ? (datagram) => linkFor(peerDeviceId).deliver(datagram) : undefined,
    );
  };

  endpoint.on('connection', (connection: BrowserWasmConnection) => {
    // accept() authenticates the Noise initiation, but the peer has not yet
    // confirmed this handshake (high-RTT retransmissions or simultaneous dials
    // can leave unconfirmed slots). Install stream readers now, and only hand
    // the channel to AgentNetSocket once the peer confirms it (`established`),
    // matching Desktop `createCoreTransport` and `NativeTransport`.
    const channel = channelFor(connection);
    if (connection.established) {
      if (!connection.closed) options.onIncoming(channel);
      return;
    }
    const onEstablished = () => {
      connection.off('close', onClose);
      if (!connection.closed) options.onIncoming(channel);
    };
    const onClose = () => {
      connection.off('established', onEstablished);
    };
    connection.once('established', onEstablished);
    connection.once('close', onClose);
  });

  return {
    id: bytesToHex(endpoint.publicKey),
    dial: relay ? { relayId: relay.deviceId } : {},
    async connect(entry: RosterEntry): Promise<PeerChannel> {
      if (!options.admit(entry.id)) throw new Error('peer is not in the roster');
      const target = entry.dial as { relayId?: string };
      if (!relay || !target.relayId) throw new Error('no relay route for peer');
      const via = linkFor(target.relayId).address;
      const connection = endpoint.connect(hexToBytes(entry.id), via);
      const channel = channelFor(connection);
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          connection.close();
          reject(new Error('handshake timed out'));
        }, CONNECT_TIMEOUT_MS);
        connection.once('established', () => {
          clearTimeout(timer);
          resolve();
        });
        connection.once('close', () => {
          clearTimeout(timer);
          reject(new Error('connection closed'));
        });
      });
      return channel;
    },
    networkChanged(options?: NetworkChangedOptions) {
      webrtcOverlay?.networkChanged({ resetBackoff: options?.resetWebRtcBackoff !== false });
    },
    relayRoute() {
      return relay ? { via: 'websocket', rttMs: null } : null;
    },
    async close() {
      webrtcOverlay?.close();
      await endpoint.close();
      relay?.uplink.close();
    },
  };
}
