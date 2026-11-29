/**
 * Browser Link-only `@cindy/agent-net` Transport implementation backed by `BrowserWasmEndpoint`.
 * Supports full end-to-end encrypted Noise sessions + Session v1/v2 multiplexed lanes & body streams
 * over the WebSocket relay uplink.
 */
import {
  ChannelEvents,
  decodeUtf8,
  utf8,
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
const CONNECT_TIMEOUT_MS = 5_000;
const DRAIN_TIMEOUT_MS = 2_000;
const DATA = 0x44;
const CONTROL = 0x43;
const AGENT_NET_SESSION_V1 = 'session-v1';
const AGENT_NET_SESSION_V2 = 'session-v2';
const SESSION_BODY_KIND = 0x53;
const MAX_CHANNEL_PENDING_BYTES = 16 * 1024 * 1024;
const MAX_EARLY_SESSION_BYTES = 4 * 1024 * 1024;
const EARLY_BODY_EVENT_BYTES = 64;

type SessionLaneName = 'control' | 'normal' | 'background';
const SESSION_LANE_KINDS: Record<SessionLaneName, number> = {
  control: 0x50,
  normal: 0x51,
  background: 0x52,
};
const SESSION_LANE_PRIORITY: Record<SessionLaneName, 'interactive' | 'normal' | 'background'> = {
  control: 'interactive',
  normal: 'normal',
  background: 'background',
};
const SESSION_LANE_BY_KIND = new Map<number, SessionLaneName>([
  [0x50, 'control'],
  [0x51, 'normal'],
  [0x52, 'background'],
]);

class BrowserCoreChannel implements PeerChannel {
  readonly remoteId: string;
  readonly sessionBodies = true;
  private readonly events = new ChannelEvents();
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

  constructor(private readonly connection: BrowserWasmConnection) {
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
            this.close();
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
        if (kind !== CONTROL || text.length + chunk.length > 8192) {
          this.close();
          return;
        }
        text += decodeUtf8(chunk);
        for (let end = text.indexOf('\n'); end >= 0; end = text.indexOf('\n')) {
          this.onControl(text.slice(0, end));
          text = text.slice(end + 1);
        }
      });

      stream.on('end', () => {
        if (kind === DATA) this.close();
        if (kind === SESSION_BODY_KIND && bodyKey !== null) this.sessionBody(bodyKey, null);
      });
    });

    connection.on('close', () => {
      this.events.close();
    });
  }

  private onControl(line: string): void {
    let message: { session?: unknown };
    try {
      message = JSON.parse(line) as { session?: unknown };
    } catch {
      return;
    }
    if (!message || typeof message !== 'object') return;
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
      this.close();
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
      this.close();
      return;
    }
    this.earlySession.push([lane, bytes.slice()]);
  }

  stats(): Record<string, number> | null {
    return this.connection.closed ? null : (this.connection.stats() as unknown as Record<string, number> | null);
  }

  addressKind(): 'relay' {
    return 'relay';
  }

  path(): 'relay' {
    return 'relay';
  }

  close(options?: { drain?: boolean }): void {
    if (this.events.closed) return;
    this.events.close();
    if (options?.drain === false) {
      this.connection.close();
      return;
    }
    this.outbound.finish();
    this.control.finish();
    if (this.sessionStreams) {
      for (const stream of Object.values(this.sessionStreams)) stream.finish();
    }
    void this.connection.closeWhenDrained(DRAIN_TIMEOUT_MS);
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

  endpoint.on('connection', (connection: BrowserWasmConnection) => {
    options.onIncoming(new BrowserCoreChannel(connection));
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
      const channel = new BrowserCoreChannel(connection);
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
    relayRoute() {
      return relay ? { via: 'websocket', rttMs: null } : null;
    },
    async close() {
      await endpoint.close();
      relay?.uplink.close();
    },
  };
}
